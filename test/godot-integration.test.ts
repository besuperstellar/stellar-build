import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { addonsLinkCommand, addonsSyncCommand, addonsUnlinkCommand } from '../src/addons.ts'
import type { CommandContext } from '../src/command.ts'
import { godotImportCommand, godotRunCommand } from '../src/godot/commands.ts'
import { deriveGodotApi } from '../src/godot-api/dump.ts'
import { parseExtensionApi } from '../src/godot-api/extension-api.ts'
import { readGodotApi } from '../src/godot-api/read-godot-api.ts'
import { writeFakeAws } from './support/fake-aws.ts'

const PACKAGE_ROOT = join(import.meta.dirname, '..')
const PACKAGE_LOCK = join(PACKAGE_ROOT, 'pinned-files.json')

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

describe.runIf(process.env.STELLAR_BUILD_GODOT_TEST === '1')('Godot 4.7.2 headless', () => {
  it('imports the fixture project, then runs it', { timeout: 15 * 60 * 1000 }, async () => {
    const work = await mkdtemp(join(tmpdir(), 'godot-integration-'))
    const projectRoot = join(work, 'project')
    await cp(join(PACKAGE_ROOT, 'test/fixtures/godot-project'), projectRoot, { recursive: true })
    const context: CommandContext = {
      cwd: projectRoot,
      env: process.env,
      homeDirectory: homedir(),
      readStdin: async () => '',
    }
    const lock = (await exists(PACKAGE_LOCK)) ? ['--lock', PACKAGE_LOCK] : []
    const imported = await godotImportCommand(['--version', '4.7.2', ...lock], context)
    expect(imported.problems).toEqual([])
    const ran = await godotRunCommand(
      ['--version', '4.7.2', ...lock, '--expect-line', '[fixture] ok', '--timeout', '120'],
      context,
    )
    expect(ran.problems).toEqual([])
  })
})

