import { describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ProjectIdSchema } from '@codebuff/common/types/memory-v2'

import { MemoryV2OperatorService } from '../operator-service'
import { WorkspaceMutationBroker } from '../../workspace-mutation-broker'
import type { MemoryRepositoryV2 } from '../types'
import type { FilesystemAuthorityPolicy } from '../../../tools/filesystem-authority'

const projectId = ProjectIdSchema.parse('project:reviewed-workspace')
const otherProject = ProjectIdSchema.parse('project:other-workspace')
const target = { kind: 'repository-file', projectId, path: 'knowledge.md' }
const map = { kind: 'derived-map', projectId, producer: 'knowledge-outline-v1' }
const open = '<!-- openbuff:knowledge-outline:v1 -->'
const close = '<!-- /openbuff:knowledge-outline:v1 -->'
const original = '\uFEFF# Notes\r\nOld café.\nKeep  this.\r\n'
const replacement = 'New résumé.\r\n'
const change = { action: 'replace', before: 'Old café.\n', after: replacement }
const updated = original.replace(change.before, change.after)
const hash = (text: string) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`
const refusal = <R extends string>(reason: R) => ({
  outcome: 'refused' as const,
  reason,
})
const unavailable = <R extends string>(reason: R) => ({
  outcome: 'unavailable' as const,
  reason,
})
const fakeApproval = `approval:${'f'.repeat(48)}`

function outcome<T extends { outcome: string }, K extends T['outcome']>(
  result: T,
  expected: K,
): Extract<T, { outcome: K }> {
  expect(result.outcome).toBe(expected)
  return result as Extract<T, { outcome: K }>
}

function fixture() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'reviewed-workspace-')))
  const cwd = join(temp, 'project')
  mkdirSync(cwd)
  const path = join(cwd, 'knowledge.md')
  const stateDir = join(temp, 'harness')
  writeFileSync(path, original, { mode: 0o640 })
  // Workspace proposals must not load or append canonical history.
  const repository = new Proxy({} as MemoryRepositoryV2, {
    get() {
      throw new Error('unexpected canonical repository access')
    },
  })
  const host = (
    policy?: FilesystemAuthorityPolicy,
    id = projectId,
    root = cwd,
    getStateDir = () => stateDir,
  ) =>
    new MemoryV2OperatorService(repository, {
      cwd: root,
      projectId: id,
      getStateDir,
      filesystemPolicy: policy,
    }).reviewedProposals(id)
  return {
    cwd,
    temp,
    path,
    stateDir,
    host,
    repository,
    read: () => readFileSync(path, 'utf8'),
    cleanup: () => rmSync(temp, { recursive: true, force: true }),
  }
}

type Operator = ReturnType<ReturnType<typeof fixture>['host']>
async function prepare(
  op: Operator,
  selected: unknown = target,
  requested: unknown = change,
) {
  const { selectionId } = outcome(await op.select(selected), 'selected')
  const { proposalId } = outcome(
    await op.stage(selectionId, requested),
    'staged',
  )
  const preview = outcome(await op.preview(proposalId), 'preview')
  const { approvalId } = outcome(
    await op.approve(proposalId, preview.previewId),
    'approved',
  )
  return { approvalId, proposalId, preview }
}

const nativeTest = process.platform === 'linux' ? test : test.skip

describe('reviewed workspace memory', () => {
  nativeTest(
    'previews exact raw UTF-8 once; native apply and read-only recheck correlate only its own postimage',
    async () => {
      const f = fixture()
      try {
        const operator = f.host()
        const { approvalId, proposalId, preview } = await prepare(operator)
        expect(preview.proposal).toMatchObject({
          target,
          delta: {
            startByte: Buffer.byteLength('\uFEFF# Notes\r\n'),
            before: change.before,
            after: replacement,
          },
          basis: {
            source: {
              digest: hash(original),
              byteLength: Buffer.byteLength(original),
            },
          },
          after: {
            digest: hash(updated),
            byteLength: Buffer.byteLength(updated),
          },
        })
        expect(f.read()).toBe(original)
        expect(existsSync(f.stateDir)).toBe(false)
        expect(await operator.apply(proposalId, fakeApproval)).toEqual(
          refusal('approval-required'),
        )
        const restart = f.host()
        expect(await restart.apply(proposalId, approvalId)).toEqual(
          refusal('approval-required'),
        )
        const second = await prepare(restart)
        expect(second.proposalId).toBe(proposalId)
        expect(second.approvalId).not.toBe(approvalId)
        expect(
          await f.host(undefined, otherProject).apply(proposalId, approvalId),
        ).toEqual(refusal('approval-required'))
        expect(existsSync(f.stateDir)).toBe(false)

        const [left, right] = await Promise.all([
          operator.apply(proposalId, approvalId),
          operator.apply(proposalId, approvalId),
        ])
        expect(right).toEqual(refusal('replayed'))
        expect(left).toMatchObject({
          outcome: 'applied',
          receipt: {
            path: 'knowledge.md',
            beforeDigest: hash(original),
            afterDigest: hash(updated),
            brokerReceiptId: expect.any(String),
          },
          review: { status: 'pending', reason: 'reviewer-unavailable' },
        })
        expect(f.read()).toBe(updated)
        expect(statSync(f.path).mode & 0o777).toBe(0o640)
        const broker = await WorkspaceMutationBroker.create({
          cwd: f.cwd,
          stateDir: f.stateDir,
        })
        expect(await broker.listReceipts()).toMatchObject([
          {
            state: 'committed',
            path: 'knowledge.md',
            expectedHash: hash(original),
            afterHash: hash(updated),
          },
        ])
        expect(await operator.verify(proposalId)).toMatchObject({
          outcome: 'verified',
          review: { status: 'pending' },
        })
        expect(await restart.apply(proposalId, second.approvalId)).toEqual(
          refusal('stale'),
        )
        expect(await f.host().verify(proposalId)).toMatchObject({
          outcome: 'verified',
          receipt: { afterDigest: hash(updated) },
        })
        expect(
          await f.host(undefined, otherProject).verify(proposalId),
        ).toEqual(refusal('receipt-not-found'))
        // Equal bytes alone are not custody of a replacement from elsewhere.
        const foreign = join(f.cwd, 'copy.md')
        writeFileSync(foreign, updated, { mode: 0o640 })
        renameSync(foreign, f.path)
        expect(await operator.verify(proposalId)).toEqual(refusal('stale'))
      } finally {
        f.cleanup()
      }
    },
  )

  nativeTest(
    'rejects stale line endings, swapped workspace, and denied commit before broker initialization',
    async () => {
      const f = fixture()
      try {
        const op = f.host({
          name: 'deny',
          evaluate: (input) => ({
            allowed:
              input.operation !== 'overwrite' || input.phase !== 'commit',
          }),
        })
        const denied = await prepare(op)
        expect(await op.apply(denied.proposalId, denied.approvalId)).toEqual(
          refusal('denied'),
        )
        expect(await op.apply(denied.proposalId, denied.approvalId)).toEqual(
          refusal('replayed'),
        )
        expect(f.read()).toBe(original)
        const writer = f.host()
        const stale = await prepare(writer)
        const normalized = original.replaceAll('\r\n', '\n')
        writeFileSync(f.path, normalized)
        expect(await writer.apply(stale.proposalId, stale.approvalId)).toEqual(
          refusal('stale'),
        )
        expect(f.read()).toBe(normalized)
        const swapped = await prepare(writer)
        const old = join(f.temp, 'previous')
        renameSync(f.cwd, old)
        mkdirSync(f.cwd)
        writeFileSync(f.path, normalized)
        expect(
          await writer.apply(swapped.proposalId, swapped.approvalId),
        ).toEqual(refusal('stale'))
        expect(f.read()).toBe(normalized)
        expect(readFileSync(join(old, 'knowledge.md'), 'utf8')).toBe(normalized)
        expect(existsSync(f.stateDir)).toBe(false)
      } finally {
        f.cleanup()
      }
    },
  )

  nativeTest(
    'fails closed when the native broker cannot bind private state or when bytes drift during setup',
    async () => {
      const f = fixture()
      try {
        const inside = join(f.cwd, 'invalid-broker-state')
        const unavailableWriter = f.host(
          undefined,
          projectId,
          f.cwd,
          () => inside,
        )
        const blocked = await prepare(unavailableWriter)
        expect(
          await unavailableWriter.apply(blocked.proposalId, blocked.approvalId),
        ).toEqual(unavailable('repository-writer'))
        expect(f.read()).toBe(original)
        expect(existsSync(inside)).toBe(false)
        const concurrent = original.replace('Keep', 'Edit')
        const late = f.host(undefined, projectId, f.cwd, () => {
          writeFileSync(f.path, concurrent)
          return f.stateDir
        })
        const prepared = await prepare(late)
        expect(
          await late.apply(prepared.proposalId, prepared.approvalId),
        ).toEqual(refusal('stale'))
        expect(f.read()).toBe(concurrent)
        const broker = await WorkspaceMutationBroker.create({
          cwd: f.cwd,
          stateDir: f.stateDir,
        })
        expect(await broker.listReceipts()).toEqual([])
      } finally {
        f.cleanup()
      }
    },
  )

  nativeTest(
    'model envelopes, arbitrary target forms, ambiguous literal spans and missing producer opt-in never stage',
    async () => {
      const f = fixture()
      try {
        const operator = f.host()
        expect(
          await new MemoryV2OperatorService(f.repository)
            .reviewedProposals(projectId)
            .select(target),
        ).toEqual(unavailable('unsupported-target'))
        for (const path of [
          '../knowledge.md',
          '/knowledge.md',
          'docs/knowledge.md',
          'AGENTS.md',
          '*.md',
        ]) {
          expect(await operator.select({ ...target, path })).toEqual(
            unavailable('unsupported-target'),
          )
        }
        expect(
          await operator.select({ ...target, projectId: otherProject }),
        ).toEqual(refusal('foreign-project'))
        expect(await operator.select(map)).toEqual(
          unavailable('unsupported-target'),
        )
        writeFileSync(f.path, 'Old\nOld\n')
        const { selectionId } = outcome(
          await operator.select(target),
          'selected',
        )
        expect(
          await operator.stage(selectionId, {
            action: 'replace',
            before: 'Old',
            after: '',
          }),
        ).toEqual(refusal('ambiguous-match'))
        expect(
          await operator.stage(selectionId, {
            action: 'replace',
            before: 'old',
            after: '',
          }),
        ).toEqual(refusal('match-not-found'))
        expect(
          await operator.stage(selectionId, {
            ...change,
            selector: { startLine: 1 },
            verification: 'approved',
          }),
        ).toEqual(refusal('invalid-request'))
        expect(
          await operator.stage(selectionId, { action: 'rebuild-derived' }),
        ).toEqual(unavailable('unsupported-action'))
        expect(
          await operator.stage(selectionId, { ...change, after: '\uD800' }),
        ).toEqual(refusal('invalid-request'))
        expect(f.read()).toBe('Old\nOld\n')
        expect(existsSync(f.stateDir)).toBe(false)
      } finally {
        f.cleanup()
      }
    },
  )

  nativeTest(
    'refuses symlink and hard-link aliases, read-only modes, invalid UTF-8 and a missing target',
    async () => {
      const f = fixture()
      try {
        const op = f.host()
        const other = join(f.temp, 'outside.md')
        writeFileSync(other, original)
        rmSync(f.path)
        expect(await op.select(target)).toEqual(refusal('target-not-found'))
        symlinkSync(other, f.path)
        expect(await op.select(target)).toEqual(unavailable('repository-read'))
        rmSync(f.path)
        linkSync(other, f.path)
        expect(await op.select(target)).toEqual(unavailable('repository-read'))
        rmSync(f.path)
        writeFileSync(f.path, Buffer.from([0xff]))
        expect(await op.select(target)).toEqual(unavailable('repository-read'))
        writeFileSync(f.path, original)
        chmodSync(f.path, 0o440)
        expect(await op.select(target)).toEqual(refusal('denied'))
        expect(readFileSync(other, 'utf8')).toBe(original)
        expect(existsSync(f.stateDir)).toBe(false)
      } finally {
        f.cleanup()
      }
    },
  )

  nativeTest(
    'a review outage after the native write is partial; recheck is read-only and cannot replay',
    async () => {
      const f = fixture()
      try {
        let allowReadback = false
        const op = f.host({
          name: 'review-unavailable',
          evaluate: ({ operation }) => ({
            allowed:
              operation !== 'read' || allowReadback || f.read() !== updated,
          }),
        })
        const { proposalId, approvalId } = await prepare(op)
        expect(await op.apply(proposalId, approvalId)).toMatchObject({
          outcome: 'partial',
          recovery: 'verify',
        })
        expect(f.read()).toBe(updated)
        expect(await op.apply(proposalId, approvalId)).toEqual(
          refusal('replayed'),
        )
        expect(await op.verify(proposalId)).toEqual(refusal('denied'))
        allowReadback = true
        expect(await f.host().verify(proposalId)).toMatchObject({
          outcome: 'verified',
          review: { status: 'pending' },
        })
        expect(f.read()).toBe(updated)
      } finally {
        f.cleanup()
      }
    },
  )

  nativeTest(
    'only the pinned offline signer can review this native receipt and exact live bytes',
    async () => {
      const f = fixture()
      try {
        const op = f.host()
        const { proposalId, approvalId } = await prepare(op)
        expect(await op.review(proposalId)).toEqual(
          refusal('receipt-not-found'),
        )
        expect(await op.attest(proposalId, { verdict: 'LOOKS_GOOD' })).toEqual(
          refusal('invalid-request'),
        )
        expect(existsSync(f.stateDir)).toBe(false)
        expect((await op.apply(proposalId, approvalId)).outcome).toBe('applied')
        expect(await op.review(proposalId)).toEqual(
          unavailable('reviewer-unavailable'),
        )
        const reviewer = generateKeyPairSync('ed25519')
        const foreign = generateKeyPairSync('ed25519')
        const keyPath = join(f.stateDir, 'reviewed-memory-reviewer.pub')
        const publicKey = (key: typeof reviewer) =>
          key.publicKey
            .export({ type: 'spki', format: 'der' })
            .toString('base64url')
        writeFileSync(keyPath, publicKey(reviewer), { mode: 0o600 })
        const reopened = f.host()
        const packet = outcome(
          await reopened.review(proposalId),
          'review-request',
        )
        expect(packet.receipt.afterDigest).toBe(hash(updated))
        const makeSignature = (bytes: string, key = reviewer) =>
          sign(
            null,
            Buffer.from(packet.signingPrefix + bytes),
            key.privateKey,
          ).toString('base64url')
        expect(
          await reopened.attest(proposalId, makeSignature(original)),
        ).toEqual(refusal('invalid-attestation'))
        expect(
          await reopened.attest(proposalId, makeSignature(updated, foreign)),
        ).toEqual(refusal('invalid-attestation'))
        expect(
          await f
            .host(undefined, otherProject)
            .attest(proposalId, makeSignature(updated)),
        ).toEqual(refusal('receipt-not-found'))
        expect(await reopened.verify(proposalId)).toMatchObject({
          review: { status: 'pending', reason: 'not-attested' },
        })
        const signed = makeSignature(updated)
        const [first, second] = await Promise.all([
          reopened.attest(proposalId, signed),
          reopened.attest(proposalId, signed),
        ])
        expect(
          [first, second].filter((result) => result.outcome === 'reviewed'),
        ).toHaveLength(1)
        expect(await reopened.attest(proposalId, signed)).toEqual(
          refusal('replayed'),
        )
        expect(await f.host().verify(proposalId)).toMatchObject({
          outcome: 'verified',
          review: {
            status: 'independently-verified',
            fingerprint: packet.fingerprint,
            signer: packet.signer,
          },
        })
        const inputs = JSON.stringify({
          cwd: f.cwd,
          stateDir: f.stateDir,
          projectId,
          proposalId,
          approvalId,
        })
        const child = Bun.spawn(
          [
            process.execPath,
            '--no-env-file',
            '--no-install',
            '--eval',
            `
            import { MemoryV2OperatorService } from ${JSON.stringify(new URL('../operator-service.ts', import.meta.url).href)};
            const { cwd, stateDir, projectId, proposalId, approvalId } = ${inputs};
            const service = new MemoryV2OperatorService({}, { cwd, projectId, getStateDir: () => stateDir }).reviewedProposals(projectId);
            console.log(JSON.stringify({ verified: await service.verify(proposalId), replay: await service.apply(proposalId, approvalId) }));
          `,
          ],
          { cwd: f.cwd, stdout: 'pipe', stderr: 'pipe', env: {} },
        )
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        if (code !== 0) throw new Error(stderr)
        expect(JSON.parse(stdout)).toMatchObject({
          verified: {
            outcome: 'verified',
            review: {
              status: 'independently-verified',
              fingerprint: packet.fingerprint,
            },
          },
          replay: refusal('approval-required'),
        })

        const otherRoot = join(f.temp, 'foreign-project')
        mkdirSync(otherRoot)
        writeFileSync(join(otherRoot, 'knowledge.md'), original, {
          mode: 0o640,
        })
        const other = f.host(undefined, projectId, otherRoot)
        const identical = await prepare(other)
        expect(
          (await other.apply(identical.proposalId, identical.approvalId))
            .outcome,
        ).toBe('applied')
        expect(readFileSync(join(otherRoot, 'knowledge.md'), 'utf8')).toBe(
          updated,
        )
        expect(await other.attest(identical.proposalId, signed)).toEqual(
          refusal('invalid-attestation'),
        )

        writeFileSync(keyPath, publicKey(foreign), { mode: 0o600 })
        expect(await f.host().verify(proposalId)).toMatchObject({
          review: { status: 'pending', reason: 'attestation-invalid' },
        })
        writeFileSync(keyPath, publicKey(reviewer), { mode: 0o600 })

        const next = await prepare(reopened, target, {
          action: 'replace',
          before: 'Keep',
          after: 'Retain',
        })
        expect(
          (await reopened.apply(next.proposalId, next.approvalId)).outcome,
        ).toBe('applied')
        expect(await reopened.attest(next.proposalId, signed)).toEqual(
          refusal('invalid-attestation'),
        )
        expect(await reopened.verify(proposalId)).toEqual(refusal('stale'))
        expect(f.read()).toBe(updated.replace('Keep', 'Retain'))
      } finally {
        f.cleanup()
      }
    },
  )

  nativeTest(
    'edited or missing native custody never falls back to matching bytes or a broker initialization',
    async () => {
      const f = fixture()
      try {
        const op = f.host()
        const { proposalId, approvalId } = await prepare(op)
        expect((await op.apply(proposalId, approvalId)).outcome).toBe('applied')
        const archive = join(f.stateDir, 'reviewed-memory-postimages-v1')
        const locator = join(archive, readdirSync(archive)[0]!)
        const bytes = readFileSync(locator, 'utf8')
        const value = JSON.parse(bytes)
        writeFileSync(
          locator,
          JSON.stringify({ ...value, kind: 'derived-map' }),
        )
        expect(await f.host().verify(proposalId)).toEqual(
          unavailable('receipt-mismatch'),
        )
        writeFileSync(locator, bytes)
        const receipts = join(
          f.stateDir,
          value.repositoryId,
          'mutation-brokers',
          value.workspaceId,
          'receipts',
        )
        rmSync(receipts, { recursive: true })
        expect(await f.host().verify(proposalId)).toEqual(
          unavailable('receipt-unconfirmed'),
        )
        expect(existsSync(receipts)).toBe(false)
        expect(await f.host().apply(proposalId, approvalId)).toEqual(
          refusal('approval-required'),
        )
        expect(f.read()).toBe(updated)
      } finally {
        f.cleanup()
      }
    },
  )

  nativeTest(
    'rebuilds only an opted-in outline from the exact same-file basis; no editable producer payload',
    async () => {
      const f = fixture()
      try {
        const source =
          '# Heading\r\n```js\n# Not a heading\n```\n## Café\r\n\r\n'
        const seed = `${source}${open}\r\nold outline\r\n${close}\r\n`
        writeFileSync(f.path, seed)
        const op = f.host()
        const file = outcome(await op.select(target), 'selected')
        expect(
          await op.stage(file.selectionId, {
            action: 'replace',
            before: 'old outline',
            after: 'manual map',
          }),
        ).toEqual(unavailable('unsupported-target'))
        const selected = outcome(await op.select(map), 'selected')
        expect(
          await op.stage(selected.selectionId, {
            action: 'rebuild-derived',
            replacement: 'model graph',
          }),
        ).toEqual(refusal('invalid-request'))
        const rebuild = { action: 'rebuild-derived' }
        const stale = await prepare(op, map, rebuild)
        const amended = seed.replace('# Heading', '# Changed')
        writeFileSync(f.path, amended)
        expect(await op.apply(stale.proposalId, stale.approvalId)).toEqual(
          refusal('stale'),
        )
        expect(f.read()).toBe(amended)
        expect(existsSync(f.stateDir)).toBe(false)
        const fresh = await prepare(op, map, rebuild)
        const same = await prepare(f.host(), map, rebuild)
        expect(same.proposalId).toBe(fresh.proposalId)
        const proposal = fresh.preview.proposal
        if (!('delta' in proposal)) throw new Error('Expected a file delta')
        expect(proposal.delta.after).toContain('"title": "Changed"')
        expect(proposal.delta.after).toContain('"title": "Café"')
        expect(proposal.delta.after).not.toContain('Not a heading')
        expect(proposal.delta.before).toBe('old outline\r\n')
        expect(
          (await op.apply(fresh.proposalId, fresh.approvalId)).outcome,
        ).toBe('applied')
        expect(f.read()).toBe(
          amended.replace(proposal.delta.before, proposal.delta.after),
        )
        expect((await op.verify(fresh.proposalId)).outcome).toBe('verified')
        const current = outcome(await op.select(map), 'selected')
        expect(await op.stage(current.selectionId, rebuild)).toEqual(
          refusal('no-change'),
        )
        expect(await op.apply(fresh.proposalId, fresh.approvalId)).toEqual(
          refusal('replayed'),
        )
        expect(existsSync(join(f.cwd, '.codebuff-index'))).toBe(false)
      } finally {
        f.cleanup()
      }
    },
  )
})
