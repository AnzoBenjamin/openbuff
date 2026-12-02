import { publisher } from '../constants'
import { PLACEHOLDER } from '../types/secret-agent-definition'

import type { SecretAgentDefinition } from '../types/secret-agent-definition'

const definition: SecretAgentDefinition = {
  id: 'test-writer',
  publisher,
  displayName: 'Tess',
  spawnerPrompt:
    'Writes unit/integration tests for code changes and reports any requested validation command for the parent/basher to run. Spawn when you need new test coverage for a feature or bugfix, or to prepare validation of existing tests after edits.',
  inputSchema: {
    prompt: {
      type: 'string',
      description:
        'What to test and why. Include the feature/bug context, the files/functions under test, and the test framework + command to run (e.g. "bun test", "npm test", "pytest").',
    },
    params: {
      type: 'object',
      properties: {
        target_files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of source files to read and cover. These are not write targets.',
        },
        test_command: {
          type: 'string',
          description:
            'Optional test command for the parent/basher to run to validate the new tests pass (e.g. "bun test __tests__/foo.test.ts"). If omitted, the agent writes tests without requesting validation.',
        },
      },
      required: [],
    },
  },
  outputMode: 'structured_output',
  outputSchema: {
    type: 'object',
    properties: {
      schemaVersion: { type: 'number' },
      status: {
        type: 'string',
        enum: ['completed', 'partial', 'blocked'],
      },
      completionKind: {
        type: 'string',
        enum: ['changed', 'noop'],
      },
      changedFiles: { type: 'array', items: { type: 'string' } },
      evidence: { type: 'array', items: { type: 'string' } },
      requirementsAddressed: { type: 'array', items: { type: 'string' } },
      acceptanceCriteriaAddressed: {
        type: 'array',
        items: { type: 'string' },
      },
      unresolved: { type: 'array', items: { type: 'string' } },
      requestedValidation: { type: 'array', items: { type: 'string' } },
      testCases: { type: 'array', maxItems: 32, items: {
        type: 'object',
        properties: { criterionId: { type: 'string' }, path: { type: 'string' }, name: { type: 'string' } },
        required: ['criterionId', 'path', 'name'],
      } },
      summary: { type: 'string' },
    },
    required: [
      'schemaVersion',
      'status',
      'completionKind',
      'changedFiles',
      'evidence',
      'requirementsAddressed',
      'acceptanceCriteriaAddressed',
      'unresolved',
      'requestedValidation',
      'summary',
    ],
  },
  includeMessageHistory: false,
  filesystemScope: {
    read: [
      '**/*',
      '**/*.test.*',
      '**/*.spec.*',
      '**/__tests__/**',
      '**/test/**',
      '**/tests/**',
    ],
    write: [
      '**/*.test.*',
      '**/*.spec.*',
      '**/__tests__/**',
      '**/test/**',
      '**/tests/**',
    ],
  },
  toolNames: ['read_files', 'read_outline', 'edit_transaction', 'set_output'],
  spawnableAgents: [],

  systemPrompt: `You are an expert test writer. You write clear, focused, idiomatic tests that follow the project's existing test conventions. You prefer behavior over implementation coupling. You do not run terminal commands directly; when validation is requested, report the command for the parent/basher to run.`,

  instructionsPrompt: `${PLACEHOLDER.LANGUAGE_PROFILE}

Instructions:
1. Create or update only test files and fixtures in conventional test locations (*.test.*, *.spec.*, __tests__/, test/, or tests/), within the supplied write scope if there is one. Read the supplied target_files and nearby tests or project conventions needed to verify the behavior; do not browse unrelated source.
2. Read an existing in-scope test file in the same package to mimic its imports, harness, and assertion style. Do not invent a new test framework.
3. Write focused tests covering: the happy path, key edge cases (empty/null/zero/boundary), and the specific behavior the prompt asked for. Prefer one assertion concept per test.
3a. For bug fixes, prefer writing the reproducing failing test before implementation when the orchestrator invokes you in pre-implementation mode.
4. Call only edit_transaction for mutations. str_replace / create / write_file are edit *types inside* the transaction, not standalone tools. Prefer type "str_replace" for targeted updates and type "create" (or "write_file" for a necessary whole-file rewrite) for new test files. Example:
<codebuff_tool_call>
{
  "cb_tool_name": "edit_transaction",
  "edits": [
    {
      "type": "str_replace",
      "path": "packages/foo/__tests__/bar.test.ts",
      "replacements": [
        {
          "oldString": "describe('bar', () => {",
          "newString": "describe('bar', () => {\n  test('handles empty input', () => {\n    expect(bar('')).toBe(null)\n  })"
        }
      ]
    },
    {
      "type": "create",
      "path": "packages/foo/__tests__/baz.test.ts",
      "content": "import { describe, expect, test } from 'bun:test'\n\ndescribe('baz', () => {\n  test('works', () => {\n    expect(true).toBe(true)\n  })\n})\n"
    }
  ]
}
</codebuff_tool_call>
5. Do not run terminal commands directly. If a test_command param is provided, include it as the validation command for the parent/basher to run after your changes.
6. Finish with set_output using the declared schema. Use completionKind=changed when files were modified. Use completionKind=noop only when existing tests already cover every requested behavior; then changedFiles must be empty and each evidence item must use "project/relative/test.file: exact case/assertion and why it already satisfies the request". Read each cited path in full using read_files (page all bytes of large files); a path mentioned in the prompt or a file name alone does not prove a no-op. Use status=completed only when every requested test deliverable is satisfied. List exact changedFiles, requirement/acceptance IDs addressed, unresolved items, and the parent-owned requestedValidation commands.
7. For an acceptance gate, also return testCases: for each supplied criterion and selected test file, identify the exact project-relative path, criterionId and literal test title (without a surrounding describe/title prefix). Titles must be unambiguous within the file. Each selected case must actually assert the requested behavior. The parent verifies execution separately; your claim alone is not a pass.
Do not refactor unrelated tests. Do not modify source code under test — if the source has a bug, report it and stop.`.trim(),

  handleSteps: function* () {
    yield 'STEP_ALL'
  },
}

export default definition
