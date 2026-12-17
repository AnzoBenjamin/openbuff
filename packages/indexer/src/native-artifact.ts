import { Buffer } from 'node:buffer'

/** Check the executable format and machine before assigning a target label.
 * This establishes packaging identity, not that the program ran on that OS. */
export function verifyNativeExecutableTarget(
  bytes: Buffer,
  platform: string,
  arch: string,
): void {
  const invalid = () =>
    new Error(
      `Native repository intelligence executable architecture mismatch: expected ${platform}-${arch}`,
    )
  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) {
    if (
      bytes.length < 64 ||
      !bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
      bytes[4] !== 2 ||
      bytes[5] !== 1 ||
      bytes[6] !== 1 ||
      ![0, 3].includes(bytes[7]!) ||
      ![2, 3].includes(bytes.readUInt16LE(16)) ||
      bytes.readUInt16LE(18) !== (arch === 'x64' ? 62 : 183)
    )
      throw invalid()
    return
  }
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) {
    if (
      bytes.length < 32 ||
      bytes.readUInt32LE(0) !== 0xfeedfacf ||
      bytes.readUInt32LE(4) !== (arch === 'x64' ? 0x01000007 : 0x0100000c) ||
      bytes.readUInt32LE(12) !== 2
    )
      throw invalid()
    return
  }
  if (platform === 'win32' && arch === 'x64') {
    if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) throw invalid()
    const offset = bytes.readUInt32LE(0x3c)
    if (
      offset < 64 ||
      offset > bytes.length - 24 ||
      bytes.readUInt32LE(offset) !== 0x00004550 ||
      bytes.readUInt16LE(offset + 4) !== 0x8664 ||
      bytes.readUInt16LE(offset + 20) < 112 ||
      offset + 24 + bytes.readUInt16LE(offset + 20) > bytes.length ||
      (bytes.readUInt16LE(offset + 22) & 0x2002) !== 0x0002 ||
      bytes.readUInt16LE(offset + 24) !== 0x020b
    )
      throw invalid()
    return
  }
  throw new Error(
    `Unsupported native repository intelligence target: ${platform}-${arch}`,
  )
}
