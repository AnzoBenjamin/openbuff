import { useKeyboard } from '@opentui/react'
import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'

import { Button } from './button'
import { MultilineInput } from './multiline-input'
import { OutputReaderScreen } from './output-reader-screen'
import { SelectableList } from './selectable-list'
import { readLocalJobs, useLocalWorkspaceJobs } from '../hooks/use-local-workspace-jobs'
import { useServedWorkspaceJobs, type ServedWorkspaceJobsSource } from '../hooks/use-served-workspace-jobs'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useWorkspaceChrome } from './workspace/workspace-chrome'
import { measureTerminalCells } from '../workspace/workspace-release-hardening'
import { useTheme } from '../hooks/use-theme'
import { useWorkspaceJobLog } from '../hooks/use-workspace-job-log'
import { useWorkspaceJobStops } from '../hooks/use-workspace-job-stops'
import { cleanActivityText } from '../utils/agent-activity'
import { createTextPasteHandler } from '../utils/strings'
import { sliceTextCells } from '../utils/text-boundaries'
import {
  filterJobs, identifyJob, isUnsettledStop, jobAge, jobIdentityKey, jobLabel,
  jobsSourceLabel, jobState, matchesJob, observationTime, rememberJobsNavigation,
  type JobIdentity, type JobsSourceKind, type JobsViewMemory, type JobStopObservation,
} from '../utils/workspace-jobs-view'

import type { LocalWorkspaceJobs, WorkspaceJobSummary } from '@openbuff/sdk'
import type { WorkspaceFilesPort } from '../workspace/workspace-files'

const empty = { jobs: [], omitted: 0 } as const
const receiptLabels = {
  sending: 'Sending stop request…', unknown: 'Stop outcome unknown · R check receipt',
  requested: 'Stop requested · awaiting cleanup', confirmed: 'Stop confirmed · cleanup verified',
  unconfirmed: 'Stop cleanup unconfirmed', 'not-running': 'Not running · no new stop sent',
  full: 'Receipt store full · no stop sent', stale: 'Host changed · no stop sent',
  unavailable: 'Job unavailable · stop not verified',
}

type WorkspaceJobsScreenProps = {
  jobs?: LocalWorkspaceJobs
  served?: ServedWorkspaceJobsSource
  unavailable?: string
  shared?: boolean
  /** Keep the view mounted, but let the higher-priority prompt own all input. */
  suspended?: boolean
  /** Check current input ownership even before a suspension render commits. */
  isInputActive?: () => boolean
  /** Exact local worktree root and its already scoped files authority. */
  sourceRoot?: string
  sourceFiles?: WorkspaceFilesPort
  /** Stable canonical worktree + profile/authenticated source identity. No credentials. */
  navigationScope?: string
  /** Read-only exact host-stamped session resolution; never resolve by run or actor. */
  canOpenSession?: (job: WorkspaceJobSummary) => boolean
  /** Re-resolve the same session and use the caller's guarded switch. */
  onOpenSession?: (job: WorkspaceJobSummary) => boolean
  onTaskTerminals?(): void
  onProblems?(): void
  onClose(): void
}

export function WorkspaceJobsScreen(props: WorkspaceJobsScreenProps) {
  const scope = props.navigationScope ? JSON.stringify([props.navigationScope, props.served?.cwd]) : undefined
  return <ScopedWorkspaceJobs key={scope} {...props} navigationScope={scope} />
}

function ScopedWorkspaceJobs(props: WorkspaceJobsScreenProps) {
  const [navigation] = useState(() => rememberJobsNavigation(props.navigationScope))
  const [localOnly, setLocalOnly] = useState(navigation.localOnly)
  const canSwitch = !!(props.shared && props.jobs && props.served && !props.unavailable)
  const kind = props.shared && !(canSwitch && localOnly) ? 'shared' : canSwitch || !props.served ? 'process' : 'attached'
  return (
    <JobsView
      key={kind}
      {...props}
      kind={kind}
      served={kind === 'process' || props.unavailable ? undefined : props.served}
      jobs={kind === 'process' && !props.unavailable ? props.jobs : undefined}
      memory={navigation[kind]}
      switchScope={canSwitch ? () => {
        navigation.localOnly = !localOnly
        setLocalOnly(!localOnly)
      } : undefined}
    />
  )
}

