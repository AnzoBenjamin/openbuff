import { useKeyboard } from '@opentui/react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { loadProviderConfigSync } from '@openbuff/sdk'
import { OutputReaderScreen } from './output-reader-screen'
import { createTextDocument } from '../utils/output-document'
import { Button } from './button'
import { sliceTextCells } from '../utils/text-boundaries'
import {
  OPENAI_COMPATIBLE_API_LABELS,
  parseCustomOpenbuffProviderType,
  testProviderConnection,
  validateCustomOpenbuffProvider,
  type CustomOpenbuffProvider,
} from '../utils/openbuff-provider'
import {
  runProviderDiagnostics,
  type ProviderDiagnostic,
} from '../utils/provider-diagnostics'

import { MultilineInput } from './multiline-input'
import { SelectableList, type SelectableListItem } from './selectable-list'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import { getSystemProcessEnv } from '../utils/env'
import { createTextPasteHandler } from '../utils/strings'

import type { KeyEvent } from '@opentui/core'

export type ProviderPickerPresetId =
  | 'opencode-go'
  | 'opencode-go-legacy'
  | 'opencode-console'
  | 'openrouter'
  | 'openai'
  | 'anthropic'
  | 'ollama'
  | 'codex'
  | 'glm'
  | 'bedrock'
  | 'freemodel'

export type ProviderPickerSelection =
  | { type: 'test-connections' }
  | { type: 'preset'; preset: ProviderPickerPresetId }
  | { type: 'connect-codex' }
  | {
      type: 'custom'
      provider: CustomOpenbuffProvider
    }
  | { type: 'cancel' }

export type ProviderPickerPreset = {
  id: ProviderPickerPresetId
  label: string
  description: string
  category: 'Subscriptions' | 'API Providers'
  env?: string
  aliases?: string[]
  available?: boolean
}

