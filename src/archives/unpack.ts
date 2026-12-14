import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline as pipelineWithCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import {
  type ExtractionFolder,
  entryPath,
  prepareFile,
  unpackIntoFolder,
  writeFileMode,
  writeFolder,
  writeHardLink,
  writeSymlink,
} from './extraction-folder.ts'
import { fileSource } from './random-access-source.ts'
import { extractZipEntry, readZipEntries, readZipEntryBytes } from './zip-reader.ts'

export type UnpackOptions = { stripSingleTopFolder: boolean }

const BLOCK = 512

/**
 * Unpacks a gzip-compressed tar into `destinationFolder`. It reads ustar, pax extended and global
 * headers, and GNU long names, and unpacks regular files, folders, symlinks and hard links.
 */
export async function unpackTarGz(
  archivePath: string,
  destinationFolder: string,
  options: UnpackOptions,
): Promise<void> {
  await unpackIntoFolder(archivePath, destinationFolder, options, async folder => {
    // pipeline destroys the gunzip stream with the first error from either side, and iterating the
    // stream rethrows that error, so the callback stays empty.
    const tar = pipelineWithCallback(createReadStream(archivePath), createGunzip(), () => {})
    await extractTar(folder, new ChunkReader(archivePath, tar[Symbol.asyncIterator]()))
  })
}

/** Unpacks a zip's files, folders and symlinks into `destinationFolder`, keeping their modes. */
export async function unpackZip(
  archivePath: string,
  destinationFolder: string,
  options: UnpackOptions,
): Promise<void> {
  await unpackIntoFolder(archivePath, destinationFolder, options, async folder => {
    const source = await fileSource(archivePath)
    for (const entry of await readZipEntries(source)) {
      const path = entryPath(folder, entry.name)
      if (path === null) continue
      const mode = entry.unixMode === null ? null : entry.unixMode & 0o777
      if (entry.kind === 'folder') {
        await writeFolder(folder, path, mode)
      } else if (entry.kind === 'symlink') {
        const target = new TextDecoder().decode(await readZipEntryBytes(source, entry))
        await writeSymlink(folder, path, target)
      } else {
        const absolute = await prepareFile(folder, path)
        await extractZipEntry(source, entry, absolute)
        await writeFileMode(absolute, mode)
      }
    }
  })
}

type PaxValues = { path?: string; linkpath?: string; size?: number }

async function extractTar(folder: ExtractionFolder, reader: ChunkReader): Promise<void> {
  let globalValues: PaxValues = {}
  let nextValues: PaxValues = {}
  let longName: string | null = null
  let longLinkName: string | null = null
  for (;;) {
    const header = await reader.readBlockOrNull()
    if (header === null || header.every(byte => byte === 0)) return
    checkHeaderChecksum(folder, header)
    const headerSize = readNumber(folder, header.subarray(124, 136))
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156] ?? 0)
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      const data = await reader.readExact(headerSize)
      await reader.skip(padding(headerSize))
      if (type === 'x') nextValues = { ...nextValues, ...parsePax(folder, data) }
      if (type === 'g') globalValues = { ...globalValues, ...parsePax(folder, data) }
      if (type === 'L') longName = readText(data)
      if (type === 'K') longLinkName = readText(data)
      continue
    }
    const values = { ...globalValues, ...nextValues }
    const name = values.path ?? longName ?? ustarName(header)
    const linkName = values.linkpath ?? longLinkName ?? readText(header.subarray(157, 257))
    const size = values.size ?? headerSize
    nextValues = {}
    longName = null
    longLinkName = null
    const mode = readNumber(folder, header.subarray(100, 108)) & 0o777
    const path = entryPath(folder, name)
    const isFolder = type === '5' || (type === '0' && name.endsWith('/'))
    if (isFolder) {
      if (path !== null) await writeFolder(folder, path, mode)
    } else if (path === null) {
      throw new Error(`${folder.archiveName}: ${name} names the destination itself`)
    } else if (type === '0' || type === '7') {
      const absolute = await prepareFile(folder, path)
      await pipeline(reader.stream(size), createWriteStream(absolute, { flags: 'wx' }))
      await writeFileMode(absolute, mode)
      await reader.skip(padding(size))
      continue
    } else if (type === '2') {
      await writeSymlink(folder, path, linkName)
    } else if (type === '1') {
      await writeHardLink(folder, path, linkName)
    } else {
      throw new Error(`${folder.archiveName}: ${name} has tar type ${type}, which isn't unpacked`)
    }
    await reader.skip(size + padding(size))
  }
}

