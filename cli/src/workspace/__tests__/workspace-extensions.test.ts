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
})
