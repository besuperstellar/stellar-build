import { describe, expect, it } from 'vitest'
import { readNativeLibraryFixture } from '../../test/support/native-libraries.ts'
import { libraryFloorProblems, libraryRequirements } from './floor.ts'
import type { NativeLibrary } from './native-library.ts'

const NO_MINOS: NativeLibrary = {
  format: 'mach-o',
  architectures: [{ cpu: 'arm64', minimumMacos: null, exportedSymbols: new Set() }],
}

const NO_GLIBC: NativeLibrary = {
  format: 'elf',
  machine: 'x86_64',
  loadAlignments: [4096],
  exportedSymbols: new Set(),
  weakExportedSymbols: new Set(),
  uniqueExportedSymbols: new Set(),
  glibcVersionsNeeded: [],
}

describe('libraryRequirements', () => {
  it("lists each Mach-O slice in the file's order, and an ELF library's highest glibc", async () => {
    expect(libraryRequirements(await readNativeLibraryFixture('mach-o-universal.dylib'))).toEqual([
      { format: 'mach-o', cpu: 'x86_64', macos: '10.13' },
      { format: 'mach-o', cpu: 'arm64', macos: '12.0' },
    ])
    expect(libraryRequirements(await readNativeLibraryFixture('elf-x86_64.so'))).toEqual([
      { format: 'elf', glibc: '2.38' },
    ])
  })
})

describe('libraryFloorProblems', () => {
  it('checks every Mach-O slice, so only the slice above the floor fails', async () => {
    const universal = await readNativeLibraryFixture('mach-o-universal.dylib')
    expect(libraryFloorProblems('lib.dylib', universal, { macos: '12.0' })).toEqual([])
    expect(libraryFloorProblems('lib.dylib', universal, { macos: '12' })).toEqual([])
    expect(libraryFloorProblems('lib.dylib', universal, { macos: '11.0' })).toEqual([
      'lib.dylib (arm64) requires macOS 12.0, newer than the floor 11.0',
    ])
  })

  it('fails a slice that names no minimum macOS', () => {
    expect(libraryFloorProblems('lib.dylib', NO_MINOS, { macos: '12.0' })).toEqual([
      'lib.dylib (arm64) names no minimum macOS, so it may be built for another platform',
    ])
  })

  it("checks an ELF library's highest glibc, and passes one that names none", async () => {
    const elf = await readNativeLibraryFixture('elf-x86_64.so')
    expect(libraryFloorProblems('lib.so', elf, { glibc: '2.38' })).toEqual([])
    expect(libraryFloorProblems('lib.so', elf, { glibc: '2.35' })).toEqual([
      'lib.so requires glibc 2.38, newer than the floor 2.35',
    ])
    expect(libraryFloorProblems('lib.so', NO_GLIBC, { glibc: '2.17' })).toEqual([])
  })

  it("fails a library whose format has no floor, even when the other format's is given", async () => {
    const universal = await readNativeLibraryFixture('mach-o-universal.dylib')
    expect(libraryFloorProblems('lib.dylib', universal, { glibc: '2.35' })).toEqual([
      'lib.dylib: a Mach-O library, and no macOS floor was given',
    ])
    expect(libraryFloorProblems('lib.so', NO_GLIBC, { macos: '12.0' })).toEqual([
      'lib.so: an ELF library, and no glibc floor was given',
    ])
  })

  it('reports a malformed floor once, and compares nothing against it', async () => {
    const universal = await readNativeLibraryFixture('mach-o-universal.dylib')
    expect(libraryFloorProblems('lib.dylib', universal, { macos: 'twelve' })).toEqual([
      "the macOS floor twelve isn't a version such as 12.0",
    ])
  })
})
