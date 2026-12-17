const markers = {
  '--smoke-tree-sitter': 'tree-sitter smoke ok',
  '--smoke-code-map': 'code-map smoke ok',
  '--smoke-intelligence':
    '{"smoke":"repository intelligence ok","backend":"rust-sqlite"}',
  '--smoke-opentui': 'opentui smoke ok',
  '--smoke-bootscreen': 'openbuff bootscreen ok',
} as const

function write(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => (error ? reject(error) : resolve()))
  })
}

if (process.argv[2] === '--late-writer') {
  await Bun.sleep(200)
  await write(process.stderr, 'Unhandled rejection: inherited pipe\n')
  process.exit(0)
}

const flag = process.argv[2] as keyof typeof markers
const scenario =
  flag === process.env.SMOKE_FIXTURE_FLAG
    ? process.env.SMOKE_FIXTURE_SCENARIO
    : undefined

if (
  scenario !== 'missing' &&
  scenario !== 'split-between-streams' &&
  scenario !== 'silent-hang'
) {
  await write(process.stdout, `${markers[flag]}\n`)
}

switch (scenario) {
  case 'fatal':
    await write(process.stderr, 'Unhandled rejection: smoke fixture failure\n')
    break
  case 'late-split-fatal':
    await write(process.stdout, `${'x'.repeat(32 * 1024)}\n`)
    await write(process.stderr, 'Unhandled rejec')
    await Bun.sleep(30)
    await write(process.stdout, `${'y'.repeat(32 * 1024)}\n`)
    await Bun.sleep(30)
    await write(process.stderr, 'tion: smoke fixture failure\n')
    break
  case 'split-between-streams': {
    const marker = markers[flag]
    await write(process.stdout, marker.slice(0, 8))
    await Bun.sleep(30)
    await write(process.stderr, marker.slice(8))
    break
  }
  case 'nonzero':
    process.exitCode = 7
    break
  case 'drain-fatal':
    Bun.spawn([process.execPath, '--late-writer'], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'inherit',
    }).unref()
    break
  case 'hang':
  case 'silent-hang':
    await Bun.sleep(60_000)
    break
}

export {}
