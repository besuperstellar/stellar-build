import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, rename, rm } from 'node:fs/promises'
import { crc32, deflateRawSync } from 'node:zlib'

export type ZipInput = { nameInZip: string; sourcePath: string; executable: boolean }

const LOCAL_HEADER_SIGNATURE = 0x04034b50
const DIRECTORY_HEADER_SIGNATURE = 0x02014b50
const END_OF_DIRECTORY_SIGNATURE = 0x06054b50
// MS-DOS date for 1980-01-01, the earliest a zip can hold: (year - 1980) << 9 | month << 5 | day.
const DOS_DATE_1980_01_01 = (1 << 5) | 1
const VERSION_MADE_BY_UNIX = (3 << 8) | 20
const VERSION_NEEDED = 20
const FLAG_UTF8_NAME = 0x0800
const METHOD_DEFLATE = 8
// A ZIP32 field holding all ones marks a value kept in a ZIP64 record, so the largest value this
// writer stores is one less.
const ZIP32_ENTRY_COUNT_MARKER = 0xffff
const ZIP32_MARKER = 0xffffffff

/**
 * Writes a zip that depends only on the inputs' names, bytes and executable flags, and returns its
 * SHA-256. It writes no ZIP64 records, so it refuses 65,535 entries or more, and an offset or size
 * of 0xffffffff bytes or more. Release zips stay far below both, and readZipEntries reads ZIP64 for
 * archives made elsewhere.
 */
export async function writeReproducibleZip(
  inputs: readonly ZipInput[],
  destinationPath: string,
): Promise<string> {
  const sorted = [...inputs].sort((left, right) => compareNames(left.nameInZip, right.nameInZip))
  for (let index = 1; index < sorted.length; index++) {
    const name = sorted[index]?.nameInZip
    if (name === sorted[index - 1]?.nameInZip) throw new Error(`${name} is in the zip twice`)
  }
  checkZip32Field(`${destinationPath}: its entry count`, sorted.length, ZIP32_ENTRY_COUNT_MARKER)
  const temporaryPath = `${destinationPath}.${randomUUID()}.part`
  const hash = createHash('sha256')
  const handle = await open(temporaryPath, 'wx')
  try {
    let offset = 0
    const write = async (bytes: Uint8Array): Promise<void> => {
      hash.update(bytes)
      await handle.write(bytes)
      offset += bytes.length
    }
    const directory: Uint8Array[] = []
    for (const input of sorted) {
      const name = Buffer.from(input.nameInZip, 'utf8')
      const content = await readFile(input.sourcePath)
      const compressed = deflateRawSync(content, { level: 9 })
      checkZip32Field(`${input.nameInZip}: its offset`, offset, ZIP32_MARKER)
      checkZip32Field(`${input.nameInZip}: its size`, content.length, ZIP32_MARKER)
      checkZip32Field(`${input.nameInZip}: its compressed size`, compressed.length, ZIP32_MARKER)
      const checksum = crc32(content) >>> 0
      const mode = input.executable ? 0o100755 : 0o100644
      directory.push(
        directoryHeader(name, checksum, compressed.length, content.length, mode, offset),
      )
      await write(localHeader(name, checksum, compressed.length, content.length))
      await write(compressed)
    }
    const directoryOffset = offset
    for (const header of directory) await write(header)
    const directorySize = offset - directoryOffset
    checkZip32Field(
      `${destinationPath}: its central directory's offset`,
      directoryOffset,
      ZIP32_MARKER,
    )
    checkZip32Field(`${destinationPath}: its central directory's size`, directorySize, ZIP32_MARKER)
    await write(endOfDirectory(sorted.length, directorySize, directoryOffset))
    await handle.close()
    await rename(temporaryPath, destinationPath)
  } catch (error) {
    await handle.close().catch(() => {})
    await rm(temporaryPath, { force: true })
    throw error
  }
  return hash.digest('hex')
}

/** Throws when `value` is `marker` or more, which only ZIP64 can hold. */
export function checkZip32Field(description: string, value: number, marker: number): void {
  if (value >= marker) {
    throw new Error(
      `${description} is ${value}, which needs ZIP64, and writeReproducibleZip writes no ZIP64`,
    )
  }
}

function compareNames(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

function localHeader(
  name: Uint8Array,
  checksum: number,
  compressedSize: number,
  size: number,
): Uint8Array {
  const header = Buffer.alloc(30 + name.length)
  header.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0)
  header.writeUInt16LE(VERSION_NEEDED, 4)
  header.writeUInt16LE(FLAG_UTF8_NAME, 6)
  header.writeUInt16LE(METHOD_DEFLATE, 8)
  header.writeUInt16LE(0, 10)
  header.writeUInt16LE(DOS_DATE_1980_01_01, 12)
  header.writeUInt32LE(checksum, 14)
  header.writeUInt32LE(compressedSize, 18)
  header.writeUInt32LE(size, 22)
  header.writeUInt16LE(name.length, 26)
  header.writeUInt16LE(0, 28)
  header.set(name, 30)
  return header
}

function directoryHeader(
  name: Uint8Array,
  checksum: number,
  compressedSize: number,
  size: number,
  mode: number,
  localHeaderOffset: number,
): Uint8Array {
  const header = Buffer.alloc(46 + name.length)
  header.writeUInt32LE(DIRECTORY_HEADER_SIGNATURE, 0)
  header.writeUInt16LE(VERSION_MADE_BY_UNIX, 4)
  header.writeUInt16LE(VERSION_NEEDED, 6)
  header.writeUInt16LE(FLAG_UTF8_NAME, 8)
  header.writeUInt16LE(METHOD_DEFLATE, 10)
  header.writeUInt16LE(0, 12)
  header.writeUInt16LE(DOS_DATE_1980_01_01, 14)
  header.writeUInt32LE(checksum, 16)
  header.writeUInt32LE(compressedSize, 20)
  header.writeUInt32LE(size, 24)
  header.writeUInt16LE(name.length, 28)
  header.writeUInt16LE(0, 30)
  header.writeUInt16LE(0, 32)
  header.writeUInt16LE(0, 34)
  header.writeUInt16LE(0, 36)
  header.writeUInt32LE((mode << 16) >>> 0, 38)
  header.writeUInt32LE(localHeaderOffset, 42)
  header.set(name, 46)
  return header
}

function endOfDirectory(entryCount: number, directorySize: number, directoryOffset: number) {
  const record = Buffer.alloc(22)
  record.writeUInt32LE(END_OF_DIRECTORY_SIGNATURE, 0)
  record.writeUInt16LE(0, 4)
  record.writeUInt16LE(0, 6)
  record.writeUInt16LE(entryCount, 8)
  record.writeUInt16LE(entryCount, 10)
  record.writeUInt32LE(directorySize, 12)
  record.writeUInt32LE(directoryOffset, 16)
  record.writeUInt16LE(0, 20)
  return record
}
