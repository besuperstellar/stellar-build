import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  addonsTsconfigFromAddons,
  installedAddonsFromDependencyGraph,
  planAddonSync,
  type ResolvedAddonPackage,
  updatedProjectGodotFromAddons,
} from '../addons.ts'

const PACKAGE_ROOT = join(import.meta.dirname, '../..')

function makeResolvedAddon(overrides: {
  name: string
  version?: string
  integrity?: string
  packageDir?: string
  dependencyChain?: readonly string[]
  folder: string
  source?: string
  imports?: Record<string, string>
  editorPlugins?: readonly string[]
  evaluateAtStart?: readonly string[]
  exclude?: readonly string[]
  types?: { godot?: string; godotEditor?: string; godotWorker?: string }
}): ResolvedAddonPackage {
  return {
    name: overrides.name,
    version: overrides.version ?? '1.0.0',
    integrity: overrides.integrity ?? `sha256-${overrides.name}-${overrides.version ?? '1.0.0'}`,
    packageDir: overrides.packageDir ?? `/packages/${overrides.name}`,
    dependencyChain: overrides.dependencyChain ?? ['example-game', overrides.name],
    addon: {
      folder: overrides.folder,
      source: overrides.source ?? 'addon',
      ...(overrides.imports === undefined ? {} : { imports: overrides.imports }),
      ...(overrides.editorPlugins === undefined ? {} : { editorPlugins: overrides.editorPlugins }),
      ...(overrides.evaluateAtStart === undefined
        ? {}
        : { evaluateAtStart: overrides.evaluateAtStart }),
      ...(overrides.exclude === undefined ? {} : { exclude: overrides.exclude }),
      ...(overrides.types === undefined ? {} : { types: overrides.types }),
    },
  }
}

describe('installedAddonsFromDependencyGraph', () => {
  it('discovers direct and transitive non-hoisted pnpm packages even with restrictive exports, and deduplicates diamond dependencies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pnpm-graph-'))
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'example-game',
        version: '0.1.0',
        dependencies: {
          '@example/kit': '0.1.0',
          '@example/audio': '0.1.0',
        },
        devDependencies: {
          '@example/typescript': '0.2.0',
          'uninstalled-optional-dev-tool': '1.0.0',
        },
      }),
    )

    // Create pnpm's `.pnpm/<pkg>/node_modules/<scope>/<name>` layout where transitive `@example/vendor`
    // is NOT hoisted to top-level `node_modules/` and defines restrictive `"exports"` without `./package.json`.
    const kitStore = join(root, 'node_modules/.pnpm/@example+kit@0.1.0/node_modules/@example/kit')
    const audioStore = join(
      root,
      'node_modules/.pnpm/@example+audio@0.1.0/node_modules/@example/audio',
    )
    const vendorStore = join(
      root,
      'node_modules/.pnpm/@example+vendor@0.1.0/node_modules/@example/vendor',
    )
    const tsStore = join(
      root,
      'node_modules/.pnpm/@example+typescript@0.2.0/node_modules/@example/typescript',
    )

    for (const folder of [
      join(kitStore, 'src'),
      join(audioStore, 'addon'),
      join(vendorStore, 'godot'),
      join(tsStore, 'addon/types'),
    ]) {
      await mkdir(folder, { recursive: true })
    }

    await writeFile(join(kitStore, 'src/index.ts'), 'export const kit = 1\n')
    await writeFile(
      join(kitStore, 'package.json'),
      JSON.stringify({
        name: '@example/kit',
        version: '0.1.0',
        exports: { '.': './dist/index.js' },
        dependencies: { '@example/vendor': '0.1.0' },
        godotAddon: {
          folder: 'addons/example-kit',
          source: 'src',
          imports: { '@example/kit': 'res://addons/example-kit/index.ts' },
        },
      }),
    )

    await writeFile(join(audioStore, 'addon/index.ts'), 'export const audio = 1\n')
    await writeFile(
      join(audioStore, 'package.json'),
      JSON.stringify({
        name: '@example/audio',
        version: '0.1.0',
        dependencies: { '@example/vendor': '0.1.0' },
        godotAddon: {
          folder: 'addons/example-audio',
          source: 'addon',
          imports: { '@example/audio': 'res://addons/example-audio/index.ts' },
        },
      }),
    )

    await writeFile(join(vendorStore, 'godot/zod.ts'), 'export const z = {}\n')
    await writeFile(
      join(vendorStore, 'package.json'),
      JSON.stringify({
        name: '@example/vendor',
        version: '0.1.0',
        exports: { '.': './dist/index.js' },
        godotAddon: {
          folder: 'addons/example-core/vendor',
          source: 'godot',
          imports: { zod: 'res://addons/example-core/vendor/zod.ts' },
        },
      }),
    )

    await writeFile(join(tsStore, 'addon/types/godot.d.ts'), 'declare module "godot" {}\n')
    await writeFile(
      join(tsStore, 'package.json'),
      JSON.stringify({
        name: '@example/typescript',
        version: '0.2.0',
        godotAddon: {
          folder: 'addons/typescript',
          source: 'addon',
          types: { godot: 'types/godot.d.ts' },
        },
      }),
    )

    // Wire top-level symlinks ONLY for direct dependencies, and `.pnpm/.../node_modules/` symlinks for transitive `@example/vendor`.
    await mkdir(join(root, 'node_modules/@example'), { recursive: true })
    await symlink(kitStore, join(root, 'node_modules/@example/kit'), 'dir')
    await symlink(audioStore, join(root, 'node_modules/@example/audio'), 'dir')
    await symlink(tsStore, join(root, 'node_modules/@example/typescript'), 'dir')
    await symlink(
      vendorStore,
      join(root, 'node_modules/.pnpm/@example+kit@0.1.0/node_modules/@example/vendor'),
      'dir',
    )
    await symlink(
      vendorStore,
      join(root, 'node_modules/.pnpm/@example+audio@0.1.0/node_modules/@example/vendor'),
      'dir',
    )

    const result = installedAddonsFromDependencyGraph(root)
    expect(result.problems).toEqual([])
    expect(
      result.addons.map(item => `${item.name}@${item.version}:${item.addon.folder}`).sort(),
    ).toEqual([
      '@example/audio@0.1.0:addons/example-audio',
      '@example/kit@0.1.0:addons/example-kit',
      '@example/typescript@0.2.0:addons/typescript',
      '@example/vendor@0.1.0:addons/example-core/vendor',
    ])
    const vendor = result.addons.find(item => item.name === '@example/vendor')
    expect(vendor?.dependencyChain).toEqual(['example-game', '@example/audio', '@example/vendor'])
  })
})

