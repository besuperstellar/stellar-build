import { describe, expect, it } from 'vitest'
import type { Gdextension } from '../godot/gdextension.ts'
import { planRelease, type ReleaseTree } from './plan-release.ts'

function tree(root: string, files: Record<string, string>): ReleaseTree {
  return {
    root,
    files: new Map(
      Object.entries(files).map(([path, sha256]) => [path, { sha256, executable: false }]),
    ),
  }
}

const gdextension: Gdextension = {
  entrySymbol: 'init',
  compatibilityMinimum: '4.7',
  libraries: [
    { featureTags: ['macos'], path: 'bin/libexample.macos.dylib' },
    { featureTags: ['linux', 'x86_64'], path: 'res://addons/example/bin/libexample.linux.so' },
    { featureTags: ['web'], path: '' },
  ],
  dependencies: [
    { featureTags: ['android'], paths: ['bin/android/example.aar'] },
    { featureTags: ['linux'], paths: ['res://other/libdependency.so'] },
  ],
}

describe('planRelease', () => {
  it('places every file under the folder, merging two trees', () => {
    const plan = planRelease(
      [
        tree('/jobs/macos', { 'example.gdextension': 'g', 'bin/libexample.macos.dylib': 'm' }),
        tree('/jobs/linux', { 'example.gdextension': 'g', 'bin/libexample.linux.so': 'l' }),
      ],
      'addons/example',
      null,
    )
    expect(plan).toEqual({
      inputs: [
        {
          nameInZip: 'addons/example/bin/libexample.linux.so',
          sourcePath: '/jobs/linux/bin/libexample.linux.so',
          executable: false,
        },
        {
          nameInZip: 'addons/example/bin/libexample.macos.dylib',
          sourcePath: '/jobs/macos/bin/libexample.macos.dylib',
          executable: false,
        },
        {
          nameInZip: 'addons/example/example.gdextension',
          sourcePath: '/jobs/macos/example.gdextension',
          executable: false,
        },
      ],
      problems: [],
    })
  })

  it('reports a path with bytes that differ between trees, and writes nothing', () => {
    expect(
      planRelease(
        [tree('/a', { 'shared.txt': '1' }), tree('/b', { 'shared.txt': '2' }), tree('/c', {})],
        'addons/example',
        null,
      ),
    ).toEqual({ inputs: [], problems: ['shared.txt: its bytes differ between /a, /b'] })
  })

  it('lists every library and dependency the .gdextension names that no tree holds, at once', () => {
    const plan = planRelease(
      [tree('/a', { 'example.gdextension': 'g', 'bin/libexample.linux.so': 'l' })],
      'addons/example',
      { path: 'example.gdextension', gdextension },
    )
    expect(plan.problems).toEqual([
      'example.gdextension names bin/libexample.macos.dylib, which no tree holds',
      'example.gdextension names bin/android/example.aar, which no tree holds',
      "example.gdextension names res://other/libdependency.so, which isn't under addons/example/",
    ])
  })

  it('rejects Git LFS pointer files in any release tree', () => {
    const lfsTree: ReleaseTree = {
      root: '/a',
      files: new Map([
        ['models/model.onnx', { sha256: 'a'.repeat(64), executable: false, isLfsPointer: true }],
      ]),
    }
    expect(planRelease([lfsTree], 'addons/example', null)).toEqual({
      inputs: [],
      problems: ["models/model.onnx is a Git LFS pointer, not the file's bytes"],
    })
  })
})
