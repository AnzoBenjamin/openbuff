import { useMemo } from 'react'

import { getCliEnv } from '../../utils/env'
import { resolveWorkspaceDisplay, type WorkspaceDisplay } from '../../workspace/workspace-release-hardening'
import { workspaceChinese } from './workspace-chrome-zh'

// Only apply substitutions to owned labels, before inserting any display data.
const asciiGlyphs: Readonly<Record<string, string>> = {
  '·': '|', '│': '|', '…': '...', '–': '-', '—': '-', '↑↓': 'Up/Down',
  '●': '*', '○': 'o', '✕': 'x', '’': "'",
  '←': '<-', '→': '->', '›': '>', '◆': '*', '▾': '-', '▸': '+', '↳': '+',
}

export function workspaceChrome({ asciiFallback, locale }: WorkspaceDisplay) {
  function t(label: string, ...values: (string | number)[]) {
    const translated = locale === 'zh-CN' && Object.hasOwn(workspaceChinese, label) ? workspaceChinese[label]! : label
    const template = asciiFallback ? translated.replace(/↑↓|[·│…–—←→›◆▾▸↳●○✕’]/gu, glyph => asciiGlyphs[glyph]!) : translated
    return values.length ? template.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)])) : template
  }
  return {
    t, asciiFallback, locale,
    separator: asciiFallback ? ' | ' : ' · ',
    selected: asciiFallback ? '>' : '›',
    marked: asciiFallback ? '*' : '◆',
    clipMark: asciiFallback ? '.' : '…',
  } as const
}

/** One typed environment snapshot per mounted surface. No environment reads in row loops. */
export function useWorkspaceChrome(forceAscii = false) {
  return useMemo(() => workspaceChrome(resolveWorkspaceDisplay(getCliEnv(), forceAscii)), [forceAscii])
}