type Mode = 'list' | 'details' | 'filter' | 'receipts'
type Confirmation = { target: JobIdentity; job: WorkspaceJobSummary; connection: object }

function JobsView({ jobs, served, unavailable, suspended, isInputActive, sourceRoot, sourceFiles, kind, memory, switchScope, canOpenSession, onOpenSession, onTaskTerminals, onProblems, onClose }:
  WorkspaceJobsScreenProps & { kind: JobsSourceKind; memory: JobsViewMemory; switchScope?: () => void }) {
  const ownsInput = () => !suspended && isInputActive?.() !== false
  const theme = useTheme()
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const width = Math.max(1, terminalWidth - 2)
  // Attached inspection may use the admitted seat, never provision another.
  const remote = useServedWorkspaceJobs(served, kind === 'attached')
  const local = useLocalWorkspaceJobs(jobs)
  const observed = served ? remote.snapshot : local.snapshot
  const snapshot = observed ?? empty
  const generation = remote.snapshot?.generation
  const observedAt = served ? remote.observedAt : local.observedAt
  const connection = served
    ? remote.currentSnapshot(remote.connection) && remote.connection
    : local.live ? jobs : undefined
  const online = !!connection
  const stops = useWorkspaceJobStops(memory, remote, local.live ? local.snapshot : undefined)
  const [selection, setSelected] = useState(memory.selection)
  const selectedRef = useRef(selection)
  const [filter, setFilter] = useState(memory.filter)
  const [draft, setDraft] = useState({ text: filter, cursorPosition: filter.length })
  const [mode, setMode] = useState<Mode>('list')
  const modeRef = useRef(mode)
  const [notice, setNotice] = useState('')
  const confirmationRef = useRef<Confirmation | undefined>(undefined)
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const [receiptId, setReceiptId] = useState<string>()
  const receiptRef = useRef(receiptId)
  const split = width >= 84 && terminalHeight >= 19 && mode !== 'details'
  const listWidth = split ? Math.floor(width * 0.51) - 1 : width
  const rows = useMemo(() => filterJobs(snapshot.jobs, filter), [snapshot.jobs, filter])
  const indexFor = (target?: JobIdentity) => target ? rows.findIndex((job) => matchesJob(target, job, generation)) : -1
  const index = indexFor(selection)
  const selected = rows[index]
  const scopeLabel = jobsSourceLabel[kind]
  const capabilities = observed?.capabilities
  // Jobs v1 already supports reading output and requesting a per-row stop.
  // A missing host report neither disables those operations nor grants a PTY.
  const outputAllowed = capabilities?.output !== 'unavailable'
  const setPanel = (next: Mode) => {
    modeRef.current = next
    setMode(next)
    setNotice('')
  }

  function currentJob(target: JobIdentity, action?: 'output' | 'stop') {
    const host = served && connection ? remote.currentSnapshot(connection) : undefined
    const current = served ? host : readLocalJobs(jobs)
    if (!current || (action && current.capabilities?.[action] === 'unavailable')) return undefined
    return current.jobs.find((job) => matchesJob(target, job, host?.generation))
  }
  const log = useWorkspaceJobLog({ local: jobs, remote, suspended, isInputActive, sourceRoot, sourceFiles, currentJob: (target) => currentJob(target, 'output') })

  function select(job: WorkspaceJobSummary) {
    const next = identifyJob(job, generation)
    selectedRef.current = next
    memory.selection = next
    setSelected(next)
  }
  const first = online ? rows[0] : undefined
  useLayoutEffect(() => {
    // Once a selection existed, a removed, filtered, or replaced row never
    // turns into the first neighbor. A movement/click must explicitly choose.
    if (!selectedRef.current && first) select(first)
  }, [first, generation])

  function confirm(next?: Confirmation) {
    confirmationRef.current = next
    setConfirmation(next)
  }
  const visibleConfirmation = !suspended && confirmation?.connection === connection && selected &&
    confirmation && matchesJob(confirmation.target, selected, generation) && selected.canStop && capabilities?.stop !== 'unavailable'
    ? confirmation : undefined
  useLayoutEffect(() => {
    if (confirmation && !visibleConfirmation) confirm()
  }, [confirmation, visibleConfirmation])

  function pick(job: WorkspaceJobSummary) {
    if (!ownsInput() || confirmationRef.current || !['list', 'details'].includes(modeRef.current)) return
    log.cancelPending()
    select(job)
    setNotice('')
  }
  function targetJob() { return rows[indexFor(selectedRef.current)] }
  function isPending(target: JobIdentity) {
    return memory.stops.getSnapshot().some((record) => record.jobId === target.jobId &&
      record.generation === target.generation && (record.createdAt === undefined || record.createdAt === target.createdAt) &&
      isUnsettledStop(record.status))
  }
  function disabledStop(job: WorkspaceJobSummary): string | undefined {
    if (!online || job.state === 'lost') return 'Stop unavailable · owner not verified.'
    if (capabilities?.stop === 'unavailable') return 'Stop is unavailable on this host.'
    if (isPending(identifyJob(job, generation))) return 'A stop receipt is still pending for this job.'
    if (!job.canStop) return job.cleanup === 'confirmed' ? 'Process cleanup was verified.' : 'Stop is not available for this job.'
    return memory.stops.hasRoom() ? undefined : 'Receipt history is full of unresolved stops.'
  }
  function askStop(): void {
    if (!ownsInput() || confirmationRef.current || !['list', 'details'].includes(modeRef.current)) return
    const chosen = targetJob()
    if (!chosen || !connection) return
    const target = identifyJob(chosen, generation)
    const job = currentJob(target, 'stop')
    if (!job) return setNotice('Stop is no longer available for the exact job.')
    const blocked = disabledStop(job)
    if (blocked) return setNotice(blocked)
    log.cancelPending()
    setNotice('')
    confirm({ target, job, connection })
  }
  function sendStop(): void {
    const exact = confirmationRef.current
    if (!ownsInput() || !exact || exact !== visibleConfirmation || exact.connection !== connection) return
    confirm()
    const job = currentJob(exact.target, 'stop')
    if (!job) return setNotice('Stop is no longer available for the exact job; no stop was sent.')
    const blocked = disabledStop(job)
    if (blocked) return setNotice(blocked)
    if (served && exact.target.generation) void stops.stopRemote(job, exact.target.generation)
    else if (jobs) {
      stops.stopLocal(job, jobs)
      local.refresh()
    }
  }

  function openLog() {
    if (!ownsInput() || confirmationRef.current || !['list', 'details'].includes(modeRef.current)) return
    const job = targetJob()
    if (job && online && outputAllowed) {
      setNotice('')
      void log.capture(identifyJob(job, generation))
    }
  }
  function hasSession(job?: WorkspaceJobSummary) {
    if (!online || !job?.sessionId || job.state === 'lost' || !onOpenSession) return false
    try { return canOpenSession?.(job) === true } catch { return false }
  }
  function openSession() {
    if (!ownsInput() || confirmationRef.current || !['list', 'details'].includes(modeRef.current)) return
    const selected = targetJob()
    if (!selected?.sessionId) return
    const latest = currentJob(identifyJob(selected, generation))
    if (!latest || latest.sessionId !== selected.sessionId || !hasSession(latest)) return
    if (onOpenSession?.(latest) !== true) setNotice('The exact owning conversation cannot be opened safely.')
  }
  function startFilter() {
    setDraft({ text: filter, cursorPosition: filter.length })
    setPanel('filter')
    log.cancelPending()
  }
  function editFilter(next: typeof draft) {
    if (ownsInput()) setDraft({ text: next.text.slice(0, 160), cursorPosition: Math.min(160, next.cursorPosition) })
  }
  function applyFilter(text: string) {
    if (!ownsInput() || modeRef.current !== 'filter') return
    const query = cleanActivityText(text).replace(/\s+/g, ' ').trim().slice(0, 160)
    memory.filter = query
    setFilter(query)
    setPanel('list')
  }
  function refresh() {
    if (served) remote.retry()
    else local.refresh()
    setNotice('')
    log.cancelPending()
  }
  function back() {
    if (!ownsInput()) return
    if (confirmation || confirmationRef.current) confirm()
    else if (modeRef.current !== 'list') setPanel('list')
    else onClose()
  }

  const selectedReceipt = selected && stops.records.find((stop) => stop.jobId === selected.jobId &&
    stop.generation === generation && (stop.createdAt === undefined || stop.createdAt === selected.createdAt))
  const receiptIndex = receiptId === undefined ? 0 : stops.records.findIndex((stop) => stop.requestId === receiptId)
  const inspectedReceipt = stops.records[receiptIndex]
  const counts = t('{0} shown · {1} retained · {2} omitted', rows.length, snapshot.jobs.length, snapshot.omitted)
  const status = unavailable ?? (online
    ? snapshot.jobs.length ? 'Live snapshot' : snapshot.omitted ? 'Live · no rows retained' : 'Live · no jobs reported'
    : served
      ? remote.status === 'unsupported' ? 'Source does not support Workspace Jobs.'
        : observedAt !== undefined ? 'Last seen · owner unreachable'
          : remote.status === 'connecting' ? 'Connecting to the owning host…'
            : remote.status === 'retrying' ? 'Retrying the owner connection…'
              : kind === 'attached' ? 'Unavailable · reattach the owning session' : 'Unavailable · retrying the owning host'
      : observedAt !== undefined ? 'Last seen · worktree unavailable' : 'Jobs are unavailable for this source.')
  const selectedStatus = selected && disabledStop(selected)
  const sessionAvailable = hasSession(selected)
  const needsSelection = online && !selected && snapshot.jobs.length > 0
  const message = notice || log.status
  const headerRows = observedAt === undefined ? 5 : 6
  const footerRows = mode === 'receipts' ? 5 : mode === 'filter' ? 2
    : 3 + [selectedStatus, sessionAvailable, needsSelection, selectedReceipt, message].filter(Boolean).length
  const bodyHeight = Math.max(1, terminalHeight - headerRows - footerRows - Number(!!(onTaskTerminals || onProblems)))
  const describe = (record: JobStopObservation, label?: string) => {
    const status = record.status === 'sending' && !online ? 'unknown' : record.status
    const text = label ?? (status === 'unknown' && !record.generation
      ? 'Stop outcome unknown · cleanup not verified' : receiptLabels[status])
    const earlier = record.generation && record.generation !== generation ? ' · previous host generation' : ''
    return t(text) + t(earlier)
  }

  useKeyboard((key) => {
    if (!ownsInput() || key.defaultPrevented || key.ctrl || key.meta || key.option || log.current.current || modeRef.current === 'filter') return
    const name = key.name
    if (name === 'escape' || name === 'f10') back()
    else if (confirmation || confirmationRef.current) {
      if (name === 'return') sendStop()
    } else if (modeRef.current === 'receipts') {
      if (name === 'v') setPanel('list')
      else if (name === 'r') refresh()
      else if (['up', 'down', 'pageup', 'pagedown'].includes(name)) {
        const current = receiptRef.current === undefined ? 0 : stops.records.findIndex((stop) => stop.requestId === receiptRef.current)
        const next = stops.records[moveIndex(current, name, bodyHeight, stops.records.length)]
        if (next) {
          receiptRef.current = next.requestId
          setReceiptId(next.requestId)
        }
      } else return
    } else if (name === 't' && onTaskTerminals) onTaskTerminals()
    else if (name === 'p' && onProblems) onProblems()
    else if (name === 'l' && switchScope) switchScope()
    else if (name === '/') startFilter()
    else if (name === 'v') { log.cancelPending(); setPanel('receipts') }
    else if (name === 'd') { log.cancelPending(); setPanel(modeRef.current === 'details' ? 'list' : 'details') }
    else if (name === 'r') refresh()
    else if (name === 'x') askStop()
    else if (name === 'o') openSession()
    else if (name === 'return') openLog()
    else if (['up', 'down', 'pageup', 'pagedown'].includes(name)) {
      const job = rows[moveIndex(indexFor(selectedRef.current), name, bodyHeight, rows.length)]
      if (job) pick(job)
    } else return
    key.preventDefault()
  })

  if (log.view) {
    const { target, page, newer, omittedNewer } = log.view
    const job = snapshot.jobs.find((item) => matchesJob(target, item, generation))
    const canPage = online && outputAllowed && !!job && job.state !== 'lost' && !log.loading
    const frozen = !online ? 'Owner unreachable · showing retained capture.'
      : !outputAllowed ? 'Output unavailable · showing retained capture.'
      : !job || job.state === 'lost' ? 'Exact job or owner unavailable · showing retained capture.' : undefined
    return (
      <OutputReaderScreen
        key={page.document.id}
        initialDocument={page.document}
        messages={[]}
        suspended={suspended}
        isInputActive={isInputActive}
        captureControls={{
          context: `Jobs · ${scopeLabel}`,
          openSource: log.openSource,
          status: frozen ?? (log.status || (omittedNewer && !newer.length ? 'Other newer pages are no longer retained.' : `Captured ${observationTime(page.capturedAt)}`)),
          older: canPage && page.nextBefore ? log.older : undefined,
          newer: !log.loading && newer.length ? log.newer : undefined,
          refreshTail: canPage ? log.refresh : undefined,
        }}
        onClose={log.close}
      />
    )
  }

  const line = (text: string, accent = false, cells = width) => (
    <text fg={accent ? theme.primary : theme.foreground} wrapMode="none" style={{ height: 1, flexShrink: 0 }}>
      {sliceTextCells(cleanActivityText(text), 0, cells)}
    </text>
  )
  const action = (title: string, run: () => void) => (
    <Button isInputActive={ownsInput} onClick={run} focusable={false}>
      {line(title, !suspended)}
    </Button>
  )
  const actions = (children: React.ReactNode) => (
    <box flexDirection="row" gap={2} height={1} flexShrink={0}>{children}</box>
  )
  const jobDetails = (cells: number) => selected ? (
    <>
      {line(t('Details') + separator + jobLabel(selected.label), true, cells)}
      {line(`${t('Process')}: ${t(jobState(selected))}${separator}${jobAge(selected, observedAt ?? Date.now())}`, false, cells)}
      {line(`Owning session: ${selected.sessionId ?? 'not reported'}`, false, cells)}
      {line('Consumer sessions: not reported', false, cells)}
      {line(`Reported parent agent: ${selected.agentId || 'not reported'}`, false, cells)}
      {line(`Job: ${selected.jobId}`, false, cells)}
      {line(`Run: ${selected.runId}`, false, cells)}
      {line('Activity origin: not reported', false, cells)}
      {selected.cleanup === 'unconfirmed' && line('Process cleanup unconfirmed', true, cells)}
    </>
  ) : line(t('No exact job selected.'), false, cells)
  return (
    <box flexDirection="column" paddingLeft={1} paddingRight={1} width="100%" height="100%" backgroundColor={theme.background}>
      {line(t('Jobs') + separator + t(scopeLabel), true)}
      {line(unavailable ?? t(status))}
      {observedAt !== undefined && line(`Observed ${observationTime(observedAt)}`)}
      {line(t(kind === 'attached' ? 'Only jobs reported by the attached host are listed.' : kind === 'shared'
        ? 'Participating hosts in this worktree and profile.' : 'Process-local capture · logs are tail only.'))}
      {line(capabilities
        ? [t('Capabilities'), `output ${capabilities.output}`, `stop ${capabilities.stop}`, `interactive ${capabilities.interactive}`, `resize ${capabilities.resize}`, `reattach ${capabilities.reattach}`].join(separator)
        : t('Capabilities · not reported by host'))}
      {line(observed ? counts + (filter && mode !== 'filter' ? `${separator}${t('Filter')}: ${filter}` : '') : t('No snapshot received.'))}
      {visibleConfirmation ? (
        <>
          {line(`Stop ${sliceTextCells(jobLabel(visibleConfirmation.job.label), 0, Math.max(1, width - 6))}?`, true)}
          {line('Request stop now; cleanup must still be verified.')}
          {actions(<>{action('Confirm stop (Enter)', sendStop)}{action('Cancel (Esc)', () => confirm())}</>)}
        </>
      ) : mode === 'receipts' ? (
        <>
          {line(t('Stop receipts · exact reported targets'), true)}
          <SelectableList
            maxHeight={Math.min(bodyHeight, Math.max(1, stops.records.length))}
            focusedIndex={receiptIndex}
            emptyMessage="No stop receipts retained."
            items={stops.records.map((stop) => {
              const label = describe(stop, stop.status === 'confirmed' ? 'Cleanup confirmed' : undefined)
              return { id: stop.requestId, label: `${sliceTextCells(stop.label ?? 'Job no longer displayed', 0, Math.max(1, width - 15 - measureTerminalCells(label)))}${separator}${label}` }
            })}
            onSelect={(item) => {
              if (!ownsInput()) return
              receiptRef.current = item.id
              setReceiptId(item.id)
            }}
          />
          {inspectedReceipt && line(`Job: ${inspectedReceipt.jobId}`)}
          {inspectedReceipt && line(`Request: ${inspectedReceipt.requestId}`)}
          {inspectedReceipt?.generation && line(`Generation: ${inspectedReceipt.generation}`)}
          {actions(<>{action('R Check receipts', refresh)}{action('Esc Jobs', back)}</>)}
        </>
      ) : (
        <>
          {mode === 'filter' && (
            <MultilineInput
              focused={!suspended} pasteEnabled={!suspended} isInputActive={ownsInput} minHeight={1} maxHeight={1}
              placeholder={t('Filter retained jobs (name, state, exit)…')}
              value={draft.text} cursorPosition={draft.cursorPosition}
              onChange={editFilter}
              onPaste={createTextPasteHandler(draft.text, draft.cursorPosition, editFilter)}
              onSubmit={(next) => applyFilter((next ?? draft).text)}
              onKeyIntercept={(key) => {
                if (key.name !== 'escape' || !ownsInput()) return false
                setPanel('list')
                return true
              }}
            />
          )}
          <box flexDirection="row" gap={2}>
            {(split || mode !== 'details') && (
              <box flexDirection="column" width={listWidth}>
                <SelectableList
                  maxHeight={Math.min(bodyHeight, Math.max(1, rows.length))}
                  focusedIndex={index}
                  emptyMessage={t(filter && snapshot.jobs.length ? 'No matches in retained jobs.' : 'No rows in this view.')}
                  items={rows.map((job, idx) => {
                    const state = `${t(jobState(job))}${separator}${jobAge(job, observedAt ?? Date.now())}`
                    const title = sliceTextCells(jobLabel(job.label), 0, Math.max(1, listWidth - measureTerminalCells(state) - 8))
                    return { id: jobIdentityKey(identifyJob(job, generation)), label: `${idx === index ? marker + ' ' : '  '}${title}${separator}${state}` }
                  })}
                  onSelect={(item) => {
                    const row = rows.find((job) => jobIdentityKey(identifyJob(job, generation)) === item.id)
                    if (row) pick(row)
                  }}
                />
              </box>
            )}
            {(split || mode === 'details') && (
              <box flexDirection="column" width={split ? width - listWidth - 2 : width} height={Math.min(bodyHeight, 8)} overflow="hidden">
                {jobDetails(split ? width - listWidth - 2 : width)}
              </box>
            )}
          </box>
          {mode !== 'filter' && <>
            {needsSelection && line(t('Select a job to use its controls.'))}
            {selectedStatus && line(t(selectedStatus))}
            {selectedReceipt && line(`${describe(selectedReceipt)}${separator}${selectedReceipt.label ?? 'selected job'}`, true)}
            {message && line(message, true)}
            {actions(<>
              {online && outputAllowed && selected && selected.state !== 'lost' && action(t('Enter logs'), openLog)}
              {selected && action(t(mode === 'details' ? 'D List' : 'D Details'), () => setPanel(mode === 'details' ? 'list' : 'details'))}
              {selected && !selectedStatus && action(t('X Stop'), askStop)}
              {action(t('Esc Back'), back)}
            </>)}
            {(onTaskTerminals || onProblems) && actions(<>
              {onTaskTerminals && action(t('T Task terminals'), onTaskTerminals)}
              {onProblems && action(t('P Problems'), onProblems)}
            </>)}
            {sessionAvailable && actions(action(t('O Open owning conversation'), openSession))}
            {actions(<>
              {action(t('/ Filter'), startFilter)}
              {(jobs || served) && action(t(online ? 'R Refresh' : 'R Retry'), refresh)}
              {action(`${t('V Receipts')}${stops.records.length ? ` (${stops.records.length})` : ''}`, () => setPanel('receipts'))}
            </>)}
            {actions(<>
              {line(t('↑↓ Select · PgUp/PgDn Page'))}
              {switchScope && action(t(kind === 'shared' ? 'L This process' : 'L Shared'), switchScope)}
            </>)}
          </>}
          {mode === 'filter' && line(t('Enter apply · Esc cancel · empty clears filter'))}
        </>
      )}
    </box>
  )
}

function moveIndex(index: number, key: string, pageSize: number, count: number) {
  const amount = key.startsWith('page') ? pageSize : 1
  return index < 0 ? 0 : Math.max(0, Math.min(count - 1, index + (key === 'up' || key === 'pageup' ? -amount : amount)))
}
