import fs from 'node:fs'
import dgram from 'node:dgram'
import net from 'node:net'
import path from 'node:path'

const mode = process.argv[2]

const step = async () => {
  if (mode === 'success') {
    console.log('qualified-ok')
    return
  }
  if (mode === 'nonzero') {
    console.log('failed-property-output')
    console.error('genuine-failing-tool')
    process.exitCode = 7
    return
  }
  if (mode === 'stderr') {
    console.error('single-stderr-observation')
    return
  }
  if (mode === 'environment') {
    console.log(
      JSON.stringify({
        explicitFlag: process.env.QUALIFIED_TEST_FLAG ?? null,
        ambientTokenPresent: 'OPENAI_API_KEY' in process.env,
        ambientImportPresent: 'IMPORTED_TEST_SENTINEL' in process.env,
        nodeOptionsPresent: 'NODE_OPTIONS' in process.env,
        scopedHome:
          process.env.HOME ===
          `${process.env.OPENBUFF_VERIFICATION_SCRATCH}/home`,
        scopedTmp:
          process.env.TMPDIR ===
          `${process.env.OPENBUFF_VERIFICATION_SCRATCH}/tmp`,
        selectedInput: fs.readFileSync('source.txt', 'utf8'),
        autoEnvFilePresent: fs.existsSync('.env'),
      }),
    )
    return
  }
  if (mode === 'cache') {
    const cache = process.env.OPENBUFF_VERIFICATION_RO_CACHE
    console.log(fs.readFileSync(path.join(cache, 'fixture.txt'), 'utf8'))
    try {
      fs.writeFileSync(path.join(cache, 'must-not-be-created'), 'mutation')
      console.error('cache-write-allowed')
      process.exitCode = 17
    } catch {
      console.error('cache-write-denied')
      process.exitCode = 42
    }
    return
  }
  if (mode === 'readonly') {
    try {
      fs.writeFileSync('source.txt', 'mutated')
      console.log('input-write-allowed')
    } catch {
      console.log('input-write-denied')
      process.exitCode = 42
    }
    return
  }
  if (mode === 'readonly-create') {
    try {
      fs.writeFileSync('must-not-be-created', 'new-file')
      console.log('snapshot-create-allowed')
    } catch {
      console.log('snapshot-create-denied')
      process.exitCode = 42
    }
    return
  }
  if (mode === 'outside') {
    try {
      fs.mkdirSync(path.dirname(process.argv[3]), { recursive: true })
      fs.writeFileSync(process.argv[3], 'escaping-write')
      console.log('outside-write-allowed')
    } catch {
      console.log('outside-write-denied')
      process.exitCode = 42
    }
    return
  }
  if (mode === 'network-namespace') {
    console.log(fs.readlinkSync('/proc/self/ns/net'))
    return
  }
  if (mode === 'udp-network') {
    const { port } = JSON.parse(process.argv[3])
    const socket = dgram.createSocket('udp4')
    const finish = (allowed) => {
      clearTimeout(timer)
      socket.close()
      console.log(allowed ? 'udp-allowed' : 'udp-denied')
      process.exitCode = allowed ? 0 : 42
    }
    const timer = setTimeout(() => finish(false), 1000)
    socket.once('message', () => finish(true))
    socket.once('error', () => finish(false))
    socket.send(Buffer.from('owned-network-canary'), port, '127.0.0.1')
    return
  }
  if (mode === 'network') {
    const address = JSON.parse(process.argv[3])
    const socket = net.createConnection({
      host: '127.0.0.1',
      port: address.port,
    })
    socket.once('connect', () => {
      socket.destroy()
      console.log('tcp-allowed')
      process.exitCode = 0
    })
    socket.once('error', () => {
      console.log('tcp-denied')
      process.exitCode = 42
    })
    socket.setTimeout(1500, () => {
      socket.destroy()
      console.log('tcp-timeout')
      process.exitCode = 42
    })
    return
  }
  if (mode === 'overflow') {
    process.stdout.write(Buffer.alloc(65_536, 65))
    return
  }
  if (mode === 'loop') {
    setInterval(() => {}, 100)
    setTimeout(() => {
      console.log('budget-returned-control')
      process.exitCode = 0
    }, 15_000)
    return
  }
  if (mode === 'servant') {
    setTimeout(() => {
      fs.writeFileSync(
        path.join(process.env.OPENBUFF_VERIFICATION_SCRATCH, 'late-child'),
        'late',
      )
      console.log('late-child-returned')
      process.exitCode = 0
    }, 5_000)
    return
  }
  if (mode === 'child') {
    const grandchild = Bun.spawn(
      [process.execPath, '--no-env-file', import.meta.file, 'servant'],
      {
        env: process.env,
        stdout: 'inherit',
        stderr: 'inherit',
        stdin: 'ignore',
        detached: true,
      },
    )
    console.log(JSON.stringify({ grandchildPid: grandchild.pid }))
    return
  }
  if (mode === 'tree') {
    const child = Bun.spawn(
      [process.execPath, '--no-env-file', import.meta.file, 'child'],
      {
        env: process.env,
        stdout: 'pipe',
        stderr: 'inherit',
        stdin: 'ignore',
        detached: true,
      },
    )
    const childReport = await new Response(child.stdout).text()
    console.log(JSON.stringify({ report: childReport.trim() }))
    return
  }
  process.exitCode = 64
}

void step()
