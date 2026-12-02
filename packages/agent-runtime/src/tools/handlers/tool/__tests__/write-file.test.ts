import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'bun:test'
import { getWriterMutationConstraint } from '@codebuff/common/types/writer-mutation-authority'
import {
  captureTextDocument,
  getRawReadBasis,
} from '@codebuff/common/util/byte-text'

import { handleCreatePlan } from '../create-plan'
import {
  handleWriteFile,
  getFileProcessingValues,
  grantWholeFileReadAuthorization,
  hasWholeFileReadAuthorization,
  isWholeFileReadAuthorizationFresh,
  type FileProcessingState,
} from '../write-file'

import type {
  ClientToolCall,
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { AgentState } from '@codebuff/common/types/session-state'

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

function createFileProcessingState(): FileProcessingState {
  return {
    promisesByPath: {},
    allPromises: [],
    fileChangeErrors: [],
    fileChanges: [],
    firstFileProcessed: false,
    failedEditRequiresReadByPath: {},
    consecutiveStrReplaceFailuresByPath: {},
  }
}

describe('handleCreatePlan', () => {
  it('writes a PLAN artifact through the host callback under the captured session lock', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'create-plan-captured-'))
    const path = '.agents/sessions/anonymous-mental-health-app/SPEC.md'
    const plan = '# SPEC.md — Anonymous Mental Health App\n'
    const fileProcessingState = createFileProcessingState()
    const clientToolCalls: ClientToolCall<'create_plan'>[] = []

    const result = await handleCreatePlan({
      fileContext: { projectRoot },
      agentTemplate: { programmaticConfig: { planOnly: true } },
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolCallId: 'create-plan-new-path',
        toolName: 'create_plan',
        input: { path, plan },
      },
      fileProcessingState,
      logger,
      requestClientToolCall: async (
        toolCall: ClientToolCall<'create_plan'>,
      ): Promise<CodebuffToolOutput<'create_plan'>> => {
        clientToolCalls.push(toolCall)
        const target = join(projectRoot, toolCall.input.path)
        const scope = getWriterMutationConstraint()
        const candidate = {
          projectRoot,
          canonicalPath: target,
          operationPath: target,
          portablePath: path,
          scope: 'project',
        }
        expect(scope?.allows(candidate)).toBe(true)
        expect(
          scope?.allows({
            ...candidate,
            canonicalPath: join(projectRoot, 'foreign.md'),
          }),
        ).toBe(false)
        expect(() =>
          readFileSync(
            join(
              projectRoot,
              '.agents/sessions/anonymous-mental-health-app/.plan-mutation.lock',
            ),
          ),
        ).not.toThrow()
        if (toolCall.input.type !== 'file') throw new Error('Expected a full plan write')
        writeFileSync(target, toolCall.input.content)
        return [
          {
            type: 'json',
            value: {
              file: toolCall.input.path,
              message: 'Plan written',
            },
          },
        ]
      },
      writeToClient: () => {},
    })
      .then((result) => {
        expect(readFileSync(join(projectRoot, path), 'utf8')).toBe(plan)
        expect(
          JSON.parse(
            readFileSync(
              join(
                projectRoot,
                '.agents/sessions/anonymous-mental-health-app/STATE.json',
              ),
              'utf8',
            ),
          ),
        ).toMatchObject({ revision: 1, status: 'draft' })
        return result
      })
      .finally(() => rmSync(projectRoot, { recursive: true, force: true }))

    expect(fileProcessingState.promisesByPath[path]).toHaveLength(1)
    expect(fileProcessingState.allPromises).toHaveLength(1)
    expect(clientToolCalls).toHaveLength(1)
    expect(clientToolCalls[0]).toMatchObject({
      toolCallId: 'create-plan-new-path',
      toolName: 'create_plan',
      input: {
        type: 'file',
        path,
        content: plan,
      },
    })
    expect(result.output).toEqual([
      {
        type: 'json',
        value: {
          file: path,
          message: 'Plan written',
        },
      },
    ])
  })

  it('refuses Execute Plan rewrites and planning paths aliased to another root before delegating', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'create-plan-captured-'))
    const other = mkdtempSync(join(tmpdir(), 'create-plan-other-'))
    try {
      const path = '.agents/sessions/demo/PLAN.md'
      let dispatched = 0
      const call = (planOnly: boolean) =>
        handleCreatePlan({
          fileContext: { projectRoot },
          agentTemplate: { programmaticConfig: { planOnly } },
          previousToolCallFinished: Promise.resolve(),
          toolCall: {
            toolCallId: 'rewrite',
            toolName: 'create_plan',
            input: { path, plan: '- [x] P1-T1 Done' },
          },
          fileProcessingState: createFileProcessingState(),
          logger,
          requestClientToolCall: async () => {
            dispatched++
            throw new Error('A refused plan request must not dispatch')
          },
          writeToClient: () => {},
        })
      expect((await call(false)).output[0].value).toMatchObject({
        errorCode: 'plan_rewrite_disabled',
      })
      symlinkSync(other, join(projectRoot, '.agents'), 'dir')
      expect((await call(true)).output[0].value).toMatchObject({
        errorCode: 'plan_unsafe_path',
      })
      expect(dispatched).toBe(0)
    } finally {
      rmSync(projectRoot, { recursive: true, force: true })
      rmSync(other, { recursive: true, force: true })
    }
  })
})

