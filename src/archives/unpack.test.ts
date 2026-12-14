import { lstat, mkdtemp, readdir, readFile, readlink, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { buildTarGz, paxRecords } from '../../test/support/tar-builder.ts'
import { unpackTarGz, unpackZip } from './unpack.ts'

const fixtures = join(import.meta.dirname, '../../test/fixtures/archives')
const numbers = Array.from({ length: 2000 }, (_, index) => `${index + 1}\n`).join('')
const longFolder = `${'a'.repeat(60)}/${'b'.repeat(60)}`
const longFile = `${'c'.repeat(120)}.txt`

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'unpack-'))
}

async function writeArchive(folder: string, name: string, bytes: Uint8Array): Promise<string> {
  const path = join(folder, name)
  await writeFile(path, bytes)
  return path
}

async function expectTree(root: string): Promise<void> {
  expect(await readFile(join(root, 'README.txt'), 'utf8')).toBe('read me\n')
  expect(await readFile(join(root, 'docs/numbers.txt'), 'utf8')).toBe(numbers)
  expect((await stat(join(root, 'bin/tool'))).mode & 0o777).toBe(0o755)
  expect((await stat(join(root, 'README.txt'))).mode & 0o777).toBe(0o644)
  expect((await stat(join(root, 'docs/empty'))).isDirectory()).toBe(true)
  expect(await readlink(join(root, 'docs/readme-link'))).toBe('../README.txt')
}

describe('unpackZip', () => {
  it.each(['info-zip.zip', 'ditto.zip'])(
    'unpacks files, folders, symlinks and modes from %s',
    async file => {
      const folder = await scratch()
      const destination = join(folder, 'out')
      await unpackZip(join(fixtures, file), destination, { stripSingleTopFolder: false })
      await expectTree(join(destination, 'tree'))
    },
  )

  it('unpacks the contents of a single top folder', async () => {
    const folder = await scratch()
    const destination = join(folder, 'out')
    await unpackZip(join(fixtures, 'info-zip.zip'), destination, { stripSingleTopFolder: true })
    await expectTree(destination)
    expect(await readdir(folder)).toEqual(['out'])
  })

  it('keeps an archive without a single top folder as it is', async () => {
    const folder = await scratch()
    const destination = join(folder, 'out')
    await unpackZip(join(fixtures, 'no-top-folder.zip'), destination, {
      stripSingleTopFolder: true,
    })
    expect((await readdir(destination)).sort()).toEqual(['a.txt', 'b.txt'])
  })

  it('leaves no destination folder when the archive is rejected', async () => {
    const folder = await scratch()
    const destination = join(folder, 'out')
    await expect(
      unpackZip(join(fixtures, 'dot-dot.zip'), destination, { stripSingleTopFolder: false }),
    ).rejects.toThrow('a name with ..')
    expect(await readdir(folder)).toEqual([])
  })

  it('lets two unpacks of the same archive at once both succeed, leaving one folder', async () => {
    const folder = await scratch()
    const destination = join(folder, 'out')
    const archive = join(fixtures, 'info-zip.zip')
    await Promise.all([
      unpackZip(archive, destination, { stripSingleTopFolder: true }),
      unpackZip(archive, destination, { stripSingleTopFolder: true }),
    ])
    expect(await readdir(folder)).toEqual(['out'])
    await expectTree(destination)
  })
})

