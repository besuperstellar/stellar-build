import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fileSource } from './random-access-source.ts'
import {
  extractZipEntry,
  readZipEntries,
  readZipEntryBytes,
  readZipEntryDataOffset,
  type ZipEntry,
} from './zip-reader.ts'
import { writeReproducibleZip } from './zip-writer.ts'

const fixtures = join(import.meta.dirname, '../../test/fixtures/archives')
const numbers = Array.from({ length: 2000 }, (_, index) => `${index + 1}\n`).join('')

function entryNamed(entries: ZipEntry[], name: string): ZipEntry {
  const entry = entries.find(candidate => candidate.name === name)
  if (entry === undefined) throw new Error(`no entry ${name}`)
  return entry
}

async function readEntryText(path: string, entry: ZipEntry): Promise<string> {
  return Buffer.from(await readZipEntryBytes(await fileSource(path), entry)).toString('utf8')
}

describe('readZipEntries', () => {
  it.each(['info-zip.zip', 'ditto.zip'])(
    'reads files, folders, symlinks and modes from %s',
    async file => {
      const path = join(fixtures, file)
      const entries = await readZipEntries(await fileSource(path))
      expect(entries.map(entry => [entry.name, entry.kind]).sort()).toEqual([
        ['tree/', 'folder'],
        ['tree/README.txt', 'file'],
        ['tree/bin/', 'folder'],
        ['tree/bin/tool', 'file'],
        ['tree/docs/', 'folder'],
        ['tree/docs/empty/', 'folder'],
        ['tree/docs/numbers.txt', 'file'],
        ['tree/docs/readme-link', 'symlink'],
      ])
      expect((entryNamed(entries, 'tree/bin/tool').unixMode ?? 0) & 0o777).toBe(0o755)
      expect((entryNamed(entries, 'tree/README.txt').unixMode ?? 0) & 0o777).toBe(0o644)
      expect(await readEntryText(path, entryNamed(entries, 'tree/docs/readme-link'))).toBe(
        '../README.txt',
      )
      expect(await readEntryText(path, entryNamed(entries, 'tree/docs/numbers.txt'))).toBe(numbers)
    },
  )

  it('reads deflated entries written with data descriptors', async () => {
    const path = join(fixtures, 'ditto.zip')
    const bytes = await readFile(path)
    const entries = await readZipEntries(await fileSource(path))
    const entry = entryNamed(entries, 'tree/README.txt')
    expect(entry.method).toBe('deflate')
    const flags = bytes.readUInt16LE(entry.localHeaderOffset + 6)
    expect(flags & 0x0008).toBe(0x0008)
    expect(await readEntryText(path, entry)).toBe('read me\n')
  })

  it("reads Python's zipfile, stored and deflated", async () => {
    const path = join(fixtures, 'python-zipfile.zip')
    const entries = await readZipEntries(await fileSource(path))
    expect(entries.map(entry => [entry.name, entry.kind, entry.method, entry.unixMode])).toEqual([
      ['folder/', 'folder', 'stored', 0o600],
      ['folder/stored.txt', 'file', 'stored', 0o600],
      ['folder/deflated.txt', 'file', 'deflate', 0o600],
    ])
    expect(await readEntryText(path, entryNamed(entries, 'folder/deflated.txt'))).toBe(
      'deflated line\n'.repeat(200),
    )
  })

  it('reads ZIP64 end records and extra fields', async () => {
    const path = join(fixtures, 'zip64.zip')
    const bytes = await readFile(path)
    expect(bytes.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06]))).toBe(true)
    const entries = await readZipEntries(await fileSource(path))
    expect(entries.map(entry => [entry.name, entry.size])).toEqual([['README.txt', 8]])
    expect(await readEntryText(path, entryNamed(entries, 'README.txt'))).toBe('read me\n')
  })

  it('reads the zip writer in this package', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'zip-reader-'))
    await writeFile(join(folder, 'a.txt'), 'alpha\n')
    const zipPath = join(folder, 'out.zip')
    await writeReproducibleZip(
      [{ nameInZip: 'top/a.txt', sourcePath: join(folder, 'a.txt'), executable: true }],
      zipPath,
    )
    const entries = await readZipEntries(await fileSource(zipPath))
    expect(entries.map(entry => [entry.name, entry.kind, entry.unixMode])).toEqual([
      ['top/a.txt', 'file', 0o100755],
    ])
    expect(await readEntryText(zipPath, entryNamed(entries, 'top/a.txt'))).toBe('alpha\n')
  })

  it.each([
    ['encrypted.zip', 'README.txt encrypted'],
    ['dot-dot.zip', '../evil.txt, a name with ..'],
    ['absolute.zip', '/evil.txt, an absolute name'],
    ['backslash.zip', 'folder\\evil.txt, a name with a backslash'],
  ])('rejects %s, naming the archive and the reason', async (file, reason) => {
    const path = join(fixtures, file)
    await expect(readZipEntries(await fileSource(path))).rejects.toThrow(`${path}: has ${reason}`)
  })

  it('rejects a method other than stored and deflate', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'zip-reader-'))
    const bytes = Buffer.from(await readFile(join(fixtures, 'python-zipfile.zip')))
    const directoryOffset = bytes.readUInt32LE(bytes.length - 22 + 16)
    bytes.writeUInt16LE(14, directoryOffset + 10)
    const path = join(folder, 'lzma.zip')
    await writeFile(path, bytes)
    await expect(readZipEntries(await fileSource(path))).rejects.toThrow(
      'has folder/ compressed with method 14',
    )
  })
})

describe('readZipEntryDataOffset', () => {
  it("reads the local header's extra field, which zipalign pads", async () => {
    const path = join(fixtures, 'zipaligned.apk')
    const bytes = await readFile(path)
    const source = await fileSource(path)
    const entry = entryNamed(await readZipEntries(source), 'lib/arm64-v8a/libexample.so')
    const localExtraLength = bytes.readUInt16LE(entry.localHeaderOffset + 28)
    expect(localExtraLength).toBeGreaterThan(0)
    const offset = await readZipEntryDataOffset(source, entry)
    expect(offset % 16384).toBe(0)
    expect(bytes.subarray(offset, offset + 4)).toEqual(Buffer.from([0, 1, 2, 3]))
  })
})

describe('extractZipEntry', () => {
  it('writes the entry and returns its SHA-256', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'zip-reader-'))
    const source = await fileSource(join(fixtures, 'info-zip.zip'))
    const entry = entryNamed(await readZipEntries(source), 'tree/docs/numbers.txt')
    const destination = join(folder, 'numbers.txt')
    const sha256 = await extractZipEntry(source, entry, destination)
    expect(sha256).toBe(createHash('sha256').update(numbers).digest('hex'))
    expect(await readFile(destination, 'utf8')).toBe(numbers)
    expect(await readdir(folder)).toEqual(['numbers.txt'])
  })

  it('fails a damaged entry on its CRC-32 and leaves nothing behind', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'zip-reader-'))
    const bytes = Buffer.from(await readFile(join(fixtures, 'python-zipfile.zip')))
    const offset = bytes.indexOf('stored bytes')
    bytes[offset] = 'S'.charCodeAt(0)
    const damaged = join(folder, 'damaged.zip')
    await writeFile(damaged, bytes)
    const source = await fileSource(damaged)
    const entry = entryNamed(await readZipEntries(source), 'folder/stored.txt')
    await expect(extractZipEntry(source, entry, join(folder, 'stored.txt'))).rejects.toThrow(
      'has folder/stored.txt failing its CRC-32 check',
    )
    expect(await readdir(folder)).toEqual(['damaged.zip'])
  })
})
