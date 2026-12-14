import { ByteReader, MalformedLibraryError } from './byte-reader.ts'

export type ElfLibrary = {
  format: 'elf'
  machine: 'aarch64' | 'x86_64'
  /** The `p_align` of each `PT_LOAD` segment, in program header order. */
  loadAlignments: number[]
  /** The names `.dynsym` defines with global or weak binding and default or protected visibility. */
  exportedSymbols: Set<string>
  /** The `GLIBC_<major>.<minor>[.<patch>]` versions `.gnu.version_r` names, unique, lowest first. */
  glibcVersionsNeeded: string[]
}

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46]
const ELFCLASS64 = 2
const ELFDATA2LSB = 1
const MACHINES = new Map<number, ElfLibrary['machine']>([
  [62, 'x86_64'],
  [183, 'aarch64'],
])
const PT_LOAD = 1
const SHT_DYNSYM = 11
const SHT_GNU_VERNEED = 0x6ffffffe
const SYMBOL_SIZE = 24
const STB_GLOBAL = 1
const STB_WEAK = 2
const STV_DEFAULT = 0
const STV_PROTECTED = 3
const GLIBC_VERSION = /^GLIBC_\d+\.\d+(\.\d+)?$/

/** Determines if `bytes` start with the ELF magic number. */
export function isElf(bytes: Uint8Array): boolean {
  return ELF_MAGIC.every((byte, index) => bytes[index] === byte)
}

/**
 * Reads a 64-bit little-endian ELF file's load alignments, exported symbols and glibc versions.
 * Throws `MalformedLibraryError` for any other ELF file, or one with headers that point past its end.
 */
export function readElf(bytes: Uint8Array): ElfLibrary {
  const reader = new ByteReader(bytes, true)
  if (reader.u8(4) !== ELFCLASS64)
    throw new MalformedLibraryError('a 32-bit ELF file: only 64-bit libraries are read')
  if (reader.u8(5) !== ELFDATA2LSB)
    throw new MalformedLibraryError('a big-endian ELF file: only little-endian libraries are read')
  const machineNumber = reader.u16(18)
  const machine = MACHINES.get(machineNumber)
  if (machine === undefined) {
    throw new MalformedLibraryError(
      `an ELF file for machine ${machineNumber}: only aarch64 and x86_64 are read`,
    )
  }
  const sections = readSectionHeaders(reader)
  return {
    format: 'elf',
    machine,
    loadAlignments: readLoadAlignments(reader),
    exportedSymbols: readExportedSymbols(reader, sections),
    glibcVersionsNeeded: readGlibcVersionsNeeded(reader, sections),
  }
}

type SectionHeader = { type: number; offset: number; size: number; link: number; info: number }

function readLoadAlignments(reader: ByteReader): number[] {
  const offset = reader.u64(32)
  const entrySize = reader.u16(54)
  const count = reader.u16(56)
  const alignments: number[] = []
  for (let index = 0; index < count; index += 1) {
    const header = offset + index * entrySize
    if (reader.u32(header) === PT_LOAD) alignments.push(reader.u64(header + 48))
  }
  return alignments
}

function readSectionHeaders(reader: ByteReader): SectionHeader[] {
  const offset = reader.u64(40)
  const entrySize = reader.u16(58)
  const count = reader.u16(60)
  const sections: SectionHeader[] = []
  for (let index = 0; index < count; index += 1) {
    const header = offset + index * entrySize
    sections.push({
      type: reader.u32(header + 4),
      offset: reader.u64(header + 24),
      size: reader.u64(header + 32),
      link: reader.u32(header + 40),
      info: reader.u32(header + 44),
    })
  }
  return sections
}

function linkedStrings(reader: ByteReader, sections: SectionHeader[], section: SectionHeader) {
  const strings = sections[section.link]
  if (strings === undefined) {
    throw new MalformedLibraryError(`a section links to section ${section.link}, which is missing`)
  }
  return reader.slice(strings.offset, strings.size)
}

function readExportedSymbols(reader: ByteReader, sections: SectionHeader[]): Set<string> {
  const names = new Set<string>()
  for (const section of sections.filter(candidate => candidate.type === SHT_DYNSYM)) {
    const strings = linkedStrings(reader, sections, section)
    const symbols = reader.slice(section.offset, section.size)
    for (let at = 0; at + SYMBOL_SIZE <= symbols.length; at += SYMBOL_SIZE) {
      const info = symbols.u8(at + 4)
      const visibility = symbols.u8(at + 5) & 0x3
      const sectionIndex = symbols.u16(at + 6)
      const binding = info >> 4
      const defined = sectionIndex !== 0
      const visible = visibility === STV_DEFAULT || visibility === STV_PROTECTED
      if (defined && visible && (binding === STB_GLOBAL || binding === STB_WEAK)) {
        names.add(strings.cString(symbols.u32(at)))
      }
    }
  }
  return names
}

// Each Elf64_Verneed record names a file and links to its Elf64_Vernaux records, one per version
// needed from that file, through byte offsets relative to each record.
function readGlibcVersionsNeeded(reader: ByteReader, sections: SectionHeader[]): string[] {
  const versions = new Set<string>()
  for (const section of sections.filter(candidate => candidate.type === SHT_GNU_VERNEED)) {
    const strings = linkedStrings(reader, sections, section)
    const records = reader.slice(section.offset, section.size)
    let need = 0
    for (let index = 0; index < section.info; index += 1) {
      const auxiliaryCount = records.u16(need + 2)
      let auxiliary = need + records.u32(need + 8)
      for (let auxiliaryIndex = 0; auxiliaryIndex < auxiliaryCount; auxiliaryIndex += 1) {
        const name = strings.cString(records.u32(auxiliary + 8))
        if (GLIBC_VERSION.test(name)) versions.add(name)
        auxiliary += records.u32(auxiliary + 12)
      }
      need += records.u32(need + 12)
    }
  }
  return [...versions].sort(compareGlibcVersions)
}

/** Orders `GLIBC_<major>.<minor>[.<patch>]` names by their numbers, so 2.4 comes before 2.38. */
export function compareGlibcVersions(left: string, right: string): number {
  const leftParts = left
    .replace(/^GLIBC_/, '')
    .split('.')
    .map(Number)
  const rightParts = right
    .replace(/^GLIBC_/, '')
    .split('.')
    .map(Number)
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}