const DEFAULT_PRESETS: ProviderPickerPreset[] = [
  {
    id: 'opencode-go',
    label: 'OpenCode Go',
    description:
      'OpenCode Go subscription with Chat Completions, Responses, and Anthropic Messages.',
    env: 'OPENCODE_API_KEY',
    category: 'Subscriptions',
    aliases: ['opencode', 'go', 'zai', 'glm', 'kimi', 'qwen'],
  },
  {
    id: 'opencode-console',
    label: 'OpenCode Console',
    description: 'Pay-as-you-go OpenCode Console access, separate from a Go subscription.',
    env: 'OPENCODE_API_KEY',
    category: 'API Providers',
    aliases: ['zen', 'pay as you go'],
  },
  {
    id: 'opencode-go-legacy',
    label: 'OpenCode Go (legacy)',
    description: 'Use only with a legacy Go endpoint or an existing OPENCODE_GO_API_KEY setup.',
    env: 'OPENCODE_GO_API_KEY',
    category: 'Subscriptions',
    aliases: ['old go', 'legacy'],
  },
  {
    id: 'codex',
    label: 'Codex / ChatGPT',
    description: 'Connect a ChatGPT subscription with the existing OAuth flow.',
    category: 'Subscriptions',
    aliases: ['chatgpt', 'chat gpt', 'oauth'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    description: 'OpenAI Platform: Responses by default; Chat Completions is also available.',
    env: 'OPENAI_API_KEY',
    category: 'API Providers',
    aliases: ['gpt'],
  },
  {
    id: 'anthropic',
    label: 'Anthropic / Claude',
    description:
      'Claude models through the native Anthropic Messages API or compatible gateways.',
    env: 'ANTHROPIC_API_KEY',
    category: 'API Providers',
    aliases: ['anthropic', 'claude', 'sonnet', 'opus'],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    description: 'Use any OpenRouter model with your OpenRouter API key.',
    env: 'OPENROUTER_API_KEY',
    category: 'API Providers',
    aliases: ['router', 'open router'],
  },
  {
    id: 'ollama',
    label: 'Ollama',
    description: 'Local Ollama models, usually without an API key.',
    category: 'API Providers',
    aliases: ['local'],
  },
  {
    id: 'glm',
    label: 'GLM / Z.ai',
    description: 'GLM OpenAI-compatible endpoint for coding plans.',
    env: 'GLM_API_KEY',
    category: 'API Providers',
    aliases: ['zai', 'z.ai', 'bigmodel'],
  },
  {
    id: 'bedrock',
    label: 'AWS Bedrock',
    description:
      'AWS Bedrock OpenAI-compatible endpoint. Update baseURL to your region.',
    env: 'AWS_BEARER_TOKEN_BEDROCK',
    category: 'API Providers',
    aliases: ['aws', 'amazon bedrock', 'bedrock'],
  },
  {
    id: 'freemodel',
    label: 'Free Model',
    description:
      'Free Model endpoints for GPT and Claude-compatible coding models.',
    env: 'FREEMODEL_API_KEY',
    category: 'API Providers',
    aliases: ['freemodel', 'free model', 'gpt-5.5-free'],
  },
]

type EditableCustomField =
  | 'id'
  | 'providerType'
  | 'baseURL'
  | 'apiKeyEnv'
  | 'models'
type CustomField = EditableCustomField | 'api' | 'review'

type CustomProviderDraft = {
  id: string
  providerType: string
  baseURL: string
  apiKeyEnv: string
  models: string
}

type PickerItem =
  | (ProviderPickerPreset & { kind: 'preset' })
  | {
      kind: 'test'
      id: 'test-connections'
      label: string
      description: string
      category: 'Diagnostics'
      env?: undefined
      aliases: string[]
    }
  | {
      kind: 'custom'
      id: 'custom'
      label: string
      description: string
      category: 'Custom'
      env?: undefined
      aliases: string[]
    }

type DisplayRow =
  | { type: 'header'; label: string }
  | { type: 'item'; item: PickerItem; selectableIndex: number }

type Props = {
  presets?: ProviderPickerPreset[]
  onSelect: (selection: ProviderPickerSelection) => void | Promise<void>
  diagnosticsDependencies?: {
    providers: () => string[]
    check: typeof testProviderConnection
  }
}

const FIELD_LABELS: Record<EditableCustomField, string> = {
  id: 'Provider id',
  providerType: 'Provider type (openai-compatible or anthropic-compatible)',
  baseURL: 'Base URL',
  apiKeyEnv: 'API key environment variable name (not the key; blank for none)',
  models: 'Models (comma-separated)',
}

const OPENAI_FIELD_ORDER: CustomField[] = [
  'id',
  'providerType',
  'api',
  'baseURL',
  'apiKeyEnv',
  'models',
  'review',
]
const ANTHROPIC_FIELD_ORDER = OPENAI_FIELD_ORDER.filter(
  (field) => field !== 'api',
)

const CUSTOM_API_OPTIONS: Array<
  SelectableListItem & {
    config: Pick<CustomOpenbuffProvider, 'apis' | 'defaultApi'>
  }
> = [
  {
    id: 'chat-completions',
    label: OPENAI_COMPATIBLE_API_LABELS['chat-completions'],
    secondary: 'Legacy default',
    config: {}, // Retain the legacy behavior and config shape for the default.
  },
  {
    id: 'responses',
    label: OPENAI_COMPATIBLE_API_LABELS.responses,
    config: { apis: ['responses'], defaultApi: 'responses' },
  },
  {
    id: 'both',
    label: 'Both',
    secondary: 'Chat Completions by default; choose either in /models',
    config: {
      apis: ['chat-completions', 'responses'],
      defaultApi: 'chat-completions',
    },
  },
]

function providerMatches(item: PickerItem, query: string): boolean {
  const haystack = [
    item.id,
    item.label,
    item.description,
    item.env ?? '',
    ...(item.aliases ?? []),
  ]
    .join(' ')
    .toLowerCase()

  return haystack.includes(query.toLowerCase())
}

function normalizeModels(value: string): string[] {
  return value
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean)
}

