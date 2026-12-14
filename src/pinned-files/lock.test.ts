import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseLock } from './lock.ts'

const fixtures = join(import.meta.dirname, '../../test/fixtures/pinned-files')

async function readFixture(name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(fixtures, name), 'utf8'))
}

describe('parseLock', () => {
  it('turns every kind of entry into its internal type', async () => {
    const parsed = parseLock(await readFixture('valid.json'))
    if (!parsed.ok) throw new Error(parsed.problems.join('\n'))
    const byName = new Map(parsed.files.map(file => [file.name, file]))
    expect(byName.get('godot-typescript')).toMatchObject({
      source: {
        kind: 'github',
        repo: 'besuperstellar/godot-typescript',
        tag: 'v0.0.7',
        asset: 'godot-typescript.zip',
      },
      download: { sha256: 'a'.repeat(64), sizeInBytes: 61079142 },
      install: { kind: 'unzip', path: 'addons/typescript', folder: 'addons/typescript' },
      group: null,
      hosts: null,
    })
    expect(byName.get('godot-4.7.2-template-android_release.apk')).toMatchObject({
      download: null,
      install: {
        kind: 'extract',
        path: null,
        member: 'templates/android_release.apk',
        memberSha256: 'd'.repeat(64),
        executable: false,
      },
      group: 'export-templates',
    })
    expect(byName.get('godot-4.7.2-macos')?.install).toEqual({
      kind: 'unpack',
      format: 'zip',
      executable: 'Godot.app/Contents/MacOS/Godot',
      stripSingleTopFolder: false,
    })
    expect(byName.get('jdk-17-macos-arm64')).toMatchObject({
      install: { kind: 'unpack', format: 'tar.gz', executable: null, stripSingleTopFolder: true },
      hosts: ['macos-arm64'],
    })
    expect(byName.get('godot-linux-x86_64')?.install).toMatchObject({
      kind: 'extract',
      path: 'build/godot',
      executable: true,
    })
    expect(byName.get('android-sdk-ndk-27.1.12297006-macos')?.install).toEqual({
      kind: 'file',
      path: null,
      executable: false,
    })
    const source = byName.get('hand_landmarker.task')?.source
    expect(source?.kind === 'url' ? source.url.hostname : null).toBe('storage.googleapis.com')
  })

  it('lists every problem, naming the entry and the field', async () => {
    const parsed = parseLock(await readFixture('invalid.json'))
    expect(parsed).toEqual({
      ok: false,
      problems: [
        'files[0] ("two-sources"): has two sources, url and github; give one',
        'files[1] ("two-installs"): has extract and unzip; give at most one of extract, unzip and unpack',
        'files[2] ("dot-dot-path"): path: must be a relative path with no . or .. segment, no empty segment and no \\',
        'files[3] ("short-hash"): sha256: must be 64 lowercase hexadecimal digits',
        'files[4] ("unpack-with-path"): path: not allowed with unpack: the archive unpacks into the cache, and pinned-path prints its folder',
        'files[5] ("unzip-without-path"): path: required',
        'files[7].name: "duplicate" is also the name of files[6]; names must be unique',
      ],
    })
  })

  it('reports a duplicate name alone', async () => {
    expect(parseLock(await readFixture('duplicate-names.json'))).toEqual({
      ok: false,
      problems: ['files[1].name: "same" is also the name of files[0]; names must be unique'],
    })
  })

  it('reports problems outside the entries', () => {
    expect(parseLock({ files: 'none', extra: true })).toEqual({
      ok: false,
      problems: [
        'files: Invalid input: expected array, received string',
        'the lock: Unrecognized key: "extra"',
      ],
    })
  })

  it('requires sha256 and size together on an extract entry', () => {
    const parsed = parseLock({
      files: [
        {
          name: 'half',
          url: 'https://example.com/a.zip',
          sha256: 'a'.repeat(64),
          extract: { member: 'a', sha256: 'b'.repeat(64) },
        },
      ],
    })
    expect(parsed).toEqual({ ok: false, problems: ['files[0] ("half"): size: required'] })
  })
})
