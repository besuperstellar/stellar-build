import { describe, expect, it } from 'vitest'
import { type GodotAddon, planAddonPack } from '../addons.ts'
import type { AssetsLock } from '../assets.ts'
import type { Gdextension } from '../godot/gdextension.ts'

function fileEntries(
  paths: readonly string[],
  lfsPaths: ReadonlySet<string> = new Set(),
): Map<string, { sha256: string; isLfsPointer: boolean }> {
  return new Map(
    paths.map(path => [path, { sha256: 'a'.repeat(64), isLfsPointer: lfsPaths.has(path) }]),
  )
}

const sampleGdextension: Gdextension = {
  entrySymbol: 'example_init',
  compatibilityMinimum: '4.7',
  libraries: [
    { featureTags: ['macos', 'arm64'], path: 'bin/libexample.macos.dylib' },
    { featureTags: ['linux', 'x86_64'], path: 'res://addons/example/bin/libexample.linux.so' },
  ],
  dependencies: [{ featureTags: ['android'], paths: ['bin/android/example.aar'] }],
}

describe('planAddonPack', () => {
  it('excludes test, config, __fixtures__, and assets.lock.json binary files while keeping sidecars and assets.lock.json', () => {
    const addon: GodotAddon = {
      folder: 'addons/example',
      source: 'addons/example',
      gdextension: 'example.gdextension',
      editorPlugins: ['res://addons/example/plugin.cfg'],
      imports: { '@example/lib': 'res://addons/example/index.ts' },
      types: { godot: 'types/godot.d.ts' },
    }
    const assetsLock: AssetsLock = {
      store: 's3://example-assets-cas/sha256',
      patterns: ['cast/**/*.glb', 'cast/**/*.png'],
      files: {
        'cast/hero.glb': { sha256: 'b'.repeat(64), size: 12000 },
        'cast/tex.png': { sha256: 'c'.repeat(64), size: 4096 },
      },
    }
    const files = fileEntries([
      'assets.lock.json',
      'bin/android/example.aar',
      'bin/libexample.linux.so',
      'bin/libexample.macos.dylib',
      'cast/hero.glb',
      'cast/hero.glb.import',
      'cast/tex.png',
      'cast/tex.png.import',
      'cast/shader.gdshader',
      'cast/shader.gdshader.uid',
      'example.gdextension',
      'index.ts',
      'index.test.ts',
      'plugin.cfg',
      'types/godot.d.ts',
      'vitest.config.ts',
      '__fixtures__/mock.ts',
    ])
    const importSources = new Map<string, string>([
      ['cast/hero.glb.import', 'res://addons/example/cast/hero.glb'],
      ['cast/tex.png.import', 'res://addons/example/cast/tex.png'],
    ])

    const plan = planAddonPack({
      addon,
      files,
      gdextension: { path: 'example.gdextension', gdextension: sampleGdextension },
      assetsLock,
      importSources,
    })

    expect(plan.problems).toEqual([])
    expect(plan.includedFiles).toEqual([
      'assets.lock.json',
      'bin/android/example.aar',
      'bin/libexample.linux.so',
      'bin/libexample.macos.dylib',
      'cast/hero.glb.import',
      'cast/shader.gdshader',
      'cast/shader.gdshader.uid',
      'cast/tex.png.import',
      'example.gdextension',
      'index.ts',
      'plugin.cfg',
      'types/godot.d.ts',
    ])
  })

  it('fails when a .gdextension binary or dependency is missing from the packed tree', () => {
    const addon: GodotAddon = {
      folder: 'addons/example',
      source: 'addon',
      gdextension: 'example.gdextension',
    }
    const plan = planAddonPack({
      addon,
      files: fileEntries(['example.gdextension', 'bin/libexample.macos.dylib']),
      gdextension: { path: 'example.gdextension', gdextension: sampleGdextension },
    })

    expect(plan.includedFiles).toEqual([])
    expect(plan.problems).toEqual([
      'example.gdextension names res://addons/example/bin/libexample.linux.so, which the packed addon lacks',
      'example.gdextension names bin/android/example.aar, which the packed addon lacks',
    ])
  })

  it('rejects Git LFS pointer files', () => {
    const addon: GodotAddon = {
      folder: 'addons/example',
      source: 'addon',
    }
    const plan = planAddonPack({
      addon,
      files: fileEntries(['index.ts', 'models/weights.onnx'], new Set(['models/weights.onnx'])),
      gdextension: null,
    })

    expect(plan.includedFiles).toEqual([])
    expect(plan.problems).toEqual([
      "models/weights.onnx is a Git LFS pointer, not the file's bytes",
    ])
  })

  it('fails when an .import sidecar names a source_file missing from both the packed tree and assets.lock.json', () => {
    const addon: GodotAddon = {
      folder: 'addons/example',
      source: 'addon',
    }
    const assetsLock: AssetsLock = {
      store: 's3://example-assets-cas/sha256',
      patterns: ['cast/**/*.png'],
      files: {},
    }
    const plan = planAddonPack({
      addon,
      files: fileEntries(['assets.lock.json', 'cast/forgotten.png.import']),
      gdextension: null,
      assetsLock,
      importSources: new Map([
        ['cast/forgotten.png.import', 'res://addons/example/cast/forgotten.png'],
      ]),
    })

    expect(plan.includedFiles).toEqual([])
    expect(plan.problems).toEqual([
      'cast/forgotten.png.import names source_file res://addons/example/cast/forgotten.png, which is neither in the packed addon nor in assets.lock.json',
    ])
  })

  it('fails when imports, editorPlugins, or types targets are missing', () => {
    const addon: GodotAddon = {
      folder: 'addons/example',
      source: 'addon',
      editorPlugins: ['res://addons/example/plugin.cfg'],
      imports: { '@example/lib': 'res://addons/example/missing.ts' },
      types: { godot: 'types/godot.d.ts' },
    }
    const plan = planAddonPack({
      addon,
      files: fileEntries(['present.ts']),
      gdextension: null,
    })

    expect(plan.includedFiles).toEqual([])
    expect(plan.problems).toEqual([
      'godotAddon.imports["@example/lib"] names res://addons/example/missing.ts, which the packed addon lacks',
      'godotAddon.editorPlugins names res://addons/example/plugin.cfg, which the packed addon lacks',
      'godotAddon.types.godot names types/godot.d.ts, which the packed addon lacks',
    ])
  })
})
