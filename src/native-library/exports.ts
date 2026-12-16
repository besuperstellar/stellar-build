import type { MachOArchitecture, NativeLibrary } from './native-library.ts'

/**
 * One ELF library, or one Mach-O slice, its exports sorted into categories that add up to `total`:
 * `Number(entrySymbolExported) + globalCxxRuntime.length + weakOrUniqueCxxRuntime + other`.
 */
export type LibraryExports = {
  /** `elf`, or the Mach-O slice's CPU. */
  part: 'elf' | MachOArchitecture['cpu']
  /** The symbol the loader looks up, as ELF spells it, without a Mach-O underscore. */
  entrySymbol: string
  total: number
  entrySymbolExported: boolean
  /** C++ runtime names with global binding, sorted: a statically linked C++ runtime leaking. ELF only. */
  globalCxxRuntime: string[]
  /** C++ runtime names with weak or unique binding, and every one on Mach-O. Header code produces these too. */
  weakOrUniqueCxxRuntime: number
  /** Every other export but the entry symbol. */
  other: number
}

/**
 * A ceiling on a library's exports, on `other` only: the runtime counts depend on how the compiler
 * instantiates the standard library, which a repository doesn't choose.
 */
export type LibraryExportLimits = { maxOtherExports?: number }

const CXX_RUNTIME_NAME = new RegExp(
  [
    // An Itanium-mangled name whose outermost scope is std (St, or the abbreviations Sa, Sb, Ss, Si,
    // So, Sd), __gnu_cxx or __cxxabiv1. Before the scope may come: special names (TV, TI, TS, TT, TC),
    // thunks (Th, Tv), guard variables (GV), transactional clones (GTt), local entities (Z), and N with
    // its qualifiers. libc++'s std::__1 starts with St too.
    String.raw`^_Z(?:GTt|GV|T[CISTV]|Thn?\d+_|Tvn?\d+_n?\d+_|Z)*(?:N[rVKRO]*)?(?:St|S[abiosd]|9__gnu_cxx|10__cxxabiv1)`,
    // Operator new and delete.
    '^_Z(?:n[wa]|d[la])',
    // libstdc++'s transactional-memory helpers, which sit outside std.
    String.raw`^_Z\d+_txnal_`,
    // The C++ ABI's C names: exceptions, unwinding, dynamic_cast, and libstdc++'s demangler.
    '^(?:__cxa_|__gxx_|_Unwind_|__dynamic_cast$|__gcclibcxx_)',
  ].join('|'),
)

/**
 * Determines if a name, as ELF spells it, belongs to the C++ standard library or its runtime ABI.
 * libgcc's arithmetic helpers, such as `__udivti3`, don't: a library that exports them counts them
 * as other exports.
 */
export function isCxxRuntimeName(name: string): boolean {
  return CXX_RUNTIME_NAME.test(name)
}

/** Sorts each part of a library's exports into categories, against the one symbol its loader looks up. */
export function libraryExports(library: NativeLibrary, entrySymbol: string): LibraryExports[] {
  if (library.format === 'elf') {
    return [
      sortExports('elf', library.exportedSymbols, entrySymbol, name =>
        library.weakExportedSymbols.has(name) || library.uniqueExportedSymbols.has(name)
          ? 'weak-or-unique'
          : 'global',
      ),
    ]
  }
  // Mach-O names carry the underscore the C compiler adds, and macOS links libc++ dynamically, so
  // runtime names there come from the headers.
  return library.architectures.map(architecture =>
    sortExports(
      architecture.cpu,
      new Set([...architecture.exportedSymbols].map(name => name.replace(/^_/, ''))),
      entrySymbol,
      () => 'weak-or-unique',
    ),
  )
}

function sortExports(
  part: LibraryExports['part'],
  names: ReadonlySet<string>,
  entrySymbol: string,
  runtimeBinding: (name: string) => 'global' | 'weak-or-unique',
): LibraryExports {
  const globalCxxRuntime: string[] = []
  let weakOrUniqueCxxRuntime = 0
  let other = 0
  for (const name of names) {
    if (name === entrySymbol) continue
    if (!isCxxRuntimeName(name)) other += 1
    else if (runtimeBinding(name) === 'global') globalCxxRuntime.push(name)
    else weakOrUniqueCxxRuntime += 1
  }
  return {
    part,
    entrySymbol,
    total: names.size,
    entrySymbolExported: names.has(entrySymbol),
    globalCxxRuntime: globalCxxRuntime.sort(),
    weakOrUniqueCxxRuntime,
    other,
  }
}

const LEAK_REMEDY =
  'the C++ runtime is linked statically and its symbols leak. For libstdc++, link with ' +
  '-Wl,--exclude-libs=libstdc++.a:libgcc.a:libgcc_eh.a'

/** Returns every problem with one part of a library's exports, naming `path` and a Mach-O slice's CPU. */
export function libraryExportProblems(
  path: string,
  exports: LibraryExports,
  limits: LibraryExportLimits,
): string[] {
  const where = exports.part === 'elf' ? path : `${path} (${exports.part})`
  const problems: string[] = []
  if (!exports.entrySymbolExported) {
    problems.push(`${where} doesn't export the entry symbol ${exports.entrySymbol}`)
  }
  if (exports.globalCxxRuntime.length > 0) {
    const examples = exports.globalCxxRuntime.slice(0, 5).join(', ')
    problems.push(
      `${where} exports ${exports.globalCxxRuntime.length} C++ runtime symbols with global binding, ` +
        `such as ${examples}: ${LEAK_REMEDY}`,
    )
  }
  if (limits.maxOtherExports !== undefined && exports.other > limits.maxOtherExports) {
    problems.push(
      `${where} exports ${exports.other} other symbols, more than --max-other-exports ${limits.maxOtherExports}`,
    )
  }
  return problems
}
