import { describe, expect, it } from 'vitest'
import {
  nativeLibraryFromReader,
  type ReaderOutput,
  universalHeaderProblem,
} from './reader-output.ts'

type ElfOutput = Extract<ReaderOutput, { kind: 'elf' }>
type MachOOutput = Extract<ReaderOutput, { kind: 'mach-o' }>
type SliceContents = Exclude<MachOOutput['slices'][number]['contents'], { malformed: string }>

function elf(overrides: Partial<ElfOutput> = {}): ElfOutput {
  return {
    kind: 'elf',
    is64: true,
    littleEndian: true,
    machine: 62,
    contents: { loadAlignments: [4096], dynamicSymbols: [], versionsNeeded: [] },
    ...overrides,
  }
}

function machO(contents: Partial<SliceContents>, slice = { cpuType: 0x0100000c, is64: true }) {
  const output: MachOOutput = {
    kind: 'mach-o',
    slices: [
      {
        ...slice,
        contents: {
          buildVersions: [],
          versionMinMacos: null,
          exports: null,
          symbols: [],
          ...contents,
        },
      },
    ],
  }
  return nativeLibraryFromReader(output)
}

const symbol = (name: string, binding: number, visibility = 0, defined = true) => ({
  name,
  binding,
  visibility,
  defined,
})

describe('nativeLibraryFromReader on ELF', () => {
  it('exports defined global, weak and unique symbols of default or protected visibility', () => {
    const library = nativeLibraryFromReader(
      elf({
        contents: {
          loadAlignments: [16384, 16384],
          dynamicSymbols: [
            symbol('global', 1),
            symbol('weak', 2),
            symbol('unique', 10),
            symbol('protected', 1, 3),
            symbol('local', 0),
            symbol('hidden', 1, 2),
            symbol('undefined', 1, 0, false),
          ],
          versionsNeeded: [
            'GLIBC_2.38',
            'GLIBCXX_3.4.30',
            'GLIBC_2.4',
            'GLIBC_PRIVATE',
            'GLIBC_2.4',
          ],
        },
      }),
    )
    expect(library).toEqual({
      format: 'elf',
      machine: 'x86_64',
      loadAlignments: [16384, 16384],
      exportedSymbols: new Set(['global', 'weak', 'unique', 'protected']),
      weakExportedSymbols: new Set(['weak']),
      uniqueExportedSymbols: new Set(['unique']),
      glibcVersionsNeeded: ['GLIBC_2.4', 'GLIBC_2.38'],
    })
  })

  it('refuses what it does not read, before a parse error', () => {
    const malformed = { contents: { malformed: 'bad section' } }
    expect(nativeLibraryFromReader(elf({ is64: false, ...malformed }))).toEqual({
      problem: 'a 32-bit ELF file: only 64-bit libraries are read',
    })
    expect(nativeLibraryFromReader(elf({ littleEndian: false, ...malformed }))).toEqual({
      problem: 'a big-endian ELF file: only little-endian libraries are read',
    })
    expect(nativeLibraryFromReader(elf({ machine: 40, ...malformed }))).toEqual({
      problem: 'an ELF file for machine 40: only aarch64 and x86_64 are read',
    })
    expect(nativeLibraryFromReader(elf(malformed))).toEqual({ problem: 'malformed: bad section' })
  })
})

describe('nativeLibraryFromReader on Mach-O', () => {
  it("takes macOS's build version, ignoring another platform's, then LC_VERSION_MIN_MACOSX", () => {
    const iosAndMacos = machO({
      buildVersions: [
        { platform: 2, minos: '15.0' },
        { platform: 1, minos: '12.0' },
      ],
    })
    expect(iosAndMacos).toMatchObject({ architectures: [{ minimumMacos: '12.0' }] })
    const iosOnly = machO({
      buildVersions: [{ platform: 2, minos: '15.0' }],
      versionMinMacos: '10.13',
    })
    expect(iosOnly).toMatchObject({ architectures: [{ minimumMacos: '10.13' }] })
    expect(machO({})).toMatchObject({ architectures: [{ minimumMacos: null }] })
  })

  it('reads the exports trie when there is one, even an empty one, else LC_SYMTAB', () => {
    const symbols = [
      { name: '_external', type: 0x0f, section: 1 },
      { name: '_private_external', type: 0x1f, section: 1 },
      { name: '_debug', type: 0x24, section: 1 },
      { name: '_undefined', type: 0x01, section: 0 },
      { name: '_local', type: 0x0e, section: 1 },
    ]
    expect(machO({ exports: ['_trie'], symbols })).toMatchObject({
      architectures: [{ exportedSymbols: new Set(['_trie']) }],
    })
    expect(machO({ exports: [], symbols })).toMatchObject({
      architectures: [{ exportedSymbols: new Set() }],
    })
    expect(machO({ exports: null, symbols })).toMatchObject({
      architectures: [{ exportedSymbols: new Set(['_external']) }],
    })
  })

  it('refuses a 32-bit slice and another CPU', () => {
    expect(machO({}, { cpuType: 7, is64: false })).toEqual({
      problem: 'a 32-bit Mach-O file: only 64-bit libraries are read',
    })
    expect(machO({}, { cpuType: 0x01000012, is64: true })).toEqual({
      problem: 'a Mach-O file for CPU type 0x1000012: only arm64 and x86_64 are read',
    })
  })
})

describe('universalHeaderProblem', () => {
  it('refuses a universal header naming more architectures than one holds, as a class file does', () => {
    const header = (magic: number, count: number) => {
      const bytes = new Uint8Array(8)
      new DataView(bytes.buffer).setUint32(0, magic)
      new DataView(bytes.buffer).setUint32(4, count)
      return bytes
    }
    expect(universalHeaderProblem(header(0xcafebabe, 52))).toBe('not an ELF or Mach-O library')
    expect(universalHeaderProblem(header(0xcafebabe, 0))).toBe('not an ELF or Mach-O library')
    expect(universalHeaderProblem(header(0xcafebabe, 2))).toBeNull()
    expect(universalHeaderProblem(header(0xcafebabf, 2))).toBeNull()
    expect(universalHeaderProblem(header(0xfeedfacf, 52))).toBeNull()
  })
})
