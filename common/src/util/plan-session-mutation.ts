import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import z from 'zod/v4'

import {
  EVENTS_FILENAME,
  PLAN_ARTIFACT_NAMES,
  PLAN_SESSION_STATUSES,
  STATE_FILENAME,
  isValidPlanSlug,
  normalizePlanState,
  type PlanArtifactName,
} from './plan-artifacts'

type Name = PlanArtifactName | typeof STATE_FILENAME | typeof EVENTS_FILENAME
const artifacts = [
  ...PLAN_ARTIFACT_NAMES,
  STATE_FILENAME,
  EVENTS_FILENAME,
] as const
const names: ReadonlySet<string> = new Set(artifacts)
const lockName = '.plan-mutation.lock'
const stem = (token: string) => `.plan-mutation-${token}`
const stageName = (token: string, index: number) =>
  `${stem(token)}-${index}.stage`
const isErrno = (error: unknown, code: string) =>
  (error as NodeJS.ErrnoException)?.code === code
const maxRecordBytes = 64 * 1024
const maxArtifactBytes = 32 * 1024 * 1024

const decimal = z.string().regex(/^\d{1,24}$/)
const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
const scopeSchema = z.strictObject({
  root: z.string(),
  rootDev: decimal,
  rootIno: decimal,
  slug: z.string(),
  dev: decimal,
  ino: decimal,
})
const ownerSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('plan-lock'),
  scope: scopeSchema,
  token: uuid,
  previous: uuid.nullable(),
  boot: uuid,
  pidNamespace: z.string().regex(/^pid:\[\d+\]$/),
  pid: z
    .number()
    .int()
    .positive()
    .max(2 ** 31 - 1),
  start: decimal,
})
const imageSchema = z.strictObject({
  dev: decimal,
  ino: decimal,
  mode: z.number().int().min(0).max(0o7777),
  uid: decimal,
  gid: decimal,
  mtime: z.string().regex(/^-?\d{1,24}$/),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
})
const preparedSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('plan-publication'),
  owner: ownerSchema,
  entries: z
    .array(
      z.strictObject({
        name: z.enum(artifacts),
        before: imageSchema.nullable(),
        after: imageSchema,
      }),
    )
    .min(1)
    .max(artifacts.length),
})
type Owner = z.infer<typeof ownerSchema>
type Image = z.infer<typeof imageSchema>
type Prepared = z.infer<typeof preparedSchema>

export class PlanMutationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
const unsafe = () =>
  new PlanMutationError(
    'plan_unsafe_path',
    'Plan artifacts must be regular, single-link files in the exact named session; directory and file aliases are not permitted.',
  )
const unavailable = () =>
  new PlanMutationError(
    'plan_scope_unavailable',
    'Scoped plan mutations require Linux no-follow directory descriptors and verifiable process identity.',
  )
const busy = () =>
  new PlanMutationError(
    'plan_session_busy',
    'The session is held by another mutation or an unversioned lock. Re-read before retrying.',
  )
const conflict = () =>
  new PlanMutationError(
    'plan_recovery_required',
    'Plan publication ownership or artifact bytes could not be reconciled. Preserve the session and have the operator inspect the interrupted mutation.',
  )

function processStart(stat: string, pid: number): string {
  const open = stat.indexOf('(')
  const close = stat.lastIndexOf(')') // The command name may itself contain parentheses.
  const start = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)[19] // proc stat field 22.
  if (
    open < 0 ||
    close <= open ||
    Number(stat.slice(0, open)) !== pid ||
    !start ||
    !/^\d+$/.test(start)
  )
    throw conflict()
  return start
}

function ownerProcess() {
  try {
    const boot = uuid.parse(
      fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    )
    const pidNamespace = fs.readlinkSync('/proc/self/ns/pid')
    const start = processStart(
      fs.readFileSync('/proc/self/stat', 'utf8'),
      process.pid,
    )
    if (fs.readlinkSync(`/proc/${process.pid}/ns/pid`) !== pidNamespace)
      throw unavailable()
    return { boot, pidNamespace, pid: process.pid, start }
  } catch {
    throw unavailable()
  }
}

