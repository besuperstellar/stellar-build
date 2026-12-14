import { ByteReader, MalformedLibraryError } from './byte-reader.ts'

export type MachOArchitecture = {
  cpu: 'arm64' | 'x86_64'
  /** The macOS version the library needs, such as `12.0`, or null when it names none. */
  minimumMacos: string | null
  /** The names the library exports, with the leading underscore the C compiler adds (`_main`). */
  exportedSymbols: Set<string>
}

export type MachOLibrary = { format: 'mach-o'; architectures: MachOArchitecture[] }

const FAT_MAGIC = 0xcafebabe
const FAT_MAGIC_64 = 0xcafebabf
const MH_MAGIC_64 = 0xfeedfacf
const MH_MAGIC = 0xfeedface
const CPUS = new Map<number, MachOArchitecture['cpu']>([
  [0x01000007, 'x86_64'],
  [0x0100000c, 'arm64'],
])
const LC_SYMTAB = 0x2
const LC_VERSION_MIN_MACOSX = 0x24
const LC_BUILD_VERSION = 0x32
const LC_DYLD_EXPORTS_TRIE = 0x80000033
const PLATFORM_MACOS = 1
const N_STAB = 0xe0
const N_PEXT = 0x10
const N_TYPE = 0x0e
const N_SECT = 0x0e
const N_EXT = 0x01
const NLIST_64_SIZE = 16

// Java class files also start with 0xcafebabe followed by a version of 45 or more in bytes 4-7,
// whereas Mach-O universal binaries hold at most a few architectures.
const MOST_UNIVERSAL_ARCHITECTURES = 16

/** Returns how `bytes` start: a universal binary, a 64-bit or 32-bit Mach-O file, or neither. */
export function machOKind(bytes: Uint8Array): 'universal' | 'thin' | 'thin-32-bit' | null {
  if (bytes.length < 8) return null
  const reader = new ByteReader(bytes, false)
  const magic = reader.u32(0)
  if (magic === FAT_MAGIC || magic === FAT_MAGIC_64) {
    const count = reader.u32(4)
    return count >= 1 && count <= MOST_UNIVERSAL_ARCHITECTURES ? 'universal' : null
  }
  const littleEndianMagic = new ByteReader(bytes, true).u32(0)
  if (littleEndianMagic === MH_MAGIC_64) return 'thin'
  if (littleEndianMagic === MH_MAGIC) return 'thin-32-bit'
  return null
}

/**
 * Reads a thin 64-bit or a universal Mach-O file's architectures. Throws `MalformedLibraryError`
 * for any other file, or one with headers that point past its end.
 */
export function readMachO(bytes: Uint8Array): MachOLibrary {
  const kind = machOKind(bytes)
  if (kind === 'thin') {
    return { format: 'mach-o', architectures: [readThin(new ByteReader(bytes, true))] }
  }
  if (kind !== 'universal') throw new MalformedLibraryError('not a 64-bit or universal Mach-O file')
  const header = new ByteReader(bytes, false)
  const is64 = header.u32(0) === FAT_MAGIC_64
  const entrySize = is64 ? 32 : 20
  const architectures: MachOArchitecture[] = []
  for (let index = 0; index < header.u32(4); index += 1) {
    const entry = 8 + index * entrySize
    const offset = is64 ? header.u64(entry + 8) : header.u32(entry + 8)
    const size = is64 ? header.u64(entry + 16) : header.u32(entry + 12)
    const slice = new ByteReader(bytes, true).slice(offset, size)
    if (machOKind(slice.bytes) !== 'thin') {
      throw new MalformedLibraryError(`architecture ${index} isn't a 64-bit Mach-O file`)
    }
    architectures.push(readThin(slice))
  }
  return { format: 'mach-o', architectures }
}

