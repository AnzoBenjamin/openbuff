import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'

import { classifyMemoryArtifactPath } from '../../common/src/util/memory-artifact-policy'
import { PAIRED_PROTOCOL } from './paired-statistics'
import {
  containsUnredactedSecret,
  PairedArmSchema,
  PairedAttemptResultSchema,
} from './schemas'

export const sha256 = (bytes: string | Buffer) =>
  createHash('sha256').update(bytes).digest('hex')
export const digest = (value: unknown) => sha256(JSON.stringify(value))
export const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const unique = (values: unknown[]) =>
  new Set(values).size === values.length
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/@+-]{0,159}$/)
const nonempty = z.string().trim().min(1)
const relative = nonempty.refine(
  (name) =>
    !/[\\:\x00-\x1f]/.test(name) &&
    name.split('/').every((part) => part && part !== '.' && part !== '..'),
)
const sourcePath = relative.refine(
  (file) =>
    classifyMemoryArtifactPath(file).allowed &&
    !/(^|\/)(\.git|\.agents|\.openbuff|\.codebuff|\.env[^/]*|openbuff\.json)(\/|$)/i.test(
      file,
    ),
)
const file = z.object({ path: sourcePath, sha256: hashSchema }).strict()
const date = z.string().datetime()
const turn = file.extend({
  id,
  repoId: id,
  taskId: id,
  at: date,
  permitted: z.boolean(),
  decision: nonempty.max(2000),
})

// Preserve preflight diagnostics for older manifests. Additional pins are mandatory
// before the live path may construct a worker request.
export const modelSchema = z
  .object({
    family: PairedAttemptResultSchema.shape.modelFamily.pipe(id),
    providerId: id,
    modelId: id,
    modelSha256: hashSchema,
  })
  .strict()
export const limitsSchema = z
  .object({
    tokens: z.number().int().positive(),
    costUsd: z.number().finite().positive(),
    elapsedMs: z.number().positive().max(2_147_483_647),
  })
  .strict()
const taskSchema = z
  .object({
    repoId: id,
    taskId: id,
    repoPath: relative,
    taskFamily: PairedAttemptResultSchema.shape.taskFamily,
    prompt: nonempty,
    verifyCommand: nonempty,
    historyBoundary: nonempty,
    seeds: z
      .array(PairedAttemptResultSchema.shape.seed)
      .min(PAIRED_PROTOCOL.seedsPerTask)
      .refine(unique),
    arms: z
      .array(PairedArmSchema)
      .length(PairedArmSchema.options.length)
      .refine(unique),
    license: id.optional(),
    history: turn.array().optional(),
    files: file.array().optional(),
  })
  .strict()
export const LiveManifestSchema = z
  .object({
    models: modelSchema
      .partial({ modelSha256: true })
      .array()
      .length(PAIRED_PROTOCOL.modelFamilies)
      .refine(
        (models) =>
          unique(models.map((m) => m.family)) &&
          unique(models.map((m) => m.modelId)),
      ),
    ceilings: limitsSchema,
    tasks: taskSchema
      .array()
      .min(PAIRED_PROTOCOL.minTasks)
      .refine(
        (tasks) =>
          unique(tasks.map((t) => JSON.stringify([t.repoId, t.taskId]))) &&
          new Set(tasks.map((t) => t.repoId)).size >= PAIRED_PROTOCOL.minRepos,
      ),
  })
  .strict()
const pinnedTask = taskSchema.required().extend({ historyBoundary: date })
export type LiveTask = z.infer<typeof pinnedTask>
export type LiveManifest = z.infer<typeof LiveManifestSchema>
export type Model = z.infer<typeof modelSchema>
export type Limits = z.infer<typeof limitsSchema>

function directory(root: string, relativePath: string) {
  let dir = root
  for (const part of relativePath.split('/')) {
    dir = path.join(dir, part)
    if (!fs.lstatSync(dir).isDirectory())
      throw new Error('Invalid corpus directory')
  }
  return dir
}

function readSource(
  root: string,
  repoPath: string,
  file: LiveTask['files'][number],
) {
  const dir = directory(root, repoPath)
  const parent = path.posix.dirname(file.path)
  const location = path.join(
    parent === '.' ? dir : directory(dir, parent),
    path.posix.basename(file.path),
  )
  const stat = fs.lstatSync(location)
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid corpus file')
  const bytes = fs.readFileSync(location)
  if (
    sha256(bytes) !== file.sha256 ||
    containsUnredactedSecret(bytes.toString('utf8'))
  ) {
    throw new Error('Unverified or sensitive corpus file')
  }
  return bytes
}

export function freezeTask(corpus: string, input: unknown) {
  const root = fs.realpathSync(corpus)
  const task = pinnedTask.parse(input)
  if (
    !task.files.length ||
    !unique(task.files.map((f) => f.path)) ||
    !unique(task.history.map((t) => t.id)) ||
    containsUnredactedSecret(task)
  ) {
    throw new Error('Invalid task evidence')
  }
  const boundary = Date.parse(task.historyBoundary)
  let previous = -Infinity
  const history = task.history.filter((t) => {
    const at = Date.parse(t.at)
    if (
      at <= previous ||
      t.repoId !== task.repoId ||
      t.taskId === task.taskId
    ) {
      throw new Error('Inconsistent history')
    }
    previous = at
    return t.permitted && at < boundary
  })
  if (!history.length) throw new Error('No permitted earlier history')
  const files = task.files.sort((a, b) =>
    Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
  )
  for (const f of files) readSource(root, task.repoPath, f)
  const sourceSha256 = sha256(
    files.map((f) => `${f.path}=sha256:${f.sha256}\n`).join(''),
  )
  const { verifyCommand, ...fields } = task
  return {
    ...fields,
    root,
    history,
    sourceSha256,
    historySha256: digest(history),
    promptSha256: sha256(task.prompt),
    verificationSha256: sha256(verifyCommand),
  }
}
export type FrozenTask = ReturnType<typeof freezeTask>

// Only allowlisted source bytes enter the worker. Hidden checks and reference
// material live at the independent broker and cannot be selected by the agent.
export async function withFreshSource<T>(
  task: FrozenTask,
  use: (cwd: string) => Promise<T>,
) {
  const cwd = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'paired-work-')),
  )
  try {
    for (const f of task.files) {
      const bytes = readSource(task.root, task.repoPath, f)
      const location = path.join(cwd, f.path)
      fs.mkdirSync(path.dirname(location), { recursive: true, mode: 0o700 })
      fs.writeFileSync(location, bytes, { flag: 'wx', mode: 0o600 })
    }
    return await use(cwd)
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}
