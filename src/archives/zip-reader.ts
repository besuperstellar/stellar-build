import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { pipeline as pipelineWithCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw } from 'node:zlib'
import type { RandomAccessSource } from './random-access-source.ts'

export type ZipEntry = {
  name: string
  compressedSize: number
  size: number
  crc32: number
  method: 'stored' | 'deflate'
  localHeaderOffset: number
  kind: 'file' | 'folder' | 'symlink'
  /**
   * The Unix mode from the high 16 bits of the external attributes, when the entry was made on
   * Unix. Some writers, such as Python's zipfile, leave out the file type bits.
   */
  unixMode: number | null
}

const END_OF_DIRECTORY_SIGNATURE = 0x06054b50
const END_OF_DIRECTORY_LENGTH = 22
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_LOCATOR_LENGTH = 20
const ZIP64_END_OF_DIRECTORY_SIGNATURE = 0x06064b50
const ZIP64_END_OF_DIRECTORY_LENGTH = 56
const DIRECTORY_HEADER_SIGNATURE = 0x02014b50
const DIRECTORY_HEADER_LENGTH = 46
const LOCAL_HEADER_SIGNATURE = 0x04034b50
const LOCAL_HEADER_LENGTH = 30
const ZIP64_EXTRA_FIELD = 0x0001
const MADE_ON_UNIX = 3
const UNIX_TYPE_MASK = 0o170000
const UNIX_SYMLINK = 0o120000
const UNIX_FOLDER = 0o040000
// Cap each compressed read at 8 MiB so an HTTP range source issues one request per 8 MiB.
const READ_CHUNK_BYTES = 8 * 1024 * 1024

/**
 * Returns the archive's entries from its central directory: one read of the end records, and one of
 * the directory when the first read doesn't hold it.
 */
export async function readZipEntries(source: RandomAccessSource): Promise<ZipEntry[]> {
  const size = source.sizeInBytes
  const tailLength = Math.min(
    size,
    END_OF_DIRECTORY_LENGTH + 0xffff + ZIP64_LOCATOR_LENGTH + ZIP64_END_OF_DIRECTORY_LENGTH,
  )
  const tailStart = size - tailLength
  const tail = await source.read(tailStart, tailLength)
  const tailView = viewBytes(tail)
  const endIndex = findEndOfDirectory(tail, tailView)
  if (endIndex === null) throw archiveError(source, 'has no end of central directory record')
  let entryCount = tailView.getUint16(endIndex + 10, true)
  let directorySize = tailView.getUint32(endIndex + 12, true)
  let directoryOffset = tailView.getUint32(endIndex + 16, true)
  if (
    tailView.getUint16(endIndex + 4, true) !== 0 ||
    tailView.getUint16(endIndex + 6, true) !== 0
  ) {
    throw archiveError(source, 'spans several disks')
  }
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    const zip64 = await readZip64End(source, tailStart, tail, endIndex)
    entryCount = zip64.entryCount
    directorySize = zip64.directorySize
    directoryOffset = zip64.directoryOffset
  }
  if (directoryOffset + directorySize > size) {
    throw archiveError(source, 'has a central directory past its end')
  }
  const directory =
    directoryOffset >= tailStart
      ? tail.subarray(directoryOffset - tailStart, directoryOffset - tailStart + directorySize)
      : await source.read(directoryOffset, directorySize)
  return parseDirectory(source, directory, entryCount)
}

/**
 * Returns where an entry's data starts. It reads the entry's local file header, since zipalign
 * pads the local extra field and leaves the central directory's alone.
 */
export async function readZipEntryDataOffset(
  source: RandomAccessSource,
  entry: ZipEntry,
): Promise<number> {
  if (entry.localHeaderOffset + LOCAL_HEADER_LENGTH > source.sizeInBytes) {
    throw archiveError(source, `has ${entry.name}'s local header past its end`)
  }
  const header = viewBytes(await source.read(entry.localHeaderOffset, LOCAL_HEADER_LENGTH))
  if (header.getUint32(0, true) !== LOCAL_HEADER_SIGNATURE) {
    throw archiveError(source, `has no local header for ${entry.name}`)
  }
  const nameLength = header.getUint16(26, true)
  const extraLength = header.getUint16(28, true)
  return entry.localHeaderOffset + LOCAL_HEADER_LENGTH + nameLength + extraLength
}

/**
 * Yields an entry's uncompressed bytes, then checks their CRC-32 and size against the central
 * directory. The central directory holds them even when the local header defers them to a data
 * descriptor.
 */