describe('planAddonSync', () => {
  it('fails when two resolved packages claim the same addon.folder with different versions, reporting both dependency chains', () => {
    const v1 = makeResolvedAddon({
      name: '@example/shared',
      version: '1.0.0',
      folder: 'addons/shared',
      dependencyChain: ['example-game', '@example/left', '@example/shared'],
    })
    const v2 = makeResolvedAddon({
      name: '@example/shared',
      version: '2.0.0',
      folder: 'addons/shared',
      dependencyChain: ['example-game', '@example/right', '@example/shared'],
    })

    const plan = planAddonSync({
      resolvedAddons: [v1, v2],
      authoredFolders: new Set(),
      previousState: null,
      activeLinks: new Map(),
      projectGodotText: 'config_version=5\n',
      checkOnly: false,
    })

    expect(plan.problems).toEqual([
      'addons/shared is claimed by both @example/shared@1.0.0 (example-game -> @example/left -> @example/shared) and @example/shared@2.0.0 (example-game -> @example/right -> @example/shared)',
    ])
  })

  it('fails when two resolved packages declare conflicting targets for the same [typescript] imports key', () => {
    const first = makeResolvedAddon({
      name: '@example/one',
      folder: 'addons/one',
      imports: { '@example/common': 'res://addons/one/common.ts' },
    })
    const second = makeResolvedAddon({
      name: '@example/two',
      folder: 'addons/two',
      imports: { '@example/common': 'res://addons/two/common.ts' },
    })

    const plan = planAddonSync({
      resolvedAddons: [first, second],
      authoredFolders: new Set(),
      previousState: null,
      activeLinks: new Map(),
      projectGodotText: 'config_version=5\n',
      checkOnly: false,
    })

    expect(plan.problems).toEqual([
      '[typescript] imports key "@example/common" conflicts between @example/one@1.0.0 (res://addons/one/common.ts) and @example/two@1.0.0 (res://addons/two/common.ts)',
    ])
  })

  it('skips unchanged (version, integrity) entries, copies changed ones, removes uninstalled managed addons, and preserves authoredFolders including self-authored root godotAddon', () => {
    const unchanged = makeResolvedAddon({
      name: '@example/unchanged',
      version: '1.0.0',
      integrity: 'sha256-same',
      folder: 'addons/unchanged',
    })
    const upgraded = makeResolvedAddon({
      name: '@example/upgraded',
      version: '1.1.0',
      integrity: 'sha256-new',
      packageDir: '/packages/upgraded',
      folder: 'addons/upgraded',
      source: 'addon',
    })
    const selfAuthoredRoot = makeResolvedAddon({
      name: '@example/my-kit',
      version: '0.0.0',
      packageDir: '/workspace/my-kit',
      folder: 'addons/my-kit',
      source: 'addons/my-kit',
      evaluateAtStart: ['res://addons/my-kit/'],
      imports: { '@example/my-kit': 'res://addons/my-kit/index.ts' },
    })

    const plan = planAddonSync({
      resolvedAddons: [unchanged, upgraded, selfAuthoredRoot],
      authoredFolders: new Set(['addons/my-kit', 'addons/local-scratch']),
      previousState: {
        managed: {
          'addons/unchanged': {
            packageName: '@example/unchanged',
            version: '1.0.0',
            integrity: 'sha256-same',
          },
          'addons/upgraded': {
            packageName: '@example/upgraded',
            version: '1.0.0',
            integrity: 'sha256-old',
          },
          'addons/removed-pkg': {
            packageName: '@example/removed-pkg',
            version: '0.5.0',
            integrity: 'sha256-gone',
          },
        },
      },
      activeLinks: new Map(),
      projectGodotText: 'config_version=5\n',
      checkOnly: false,
    })

    expect(plan.problems).toEqual([])
    expect(plan.actions).toEqual([
      {
        kind: 'skip',
        folder: 'addons/unchanged',
        packageName: '@example/unchanged',
        version: '1.0.0',
      },
      {
        kind: 'copy',
        folder: 'addons/upgraded',
        sourceDir: '/packages/upgraded/addon',
        packageName: '@example/upgraded',
        version: '1.1.0',
        integrity: 'sha256-new',
      },
      { kind: 'remove', folder: 'addons/removed-pkg' },
    ])
    // Self-authored root addon's imports and evaluateAtStart still populate project.godot and tsconfig.addons.json.
    expect(plan.nextProjectGodotText).toContain('"@example/my-kit": "res://addons/my-kit/index.ts"')
    expect(plan.nextProjectGodotText).toContain(
      'modules/evaluate_at_start=PackedStringArray("res://addons/my-kit/")',
    )
    expect(plan.tsconfigAddonsJson).toContain('"@example/my-kit"')
    expect(JSON.parse(plan.nextStateJson)).toEqual({
      managed: {
        'addons/unchanged': {
          packageName: '@example/unchanged',
          version: '1.0.0',
          integrity: 'sha256-same',
        },
        'addons/upgraded': {
          packageName: '@example/upgraded',
          version: '1.1.0',
          integrity: 'sha256-new',
        },
      },
    })
  })

  it('reports problems in checkOnly mode on active local links, out-of-date addons, and stale project.godot', () => {
    const addon = makeResolvedAddon({
      name: '@example/plugin',
      version: '1.0.0',
      integrity: 'sha256-1',
      folder: 'addons/plugin',
      imports: { '@example/plugin': 'res://addons/plugin/index.ts' },
    })

    const linkedCheck = planAddonSync({
      resolvedAddons: [addon],
      authoredFolders: new Set(),
      previousState: {
        managed: {
          'addons/plugin': {
            packageName: '@example/plugin',
            version: '1.0.0',
            integrity: 'sha256-1',
            linkedTarget: '/dev/plugin/addon',
          },
        },
      },
      activeLinks: new Map([['addons/plugin', '/dev/plugin/addon']]),
      projectGodotText: 'config_version=5\n',
      checkOnly: true,
    })

    expect(linkedCheck.problems).toEqual([
      'addons/plugin has an active local link to /dev/plugin/addon; run stellar-build addons unlink --all',
      'project.godot differs from installed addons; run stellar-build addons sync',
    ])
  })
})

