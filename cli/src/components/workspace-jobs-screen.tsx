import { useKeyboard } from '@opentui/react'
import React, { useEffect, useRef, useState } from 'react'

import { OutputReaderScreen } from './output-reader-screen'
import {
  useServedWorkspaceJobs,
  type ServedWorkspaceJobsSource,
} from '../hooks/use-served-workspace-jobs'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import { cleanActivityText } from '../utils/agent-activity'
import {
  createTextDocument,
  type OutputDocument,
} from '../utils/output-document'
import { sliceTextCells } from '../utils/text-boundaries'

import type {
  LocalWorkspaceJobs,
  WorkspaceJobSummary,
  WorkspaceJobOutputCursor,
  WorkspaceJobStopReceipt,
} from '@openbuff/sdk'

const empty: ReturnType<LocalWorkspaceJobs['snapshot']> = {
  jobs: [],
  omitted: 0,
}
type Target = { job: WorkspaceJobSummary; generation?: string }
type Selection = { jobId: string; generation?: string }
type CapturedLog = {
  target: Target
  document: OutputDocument
  nextBefore?: WorkspaceJobOutputCursor
}
type PendingStop = { requestId: string; target: Target; needsLookup: boolean }

function describeReceipt(
  receipt: WorkspaceJobStopReceipt,
  generation: string | undefined,
) {
  const status = {
    requested: 'Stop requested. Waiting for confirmed process cleanup.',
    confirmed: 'Stop confirmed. The owning host verified cleanup.',
    unconfirmed: 'Stop cleanup unconfirmed. Do not assume the process exited.',
    'not-running':
      'The job was not running or already stopping; no new stop was sent.',
  }[receipt.status]
  return receipt.generation === generation
    ? status
    : `${status} (previous host generation)`
}

type WorkspaceJobsScreenProps = {
  jobs?: LocalWorkspaceJobs
  served?: ServedWorkspaceJobsSource
  unavailable?: string
  shared?: boolean
  onClose(): void
}

export function WorkspaceJobsScreen(props: WorkspaceJobsScreenProps) {
  const [localOnly, setLocalOnly] = useState(false)
  const canSwitch = props.shared && !!props.jobs && !!props.served
  const showShared = props.shared && !localOnly
  return (
    <WorkspaceJobsView
      key={showShared ? 'shared' : 'single-host'}
      {...props}
      shared={showShared}
      served={canSwitch && localOnly ? undefined : props.served}
      toggleScope={canSwitch ? () => setLocalOnly((old) => !old) : undefined}
    />
  )
}

