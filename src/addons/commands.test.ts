import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeFakeAws } from '../../test/support/fake-aws.ts'
import {
  addonsLinkCommand,
  addonsPackCommand,
  addonsSyncCommand,
  addonsUnlinkCommand,
  GIT_LFS_POINTER_PREFIX,
} from '../addons.ts'
import { unpackTarGz } from '../archives/unpack.ts'
import type { CommandContext } from '../command.ts'

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

async function listTarEntries(tarballPath: string, scratchDir: string): Promise<string[]> {
  const unpackedDir = join(scratchDir, 'unpacked-tgz')
  await unpackTarGz(tarballPath, unpackedDir, { stripSingleTopFolder: false })
  const found: string[] = []
  for (const entry of await readdir(unpackedDir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      found.push(relative(unpackedDir, join(entry.parentPath, entry.name)).split(sep).join('/'))
    }
  }
  return found.sort()
}

describe('addons sync, link, unlink, and pack commands', () => {
  it('syncs transitive addons and CAS assets, writes .gdignore, extension_list.cfg, project.godot, and supports workspace link and unlink', async () => {
    const work = await mkdtemp(join(tmpdir(), 'addons-commands-'))
    const projectDir = join(work, 'example-game')
    await mkdir(projectDir, { recursive: true })

    await writeFile(
      join(projectDir, 'project.godot'),
      ['config_version=5', '', '[application]', '', 'config/name="example-game"', ''].join('\n'),
    )
    await writeFile(
      join(projectDir, 'package.json'),
      JSON.stringify({
        name: 'example-game',
        version: '0.1.0',
        dependencies: {
          '@example/kit': '0.1.0',
          '@example/core-a': '0.1.0',
        },
      }),
    )

    const modelBytes = 'glb-binary-bytes'
    const modelSha = sha256Hex(modelBytes)
    const aws = await writeFakeAws(join(work, 'fake-aws'), {
      list: JSON.stringify({
        Contents: [{ Key: `sha256/${modelSha.slice(0, 2)}/${modelSha}` }],
      }),
    })
    await mkdir(join(aws.bucketFolder, `sha256/${modelSha.slice(0, 2)}`), { recursive: true })
    await writeFile(
      join(aws.bucketFolder, `sha256/${modelSha.slice(0, 2)}/${modelSha}`),
      modelBytes,
    )

    // Place malformed JSON at node_modules/decoy/assets.lock.json so crawling node_modules/ fails.
    const kitPkg = join(
      projectDir,
      'node_modules/.pnpm/@example+kit@0.1.0/node_modules/@example/kit',
    )
    const coreAPkg = join(
      projectDir,
      'node_modules/.pnpm/@example+core-a@0.1.0/node_modules/@example/core-a',
    )
    const nativePkg = join(
      projectDir,
      'node_modules/.pnpm/@example+native@0.1.0/node_modules/@example/native',
    )
    const decoyPkg = join(projectDir, 'node_modules/decoy')

    await mkdir(join(kitPkg, 'addon/cast'), { recursive: true })
    await mkdir(join(coreAPkg, 'src'), { recursive: true })
    await mkdir(join(nativePkg, 'addon/bin'), { recursive: true })
    await mkdir(decoyPkg, { recursive: true })

    await writeFile(join(decoyPkg, 'assets.lock.json'), 'NOT VALID JSON - MUST NEVER BE SCANNED')

    await writeFile(join(kitPkg, 'addon/index.ts'), 'export const KIT = "0.1.0"\n')
    await writeFile(join(kitPkg, 'addon/index.test.ts'), 'throw new Error("stripped")\n')
    await writeFile(
      join(kitPkg, 'addon/assets.lock.json'),
      JSON.stringify({
        store: 's3://example-assets-cas/sha256',
        patterns: ['cast/**/*.glb'],
        files: { 'cast/prop.glb': { sha256: modelSha, size: modelBytes.length } },
      }),
    )
    await writeFile(
      join(kitPkg, 'package.json'),
      JSON.stringify({
        name: '@example/kit',
        version: '0.1.0',
        dependencies: { '@example/native': '0.1.0' },
        godotAddon: {
          folder: 'addons/example-kit',
          source: 'addon',
          evaluateAtStart: ['res://addons/example-kit/'],
          imports: { '@example/kit': 'res://addons/example-kit/index.ts' },
        },
      }),
    )

    await writeFile(join(coreAPkg, 'src/index.ts'), 'export const CORE_A = "installed"\n')
    await writeFile(
      join(coreAPkg, 'package.json'),
      JSON.stringify({
        name: '@example/core-a',
        version: '0.1.0',
        godotAddon: {
          folder: 'addons/example-core/core-a',
          source: 'src',
          imports: { '@example/core-a': 'res://addons/example-core/core-a/index.ts' },
        },
      }),
    )

    await writeFile(
      join(nativePkg, 'addon/example.gdextension'),
      '[configuration]\nentry_symbol = "example_init"\ncompatibility_minimum = "4.7"\n[libraries]\nmacos.arm64 = "bin/libexample.dylib"\n',
    )
    await writeFile(join(nativePkg, 'addon/bin/libexample.dylib'), 'fake-dylib')
    await writeFile(
      join(nativePkg, 'package.json'),
      JSON.stringify({
        name: '@example/native',
        version: '0.1.0',
        godotAddon: {
          folder: 'addons/example-native',
          source: 'addon',
          gdextension: 'example.gdextension',
        },
      }),
    )

    await mkdir(join(projectDir, 'node_modules/@example'), { recursive: true })
    await symlink(kitPkg, join(projectDir, 'node_modules/@example/kit'), 'dir')
    await symlink(coreAPkg, join(projectDir, 'node_modules/@example/core-a'), 'dir')
    await symlink(
      nativePkg,
      join(projectDir, 'node_modules/.pnpm/@example+kit@0.1.0/node_modules/@example/native'),
      'dir',
    )

    const context: CommandContext = {
      cwd: projectDir,
      env: {
        ...process.env,
        PATH: `${aws.binFolder}${delimiter}${process.env.PATH ?? ''}`,
        STELLAR_BUILD_CACHE: join(work, 'cache'),
      },
      homeDirectory: work,
      readStdin: async () => '',
    }

    const synced = await addonsSyncCommand([], context)
    expect(synced.problems).toEqual([])

    expect(await readFile(join(projectDir, 'addons/example-kit/index.ts'), 'utf8')).toBe(
      'export const KIT = "0.1.0"\n',
    )
    expect(await readdir(join(projectDir, 'addons/example-kit'))).not.toContain('index.test.ts')
    expect(await readFile(join(projectDir, 'addons/example-kit/cast/prop.glb'), 'utf8')).toBe(
      modelBytes,
    )
    expect((await lstat(join(projectDir, 'node_modules/.gdignore'))).isFile()).toBe(true)
    expect(await readFile(join(projectDir, '.godot/extension_list.cfg'), 'utf8')).toBe(
      'res://addons/example-native/example.gdextension\n',
    )

    const checkClean = await addonsSyncCommand(['--check'], context)
    expect(checkClean.problems).toEqual([])

    const workspaceCheckout = join(work, 'example-core-workspace')
    await mkdir(join(workspaceCheckout, 'core/core-a/src'), { recursive: true })
    await mkdir(join(workspaceCheckout, 'core/core-unused/src'), { recursive: true })
    await writeFile(
      join(workspaceCheckout, 'core/core-a/src/index.ts'),
      'export const CORE_A = "live-linked"\n',
    )
    await writeFile(
      join(workspaceCheckout, 'core/core-a/src/extra.ts'),
      'export const EXTRA = true\n',
    )
    await writeFile(
      join(workspaceCheckout, 'core/core-a/package.json'),
      JSON.stringify({
        name: '@example/core-a',
        version: '0.0.0',
        godotAddon: {
          folder: 'addons/example-core/core-a',
          source: 'src',
          imports: {
            '@example/core-a': 'res://addons/example-core/core-a/index.ts',
            '@example/core-a/extra': 'res://addons/example-core/core-a/extra.ts',
          },
        },
      }),
    )
    await writeFile(join(workspaceCheckout, 'core/core-unused/src/index.ts'), 'export {}\n')
    await writeFile(
      join(workspaceCheckout, 'core/core-unused/package.json'),
      JSON.stringify({
        name: '@example/core-unused',
        version: '0.0.0',
        godotAddon: {
          folder: 'addons/example-core/core-unused',
          source: 'src',
        },
      }),
    )

    const linked = await addonsLinkCommand([workspaceCheckout], context)
    expect(linked.problems).toEqual([])
    expect((await lstat(join(projectDir, 'addons/example-core/core-a'))).isSymbolicLink()).toBe(
      true,
    )
    expect(await readdir(join(projectDir, 'addons/example-core'))).toEqual(['core-a'])
    expect(await readFile(join(projectDir, 'project.godot'), 'utf8')).toContain(
      '"@example/core-a/extra": "res://addons/example-core/core-a/extra.ts"',
    )

    const checkWhileLinked = await addonsSyncCommand(['--check'], context)
    expect(checkWhileLinked.problems[0]).toContain('has an active local link')

    const unlinked = await addonsUnlinkCommand(['--all'], context)
    expect(unlinked.problems).toEqual([])
    expect((await lstat(join(projectDir, 'addons/example-core/core-a'))).isSymbolicLink()).toBe(
      false,
    )
    expect(await readFile(join(projectDir, 'addons/example-core/core-a/index.ts'), 'utf8')).toBe(
      'export const CORE_A = "installed"\n',
    )
    expect((await addonsSyncCommand(['--check'], context)).problems).toEqual([])
  })

  it('checks, stages, and packs an addon tarball while stripping tests, fixtures, and locked binaries and rejecting LFS pointers', async () => {
    const work = await mkdtemp(join(tmpdir(), 'addons-pack-'))
    const pkgDir = join(work, 'pkg')
    await mkdir(join(pkgDir, 'dist'), { recursive: true })
    await mkdir(join(pkgDir, 'src/__fixtures__'), { recursive: true })
    await mkdir(join(pkgDir, 'src/cast'), { recursive: true })

    await writeFile(join(pkgDir, 'README.md'), '# Example Addon\n')
    await writeFile(join(pkgDir, 'dist/index.js'), 'export const x = 1\n')
    await writeFile(join(pkgDir, 'src/index.ts'), 'export const x: number = 1\n')
    await writeFile(join(pkgDir, 'src/index.test.ts'), 'test()\n')
    await writeFile(join(pkgDir, 'src/vitest.config.ts'), 'export default {}\n')
    await writeFile(join(pkgDir, 'src/__fixtures__/sample.ts'), 'export const f = 1\n')
    await writeFile(join(pkgDir, 'src/cast/hero.glb'), 'large-binary-bytes')
    await writeFile(
      join(pkgDir, 'src/cast/hero.glb.import'),
      '[deps]\nsource_file="res://addons/example/cast/hero.glb"\n',
    )
    await writeFile(
      join(pkgDir, 'src/assets.lock.json'),
      JSON.stringify({
        store: 's3://example-assets-cas/sha256',
        patterns: ['cast/**/*.glb'],
        files: {
          'cast/hero.glb': {
            sha256: sha256Hex('large-binary-bytes'),
            size: 'large-binary-bytes'.length,
          },
        },
      }),
    )
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@example/dual-pkg',
        version: '0.1.0',
        files: ['dist', 'src'],
        godotAddon: {
          folder: 'addons/example',
          source: 'src',
          imports: { '@example/dual-pkg': 'res://addons/example/index.ts' },
        },
      }),
    )

    const context: CommandContext = {
      cwd: pkgDir,
      env: process.env,
      homeDirectory: work,
      readStdin: async () => '',
    }

    const checked = await addonsPackCommand(['--check'], context)
    expect(checked.problems).toEqual([])

    const outDir = join(work, 'packed-out')
    const packed = await addonsPackCommand(['--pack-destination', outDir], context)
    expect(packed.problems).toEqual([])
    const [tarball] = (await readdir(outDir)).filter(name => name.endsWith('.tgz'))
    expect(tarball).toBe('example-dual-pkg-0.1.0.tgz')
    const entries = await listTarEntries(join(outDir, tarball ?? ''), work)
    expect(entries).toEqual([
      'package/README.md',
      'package/dist/index.js',
      'package/package.json',
      'package/src/assets.lock.json',
      'package/src/cast/hero.glb.import',
      'package/src/index.ts',
    ])

    await writeFile(
      join(pkgDir, 'src/lfs-leaked.bin'),
      `${GIT_LFS_POINTER_PREFIX}\noid sha256:${'e'.repeat(64)}\nsize 999\n`,
    )
    const lfsFailed = await addonsPackCommand(['--check'], context)
    expect(lfsFailed.problems).toEqual([
      "lfs-leaked.bin is a Git LFS pointer, not the file's bytes",
    ])
  })
})