describe.runIf(process.env.STELLAR_BUILD_GODOT_TEST === '1')("Godot 4.7.2's API", () => {
  it('derives the folder from the pinned editor, and parses both full dumps', {
    timeout: 15 * 60 * 1000,
  }, async () => {
    const derived = await deriveGodotApi(
      { ...process.env, HOME: process.env.HOME || homedir() },
      { lockPath: PACKAGE_LOCK, version: null },
    )
    if (!derived.ok) throw new Error(derived.problems.join('\n'))
    const sha256 = async (file: string) =>
      createHash('sha256')
        .update(await readFile(join(derived.folder, file)))
        .digest('hex')
    expect(await sha256('extension_api.json')).toBe(
      'd0e4c08c03b165156dabe6bfb6a906baf0069189f62035341230a246c86d6986',
    )
    expect(await sha256('gdextension_interface.json')).toBe(
      '7d8c0a039d9743eb8ebf88681ae0c641d8d3aa5ffca11081745a84da803e09a1',
    )
    const api = await readGodotApi(derived.folder)
    if ('problems' in api) throw new Error(api.problems.join('\n'))
    const hashes = [
      ...api.extensionApi.utility_functions,
      ...api.extensionApi.builtin_classes.flatMap(builtin => builtin.methods ?? []),
      ...api.extensionApi.classes.flatMap(apiClass => apiClass.methods ?? []),
    ]
    expect(hashes).toHaveLength(17_935)
    const text = await readFile(join(derived.folder, 'extension_api.json'), 'utf8')
    const started = performance.now()
    expect('problems' in parseExtensionApi(text)).toBe(false)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

function buildOnePixelPng(): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length, 0)
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(typeAndData), 0)
    return Buffer.concat([length, typeAndData, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const scanline = Buffer.from([0, 255, 128, 64, 255])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(scanline)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function listUidFiles(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true })
  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.uid'))
    .map(entry => join(entry.parentPath, entry.name))
    .sort()
}

describe.runIf(process.env.STELLAR_BUILD_GODOT_TEST === '1')(
  'addons sync, link, upgrade, tsc, and Godot 4.7.2 headless',
  () => {
    it('syncs addons and CAS assets, passes tsc --noEmit, links and upgrades 0.1.0 -> 0.1.1 without stray files or new .uid writes, and runs in Godot 4.7.2', {
      timeout: 15 * 60 * 1000,
    }, async () => {
      const work = await mkdtemp(join(tmpdir(), 'godot-addons-integration-'))
      const projectRoot = join(work, 'project')
      await mkdir(join(projectRoot, 'src'), { recursive: true })

      const pngBytes = buildOnePixelPng()
      const pngSha = createHash('sha256').update(pngBytes).digest('hex')
      const aws = await writeFakeAws(join(work, 'fake-aws'), {
        list: JSON.stringify({
          Contents: [{ Key: `sha256/${pngSha.slice(0, 2)}/${pngSha}` }],
        }),
      })
      await mkdir(join(aws.bucketFolder, `sha256/${pngSha.slice(0, 2)}`), { recursive: true })
      await writeFile(join(aws.bucketFolder, `sha256/${pngSha.slice(0, 2)}/${pngSha}`), pngBytes)

      await writeFile(
        join(projectRoot, 'project.godot'),
        [
          'config_version=5',
          '',
          '[application]',
          '',
          'config/name="example-addons-game"',
          'run/main_scene="res://main.tscn"',
          'config/features=PackedStringArray("4.7")',
          '',
        ].join('\n'),
      )
      await writeFile(
        join(projectRoot, 'main.gd'),
        [
          'extends Node',
          '',
          'const Helper = preload("res://addons/example-addon/helper.gd")',
          '',
          'func _ready() -> void:',
          '\tvar tex := load("res://addons/example-addon/icon.png")',
          '\tif tex != null:',
          '\t\tprint("[addon-sync] v=" + Helper.VERSION)',
          '\tget_tree().quit()',
          '',
        ].join('\n'),
      )
      await writeFile(join(projectRoot, 'main.gd.uid'), 'uid://b1a2b3c4d5e6f\n')
      await writeFile(
        join(projectRoot, 'main.tscn'),
        [
          '[gd_scene format=3 uid="uid://a1a2b3c4d5e6f"]',
          '',
          '[ext_resource type="Script" path="res://main.gd" id="1"]',
          '',
          '[node name="Main" type="Node"]',
          'script = ExtResource("1")',
          '',
        ].join('\n'),
      )
      await writeFile(
        join(projectRoot, 'tsconfig.json'),
        JSON.stringify(
          {
            extends: './.stellar-build/tsconfig.addons.json',
            compilerOptions: {
              target: 'ES2023',
              lib: ['ES2023'],
              module: 'ESNext',
              moduleResolution: 'bundler',
              allowImportingTsExtensions: true,
              noEmit: true,
              strict: true,
              types: [],
            },
            include: ['src/**/*.ts'],
          },
          null,
          2,
        ),
      )
      await writeFile(
        join(projectRoot, 'src/game.ts'),
        [
          'import { Node } from "godot"',
          'import { ADDON_VERSION } from "@example/addon"',
          'export class GameRoot extends Node {',
          '  version: string = ADDON_VERSION',
          '}',
          '',
        ].join('\n'),
      )
      await writeFile(join(projectRoot, 'src/.gdignore'), '')
      await writeFile(
        join(projectRoot, 'package.json'),
        JSON.stringify({
          name: 'example-addons-game',
          version: '0.1.0',
          dependencies: {
            '@example/addon': '0.1.0',
            '@example/types': '0.1.0',
          },
        }),
      )

      const typesPkg = join(
        projectRoot,
        'node_modules/.pnpm/@example+types@0.1.0/node_modules/@example/types',
      )
      await mkdir(join(typesPkg, 'addon/types'), { recursive: true })
      await writeFile(join(typesPkg, 'addon/types/.gdignore'), '')
      await writeFile(
        join(typesPkg, 'addon/types/godot.d.ts'),
        'declare module "godot" { export class Node { name: string } }\n',
      )
      await writeFile(
        join(typesPkg, 'package.json'),
        JSON.stringify({
          name: '@example/types',
          version: '0.1.0',
          godotAddon: {
            folder: 'addons/example-types',
            source: 'addon',
            types: { godot: 'types/godot.d.ts' },
          },
        }),
      )

      const writeInstalledAddonVersion = async (
        version: string,
        withObsolete: boolean,
      ): Promise<string> => {
        const pkgDir = join(
          projectRoot,
          `node_modules/.pnpm/@example+addon@${version}/node_modules/@example/addon`,
        )
        await mkdir(join(pkgDir, 'addon'), { recursive: true })
        await writeFile(
          join(pkgDir, 'addon/helper.gd'),
          `extends RefCounted\nconst VERSION := "${version}"\n`,
        )
        await writeFile(join(pkgDir, 'addon/helper.gd.uid'), 'uid://c1a2b3c4d5e6f\n')
        if (withObsolete) {
          await writeFile(join(pkgDir, 'addon/obsolete.gd'), 'extends RefCounted\n')
          await writeFile(join(pkgDir, 'addon/obsolete.gd.uid'), 'uid://d1a2b3c4d5e6f\n')
        }
        await writeFile(
          join(pkgDir, 'addon/index.ts'),
          `import { Node } from "godot"\nexport const ADDON_VERSION = "${version}"\nexport class AddonNode extends Node {}\n`,
        )
        await writeFile(join(pkgDir, 'addon/index.ts.uid'), 'uid://e1a2b3c4d5e6f\n')
        await writeFile(
          join(pkgDir, 'addon/icon.png.import'),
          [
            '[remap]',
            'importer="texture"',
            'type="CompressedTexture2D"',
            'uid="uid://f1a2b3c4d5e6f"',
            '',
            '[deps]',
            'source_file="res://addons/example-addon/icon.png"',
            '',
          ].join('\n'),
        )
        await writeFile(
          join(pkgDir, 'addon/assets.lock.json'),
          JSON.stringify({
            store: 's3://example-assets-cas/sha256',
            patterns: ['*.png'],
            files: { 'icon.png': { sha256: pngSha, size: pngBytes.length } },
          }),
        )
        await writeFile(
          join(pkgDir, 'package.json'),
          JSON.stringify({
            name: '@example/addon',
            version,
            godotAddon: {
              folder: 'addons/example-addon',
              source: 'addon',
              imports: { '@example/addon': 'res://addons/example-addon/index.ts' },
            },
          }),
        )
        return pkgDir
      }

      const v010Dir = await writeInstalledAddonVersion('0.1.0', true)
      await mkdir(join(projectRoot, 'node_modules/@example'), { recursive: true })
      await symlink(typesPkg, join(projectRoot, 'node_modules/@example/types'), 'dir')
      await symlink(v010Dir, join(projectRoot, 'node_modules/@example/addon'), 'dir')

      const context: CommandContext = {
        cwd: projectRoot,
        env: {
          ...process.env,
          PATH: `${aws.binFolder}${delimiter}${process.env.PATH ?? ''}`,
          STELLAR_BUILD_CACHE: join(work, 'cache'),
        },
        homeDirectory: homedir(),
        readStdin: async () => '',
      }
      const lock = (await exists(PACKAGE_LOCK)) ? ['--lock', PACKAGE_LOCK] : []

      // 1. Initial `addons sync` (`0.1.0`) + `tsc --noEmit` + Godot 4.7.2 import & run.
      const firstSync = await addonsSyncCommand([], context)
      expect(firstSync.problems).toEqual([])
      expect((await readdir(join(projectRoot, 'addons/example-addon'))).sort()).toContain(
        'obsolete.gd',
      )
      expect((await readdir(join(projectRoot, 'addons/example-addon'))).sort()).toContain(
        'icon.png',
      )

      execFileSync(
        join(PACKAGE_ROOT, 'node_modules/.bin/tsc'),
        ['-p', join(projectRoot, 'tsconfig.json')],
        { stdio: 'pipe' },
      )

      const storeImportBefore = await readFile(join(v010Dir, 'addon/icon.png.import'), 'utf8')
      const uidsBeforeFirstImport = await listUidFiles(join(projectRoot, 'addons/example-addon'))
      expect((await godotImportCommand(['--version', '4.7.2', ...lock], context)).problems).toEqual(
        [],
      )
      expect(await listUidFiles(join(projectRoot, 'addons/example-addon'))).toEqual(
        uidsBeforeFirstImport,
      )
      // Godot rewrites `addons/example-addon/icon.png.import` with `path="res://.godot/imported/..."`,
      // while `node_modules/` stays untouched because `addons sync` copies rather than symlinking.
      expect(await readFile(join(v010Dir, 'addon/icon.png.import'), 'utf8')).toBe(storeImportBefore)
      const importedIconSidecar = await readFile(
        join(projectRoot, 'addons/example-addon/icon.png.import'),
        'utf8',
      )
      expect(importedIconSidecar).toContain('path="res://.godot/imported/')
      expect(
        (
          await godotRunCommand(
            [
              '--version',
              '4.7.2',
              ...lock,
              '--expect-line',
              '[addon-sync] v=0.1.0',
              '--timeout',
              '120',
            ],
            context,
          )
        ).problems,
      ).toEqual([])

      // 2. `addons link` to a local checkout, verify symlink & Godot run, then `addons unlink --all`.
      const localCheckout = join(work, 'local-addon-checkout')
      await cp(v010Dir, localCheckout, { recursive: true })
      await rm(join(localCheckout, 'addon/obsolete.gd'))
      await rm(join(localCheckout, 'addon/obsolete.gd.uid'))
      await writeFile(join(localCheckout, 'addon/icon.png'), pngBytes)
      await writeFile(join(localCheckout, 'addon/icon.png.import'), importedIconSidecar)
      await writeFile(
        join(localCheckout, 'addon/helper.gd'),
        'extends RefCounted\nconst VERSION := "0.1.0-linked"\n',
      )

      expect((await addonsLinkCommand([localCheckout], context)).problems).toEqual([])
      expect((await lstat(join(projectRoot, 'addons/example-addon'))).isSymbolicLink()).toBe(true)
      expect(
        (
          await godotRunCommand(
            [
              '--version',
              '4.7.2',
              ...lock,
              '--expect-line',
              '[addon-sync] v=0.1.0-linked',
              '--timeout',
              '120',
            ],
            context,
          )
        ).problems,
      ).toEqual([])
      expect((await addonsUnlinkCommand(['--all'], context)).problems).toEqual([])

      // 3. Upgrade `0.1.0` -> `0.1.1` (removing `obsolete.gd`), re-sync, verify deleted files disappear and zero new `.uid` writes.
      const v011Dir = await writeInstalledAddonVersion('0.1.1', false)
      await rm(join(projectRoot, 'node_modules/@example/addon'))
      await symlink(v011Dir, join(projectRoot, 'node_modules/@example/addon'), 'dir')
      await writeFile(
        join(projectRoot, 'package.json'),
        JSON.stringify({
          name: 'example-addons-game',
          version: '0.1.0',
          dependencies: {
            '@example/addon': '0.1.1',
            '@example/types': '0.1.0',
          },
        }),
      )

      const upgradedSync = await addonsSyncCommand([], context)
      expect(upgradedSync.problems).toEqual([])
      const upgradedFiles = (await readdir(join(projectRoot, 'addons/example-addon'))).sort()
      expect(upgradedFiles).not.toContain('obsolete.gd')
      expect(upgradedFiles).not.toContain('obsolete.gd.uid')
      expect(upgradedFiles).toContain('icon.png')

      execFileSync(
        join(PACKAGE_ROOT, 'node_modules/.bin/tsc'),
        ['-p', join(projectRoot, 'tsconfig.json')],
        { stdio: 'pipe' },
      )

      const uidsBeforeUpgradeImport = await listUidFiles(join(projectRoot, 'addons/example-addon'))
      expect((await godotImportCommand(['--version', '4.7.2', ...lock], context)).problems).toEqual(
        [],
      )
      expect(await listUidFiles(join(projectRoot, 'addons/example-addon'))).toEqual(
        uidsBeforeUpgradeImport,
      )
      expect(
        (
          await godotRunCommand(
            [
              '--version',
              '4.7.2',
              ...lock,
              '--expect-line',
              '[addon-sync] v=0.1.1',
              '--timeout',
              '120',
            ],
            context,
          )
        ).problems,
      ).toEqual([])
    })
  },
)
