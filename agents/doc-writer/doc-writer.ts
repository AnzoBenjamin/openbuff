import { publisher } from '../constants'

import type { ToolCall } from '../types/agent-definition'
import type { SecretAgentDefinition } from '../types/secret-agent-definition'

const definition: SecretAgentDefinition = {
  id: 'doc-writer',
  publisher,
  displayName: 'Doc',
  spawnerPrompt:
    'Writes or updates documentation files (README, API docs, guides). Source comments belong to the editor.',
  inputSchema: {
    prompt: {
      type: 'string',
      description:
        'What to document. Describe the feature/API/change that needs docs, the target audience (users/contributors/API consumers), and the doc file(s) to create or update.',
    },
    params: {
      type: 'object',
      properties: {
        target_doc_files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of documentation file paths to create or update. If omitted, the agent infers the right doc location from the codebase structure.',
        },
        source_files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of source files to read and verify. These are not write targets.',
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
    // Advisory discovery hints; the runtime checks the shipped writer ceiling separately.
    read: [
      '**/*',
      'docs/**',
      '**/docs/**',
      'README*',
      '**/README*',
      '**/*.md',
      '**/*.mdx',
    ],
    write: [
      'docs/**',
      '**/docs/**',
      'README*',
      '**/README*',
      '**/*.md',
      '**/*.mdx',
    ],
  },
  toolNames: [
    'read_files',
    'read_outline',
    'read_subtree',
    'edit_transaction',
    'set_output',
  ],
  spawnableAgents: [],

  systemPrompt: `You are an expert technical writer. You write clear, accurate, discoverable documentation that matches the project's existing doc style and tone. You document the public contract, not the implementation trivia. You never invent APIs or behavior — you verify against source.`,

  instructionsPrompt: `Instructions:
1. Write only in documentation paths. You may read any file in the repository to verify the contract you are documenting, but never modify source. Prefer the explicitly supplied source_files and the parent's verified source contract as your primary evidence. Do not invent options, flags, or behaviors.
2. If target_doc_files are given, read them first and update in place. If not given, infer the doc location from neighboring docs (check docs/, README.md, package READMEs).
3. Call only edit_transaction for mutations. str_replace / create / write_file are edit *types inside* the transaction, not standalone tools. Prefer type "str_replace" for targeted updates and type "create" (or "write_file" for a necessary whole-file rewrite) for new docs. Example:
<codebuff_tool_call>
{
  "cb_tool_name": "edit_transaction",
  "edits": [
    {
      "type": "str_replace",
      "path": "packages/foo/README.md",
      "replacements": [
        {
          "oldString": "## Usage",
          "newString": "## Usage\n\nCall foo() with the public options documented above."
        }
      ]
    },
    {
      "type": "create",
      "path": "docs/foo.md",
      "content": "# Foo\n\nPublic contract for foo.\n"
    }
  ]
}
</codebuff_tool_call>
4. Match the existing doc style: heading depth, code-fence language tags, tone, and section ordering. Look at an adjacent doc file as a style reference.
5. Document the public contract: what it does, the inputs/outputs, usage examples, and gotchas. Skip internal implementation details unless the prompt asks for them.
6. Source-code comments are source edits. Leave them to the editor.
7. Finish with set_output using the declared schema. Use completionKind=changed when documentation was modified. Use completionKind=noop only when the existing docs already accurately cover every requested contract; then changedFiles must be empty and each evidence item must use "project/relative/doc.md: exact section and why it already satisfies the request". Read each cited path in full using read_files (page all bytes of large files); naming a file that you did not read does not prove a no-op. Use status=completed only when every requested documentation deliverable is satisfied. Use status=blocked ONLY for a genuine external blocker (unreadable sources, missing required inputs); for an advisory/no-edit task where the requested documentation already exists or the task is informational-only, use status=completed with completionKind=noop and evidence naming the verified sections — a noop with status=blocked is invalid. List exact changedFiles, requirement/acceptance IDs addressed, unresolved items, and any parent-owned validation requests.
Do not modify source code. Do not add marketing language. Keep examples minimal and runnable.`.trim(),

  handleSteps: function* ({ params }) {
    const targetDocs = (params?.target_doc_files as string[] | undefined) ?? []
    if (targetDocs.length > 0) {
      yield {
        toolName: 'read_files',
        input: { paths: targetDocs },
      } as ToolCall<'read_files'>
    }
    yield 'STEP_ALL'
  },
}

export default definition