describe('unpackTarGz', () => {
  it.each(['pax.tar.gz', 'gnu.tar.gz'])(
    'unpacks %s with long names, a hard link and symlinks',
    async file => {
      const folder = await scratch()
      const destination = join(folder, 'out')
      await unpackTarGz(join(fixtures, file), destination, { stripSingleTopFolder: true })
      await expectTree(destination)
      expect(await readFile(join(destination, longFile), 'utf8')).toBe('long\n')
      expect(await readFile(join(destination, longFolder, 'deep.txt'), 'utf8')).toBe('deep\n')
      expect(await readlink(join(destination, 'long-link'))).toBe(`${longFolder}/deep.txt`)
      const readme = await stat(join(destination, 'README.txt'))
      expect((await stat(join(destination, 'hard-link.txt'))).ino).toBe(readme.ino)
    },
  )

  it('keeps an archive without a single top folder as it is', async () => {
    const folder = await scratch()
    const destination = join(folder, 'out')
    await unpackTarGz(join(fixtures, 'no-top-folder.tar.gz'), destination, {
      stripSingleTopFolder: true,
    })
    expect((await readdir(destination)).sort()).toEqual(['a.txt', 'b.txt'])
  })

  it('unpacks one top folder into a folder of that name without stripping', async () => {
    const folder = await scratch()
    const destination = join(folder, 'out')
    await unpackTarGz(join(fixtures, 'one-top-folder.tar.gz'), destination, {
      stripSingleTopFolder: false,
    })
    await expectTree(join(destination, 'tree'))
  })

  it('reads a base-256 size and pax extended and global headers', async () => {
    const folder = await scratch()
    const archive = await writeArchive(
      folder,
      'built.tar.gz',
      buildTarGz([
        { name: 'pax_global_header', type: 'g', content: paxRecords({ comment: 'ignored' }) },
        { name: 'big.bin', type: '0', content: 'base-256 sized\n', base256Size: true },
        { name: 'PaxHeader', type: 'x', content: paxRecords({ path: 'renamed.txt', mtime: '1' }) },
        { name: 'short.txt', type: '0', content: 'renamed\n', mode: 0o600 },
      ]),
    )
    const destination = join(folder, 'out')
    await unpackTarGz(archive, destination, { stripSingleTopFolder: false })
    expect(await readFile(join(destination, 'big.bin'), 'utf8')).toBe('base-256 sized\n')
    expect(await readFile(join(destination, 'renamed.txt'), 'utf8')).toBe('renamed\n')
    expect((await stat(join(destination, 'renamed.txt'))).mode & 0o777).toBe(0o600)
    expect((await readdir(destination)).sort()).toEqual(['big.bin', 'renamed.txt'])
  })

  it.each([
    ['an entry outside', [{ name: '../evil.txt', type: '0', content: 'x' }], 'leaves'],
    [
      'a symlink target outside',
      [{ name: 'link', type: '2', linkName: '../../etc/passwd' }],
      'outside the destination',
    ],
    [
      'an absolute symlink target',
      [{ name: 'link', type: '2', linkName: '/etc/passwd' }],
      'outside the destination',
    ],
    [
      'a hard-link target outside',
      [{ name: 'link', type: '1', linkName: '../outside.txt' }],
      'leaves',
    ],
    [
      'a file written through an extracted symlink',
      [
        { name: 'folder', type: '5' },
        { name: 'link', type: '2', linkName: 'folder' },
        { name: 'link/file.txt', type: '0', content: 'x' },
      ],
      'goes through the symlink link',
    ],
  ] as const)('rejects %s and leaves no destination folder', async (_, members, message) => {
    const folder = await scratch()
    const archive = await writeArchive(folder, 'evil.tar.gz', buildTarGz(members))
    const destination = join(folder, 'out')
    await expect(
      unpackTarGz(archive, destination, { stripSingleTopFolder: false }),
    ).rejects.toThrow(message)
    expect(await readdir(folder)).toEqual(['evil.tar.gz'])
  })

  it('rejects a symlink that resolves outside through an earlier symlink, and leaves no destination folder', async () => {
    const folder = await scratch()
    const archive = await writeArchive(
      folder,
      'evil.tar.gz',
      buildTarGz([
        { name: 'a', type: '5' },
        { name: 'a/s', type: '2', linkName: '..' },
        { name: 't', type: '2', linkName: 'a/s/../../x' },
      ]),
    )
    await expect(
      unpackTarGz(archive, join(folder, 'out'), { stripSingleTopFolder: false }),
    ).rejects.toThrow('t links to a/s/../../x, which resolves outside the destination')
    expect(await readdir(folder)).toEqual(['evil.tar.gz'])
  })

  it('rejects a symlink that leaves the single top folder it strips', async () => {
    const folder = await scratch()
    const archive = await writeArchive(
      folder,
      'evil.tar.gz',
      buildTarGz([
        { name: 'top', type: '5' },
        { name: 'top/readme.txt', type: '0', content: 'read me\n' },
        { name: 'top/link', type: '2', linkName: '../outside.txt' },
      ]),
    )
    await expect(
      unpackTarGz(archive, join(folder, 'out'), { stripSingleTopFolder: true }),
    ).rejects.toThrow('top/link links to ../outside.txt, which resolves outside the destination')
    expect(await readdir(folder)).toEqual(['evil.tar.gz'])
  })

  it('replaces an extracted symlink with a later file entry instead of writing through it', async () => {
    const folder = await scratch()
    await writeFile(join(folder, 'outside.txt'), 'untouched\n')
    const archive = await writeArchive(
      folder,
      'replace.tar.gz',
      buildTarGz([
        { name: 'inside.txt', type: '0', content: 'inside\n' },
        { name: 'link', type: '2', linkName: 'inside.txt' },
        { name: 'link', type: '0', content: 'replaced\n' },
      ]),
    )
    const destination = join(folder, 'out')
    await unpackTarGz(archive, destination, { stripSingleTopFolder: false })
    expect((await lstat(join(destination, 'link'))).isFile()).toBe(true)
    expect(await readFile(join(destination, 'inside.txt'), 'utf8')).toBe('inside\n')
    expect(await readFile(join(destination, 'link'), 'utf8')).toBe('replaced\n')
  })

  it('leaves no destination folder when the archive ends early', async () => {
    const folder = await scratch()
    const whole = buildTarGz([{ name: 'a.txt', type: '0', content: 'a'.repeat(2000) }])
    const truncated = gzipSync(gunzipSync(whole).subarray(0, 1024))
    const archive = await writeArchive(folder, 'short.tar.gz', truncated)
    const destination = join(folder, 'out')
    await expect(
      unpackTarGz(archive, destination, { stripSingleTopFolder: false }),
    ).rejects.toThrow('ends in the middle of an entry')
    expect(await readdir(folder)).toEqual(['short.tar.gz'])
  })

  it('lets two unpacks of the same archive at once both succeed, leaving one folder', async () => {
    const folder = await scratch()
    const destination = join(folder, 'out')
    const archive = join(fixtures, 'pax.tar.gz')
    await Promise.all([
      unpackTarGz(archive, destination, { stripSingleTopFolder: true }),
      unpackTarGz(archive, destination, { stripSingleTopFolder: true }),
    ])
    expect(await readdir(folder)).toEqual(['out'])
    await expectTree(destination)
  })
})
