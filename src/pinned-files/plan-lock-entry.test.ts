import { describe, expect, it } from 'vitest'
import { type LockEntry, LockEntrySchema, type LockFile } from './lock.ts'
import { planLockEntry } from './plan-lock-entry.ts'

const sha = (character: string) => character.repeat(64)

function entry(fields: Record<string, unknown>): LockEntry {
  return LockEntrySchema.parse({
    url: 'https://example.com/file',
    sha256: sha('a'),
    size: 1,
    ...fields,
  })
}

const lock: LockFile = {
  $schema: './node_modules/@besuperstellar/stellar-build/schemas/pinned-files.schema.json',
  files: [entry({ name: 'b' }), entry({ name: 'd' })],
}

describe('planLockEntry', () => {
  it('adds an entry, keeping the entries sorted by name', () => {
    const planned = planLockEntry(lock, entry({ name: 'c' }), [])
    expect(planned.ok && planned.lock.files.map(file => file.name)).toEqual(['b', 'c', 'd'])
    expect(planned.ok && planned.lock.$schema).toBe(lock.$schema)
  })

  it('replaces the entry of the same name', () => {
    const planned = planLockEntry(lock, entry({ name: 'd', sha256: sha('f') }), [])
    expect(
      planned.ok &&
        planned.lock.files.map(file => [file.name, 'sha256' in file ? file.sha256 : null]),
    ).toEqual([
      ['b', sha('a')],
      ['d', sha('f')],
    ])
  })

  it('sorts an unsorted lock', () => {
    const unsorted = { files: [entry({ name: 'z' }), entry({ name: 'm' })] }
    const planned = planLockEntry(unsorted, entry({ name: 'a' }), [])
    expect(planned.ok && planned.lock.files.map(file => file.name)).toEqual(['a', 'm', 'z'])
  })

  it('reports a zip with nothing under the unzip folder', () => {
    const unzip = entry({ name: 'addon', path: 'addons/a', unzip: { folder: 'addons/a' } })
    expect(planLockEntry(lock, unzip, ['addons/a/', 'addons/b/file'])).toEqual({
      ok: false,
      problems: ['the archive holds nothing under addons/a/'],
    })
    expect(planLockEntry(lock, unzip, ['addons/a/file']).ok).toBe(true)
  })

  it('reports a missing extract member', () => {
    const extract = entry({ name: 'apk', extract: { member: 'templates/a.apk', sha256: sha('1') } })
    expect(planLockEntry(lock, extract, ['templates/b.apk'])).toEqual({
      ok: false,
      problems: ['the archive has no member templates/a.apk'],
    })
  })

  it('reports a missing unpack executable', () => {
    const unpack = entry({
      name: 'godot',
      unpack: { format: 'zip', executable: 'Godot.app/Contents/MacOS/Godot' },
    })
    expect(planLockEntry(lock, unpack, ['Godot.app/Contents/Info.plist'])).toEqual({
      ok: false,
      problems: ['the unpacked archive has no Godot.app/Contents/MacOS/Godot'],
    })
  })
})
