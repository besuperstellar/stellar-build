import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { serveBytes, startServer, type TestServer } from '../../test/support/http-server.ts'
import { writeReproducibleZip } from '../archives/zip-writer.ts'
import type { CommandContext } from '../command.ts'
import { cacheFolders } from '../pinned-files/cache.ts'
import { type PinnedFile, parseLock, type Sha256, Sha256Schema } from '../pinned-files/lock.ts'
import { exportTemplatesInstallCommand, exportTemplatesLockCommand } from './commands.ts'
import {
  godotTemplatesFolder,
  parseGodotRelease,
  planTemplateInstall,
  requestedTemplateNames,
  selectNamedTemplates,
} from './export-templates.ts'

let server: TestServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

function sha256(text: string): Sha256 {
  return Sha256Schema.parse(createHash('sha256').update(text).digest('hex'))
}

describe('parseGodotRelease', () => {
  it('names the entries and the archive of a stable release', () => {
    expect(parseGodotRelease('4.7.2-stable')).toEqual({
      tag: '4.7.2-stable',
      entryPrefix: 'godot-4.7.2-template-',
      archiveUrl:
        'https://github.com/godotengine/godot/releases/download/4.7.2-stable/Godot_v4.7.2-stable_export_templates.tpz',
    })
  })

  it('keeps the status of any other release in the entry names', () => {
    expect(parseGodotRelease('4.8-beta1')?.entryPrefix).toBe('godot-4.8-beta1-template-')
  })

  it('refuses a version without a status', () => {
    expect(parseGodotRelease('4.7.2')).toBeNull()
  })
})

describe('godotTemplatesFolder', () => {
  it("gives macOS's folder", () => {
    expect(godotTemplatesFolder({ HOME: '/Users/a' }, '4.7.2-stable', 'darwin')).toBe(
      '/Users/a/Library/Application Support/Godot/export_templates/4.7.2.stable',
    )
  })

  it("gives Linux's folder, following XDG_DATA_HOME", () => {
    expect(godotTemplatesFolder({ HOME: '/home/a' }, '4.7.2-stable', 'linux')).toBe(
      '/home/a/.local/share/godot/export_templates/4.7.2.stable',
    )
    expect(
      godotTemplatesFolder({ HOME: '/home/a', XDG_DATA_HOME: '/data' }, '4.7.2-stable', 'linux'),
    ).toBe('/data/godot/export_templates/4.7.2.stable')
  })
})

describe('planTemplateInstall', () => {
  it('copies only missing or wrong files', () => {
    const lock = parseLock({
      files: ['version.txt', 'android_release.apk', 'linux_release.x86_64'].map(name => ({
        name: `godot-4.7.2-template-${name}`,
        group: 'export-templates',
        url: 'https://example.com/templates.tpz',
        extract: { member: `templates/${name}`, sha256: sha256(name) },
      })),
    })
    if (!lock.ok) throw new Error(lock.problems.join('\n'))
    const present = new Map([
      ['version.txt', sha256('version.txt')],
      ['android_release.apk', sha256('something else')],
      ['unrelated.zip', sha256('unrelated.zip')],
    ])
    expect(planTemplateInstall(lock.files, present)).toEqual({
      copy: [
        { fileName: 'android_release.apk', sha256: sha256('android_release.apk') },
        { fileName: 'linux_release.x86_64', sha256: sha256('linux_release.x86_64') },
      ],
      inPlace: ['version.txt'],
    })
  })
})

