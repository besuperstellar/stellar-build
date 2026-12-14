import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { serveBytes, startServer, type TestServer } from '../../test/support/http-server.ts'
import { writeReproducibleZip } from '../archives/zip-writer.ts'
import type { CommandContext } from '../command.ts'
import { fetchCommand, lockCommand, markLocalCommand, pinnedPathCommand } from './commands.ts'

let server: TestServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

async function scratch(stdin = ''): Promise<{ work: string; context: CommandContext }> {
  const work = await mkdtemp(join(tmpdir(), 'commands-'))
  await mkdir(join(work, 'repo'))
  return {
    work,
    context: {
      cwd: join(work, 'repo'),
      env: { STELLAR_BUILD_CACHE: join(work, 'cache') },
      homeDirectory: '/nonexistent',
      readStdin: async () => stdin,
    },
  }
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('markLocalCommand', () => {
  it('reads the paths from standard input with -', async () => {
    const { work, context } = await scratch('addons/typescript/bin/lib.so\n\naddons/a.aar\n')
    const result = await markLocalCommand(['-'], context)
    expect(result.problems).toEqual([])
    const written = JSON.parse(
      await readFile(join(work, 'repo/.stellar-build/local-builds.json'), 'utf8'),
    )
    expect(written.paths).toEqual(['addons/a.aar', 'addons/typescript/bin/lib.so'])
    expect(await readFile(join(work, 'repo/.stellar-build/.gitignore'), 'utf8')).toBe('*\n')
  })

  it('refuses a path outside the repository', async () => {
    const { context } = await scratch()
    const result = await markLocalCommand(['../elsewhere'], context)
    expect(result.usageError).toBe(true)
  })
})

describe('lockCommand, then fetchCommand and pinnedPathCommand', () => {
  it('locks a zip entry and an extract entry, fetches them, and prints their paths', async () => {
    const { work, context } = await scratch()
    await writeFile(join(work, 'lib'), 'library')
    await writeFile(join(work, 'version'), '4.7.2.stable')
    const zipPath = join(work, 'release.zip')
    await writeReproducibleZip(
      [
        { nameInZip: 'addons/a/lib.so', sourcePath: join(work, 'lib'), executable: false },
        {
          nameInZip: 'templates/version.txt',
          sourcePath: join(work, 'version'),
          executable: false,
        },
      ],
      zipPath,
    )
    const zip = await readFile(zipPath)
    server = await startServer((request, response) => serveBytes(request, response, zip))
    const url = `${server.origin}/release.zip`

    const unzip = await lockCommand(
      ['--name', 'addon', '--url', url, '--path', 'addons/a', '--unzip-folder', 'addons/a'],
      context,
    )
    expect(unzip.problems).toEqual([])
    const extract = await lockCommand(
      ['--name', 'version', '--url', url, '--extract', 'templates/version.txt'],
      context,
    )
    expect(extract.problems).toEqual([])
    const lock = JSON.parse(await readFile(join(work, 'repo/pinned-files.json'), 'utf8'))
    expect(lock).toEqual({
      $schema: './node_modules/@besuperstellar/stellar-build/schemas/pinned-files.schema.json',
      files: [
        {
          name: 'addon',
          url,
          path: 'addons/a',
          sha256: sha256(zip),
          size: zip.length,
          unzip: { folder: 'addons/a' },
        },
        {
          name: 'version',
          url,
          sha256: sha256(zip),
          size: zip.length,
          extract: { member: 'templates/version.txt', sha256: sha256('4.7.2.stable') },
        },
      ],
    })

    expect((await fetchCommand([], context)).problems).toEqual([])
    expect(await readFile(join(work, 'repo/addons/a/lib.so'), 'utf8')).toBe('library')
    expect((await pinnedPathCommand(['version'], context)).output).toEqual([
      join(work, 'cache/files', sha256('4.7.2.stable')),
    ])
    expect((await pinnedPathCommand(['addon'], context)).output).toEqual([
      join(work, 'repo/addons/a'),
    ])
    const noExecutable = await pinnedPathCommand(['version', '--executable'], context)
    expect(noExecutable.problems).toEqual(['version names no executable'])
    expect((await fetchCommand(['--check'], context)).problems).toEqual([])
  })

  it('unpacks one archive into a folder per strip flag, for lock, fetch and pinned-path', async () => {
    const { work, context } = await scratch()
    await writeFile(join(work, 'tool'), '#!/bin/sh\n')
    const zipPath = join(work, 'tool.zip')
    await writeReproducibleZip(
      [{ nameInZip: 'top/bin/tool', sourcePath: join(work, 'tool'), executable: true }],
      zipPath,
    )
    const zip = await readFile(zipPath)
    server = await startServer((request, response) => serveBytes(request, response, zip))
    const url = `${server.origin}/tool.zip`
    const kept = ['--name', 'kept', '--url', url, '--unpack', 'zip']
    const stripped = ['--name', 'stripped', '--url', url, '--unpack', 'zip']
    const keptLock = await lockCommand([...kept, '--unpack-executable', 'top/bin/tool'], context)
    expect(keptLock.problems).toEqual([])
    const strippedLock = await lockCommand(
      [...stripped, '--strip-single-top-folder', '--unpack-executable', 'bin/tool'],
      context,
    )
    expect(strippedLock.problems).toEqual([])

    await rm(join(work, 'cache/unpacked'), { recursive: true })
    expect((await fetchCommand([], context)).problems).toEqual([])
    const unpacked = join(work, 'cache/unpacked')
    expect((await pinnedPathCommand(['kept', '--executable'], context)).output).toEqual([
      join(unpacked, sha256(zip), 'top/bin/tool'),
    ])
    expect((await pinnedPathCommand(['stripped', '--executable'], context)).output).toEqual([
      join(unpacked, `${sha256(zip)}-stripped`, 'bin/tool'),
    ])
  })

  it('reports a missing folder and a missing member, and leaves the lock alone', async () => {
    const { work, context } = await scratch()
    await writeFile(join(work, 'lib'), 'library')
    const zipPath = join(work, 'release.zip')
    await writeReproducibleZip(
      [{ nameInZip: 'addons/a/lib.so', sourcePath: join(work, 'lib'), executable: false }],
      zipPath,
    )
    const zip = await readFile(zipPath)
    server = await startServer((request, response) => serveBytes(request, response, zip))
    const url = `${server.origin}/release.zip`
    const folder = await lockCommand(
      ['--name', 'b', '--url', url, '--path', 'addons/b', '--unzip-folder', 'addons/b'],
      context,
    )
    expect(folder.problems).toEqual(['b: the archive holds nothing under addons/b/'])
    const member = await lockCommand(['--name', 'm', '--url', url, '--extract', 'nope'], context)
    expect(member.problems).toEqual(['m: the archive has no member nope'])
    await expect(readFile(join(work, 'repo/pinned-files.json'))).rejects.toThrow('ENOENT')
  })

  it('treats conflicting flags as a usage error', async () => {
    const { context } = await scratch()
    const both = await lockCommand(
      ['--name', 'x', '--url', 'https://example.com/a', '--github', 'o/r'],
      context,
    )
    expect(both.usageError).toBe(true)
    const unpackWithPath = await lockCommand(
      ['--name', 'x', '--url', 'https://example.com/a', '--unpack', 'zip', '--path', 'a'],
      context,
    )
    expect(unpackWithPath).toMatchObject({
      usageError: true,
      problems: [
        'x: path: not allowed with unpack: the archive unpacks into the cache, and pinned-path prints its folder',
      ],
    })
  })
})

describe('fetchCommand', () => {
  it('names an unknown entry as a usage error', async () => {
    const { work, context } = await scratch()
    await writeFile(join(work, 'repo/pinned-files.json'), JSON.stringify({ files: [] }))
    const result = await fetchCommand(['nope'], context)
    expect(result).toMatchObject({
      usageError: true,
      problems: ['pinned-files.json has no entry nope'],
    })
  })

  it('prints its usage with --help', async () => {
    const { context } = await scratch()
    const result = await fetchCommand(['--help'], context)
    expect(result.usageError).toBe(false)
    expect(result.output[0]).toMatch(/^Usage: stellar-build fetch/)
  })
})
