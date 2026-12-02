#!/usr/bin/env bun

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runSuites } from '../../scripts/run-workspace-tests'

// Preserve the production renderer path and seed the native asset root before
// Bun's isolated workers capture their initial environment.
if (import.meta.main) {
  const [lane, ...args] = process.argv.slice(2)
  if (lane !== 'unit' && lane !== 'integration') throw new Error('Expected unit or integration CLI test lane')
  process.exitCode = await runSuites('cli', lane, args, {
    bunArgs: ['--preload', './scripts/preload-opentui.ts'],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      OTUI_ASSET_ROOT:
        process.env.OTUI_ASSET_ROOT ||
        resolve(dirname(fileURLToPath(import.meta.resolve('@opentui/core'))), '../..'),
    },
  })
}
