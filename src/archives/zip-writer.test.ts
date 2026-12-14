import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fileSource } from './random-access-source.ts'
import { readZipEntries } from './zip-reader.ts'
import { checkZip32Field, writeReproducibleZip, type ZipInput } from './zip-writer.ts'

async function inputFolder(): Promise<{ folder: string; inputs: ZipInput[] }> {
  const folder = await mkdtemp(join(tmpdir(), 'zip-writer-'))
  await mkdir(join(folder, 'in'))
  await writeFile(join(folder, 'in/b.txt'), 'bravo\n'.repeat(100))
  await writeFile(join(folder, 'in/a.sh'), '#!/bin/sh\n')
  await writeFile(join(folder, 'in/empty'), '')
  return {
    folder,
    inputs: [
      { nameInZip: 'addon/b.txt', sourcePath: join(folder, 'in/b.txt'), executable: false },
      { nameInZip: 'addon/a.sh', sourcePath: join(folder, 'in/a.sh'), executable: true },
      { nameInZip: 'addon/empty', sourcePath: join(folder, 'in/empty'), executable: false },
    ],
  }
}

describe('writeReproducibleZip', () => {
  it('writes the same bytes twice, and for any input order', async () => {
    const { folder, inputs } = await inputFolder()
    const first = await writeReproducibleZip(inputs, join(folder, 'first.zip'))
    const second = await writeReproducibleZip([...inputs].reverse(), join(folder, 'second.zip'))
    expect(second).toBe(first)
    const bytes = await readFile(join(folder, 'first.zip'))
    expect(await readFile(join(folder, 'second.zip'))).toEqual(bytes)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(first)
  })

  it('sorts names, sets 1980-01-01 00:00, modes 0644 and 0755, deflate, and no extra fields', async () => {
    const { folder, inputs } = await inputFolder()
    const zipPath = join(folder, 'out.zip')
    await writeReproducibleZip(inputs, zipPath)
    const bytes = await readFile(zipPath)
    const entries = await readZipEntries(await fileSource(zipPath))
    expect(entries.map(entry => [entry.name, entry.method, entry.unixMode])).toEqual([
      ['addon/a.sh', 'deflate', 0o100755],
      ['addon/b.txt', 'deflate', 0o100644],
      ['addon/empty', 'deflate', 0o100644],
    ])
    for (const entry of entries) {
      expect(bytes.readUInt16LE(entry.localHeaderOffset + 10)).toBe(0)
      expect(bytes.readUInt16LE(entry.localHeaderOffset + 12)).toBe((1 << 5) | 1)
      expect(bytes.readUInt16LE(entry.localHeaderOffset + 28)).toBe(0)
    }
    expect(await readdir(folder)).toEqual(['in', 'out.zip'])
  })

  it('refuses a name given twice', async () => {
    const { folder, inputs } = await inputFolder()
    const [first] = inputs
    if (first === undefined) throw new Error('no input')
    await expect(writeReproducibleZip([first, first], join(folder, 'out.zip'))).rejects.toThrow(
      'addon/b.txt is in the zip twice',
    )
  })

  it('refuses 65,535 entries, which ZIP32 can only mark as ZIP64, before writing anything', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'zip-writer-'))
    // writeReproducibleZip checks the entry count before reading files, so missing paths suffice.
    const inputs = (count: number): ZipInput[] =>
      Array.from({ length: count }, (_, index) => ({
        nameInZip: `f${index}`,
        sourcePath: join(folder, 'missing'),
        executable: false,
      }))
    await expect(writeReproducibleZip(inputs(0xffff), join(folder, 'out.zip'))).rejects.toThrow(
      `${join(folder, 'out.zip')}: its entry count is 65535, which needs ZIP64`,
    )
    await expect(writeReproducibleZip(inputs(0xfffe), join(folder, 'out.zip'))).rejects.toThrow(
      'ENOENT',
    )
    expect(await readdir(folder)).toEqual([])
  })

  it('refuses an offset or size of 0xffffffff, which ZIP32 can only mark as ZIP64', () => {
    expect(() => checkZip32Field('a: its offset', 0xfffffffe, 0xffffffff)).not.toThrow()
    expect(() => checkZip32Field('a: its offset', 0xffffffff, 0xffffffff)).toThrow(
      'a: its offset is 4294967295, which needs ZIP64, and writeReproducibleZip writes no ZIP64',
    )
  })
})
