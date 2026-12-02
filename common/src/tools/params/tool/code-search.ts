import z from 'zod/v4'

import { $getNativeToolCallExampleString, jsonToolResultSchema } from '../utils'
import { executionRefusalSchema } from '../execution-refusal'
import { processCleanupSchema } from '../process-cleanup'
import { executionUsageSchema } from '../execution-usage'
import { nativeWaitStatusFields } from '../native-wait-status'

import type { $ToolParams } from '../../constants'

const executionFields = {
  exitCode: z.number().int().optional(),
  errorMessage: z.string().optional(),
  executionRefusal: executionRefusalSchema.optional(),
  processCleanup: processCleanupSchema.optional(),
  executionUsage: executionUsageSchema.optional(),
  ...nativeWaitStatusFields,
  executionSignal: z.number().int().optional(),
}

const toolName = 'code_search'
const endsAgentStep = true
const inputSchema = z
  .object({
    pattern: z
      .string()
      .min(1, 'Pattern cannot be empty')
      .describe(`The pattern to search for.`),
    flags: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe(
        `Optional safe ripgrep flags as one string or argv tokens (e.g., "-i -g *.ts -A 2" or ["-i", "-g", "*.ts", "-A", "2"]). Allowed: -i/--ignore-case, -S/--smart-case, -s/--case-sensitive, -w/--word-regexp, -F/--fixed-strings, -U/--multiline, --multiline-dotall, -g/--glob, -t/--type, -T/--type-not, context -A/-B/-C (and long forms), and -l/--files-with-matches to list matching paths. JSON quotes delimit the string; do not embed another quote pair around the entire expression. Line numbers are automatic; -n/--line-number are ignored. Flags such as -c/--count, --count-matches, -v/--invert-match, -r/--replace, --exec, and -z/--null are rejected.`,
      ),
    cwd: z
      .string()
      .optional()
      .describe(
        `Optional working directory or single file to search within, relative to the project root or absolute. Absolute paths may be outside the project. A directory becomes ripgrep's cwd and scopes the search under that path (plus existing blessed hidden dirs when no paths are given); a file scopes the search to that file only (process cwd = project root when the file is under the project, else the file's parent). Defaults to searching the entire project root.`,
      ),
    paths: z
      .array(z.string().min(1))
      .optional()
      .describe(
        `Optional list of file and/or directory paths to search (relative to the project root, or absolute). When non-empty, ripgrep searches only these targets instead of the whole cwd tree (and does not auto-expand hidden dirs). Can be combined with a file cwd.`,
      ),
    maxResults: z
      .number()
      .int()
      .positive()
      .optional()
      .default(15)
      .describe(
        `Maximum number of results to return per file. Defaults to 15. There is also a global limit of 250 results across all files.`,
      ),
  })
  .describe(
    `Search for string patterns in the project's files. This tool uses ripgrep (rg), a fast line-oriented search tool. Use this tool only when read_files is not sufficient to find the files you need.`,
  )
// Field descriptions are compacted out of the provider schema for read-only
// tools (see shouldPreserveProviderSchemaDescriptions), so this description is
// the model's only copy of the flag allowlist and scoping rules.
const description = `
Search file contents and filenames with ripgrep. Use it to find references, definitions, imports, strings, or config across many files; use read_files when you already know the file.

- \`pattern\` is a Rust regex: escape special characters such as { } ( ) . and use \\b for word boundaries. Be specific, e.g. "(function foo|const foo)" or "def foo" rather than "foo".
- \`flags\` (one string or an argv array) accepts only: -i, -S, -s, -w, -F (literal pattern), -U / --multiline-dotall, -g <glob>, -t <type> / -T <type> (e.g. "-t ts -t js"), -A/-B/-C <n>, and -l (matching paths only). Other flags such as -c, -v, -r, --exec, and -z are rejected; line numbers are automatic.
- Scope with \`cwd\` (a directory, or one file) and/or \`paths\` (specific files and directories). Relative paths resolve from the project root. Binary, hidden, and gitignored files are skipped.
- Results: at most \`maxResults\` per file (default 15) and 250 in total; truncation is reported.
- Read the result before ending your turn.

Examples:
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: { pattern: 'foo\\.bar = 1\\.0' },
  endsAgentStep,
})}
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: { pattern: 'function.*authenticate', flags: '-i -t ts -t js' },
  endsAgentStep,
})}
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: { pattern: 'export function', paths: ['src/utils.ts', 'src/lib'] },
  endsAgentStep,
})}
`.trim()

export const codeSearchParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: jsonToolResultSchema(
    z.union([
      z.object({
        ...executionFields,
        stdout: z.string(),
        stderr: z.string().optional(),
        exitCode: z.number().optional(),
        message: z.string(),
      }),
      z.object({
        ...executionFields,
        message: z.string(),
        status: z.enum(['passed', 'failed', 'unknown']).optional(),
        stdoutOmittedForLength: z.literal(true),
        stdoutExcerpt: z.string().optional(),
        stderrExcerpt: z.string().optional(),
        exitCode: z.number().optional(),
      }),
      z.object({
        ...executionFields,
        errorMessage: z.string(),
        stdout: z.string().optional(),
        stderr: z.string().optional(),
        message: z.string().optional(),
      }),
    ]),
  ),
} satisfies $ToolParams