function WorkspaceJobsView({
  jobs: localJobs,
  served,
  unavailable,
  onClose,
  shared,
  toggleScope,
}: WorkspaceJobsScreenProps & { toggleScope?: () => void }) {
  const jobs = served ? undefined : localJobs
  const remote = useServedWorkspaceJobs(served)
  const theme = useTheme()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const [local, setLocal] = useState(() => jobs?.snapshot() ?? empty)
  const [selection, setSelection] = useState<Selection | null>(null)
  const selectedRef = useRef<Selection | null>(null)
  const awaiting = useRef<Target | undefined>(undefined)
  const [confirmation, showConfirmation] = useState<Target>()
  const confirm = (target?: Target) => {
    awaiting.current = target
    showConfirmation(target)
  }
  const [reader, setReader] = useState<CapturedLog>()
  const logSequence = useRef(0)
  const [notice, setNotice] = useState('')
  const pending = useRef<PendingStop | undefined>(undefined)
  const [receipt, setReceipt] = useState<WorkspaceJobStopReceipt>()
  const generation = remote.snapshot?.generation
  const online = served ? remote.status === 'live' : !!jobs
  const snapshot = served ? (remote.snapshot ?? empty) : local
  const rows = snapshot.jobs
  const indexFor = (target: Selection | null) => target === null
    ? 0
    : target.generation === generation
      ? rows.findIndex((row) => row.jobId === target.jobId)
      : -1
  const index = indexFor(selection)
  const selected = rows[index]
  const select = (jobId: string, generation?: string) => {
    const target = { jobId, generation }
    selectedRef.current = target
    setSelection(target)
  }
  const pageSize = Math.max(1, terminalHeight - 13)
  const start = Math.max(
    0,
    Math.min(
      Math.max(index, 0) - Math.floor(pageSize / 2),
      rows.length - pageSize,
    ),
  )
  const receipts = remote.snapshot?.receipts
  const pushed = pending.current
    ? receipts?.find((item) => item.requestId === pending.current?.requestId)
    : receipts?.[0]
  const shownReceipt = pushed ?? receipt

  useEffect(() => {
    if (!jobs) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = jobs.subscribe(() => {
      timer ??= setTimeout(() => {
        timer = undefined
        setLocal(jobs.snapshot())
      }, 75)
    })
    setLocal(jobs.snapshot())
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [jobs])
  const firstId = rows[0]?.jobId
  useEffect(() => {
    if (firstId && selectedRef.current === null) select(firstId, generation)
  }, [firstId, generation])
  useEffect(() => {
    if (!served) return
    if (!online || awaiting.current?.generation !== generation) confirm()
    if (!online)
      setReader((value) =>
        value?.nextBefore ? { ...value, nextBefore: undefined } : value,
      )
    const action = pending.current
    if (!action) return
    if (pushed) {
      action.needsLookup = false
      setReceipt(pushed)
      if (online) setNotice('')
      return
    }
    if (!online) {
      action.needsLookup = true
      setNotice('Stop outcome unknown. Reconnect to check its receipt.')
      return
    }
    if (!action.needsLookup) return
    action.needsLookup = false
    void remote
      .request({ op: 'receipt', requestId: action.requestId })
      .then((reply) => {
        if (pending.current !== action) return
        if (
          reply?.status === 'receipt' &&
          reply.receipt.requestId === action.requestId &&
          reply.receipt.jobId === action.target.job.jobId &&
          reply.receipt.generation === action.target.generation
        ) {
          setReceipt(reply.receipt)
          setNotice('')
        } else setNotice('Stop outcome unknown. No receipt is available.')
      })
  }, [served, online, generation, pushed, remote.request])

  function showLog(
    target: Target,
    output: {
      text: string
      truncated: boolean
      nextBefore?: WorkspaceJobOutputCursor
    },
    before?: WorkspaceJobOutputCursor,
  ) {
    setNotice('')
    setReader({
      target,
      nextBefore: output.nextBefore,
      document: createTextDocument({
        id: `workspace-job:${target.generation ?? 'local'}:${target.job.jobId}:${before?.sequence ?? 'tail'}:${before?.offset ?? ''}`,
        title: `${target.job.label} · log ${before ? 'page' : 'tail'}`,
        text: output.text || 'No output captured in this range.',
        notice: output.nextBefore
          ? 'F9 older output · bounded captured log'
          : output.truncated
            ? 'Earlier output was omitted. This is a bounded snapshot.'
            : 'Captured log snapshot. Reopen to see newer output.',
      }),
    })
  }

  function loadLog(target: Target, before?: WorkspaceJobOutputCursor) {
    if (served && target.generation && online && served.isCurrent()) {
      const capture = ++logSequence.current
      setNotice('Reading captured output…')
      void remote
        .request({
          op: 'output',
          generation: target.generation,
          jobId: target.job.jobId,
          ...(before && { before }),
        })
        .then((reply) => {
          if (capture !== logSequence.current) return
          if (reply?.status === 'output') showLog(target, reply.output, before)
          else if (reply) setNotice('The requested output is unavailable.')
        })
    } else if (jobs) {
      const output = jobs.output(target.job.jobId)
      if (output) showLog(target, output)
      else setNotice('This job no longer has a captured log.')
    }
  }

  function stop(target: Target) {
    if (served) {
      if (
        !online ||
        !target.generation ||
        generation !== target.generation ||
        !served.isCurrent()
      )
        return
      const action: PendingStop = {
        requestId: crypto.randomUUID(),
        target,
        needsLookup: false,
      }
      pending.current = action
      setReceipt(undefined)
      setNotice('Sending stop request…')
      void remote
        .request({
          op: 'stop',
          generation: target.generation,
          jobId: target.job.jobId,
          requestId: action.requestId,
        })
        .then((reply) => {
          if (pending.current !== action) return
          if (
            reply?.status === 'receipt' &&
            reply.receipt.requestId === action.requestId &&
            reply.receipt.jobId === target.job.jobId &&
            reply.receipt.generation === target.generation
          ) {
            setReceipt(reply.receipt)
            setNotice('')
          } else if (reply?.status === 'full' || reply?.status === 'stale') {
            setNotice(
              reply.status === 'full'
                ? 'The receipt store is full. No stop was sent.'
                : 'The host changed. No stop was sent.',
            )
            pending.current = undefined
          } else {
            action.needsLookup = true
            setNotice('Stop outcome unknown. Refresh to check its receipt.')
          }
        })
    } else if (jobs) {
      const result = jobs.stop(target.job.jobId)
      setLocal(jobs.snapshot())
      setNotice(
        result === 'requested'
          ? 'Stop requested. Waiting for confirmed process cleanup.'
          : result === 'not-running'
            ? 'This job is not running or already stopping.'
            : 'This job is no longer available to this workspace.',
      )
    }
  }

  useKeyboard((key) => {
    if (key.defaultPrevented || key.ctrl || key.meta) return
    if (reader) {
      if (reader.nextBefore && key.name === 'f9') {
        key.preventDefault()
        loadLog(reader.target, reader.nextBefore)
      }
      return
    }
    if (key.name === 'l' && toggleScope && !awaiting.current) {
      key.preventDefault()
      toggleScope()
      return
    }
    if (key.name === 'escape' || key.name === 'f10') {
      key.preventDefault()
      if (awaiting.current) confirm()
      else onClose()
      return
    }
    if (confirmation || awaiting.current) {
      if (key.name !== 'return') return
      key.preventDefault()
      const target = awaiting.current
      if (target && confirmation === target) {
        confirm()
        stop(target)
      }
      return
    }
    const index = indexFor(selectedRef.current)
    const target = rows[index]
    if (
      key.name === 'up' ||
      key.name === 'down' ||
      key.name === 'pageup' ||
      key.name === 'pagedown'
    ) {
      key.preventDefault()
      const amount = key.name.startsWith('page') ? pageSize : 1
      const offset =
        key.name === 'up' || key.name === 'pageup' ? -amount : amount
      const next =
        rows[
          index < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, index + offset))
        ]
      if (next) {
        logSequence.current++
        select(next.jobId, generation)
        setNotice('')
      }
    } else if (key.name === 'r') {
      key.preventDefault()
      if (served) remote.retry()
      else if (jobs) setLocal(jobs.snapshot())
    } else if (online && key.name === 'x' && target?.canStop) {
      key.preventDefault()
      confirm({ job: target, generation })
      setNotice('')
    } else if (online && key.name === 'return' && target) {
      key.preventDefault()
      loadLog({ job: target, generation })
    }
  })

  if (reader)
    return (
      <OutputReaderScreen
        key={reader.document.id}
        initialDocument={reader.document}
        messages={[]}
        onClose={() => {
          logSequence.current++
          setReader(undefined)
        }}
      />
    )

  const line = (text: string, accent = false, id?: string) => (
    <text
      key={id}
      fg={accent ? theme.primary : theme.foreground}
      wrapMode="none"
    >
      {sliceTextCells(text, 0, Math.max(1, terminalWidth - 2))}
    </text>
  )
  const status =
    unavailable ??
    (served
      ? remote.status === 'unsupported'
        ? 'The attached server does not support Workspace Jobs.'
        : !online
          ? snapshot.jobs.length
            ? 'Disconnected · last seen. Controls are unavailable until reattached.'
            : remote.status === 'connecting'
              ? 'Connecting to the owning host…'
              : 'Waiting for the owning host. Controls unavailable.'
          : undefined
      : undefined)
  return (
    <box
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
      width="100%"
      height="100%"
      backgroundColor={theme.surface}
    >
      {line(
        shared ? 'Jobs · shared worktree' : 'Jobs · current workspace and host',
        true,
      )}
      {line(
        `↑↓ select · PgUp/PgDn page · ${online ? 'Enter logs · X stop · ' : ''}R refresh · Esc back`,
      )}
      {line(shared
        ? 'Only participating hosts in this worktree and profile are listed.'
        : served
          ? 'Only jobs reported by the attached host are listed.'
          : 'Only background processes started by the current host are listed.')}
      {toggleScope &&
        line(shared ? 'L current host only' : 'L shared worktree')}
      {status && line(status)}
      {!status &&
        rows.length === 0 &&
        line('No Openbuff process jobs for this workspace.')}
      {rows
        .slice(start, start + pageSize)
        .map((job) =>
          line(
            `${job.jobId === selected?.jobId ? '›' : ' '} ${job.state}${job.cleanup === 'unconfirmed' ? ' (cleanup unconfirmed)' : ''} · ${job.label}`,
            job.jobId === selected?.jobId,
            job.jobId,
          ),
        )}
      {snapshot.omitted > 0 &&
        line(`${snapshot.omitted} additional jobs omitted.`)}
      {rows.length > pageSize &&
        line(`${Math.max(0, index + 1)} of ${rows.length} jobs`)}
      {selected &&
        line(
          `Job ${selected.jobId} · run ${selected.runId} · agent ${selected.agentId}${selected.exitCode == null ? '' : ` · exit ${selected.exitCode}`}`,
        )}
      {selected && line(`Owning session: ${selected.sessionId ? cleanActivityText(selected.sessionId) : 'not reported'}`)}
      {selected && line('Consumer sessions: not reported')}
      {online && rows.length > 0 && !selected && line('Select a job to use its controls.')}
      {online &&
        confirmation &&
        line(
          `Stop ${confirmation.job.label}? Enter confirm · Esc cancel`,
          true,
        )}
      {notice && line(notice, true)}
      {shownReceipt && line(describeReceipt(shownReceipt, generation), true)}
    </box>
  )
}