function requireStale(owner: Owner, current: Owner) {
  // No wall-clock leases, boot/namespace guessing, or signaling another owner.
  if (
    owner.boot !== current.boot ||
    owner.pidNamespace !== current.pidNamespace
  )
    throw conflict()
  try {
    const stat = fs.readFileSync(`/proc/${owner.pid}/stat`, 'utf8')
    if (processStart(stat, owner.pid) !== owner.start) return // PID recycled in this boot/namespace.
    throw busy()
  } catch (error) {
    if (error instanceof PlanMutationError) throw error
    if (!isErrno(error, 'ENOENT') && !isErrno(error, 'ESRCH')) throw conflict()
  }
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    if (isErrno(error, 'ESRCH')) return
    throw conflict()
  }
  throw busy()
}

const sameImage = (a: Image | null, b: Image | null) =>
  !a || !b
    ? a === b
    : a.dev === b.dev &&
      a.ino === b.ino &&
      a.mode === b.mode &&
      a.uid === b.uid &&
      a.gid === b.gid &&
      a.mtime === b.mtime &&
      a.hash === b.hash
const sameScope = (a: Owner['scope'], b: Owner['scope']) =>
  a.root === b.root &&
  a.rootDev === b.rootDev &&
  a.rootIno === b.rootIno &&
  a.slug === b.slug &&
  a.dev === b.dev &&
  a.ino === b.ino
const sameOwner = (a: Owner, b: Owner) =>
  sameScope(a.scope, b.scope) &&
  a.token === b.token &&
  a.previous === b.previous &&
  a.boot === b.boot &&
  a.pidNamespace === b.pidNamespace &&
  a.pid === b.pid &&
  a.start === b.start

function guardedSession(
  directory: string,
  fd: number,
  assertAttached: () => void,
) {
  const entry = (name: string) => path.join(directory, name) // Only constants or validated-token names.
  const inspect = (name: string) =>
    fs.lstatSync(entry(name), { bigint: true, throwIfNoEntry: false }) ?? null
  const check = (stat: fs.BigIntStats, meta: boolean) => {
    if (
      !stat.isFile() ||
      stat.nlink < 1n ||
      stat.nlink > (meta ? 2n : 1n) ||
      (meta &&
        (stat.uid !== BigInt(process.geteuid!()) ||
          (stat.mode & 0o7777n) !== 0o600n))
    )
      throw unsafe()
  }
  const sameStat = (a: fs.BigIntStats, b: fs.BigIntStats | null) =>
    !!b &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs
  type Sample = { bytes: Buffer; image: Image; links: bigint }
  const sample = (name: string, meta = false): Sample | null => {
    const before = inspect(name)
    if (!before) return null
    check(before, meta)
    const limit = meta ? maxRecordBytes : maxArtifactBytes
    if (before.size > BigInt(limit)) throw conflict()
    const file = fs.openSync(
      entry(name),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    )
    try {
      const stat = fs.fstatSync(file, { bigint: true })
      check(stat, meta)
      if (!sameStat(stat, before)) throw conflict()
      const bytes = Buffer.alloc(Number(stat.size))
      let offset = 0
      while (offset < bytes.length) {
        const count = fs.readSync(
          file,
          bytes,
          offset,
          bytes.length - offset,
          offset,
        )
        if (!count) throw conflict()
        offset += count
      }
      if (
        !sameStat(stat, fs.fstatSync(file, { bigint: true })) ||
        !sameStat(stat, inspect(name))
      )
        throw conflict()
      return {
        bytes,
        links: stat.nlink,
        image: {
          dev: String(stat.dev),
          ino: String(stat.ino),
          mode: Number(stat.mode & 0o7777n),
          uid: String(stat.uid),
          gid: String(stat.gid),
          mtime: String(stat.mtimeNs),
          hash: createHash('sha256').update(bytes).digest('hex'),
        },
      }
    } finally {
      fs.closeSync(file)
    }
  }
  function owned(name: string, alias: string, observed: Sample) {
    // A process may have died in the atomic hard-link publication window.
    // Accept only the second link to this record's own exclusive scratch name.
    if (
      observed.links === 2n &&
      !sameImage(sample(alias, true)?.image ?? null, observed.image)
    )
      throw conflict()
    return { name, alias, image: observed.image }
  }
  function write(name: string, bytes: string | Buffer, mode: number) {
    assertAttached()
    const output = fs.openSync(entry(name), 'wx', 0o600)
    try {
      fs.writeFileSync(output, bytes)
      fs.fchmodSync(output, mode)
      fs.fsyncSync(output)
      const stamp = fs.fstatSync(output, { bigint: true })
      if (!sameStat(stamp, inspect(name))) throw conflict()
      return stamp
    } finally {
      fs.closeSync(output)
    }
  }
  function publishRecord(
    name: string,
    alias: string,
    record: Owner | Prepared,
  ) {
    const stamp = write(alias, JSON.stringify(record), 0o600)
    const ownAlias = () => {
      const observed = sample(alias, true)
      if (
        !observed ||
        observed.image.dev !== String(stamp.dev) ||
        observed.image.ino !== String(stamp.ino)
      )
        throw conflict()
      return observed.image
    }
    try {
      ownAlias()
      fs.linkSync(entry(alias), entry(name)) // Atomic no-clobber admission.
      fs.fsyncSync(fd)
    } finally {
      remove(alias, ownAlias())
    }
  }
  function remove(name: string, expected: Image) {
    if (!sameImage(sample(name, true)?.image ?? null, expected))
      throw conflict()
    fs.unlinkSync(entry(name))
  }
  return {
    entry,
    inspect,
    sample,
    owned,
    write,
    publishRecord,
    remove,
    flush: () => fs.fsyncSync(fd),
    assertAttached,
  }
}