export async function* streamZipEntry(
  source: RandomAccessSource,
  entry: ZipEntry,
): AsyncGenerator<Uint8Array> {
  const dataOffset = await readZipEntryDataOffset(source, entry)
  if (dataOffset + entry.compressedSize > source.sizeInBytes) {
    throw archiveError(source, `has ${entry.name}'s data past its end`)
  }
  const compressed = readChunks(source, dataOffset, entry.compressedSize)
  const uncompressed: AsyncIterable<Uint8Array> =
    entry.method === 'stored' ? compressed : inflateRaw(compressed)
  let checksum = 0
  let length = 0
  for await (const chunk of uncompressed) {
    length += chunk.length
    if (length > entry.size) {
      throw archiveError(source, `has ${entry.name} longer than its ${entry.size} bytes`)
    }
    checksum = crc32(chunk, checksum)
    yield chunk
  }
  if (length !== entry.size) {
    throw archiveError(source, `has ${entry.name} at ${length} bytes, not ${entry.size}`)
  }
  if (checksum >>> 0 !== entry.crc32) {
    throw archiveError(source, `has ${entry.name} failing its CRC-32 check`)
  }
}

/**
 * Writes an entry's bytes to `destinationPath` through a temporary file beside it, and returns
 * their SHA-256. The rename happens only after the CRC-32 and size check pass.
 */
export async function extractZipEntry(
  source: RandomAccessSource,
  entry: ZipEntry,
  destinationPath: string,
): Promise<string> {
  const temporaryPath = `${destinationPath}.${randomUUID()}.part`
  const hash = createHash('sha256')
  try {
    await pipeline(
      streamZipEntry(source, entry),
      async function* hashChunks(chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          hash.update(chunk)
          yield chunk
        }
      },
      createWriteStream(temporaryPath, { flags: 'wx' }),
    )
    await rename(temporaryPath, destinationPath)
  } catch (error) {
    await rm(temporaryPath, { force: true })
    throw error
  }
  return hash.digest('hex')
}

/** Returns an entry's whole content, for small entries such as a symlink's target. */
export async function readZipEntryBytes(
  source: RandomAccessSource,
  entry: ZipEntry,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const chunk of streamZipEntry(source, entry)) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function findEndOfDirectory(tail: Uint8Array, view: DataView): number | null {
  for (let index = tail.length - END_OF_DIRECTORY_LENGTH; index >= 0; index--) {
    if (view.getUint32(index, true) !== END_OF_DIRECTORY_SIGNATURE) continue
    const commentLength = view.getUint16(index + 20, true)
    if (index + END_OF_DIRECTORY_LENGTH + commentLength === tail.length) return index
  }
  return null
}

async function readZip64End(
  source: RandomAccessSource,
  tailStart: number,
  tail: Uint8Array,
  endIndex: number,
): Promise<{ entryCount: number; directorySize: number; directoryOffset: number }> {
  const locatorIndex = endIndex - ZIP64_LOCATOR_LENGTH
  const tailView = viewBytes(tail)
  if (locatorIndex < 0 || tailView.getUint32(locatorIndex, true) !== ZIP64_LOCATOR_SIGNATURE) {
    throw archiveError(source, 'needs ZIP64 but has no ZIP64 end of central directory locator')
  }
  const recordOffset = safeNumber(source, tailView.getBigUint64(locatorIndex + 8, true))
  if (recordOffset + ZIP64_END_OF_DIRECTORY_LENGTH > source.sizeInBytes) {
    throw archiveError(source, 'has its ZIP64 end of central directory record past its end')
  }
  const record =
    recordOffset >= tailStart
      ? viewBytes(tail.subarray(recordOffset - tailStart))
      : viewBytes(await source.read(recordOffset, ZIP64_END_OF_DIRECTORY_LENGTH))
  if (record.getUint32(0, true) !== ZIP64_END_OF_DIRECTORY_SIGNATURE) {
    throw archiveError(source, 'has no ZIP64 end of central directory record')
  }
  return {
    entryCount: safeNumber(source, record.getBigUint64(32, true)),
    directorySize: safeNumber(source, record.getBigUint64(40, true)),
    directoryOffset: safeNumber(source, record.getBigUint64(48, true)),
  }
}

