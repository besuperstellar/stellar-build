import { compareVersions } from '../versions.ts'
import type { MachOArchitecture } from './mach-o.ts'
import { highestGlibc, type NativeLibrary } from './native-library.ts'

/** A version made of dotted numbers, such as `12.0` or `2.35`, which a floor must be. */
export const DOTTED_VERSION = /^\d+(\.\d+)*$/

/**
 * The newest system each format may require: macOS for Mach-O, glibc for ELF. A library whose
 * format has no floor here is a problem, so a floor given for the wrong format never passes.
 */
export type LibraryFloors = { macos?: string; glibc?: string }

/** What a library requires: one entry per Mach-O slice, or one for an ELF library. */
export type LibraryRequirement =
  | { format: 'mach-o'; cpu: MachOArchitecture['cpu']; macos: string | null }
  | { format: 'elf'; glibc: string | null }

/** Returns what `library` requires, its Mach-O slices in the file's order. */
export function libraryRequirements(library: NativeLibrary): LibraryRequirement[] {
  if (library.format === 'elf') return [{ format: 'elf', glibc: highestGlibc(library) }]
  return library.architectures.map(architecture => ({
    format: 'mach-o',
    cpu: architecture.cpu,
    macos: architecture.minimumMacos,
  }))
}

/**
 * Returns every problem with `library` against `floors`, each naming `path`. Every Mach-O slice is
 * checked, since a universal library's x86_64 slice can need an older macOS than its arm64 slice,
 * and each must load on its own architecture. An ELF library that names no glibc version passes.
 */
export function libraryFloorProblems(
  path: string,
  library: NativeLibrary,
  floors: LibraryFloors,
): string[] {
  if (library.format === 'mach-o') {
    const floor = floors.macos
    if (floor === undefined) return [`${path}: a Mach-O library, and no macOS floor was given`]
    if (!DOTTED_VERSION.test(floor)) return [malformedFloor('macOS', floor, '12.0')]
    return library.architectures.flatMap(({ cpu, minimumMacos }) => {
      if (minimumMacos === null) {
        return [`${path} (${cpu}) names no minimum macOS, so it may be built for another platform`]
      }
      return compareVersions(minimumMacos, floor) > 0
        ? [`${path} (${cpu}) requires macOS ${minimumMacos}, newer than the floor ${floor}`]
        : []
    })
  }
  const floor = floors.glibc
  if (floor === undefined) return [`${path}: an ELF library, and no glibc floor was given`]
  if (!DOTTED_VERSION.test(floor)) return [malformedFloor('glibc', floor, '2.35')]
  const glibc = highestGlibc(library)
  return glibc !== null && compareVersions(glibc, floor) > 0
    ? [`${path} requires glibc ${glibc}, newer than the floor ${floor}`]
    : []
}

function malformedFloor(system: string, floor: string, example: string): string {
  return `the ${system} floor ${floor} isn't a version such as ${example}`
}
