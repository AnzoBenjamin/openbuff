export const WORKSPACE_EXTENSION_API_VERSION = 1

export type WorkspaceExtensionCapability =
  | 'document-provider'
  | 'panel'
  | 'command'
  | 'diagnostics'
  | 'review-source'

const ALLOWED_CAPABILITIES = new Set<string>([
  'document-provider',
  'panel',
  'command',
  'diagnostics',
  'review-source',
])

export type WorkspaceExtensionManifest = Readonly<{
  id: string
  name: string
  minApiVersion: number
  maxApiVersion: number
  requestedCapabilities: readonly string[]
}>

export type WorkspaceExtensionDiagnostic = Readonly<{
  path: string
  line: number
  severity: 'error' | 'warning' | 'info'
  message: string
}>

export type WorkspaceExtensionAdapter = Readonly<{
  manifest: WorkspaceExtensionManifest
  provideDocument?: (uri: string) => Promise<{ title: string; text: string }> | { title: string; text: string }
  providePanel?: () => Promise<{ title: string; lines: readonly string[] }> | { title: string; lines: readonly string[] }
  provideDiagnostics?: () => Promise<readonly WorkspaceExtensionDiagnostic[]> | readonly WorkspaceExtensionDiagnostic[]
  runCommand?: (commandId: string) => Promise<{ ok: boolean; notice?: string }> | { ok: boolean; notice?: string }
}>

export type ExtensionRegistrationResult =
  | Readonly<{
      ok: true
      id: string
      grantedCapabilities: readonly WorkspaceExtensionCapability[]
    }>
  | Readonly<{
      ok: false
      code:
        | 'INCOMPATIBLE_API_VERSION'
        | 'FORBIDDEN_CAPABILITY'
        | 'DUPLICATE_EXTENSION'
        | 'INVALID_MANIFEST'
      reason: string
    }>

const MAX_PANEL_LINES = 200
const MAX_DIAGNOSTICS = 200
const MAX_DOCUMENT_BYTES = 256 * 1024

export function createWorkspaceExtensionRegistry(
  hostApiVersion: number = WORKSPACE_EXTENSION_API_VERSION,
) {
  const registered = new Map<
    string,
    { adapter: WorkspaceExtensionAdapter; granted: ReadonlySet<WorkspaceExtensionCapability> }
  >()

  const register = (adapter: WorkspaceExtensionAdapter): ExtensionRegistrationResult => {
    const { manifest } = adapter
    if (!manifest.id || !/^[a-z0-9._-]+$/i.test(manifest.id) || !manifest.name.trim()) {
      return {
        ok: false,
        code: 'INVALID_MANIFEST',
        reason: 'Extension manifest must include a valid id and non-empty name.',
      }
    }
    if (registered.has(manifest.id)) {
      return {
        ok: false,
        code: 'DUPLICATE_EXTENSION',
        reason: `Extension "${manifest.id}" is already registered.`,
      }
    }
    if (hostApiVersion < manifest.minApiVersion || hostApiVersion > manifest.maxApiVersion) {
      return {
        ok: false,
        code: 'INCOMPATIBLE_API_VERSION',
        reason: `Extension "${manifest.id}" requires API ${manifest.minApiVersion}..${manifest.maxApiVersion}, but host provides ${hostApiVersion}.`,
      }
    }

    const granted: WorkspaceExtensionCapability[] = []
    for (const cap of manifest.requestedCapabilities) {
      if (!ALLOWED_CAPABILITIES.has(cap)) {
        return {
          ok: false,
          code: 'FORBIDDEN_CAPABILITY',
          reason: `Capability "${cap}" is forbidden; workspace extensions cannot request arbitrary shell or direct filesystem mutation.`,
        }
      }
      granted.push(cap as WorkspaceExtensionCapability)
    }

    const grantedList = Object.freeze(Array.from(new Set(granted)))
    registered.set(manifest.id, { adapter, granted: new Set(grantedList) })
    return { ok: true, id: manifest.id, grantedCapabilities: grantedList }
  }

  const readDocument = async (
    extensionId: string,
    uri: string,
  ): Promise<{ ok: true; title: string; text: string; truncated: boolean } | { ok: false; reason: string }> => {
    const entry = registered.get(extensionId)
    if (!entry) return { ok: false, reason: `Unknown extension "${extensionId}".` }
    if (!entry.granted.has('document-provider') || !entry.adapter.provideDocument) {
      return { ok: false, reason: `Extension "${extensionId}" is not granted document-provider.` }
    }
    try {
      const result = await entry.adapter.provideDocument(uri)
      const bytes = Buffer.byteLength(result.text, 'utf8')
      if (bytes > MAX_DOCUMENT_BYTES) {
        return {
          ok: true,
          title: result.title,
          text: Buffer.from(result.text, 'utf8').subarray(0, MAX_DOCUMENT_BYTES).toString('utf8'),
          truncated: true,
        }
      }
      return { ok: true, title: result.title, text: result.text, truncated: false }
    } catch (error) {
      return {
        ok: false,
        reason: `Extension "${extensionId}" document provider failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  const collectDiagnostics = async (): Promise<{
    diagnostics: readonly (WorkspaceExtensionDiagnostic & { extensionId: string })[]
    errors: readonly { extensionId: string; reason: string }[]
  }> => {
    const diagnostics: (WorkspaceExtensionDiagnostic & { extensionId: string })[] = []
    const errors: { extensionId: string; reason: string }[] = []
    for (const [id, entry] of registered.entries()) {
      if (!entry.granted.has('diagnostics') || !entry.adapter.provideDiagnostics) continue
      try {
        const items = await entry.adapter.provideDiagnostics()
        for (const item of items.slice(0, MAX_DIAGNOSTICS)) {
          diagnostics.push({ ...item, extensionId: id })
        }
      } catch (error) {
        errors.push({
          extensionId: id,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { diagnostics: Object.freeze(diagnostics), errors: Object.freeze(errors) }
  }

  const renderPanel = async (
    extensionId: string,
  ): Promise<{ ok: true; title: string; lines: readonly string[]; truncated: boolean } | { ok: false; reason: string }> => {
    const entry = registered.get(extensionId)
    if (!entry) return { ok: false, reason: `Unknown extension "${extensionId}".` }
    if (!entry.granted.has('panel') || !entry.adapter.providePanel) {
      return { ok: false, reason: `Extension "${extensionId}" is not granted panel.` }
    }
    try {
      const panel = await entry.adapter.providePanel()
      const truncated = panel.lines.length > MAX_PANEL_LINES
      return {
        ok: true,
        title: panel.title,
        lines: Object.freeze(panel.lines.slice(0, MAX_PANEL_LINES)),
        truncated,
      }
    } catch (error) {
      return {
        ok: false,
        reason: `Extension "${extensionId}" panel failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  const list = () =>
    Object.freeze(
      Array.from(registered.entries()).map(([id, entry]) =>
        Object.freeze({
          id,
          name: entry.adapter.manifest.name,
          capabilities: Object.freeze(Array.from(entry.granted)),
        }),
      ),
    )

  return { register, readDocument, collectDiagnostics, renderPanel, list }
}
