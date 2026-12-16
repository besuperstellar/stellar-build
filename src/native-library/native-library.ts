import { z } from 'zod'
import { compareVersions } from '../versions.ts'
import { runLibraryReader } from './library-reader.ts'
import {
  nativeLibraryFromReader,
  ReaderOutputSchema,
  universalHeaderProblem,
  withoutGlibcPrefix,
} from './reader-output.ts'

export type ElfLibrary = {
  format: 'elf'
  machine: 'aarch64' | 'x86_64'
  /** The `p_align` of each `PT_LOAD` segment, in program header order. */
  loadAlignments: number[]
  /**
   * The names `.dynsym` defines with global, weak or unique binding and default or protected
   * visibility. Those not in `weakExportedSymbols` or `uniqueExportedSymbols` have global binding.
   */
  exportedSymbols: Set<string>
  /** The exported names with `STB_WEAK` binding, which another definition may replace. */
  weakExportedSymbols: Set<string>
  /** The exported names with `STB_GNU_UNIQUE` binding, which glibc binds once for the whole process. */
  uniqueExportedSymbols: Set<string>
  /** The `GLIBC_<major>.<minor>[.<patch>]` versions `.gnu.version_r` names, unique, lowest first. */
  glibcVersionsNeeded: string[]
}

export type MachOArchitecture = {
  cpu: 'arm64' | 'x86_64'
  /** The macOS version the library needs, such as `12.0`, or null when it names none. */
  minimumMacos: string | null
  /** The names the library exports, with the leading underscore the C compiler adds (`_main`). */
  exportedSymbols: Set<string>
}

export type MachOLibrary = { format: 'mach-o'; architectures: MachOArchitecture[] }

export type NativeLibrary = ElfLibrary | MachOLibrary

/**
 * Reads the headers of an ELF or Mach-O library. Returns a problem for a file that is neither, a
 * kind this reader doesn't cover (32-bit, big-endian, another machine or CPU), or one that is
 * malformed or cut short. The text after `malformed:` is the parser's own, and may change with it.
 */
export function readNativeLibrary(bytes: Uint8Array): NativeLibrary | { problem: string } {
  const universalProblem = universalHeaderProblem(bytes)
  if (universalProblem !== null) return { problem: universalProblem }
  const output = ReaderOutputSchema.safeParse(runLibraryReader(bytes))
  if (!output.success) {
    throw new Error(`the library reader returned unexpected output: ${output.error.message}`)
  }
  return nativeLibraryFromReader(output.data)
}

/** Returns the names a library exports: an ELF library's, or every Mach-O slice's together. */
export function exportedSymbolNames(library: NativeLibrary): Set<string> {
  if (library.format === 'elf') return library.exportedSymbols
  return new Set(library.architectures.flatMap(architecture => [...architecture.exportedSymbols]))
}

/** Returns the highest glibc version an ELF library needs, such as `2.38`, or null for none. */
export function highestGlibc(library: NativeLibrary): string | null {
  if (library.format !== 'elf') return null
  return (
    library.glibcVersionsNeeded.map(withoutGlibcPrefix).toSorted(compareVersions).at(-1) ?? null
  )
}

const ProcessReportSchema = z.object({
  header: z.object({ glibcVersionRuntime: z.string().optional() }),
})

/**
 * Returns the version of the glibc this process runs on, such as `2.39`, or null off glibc. Node
 * reports the version `libc.so.6` provides; a library's `.gnu.version_r` lists only what it needs.
 */
export function hostGlibcVersion(report: unknown = process.report.getReport()): string | null {
  const parsed = ProcessReportSchema.safeParse(report)
  return parsed.success ? (parsed.data.header.glibcVersionRuntime ?? null) : null
}
