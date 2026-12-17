import { Buffer } from 'node:buffer'

/** Synthetic headers for packaging refusal tests only; these are not programs. */
export function nativeHeaderFixture(target: string): Buffer {
  const [platform, arch] = target.split('-')
  const bytes = Buffer.alloc(256)
  if (platform === 'linux') {
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(bytes)
    bytes.writeUInt16LE(3, 16)
    bytes.writeUInt16LE(arch === 'x64' ? 62 : 183, 18)
  } else if (platform === 'darwin') {
    bytes.writeUInt32LE(0xfeedfacf)
    bytes.writeUInt32LE(arch === 'x64' ? 0x01000007 : 0x0100000c, 4)
    bytes.writeUInt32LE(2, 12)
  } else if (platform === 'win32') {
    bytes.writeUInt16LE(0x5a4d)
    bytes.writeUInt32LE(64, 0x3c)
    bytes.writeUInt32LE(0x00004550, 64)
    bytes.writeUInt16LE(0x8664, 68)
    bytes.writeUInt16LE(112, 84)
    bytes.writeUInt16LE(0x0002, 86)
    bytes.writeUInt16LE(0x020b, 88)
  } else throw new Error(`Unknown test target ${target}`)
  return bytes
}