type SessionFs = ReturnType<typeof guardedSession>
type RecordRef = ReturnType<SessionFs['owned']>
const ownerAlias = (owner: Owner) => `${stem(owner.token)}.owner`
const nextOwner = (owner: Owner) => `${stem(owner.token)}.next`
const preparedName = (owner: Owner) => `${stem(owner.token)}.prepared`
const preparedAlias = (owner: Owner) => `${stem(owner.token)}.intent`

function readOwner(
  io: SessionFs,
  name: string,
  previous: string | null,
  current: Owner,
) {
  const candidate = io.inspect(name)
  if (
    name === lockName &&
    candidate?.isFile() &&
    candidate.nlink === 1n &&
    candidate.size === 0n
  )
    throw busy()
  const observed = io.sample(name, true)
  if (!observed) return null
  let owner: Owner
  try {
    owner = ownerSchema.parse(JSON.parse(observed.bytes.toString('utf8')))
  } catch {
    throw conflict()
  }
  if (!sameScope(owner.scope, current.scope) || owner.previous !== previous)
    throw conflict()
  return { owner, ref: io.owned(name, ownerAlias(owner), observed) }
}

function readPrepared(io: SessionFs, owner: Owner) {
  const name = preparedName(owner)
  const observed = io.sample(name, true)
  if (!observed) throw conflict()
  let prepared: Prepared
  try {
    prepared = preparedSchema.parse(JSON.parse(observed.bytes.toString('utf8')))
  } catch {
    throw conflict()
  }
  const entries = prepared.entries
  if (
    !sameOwner(prepared.owner, owner) ||
    new Set(entries.map((e) => e.name)).size !== entries.length ||
    new Set(entries.map((e) => e.after.ino)).size !== entries.length ||
    entries.some(
      (e) =>
        e.after.dev !== owner.scope.dev ||
        e.after.uid !== String(process.geteuid!()) ||
        (e.before &&
          (e.before.dev !== owner.scope.dev || e.before.ino === e.after.ino)),
    )
  )
    throw conflict()
  return { prepared, ref: io.owned(name, preparedAlias(owner), observed) }
}