function checkHeaderChecksum(folder: ExtractionFolder, header: Uint8Array): void {
  let sum = 0
  for (let index = 0; index < BLOCK; index++) {
    sum += index >= 148 && index < 156 ? 0x20 : (header[index] ?? 0)
  }
  if (sum !== readNumber(folder, header.subarray(148, 156))) {
    throw new Error(`${folder.archiveName}: a tar header fails its checksum`)
  }
}

/** Reads an octal field, or a base-256 one when its first byte has the high bit set. */
function readNumber(folder: ExtractionFolder, field: Uint8Array): number {
  const first = field[0] ?? 0
  if ((first & 0x80) !== 0) {
    if ((first & 0x40) !== 0) throw new Error(`${folder.archiveName}: a negative base-256 number`)
    let value = BigInt(first & 0x3f)
    for (const byte of field.subarray(1)) value = (value << 8n) | BigInt(byte)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${folder.archiveName}: a base-256 number above ${Number.MAX_SAFE_INTEGER}`)
    }
    return Number(value)
  }
  const text = readText(field).trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) throw new Error(`${folder.archiveName}: ${text} isn't octal`)
  return Number.parseInt(text, 8)
}

function ustarName(header: Uint8Array): string {
  const name = readText(header.subarray(0, 100))
  // POSIX ustar ("ustar\0") stores a prefix at 345. GNU tar ("ustar  \0") uses those bytes for
  // other fields.
  const isPosixUstar = readText(header.subarray(257, 263)) === 'ustar' && header[262] === 0
  const prefix = isPosixUstar ? readText(header.subarray(345, 500)) : ''
  return prefix === '' ? name : `${prefix}/${name}`
}

function parsePax(folder: ExtractionFolder, data: Uint8Array): PaxValues {
  const values: PaxValues = {}
  const text = Buffer.from(data)
  let position = 0
  while (position < text.length) {
    const space = text.indexOf(0x20, position)
    const length = space === -1 ? Number.NaN : Number(text.toString('latin1', position, space))
    if (!Number.isInteger(length) || length <= 0 || position + length > text.length) {
      throw new Error(`${folder.archiveName}: a damaged pax header`)
    }
    const record = text.toString('utf8', space + 1, position + length - 1)
    const equals = record.indexOf('=')
    const key = record.slice(0, equals)
    const value = record.slice(equals + 1)
    if (key === 'path') values.path = value
    if (key === 'linkpath') values.linkpath = value
    if (key === 'size') values.size = Number(value)
    position += length
  }
  return values
}

function readText(bytes: Uint8Array): string {
  const end = bytes.indexOf(0)
  return Buffer.from(end === -1 ? bytes : bytes.subarray(0, end)).toString('utf8')
}

function padding(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK
}

/** Reads exact byte counts from a stream of chunks of any size. */
class ChunkReader {
  #archiveName: string
  #chunks: AsyncIterator<Uint8Array>
  #buffer: Uint8Array = new Uint8Array(0)

  constructor(archiveName: string, chunks: AsyncIterator<Uint8Array>) {
    this.#archiveName = archiveName
    this.#chunks = chunks
  }

  async readBlockOrNull(): Promise<Uint8Array | null> {
    if (this.#buffer.length === 0 && !(await this.#pull())) return null
    return this.readExact(BLOCK)
  }

  async readExact(length: number): Promise<Uint8Array> {
    while (this.#buffer.length < length) {
      if (!(await this.#pull())) throw this.#endedError()
    }
    const bytes = this.#buffer.subarray(0, length)
    this.#buffer = this.#buffer.subarray(length)
    return bytes
  }

  async skip(length: number): Promise<void> {
    let left = length
    while (left > 0) {
      if (this.#buffer.length === 0 && !(await this.#pull())) throw this.#endedError()
      const skipped = Math.min(left, this.#buffer.length)
      this.#buffer = this.#buffer.subarray(skipped)
      left -= skipped
    }
  }

  async *stream(length: number): AsyncGenerator<Uint8Array> {
    let left = length
    while (left > 0) {
      if (this.#buffer.length === 0 && !(await this.#pull())) throw this.#endedError()
      const taken = this.#buffer.subarray(0, Math.min(left, this.#buffer.length))
      this.#buffer = this.#buffer.subarray(taken.length)
      left -= taken.length
      yield taken
    }
  }

  #endedError(): Error {
    return new Error(`${this.#archiveName}: the tar ends in the middle of an entry`)
  }

  async #pull(): Promise<boolean> {
    const next = await this.#chunks.next()
    if (next.done === true) return false
    this.#buffer =
      this.#buffer.length === 0 ? next.value : Buffer.concat([this.#buffer, next.value])
    return true
  }
}
