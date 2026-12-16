# Godot

`@besuperstellar/stellar-build/godot` locates a pinned Godot editor, runs headless imports and tests, manages `.godot/extension_list.cfg`, parses `.gdextension` files, installs pinned export templates, and checks a GDExtension library's exports against its entry symbol.

## Finding Godot

`findGodot(env, { version, lockPath })` and every CLI command that runs Godot search in this order:

1. The `GODOT` environment variable.
2. A pinned entry for the current host in `pinned-files.json` named `godot-<version>-*` that defines an executable (fetched first if needed).
3. `godot` on `PATH`.

The editor must report a matching version. For example, `godot --headless --version` prints `4.7.2.stable.official.ed1daf0bf`, which matches `--version 4.7.2` and rejects `--version 4.7.20`.

A repository that pins the editor in `pinned-files.json` does not require a preinstalled copy of Godot:

```json
{
  "name": "godot-4.7.2-macos",
  "hosts": ["macos-arm64", "macos-x86_64"],
  "url": "https://github.com/godotengine/godot/releases/download/4.7.2-stable/Godot_v4.7.2-stable_macos.universal.zip",
  "sha256": "…",
  "size": 170622178,
  "unpack": { "format": "zip", "executable": "Godot.app/Contents/MacOS/Godot" }
}
```

To print the resolved path of the editor:

```sh
stellar-build godot version --version 4.7.2
```

This package's own `pinned-files.json` pins Godot 4.7.2 as `godot-4.7.2-macos` (the universal binary for both macOS architectures) and `godot-4.7.2-linux-x86_64`. The integration test in `test/godot-integration.test.ts` resolves Godot through that lock.

## Headless runs

```sh
# Import the project headless
stellar-build godot import --version 4.7.2

# Run headless and require a specific line in Godot's output
stellar-build godot run --version 4.7.2 --expect-line '[start] ready' -- --quit-after 30
```

Both commands invoke `godot --headless --path <project>` (defaulting to the current directory unless `--project` is passed) and stream Godot's output. A run fails if Godot exits with a non-zero code, terminates with a signal, exceeds `--timeout` (600 seconds by default), or omits a required `--expect-line`. The pure function `godotRunProblems(result, run)` evaluates these checks.

## Extension list and Godot 4.7.2's exit crash

Godot 4.7.2 crashes on exit during a headless run such as `--import` if its startup scan loaded a GDExtension that is not listed in `.godot/extension_list.cfg`. Godot prints `handle_crash: Program crashed with signal 11` and exits with `SIGABRT` (exit code 134 in a shell). Listing the extension in `.godot/extension_list.cfg` avoids the crash and exits 0.

To prevent this:

- `stellar-build godot import` and `stellar-build godot run` regenerate `.godot/extension_list.cfg` before starting Godot.
- `stellar-build godot extension-list` writes the file on its own, which is useful when a `Makefile` invokes Godot directly.

The generator scans every folder Godot sees for `.gdextension` files and writes their sorted `res://` paths, one per line, in the format Godot expects. The file is rewritten from scratch each time so removed extensions leave no stale entries. If no `.gdextension` files exist, `.godot/extension_list.cfg` is removed.

The scan follows symlinks as Godot's does (see [Scanning Godot-visible folders](#scanning-godot-visible-folders)). A test project that links a built addon in, such as `test/addons/example -> ../../build/addons/example`, gets the extension listed under the link's path and needs no list of its own.

## Export templates

Export templates are stored in `pinned-files.json` as `extract` entries in the `export-templates` group. Each template is fetched using HTTP range requests against the release's templates archive and verified by its own member SHA-256.

```sh
# Pin selected export templates from a Godot release
stellar-build godot export-templates lock --version 4.7.2-stable --only android_release.apk linux_release.x86_64

# Fetch pinned templates and copy them into Godot's export_templates directory
stellar-build godot export-templates install --version 4.7.2-stable

# Fetch and copy only the named templates, as a CI job that exports for one platform would
stellar-build godot export-templates install --version 4.7.2-stable --only linux_release.x86_64
```