/** Only a prefix of owned stage inodes may already be published. */
function coherentPrefix(io: SessionFs, prepared: Prepared): number {
  let prefix = 0
  for (const [i, item] of prepared.entries.entries()) {
    const target = io.sample(item.name)?.image ?? null
    const staged = io.sample(stageName(prepared.owner.token, i))?.image ?? null
    if (i === prefix && !staged && sameImage(target, item.after)) prefix++
    else if (!sameImage(target, item.before) || !sameImage(staged, item.after))
      throw conflict()
  }
  return prefix
}

function publish(io: SessionFs, prepared: Prepared, assertHeld: () => void) {
  for (;;) {
    io.assertAttached()
    assertHeld()
    const index = coherentPrefix(io, prepared)
    const item = prepared.entries[index]
    if (!item) {
      io.flush()
      return
    }
    fs.renameSync(
      io.entry(stageName(prepared.owner.token, index)),
      io.entry(item.name),
    )
    io.flush()
  }
}

function assertRecord(io: SessionFs, record: RecordRef) {
  const sample = io.sample(record.name, true)
  if (!sample || !sameImage(sample.image, record.image)) throw conflict()
  io.owned(record.name, record.alias, sample)
}

/** Unfence first; never expose an old owner without its prepared record. */
function release(io: SessionFs, root: RecordRef, records: RecordRef[]) {
  io.assertAttached()
  for (const record of [root, ...records]) assertRecord(io, record)
  io.remove(root.name, root.image)
  io.flush()
  // Names are per-owner and can no longer grant authority without this root.
  for (const { name, alias, image } of records) io.remove(name, image)
  for (const { alias, image } of [root, ...records]) {
    const observed = io.sample(alias, true)
    if (observed && sameImage(observed.image, image)) io.remove(alias, image)
  }
  io.flush()
}

function acquire(io: SessionFs, owner: Owner): RecordRef {
  const existing = readOwner(io, lockName, null, owner)
  if (!existing) {
    try {
      io.publishRecord(lockName, ownerAlias(owner), owner)
    } catch (error) {
      if (isErrno(error, 'EEXIST')) throw busy()
      throw error
    }
    const locked = readOwner(io, lockName, null, owner)
    if (!locked || !sameOwner(locked.owner, owner)) throw conflict()
    return locked.ref
  }

  const chain = [existing]
  for (;;) {
    const last = chain.at(-1)!
    const next = readOwner(io, nextOwner(last.owner), last.owner.token, owner)
    if (!next) break
    if (
      chain.length >= 32 ||
      chain.some((entry) => entry.owner.token === next.owner.token)
    )
      throw conflict()
    chain.push(next)
  }
  // Both the publisher and every prior takeover must be proved stale. An
  // immutable no-clobber successor avoids unlink/reacquire races and permits
  // another process to recover if a reconciler is itself killed.
  for (const entry of chain) requireStale(entry.owner, owner)
  const { prepared, ref } = readPrepared(io, existing.owner)
  coherentPrefix(io, prepared) // No mutation to an unmatched set, including lock metadata.
  const last = chain.at(-1)!
  const successor = { ...owner, previous: last.owner.token }
  const successorName = nextOwner(last.owner)
  const prior = [...chain.map((entry) => entry.ref), ref]
  const assertPrior = () => {
    for (const record of prior) assertRecord(io, record)
  }
  io.assertAttached()
  assertPrior()
  try {
    io.publishRecord(successorName, ownerAlias(successor), successor)
  } catch (error) {
    if (isErrno(error, 'EEXIST')) throw busy()
    throw error
  }
  const acquired = readOwner(io, successorName, last.owner.token, owner)
  if (!acquired || !sameOwner(acquired.owner, successor)) throw conflict()
  publish(io, prepared, () => {
    assertPrior()
    assertRecord(io, acquired.ref)
  })
  release(io, existing.ref, [...prior.slice(1), acquired.ref])
  throw new PlanMutationError(
    'plan_recovered',
    'Recovered the previous plan publication. Re-read the session and submit a new mutation at its current revision; this call was not applied.',
  )
}

type CapturedPlanRoot = Readonly<{ path: string; dev: bigint; ino: bigint }>

