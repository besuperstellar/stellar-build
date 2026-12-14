import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { serveBytes, startServer, type TestServer } from '../../test/support/http-server.ts'
import { writeReproducibleZip } from '../archives/zip-writer.ts'
import { type CacheFolders, cacheFolders } from './cache.ts'
import { type FetchOptions, fetchPinnedFiles, seedCache } from './fetch.ts'
import { type PinnedFile, parseLock } from './lock.ts'

let server: TestServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function lockFiles(entries: Record<string, unknown>[]): PinnedFile[] {
  const parsed = parseLock({ files: entries })
  if (!parsed.ok) throw new Error(parsed.problems.join('\n'))
  return parsed.files
}

async function scratch(): Promise<{ root: string; cache: CacheFolders; work: string }> {
  const work = await mkdtemp(join(tmpdir(), 'fetch-'))
  await mkdir(join(work, 'repo'))
  return {
    work,
    root: join(work, 'repo'),
    cache: cacheFolders({ STELLAR_BUILD_CACHE: join(work, 'cache') }, '/nonexistent'),
  }
}

function fetchOptions(
  root: string,
  cache: CacheFolders,
  files: PinnedFile[],
  overrides: Partial<FetchOptions> = {},
): FetchOptions {
  return {
    root,
    files,
    cache,
    selection: { names: 'all', groups: 'all', host: 'all' },
    mode: 'fetch',
    optional: false,
    githubToken: async () => null,
    ...overrides,
  }
}

/** Serves each path's bytes; paths in `ignoreRange` answer every request with a 200. */
async function serveFiles(
  files: Record<string, Uint8Array>,
  ignoreRange: ReadonlySet<string> = new Set(),
  delayMs = 0,
): Promise<TestServer> {
  return startServer(async (request, response) => {
    const path = request.url ?? ''
    const bytes = files[path]
    if (bytes === undefined) {
      response.writeHead(404)
      response.end()
      return
    }
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
    if (ignoreRange.has(path)) {
      response.writeHead(200, { 'Content-Length': bytes.length })
      response.end(bytes)
    } else {
      serveBytes(request, response, bytes)
    }
  })
}

async function buildZip(work: string, files: Record<string, string>): Promise<Uint8Array> {
  const inputs = []
  for (const [name, content] of Object.entries(files)) {
    const sourcePath = join(work, `input-${inputs.length}`)
    await writeFile(sourcePath, content)
    inputs.push({ nameInZip: name, sourcePath, executable: name.endsWith('.sh') })
  }
  const zipPath = join(work, `built-${Math.random()}.zip`)
  await writeReproducibleZip(inputs, zipPath)
  return readFile(zipPath)
}

