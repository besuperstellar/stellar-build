import { z } from 'zod'
import { compareVersions } from '../versions.ts'
import { MalformedLibraryError } from './byte-reader.ts'
import { type ElfLibrary, isElf, readElf, withoutGlibcPrefix } from './elf.ts'
import { type MachOLibrary, machOKind, readMachO } from './mach-o.ts'

export type NativeLibrary = ElfLibrary | MachOLibrary

/**
 * Reads the headers of an ELF or Mach-O library. Returns a problem for a file that is neither, a
 * kind this reader doesn't cover (32-bit, big-endian, another machine), or one cut short.
 */
export function readNativeLibrary(bytes: Uint8Array): NativeLibrary | { problem: string } {
  try {
    if (isElf(bytes)) return readElf(bytes)
    const kind = machOKind(bytes)
    if (kind === 'thin-32-bit')
      return { problem: 'a 32-bit Mach-O file: only 64-bit libraries are read' }
    if (kind !== null) return readMachO(bytes)
    return { problem: 'not an ELF or Mach-O library' }
  } catch (error) {
    if (error instanceof MalformedLibraryError) return { problem: error.message }
    throw error
  }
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