describe('updatedProjectGodotFromAddons and addonsTsconfigFromAddons', () => {
  it('updates [editor_plugins] and [typescript] deterministically and idempotently while preserving comments and non-addon entries', () => {
    const initial = [
      '; Example project',
      '',
      'config_version=5',
      '',
      '[application]',
      '',
      'config/name="example-game"',
      '',
      '[editor_plugins]',
      '',
      '; Keep project-local plugin while replacing stale res://addons/ plugins.',
      'enabled=PackedStringArray("res://addons/stale-plugin/plugin.cfg", "res://tools/local-inspector/plugin.cfg")',
      '',
      '[typescript]',
      '',
      'imports={',
      '"@example/stale": "res://addons/stale-plugin/index.ts",',
      '"@game/local": "res://src/local.ts"',
      '}',
      'modules/evaluate_at_start=PackedStringArray("res://addons/stale-plugin/", "res://src/boot/")',
      'modules/exclude=PackedStringArray("**/node_modules/")',
      'prelude="res://src/prelude.ts"',
      '',
    ].join('\n')

    const addons = [
      makeResolvedAddon({
        name: '@example/hands',
        folder: 'addons/hands',
        editorPlugins: ['res://addons/hands/plugin.cfg'],
        imports: { '@example/hands': 'res://addons/hands/index.ts' },
      }),
      makeResolvedAddon({
        name: '@example/kit',
        folder: 'addons/kit',
        evaluateAtStart: ['res://addons/kit/'],
        exclude: ['**/node_modules/', '**/*.test.ts'],
        imports: { '@example/kit': 'res://addons/kit/index.ts' },
      }),
    ]

    const first = updatedProjectGodotFromAddons(initial, addons)
    expect(first.problems).toEqual([])
    expect(first.text).toContain(
      'enabled=PackedStringArray("res://addons/hands/plugin.cfg", "res://tools/local-inspector/plugin.cfg")',
    )
    expect(first.text).toContain(
      [
        'imports={',
        '"@example/hands": "res://addons/hands/index.ts",',
        '"@example/kit": "res://addons/kit/index.ts",',
        '"@game/local": "res://src/local.ts"',
        '}',
      ].join('\n'),
    )
    expect(first.text).toContain(
      'modules/evaluate_at_start=PackedStringArray("res://addons/kit/", "res://src/boot/")',
    )
    expect(first.text).toContain(
      'modules/exclude=PackedStringArray("**/node_modules/", "**/*.test.ts")',
    )
    expect(first.text).toContain('prelude="res://src/prelude.ts"')
    expect(first.text).not.toContain('stale-plugin')

    const second = updatedProjectGodotFromAddons(first.text, addons)
    expect(second.text).toBe(first.text)
  })

  it('generates .stellar-build/tsconfig.addons.json that passes real tsc --noEmit for mapped imports, res://*, godot.d.ts, and godot-editor.d.ts', async () => {
    const work = await mkdtemp(join(tmpdir(), 'tsconfig-addons-'))
    await mkdir(join(work, '.stellar-build'), { recursive: true })
    await mkdir(join(work, 'addons/typescript/types'), { recursive: true })
    await mkdir(join(work, 'addons/example-kit'), { recursive: true })
    await mkdir(join(work, 'src'), { recursive: true })

    await writeFile(
      join(work, 'addons/typescript/types/godot.d.ts'),
      [
        'declare module "godot" {',
        '  export class Node { name: string }',
        '  export namespace $editor { export class EditorPlugin extends Node {} }',
        '  export type EditorPlugin = $editor.EditorPlugin',
        '}',
        '',
      ].join('\n'),
    )
    await writeFile(
      join(work, 'addons/typescript/types/godot-editor.d.ts'),
      [
        'import { $editor } from "godot"',
        'declare module "godot" {',
        '  export const EditorPlugin: typeof $editor.EditorPlugin',
        '}',
        '',
      ].join('\n'),
    )
    await writeFile(
      join(work, 'addons/example-kit/index.ts'),
      ['import { Node } from "godot"', 'export class KitNode extends Node {}', ''].join('\n'),
    )
    await writeFile(join(work, 'addons/example-kit/extra.ts'), 'export const EXTRA_VALUE = 42\n')

    const tsconfigAddons = addonsTsconfigFromAddons([
      makeResolvedAddon({
        name: '@example/typescript',
        folder: 'addons/typescript',
        types: {
          godot: 'types/godot.d.ts',
          godotEditor: 'types/godot-editor.d.ts',
          godotWorker: 'types/godot-worker.d.ts',
        },
      }),
      makeResolvedAddon({
        name: '@example/kit',
        folder: 'addons/example-kit',
        imports: { '@example/kit': 'res://addons/example-kit/index.ts' },
      }),
    ])
    await writeFile(join(work, '.stellar-build/tsconfig.addons.json'), tsconfigAddons)
    await writeFile(
      join(work, 'tsconfig.json'),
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
      join(work, 'src/scene.ts'),
      [
        'import { EditorPlugin, Node } from "godot"',
        'import { KitNode } from "@example/kit"',
        'import { EXTRA_VALUE } from "res://addons/example-kit/extra.ts"',
        'export class ExamplePlugin extends EditorPlugin {}',
        'export const instance: Node = new KitNode()',
        'export const count: number = EXTRA_VALUE',
        '',
      ].join('\n'),
    )

    execFileSync(join(PACKAGE_ROOT, 'node_modules/.bin/tsc'), ['-p', join(work, 'tsconfig.json')], {
      stdio: 'pipe',
    })
  })
})
