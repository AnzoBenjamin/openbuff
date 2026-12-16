import { describe, expect, test } from 'bun:test'

import {
  WORKSPACE_EXTENSION_API_VERSION,
  createWorkspaceExtensionRegistry,
} from '../workspace-extensions'

describe('P11 capability-based workspace extension API', () => {
  test('registers compatible adapters with explicit capability grants and refuses shell/fs-write', () => {
    const registry = createWorkspaceExtensionRegistry(WORKSPACE_EXTENSION_API_VERSION)

    expect(
      registry.register({
        manifest: {
          id: 'bad-shell-ext',
          name: 'Arbitrary Shell',
          minApiVersion: 1,
          maxApiVersion: 1,
          requestedCapabilities: ['panel', 'shell'],
        },
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN_CAPABILITY' })

    expect(
      registry.register({
        manifest: {
          id: 'future-ext',
          name: 'Future Only',
          minApiVersion: 2,
          maxApiVersion: 3,
          requestedCapabilities: ['panel'],
        },
      }),
    ).toMatchObject({ ok: false, code: 'INCOMPATIBLE_API_VERSION' })

    const ok = registry.register({
      manifest: {
        id: 'lint-diag',
        name: 'Lint Diagnostics',
        minApiVersion: 1,
        maxApiVersion: 2,
        requestedCapabilities: ['diagnostics', 'document-provider'],
      },
      provideDiagnostics: () => [
        { path: 'src/app.ts', line: 12, severity: 'warning', message: 'Unused import' },
      ],
      provideDocument: (uri) => ({ title: uri, text: 'hello world' }),
    })
    expect(ok).toEqual({
      ok: true,
      id: 'lint-diag',
      grantedCapabilities: ['diagnostics', 'document-provider'],
    })
  })

  test('isolates failing adapters and enforces projection bounds', async () => {
    const registry = createWorkspaceExtensionRegistry(1)
    registry.register({
      manifest: {
        id: 'healthy',
        name: 'Healthy',
        minApiVersion: 1,
        maxApiVersion: 1,
        requestedCapabilities: ['diagnostics', 'panel'],
      },
      provideDiagnostics: () => [
        { path: 'a.ts', line: 1, severity: 'error', message: 'Boom' },
      ],
      providePanel: () => ({
        title: 'Big Panel',
        lines: Array.from({ length: 250 }, (_, i) => `line ${i}`),
      }),
    })
    registry.register({
      manifest: {
        id: 'crashing',
        name: 'Crashing',
        minApiVersion: 1,
        maxApiVersion: 1,
        requestedCapabilities: ['diagnostics'],
      },
      provideDiagnostics: () => {
        throw new Error('adapter exploded')
      },
    })

    const collected = await registry.collectDiagnostics()
    expect(collected.diagnostics).toHaveLength(1)
    expect(collected.diagnostics[0]?.extensionId).toBe('healthy')
    expect(collected.errors).toEqual([{ extensionId: 'crashing', reason: 'adapter exploded' }])

    const panel = await registry.renderPanel('healthy')
    expect(panel.ok).toBe(true)
    if (panel.ok) {
      expect(panel.lines).toHaveLength(200)
      expect(panel.truncated).toBe(true)
    }
  })

  test('truncates 256 KiB documents on UTF-8 codepoint boundaries and strips VT/BiDi controls from adapter errors', async () => {
    const registry = createWorkspaceExtensionRegistry(1)
    // 262143 ASCII bytes + 3-byte CJK character '界' crosses the 262144-byte (256 KiB) boundary mid-codepoint.
    const boundaryDoc = 'a'.repeat(256 * 1024 - 1) + '界trailing'
    registry.register({
      manifest: {
        id: 'utf8-and-errors',
        name: 'UTF8 and Errors',
        minApiVersion: 1,
        maxApiVersion: 1,
        requestedCapabilities: ['document-provider', 'panel', 'diagnostics'],
      },
      provideDocument: (uri) => {
        if (uri === 'crash') throw new Error('\x1b[31mboom\x1b[0m\u202e\ninjected')
        return { title: 'Boundary', text: boundaryDoc }
      },
      providePanel: () => {
        throw new Error('panel\u202e\x07crash')
      },
      provideDiagnostics: () => {
        throw new Error('\x1b]8;;https://evil.test\x07diag\x1b]8;;\x07')
      },
    })

    const doc = await registry.readDocument('utf8-and-errors', 'doc')
    expect(doc.ok).toBe(true)
    if (doc.ok) {
      expect(doc.truncated).toBe(true)
      expect(doc.text).not.toContain('\uFFFD')
      expect(Buffer.byteLength(doc.text, 'utf8')).toBe(256 * 1024 - 1)
    }

    const failedDoc = await registry.readDocument('utf8-and-errors', 'crash')
    expect(failedDoc).toEqual({
      ok: false,
      reason: 'Extension "utf8-and-errors" document provider failed: boom injected',
    })

    const failedPanel = await registry.renderPanel('utf8-and-errors')
    expect(failedPanel).toEqual({
      ok: false,
      reason: 'Extension "utf8-and-errors" panel failed: panel crash',
    })

    const collected = await registry.collectDiagnostics('utf8-and-errors')
    expect(collected.errors).toEqual([{ extensionId: 'utf8-and-errors', reason: 'diag' }])
  })
})
