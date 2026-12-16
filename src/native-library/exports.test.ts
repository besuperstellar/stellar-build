import { describe, expect, it } from 'vitest'
import { readNativeLibraryFixture } from '../../test/support/native-libraries.ts'
import {
  isCxxRuntimeName,
  type LibraryExports,
  libraryExportProblems,
  libraryExports,
} from './exports.ts'
import type { ElfLibrary } from './native-library.ts'

function elf(symbols: { global?: string[]; weak?: string[]; unique?: string[] }): ElfLibrary {
  const { global = [], weak = [], unique = [] } = symbols
  return {
    format: 'elf',
    machine: 'x86_64',
    loadAlignments: [],
    exportedSymbols: new Set([...global, ...weak, ...unique]),
    weakExportedSymbols: new Set(weak),
    uniqueExportedSymbols: new Set(unique),
    glibcVersionsNeeded: [],
  }
}

function sumsToTotal(exports: LibraryExports): boolean {
  return (
    Number(exports.entrySymbolExported) +
      exports.globalCxxRuntime.length +
      exports.weakOrUniqueCxxRuntime +
      exports.other ===
    exports.total
  )
}

describe('isCxxRuntimeName', () => {
  // Names from godot-cpp extensions built with g++ 13.3, and from libc++.
  it.each([
    '__cxa_throw',
    '_ZNSt6vectorIiSaIiEE9push_backERKi',
    '_ZNKSt9exception4whatEv',
    '_ZTVN10__cxxabiv117__class_type_infoE',
    '_ZGVNSt10moneypunctIcLb0EE2idE',
    '_ZZNSt19_Sp_make_shared_tag5_S_tiEvE5__tag',
    '_ZnwmPv',
    '_ZdlPvS_',
    '_ZSt19piecewise_construct',
    '_Unwind_Resume',
    '_ZNSt3__16vectorIiNS_9allocatorIiEEE9push_backERKi',
    '__dynamic_cast',
    '_Z23_txnal_cow_string_c_strPKv',
  ])('is true for %s', name => {
    expect(isCxxRuntimeName(name)).toBe(true)
  })

  it.each([
    'godot_cpp_fixture_init',
    '_ZN6godot6Object5_bindEv',
    '_ZN15GodotCppFixture22_gde_binding_callbacksE',
    '_ZZ15stellar_countervE7counter',
    '__udivti3',
  ])('is false for %s', name => {
    expect(isCxxRuntimeName(name)).toBe(false)
  })
})

describe('libraryExports', () => {
  it('sorts ELF exports by name and binding, into parts that add up to the total', () => {
    const [exports] = libraryExports(
      elf({
        global: ['example_init', '__cxa_throw', '_ZNSt9exceptionD2Ev', 'example_helper'],
        weak: ['_ZNSt6vectorIiSaIiEE9push_backERKi'],
        unique: ['_ZSt19piecewise_construct', '_ZZ15stellar_countervE7counter'],
      }),
      'example_init',
    )
    expect(exports).toEqual({
      part: 'elf',
      entrySymbol: 'example_init',
      total: 7,
      entrySymbolExported: true,
      globalCxxRuntime: ['_ZNSt9exceptionD2Ev', '__cxa_throw'],
      weakOrUniqueCxxRuntime: 2,
      other: 2,
    })
    expect(exports !== undefined && sumsToTotal(exports)).toBe(true)
  })

  it('reports an entry symbol the library lacks', () => {
    expect(libraryExports(elf({ global: ['other'] }), 'example_init')).toMatchObject([
      { entrySymbolExported: false, other: 1, total: 1 },
    ])
  })

  it("compares each Mach-O slice's names without the compiler's underscore", async () => {
    const universal = await readNativeLibraryFixture('mach-o-universal.dylib')
    expect(libraryExports(universal, 'stellar_exported')).toEqual(
      (['x86_64', 'arm64'] as const).map(part => ({
        part,
        entrySymbol: 'stellar_exported',
        total: 3,
        entrySymbolExported: true,
        globalCxxRuntime: [],
        weakOrUniqueCxxRuntime: 0,
        other: 2,
      })),
    )
  })

  it("counts a g++ library's header code as weak or unique, not as a leak", async () => {
    const [exports] = libraryExports(
      await readNativeLibraryFixture('elf-cxx-x86_64.so'),
      '_Z13stellar_countv',
    )
    expect(exports).toMatchObject({ globalCxxRuntime: [], entrySymbolExported: true })
    expect(exports?.weakOrUniqueCxxRuntime).toBeGreaterThan(0)
    expect(exports !== undefined && sumsToTotal(exports)).toBe(true)
  })
})

describe('libraryExportProblems', () => {
  const leaky: LibraryExports = {
    part: 'elf',
    entrySymbol: 'example_init',
    total: 9,
    entrySymbolExported: false,
    globalCxxRuntime: ['a', 'b', 'c', 'd', 'e', 'f'],
    weakOrUniqueCxxRuntime: 0,
    other: 3,
  }

  it('names the missing entry symbol, the first five leaked names, and an exceeded ceiling', () => {
    expect(libraryExportProblems('bin/lib.so', leaky, { maxOtherExports: 2 })).toEqual([
      "bin/lib.so doesn't export the entry symbol example_init",
      'bin/lib.so exports 6 C++ runtime symbols with global binding, such as a, b, c, d, e: the C++ ' +
        'runtime is linked statically and its symbols leak. For libstdc++, link with ' +
        '-Wl,--exclude-libs=libstdc++.a:libgcc.a:libgcc_eh.a',
      'bin/lib.so exports 3 other symbols, more than --max-other-exports 2',
    ])
  })

  it('names a Mach-O slice, and limits other exports only when asked', () => {
    const slice = {
      ...leaky,
      part: 'arm64' as const,
      globalCxxRuntime: [],
      entrySymbolExported: true,
    }
    expect(libraryExportProblems('lib.dylib', slice, {})).toEqual([])
    expect(libraryExportProblems('lib.dylib', slice, { maxOtherExports: 0 })).toEqual([
      'lib.dylib (arm64) exports 3 other symbols, more than --max-other-exports 0',
    ])
  })
})
