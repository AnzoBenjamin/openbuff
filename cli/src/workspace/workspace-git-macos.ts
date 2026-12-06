import { dlopen, read } from 'bun:ffi'
import { closeSync, constants as fs, fstatSync, read as readFileDescriptor } from 'node:fs'
import { constants } from 'node:os'

let native: ReturnType<typeof load> | undefined

function load() {
  if (process.platform !== 'darwin') throw new Error('macOS Git relative I/O is unavailable on this host.')
  const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
    openat: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
    mkdirat: { args: ['i32', 'ptr', 'u32'], returns: 'i32' },
    linkat: { args: ['i32', 'ptr', 'i32', 'ptr', 'i32'], returns: 'i32' },
    unlinkat: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
    renameat: { args: ['i32', 'ptr', 'i32', 'ptr'], returns: 'i32' },
    __error: { args: [], returns: 'ptr' },
  })
  const name = (leaf: string) => {
    if (!leaf || leaf === '.' || leaf === '..' || /[/\0]/.test(leaf)) throw new Error('Invalid relative Git name.')
    return Buffer.from(`${leaf}\0`)
  }
  const check = (result: number, operation: string) => {
    if (result === 0) return
    const address = symbols.__error()
    const errno = address ? read.i32(address) : 0
    const code = Object.entries(constants.errno).find(([, value]) => value === errno)?.[0] ?? 'EIO'
    throw Object.assign(new Error(`${code}: macOS Git relative ${operation} failed.`), { code, errno })
  }
  const openRead = (fd: number, leaf: string) => {
    // No O_CREAT here: the three-argument call needs no variadic mode argument.
    const child = symbols.openat(fd, name(leaf), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK)
    if (child < 0) check(child, 'open')
    return child
  }
  return {
    readHandle(fd: number, leaf: string) {
      const child = openRead(fd, leaf)
      return {
        async stat(_options: { bigint: true }) { return fstatSync(child, { bigint: true }) },
        read(buffer: Buffer, offset: number, length: number, position: number) {
          return new Promise<{ bytesRead: number }>((resolve, reject) => {
            readFileDescriptor(child, buffer, offset, length, position, (error, bytesRead) => {
              if (error) reject(error)
              else resolve({ bytesRead })
            })
          })
        },
        async close() { closeSync(child) },
      }
    },
    stat(fd: number, leaf: string) {
      const child = openRead(fd, leaf)
      try { return fstatSync(child, { bigint: true }) } finally { closeSync(child) }
    },
    mkdir(fd: number, leaf: string, mode: number) { check(symbols.mkdirat(fd, name(leaf), mode), 'mkdir') },
    link(fd: number, from: string, to: string) { check(symbols.linkat(fd, name(from), fd, name(to), 0), 'link') },
    unlink(fd: number, leaf: string) { check(symbols.unlinkat(fd, name(leaf), 0), 'unlink') },
    rename(fd: number, from: string, to: string) { check(symbols.renameat(fd, name(from), fd, name(to)), 'rename') },
  }
}

export function macGitRelativeIO() {
  return native ??= load()
}
