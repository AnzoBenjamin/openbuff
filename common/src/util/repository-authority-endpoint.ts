import path from 'node:path'

/** The authority only accepts local endpoints; UNC named pipes never cross this boundary. */
export function isRepositoryAuthorityEndpoint(value: string, platform: NodeJS.Platform = process.platform): boolean {
  if (typeof value !== 'string' || !value || value.includes('\0')) return false
  if (platform === 'win32') return /^\\\\\.\\pipe\\openbuff-authority-[A-Za-z0-9_-]{1,128}$/.test(value)
  return path.posix.isAbsolute(value)
}
