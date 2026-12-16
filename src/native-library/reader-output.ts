import { z } from 'zod'
import { compareVersions } from '../versions.ts'
import type { ElfLibrary, MachOArchitecture, NativeLibrary } from './native-library.ts'

/**
 * What follows a header, or the parser's message when it couldn't be read. The header's facts come
 * first, so a format stellar-build doesn't read is refused before any parse error is reported.
 */
function contents<T extends z.ZodType>(read: T) {
  return z.union([read, z.object({ malformed: z.string() })])
}

const ElfContentsSchema = z.object({
  /** Each `PT_LOAD` segment's `p_align`, in program header order. */
  loadAlignments: z.array(z.number()),
  /** Every `.dynsym` entry, with its `st_info` binding and `st_other` visibility. */
  dynamicSymbols: z.array(
    z.object({
      name: z.string(),
      binding: z.number(),
      visibility: z.number(),
      defined: z.boolean(),
    }),
  ),
  /** Every `Vernaux` name, from every `Verneed` record of `.gnu.version_r`. */
  versionsNeeded: z.array(z.string()),
})

const SliceContentsSchema = z.object({
  /** Each `LC_BUILD_VERSION`'s platform and `minos`, as `otool` prints it (`12.0`). */
  buildVersions: z.array(z.object({ platform: z.number(), minos: z.string() })),
  /** `LC_VERSION_MIN_MACOSX`'s version, or null without one. */
  versionMinMacos: z.string().nullable(),
  /**
   * The names in the dyld exports trie, from `LC_DYLD_EXPORTS_TRIE`, `LC_DYLD_INFO` or
   * `LC_DYLD_INFO_ONLY`; null when the slice has none of them.
   */
  exports: z.array(z.string()).nullable(),
  /** Every `LC_SYMTAB` nlist entry, with its `n_type` and `n_sect`. */
  symbols: z.array(z.object({ name: z.string(), type: z.number(), section: z.number() })),
})

/**
 * The facts a reader reports about one library: the contract between `library-reader.wasm` and
 * stellar-build. It describes the formats, not a parser, so any reader that reports it can replace
 * the object crate.
 */
export const ReaderOutputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('unrecognized') }),
  z.object({ kind: z.literal('malformed'), message: z.string() }),
  z.object({
    kind: z.literal('elf'),
    is64: z.boolean(),
    littleEndian: z.boolean(),
    machine: z.number(),
    contents: contents(ElfContentsSchema),
  }),
  z.object({
    kind: z.literal('mach-o'),
    slices: z.array(
      z.object({ cpuType: z.number(), is64: z.boolean(), contents: contents(SliceContentsSchema) }),
    ),
  }),
])

export type ReaderOutput = z.infer<typeof ReaderOutputSchema>

const ELF_MACHINES = new Map<number, ElfLibrary['machine']>([
  [62, 'x86_64'],
  [183, 'aarch64'],
])
const MACH_O_CPUS = new Map<number, MachOArchitecture['cpu']>([
  [0x01000007, 'x86_64'],
  [0x0100000c, 'arm64'],
])
const STB_GLOBAL = 1
const STB_WEAK = 2
const STB_GNU_UNIQUE = 10
const EXPORTED_BINDINGS = new Set([STB_GLOBAL, STB_WEAK, STB_GNU_UNIQUE])
const STV_DEFAULT = 0
const STV_PROTECTED = 3
const GLIBC_VERSION = /^GLIBC_\d+\.\d+(\.\d+)?$/
const PLATFORM_MACOS = 1
const N_STAB = 0xe0
const N_PEXT = 0x10
const N_TYPE = 0x0e
const N_SECT = 0x0e
const N_EXT = 0x01
const FAT_MAGIC = 0xcafebabe
const FAT_MAGIC_64 = 0xcafebabf
// Java class files also start with 0xcafebabe, followed by a version of 45 or more where a
// universal header has its architecture count, and a universal binary holds only a few.
const MOST_UNIVERSAL_ARCHITECTURES = 16

/** Returns a `GLIBC_2.38` version name as `2.38`. */
export function withoutGlibcPrefix(name: string): string {
  return name.replace(/^GLIBC_/, '')
}

/**
 * Returns a problem for a file that starts as a universal Mach-O header does but names more
 * architectures than one holds, as a Java class file does, or null.
 */
