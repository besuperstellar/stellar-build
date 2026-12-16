import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  NATIVE_LIBRARY_FIXTURES,
  nativeLibraryFixtureBytes,
  readNativeLibraryFixture,
} from '../../test/support/native-libraries.ts'
import { highestGlibc, hostGlibcVersion, readNativeLibrary } from './native-library.ts'

const MACH_O_SYMBOLS = new Set(['_stellar_exported', '_stellar_sum', '_stellar_weak'])

describe('readNativeLibrary on ELF', () => {
  it('reads an x86_64 library', async () => {
    expect(await readNativeLibraryFixture('elf-x86_64.so')).toEqual({
      format: 'elf',
      machine: 'x86_64',
      loadAlignments: [4096, 4096, 4096],
      exportedSymbols: new Set(['stellar_exported', 'stellar_weak', 'stellar_copy']),
      weakExportedSymbols: new Set(['stellar_weak']),
      uniqueExportedSymbols: new Set(),
      glibcVersionsNeeded: ['GLIBC_2.2.5', 'GLIBC_2.4', 'GLIBC_2.38'],
    })
  })

  it('reads an aarch64 library, naming a version needed from two files once', async () => {
    expect(await readNativeLibraryFixture('elf-aarch64.so')).toEqual({
      format: 'elf',
      machine: 'aarch64',
      loadAlignments: [16384, 16384, 16384],
      exportedSymbols: new Set(['stellar_exported', 'stellar_weak', 'stellar_copy']),
      weakExportedSymbols: new Set(['stellar_weak']),
      uniqueExportedSymbols: new Set(),
      glibcVersionsNeeded: ['GLIBC_2.17', 'GLIBC_2.38'],
    })
  })

  it('drops GLIBCXX_*, CXXABI_* and GLIBC_PRIVATE', async () => {
    const library = await readNativeLibraryFixture('elf-x86_64.so')
    expect(library.format === 'elf' && library.glibcVersionsNeeded).not.toContainEqual(
      expect.stringMatching(/GLIBCXX|CXXABI|PRIVATE/),
    )
  })

  it('refuses a 32-bit ELF file', async () => {
    const bytes = await nativeLibraryFixtureBytes('elf-x86_64.so')
    bytes[4] = 1
    expect(readNativeLibrary(bytes)).toEqual({
      problem: 'a 32-bit ELF file: only 64-bit libraries are read',
    })
  })
})

describe('highestGlibc', () => {
  it('compares the versions as numbers, so 2.38 is above 2.4', async () => {
    expect(highestGlibc(await readNativeLibraryFixture('elf-x86_64.so'))).toBe('2.38')
    expect(
      highestGlibc({
        format: 'elf',
        machine: 'x86_64',
        loadAlignments: [],
        exportedSymbols: new Set(),
        weakExportedSymbols: new Set(),
        uniqueExportedSymbols: new Set(),
        glibcVersionsNeeded: ['GLIBC_2.38', 'GLIBC_2.4', 'GLIBC_2.2.5'],
      }),
    ).toBe('2.38')
  })

  it('is null for a library that needs no glibc version, and for Mach-O', async () => {
    expect(
      highestGlibc({
        format: 'elf',
        machine: 'aarch64',
        loadAlignments: [],
        exportedSymbols: new Set(),
        weakExportedSymbols: new Set(),
        uniqueExportedSymbols: new Set(),
        glibcVersionsNeeded: [],
      }),
    ).toBeNull()
    expect(highestGlibc(await readNativeLibraryFixture('mach-o-arm64.dylib'))).toBeNull()
  })
})

