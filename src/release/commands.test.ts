import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fileSource } from '../archives/random-access-source.ts'
import { readZipEntries } from '../archives/zip-reader.ts'
import type { CommandContext } from '../command.ts'
import { sha256File } from '../sha256-file.ts'
import { releaseZipCommand } from './commands.ts'

async function scratch(): Promise<{ work: string; context: CommandContext }> {
  const work = await mkdtemp(join(tmpdir(), 'release-'))
  return {
    work,
    context: { cwd: work, env: {}, homeDirectory: work, readStdin: async () => '' },
  }
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), content)
  }
}

const GDEXTENSION = `[configuration]
entry_symbol = "example_init"
compatibility_minimum = "4.7"

[libraries]
macos = "bin/libexample.macos.dylib"
linux.x86_64 = "bin/libexample.linux.so"
android.arm64 = "bin/android/libexample.so"
`

describe('releaseZipCommand', () => {
  it('writes the same zip twice, with every file under the folder, and SHA256SUMS', async () => {
    const { work, context } = await scratch()
    await writeTree(join(work, 'macos'), {
      'example.gdextension': GDEXTENSION,
      'bin/libexample.macos.dylib': 'macos',
    })
    await writeTree(join(work, 'linux'), {
      'example.gdextension': GDEXTENSION,
      'bin/libexample.linux.so': 'linux',
      'bin/android/libexample.so': 'android',
    })
    await chmod(join(work, 'linux/bin/libexample.linux.so'), 0o755)
    const args = [
      '--from',
      'macos',
      '--from',
      'linux',
      '--folder',
      'addons/example',
      '--out',
      'dist/example.zip',
      '--gdextension',
      'example.gdextension',
    ]
    const first = await releaseZipCommand(args, context)
    expect(first.problems).toEqual([])
    const firstBytes = await readFile(join(work, 'dist/example.zip'))
    expect(await releaseZipCommand(args, context)).toMatchObject({ problems: [] })
    expect(await readFile(join(work, 'dist/example.zip'))).toEqual(firstBytes)
    const entries = await readZipEntries(await fileSource(join(work, 'dist/example.zip')))
    expect(entries.map(entry => [entry.name, entry.unixMode])).toEqual([
      ['addons/example/bin/android/libexample.so', 0o100644],
      ['addons/example/bin/libexample.linux.so', 0o100755],
      ['addons/example/bin/libexample.macos.dylib', 0o100644],
      ['addons/example/example.gdextension', 0o100644],
    ])
    const sha256 = await sha256File(join(work, 'dist/example.zip'))
    expect(await readFile(join(work, 'dist/SHA256SUMS'), 'utf8')).toBe(`${sha256}  example.zip\n`)
    expect(first.output[0]).toBe(`${sha256}  dist/example.zip (4 files)`)
  })

  it('lists every missing library and every differing path at once, writing nothing', async () => {
    const { work, context } = await scratch()
    await writeTree(join(work, 'a'), { 'example.gdextension': GDEXTENSION, 'shared.txt': 'a' })
    await writeTree(join(work, 'b'), { 'shared.txt': 'b' })
    const result = await releaseZipCommand(
      [
        '--from',
        'a',
        '--from',
        'b',
        '--folder',
        'addons/example',
        '--out',
        'example.zip',
        '--gdextension',
        'example.gdextension',
      ],
      context,
    )
    expect(result).toEqual({
      problems: [
        `shared.txt: its bytes differ between ${join(work, 'a')}, ${join(work, 'b')}`,
        'example.gdextension names bin/libexample.macos.dylib, which no tree holds',
        'example.gdextension names bin/libexample.linux.so, which no tree holds',
        'example.gdextension names bin/android/libexample.so, which no tree holds',
      ],
      output: [],
      usageError: false,
    })
    await expect(readFile(join(work, 'example.zip'))).rejects.toThrow()
  })

  it('needs --from, --folder and --out', async () => {
    const { context } = await scratch()
    expect(await releaseZipCommand(['--folder', 'a', '--out', 'x.zip'], context)).toMatchObject({
      problems: ['give --from <tree>'],
      usageError: true,
    })
    expect(
      await releaseZipCommand(['--from', 'a', '--folder', '../a', '--out', 'x.zip'], context),
    ).toMatchObject({ usageError: true })
  })

  it('prints its usage with --help', async () => {
    const { context } = await scratch()
    const result = await releaseZipCommand(['--help'], context)
    expect(result.output[0]).toMatch(/^Usage: stellar-build release zip /)
  })
})