describe('handleWriteFile', () => {
  it('sends BOM and dominant EOL-preserved content through the whole-file write path', async () => {
    const raw = '\uFEFFbefore\r\nafter\r\n'
    const clientToolCalls: ClientToolCall<'write_file'>[] = []
    const toolCall: CodebuffToolCall<'write_file'> = {
      toolCallId: 'write-file-eol',
      toolName: 'write_file',
      input: {
        path: 'src/notes.txt',
        instructions: 'Rewrite the note without changing its text format.',
        content: 'updated\nafter\n',
      },
    }

    await handleWriteFile({
      previousToolCallFinished: Promise.resolve(),
      toolCall,
      agentState: {} as AgentState,
      clientSessionId: 'session',
      fileProcessingState: createFileProcessingState(),
      fingerprintId: 'fingerprint',
      logger,
      prompt: undefined,
      userId: undefined,
      userInputId: 'input',
      requestClientToolCall: async (clientToolCall) => {
        clientToolCalls.push(clientToolCall)
        return [
          {
            type: 'json',
            value: { file: 'src/notes.txt', message: 'Updated file' },
          },
        ]
      },
      requestOptionalFile: async () => raw,
      writeToClient: () => {},
    })

    expect(clientToolCalls).toHaveLength(1)
    const writtenInput = clientToolCalls[0]?.input
    expect(writtenInput?.type).toBe('file')
    if (writtenInput?.type !== 'file') {
      throw new Error('expected a whole-file client write')
    }
    expect(writtenInput.content).toBe('\uFEFFupdated\r\nafter\r\n')
  })

  describe('getFileProcessingValues', () => {
    it('should copy file processing state values', () => {
      const state: FileProcessingState = {
        promisesByPath: { 'test.ts': [] },
        allPromises: [],
        fileChangeErrors: [],
        fileChanges: [],
        firstFileProcessed: true,
        failedEditRequiresReadByPath: {},
        consecutiveStrReplaceFailuresByPath: {},
      }

      const result = getFileProcessingValues(state)
      expect(result.firstFileProcessed).toBe(true)
      expect(result.promisesByPath).toEqual({ 'test.ts': [] })
    })

    it('hydrates modelVisibleReadAuthorizationHashesByPath across the copy loop', () => {
      // M2-T6: the strict-edit checks use the model-visible snapshot INSTEAD of
      // reads completed later, and getUsableWholeFileAuthorizationHash keys that
      // behavior off `!== undefined`. Hydration had to round-trip the field or
      // committed snapshot semantics silently degraded to the sticky fallback
      // across turn boundaries.
      const snapshot = {
        '/repo/src/a.ts': 'hash-a',
        '/repo/src/b.ts': 'hash-b',
      }
      const result = getFileProcessingValues({
        modelVisibleReadAuthorizationHashesByPath: snapshot,
        rawReadAuthorizationHashesByPath: snapshot,
        modelVisibleRawReadAuthorizationHashesByPath: snapshot,
      })
      expect(result.modelVisibleReadAuthorizationHashesByPath).toEqual(snapshot)
      expect(result.rawReadAuthorizationHashesByPath).toEqual(snapshot)
      expect(result.modelVisibleRawReadAuthorizationHashesByPath).toEqual(
        snapshot,
      )
    })
  })

  it('requires a complete whole basis and rejects raw-only freshness drift', () => {
    const path = 'src/a.ts'
    const content = '\uFEFFone\r\ntwo\r'
    const document = captureTextDocument(content)
    const state = createFileProcessingState()
    expect(grantWholeFileReadAuthorization(state, path, content)).toBe(false)
    expect(
      grantWholeFileReadAuthorization(
        state,
        path,
        content,
        getRawReadBasis(document, 1, document.maxCapabilityLine, 'lines'),
      ),
    ).toBe(false)
    expect(hasWholeFileReadAuthorization(state, path)).toBe(false)
    expect(
      grantWholeFileReadAuthorization(
        state,
        path,
        content,
        getRawReadBasis(document, 1, document.maxCapabilityLine, 'whole'),
      ),
    ).toBe(true)
    expect(state.readAuthorizationHashesByPath?.[path]).toBe(
      document.observationHash,
    )
    expect(state.rawReadAuthorizationHashesByPath?.[path]).toBe(
      document.rawHash,
    )
    expect(isWholeFileReadAuthorizationFresh(state, path, content)).toBe(true)
    for (const drifted of ['one\r\ntwo\r', '\uFEFFone\ntwo\r']) {
      expect(captureTextDocument(drifted).observationHash).toBe(
        document.observationHash,
      )
      expect(isWholeFileReadAuthorizationFresh(state, path, drifted)).toBe(
        false,
      )
    }
  })

  it('uses the model-visible raw snapshot after a later sticky read and through state hydration', () => {
    const path = 'src/a.ts'
    const visible = captureTextDocument('one\n')
    const later = captureTextDocument('one\r\n')
    const state = createFileProcessingState()
    expect(
      grantWholeFileReadAuthorization(
        state,
        path,
        later.rawText,
        getRawReadBasis(later, 1, later.maxCapabilityLine, 'whole'),
      ),
    ).toBe(true)
    state.modelVisibleReadAuthorizationHashesByPath = {
      [path]: visible.observationHash,
    }
    state.modelVisibleRawReadAuthorizationHashesByPath = {
      [path]: visible.rawHash,
    }
    const hydrated = getFileProcessingValues(state)
    expect(
      isWholeFileReadAuthorizationFresh(hydrated, path, visible.rawText),
    ).toBe(true)
    expect(
      isWholeFileReadAuthorizationFresh(hydrated, path, later.rawText),
    ).toBe(false)
    hydrated.modelVisibleRawReadAuthorizationHashesByPath = {}
    expect(hasWholeFileReadAuthorization(hydrated, path)).toBe(false)
  })
})
