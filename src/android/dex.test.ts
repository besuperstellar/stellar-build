import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dexClassNames } from './dex.ts'

const fixtures = join(import.meta.dirname, '../../test/fixtures/android')

describe('dexClassNames', () => {
  it('gives the classes each dex file of a multi-dex package defines', async () => {
    const first = await readFile(join(fixtures, 'classes.dex'))
    const second = await readFile(join(fixtures, 'classes2.dex'))
    expect(dexClassNames(first, 'classes.dex')).toEqual(['com/example/Probe'])
    expect(dexClassNames(second, 'classes2.dex').sort()).toEqual([
      'com/example/Second',
      'com/example/Second$Inner',
    ])
  })

  it('leaves out a class that is only referenced, and a string that reads like a type', async () => {
    const bytes = await readFile(join(fixtures, 'classes.dex'))
    const strings = bytes.toString('latin1')
    expect(strings).toContain('Lcom/example/Referenced;')
    expect(strings).toContain('Lcom/example/LooksLikeType;')
    const names = dexClassNames(bytes, 'classes.dex')
    expect(names).not.toContain('com/example/Referenced')
    expect(names).not.toContain('com/example/LooksLikeType')
  })

  it('rejects a file that is not dex, and one cut short', async () => {
    expect(() => dexClassNames(new Uint8Array(200), 'empty.dex')).toThrow(/isn't a dex file/)
    const bytes = await readFile(join(fixtures, 'classes.dex'))
    expect(() => dexClassNames(bytes.subarray(0, 0x80), 'short.dex')).toThrow(/short\.dex/)
  })
})