describe('readNativeLibrary on Mach-O', () => {
  it('reads minos from LC_BUILD_VERSION and symbols from LC_DYLD_EXPORTS_TRIE', async () => {
    expect(await readNativeLibraryFixture('mach-o-arm64.dylib')).toEqual({
      format: 'mach-o',
      architectures: [{ cpu: 'arm64', minimumMacos: '12.0', exportedSymbols: MACH_O_SYMBOLS }],
    })
  })

  it('reads the exports trie when LC_SYMTAB lists no symbols', async () => {
    const bytes = await nativeLibraryFixtureBytes('mach-o-arm64.dylib')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let command = 32
    for (let index = 0; index < view.getUint32(16, true); index += 1) {
      if (view.getUint32(command, true) === 0x2) view.setUint32(command + 12, 0, true)
      command += view.getUint32(command + 4, true)
    }
    const library = readNativeLibrary(bytes)
    expect(library).toMatchObject({ architectures: [{ exportedSymbols: MACH_O_SYMBOLS }] })
  })

  it('reads minos from LC_VERSION_MIN_MACOSX and symbols from LC_SYMTAB', async () => {
    expect(await readNativeLibraryFixture('mach-o-x86_64.dylib')).toEqual({
      format: 'mach-o',
      architectures: [{ cpu: 'x86_64', minimumMacos: '10.13', exportedSymbols: MACH_O_SYMBOLS }],
    })
  })

  for (const name of ['mach-o-universal.dylib', 'mach-o-universal-64.dylib']) {
    it(`reads each architecture of ${name}`, async () => {
      expect(await readNativeLibraryFixture(name)).toEqual({
        format: 'mach-o',
        architectures: [
          { cpu: 'x86_64', minimumMacos: '10.13', exportedSymbols: MACH_O_SYMBOLS },
          { cpu: 'arm64', minimumMacos: '12.0', exportedSymbols: MACH_O_SYMBOLS },
        ],
      })
    })
  }

  it("doesn't take a Java class file for a universal Mach-O", async () => {
    expect(readNativeLibrary(await nativeLibraryFixtureBytes('java.class'))).toEqual({
      problem: 'not an ELF or Mach-O library',
    })
  })
})

describe('readNativeLibrary on a C++ library built with g++', () => {
  it('lists exactly what nm -D --defined-only lists, weak and unique bindings each apart', async () => {
    const listing = await readFile(join(NATIVE_LIBRARY_FIXTURES, 'elf-cxx-x86_64.so.nm'), 'utf8')
    const symbols = listing
      .trim()
      .split('\n')
      .map(line => line.split(' '))
      .map(([, type, name]) => ({ type, name }))
    expect(symbols.some(symbol => symbol.type === 'u')).toBe(true)
    expect(symbols.some(symbol => symbol.type === 'W' && symbol.name?.startsWith('_ZNSt'))).toBe(
      true,
    )
    const library = await readNativeLibraryFixture('elf-cxx-x86_64.so')
    expect(library.format === 'elf' ? library.exportedSymbols : null).toEqual(
      new Set(symbols.map(symbol => symbol.name)),
    )
    const named = (types: string[]) =>
      new Set(
        symbols.filter(symbol => types.includes(symbol.type ?? '')).map(symbol => symbol.name),
      )
    expect(library.format === 'elf' ? library.weakExportedSymbols : null).toEqual(named(['W', 'V']))
    expect(library.format === 'elf' ? library.uniqueExportedSymbols : null).toEqual(named(['u']))
  })
})

describe('readNativeLibrary on a truncated file', () => {
  for (const name of [
    'elf-x86_64.so',
    'elf-aarch64.so',
    'mach-o-arm64.dylib',
    'mach-o-x86_64.dylib',
    'mach-o-universal.dylib',
  ]) {
    it(`gives a problem, not an exception, for ${name}`, async () => {
      const bytes = await nativeLibraryFixtureBytes(name)
      for (const length of [5, 20, 64, 300, Math.floor(bytes.length / 2)]) {
        const result = readNativeLibrary(bytes.subarray(0, length))
        expect(result).toEqual({ problem: expect.stringMatching(/^malformed: |^not an ELF/) })
      }
    })
  }
})

describe('hostGlibcVersion', () => {
  it("returns the report's glibc version", () => {
    expect(hostGlibcVersion({ header: { glibcVersionRuntime: '2.39' } })).toBe('2.39')
  })

  it('returns null off glibc', () => {
    expect(hostGlibcVersion({ header: { osName: 'Darwin' } })).toBeNull()
  })

  it("returns this process's version", () => {
    const version = hostGlibcVersion()
    if (process.platform === 'linux') {
      expect(version).toMatch(/^\d+\.\d+/)
    } else {
      expect(version).toBeNull()
    }
  })
})
