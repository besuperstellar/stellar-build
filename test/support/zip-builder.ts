import { crc32, deflateRawSync } from 'node:zlib'

export type ZipBuilderEntry = {
  name: string
  content: Uint8Array | string
  /** Stores the entry uncompressed instead of deflating it. */
  stored?: boolean
  /** Pads the local header's extra field so that the entry's data starts at a multiple of this. */
  alignDataTo?: number
}

/** Returns a zip of the entries, in order, with no data descriptors and no ZIP64 records. */
export function buildZip(entries: readonly ZipBuilderEntry[]): Uint8Array {
  const parts: Uint8Array[] = []
  const directory: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const content =
      typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content
    const name = Buffer.from(entry.name, 'utf8')
    const stored = entry.stored === true
    const data = stored ? content : deflateRawSync(content)
    const checksum = crc32(content) >>> 0
    const unpadded = offset + 30 + name.length
    const align = entry.alignDataTo ?? 1
    const extra = new Uint8Array((align - (unpadded % align)) % align)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(stored ? 0 : 8, 8)
    local.writeUInt16LE(0x21, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(extra.length, 28)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(stored ? 0 : 8, 10)
    central.writeUInt16LE(0x21, 14)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(content.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    parts.push(local, name, extra, data)
    directory.push(central, name)
    offset += local.length + name.length + extra.length + data.length
  }
  const directoryBytes = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directoryBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directoryBytes, end])
}