/** No adapter view or relative root can silently fall back to host CWD. */
export function capturedPlanRoot(
  contextRoot?: string,
  hostRoot?: string,
): CapturedPlanRoot {
  if (
    !contextRoot ||
    !path.isAbsolute(contextRoot) ||
    (hostRoot && !path.isAbsolute(hostRoot))
  ) {
    throw new PlanMutationError(
      'plan_scope_unavailable',
      'An absolute runtime project root is required for plan mutations.',
    )
  }
  const root = fs.realpathSync(contextRoot)
  if (hostRoot && root !== fs.realpathSync(hostRoot))
    throw new PlanMutationError(
      'plan_scope_unavailable',
      'The runtime and host project roots disagree.',
    )
  const identity = fs.statSync(root, { bigint: true })
  if (!identity.isDirectory()) throw unsafe()
  return Object.freeze({ path: root, dev: identity.dev, ino: identity.ino })
}

export type LockedPlanSession = {
  absolutePath(name: Name): string
  read(name: Name): Buffer | null
  readState(): ReturnType<typeof normalizePlanState> | null
  commit(files: ReadonlyArray<readonly [Name, string | Buffer]>): void
  /** Keep the fence on an uncertain delegated effect; it is not a replay recipe. */
  hold(): void
}

/** Cooperative local publication; no exclusion of editors that ignore this lock. */
export async function withPlanSessionMutation<T>(
  root: CapturedPlanRoot,
  slug: string,
  options: { create?: boolean; signal?: AbortSignal },
  run: (session: LockedPlanSession) => T | Promise<T>,
): Promise<T> {
  if (!isValidPlanSlug(slug)) throw unsafe()
  if (
    process.platform !== 'linux' ||
    !fs.existsSync('/proc/self/fd') ||
    !process.geteuid ||
    typeof fs.constants.O_DIRECTORY !== 'number' ||
    typeof fs.constants.O_NOFOLLOW !== 'number'
  )
    throw unavailable()
  const dirFlags =
    fs.constants.O_RDONLY |
    fs.constants.O_DIRECTORY |
    fs.constants.O_NOFOLLOW |
    fs.constants.O_NONBLOCK
  const fds: number[] = []
  const fdPath = (fd: number) => `/proc/self/fd/${fd}`
  const keepDir = (entry: string) => {
    const fd = fs.openSync(entry, dirFlags)
    fds.push(fd)
    return fd
  }
  try {
    options.signal?.throwIfAborted()
    let parent = keepDir(root.path)
    const identity = fs.fstatSync(parent, { bigint: true })
    if (
      identity.dev !== root.dev ||
      identity.ino !== root.ino ||
      fs.realpathSync(fdPath(parent)) !== root.path
    )
      throw unsafe()
    let absolute = root.path
    for (const part of ['.agents', 'sessions', slug]) {
      const child = path.join(fdPath(parent), part)
      if (options.create) {
        try {
          fs.mkdirSync(child)
          fs.fsyncSync(parent)
        } catch (error) {
          if (!isErrno(error, 'EEXIST')) throw error
        }
      }
      try {
        parent = keepDir(child)
      } catch (error) {
        if (isErrno(error, 'ELOOP') || isErrno(error, 'ENOTDIR')) throw unsafe()
        if (isErrno(error, 'ENOENT'))
          throw new PlanMutationError(
            'plan_artifact_missing',
            'The named plan session does not exist. Create it with create_plan first.',
          )
        throw error
      }
      absolute = path.join(absolute, part)
      if (fs.realpathSync(fdPath(parent)) !== absolute) throw unsafe()
    }
    const { dev, ino } = fs.fstatSync(parent, { bigint: true })
    const assertAttached = () => {
      const target = fs.lstatSync(absolute, {
        bigint: true,
        throwIfNoEntry: false,
      })
      if (
        !target?.isDirectory() ||
        target.dev !== dev ||
        target.ino !== ino ||
        fs.realpathSync(fdPath(parent)) !== absolute ||
        fs.realpathSync(absolute) !== absolute
      )
        throw unsafe()
    }
    const io = guardedSession(fdPath(parent), parent, assertAttached)
    const owner = ownerSchema.parse({
      version: 1,
      kind: 'plan-lock',
      token: randomUUID(),
      previous: null,
      ...ownerProcess(),
      scope: {
        root: root.path,
        rootDev: String(root.dev),
        rootIno: String(root.ino),
        slug,
        dev: String(dev),
        ino: String(ino),
      },
    })
    assertAttached()
    const lock = acquire(io, owner)
    let active = true
    let retain = false
    let intent: RecordRef | undefined
    const observed = new Map<Name, Image | null>()
    const assertActive = () => {
      if (!active) throw conflict()
    }
    const read = (name: Name) => {
      assertActive()
      if (!names.has(name)) throw unsafe()
      const sampled = io.sample(name)
      observed.set(name, sampled?.image ?? null)
      return sampled?.bytes ?? null
    }
    try {
      return await run({
        absolutePath(name) {
          assertActive()
          assertAttached()
          assertRecord(io, lock)
          read(name)
          return path.join(absolute, name)
        },
        read,
        readState() {
          const raw = read(STATE_FILENAME)
          if (!raw) return null
          try {
            const state = JSON.parse(raw.toString('utf8'))
            if (
              !state ||
              typeof state !== 'object' ||
              Array.isArray(state) ||
              (state.slug !== undefined && state.slug !== slug) ||
              (state.status !== undefined &&
                !PLAN_SESSION_STATUSES.includes(state.status)) ||
              (state.currentTask != null &&
                typeof state.currentTask !== 'string') ||
              (state.revision !== undefined &&
                (!Number.isSafeInteger(state.revision) || state.revision < 0))
            )
              throw new Error('Invalid state')
            return normalizePlanState(state, slug)
          } catch {
            throw new PlanMutationError(
              'plan_state_invalid',
              'STATE.json is not a valid revision basis for this session.',
            )
          }
        },
        commit(files) {
          assertActive()
          options.signal?.throwIfAborted()
          if (!files.length) return
          if (
            retain ||
            intent ||
            files.length > artifacts.length ||
            new Set(files.map(([name]) => name)).size !== files.length
          )
            throw conflict()
          assertAttached()
          assertRecord(io, lock)
          const preimages = files.map(([name, bytes]) => {
            if (!names.has(name) || Buffer.byteLength(bytes) > maxArtifactBytes)
              throw unsafe()
            const before = io.sample(name)?.image ?? null
            if (observed.has(name) && !sameImage(before, observed.get(name)!))
              throw conflict()
            return before
          })
          const entries: Prepared['entries'] = []
          // A crash before durable prepare (including a delegated create_plan
          // with unknown effects) has no recovery authority and stays fenced.
          retain = true
          for (const [i, [name, bytes]] of files.entries()) {
            const before = preimages[i]!
            const staged = stageName(owner.token, i)
            const stamp = io.write(
              staged,
              bytes,
              before ? before.mode & 0o777 : 0o600,
            )
            const after = io.sample(staged)?.image
            if (
              !after ||
              after.dev !== String(stamp.dev) ||
              after.ino !== String(stamp.ino) ||
              after.hash !== createHash('sha256').update(bytes).digest('hex')
            )
              throw conflict()
            entries.push({ name, before, after })
          }
          const prepared: Prepared = {
            version: 1,
            kind: 'plan-publication',
            owner,
            entries,
          }
          assertRecord(io, lock)
          if (coherentPrefix(io, prepared) !== 0) throw conflict()
          io.publishRecord(preparedName(owner), preparedAlias(owner), prepared)
          intent = readPrepared(io, owner).ref
          publish(io, prepared, () => {
            assertRecord(io, lock)
            assertRecord(io, intent!)
          })
          retain = false
        },
        hold() {
          assertActive()
          retain = true
        },
      })
    } finally {
      active = false
      if (!retain) release(io, lock, intent ? [intent] : [])
    }
  } finally {
    for (const fd of fds.reverse()) fs.closeSync(fd)
  }
}
