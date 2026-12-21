import { expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  nativeBinary,
  startNativeRepositoryAuthority,
} from '../../../__tests__/fixtures/native-repository-authority'
import { NativeRepositoryWriter } from '../../native-repository-writer'
import {
  createCandidatePublication,
  type CandidatePublicationHost,
} from '../candidate-publication'
import {
  captureQualifiedSourceGuard,
  prepareQualifiedInput,
} from '../qualified-inputs'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const nativeTest = test.skipIf(!nativeBinary || process.platform !== 'linux')

for (const grouped of [false, true])
  nativeTest(
    `guarded ${grouped ? 'group' : 'single-file'} publication rejects changed dependencies before the real writer updates any target`,
    async () => {
      const base = realpathSync(
        mkdtempSync(path.join(tmpdir(), 'ob-guarded-candidate-')),
      )
      const root = path.join(base, 'project')
      const scratch = path.join(base, 'scratch')
      mkdirSync(root)
      mkdirSync(scratch, { mode: 0o700 })
      const target = path.join(root, 'entry.ts')
      const sibling = path.join(root, 'sibling.ts')
      const dependency = path.join(root, 'dependency.ts')
      const before = 'export const value = 1\r\n'
      const after = 'export const value = 2\r\n'
      writeFileSync(target, before)
      if (grouped) writeFileSync(sibling, before)
      writeFileSync(dependency, 'export const offset = 1\n')
      const daemon = await startNativeRepositoryAuthority(
        root,
        path.join(base, 'native'),
      )
      try {
        const writer = await NativeRepositoryWriter.select(
          root,
          daemon.socketPath,
        )
        if (!writer)
          throw new Error('Expected the real native publication writer')
        let generation = 'g1'
        let observations = 0
        let approvals = 0
        const approve = () => {
          approvals++
          const id = randomUUID()
          return {
            sessionId: 'session',
            runId: id,
            turnId: id,
            taskId: 'fixture',
            actionId: id,
            attemptId: id,
          }
        }
        const host = {
          writer,
          observeWorktree: () => {
            observations++
            return {
              worktreeScope: 'worktree',
              sessionId: 'session',
              generation,
              inputClosure: 'complete-disk' as const,
            }
          },
          requestApproval: async (preview) => {
            if (grouped)
              throw new Error(
                'Group preview must never reach a single-file callback',
              )
            expect(preview).toMatchObject({
              path: 'entry.ts',
              candidateId: 'selected',
              before,
              after,
            })
            return approve()
          },
          requestGroupApproval: async (preview) => {
            expect(grouped).toBe(true)
            expect(preview.candidateId).toBe('selected')
            expect(preview.changes).toMatchObject([
              { path: 'entry.ts', before, after },
              { path: 'sibling.ts', before, after },
            ])
            return approve()
          },
        } satisfies CandidatePublicationHost
        const prepare = (activeHost: CandidatePublicationHost = host) => {
          const files = grouped ? ['sibling.ts', 'entry.ts'] : ['entry.ts']
          const allocation = prepareQualifiedInput({
            sourceRoot: root,
            scratchParent: scratch,
            includeFiles: [...files, 'dependency.ts'],
            limits: { maxFiles: 4, maxBytesPerFile: 4096, maxTotalBytes: 8192 },
          })
          try {
            return createCandidatePublication({
              host: activeHost,
              projectRoot: root,
              baseline: captureQualifiedSourceGuard(allocation),
              workspace: host.observeWorktree(),
              recipe: {
                executable: realpathSync(process.execPath),
                executableSha256: createHash('sha256')
                  .update(readFileSync(process.execPath))
                  .digest('hex'),
              },
              candidateId: 'selected',
              resultId: 'compiler-result',
              patches: files.map((relativePath) => ({
                relativePath,
                expectedPreimageSha256: sha(before),
                postimageSha256: sha(after),
                bytes: Buffer.from(after),
              })),
            })
          } finally {
            allocation.cleanupPrivateRoot()
          }
        }
        if (grouped)
          expect(
            prepare({ ...host, requestGroupApproval: undefined }),
          ).toBeUndefined()
        const stale = prepare()
        if (!stale) throw new Error('Expected a supported guarded publication')
        expect(await stale.apply({} as never)).toMatchObject({
          status: 'refused',
        })
        const approved = await stale.requestApproval()
        if (approved.status !== 'approved')
          throw new Error(JSON.stringify(approved))
        writeFileSync(dependency, 'export const offset = 3\n')
        const beforeApplyChecks = observations
        expect(await stale.apply(approved.reference)).toMatchObject({
          status: 'stale',
        })
        expect(observations).toBeGreaterThan(beforeApplyChecks + 1)
        expect(readFileSync(target, 'utf8')).toBe(before)
        if (grouped) expect(readFileSync(sibling, 'utf8')).toBe(before)
        expect(await stale.apply(approved.reference)).toMatchObject({
          status: 'refused',
        })
        expect(approvals).toBe(1)

        generation = 'g2'
        const fresh = prepare()
        if (!fresh) throw new Error('Expected new guarded publication')
        const second = await fresh.requestApproval()
        if (second.status !== 'approved')
          throw new Error(JSON.stringify(second))
        expect(await fresh.apply(approved.reference)).toMatchObject({
          status: 'refused',
        })
        const result = await fresh.apply(second.reference)
        expect(result).toMatchObject({
          status: 'published',
          ...(grouped
            ? {
                files: [
                  { path: 'entry.ts', postimageSha256: sha(after) },
                  { path: 'sibling.ts', postimageSha256: sha(after) },
                ],
              }
            : { path: 'entry.ts', postimageSha256: sha(after) }),
          requiresLiveValidation: true,
        })
        expect(readFileSync(target, 'utf8')).toBe(after)
        if (grouped) expect(readFileSync(sibling, 'utf8')).toBe(after)
        expect(readFileSync(dependency, 'utf8')).toBe(
          'export const offset = 3\n',
        )
        expect(await fresh.apply(second.reference)).toMatchObject({
          status: 'refused',
        })
        expect(approvals).toBe(2)
      } finally {
        await daemon.stop()
        rmSync(base, { force: true, recursive: true })
      }
    },
    45_000,
  )
