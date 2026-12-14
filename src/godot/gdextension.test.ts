import { describe, expect, it } from 'vitest'
import {
  type Gdextension,
  namedFiles,
  parseGdextension,
  resolveGdextensionPath,
  selectLibraryForFeatures,
} from './gdextension.ts'

const TRACKER = `; a comment
[configuration]

entry_symbol="t_init"

[libraries]

macos.debug.arm64="res://addons/t/bin/macos/libt.macos.template_debug.dylib"
macos.release.arm64="res://addons/t/bin/macos/libt.macos.template_release.dylib"
; linux.debug.x86_64="res://addons/t/bin/linux/libt.linux.template_debug.so"

[dependencies]

macos.debug.arm64={"res://addons/t/bin/macos/libmediapipe.dylib": ""}
`

const TYPESCRIPT = `[libraries]

macos.debug = "bin/libtypescript.macos.arm64.dylib"
linux.debug.x86_64 = "bin/libtypescript.linux.x64.so"
`

function parsed(text: string): Gdextension {
  const result = parseGdextension(text)
  if ('problems' in result) throw new Error(result.problems.join('\n'))
  return result
}

function editorFeatures(os: string, architecture: string): Set<string> {
  return new Set([os, architecture, 'debug', 'editor'])
}

describe('parseGdextension', () => {
  it('reads the configuration, libraries and dependencies', () => {
    expect(parsed(TRACKER)).toEqual({
      entrySymbol: 't_init',
      compatibilityMinimum: null,
      libraries: [
        {
          featureTags: ['macos', 'debug', 'arm64'],
          path: 'res://addons/t/bin/macos/libt.macos.template_debug.dylib',
        },
        {
          featureTags: ['macos', 'release', 'arm64'],
          path: 'res://addons/t/bin/macos/libt.macos.template_release.dylib',
        },
      ],
      dependencies: [
        {
          featureTags: ['macos', 'debug', 'arm64'],
          paths: ['res://addons/t/bin/macos/libmediapipe.dylib'],
        },
      ],
    })
  })

  it('reads a file without entry_symbol or compatibility_minimum', () => {
    expect(parsed(TYPESCRIPT)).toMatchObject({ entrySymbol: null, compatibilityMinimum: null })
  })

  it('reads compatibility_minimum, quoted or not', () => {
    expect(parsed('[configuration]\ncompatibility_minimum = "4.1"\n').compatibilityMinimum).toBe(
      '4.1',
    )
    expect(parsed('[configuration]\ncompatibility_minimum = 4.3\n').compatibilityMinimum).toBe(
      '4.3',
    )
  })

  it('reads a dependency dictionary over several lines', () => {
    const text = `[dependencies]
linux.debug = {
    "res://bin/libdependency.so": "",
    "res://bin/libdependency.so.1": ""
}
`
    expect(parsed(text).dependencies).toEqual([
      {
        featureTags: ['linux', 'debug'],
        paths: ['res://bin/libdependency.so', 'res://bin/libdependency.so.1'],
      },
    ])
  })

  it('lists every problem at once', () => {
    const text = `[configuration]
entry_symbol = { "not": "a string" }
nonsense
[libraries]
macos.debug = ["a list"]
[dependencies]
macos.debug = "not a dictionary"
linux.debug = {
`
    expect(parseGdextension(text)).toEqual({
      problems: [
        'line 3: neither a [section] nor a key = value',
        "line 8: linux.debug's value never ends",
        "line 2: entry_symbol isn't a string",
        "line 5: [libraries] macos.debug isn't a path",
        "line 7: [dependencies] macos.debug isn't a dictionary of paths",
        "line 8: [dependencies] linux.debug isn't a dictionary of paths",
      ],
    })
  })
})

describe('selectLibraryForFeatures', () => {
  it("matches the editor's feature tags", () => {
    expect(selectLibraryForFeatures(parsed(TYPESCRIPT), editorFeatures('macos', 'arm64'))).toBe(
      'bin/libtypescript.macos.arm64.dylib',
    )
    expect(selectLibraryForFeatures(parsed(TYPESCRIPT), editorFeatures('linux', 'x86_64'))).toBe(
      'bin/libtypescript.linux.x64.so',
    )
    expect(selectLibraryForFeatures(parsed(TRACKER), editorFeatures('macos', 'arm64'))).toBe(
      'res://addons/t/bin/macos/libt.macos.template_debug.dylib',
    )
    expect(selectLibraryForFeatures(parsed(TRACKER), editorFeatures('linux', 'x86_64'))).toBeNull()
  })

  it('prefers the key with more tags', () => {
    const text = '[libraries]\nmacos.debug="a.dylib"\nmacos.debug.arm64="b.dylib"\n'
    expect(selectLibraryForFeatures(parsed(text), editorFeatures('macos', 'arm64'))).toBe('b.dylib')
  })

  it('takes the first key on a tie', () => {
    const text = '[libraries]\nmacos.debug="first.dylib"\nmacos.arm64="second.dylib"\n'
    expect(selectLibraryForFeatures(parsed(text), editorFeatures('macos', 'arm64'))).toBe(
      'first.dylib',
    )
  })
})

describe('namedFiles', () => {
  it('names every library and dependency once, for any feature tags', () => {
    const text = `${TRACKER}linux.debug.x86_64={"res://addons/t/bin/macos/libmediapipe.dylib": "", "res://addons/t/bin/linux/libmediapipe.so": ""}\n`
    expect(namedFiles(parsed(text))).toEqual([
      'res://addons/t/bin/macos/libt.macos.template_debug.dylib',
      'res://addons/t/bin/macos/libt.macos.template_release.dylib',
      'res://addons/t/bin/macos/libmediapipe.dylib',
      'res://addons/t/bin/linux/libmediapipe.so',
    ])
  })
})

describe('resolveGdextensionPath', () => {
  it("reads res:// paths from the root and others from the file's folder", () => {
    expect(resolveGdextensionPath('addons/typescript/typescript.gdextension', 'bin/x.so')).toBe(
      'addons/typescript/bin/x.so',
    )
    expect(resolveGdextensionPath('addons/t/t.gdextension', 'res://addons/t/bin/x.so')).toBe(
      'addons/t/bin/x.so',
    )
    expect(resolveGdextensionPath('addons/t/t.gdextension', '../shared/x.so')).toBe(
      'addons/shared/x.so',
    )
  })
})