export function universalHeaderProblem(bytes: Uint8Array): string | null {
  if (bytes.length < 8) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, 8)
  const magic = view.getUint32(0)
  if (magic !== FAT_MAGIC && magic !== FAT_MAGIC_64) return null
  const count = view.getUint32(4)
  return count >= 1 && count <= MOST_UNIVERSAL_ARCHITECTURES ? null : 'not an ELF or Mach-O library'
}

/** Applies stellar-build's rules to a reader's facts: which formats it reads, and what each field holds. */
export function nativeLibraryFromReader(output: ReaderOutput): NativeLibrary | { problem: string } {
  switch (output.kind) {
    case 'unrecognized':
      return { problem: 'not an ELF or Mach-O library' }
    case 'malformed':
      return { problem: `malformed: ${output.message}` }
    case 'elf':
      return elfLibrary(output)
    case 'mach-o':
      return machOLibrary(output)
  }
}

function elfLibrary(
  output: Extract<ReaderOutput, { kind: 'elf' }>,
): ElfLibrary | { problem: string } {
  if (!output.is64) return { problem: 'a 32-bit ELF file: only 64-bit libraries are read' }
  if (!output.littleEndian) {
    return { problem: 'a big-endian ELF file: only little-endian libraries are read' }
  }
  const machine = ELF_MACHINES.get(output.machine)
  if (machine === undefined) {
    return {
      problem: `an ELF file for machine ${output.machine}: only aarch64 and x86_64 are read`,
    }
  }
  if ('malformed' in output.contents) return { problem: `malformed: ${output.contents.malformed}` }
  const { loadAlignments, dynamicSymbols, versionsNeeded } = output.contents
  const exported = dynamicSymbols.filter(
    symbol =>
      symbol.defined &&
      EXPORTED_BINDINGS.has(symbol.binding) &&
      (symbol.visibility === STV_DEFAULT || symbol.visibility === STV_PROTECTED),
  )
  const namesBound = (binding: number) =>
    new Set(exported.filter(symbol => symbol.binding === binding).map(symbol => symbol.name))
  return {
    format: 'elf',
    machine,
    loadAlignments,
    exportedSymbols: new Set(exported.map(symbol => symbol.name)),
    weakExportedSymbols: namesBound(STB_WEAK),
    uniqueExportedSymbols: namesBound(STB_GNU_UNIQUE),
    glibcVersionsNeeded: [...new Set(versionsNeeded.filter(name => GLIBC_VERSION.test(name)))].sort(
      (left, right) => compareVersions(withoutGlibcPrefix(left), withoutGlibcPrefix(right)),
    ),
  }
}

function machOLibrary(
  output: Extract<ReaderOutput, { kind: 'mach-o' }>,
): NativeLibrary | { problem: string } {
  const architectures: MachOArchitecture[] = []
  for (const slice of output.slices) {
    if (!slice.is64) return { problem: 'a 32-bit Mach-O file: only 64-bit libraries are read' }
    const cpu = MACH_O_CPUS.get(slice.cpuType)
    if (cpu === undefined) {
      return {
        problem: `a Mach-O file for CPU type 0x${slice.cpuType.toString(16)}: only arm64 and x86_64 are read`,
      }
    }
    if ('malformed' in slice.contents) return { problem: `malformed: ${slice.contents.malformed}` }
    const { buildVersions, versionMinMacos, exports, symbols } = slice.contents
    const macosBuild = buildVersions.find(build => build.platform === PLATFORM_MACOS)
    architectures.push({
      cpu,
      minimumMacos: macosBuild?.minos ?? versionMinMacos,
      exportedSymbols: new Set(exports ?? externalSymbolNames(symbols)),
    })
  }
  return { format: 'mach-o', architectures }
}

/** Returns the names `LC_SYMTAB` marks external, not private external, and defined in a section. */
function externalSymbolNames(
  symbols: readonly { name: string; type: number; section: number }[],
): string[] {
  return symbols
    .filter(
      ({ type }) =>
        (type & N_STAB) === 0 &&
        (type & N_EXT) !== 0 &&
        (type & N_PEXT) === 0 &&
        (type & N_TYPE) === N_SECT,
    )
    .map(symbol => symbol.name)
}