function customProviderFromDraft(
  draft: CustomProviderDraft,
  type: CustomOpenbuffProvider['type'],
  apiIndex: number,
): CustomOpenbuffProvider {
  const base = {
    id: draft.id.trim(),
    baseURL: draft.baseURL.trim(),
    apiKeyEnv: draft.apiKeyEnv.trim() || undefined,
    models: normalizeModels(draft.models),
  }
  return type === 'openai-compatible'
    ? { ...base, type, ...CUSTOM_API_OPTIONS[apiIndex].config }
    : { ...base, type }
}

function envStatus(env: string | undefined): string | null {
  if (!env) return null
  return getSystemProcessEnv()[env] ? '✓' : '!'
}

function isEditableCustomField(
  field: CustomField,
): field is EditableCustomField {
  return field !== 'api' && field !== 'review'
}

function getCustomFieldOrder(providerType: string): CustomField[] {
  return parseCustomOpenbuffProviderType(providerType) === 'anthropic-compatible'
    ? ANTHROPIC_FIELD_ORDER
    : OPENAI_FIELD_ORDER
}

function getAdjacentCustomField(
  field: CustomField,
  providerType: string,
  direction: -1 | 1,
): CustomField {
  const order = getCustomFieldOrder(providerType)
  const index = Math.max(
    0,
    Math.min(order.length - 1, order.indexOf(field) + direction),
  )
  return order[index]
}

function canSubmitCustomProvider(provider: CustomProviderDraft): boolean {
  return Boolean(
    provider.id.trim() &&
    parseCustomOpenbuffProviderType(provider.providerType) !== null &&
    provider.baseURL.trim() &&
    normalizeModels(provider.models).length > 0,
  )
}