describe('godot export-templates lock, then install', () => {
  const TEMPLATES = {
    'version.txt': '4.7.2.stable',
    'android_release.apk': 'an apk',
    'linux_release.x86_64': 'a linux template',
    'web_release.zip': 'a web template',
  }

  async function setUp() {
    const work = await mkdtemp(join(tmpdir(), 'export-templates-'))
    await mkdir(join(work, 'repo'))
    const inputs = []
    for (const [name, text] of Object.entries(TEMPLATES)) {
      await writeFile(join(work, name), text)
      inputs.push({
        nameInZip: `templates/${name}`,
        sourcePath: join(work, name),
        executable: false,
      })
    }
    await writeReproducibleZip(inputs, join(work, 'templates.tpz'))
    const archive = await readFile(join(work, 'templates.tpz'))
    server = await startServer((request, response) => serveBytes(request, response, archive))
    const context: CommandContext = {
      cwd: join(work, 'repo'),
      env: {
        HOME: join(work, 'home'),
        XDG_DATA_HOME: join(work, 'home/.local/share'),
        STELLAR_BUILD_CACHE: join(work, 'cache'),
      },
      homeDirectory: join(work, 'home'),
      readStdin: async () => '',
    }
    return { work, context, url: `${server.origin}/templates.tpz` }
  }

  it("pins cache-only entries, then copies them into Godot's folder", async () => {
    const { work, context, url } = await setUp()
    const locked = await exportTemplatesLockCommand(
      [
        '--version',
        '4.7.2-stable',
        '--only',
        'android_release.apk',
        'linux_release.x86_64',
        '--url',
        url,
      ],
      context,
    )
    expect(locked.problems).toEqual([])
    const lock = JSON.parse(await readFile(join(work, 'repo/pinned-files.json'), 'utf8'))
    expect(lock).toEqual({
      $schema: './node_modules/@besuperstellar/stellar-build/schemas/pinned-files.schema.json',
      files: (
        [
          ['android_release.apk', TEMPLATES['android_release.apk']],
          ['linux_release.x86_64', TEMPLATES['linux_release.x86_64']],
          ['version.txt', TEMPLATES['version.txt']],
        ] as const
      ).map(([name, text]) => ({
        name: `godot-4.7.2-template-${name}`,
        group: 'export-templates',
        url,
        extract: { member: `templates/${name}`, sha256: sha256(text) },
      })),
    })

    const freshCache = {
      ...context,
      env: { ...context.env, STELLAR_BUILD_CACHE: join(work, 'c2') },
    }
    const installed = await exportTemplatesInstallCommand(['--version', '4.7.2-stable'], freshCache)
    expect(installed.problems).toEqual([])
    const folder = godotTemplatesFolder(context.env, '4.7.2-stable')
    expect(installed.output.at(-1)).toBe(`${folder}: copied 3, 0 already in place`)
    expect(await readFile(join(folder, 'android_release.apk'), 'utf8')).toBe('an apk')
    expect(await readFile(join(folder, 'version.txt'), 'utf8')).toBe('4.7.2.stable')

    await writeFile(join(folder, 'linux_release.x86_64'), 'changed')
    const again = await exportTemplatesInstallCommand(['--version', '4.7.2-stable'], freshCache)
    expect(again.output.at(-1)).toBe(`${folder}: copied 1, 2 already in place`)
    expect(await readFile(join(folder, 'linux_release.x86_64'), 'utf8')).toBe('a linux template')
  })

  it('names every missing template at once, and leaves the lock alone', async () => {
    const { work, context, url } = await setUp()
    const result = await exportTemplatesLockCommand(
      [
        '--version',
        '4.7.2-stable',
        '--only',
        'nope.apk',
        'android_release.apk',
        'also-nope',
        '--url',
        url,
      ],
      context,
    )
    expect(result.problems).toEqual([
      `${url} has no member templates/nope.apk`,
      `${url} has no member templates/also-nope`,
    ])
    await expect(readFile(join(work, 'repo/pinned-files.json'))).rejects.toThrow('ENOENT')
  })

  it("reports a lock without the release's templates", async () => {
    const { work, context } = await setUp()
    await writeFile(join(work, 'repo/pinned-files.json'), JSON.stringify({ files: [] }))
    const result = await exportTemplatesInstallCommand(['--version', '4.7.2-stable'], context)
    expect(result.problems).toEqual([
      'pinned-files.json pins no export templates for 4.7.2-stable: run stellar-build godot export-templates lock --version 4.7.2-stable --only <name>…',
    ])
  })

  async function lockEveryTemplate() {
    const set = await setUp()
    const locked = await exportTemplatesLockCommand(
      [
        '--version',
        '4.7.2-stable',
        '--only',
        'android_release.apk',
        'linux_release.x86_64',
        'web_release.zip',
        '--url',
        set.url,
      ],
      set.context,
    )
    expect(locked.problems).toEqual([])
    // A cache the lock didn't fill, so the install has to fetch what it copies.
    const freshCache = {
      ...set.context,
      env: { ...set.context.env, STELLAR_BUILD_CACHE: join(set.work, 'install-cache') },
    }
    return { ...set, freshCache, folder: godotTemplatesFolder(set.context.env, '4.7.2-stable') }
  }

  it('installs only the templates --only names, and version.txt, fetching nothing else', async () => {
    const { freshCache, folder } = await lockEveryTemplate()
    const installed = await exportTemplatesInstallCommand(
      ['--version', '4.7.2-stable', '--only', 'web_release.zip'],
      freshCache,
    )
    expect(installed.problems).toEqual([])
    expect((await readdir(folder)).sort()).toEqual(['version.txt', 'web_release.zip'])
    const fetched = await readdir(cacheFolders(freshCache.env, freshCache.homeDirectory).files)
    expect(fetched.filter(name => /^[0-9a-f]{64}$/.test(name)).sort()).toEqual(
      [sha256(TEMPLATES['version.txt']), sha256(TEMPLATES['web_release.zip'])].sort(),
    )
  })

  it('takes the names after the first --only value as positionals, as lock does', async () => {
    const { freshCache, folder } = await lockEveryTemplate()
    const installed = await exportTemplatesInstallCommand(
      ['--version', '4.7.2-stable', '--only', 'android_release.apk', 'linux_release.x86_64'],
      freshCache,
    )
    expect(installed.problems).toEqual([])
    expect((await readdir(folder)).sort()).toEqual([
      'android_release.apk',
      'linux_release.x86_64',
      'version.txt',
    ])
  })

  it('names each template the lock does not pin, and installs nothing', async () => {
    const { freshCache, folder } = await lockEveryTemplate()
    const installed = await exportTemplatesInstallCommand(
      ['--version', '4.7.2-stable', '--only', 'web_release.zip', 'nope.apk'],
      freshCache,
    )
    expect(installed.problems).toEqual([
      'pinned-files.json pins no template nope.apk for 4.7.2-stable: run stellar-build godot ' +
        'export-templates lock --version 4.7.2-stable --only nope.apk',
    ])
    await expect(readdir(folder)).rejects.toThrow('ENOENT')
  })

  it('treats a name without --only as a usage error', async () => {
    const { freshCache } = await lockEveryTemplate()
    const result = await exportTemplatesInstallCommand(
      ['--version', '4.7.2-stable', 'web_release.zip'],
      freshCache,
    )
    expect(result.usageError).toBe(true)
  })

  it('treats a version without a status, or no --only, as a usage error', async () => {
    const { context } = await setUp()
    const noStatus = await exportTemplatesLockCommand(
      ['--version', '4.7.2', '--only', 'a'],
      context,
    )
    expect(noStatus.usageError).toBe(true)
    const noOnly = await exportTemplatesLockCommand(['--version', '4.7.2-stable'], context)
    expect(noOnly.usageError).toBe(true)
  })
})

describe('requestedTemplateNames and selectNamedTemplates', () => {
  function templateEntries(fileNames: readonly string[]): PinnedFile[] {
    const parsed = parseLock({
      files: fileNames.map(fileName => ({
        name: `godot-4.7.2-template-${fileName}`,
        group: 'export-templates',
        url: 'https://example.com/templates.tpz',
        extract: { member: `templates/${fileName}`, sha256: sha256(fileName) },
      })),
    })
    if (!parsed.ok) throw new Error(parsed.problems.join('\n'))
    return parsed.files
  }

  it('collapses duplicates and adds version.txt once', () => {
    expect(requestedTemplateNames(['a.zip'], ['b.zip', 'a.zip', 'version.txt'])).toEqual([
      'a.zip',
      'b.zip',
      'version.txt',
    ])
  })

  it('splits the named entries from the names no entry pins', () => {
    const entries = templateEntries(['a.zip', 'b.zip', 'version.txt'])
    expect(selectNamedTemplates(entries, ['b.zip', 'nope.zip', 'version.txt'])).toEqual({
      entries: [entries[1], entries[2]],
      unpinned: ['nope.zip'],
    })
  })
})