function parseDirectory(
  source: RandomAccessSource,
  directory: Uint8Array,
  entryCount: number,
): ZipEntry[] {
  const view = viewBytes(directory)
  const names = new TextDecoder('utf-8')
  const entries: ZipEntry[] = []
  let position = 0
  for (let index = 0; index < entryCount; index++) {
    if (
      position + DIRECTORY_HEADER_LENGTH > directory.length ||
      view.getUint32(position, true) !== DIRECTORY_HEADER_SIGNATURE
    ) {
      throw archiveError(source, `has a damaged central directory at entry ${index}`)
    }
    const madeBy = view.getUint16(position + 4, true) >> 8
    const flags = view.getUint16(position + 8, true)
    const methodNumber = view.getUint16(position + 10, true)
    const crc = view.getUint32(position + 16, true)
    let compressedSize = view.getUint32(position + 20, true)
    let size = view.getUint32(position + 24, true)
    const nameLength = view.getUint16(position + 28, true)
    const extraLength = view.getUint16(position + 30, true)
    const commentLength = view.getUint16(position + 32, true)
    const externalAttributes = view.getUint32(position + 38, true)
    let localHeaderOffset = view.getUint32(position + 42, true)
    const nameStart = position + DIRECTORY_HEADER_LENGTH
    const extraStart = nameStart + nameLength
    const next = extraStart + extraLength + commentLength
    if (next > directory.length) {
      throw archiveError(source, `has a damaged central directory at entry ${index}`)
    }
    // Decode entry names as UTF-8 regardless of flag bit 11. Non-ASCII CP437 names will not decode
    // as CP437.
    const name = names.decode(directory.subarray(nameStart, extraStart))
    const zip64 = findExtraField(view, extraStart, extraLength, ZIP64_EXTRA_FIELD)
    if (zip64 !== null) {
      let field = zip64.start
      const takeValue = (): number => {
        if (field + 8 > zip64.end) {
          throw archiveError(source, `has a short ZIP64 extra field on ${name}`)
        }
        const value = safeNumber(source, view.getBigUint64(field, true))
        field += 8
        return value
      }
      if (size === 0xffffffff) size = takeValue()
      if (compressedSize === 0xffffffff) compressedSize = takeValue()
      if (localHeaderOffset === 0xffffffff) localHeaderOffset = takeValue()
    }
    checkEntryName(source, name)
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
      throw archiveError(source, `has ${name} encrypted, which stellar-build doesn't read`)
    }
    const method = methodNumber === 0 ? 'stored' : methodNumber === 8 ? 'deflate' : null
    if (method === null) {
      throw archiveError(
        source,
        `has ${name} compressed with method ${methodNumber}; only stored (0) and deflate (8) are read`,
      )
    }
    const unixMode = madeBy === MADE_ON_UNIX ? externalAttributes >>> 16 : null
    const unixType = unixMode === null ? null : unixMode & UNIX_TYPE_MASK
    const kind =
      name.endsWith('/') || unixType === UNIX_FOLDER
        ? 'folder'
        : unixType === UNIX_SYMLINK
          ? 'symlink'
          : 'file'
    entries.push({
      name,
      compressedSize,
      size,
      crc32: crc,
      method,
      localHeaderOffset,
      kind,
      unixMode,
    })
    position = next
  }
  return entries
}

function findExtraField(
  view: DataView,
  start: number,
  length: number,
  id: number,
): { start: number; end: number } | null {
  let position = start
  const end = start + length
  while (position + 4 <= end) {
    const fieldId = view.getUint16(position, true)
    const fieldLength = view.getUint16(position + 2, true)
    const fieldEnd = Math.min(position + 4 + fieldLength, end)
    if (fieldId === id) return { start: position + 4, end: fieldEnd }
    position = position + 4 + fieldLength
  }
  return null
}

function checkEntryName(source: RandomAccessSource, name: string): void {
  if (name === '') throw archiveError(source, 'has an entry with an empty name')
  if (name.includes('\\')) throw archiveError(source, `has ${name}, a name with a backslash`)
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw archiveError(source, `has ${name}, an absolute name`)
  }
  if (name.split('/').includes('..')) throw archiveError(source, `has ${name}, a name with ..`)
}

async function* readChunks(
  source: RandomAccessSource,
  offset: number,
  length: number,
): AsyncGenerator<Uint8Array> {
  for (let done = 0; done < length; done += READ_CHUNK_BYTES) {
    yield await source.read(offset + done, Math.min(READ_CHUNK_BYTES, length - done))
  }
}

function inflateRaw(compressed: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  // pipeline destroys the inflate stream with the first error from either side, and iterating the
  // stream rethrows that error, so the callback stays empty.
  return pipelineWithCallback(compressed, createInflateRaw(), () => {})
}

function safeNumber(source: RandomAccessSource, value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw archiveError(source, `has a ZIP64 value ${value} above ${Number.MAX_SAFE_INTEGER}`)
  }
  return Number(value)
}

function viewBytes(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function archiveError(source: RandomAccessSource, reason: string): Error {
  return new Error(`${source.name}: ${reason}`)
}
