# Changelog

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