function readThin(reader: ByteReader): MachOArchitecture {
  const cpuType = reader.u32(4)
  const cpu = CPUS.get(cpuType)
  if (cpu === undefined) {
    throw new MalformedLibraryError(
      `a Mach-O file for CPU type 0x${cpuType.toString(16)}: only arm64 and x86_64 are read`,
    )
  }
  const commandCount = reader.u32(16)
  let buildVersion: string | null = null
  let versionMin: string | null = null
  let exportsTrie: ByteReader | null = null
  let symbolTable: { symbols: ByteReader; strings: ByteReader } | null = null
  let command = 32
  for (let index = 0; index < commandCount; index += 1) {
    const type = reader.u32(command)
    const size = reader.u32(command + 4)
    if (size < 8) throw new MalformedLibraryError(`load command ${index} is ${size} bytes long`)
    if (type === LC_BUILD_VERSION && reader.u32(command + 8) === PLATFORM_MACOS) {
      buildVersion = machOVersion(reader.u32(command + 12))
    } else if (type === LC_VERSION_MIN_MACOSX) {
      versionMin = machOVersion(reader.u32(command + 8))
    } else if (type === LC_DYLD_EXPORTS_TRIE) {
      exportsTrie = reader.slice(reader.u32(command + 8), reader.u32(command + 12))
    } else if (type === LC_SYMTAB) {
      const count = reader.u32(command + 12)
      symbolTable = {
        symbols: reader.slice(reader.u32(command + 8), count * NLIST_64_SIZE),
        strings: reader.slice(reader.u32(command + 16), reader.u32(command + 20)),
      }
    }
    command += size
  }
  let exportedSymbols = new Set<string>()
  if (exportsTrie !== null) {
    exportedSymbols = readExportsTrie(exportsTrie)
  } else if (symbolTable !== null) {
    exportedSymbols = readExternalSymbols(symbolTable.symbols, symbolTable.strings)
  }
  return { cpu, minimumMacos: buildVersion ?? versionMin, exportedSymbols }
}

/** Returns a version packed as `xxxx.yy.zz` in nibbles, as `otool` prints it: `12.0`, `10.13.4`. */
function machOVersion(packed: number): string {
  const major = packed >>> 16
  const minor = (packed >>> 8) & 0xff
  const patch = packed & 0xff
  return patch === 0 ? `${major}.${minor}` : `${major}.${minor}.${patch}`
}

// Each exports trie node stores a terminal size, terminal bytes, a child count, and edge-string
// plus child-offset pairs. A nonzero terminal size marks the accumulated prefix as exported.
function readExportsTrie(trie: ByteReader): Set<string> {
  const names = new Set<string>()
  if (trie.length === 0) return names
  const visited = new Set<number>()
  const pending: { offset: number; prefix: string }[] = [{ offset: 0, prefix: '' }]
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (visited.has(node.offset)) throw new MalformedLibraryError('the exports trie has a cycle')
    visited.add(node.offset)
    const terminal = trie.uleb128(node.offset)
    if (terminal.value > 0) names.add(node.prefix)
    let at = terminal.next + terminal.value
    const childCount = trie.u8(at)
    at += 1
    for (let index = 0; index < childCount; index += 1) {
      const edge = trie.cString(at)
      at += new TextEncoder().encode(edge).length + 1
      const child = trie.uleb128(at)
      at = child.next
      pending.push({ offset: child.value, prefix: node.prefix + edge })
    }
  }
  return names
}

function readExternalSymbols(symbols: ByteReader, strings: ByteReader): Set<string> {
  const names = new Set<string>()
  for (let at = 0; at + NLIST_64_SIZE <= symbols.length; at += NLIST_64_SIZE) {
    const type = symbols.u8(at + 4)
    const external = (type & N_EXT) !== 0 && (type & N_PEXT) === 0
    if ((type & N_STAB) === 0 && external && (type & N_TYPE) === N_SECT) {
      names.add(strings.cString(symbols.u32(at)))
    }
  }
  return names
}
