import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  type PinnedFakeGodot,
  pinFakeGodot,
  writeFakeGodot,
} from '../../test/support/fake-godot.ts'
import { parseLock } from '../pinned-files/lock.ts'
import { deriveGodotApi, godotApiDumpProblems, planGodotApiDump } from './dump.ts'
import { type GodotApi, readGodotApi } from './read-godot-api.ts'

const FIXTURES = join(import.meta.dirname, '../../test/fixtures/godot-api')
const VERSION_OUTPUT = '4.7.2.stable.official.ed1daf0bf\n'

let pinned: PinnedFakeGodot | null = null

afterEach(async () => {
  await pinned?.server.close()
  pinned = null
})

function editorLock(names: readonly string[]) {
  const lock = parseLock({
    files: names.map((name, index) => ({
      name,
      url: `https://example.com/${name}.zip`,
      sha256: String(index + 1).repeat(64),
      size: 1,
      unpack: { format: 'zip', executable: 'godot' },
    })),
  })
  if (!lock.ok) throw new Error(lock.problems.join('\n'))
  return lock.files
}

const OPTIONS = {
  version: null,
  host: 'macos-arm64',
  godotApiRoot: '/cache/godot-api',
  lockName: 'pinned-files.json',
} as const

describe('planGodotApiDump', () => {
  it('reuses a complete folder', () => {
    const entries = editorLock(['godot-4.7.2-macos'])
    expect(planGodotApiDump(entries, new Set(['1'.repeat(64)]), OPTIONS)).toEqual({
      kind: 'reuse',
      folder: `/cache/godot-api/${'1'.repeat(64)}`,
    })
  })

  it('dumps when the folder is missing', () => {
    const entries = editorLock(['godot-4.7.2-macos'])
    expect(planGodotApiDump(entries, new Set(), OPTIONS)).toEqual({
      kind: 'dump',
      entry: entries[0],
      folder: `/cache/godot-api/${'1'.repeat(64)}`,
    })
  })

  it('names a lock with no editor for this host', () => {
    expect(planGodotApiDump([], new Set(), OPTIONS)).toEqual({
      kind: 'problems',
      problems: ['pinned-files.json pins no Godot editor for macos-arm64'],
    })
    expect(planGodotApiDump([], new Set(), { ...OPTIONS, version: '4.7.2', host: null })).toEqual({
      kind: 'problems',
      problems: ['pinned-files.json pins no Godot editor for this computer named godot-4.7.2-*'],
    })
  })

  it('names several editors without --version, and takes the first with it', () => {
    const entries = editorLock(['godot-4.7.2-macos', 'godot-4.6.1-macos'])
    expect(planGodotApiDump(entries, new Set(), OPTIONS)).toEqual({
      kind: 'problems',
      problems: [
        'pinned-files.json pins several Godot editors for macos-arm64 ' +
          '(godot-4.7.2-macos, godot-4.6.1-macos): choose one with --version',
      ],
    })
    expect(planGodotApiDump(entries, new Set(), { ...OPTIONS, version: '4.7.2' })).toMatchObject({
      kind: 'dump',
      entry: { name: 'godot-4.7.2-macos' },
    })
  })
})

describe('godotApiDumpProblems', () => {
  let api: GodotApi

  beforeAll(async () => {
    const read = await readGodotApi(FIXTURES)
    if ('problems' in read) throw new Error(read.problems.join('\n'))
    api = read
  })

  function withHeader(header: Partial<GodotApi['extensionApi']['header']>): GodotApi {
    return {
      ...api,
      extensionApi: { ...api.extensionApi, header: { ...api.extensionApi.header, ...header } },
    }
  }

  it("passes the editor's own dump", () => {
    expect(godotApiDumpProblems(VERSION_OUTPUT, api)).toEqual([])
  })

  it('fails a header naming another version', () => {
    const other = withHeader({ version_full_name: 'Godot Engine v4.7.1.stable.official' })
    expect(godotApiDumpProblems(VERSION_OUTPUT, other)).toEqual([
      "extension_api.json's header names Godot Engine v4.7.1.stable.official, not " +
        'Godot Engine v4.7.2.stable.official',
    ])
  })

  it('fails an editor reporting another version', () => {
    expect(godotApiDumpProblems('4.7.3.stable.official.abc\n', api)).toEqual([
      "the editor reports the version 4.7.3.stable.official.abc, but extension_api.json's " +
        'header names 4.7.2.stable.official',
    ])
    expect(godotApiDumpProblems('', api)).toEqual([
      "the editor reports the version nothing, but extension_api.json's header names " +
        '4.7.2.stable.official',
    ])
  })

  it('leaves out a patch of 0', () => {
    const minor = withHeader({
      version_patch: 0,
      version_full_name: 'Godot Engine v4.7.stable.official',
    })
    expect(godotApiDumpProblems('Godot Engine\n4.7.stable.official.ed1daf0bf\n', minor)).toEqual([])
    expect(godotApiDumpProblems('4.7.0.stable.official.ed1daf0bf\n', minor)).toHaveLength(1)
  })
})

