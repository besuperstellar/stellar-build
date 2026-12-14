import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeFakeGodot } from '../../test/support/fake-godot.ts'
import { serveBytes, startServer, type TestServer } from '../../test/support/http-server.ts'
import { writeReproducibleZip } from '../archives/zip-writer.ts'
import { parseLock } from '../pinned-files/lock.ts'
import { findGodot, godotVersionProblem, pinnedGodotEntry } from './find-godot.ts'

let server: TestServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

describe('godotVersionProblem', () => {
  it("accepts the version's own output", () => {
    expect(godotVersionProblem('4.7.2.stable.official.ed1daf0bf\n', '4.7.2')).toBeNull()
    expect(godotVersionProblem('Godot Engine\n\n4.7.stable.official\n\n', '4.7')).toBeNull()
  })

  it("doesn't accept 4.7.20 for 4.7.2, or 4.7.2 for 4.7", () => {
    expect(godotVersionProblem('4.7.20.stable.official\n', '4.7.2')).toBe(
      'Godot reports the version 4.7.20.stable.official, not 4.7.2',
    )
    expect(godotVersionProblem('4.7.2.stable.official\n', '4.7')).toBe(
      'Godot reports the version 4.7.2.stable.official, not 4.7',
    )
  })

  it('names empty output', () => {
    expect(godotVersionProblem('', '4.7.2')).toBe('Godot reports the version nothing, not 4.7.2')
  })
})

describe('pinnedGodotEntry', () => {
  it('takes the editor for this host, not a template', () => {
    const lock = parseLock({
      files: [
        {
          name: 'godot-4.7.2-template-version.txt',
          url: 'https://example.com/t.tpz',
          extract: { member: 'templates/version.txt', sha256: 'a'.repeat(64) },
        },
        {
          name: 'godot-4.7.2-linux',
          hosts: ['linux-x86_64'],
          url: 'https://example.com/linux.zip',
          sha256: 'b'.repeat(64),
          size: 1,
          unpack: { format: 'zip', executable: 'Godot_v4.7.2-stable_linux.x86_64' },
        },
        {
          name: 'godot-4.7.2-macos',
          hosts: ['macos-arm64', 'macos-x86_64'],
          url: 'https://example.com/macos.zip',
          sha256: 'c'.repeat(64),
          size: 1,
          unpack: { format: 'zip', executable: 'Godot.app/Contents/MacOS/Godot' },
        },
      ],
    })
    if (!lock.ok) throw new Error(lock.problems.join('\n'))
    expect(pinnedGodotEntry(lock.files, '4.7.2', 'macos-arm64')?.name).toBe('godot-4.7.2-macos')
    expect(pinnedGodotEntry(lock.files, '4.7.2', 'linux-x86_64')?.name).toBe('godot-4.7.2-linux')
    expect(pinnedGodotEntry(lock.files, '4.7.2', null)).toBeNull()
    expect(pinnedGodotEntry(lock.files, '4.7.3', 'macos-arm64')).toBeNull()
  })
})

describe('findGodot', () => {
  async function setUp() {
    const work = await mkdtemp(join(tmpdir(), 'find-godot-'))
    await writeFakeGodot(join(work, 'env/godot'), '4.7.2.stable.official.env')
    await writeFakeGodot(join(work, 'path/godot'), '4.7.2.stable.official.path')
    await writeFakeGodot(join(work, 'pinned'), '4.7.2.stable.official.pinned')
    await writeReproducibleZip(
      [{ nameInZip: 'bin/godot', sourcePath: join(work, 'pinned'), executable: true }],
      join(work, 'godot.zip'),
    )
    const pinned = await readFile(join(work, 'godot.zip'))
    server = await startServer((request, response) => serveBytes(request, response, pinned))
    const lockPath = join(work, 'repo/pinned-files.json')
    await mkdir(join(work, 'repo'))
    await writeFile(
      lockPath,
      JSON.stringify({
        files: [
          {
            name: 'godot-4.7.2-any',
            url: `${server.origin}/godot.zip`,
            sha256: createHash('sha256').update(pinned).digest('hex'),
            size: pinned.length,
            unpack: { format: 'zip', executable: 'bin/godot' },
          },
        ],
      }),
    )
    const env = { PATH: join(work, 'path'), STELLAR_BUILD_CACHE: join(work, 'cache') }
    return { work, lockPath, env }
  }

  it('takes GODOT first', async () => {
    const { work, lockPath, env } = await setUp()
    const found = await findGodot(
      { ...env, GODOT: join(work, 'env/godot') },
      { version: '4.7.2', lockPath },
    )
    expect(found).toEqual({ ok: true, path: join(work, 'env/godot') })
  })

  it("then fetches the lock's entry", async () => {
    const { work, lockPath, env } = await setUp()
    const found = await findGodot(env, { version: '4.7.2', lockPath })
    expect(found.ok && (await readFile(found.path, 'utf8'))).toContain('pinned')
    expect(found.ok && found.path.startsWith(join(work, 'cache/unpacked'))).toBe(true)
  })

  it('then takes godot on PATH', async () => {
    const { work, env } = await setUp()
    expect(await findGodot(env, { version: '4.7.2', lockPath: null })).toEqual({
      ok: true,
      path: join(work, 'path/godot'),
    })
  })

  it('fails on a wrong version, without trying the next place', async () => {
    const { work, lockPath, env } = await setUp()
    await writeFakeGodot(join(work, 'env/godot'), '4.7.20.stable.official')
    const found = await findGodot(
      { ...env, GODOT: join(work, 'env/godot') },
      { version: '4.7.2', lockPath },
    )
    expect(found).toEqual({
      ok: false,
      problem: `${join(work, 'env/godot')} (GODOT): Godot reports the version 4.7.20.stable.official, not 4.7.2`,
    })
  })

  it('names every place it looked when there is no Godot', async () => {
    const { work, env } = await setUp()
    const lockPath = join(work, 'empty.json')
    await writeFile(lockPath, JSON.stringify({ files: [] }))
    expect(await findGodot({ ...env, PATH: work }, { version: '4.7.2', lockPath })).toEqual({
      ok: false,
      problem: `no Godot 4.7.2: set GODOT, pin it in ${lockPath} as godot-4.7.2-*, or put godot on PATH`,
    })
  })
})
