import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  isValidPlanSlug,
  parsePlanTasks,
} from '@codebuff/common/util/plan-artifacts'

import { getProjectRoot } from '../project-files'
import { readPlanArtifacts, readPlanSessionState } from './plan-artifacts'

function requirementsFromSpec(spec: string | undefined): string[] {
  let recording = false
  const requirements: string[] = []
  for (const line of (spec ?? '').split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading)
      recording =
        /^(?:requirements?|constraints?|acceptance criteria|non[- ]goals)$/i.test(
          heading[1],
        )
    else if (recording) {
      const requirement = /^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)$/
        .exec(line)?.[1]
        ?.trim()
      if (requirement) requirements.push(requirement.slice(0, 260))
    }
    if (requirements.length >= 8) break
  }
  return requirements
}

type RecoveryPlanEvidence = {
  session: string
  phase?: string
  artifactPaths: string[]
  currentTask?: { id: string; title: string; status: string }
  requirements?: string[]
  blockers?: string[]
  nextAction?: string
}

/** Read a continuation's explicit PlanLink through the same guarded readers as /resume-plan. */
export function createCompactionRecoveryPlanReader(projectRoot: string) {
  const root = resolve(projectRoot)
  const identity = () => {
    try {
      if (resolve(getProjectRoot()) !== root) return undefined
      const stat = lstatSync(root, { bigint: true })
      return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined
    } catch {
      return undefined
    }
  }
  const captured = identity()
  return (session: string): RecoveryPlanEvidence | undefined => {
    if (
      !captured ||
      identity() !== captured ||
      session.trim() !== session ||
      !isValidPlanSlug(session)
    )
      return undefined
    const before = readPlanSessionState(session)
    const artifacts = readPlanArtifacts(`.agents/sessions/${session}/PLAN.md`)
    if (!artifacts || !Object.keys(artifacts.presentPaths).length)
      return undefined
    const state = readPlanSessionState(session)
    if (
      identity() !== captured ||
      before?.revision !== state?.revision ||
      before?.updatedAt !== state?.updatedAt
    )
      return undefined
    const base = {
      session,
      ...(state ? { phase: state.status } : {}),
      artifactPaths: Object.values(artifacts.presentPaths).filter(
        (entry): entry is string => typeof entry === 'string',
      ),
    }
    if (!state || ['completed', 'archived'].includes(state.status)) return base
    const plan = artifacts.truncated.includes('PLAN.md')
      ? ''
      : (artifacts.files['PLAN.md'] ?? '')
    const all = parsePlanTasks(plan)
    const open = all.filter(
      ({ status }) => status !== 'done' && status !== 'cancelled',
    )
    const hinted = /<!--\s*current-task:\s*([A-Za-z0-9.-]+)\s*-->/.exec(
      plan,
    )?.[1]
    const task =
      open.find(({ id }) => id === state.currentTask) ??
      open.find(({ id }) => id === hinted) ??
      open.find(({ status }) => status === 'in_progress')
    const blockers = open
      .filter(({ status }) => status === 'blocked')
      .slice(0, 4)
      .map(({ id, title }) => `${id}: ${title.slice(0, 210)}`)
    const requirements = requirementsFromSpec(artifacts.files['SPEC.md'])
    return {
      ...base,
      ...(task
        ? {
            currentTask: {
              id: task.id,
              title: task.title.slice(0, 240),
              status: task.status,
            },
          }
        : {}),
      ...(requirements.length ? { requirements } : {}),
      ...(blockers.length ? { blockers } : {}),
      ...(task && task.status !== 'blocked'
        ? { nextAction: `Continue ${task.id}: ${task.title.slice(0, 200)}` }
        : {}),
    }
  }
}