describe('deriveGodotApi', () => {
  /**
   * Pins a fake Godot that refuses `--path`, refuses to run outside `<work>/cache`, records each
   * run in `<work>/runs.log`, and copies `dumpFolder`'s two files into its working folder.
   */
  async function setUp(options: { version?: string; dumpFolder?: string } = {}) {
    const work = await realpath(await mkdtemp(join(tmpdir(), 'godot-api-')))
    const dumpFolder = options.dumpFolder ?? FIXTURES
    pinned = await pinFakeGodot(
      work,
      options.version ?? '4.7.2.stable.official.ed1daf0bf',
      `for argument in "$@"; do [ "$argument" = --path ] && exit 9; done
case "$(pwd -P)" in "${work}/cache/"*) ;; *) exit 7 ;; esac
echo "$*" >> "${work}/runs.log"
cp "${dumpFolder}/extension_api.json" "${dumpFolder}/gdextension_interface.json" .`,
    )
    return { work, lockPath: pinned.lockPath, env: pinned.env, sha256: pinned.sha256 }
  }

  it('dumps both files into a folder named by the editor, as the editor wrote them', async () => {
    const { work, lockPath, env, sha256 } = await setUp()
    const derived = await deriveGodotApi(env, { lockPath, version: null })
    const folder = join(work, 'cache/godot-api', sha256)
    expect(derived).toEqual({ ok: true, folder })
    for (const file of ['extension_api.json', 'gdextension_interface.json']) {
      expect(await readFile(join(folder, file))).toEqual(await readFile(join(FIXTURES, file)))
    }
    expect(await readFile(join(work, 'runs.log'), 'utf8')).toBe(
      '--headless --dump-extension-api --dump-gdextension-interface-json\n',
    )
    expect(await readdir(join(work, 'repo'))).not.toContain('extension_api.json')
  })

  it('ignores GODOT', async () => {
    const { work, lockPath, env, sha256 } = await setUp()
    await writeFakeGodot(join(work, 'other/godot'), '4.7.2.stable.official.other', 'exit 1')
    const derived = await deriveGodotApi(
      { ...env, GODOT: join(work, 'other/godot') },
      { lockPath, version: '4.7.2' },
    )
    expect(derived).toEqual({ ok: true, folder: join(work, 'cache/godot-api', sha256) })
  })

  it('neither fetches nor runs the editor when the folder exists', async () => {
    const { work, lockPath, env, sha256 } = await setUp()
    await deriveGodotApi(env, { lockPath, version: null })
    await pinned?.server.close()
    pinned = null
    await rm(join(work, 'cache/unpacked'), { recursive: true })
    await rm(join(work, 'cache/files'), { recursive: true })
    const derived = await deriveGodotApi(env, { lockPath, version: null })
    expect(derived).toEqual({ ok: true, folder: join(work, 'cache/godot-api', sha256) })
    expect(await readFile(join(work, 'runs.log'), 'utf8')).toBe(
      '--headless --dump-extension-api --dump-gdextension-interface-json\n',
    )
  })

  it('leaves no folder when a file fails its schema', async () => {
    const broken = await mkdtemp(join(tmpdir(), 'godot-api-broken-'))
    const api = await readFile(join(FIXTURES, 'extension_api.json'), 'utf8')
    await writeFile(
      join(broken, 'extension_api.json'),
      api.replace('"header": {', '"header": {"x": 1,'),
    )
    await writeFile(
      join(broken, 'gdextension_interface.json'),
      await readFile(join(FIXTURES, 'gdextension_interface.json')),
    )
    const { work, lockPath, env } = await setUp({ dumpFolder: broken })
    const derived = await deriveGodotApi(env, { lockPath, version: null })
    expect(derived).toMatchObject({ ok: false, usageError: false })
    expect(derived.ok ? [] : derived.problems).toEqual([
      expect.stringMatching(
        /^godot-4\.7\.2-any's dump: .*extension_api\.json: header: Unrecognized key: "x"$/,
      ),
    ])
    expect(await readdir(join(work, 'cache/godot-api'))).toEqual([])
  })

  it('leaves no folder when the editor reports another version', async () => {
    const { work, lockPath, env } = await setUp({ version: '4.7.3.stable.official.abc' })
    const derived = await deriveGodotApi(env, { lockPath, version: null })
    expect(derived.ok ? [] : derived.problems).toEqual([
      "godot-4.7.2-any's dump: the editor reports the version 4.7.3.stable.official.abc, but " +
        "extension_api.json's header names 4.7.2.stable.official",
    ])
    expect(await readdir(join(work, 'cache/godot-api'))).toEqual([])
  })

  it('refuses a folder holding only one of the two files', async () => {
    const { work, lockPath, env, sha256 } = await setUp()
    const folder = join(work, 'cache/godot-api', sha256)
    await mkdir(folder, { recursive: true })
    await writeFile(
      join(folder, 'extension_api.json'),
      await readFile(join(FIXTURES, 'extension_api.json')),
    )
    const derived = await deriveGodotApi(env, { lockPath, version: null })
    expect(derived).toEqual({
      ok: false,
      problems: [
        `${folder} exists without both extension_api.json and gdextension_interface.json: ` +
          'remove it, and run again',
      ],
      usageError: true,
    })
    expect(await readdir(folder)).toEqual(['extension_api.json'])
  })

  it('leaves one folder after two derivations at once', async () => {
    const { work, lockPath, env, sha256 } = await setUp()
    const both = await Promise.all([
      deriveGodotApi(env, { lockPath, version: null }),
      deriveGodotApi(env, { lockPath, version: null }),
    ])
    const folder = join(work, 'cache/godot-api', sha256)
    expect(both).toEqual([
      { ok: true, folder },
      { ok: true, folder },
    ])
    expect(await readdir(join(work, 'cache/godot-api'))).toEqual([sha256])
    await access(join(folder, 'extension_api.json'))
  })
})
