# Changelog

## 0.3.0

This is a minor version: it adds the `addons` and `assets` modules, subcommands, and published JSON Schemas.

- `stellar-build addons sync [--check]` walks transitive `godotAddon` manifests across `node_modules/` (including
  pnpm's non-hoisted `.pnpm/` layout without `require.resolve`), stages changed addons atomically with
  `COPYFILE_FICLONE`, preserves authored addon folders, materializes transitive and root `assets.lock.json`
  binaries, writes `.stellar-build/tsconfig.addons.json` and `node_modules/.gdignore`, refreshes
  `.godot/extension_list.cfg`, and updates `[editor_plugins]` and `[typescript]` in `project.godot`.
- `stellar-build addons pack [--package <folder>] [--check | --stage <folder> | --pack-destination <folder>]`
  validates `godotAddon`, `.gdextension` binary completeness, Git LFS pointer absence, `.import` `source_file`
  coverage, and `imports`, `editorPlugins`, and `types` targets, and stages or writes reproducible `.tgz` archives
  stripped of `*.test.ts`, `*.config.ts`, `__fixtures__/`, excluded patterns, and binary files locked in
  `assets.lock.json`.
- `stellar-build addons link <checkout-or-folder> [<target>]` and `stellar-build addons unlink (<folder> | --all)`
  manage local symlink overrides in `.stellar-build/addons-links.json` for single addon packages and
  multi-package workspaces.
- `stellar-build assets push`, `stellar-build assets pull`, and `stellar-build assets check` upload, materialize,
  and verify per-file SHA-256 binary assets in `s3://` or `https://` content-addressed stores (`<store>/<ab>/<sha256>`)
  through the shared `~/.cache/stellar-build/files/<sha256>` cache while preserving unsaved local edits in
  authored folders across `jj` revision switches.
- `@besuperstellar/stellar-build/addons` and `@besuperstellar/stellar-build/assets` programmatic entry points, plus
  `missingGdextensionFilesFromTree` and `gitLfsPointerPathsFromTree` shared with `release zip`.
- Published JSON Schemas `schemas/godot-addon.schema.json` and `schemas/assets-lock.schema.json`, and `$id` URLs
  naming 0.3.0.

## 0.2.1

- The library reader's WebAssembly is inside the package's JavaScript, as base64, so a bundle of code that reads
  libraries, through `readNativeLibrary` or the commands that call it, runs without `library-reader.wasm` beside it.
- The bundle carries the MIT notice of the crates compiled into the reader, in an `@license` comment, which esbuild
  and terser keep.
- `dist/native-library/library-reader.wasm` is gone. `dist/native-library/THIRD_PARTY_LICENSES.md` still ships.
- The JSON Schemas' `$id` names 0.2.1.

## 0.2.0

This is a minor version: `InspectedPackage`'s native library headers changed, as `docs/publishing.md` requires
before 1.0.

- `stellar-build godot library-exports <library>… --gdextension <file> [--max-other-exports <n>]` sorts each
  library's exports against the `.gdextension`'s `entry_symbol`: the entry symbol, C++ runtime names with global
  binding, C++ runtime names with weak or unique binding, and other exports. It fails a library that lacks the entry
  symbol, leaks the C++ runtime (global binding), or exceeds the ceiling on other exports.
- `ElfLibrary` gains `weakExportedSymbols` and `uniqueExportedSymbols`, which `android inspect --json` prints as
  arrays.
- `exportedSymbolNames`, `isCxxRuntimeName`, `libraryExports` and `libraryExportProblems` in
  `@besuperstellar/stellar-build/native-library`.
- The godot-cpp guide in `docs/godot-api.md` links Linux extensions with
  `-Wl,--exclude-libs=libstdc++.a:libgcc.a:libgcc_eh.a`: godot-cpp `10.0.0-stable` leaks libstdc++ into their
  exports, which godot-cpp #2066 fixes after that release.
- `readNativeLibrary` reads headers with the object crate, compiled to WebAssembly and bundled in the package as
  `dist/native-library/library-reader.wasm`, with the licenses of the crates it holds beside it. stellar-build's own
  ELF and Mach-O parser is gone. npm dependencies are unchanged.
- ELF `exportedSymbols` now includes symbols with `STB_GNU_UNIQUE` binding, which g++ gives to statics in inline
  functions and some template members. That changes `android inspect --json` output and `exportedSymbols`
  expectations for libraries that have them.
- A Mach-O slice with an exports trie in `LC_DYLD_INFO` or `LC_DYLD_INFO_ONLY` reads its exports from that trie, not
  from `LC_SYMTAB`.
- The problem for a malformed library reads `malformed: <the parser's message>`. The problems for files that aren't
  read (32-bit, big-endian, another machine or CPU, neither format) are unchanged, and a universal file with a 32-bit
  slice gets the 32-bit Mach-O problem.
- The JSON Schemas' `$id` names 0.2.0.

## 0.1.4

- `stellar-build native-library floor <library>… [--macos <version>] [--glibc <version>]` prints what each library
  requires and checks it against the floor for its format: every Mach-O slice's `minos` against `--macos`, an ELF
  library's highest glibc against `--glibc`. A slice with no `minos`, or a library whose format has no floor, is a
  problem. It exits 2 for a file it can't read as a library.
- `libraryRequirements` and `libraryFloorProblems` in `@besuperstellar/stellar-build/native-library`, which the
  command uses.
- `compareVersions` in `@besuperstellar/stellar-build/native-library` orders versions by their numbers, so 2.4 comes
  before 2.38 and 12 equals 12.0. stellar-build's glibc and Android build-tools orderings use it.
- `godot export-templates install --only <name>…` fetches and copies only the named templates, plus `version.txt`,
  so a CI job that exports for one platform downloads only its templates. It takes the names `lock --only` takes,
  and a name the lock doesn't pin is a problem. Without `--only`, it installs every pinned template, as before.
- `requestedTemplateNames` and `selectNamedTemplates` in `@besuperstellar/stellar-build/godot`.
- The JSON Schemas' `$id` names 0.1.4.

## 0.1.3

- `android toolchain` prints `ANDROID_SDK_ROOT=` with the same path as `ANDROID_HOME`, and `godotToolEnvironment`
  sets it, so the Android Gradle plugin no longer sees two SDKs when a runner's `ANDROID_SDK_ROOT` names one that
  lacks a pinned package. GitHub's `ubuntu-24.04` runners do.
- `android toolchain` now prints three lines; a caller that reads exactly two needs updating.
- `androidToolchainVariables` in `@besuperstellar/stellar-build/android` returns the variables that name a
  toolchain, for callers that start Gradle themselves.
- The JSON Schemas' `$id` names 0.1.3.

## 0.1.2

- `godotVisibleFolders` and the extension list follow symlinks as Godot 4.7.2's scan does: a symlinked folder is
  entered under the link's path, and a `.gdextension` that is a link is listed. A project that links a built addon
  in now gets the extension list Godot needs, where 0.1.1 wrote a shorter one, or removed it. A loop of links is
  entered once, and a broken link is ignored.
- The extension list skips dot-files, as Godot does.
- The JSON Schemas' `$id` names 0.1.2.

## 0.1.1

- The README, which npm shows on the package's page: a quick start from pinning Godot to a headless import,
  installing with npm or pnpm, the supported hosts and the tools some commands need, and a working example of the
  programmatic API. Every import is a subpath, such as `@besuperstellar/stellar-build/native-library`.
- The JSON Schemas' `$id` names 0.1.1.

## 0.1.0

The first version.

- `@besuperstellar/stellar-build/archives`: zip reading from files and by HTTP range requests, ZIP64 and symlinks
  included; reproducible zip writing; unpacking `.tar.gz` and `.zip`.
- `@besuperstellar/stellar-build/pinned-files`: `pinned-files.json` and its JSON Schema; `fetch`, `lock`,
  `mark-local` and `pinned-path`; the shared cache, with resumed downloads and one writer per hash.
- `@besuperstellar/stellar-build/native-library`: ELF and Mach-O headers.
- `@besuperstellar/stellar-build/godot`: the folders Godot scans, `.gdextension` files, finding a pinned or
  installed Godot, headless runs that write the extension list first, export templates pinned by SHA-256.
- `@besuperstellar/stellar-build/godot-api`: `godot api`, which derives `extension_api.json` and
  `gdextension_interface.json` from the pinned Godot editor into the cache; strict Zod schemas of both files and
  their types; `godotCppCmakeArguments`, the flags that build godot-cpp against them.
- `@besuperstellar/stellar-build/android`: `android lock-sdk`, `setup`, `toolchain` and `inspect`;
  `InspectedPackage` and the expectation file with its JSON Schema; Godot's Android export settings.
- `@besuperstellar/stellar-build/release`, `publish` and `web-export`: `release zip`, `publish` and `serve-web`.
