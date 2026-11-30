import { expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runReviewedMemoryCommand } from '../reviewed-memory-command'
import { openBunSQLiteMemoryRepository } from '../../services/memory-v2/bun-sqlite-memory-repository'
import { ProjectMemoryV2Provider } from '../../services/memory-v2/provider'

const nativeTest = process.platform === 'linux' ? test : test.skip
const authority = {
  effective: 'sqlite-v2-opt-in',
  requested: 'sqlite-v2-opt-in',
} as const

nativeTest(
  'memory operator CLI previews exact bytes, applies only via its local broker and rebuilds only the fixed outline',
  async () => {
    const temp = realpathSync(
      mkdtempSync(join(tmpdir(), 'reviewed-memory-cli-workspace-')),
    )
    const root = join(temp, 'project')
    const stateDir = join(temp, 'harness')
    const provider = new ProjectMemoryV2Provider(
      (cwd) => openBunSQLiteMemoryRepository({ repositoryRoot: cwd }),
      () => stateDir,
    )
    try {
      mkdirSync(root)
      const file = join(root, 'knowledge.md')
      const original =
        '# Heading\r\nBefore café\n\n<!-- openbuff:knowledge-outline:v1 -->\nold\n<!-- /openbuff:knowledge-outline:v1 -->\n'
      writeFileSync(file, original)
      const opened = await provider.open(root, authority)
      if (opened.status !== 'available')
        throw new Error('fixture store did not open')
      const { projectId } = opened
      await opened.release()
      let openedByCommand = 0
      const getProvider = () => {
        openedByCommand++
        return provider.open(root, authority)
      }
      const run = async (input: string) => {
        const block = await runReviewedMemoryCommand(
          input.replace(/^\/memory /, ''),
          getProvider,
        )
        if (block.state !== 'report')
          throw new Error('Expected an operator report')
        return {
          text: block.lines.join('\n'),
          next: block.insertCommands?.[0]?.command,
          lines: block.lines,
          tone: block.tone,
        }
      }
      for (const input of [
        `operator select-file ${projectId} ../knowledge.md`,
        `operator select-file ${projectId} 'knowledge.md'`,
        `operator select-map ${projectId} graph`,
        'operator stage {"action":"replace","target":"knowledge.md","verification":"supported"}',
      ]) {
        const refused = await run(input)
        expect(refused.tone).toBe('warning')
        expect(refused.next).toBeUndefined()
      }
      expect(openedByCommand).toBe(0)

      async function preview(select: string, request: string) {
        const selected = await run(select)
        const id = selected.text.match(/selection:[a-f0-9]{48}/)?.[0]
        if (!id) throw new Error(selected.text)
        const staged = await run(`operator stage ${id} ${request}`)
        if (!staged.next) throw new Error(staged.text)
        const result = await run(staged.next)
        if (!result.next) throw new Error(result.text)
        return result
      }
      const exact = 'After  café\r\n' + 'x'.repeat(220) + '\n'
      const edit = await preview(
        `operator select-file ${projectId} knowledge.md`,
        `replace ${JSON.stringify({ before: 'Before café\n', after: exact })}`,
      )
      expect(edit.text).toContain('knowledge.md')
      expect(edit.text).toContain('After digest: sha256:')
      const segments = edit.lines.flatMap((line) => {
        const part = line.match(/^After bytes \d+: (".*")$/)
        return part ? [JSON.parse(part[1]!) as string] : []
      })
      expect(segments.join('')).toBe(exact)
      expect(
        edit.lines
          .filter((line) => /^(Before|After) bytes/.test(line))
          .every((line) => line.length <= 120),
      ).toBe(true)
      expect(readFileSync(file, 'utf8')).toBe(original)
      expect(existsSync(stateDir)).toBe(false)

      const approval = await run(edit.next!)
      const apply = approval.next!
      expect(apply).toMatch(/^\/memory operator apply /)
      expect(readFileSync(file, 'utf8')).toBe(original)
      const applied = await run(apply)
      expect(applied.text).toContain('Outcome: applied.')
      expect(applied.text).toContain('Independent review: pending')
      expect(applied.next).toMatch(/^\/memory operator verify /)
      const updated = original.replace('Before café\n', exact)
      expect(readFileSync(file, 'utf8')).toBe(updated)
      expect((await run(apply)).text).toContain('replayed')
      await provider.close()
      const verified = await run(applied.next!)
      expect(verified.text).toContain('Outcome: verified.')
      expect(verified.next).toMatch(/^\/memory operator review /)
      expect((await run(verified.next!)).text).toContain('reviewer-unavailable')
      const reviewer = generateKeyPairSync('ed25519')
      writeFileSync(
        join(stateDir, 'reviewed-memory-reviewer.pub'),
        reviewer.publicKey
          .export({ type: 'spki', format: 'der' })
          .toString('base64url'),
        { mode: 0o600 },
      )
      const request = await run(verified.next!)
      const [domain, fingerprint] = request.lines.flatMap((line) => {
        const match = /^Signing prefix line [12]: (.+)$/.exec(line)
        return match ? [match[1]!] : []
      })
      expect(domain).toBe('openbuff-memory-postimage-review-v1')
      expect(fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/)
      const proposalId = verified.next!.split(' ').at(-1)!
      expect(
        (await run(`operator attest ${proposalId} LOOKS_GOOD`)).text,
      ).toContain('Usage:')
      const exactFile = readFileSync(file)
      expect(exactFile.toString('utf8')).toBe(updated)
      const signature = sign(
        null,
        Buffer.concat([Buffer.from(`${domain}\n${fingerprint}\n`), exactFile]),
        reviewer.privateKey,
      ).toString('base64url')
      const attest = `operator attest ${proposalId} ${signature}`
      expect((await run(attest)).text).toContain('Outcome: reviewed.')
      expect((await run(attest)).text).toContain('replayed')
      await provider.close()
      expect((await run(applied.next!)).text).toContain(
        'Independent review: verified by offline key',
      )
      expect(readFileSync(file, 'utf8')).toBe(updated)

      const map = await preview(
        `operator select-map ${projectId} knowledge-outline-v1`,
        'rebuild-derived',
      )
      expect(map.text).toContain('knowledge-outline-v1')
      const mapApproval = await run(map.next!)
      expect(readFileSync(file, 'utf8')).toBe(updated)
      expect((await run(mapApproval.next!)).text).toContain('Outcome: applied.')
      const rebuilt = readFileSync(file, 'utf8')
      expect(rebuilt).toContain('"title": "Heading"')
      expect(rebuilt).not.toContain('\nold\n')
      expect(existsSync(join(root, '.codebuff-index'))).toBe(false)

      await provider.close()
      const restarted = await run(apply)
      expect(restarted.text).toContain('approval-required')
      expect((await run(applied.next!)).text).toContain('refused (stale)')
      expect(readFileSync(file, 'utf8')).toBe(rebuilt)
    } finally {
      await provider.close()
      rmSync(temp, { recursive: true, force: true })
    }
  },
)