describe('fetchPinnedFiles', () => {
  it('fetches every kind of entry into an empty cache, then again offline', async () => {
    const { work, root, cache } = await scratch()
    const tool = Buffer.from('#!/bin/sh\necho tool\n')
    const model = Buffer.from('model bytes')
    const addon = await buildZip(work, {
      'addons/a/plugin.gdextension': '[configuration]\n',
      'addons/a/bin/lib.so': 'library',
      'other/ignored.txt': 'not under the folder',
    })
    const templates = await buildZip(work, {
      'templates/version.txt': '4.7.2.stable',
      'templates/android_release.apk': 'apk bytes',
    })
    const editor = await buildZip(work, { 'Godot.app/Contents/MacOS/Godot.sh': 'editor' })
    server = await serveFiles({
      '/tool': tool,
      '/model': model,
      '/addon.zip': addon,
      '/templates.tpz': templates,
      '/editor.zip': editor,
    })
    const origin = server.origin
    const files = lockFiles([
      {
        name: 'tool',
        url: `${origin}/tool`,
        sha256: sha256(tool),
        size: tool.length,
        path: 'bin/tool',
        executable: true,
      },
      { name: 'model', url: `${origin}/model`, sha256: sha256(model), size: model.length },
      {
        name: 'addon',
        url: `${origin}/addon.zip`,
        sha256: sha256(addon),
        size: addon.length,
        path: 'addons/a',
        unzip: { folder: 'addons/a' },
      },
      {
        name: 'version',
        url: `${origin}/templates.tpz`,
        sha256: sha256(templates),
        size: templates.length,
        path: 'templates/version.txt',
        extract: { member: 'templates/version.txt', sha256: sha256('4.7.2.stable') },
      },
      {
        name: 'apk',
        url: `${origin}/templates.tpz`,
        extract: { member: 'templates/android_release.apk', sha256: sha256('apk bytes') },
      },
      {
        name: 'editor',
        url: `${origin}/editor.zip`,
        sha256: sha256(editor),
        size: editor.length,
        unpack: { format: 'zip', executable: 'Godot.app/Contents/MacOS/Godot.sh' },
      },
    ])
    const first = await fetchPinnedFiles(fetchOptions(root, cache, files))
    expect(first.problems).toEqual([])
    expect(await readFile(join(root, 'bin/tool'))).toEqual(tool)
    expect((await stat(join(root, 'bin/tool'))).mode & 0o777).toBe(0o755)
    expect(await readFile(join(cache.files, sha256(model)))).toEqual(model)
    expect((await readdir(join(root, 'addons/a'), { recursive: true })).sort()).toEqual([
      'bin',
      'bin/lib.so',
      'plugin.gdextension',
    ])
    expect(await readFile(join(root, 'templates/version.txt'), 'utf8')).toBe('4.7.2.stable')
    expect(await readFile(join(cache.files, sha256('apk bytes')), 'utf8')).toBe('apk bytes')
    const godot = join(cache.unpacked, sha256(editor), 'Godot.app/Contents/MacOS/Godot.sh')
    expect((await stat(godot)).mode & 0o777).toBe(0o755)
    expect(await readFile(join(root, '.stellar-build/.gitignore'), 'utf8')).toBe('*\n')
    const rangeReads = server.requests.filter(request => request.url === '/templates.tpz')
    expect(rangeReads.some(request => request.range === 'bytes=0-0')).toBe(true)

    await server.close()
    server = null
    const second = await fetchPinnedFiles(fetchOptions(root, cache, files))
    expect(second.problems).toEqual([])
    expect(second.output.at(-1)).toBe('6 unchanged, 0 downloaded, 0 installed, 0 failed')
  })

  it('gives an executable kept in the cache mode 0755, also when it was cached before', async () => {
    const { work, root, cache } = await scratch()
    const tool = Buffer.from('#!/bin/sh\necho tool\n')
    const cachedBefore = Buffer.from('#!/bin/sh\necho cached\n')
    const archive = await buildZip(work, { 'bin/godot': 'editor' })
    await mkdir(cache.files, { recursive: true })
    await writeFile(join(cache.files, sha256(cachedBefore)), cachedBefore, { mode: 0o644 })
    server = await serveFiles({ '/tool': tool, '/archive.zip': archive })
    const files = lockFiles([
      {
        name: 'tool',
        url: `${server.origin}/tool`,
        sha256: sha256(tool),
        size: tool.length,
        executable: true,
      },
      {
        name: 'cached-before',
        url: `${server.origin}/cached-before`,
        sha256: sha256(cachedBefore),
        size: cachedBefore.length,
        executable: true,
      },
      {
        name: 'godot',
        url: `${server.origin}/archive.zip`,
        extract: { member: 'bin/godot', sha256: sha256('editor') },
        executable: true,
      },
    ])
    const outcome = await fetchPinnedFiles(fetchOptions(root, cache, files))
    expect(outcome.problems).toEqual([])
    for (const hash of [sha256(tool), sha256(cachedBefore), sha256('editor')]) {
      expect((await stat(join(cache.files, hash))).mode & 0o777).toBe(0o755)
    }
  })

  it.each([
    ['a 206 that appends', 'partial', false],
    ['a 200 that starts over', 'partial', true],
    ['a 416 on a whole file', 'whole', false],
  ] as const)('resumes an interrupted download: %s', async (_, part, ignoreRange) => {
    const { root, cache } = await scratch()
    const bytes = Buffer.from('0123456789'.repeat(1000))
    const hash = sha256(bytes)
    await mkdir(cache.files, { recursive: true })
    await writeFile(
      join(cache.files, `${hash}.part`),
      part === 'whole' ? bytes : bytes.subarray(0, 4000),
    )
    server = await serveFiles({ '/file': bytes }, ignoreRange ? new Set(['/file']) : new Set())
    const files = lockFiles([
      { name: 'file', url: `${server.origin}/file`, sha256: hash, size: bytes.length },
    ])
    const outcome = await fetchPinnedFiles(fetchOptions(root, cache, files))
    expect(outcome.problems).toEqual([])
    expect(server.requests.map(request => request.range)).toEqual([
      `bytes=${part === 'whole' ? bytes.length : 4000}-`,
    ])
    expect(sha256(await readFile(join(cache.files, hash)))).toBe(hash)
    expect(await readdir(cache.files)).toEqual([hash])
  })

  it('downloads once when two fetches of the same file run at once into one cache', async () => {
    const { work, cache } = await scratch()
    const bytes = Buffer.from('shared'.repeat(1000))
    server = await serveFiles({ '/file': bytes }, new Set(), 200)
    const files = lockFiles([
      {
        name: 'file',
        url: `${server.origin}/file`,
        sha256: sha256(bytes),
        size: bytes.length,
        path: 'file',
      },
    ])
    await mkdir(join(work, 'other'))
    const [first, second] = await Promise.all([
      fetchPinnedFiles(fetchOptions(join(work, 'repo'), cache, files)),
      fetchPinnedFiles(fetchOptions(join(work, 'other'), cache, files)),
    ])
    expect([first.problems, second.problems]).toEqual([[], []])
    expect(server.requests).toHaveLength(1)
    expect(await readdir(cache.files)).toEqual([sha256(bytes)])
    expect(await readFile(join(work, 'other/file'))).toEqual(bytes)
  })

  it('takes over a stale lock from a process that is gone', async () => {
    const { root, cache } = await scratch()
    const bytes = Buffer.from('after the stale lock')
    const hash = sha256(bytes)
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    await mkdir(cache.files, { recursive: true })
    await writeFile(join(cache.files, `${hash}.lock`), `${gone}\n`)
    server = await serveFiles({ '/file': bytes })
    const files = lockFiles([
      { name: 'file', url: `${server.origin}/file`, sha256: hash, size: bytes.length },
    ])
    const outcome = await fetchPinnedFiles(fetchOptions(root, cache, files))
    expect(outcome.problems).toEqual([])
    expect(await readdir(cache.files)).toEqual([hash])
  })

  it('reports a wrong download and keeps no file under its hash', async () => {
    const { root, cache } = await scratch()
    server = await serveFiles({ '/file': Buffer.from('other bytes') })
    const files = lockFiles([
      { name: 'file', url: `${server.origin}/file`, sha256: sha256('expected'), size: 11 },
    ])
    const outcome = await fetchPinnedFiles(fetchOptions(root, cache, files))
    expect(outcome.problems).toEqual([
      `file: ${server.origin}/file: got 11 bytes with SHA-256 ${sha256('other bytes')}, but the lock pins 11 bytes with SHA-256 ${sha256('expected')}`,
    ])
    expect(await readdir(cache.files)).toEqual([])
  })

  it('turns a failed download into a warning with optional', async () => {
    const { root, cache } = await scratch()
    server = await serveFiles({})
    const files = lockFiles([
      { name: 'file', url: `${server.origin}/missing`, sha256: sha256('x'), size: 1 },
    ])
    const outcome = await fetchPinnedFiles(fetchOptions(root, cache, files, { optional: true }))
    expect(outcome.problems).toEqual([])
    expect(outcome.output).toContain(`warning: file: ${server.origin}/missing: answered 404`)
  })

  it('checks without changing anything', async () => {
    const { root, cache } = await scratch()
    server = await serveFiles({})
    const files = lockFiles([
      { name: 'file', url: `${server.origin}/file`, sha256: sha256('x'), size: 1, path: 'a/file' },
      { name: 'cached', url: `${server.origin}/cached`, sha256: sha256('y'), size: 1 },
    ])
    const outcome = await fetchPinnedFiles(fetchOptions(root, cache, files, { mode: 'check' }))
    expect(outcome.problems).toEqual([
      'file: a/file is missing or wrong',
      'cached: not in the cache',
    ])
    expect(server.requests).toEqual([])
    expect(await readdir(root)).toEqual([])
    expect(await readdir(join(cache.root, '..'))).toEqual(['repo'])
  })

  it('treats a stamps.json and a local-builds.json that fail their schemas as empty, and rewrites them', async () => {
    const { root, cache } = await scratch()
    await mkdir(join(root, '.stellar-build'))
    await writeFile(join(root, '.stellar-build/stamps.json'), '{"files": 3}')
    await writeFile(join(root, '.stellar-build/local-builds.json'), '{"paths": ["../x"]}')
    const outcome = await fetchPinnedFiles(fetchOptions(root, cache, []))
    expect(outcome.output.filter(line => line.startsWith('warning: '))).toHaveLength(2)
    expect(JSON.parse(await readFile(join(root, '.stellar-build/stamps.json'), 'utf8'))).toEqual({
      files: {},
      folders: {},
    })
    expect(
      JSON.parse(await readFile(join(root, '.stellar-build/local-builds.json'), 'utf8')),
    ).toEqual({ paths: [] })
  })

  it('keeps a local build and the sidecars Godot writes in an unzip folder', async () => {
    const { work, root, cache } = await scratch()
    const addon = await buildZip(work, { 'addons/a/lib.so': 'pinned', 'addons/a/icon.png': 'png' })
    server = await serveFiles({ '/addon.zip': addon })
    const files = lockFiles([
      {
        name: 'addon',
        url: `${server.origin}/addon.zip`,
        sha256: sha256(addon),
        size: addon.length,
        path: 'addons/a',
        unzip: { folder: 'addons/a' },
      },
    ])
    await mkdir(join(root, 'addons/a'), { recursive: true })
    await writeFile(join(root, 'addons/a/lib.so'), 'built here')
    await writeFile(join(root, 'addons/a/icon.png.import'), 'godot')
    await writeFile(join(root, 'addons/a/stale.txt'), 'old')
    await mkdir(join(root, '.stellar-build'))
    await writeFile(
      join(root, '.stellar-build/local-builds.json'),
      JSON.stringify({ paths: ['addons/a/lib.so'] }),
    )
    const outcome = await fetchPinnedFiles(fetchOptions(root, cache, files))
    expect(outcome.problems).toEqual([])
    expect((await readdir(join(root, 'addons/a'))).sort()).toEqual([
      'icon.png',
      'icon.png.import',
      'lib.so',
    ])
    expect(await readFile(join(root, 'addons/a/lib.so'), 'utf8')).toBe('built here')
    expect(outcome.output.some(line => line.startsWith('keeping 1 local build(s)'))).toBe(true)
  })
})

describe('seedCache', () => {
  it('copies files named by SHA-256 from another cache, and never downloads', async () => {
    const { work, cache } = await scratch()
    const bytes = Buffer.from('seeded bytes')
    await mkdir(join(work, 'old-cache'))
    await writeFile(join(work, 'old-cache', sha256(bytes)), bytes)
    server = await serveFiles({})
    const files = lockFiles([
      { name: 'seeded', url: `${server.origin}/a`, sha256: sha256(bytes), size: bytes.length },
      { name: 'absent', url: `${server.origin}/b`, sha256: sha256('absent'), size: 6 },
    ])
    const outcome = await seedCache(cache, files, join(work, 'old-cache'))
    expect(outcome.problems).toEqual([])
    expect(outcome.output).toEqual([
      `seeded seeded from ${join(work, 'old-cache', sha256(bytes))}`,
      `not in ${join(work, 'old-cache')}: absent (${sha256('absent')})`,
    ])
    expect(await readFile(join(cache.files, sha256(bytes)))).toEqual(bytes)
    expect(server.requests).toEqual([])
  })
})
