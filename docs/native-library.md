# Native libraries

`@besuperstellar/stellar-build/native-library` reads the headers of ELF and Mach-O libraries, compares versions, and checks a library against the oldest macOS or glibc a release supports. It knows nothing of Godot, Android, or any repository: callers decide which libraries to check and which floors apply.

## Reading a library

`readNativeLibrary(bytes)` reads a 64-bit little-endian ELF library (x86_64 or aarch64) or a Mach-O library (thin or universal, x86_64 and arm64 slices). It returns `{ problem }` for anything else: a 32-bit file, a big-endian ELF file, another machine or CPU, a file that is neither format, or one that is malformed or cut short.

- **ELF:** `machine`; the `p_align` of each `PT_LOAD` segment (`loadAlignments`); the exported symbols; and the `GLIBC_*` versions `.gnu.version_r` names (`glibcVersionsNeeded`, lowest first). Other version names, such as `GLIBCXX_*` from libstdc++ and `GLIBC_PRIVATE`, are dropped.
  - A symbol is exported when `.dynsym` defines it with global, weak or unique (`STB_GNU_UNIQUE`) binding and default or protected visibility. Unique binding matters most: glibc binds a unique symbol once for the whole process, even in a library opened with `RTLD_LOCAL`. g++ gives it to statics in inline functions and to some template members.
- **Mach-O:** one entry per slice, with its `cpu`, its exported symbols, and `minimumMacos`: the oldest macOS it runs on (`minos`). That comes from `LC_BUILD_VERSION` when it names macOS, else from `LC_VERSION_MIN_MACOSX`. A slice built for another platform, such as iOS, has `minimumMacos: null`.
  - The exported symbols are the names in the dyld exports trie, from `LC_DYLD_EXPORTS_TRIE`, `LC_DYLD_INFO` or `LC_DYLD_INFO_ONLY`: what `dyld` binds against. A slice with none of those commands falls back to the symbols `LC_SYMTAB` marks external, not private external, and defined in a section. Names keep the leading underscore the C compiler adds (`_main`).

### How the headers are read

The [object](https://github.com/gimli-rs/object) crate does the parsing. It's compiled to WebAssembly from `native/library-reader/` and bundled in the package as `library-reader.wasm`, so reading a library needs no tool on the host, works the same on macOS and Linux, and reads bytes in memory, such as a `.so` inside an APK.

The module reports facts only, as JSON that `ReaderOutputSchema` (`src/native-library/reader-output.ts`) checks: each ELF symbol's binding and visibility numbers, each Mach-O load command's values. stellar-build's rules apply in TypeScript, in `nativeLibraryFromReader`: which formats it reads, what counts as exported, which versions are glibc's. So another parser could replace the object crate by reporting the same JSON. `test/fixtures/native-libraries/reader-output/` records what the module reports for each fixture, and is the test such a replacement must pass.

Each library is read by a fresh instance of the module, so a library that makes the parser fail can't affect the next one. A parser failure is reported as `malformed: <message>`. The text after `malformed:` is the parser's own, and may change with it.

Nothing yet bounds how long the module runs or how much memory it takes. A corrupt library that sent the parser into a loop would hang the call, and one that names a huge size could make the module use a lot of memory, up to WebAssembly's 4 GB limit. The object crate guards its exports-trie walk against cycles.

`highestGlibc(library)` returns the newest glibc an ELF library needs, such as `2.38`, or null for a Mach-O library or one that names no glibc version. `hostGlibcVersion()` returns the glibc this process runs on, or null off glibc.

## Comparing versions

`compareVersions(left, right)` orders versions part by part, splitting on `.` and `-`:

- Two numeric parts compare as numbers, so `2.4` comes before `2.38`. Compared as strings, `2.4` would sort after `2.38`.
- A missing part counts as `0` beside a numeric one, so `12` equals `12.0`.
- Any other pair compares as text, and a missing part counts as an empty string, so `35.0.0` comes before `35.0.0-rc1`.

## Checking floors

A release's libraries must load on the oldest system it supports. That system is the floor:

- **Mach-O:** every slice's `minos` must be present and no newer than the macOS floor. A universal library's x86_64 slice can need an older macOS than its arm64 slice, and each must load on its own architecture, so every slice is checked. A slice with no `minos` fails, since it may be built for another platform.
- **ELF:** the highest glibc the library needs must be no newer than the glibc floor. A library that names no glibc version passes.
- **A library whose format has no floor fails,** so passing `--glibc` alone for a `.dylib` can't make a check pass silently.

The ELF check covers glibc only. A C++ library built with a newer GCC can also need a newer libstdc++ (`GLIBCXX_3.4.30`), which this check doesn't see.

```sh
# Check a release's libraries in one call: each Mach-O slice against --macos, each ELF library against --glibc
stellar-build native-library floor build/libexample.dylib build/libexample.x86_64.so --macos 12.0 --glibc 2.35
```

The command prints what each library requires, then every problem:

```
build/libexample.dylib: macOS 10.13 (x86_64), macOS 12.0 (arm64)
build/libexample.x86_64.so: glibc 2.38
build/libexample.x86_64.so requires glibc 2.38, newer than the floor 2.35
```

It exits 0 when every library is within its floor, 1 when one isn't, and 2 for a usage error or a file it can't read as a library.

From TypeScript, `libraryRequirements(library)` returns what a library requires as data, and `libraryFloorProblems(path, library, { macos, glibc })` returns the problems. It reports a floor that isn't a version such as `12.0` as a problem too.

Which architectures a release must ship, and which libraries it must hold, stay with each repository ([docs/responsibilities.md](responsibilities.md)).