- `lock` adds one entry per requested template plus `templates/version.txt`, named `godot-4.7.2-template-<file>`. Entries omit `path`, so files stay in the shared cache. Pass `--url` to read the templates archive from another address.
- `install` fetches the release's entries and copies any missing or changed files into Godot's templates directory (using Godot's dot-separated version name, such as `4.7.2.stable` for `4.7.2-stable`):
  - **macOS:** `~/Library/Application Support/Godot/export_templates/4.7.2.stable/`
  - **Linux:** `$XDG_DATA_HOME/godot/export_templates/4.7.2.stable/`, or `~/.local/share/godot/export_templates/4.7.2.stable/` if `XDG_DATA_HOME` is unset
- `install --only <name>…` fetches and copies only the named templates, plus `version.txt`. It takes the names `lock --only` takes, the members of the archive's `templates/` folder. A name the lock doesn't pin is a problem, and then nothing is fetched or copied. Templates an earlier install copied stay in Godot's folder.

Each template is fetched on its own by range, so a CI job that installs only its own templates downloads only those. When several jobs each keep the stellar-build cache between runs, key each job's cache on the templates it names, so no job restores the others' templates.

## Exporting for Android

Godot's Android export reads the JDK, Android SDK, and debug keystore paths from its editor settings. `@besuperstellar/stellar-build/android` provides `godotHomeLayout`, `androidEditorSettings`, and `godotToolEnvironment` to run exports with an isolated Godot home directory. See [docs/android.md](android.md).

## Checking a library's exports

Godot loads a GDExtension library and looks up one symbol in it: the `entry_symbol` its `.gdextension` names. Everything else the library exports is surface nobody asked for, and nothing else checks it, so a dependency bump that widens it passes every test.

```sh
# Sort each library's exports against the .gdextension's entry_symbol, and fail a leak
stellar-build godot library-exports build/bin/libexample.so build/bin/libexample.dylib --gdextension example.gdextension

# Also fail a library with more than 150 other exports
stellar-build godot library-exports build/bin/libexample.so --gdextension example.gdextension --max-other-exports 150
```

Each library, or each slice of a universal Mach-O library, gets one line, and its exports fall into four categories that add up to the total:

```
build/bin/libexample.so: 4255 exports: the entry symbol, 829 C++ runtime (global), 3425 C++ runtime (weak or unique), 0 other
```

- **The entry symbol.** A library that doesn't export it fails: Godot can't load it.
- **C++ runtime, global.** Names from the C++ standard library or its ABI (`std::…`, `__gnu_cxx::…`, `__cxxabiv1::…`, `__cxa_*`, `_Unwind_*`, operator new and delete) with `STB_GLOBAL` binding. Any of these fails the library: the C++ runtime was linked statically, and its symbols leak.
- **C++ runtime, weak or unique.** The same names with `STB_WEAK` or `STB_GNU_UNIQUE` binding. libstdc++'s headers give namespace `std` default visibility, so `-fvisibility=hidden` can't hide template code compiled from them, and every C++ library built against them exports some. On macOS, where libc++ is linked dynamically, every runtime name counts here.
- **Other.** Everything else: the library's own surface and its dependencies'. `--max-other-exports` puts a ceiling on it.

Binding is what separates a leak from ordinary header code. The GDExtension fixture in `test/fixtures/godot-cpp-extension/`, built with hidden visibility in `ubuntu:24.04` with g++ 13.3:

| Linux build                                                                | Total | Runtime, global | Runtime, weak or unique | Other |
| -------------------------------------------------------------------------- | ----: | --------------: | ----------------------: | ----: |
| godot-cpp `10.0.0-stable`                                                  | 4,255 |             829 |                   3,425 |     0 |
| `10.0.0-stable` with `-Wl,--exclude-libs=libstdc++.a:libgcc.a:libgcc_eh.a` |    67 |               0 |                      66 |     0 |
| godot-cpp `2bb1acf6`, which holds #2066                                    |    67 |               0 |                      66 |     0 |

godot-cpp links libstdc++ statically on Linux, and before godot-cpp #2066 nothing kept its symbols out of the library's exports. Until a release holds the fix, link the extension with `-Wl,--exclude-libs=libstdc++.a:libgcc.a:libgcc_eh.a` ([docs/godot-api.md](godot-api.md#pinning-godot-cpps-source)). On macOS, both pins export the entry symbol alone.

The ceiling counts `other` only. The weak and unique runtime count is how the compiler instantiated the standard library's templates, which a repository doesn't choose, and it should move with the compiler; `other` is what the repository and its dependencies export. Which exports a library may keep beyond the entry symbol, and the ceiling, are each repository's choice.

- **A false positive.** A specialization of a `std` template, such as `std::hash<Example>::operator()`, defined in a `.cpp` file with default visibility, is a global name in `std`, so it fails as a leak. Hidden visibility, or defining it inline in a header, fixes it.
- **What exports cost under Godot.** Godot 4.7.2 opens extensions with `RTLD_NOW | RTLD_DEEPBIND` (`drivers/unix/os_unix.cpp`), so one extension's exports can't satisfy another's lookups. Exports still cost size and load time, and glibc binds unique symbols once for the whole process whatever the flags. A host without `RTLD_DEEPBIND`, such as an ASan build of Godot or a test harness, gets none of that protection.

From TypeScript, `libraryExports(library, entrySymbol)` and `libraryExportProblems(path, exports, limits)` in `@besuperstellar/stellar-build/native-library` give the same result ([docs/native-library.md](native-library.md)).

## Programmatic helpers

### Scanning Godot-visible folders

`godotVisibleFolders(projectRoot)` yields `projectRoot` followed by every subdirectory that Godot scans. Following Godot's own rules, it skips dot-folders and subdirectories containing `.gdignore` or `project.godot`. A `node_modules` directory is yielded so callers can check for it, but its subdirectories are not entered; the extension list still reads the files directly inside it.

Symlinks count as what they point at, as in Godot 4.7.2's `DirAccessUnix::get_next`, which follows a link with `stat()`:

- **A symlinked folder is entered** under the link's path, even when it points outside the project, and the same skip rules apply inside it. Two links to one folder are two paths to Godot, so both are scanned.
- **A symlinked file is a file,** so a `.gdextension` link is listed by its path through the link.
- **A broken link is ignored.** Godot lists it as a file, but a `.gdextension` that can't be read is no extension to list.
- **A loop of links is entered once.** A folder whose real path is already among the folders above it is not entered again. Godot has no such guard and follows a loop until the path is too long.

The scan follows links because its job is to predict Godot. stellar-build's own installs still refuse them: `unzip` entries reject symlink members and `unpack` keeps every link inside its destination ([docs/pinned-files.md](pinned-files.md)), and `release zip` rejects symlinks in its trees ([docs/publishing.md](publishing.md)).

### Parsing `.gdextension` files

- `parseGdextension(text)` parses the `[configuration]`, `[libraries]`, and `[dependencies]` sections. Missing `entry_symbol` or `compatibility_minimum` values are returned as `null` so repositories can enforce their own requirements.
- `selectLibraryForFeatures(gdextension, features)` picks the library matching Godot 4.7.2's `find_extension_library` rules: among `[libraries]` keys whose feature tags are all present in `features`, it picks the key with the most tags, breaking ties by taking the first key. For example, the macOS arm64 editor provides `macos`, `arm64`, `debug`, and `editor`, among other tags.
- `namedFiles(gdextension)` lists every library and dependency path referenced in the file across all feature tag combinations.
- `resolveGdextensionPath(gdextensionPath, named)` converts a referenced path into a project-relative path. Godot resolves `res://` paths from the project root and plain relative paths from the `.gdextension` file's directory.
