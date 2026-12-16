import { createPublicKey } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export function readBrokerPublicKey(file: string, resultDirs: string[]) {
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096)
    throw new Error('Expected a standalone broker public key file')
  const location = fs.realpathSync(file)
  for (const dir of new Set(resultDirs)) {
    if (!fs.existsSync(dir)) continue
    const rel = path.relative(fs.realpathSync(dir), location)
    if (!rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
      throw new Error('Broker public key must be outside the result directories')
  }
  return fs.readFileSync(location, 'utf8')
}

// No key discovery. Only accept a single Ed25519 SPKI from the operator.
export function trustedKey(pem: string) {
  const text = pem.trim().replaceAll('\r\n', '\n')
  if (!text.startsWith('-----BEGIN PUBLIC KEY-----'))
    throw new Error('Expected a public key')
  const key = createPublicKey(text)
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    key.export({ format: 'pem', type: 'spki' }).toString().trim() !== text
  )
    throw new Error('Invalid broker public key')
  return key
}