export function ProviderPickerScreen({
  presets,
  onSelect,
  diagnosticsDependencies = {
    providers: () => Object.keys(loadProviderConfigSync().config.providers),
    check: testProviderConnection,
  },
}: Props) {
  const theme = useTheme()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const contentWidth = Math.max(1, terminalWidth - 4)
  const maxRenderedRows = Math.max(1, terminalHeight - 9)

  const allPresets = presets?.length ? presets : DEFAULT_PRESETS
  const visiblePresets = allPresets.filter(
    (preset) => preset.available !== false,
  )

  const [inspectedText, setInspectedText] = useState<string | null>(null)
  const [diagnosticIndex, setDiagnosticIndex] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [diagnostics, setDiagnostics] = useState<ProviderDiagnostic[] | null>(
    null,
  )
  const [diagnosticsRunning, setDiagnosticsRunning] = useState(false)
  const diagnosticsController = useRef<AbortController | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      diagnosticsController.current?.abort()
    }
  }, [])
  const saveSelection = useCallback(
    async (selection: ProviderPickerSelection) => {
      if (saving) return
      setSaving(true)
      setError(null)
      try {
        await onSelect(selection)
      } catch (cause) {
        if (mounted.current)
          setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (mounted.current) setSaving(false)
      }
    },
    [onSelect, saving],
  )
  const startDiagnostics = useCallback(
    async (onlyId?: string) => {
      diagnosticsController.current?.abort()
      const controller = new AbortController()
      diagnosticsController.current = controller
      setError(null)
      try {
        const ids = onlyId ? [onlyId] : diagnosticsDependencies.providers()
        setDiagnostics((rows) =>
          onlyId
            ? (rows ?? []).map((row) =>
                row.id === onlyId
                  ? { ...row, state: 'running', message: `Checking ${row.id}…` }
                  : row,
              )
            : ids.map((id) => ({
                id,
                state: 'running',
                message: `Waiting to check ${id}…`,
              })),
        )
        setDiagnosticsRunning(true)
        await runProviderDiagnostics({
          ids,
          signal: controller.signal,
          check: diagnosticsDependencies.check,
          onResult: (result) => {
            if (mounted.current && !controller.signal.aborted)
              setDiagnostics((rows) =>
                (rows ?? []).map((row) =>
                  row.id === result.id ? result : row,
                ),
              )
          },
        })
      } catch (cause) {
        if (mounted.current && !controller.signal.aborted) {
          setDiagnostics([])
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      } finally {
        if (mounted.current && diagnosticsController.current === controller)
          setDiagnosticsRunning(false)
      }
    },
    [diagnosticsDependencies],
  )
  const cancelDiagnostics = () => {
    diagnosticsController.current?.abort()
    setDiagnosticsRunning(false)
    setDiagnostics(
      (rows) =>
        rows?.map((row) =>
          row.state === 'running'
            ? { ...row, state: 'cancelled', message: `${row.id}: Cancelled` }
            : row,
        ) ?? null,
    )
  }

  const [query, setQuery] = useState('')
  const [queryCursor, setQueryCursor] = useState(0)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [mode, setMode] = useState<'picker' | 'custom'>('picker')
  const [customField, setCustomField] = useState<CustomField>('id')
  const [customCursor, setCustomCursor] = useState(0)
  const [customApiIndex, setCustomApiIndex] = useState(0)
  const [customProvider, setCustomProvider] = useState<CustomProviderDraft>({
    id: '',
    providerType: 'openai-compatible',
    baseURL: '',
    apiKeyEnv: '',
    models: '',
  })

  const filteredItems = useMemo(() => {
    const pickerItems: PickerItem[] = [
      ...visiblePresets.map((preset) => ({
        ...preset,
        kind: 'preset' as const,
      })),
      {
        kind: 'test' as const,
        id: 'test-connections',
        label: 'Check local readiness',
        description:
          'Check local credential availability and cached catalogs without sending a request.',
        category: 'Diagnostics' as const,
        aliases: ['test connections', 'test', 'check', 'validate', 'ping'],
      },
      {
        kind: 'custom' as const,
        id: 'custom',
        label: 'Custom OpenAI/Anthropic-compatible provider',
        description:
          'Enter an id, provider type, supported API, base URL, key environment variable, and model ids.',
        category: 'Custom' as const,
        aliases: [
          'custom',
          'openai compatible',
          'anthropic compatible',
          'claude',
        ],
      },
    ]

    const trimmedQuery = query.trim()
    return trimmedQuery
      ? pickerItems.filter((item) => providerMatches(item, trimmedQuery)).sort((a, b) => Number(b.id === trimmedQuery.toLowerCase()) - Number(a.id === trimmedQuery.toLowerCase()))
      : pickerItems
  }, [query, visiblePresets])

  const displayRows = useMemo<DisplayRow[]>(() => {
    const rows: DisplayRow[] = []
    const categories = Array.from(
      new Set(filteredItems.map((item) => item.category)),
    )
    let selectableIndex = 0

    for (const category of categories) {
      rows.push({ type: 'header', label: category })
      for (const item of filteredItems) {
        if (item.category !== category) continue
        rows.push({ type: 'item', item, selectableIndex })
        selectableIndex++
      }
    }

    return rows
  }, [filteredItems])

  const maxSelectable = filteredItems.length - 1

  useEffect(() => {
    setSelectedIndex((index) => Math.min(index, Math.max(0, maxSelectable)))
  }, [maxSelectable])

  const selectCurrentItem = useCallback(
    (submittedQuery?: string) => {
      const selectedRow =
        submittedQuery !== undefined && submittedQuery !== query
          ? (displayRows.find((row) => row.type === 'item' && row.item.id === submittedQuery.trim().toLowerCase()) ?? displayRows.find(
              (row) =>
                row.type === 'item' &&
                providerMatches(row.item, submittedQuery.trim()),
            ))
          : displayRows.find(
              (row) =>
                row.type === 'item' && row.selectableIndex === selectedIndex,
            )
      if (!selectedRow || selectedRow.type !== 'item') return

      const item = selectedRow.item
      if (item.kind === 'test') {
        void startDiagnostics()
        return
      }
      if (item.kind === 'custom') {
        setMode('custom')
        setCustomField('id')
        setCustomCursor(customProvider.id.length)
        return
      }
      if (item.id === 'codex') {
        void saveSelection({ type: 'connect-codex' })
        return
      }
      void saveSelection({ type: 'preset', preset: item.id })
    },
    [
      customProvider.id.length,
      displayRows,
      saveSelection,
      selectedIndex,
      startDiagnostics,
      query,
    ],
  )

  const handlePickerKey = useCallback(
    (key: KeyEvent): boolean => {
      if (inspectedText !== null) return false
      if (key.ctrl && key.name === 'o' && diagnostics === null) {
        const row = displayRows.find(
          (row) => row.type === 'item' && row.selectableIndex === selectedIndex,
        )
        if (row?.type === 'item')
          setInspectedText(
            `${row.item.label}\n${row.item.category}\n\n${row.item.description}\n${row.item.env ?? ''}`,
          )
        return true
      }
      if (diagnostics !== null) {
        if (key.name === 'escape') {
          cancelDiagnostics()
          setDiagnostics(null)
          return true
        }
        if (key.name === 'c') {
          cancelDiagnostics()
          return true
        }
        if (key.name === 'up') {
          setDiagnosticIndex((index) => Math.max(0, index - 1))
          return true
        }
        if (key.name === 'down') {
          setDiagnosticIndex((index) =>
            Math.min(Math.max(0, diagnostics.length - 1), index + 1),
          )
          return true
        }
        if (key.ctrl && key.name === 'o') {
          const row = diagnostics[diagnosticIndex]
          if (row || error) setInspectedText(row?.message ?? error ?? '')
          return true
        }
        if (
          (key.name === 'return' || key.name === 'enter') &&
          !diagnosticsRunning
        ) {
          const row = diagnostics[diagnosticIndex]
          if (row) void startDiagnostics(row.id)
          return true
        }
        if (key.name === 'r' && !diagnosticsRunning) {
          void startDiagnostics()
          return true
        }
        return false
      }
      if (mode !== 'picker') return false

      if (key.name === 'escape') {
        key.preventDefault()
        if (query.length > 0) {
          setQuery('')
          setQueryCursor(0)
          setSelectedIndex(0)
        } else {
          onSelect({ type: 'cancel' })
        }
        return true
      }
      if (key.name === 'q' && query.length === 0) {
        key.preventDefault()
        onSelect({ type: 'cancel' })
        return true
      }
      if (key.name === 'up') {
        key.preventDefault()
        setSelectedIndex((index) => Math.max(0, index - 1))
        return true
      }
      if (key.name === 'down') {
        key.preventDefault()
        setSelectedIndex((index) => Math.min(maxSelectable, index + 1))
        return true
      }
      return false
    },
    [
      maxSelectable,
      mode,
      onSelect,
      query.length,
      diagnostics,
      diagnosticsRunning,
      diagnosticIndex,
      selectedIndex,
      displayRows,
      inspectedText,
      error,
      startDiagnostics,
    ],
  )

  const submitCustomValue = useCallback(
    (input?: { text: string }) => {
      if (!isEditableCustomField(customField)) return
      const draft = input
        ? { ...customProvider, [customField]: input.text }
        : customProvider
      setCustomProvider(draft)
      const providerType = parseCustomOpenbuffProviderType(draft.providerType)
      if (customField === 'providerType' && !providerType) {
        setError('Choose openai-compatible or anthropic-compatible.')
        return
      }
      const validation = validateCustomOpenbuffProvider(
        customProviderFromDraft(
          draft,
          providerType ?? 'openai-compatible',
          customApiIndex,
        ),
      )
      if (validation?.field === customField) {
        setError(validation.message)
        return
      }
      setError(null)
      const nextField = getAdjacentCustomField(
        customField,
        draft.providerType,
        1,
      )
      setCustomField(nextField)
      setCustomCursor(
        isEditableCustomField(nextField) ? draft[nextField].length : 0,
      )
    },
    [customApiIndex, customField, customProvider],
  )

  const selectCustomApi = useCallback(
    (index: number) => {
      setCustomApiIndex(index)
      setError(null)
      setCustomField('baseURL')
      setCustomCursor(customProvider.baseURL.length)
    },
    [customProvider.baseURL.length],
  )

  const handleCustomKey = useCallback(
    (key: KeyEvent): boolean => {
      if (mode !== 'custom') return false

      if (key.name === 'escape') {
        key.preventDefault()
        if (customField === 'id') {
          setMode('picker')
          setError(null)
          setCustomCursor(0)
          return true
        }
        const previousField = getAdjacentCustomField(
          customField,
          customProvider.providerType,
          -1,
        )
        setCustomField(previousField)
        setCustomCursor(
          isEditableCustomField(previousField)
            ? customProvider[previousField].length
            : 0,
        )
        return true
      }

      if (customField === 'api') {
        if (key.name === 'up' || key.name === 'down') {
          key.preventDefault()
          const direction = key.name === 'up' ? -1 : 1
          setCustomApiIndex((index) =>
            Math.min(CUSTOM_API_OPTIONS.length - 1, Math.max(0, index + direction)),
          )
          return true
        }
        if (key.name === 'return' || key.name === 'enter') {
          key.preventDefault()
          selectCustomApi(customApiIndex)
          return true
        }
        return false
      }
      if (customField !== 'review') return false

      if (key.name === 'return' || key.name === 'enter' || key.name === 'y') {
        key.preventDefault()
        const providerType = parseCustomOpenbuffProviderType(
          customProvider.providerType,
        )
        if (!providerType || !canSubmitCustomProvider(customProvider))
          return true
        const provider = customProviderFromDraft(
          customProvider,
          providerType,
          customApiIndex,
        )
        const validation = validateCustomOpenbuffProvider(provider)
        if (validation) {
          setError(validation.message)
          setCustomField(validation.field)
          setCustomCursor(
            isEditableCustomField(validation.field)
              ? customProvider[validation.field].length
              : 0,
          )
          return true
        }
        void saveSelection({ type: 'custom', provider })
        return true
      }
      if (key.name === 'n') {
        key.preventDefault()
        setCustomField('models')
        setCustomCursor(customProvider.models.length)
        return true
      }
      return false
    },
    [
      customApiIndex,
      customField,
      customProvider,
      mode,
      selectCustomApi,
      saveSelection,
    ],
  )

  useKeyboard(
    useCallback(
      (key: KeyEvent) => {
        if (inspectedText !== null) return
        if (diagnostics !== null) {
          handlePickerKey(key)
          return
        }
        if (mode === 'custom' && !isEditableCustomField(customField)) {
          handleCustomKey(key)
        }
      },
      [
        customField,
        handleCustomKey,
        mode,
        diagnostics,
        diagnosticsRunning,
        inspectedText,
        handlePickerKey,
      ],
    ),
  )

  if (inspectedText !== null)
    return (
      <OutputReaderScreen
        messages={[]}
        initialDocument={createTextDocument({
          id: 'provider-details',
          title: 'Provider details',
          text: inspectedText,
        })}
        onClose={() => setInspectedText(null)}
      />
    )

  if (diagnostics !== null)
    return (
      <box
        style={{
          width: '100%',
          height: '100%',
          flexDirection: 'column',
          padding: 1,
          backgroundColor: theme.surface,
        }}
      >
        <text fg={theme.foreground} style={{ flexShrink: 0 }}>
          Provider connections · {diagnosticsRunning ? 'Checking' : 'Finished'}
        </text>
        <scrollbox style={{ flexGrow: 1, flexShrink: 1 }} scrollX={false}>
          {diagnostics
            .slice(
              Math.max(0, diagnosticIndex - 1),
              Math.max(0, diagnosticIndex - 1) +
                Math.max(1, terminalHeight - 8),
            )
            .map((row) => (
              <box key={row.id} style={{ flexDirection: 'column' }}>
                <text
                  wrapMode="none"
                  fg={
                    row.id === diagnostics[diagnosticIndex]?.id
                      ? theme.primary
                      : row.state === 'failed'
                        ? theme.error
                        : row.state === 'succeeded'
                          ? theme.success
                          : theme.muted
                  }
                >
                  {sliceTextCells(
                    `${row.id === diagnostics[diagnosticIndex]?.id ? '›' : ' '} ${row.message}`,
                    0,
                    contentWidth,
                  )}
                </text>
              </box>
            ))}
          {diagnostics.length === 0 && !error && (
            <text fg={theme.muted}>
              No configured providers. Add one first.
            </text>
          )}
        </scrollbox>
        {error && (
          <text fg={theme.error} style={{ flexShrink: 0 }} wrapMode="none">
            {sliceTextCells(error, 0, contentWidth)}
          </text>
        )}
        <text fg={theme.muted} style={{ flexShrink: 0 }} wrapMode="none">
          ↑↓ · Enter retry · Ctrl+O details
        </text>
        <Button
          style={{ flexShrink: 0 }}
          onClick={() => {
            cancelDiagnostics()
            setDiagnostics(null)
          }}
        >
          <text fg={theme.primary}>Back (Esc)</text>
        </Button>
        <Button
          style={{ flexShrink: 0 }}
          onClick={() =>
            diagnosticsRunning ? cancelDiagnostics() : void startDiagnostics()
          }
        >
          <text fg={theme.primary}>
            {diagnosticsRunning ? 'Cancel checks (C)' : 'Retry all (R)'}
          </text>
        </Button>
      </box>
    )

  if (mode === 'custom') {
    const currentField = isEditableCustomField(customField) ? customField : null
    const currentValue = currentField ? customProvider[currentField] : ''
    const canSubmit = canSubmitCustomProvider(customProvider)
    const fieldOrder = getCustomFieldOrder(customProvider.providerType)

    return (
      <box
        style={{
          width: '100%',
          height: '100%',
          backgroundColor: theme.surface,
          paddingLeft: 2,
          paddingRight: 2,
          flexDirection: 'column',
        }}
      >
        <text fg={theme.foreground} style={{ flexShrink: 0 }} wrapMode="none">
          Custom provider · Step{' '}
          {fieldOrder.indexOf(customField) + 1}/{fieldOrder.length}
        </text>
        {currentField ? (
          <box style={{ flexDirection: 'column', flexGrow: 1 }}>
            <text fg={theme.primary} style={{ flexShrink: 0 }}>
              {FIELD_LABELS[currentField]}
            </text>
            <MultilineInput
              value={currentValue}
              onChange={({ text, cursorPosition }) => {
                setCustomProvider((provider) => ({
                  ...provider,
                  [currentField]: text,
                }))
                setCustomCursor(cursorPosition)
              }}
              onSubmit={submitCustomValue}
              onPaste={createTextPasteHandler(
                currentValue,
                customCursor,
                ({ text, cursorPosition }) => {
                  setCustomProvider((provider) => ({
                    ...provider,
                    [currentField]: text,
                  }))
                  setCustomCursor(cursorPosition)
                },
              )}
              onKeyIntercept={handleCustomKey}
              placeholder={FIELD_LABELS[currentField]}
              focused
              maxHeight={2}
              minHeight={1}
              cursorPosition={customCursor}
            />
          </box>
        ) : customField === 'api' ? (
          <box style={{ flexDirection: 'column', flexGrow: 1 }}>
            <text fg={theme.primary} style={{ flexShrink: 0 }}>
              OpenAI API
            </text>
            <box style={{ flexGrow: 1, flexShrink: 1 }}>
              <SelectableList
                items={CUSTOM_API_OPTIONS}
                focusedIndex={customApiIndex}
                onFocusChange={setCustomApiIndex}
                onSelect={(_item, index) => selectCustomApi(index)}
              />
            </box>
          </box>
        ) : (
          <scrollbox style={{ flexGrow: 1 }} scrollX={false}>
            <text fg={theme.foreground}>ID: {customProvider.id}</text>
            <text fg={theme.foreground}>
              Type: {customProvider.providerType}
            </text>
            {fieldOrder.includes('api') && (
              <text fg={theme.foreground}>
                API: {CUSTOM_API_OPTIONS[customApiIndex].label}
              </text>
            )}
            <text fg={theme.foreground}>
              Base URL: {customProvider.baseURL}
            </text>
            <text fg={theme.foreground}>
              API key env: {customProvider.apiKeyEnv || 'none'}
            </text>
            <text fg={theme.foreground}>Models: {customProvider.models}</text>
          </scrollbox>
        )}
        {error && (
          <text fg={theme.error} style={{ flexShrink: 0 }}>
            {error}
          </text>
        )}
        {saving && (
          <text fg={theme.muted} style={{ flexShrink: 0 }}>
            Checking selection…
          </text>
        )}
        <text
          fg={canSubmit ? theme.muted : theme.error}
          style={{ flexShrink: 0 }}
          wrapMode="none"
        >
          {customField === 'api'
            ? '↑↓ choose · Enter next · Esc back'
            : currentField
              ? 'Enter next · Esc back'
              : 'Enter choose a model · N edit · Esc back'}
        </text>
      </box>
    )
  }

  const itemRows = displayRows.filter(
    (row): row is Extract<DisplayRow, { type: 'item' }> => row.type === 'item',
  )
  const windowStart = Math.max(
    0,
    Math.min(
      selectedIndex - Math.floor(maxRenderedRows / 2),
      itemRows.length - maxRenderedRows,
    ),
  )
  const renderedRows: DisplayRow[] = itemRows.slice(
    windowStart,
    windowStart + maxRenderedRows,
  )
  const selectedItem = itemRows[selectedIndex]?.item

  return (
    <box
      style={{
        width: '100%',
        height: '100%',
        backgroundColor: theme.surface,
        paddingLeft: 2,
        paddingRight: 2,
        flexDirection: 'column',
      }}
    >
      <text fg={theme.foreground}>
        Add provider · {itemRows.length ? selectedIndex + 1 : 0}/
        {itemRows.length}
      </text>
      <MultilineInput
        value={query}
        onChange={({ text, cursorPosition }) => {
          setQuery(text)
          setQueryCursor(cursorPosition)
          setSelectedIndex(0)
        }}
        onSubmit={(input) => selectCurrentItem(input?.text)}
        onPaste={createTextPasteHandler(
          query,
          queryCursor,
          ({ text, cursorPosition }) => {
            setQuery(text)
            setQueryCursor(cursorPosition)
            setSelectedIndex(0)
          },
        )}
        onKeyIntercept={handlePickerKey}
        placeholder="Search providers…"
        focused
        maxHeight={1}
        minHeight={1}
        cursorPosition={queryCursor}
      />
      <box style={{ flexGrow: 1, overflow: 'hidden', flexDirection: 'column' }}>
        {renderedRows.map(
          (row) =>
            row.type === 'item' && (
              <Button
                key={`${row.item.id}-${row.selectableIndex}`}
                onClick={() => {
                  setSelectedIndex(row.selectableIndex)
                  const item = row.item
                  if (item.kind === 'custom') {
                    setMode('custom')
                    setCustomField('id')
                  } else if (item.kind === 'test') void startDiagnostics()
                  else
                    void saveSelection(
                      item.id === 'codex'
                        ? { type: 'connect-codex' }
                        : { type: 'preset', preset: item.id },
                    )
                }}
              >
                <text
                  fg={
                    row.selectableIndex === selectedIndex
                      ? theme.primary
                      : theme.foreground
                  }
                  wrapMode="none"
                >
                  {sliceTextCells(
                    `${row.selectableIndex === selectedIndex ? '›' : ' '} ${row.item.label}`,
                    0,
                    contentWidth,
                  )}
                </text>
              </Button>
            ),
        )}
        {!itemRows.length && (
          <text fg={theme.muted}>No matching providers.</text>
        )}
      </box>
      {selectedItem && (
        <text fg={theme.muted} wrapMode="none">
          {sliceTextCells(
            `${selectedItem.category} · ${selectedItem.env ? `${selectedItem.env} ${envStatus(selectedItem.env)}` : selectedItem.description}`,
            0,
            contentWidth,
          )}
        </text>
      )}
      {error && <text fg={theme.error}>{error}</text>}
      {saving && <text fg={theme.muted}>Checking selection…</text>}
      <text fg={theme.muted}>
        ↑↓ choose · Enter select · Ctrl+O details · Esc back
      </text>
    </box>
  )
}

export default ProviderPickerScreen
