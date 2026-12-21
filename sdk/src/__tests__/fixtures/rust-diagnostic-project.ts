import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** Synthetic Rust source layout only; no compiler is installed or invoked. */
export function createRustDiagnosticProject(params: {
  projectRoot: string
  validationRoot?: string
}) {
  const { projectRoot, validationRoot } = params
  const executionRoot = validationRoot ? path.join(projectRoot, validationRoot) : projectRoot
  const sourceDirectory = path.join(executionRoot, 'src')
  mkdirSync(sourceDirectory, { recursive: true })
  mkdirSync(path.join(projectRoot, 'src'), { recursive: true })
  writeFileSync(path.join(projectRoot, 'src', 'lib.rs'), 'pub fn repository_root() {}\n')
  writeFileSync(path.join(sourceDirectory, 'lib.rs'), 'pub fn selected_crate() {}\n')
  return {
    projectRoot,
    validationRoot,
    executionRoot,
    repositoryFile: 'src/lib.rs',
    diagnosticFile: 'src/lib.rs',
    selectedFile: validationRoot ? `${validationRoot}/src/lib.rs` : 'src/lib.rs',
  }
}

export function rustCompilerOutput(params: {
  file?: string
  message?: string
  beyondHookClip?: boolean
} = {}): string {
  const diagnostic = `error[E0308]: ${params.message ?? 'mismatched types'}\n  --> ${params.file ?? 'src/lib.rs'}:7:5`
  const prefix = params.beyondHookClip
    ? Array.from({ length: 900 }, (_, index) => `build context ${index}`).join('\n')
    : 'build context'
  return `${prefix}\n${diagnostic}\n`
}
