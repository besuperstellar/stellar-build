# Godot's API

`@besuperstellar/stellar-build/godot-api` derives Godot's GDExtension API files from the pinned Godot editor, validates them against strict Zod schemas, and outputs the CMake flags `godot-cpp` needs to build against them.

## Why derive the API from the pinned editor

Godot describes its GDExtension API in two JSON files dumped into the working directory:

- `godot --dump-extension-api` writes `extension_api.json`: classes, methods and their hashes, built-in types and layouts, enums, utility functions, singletons, and native structures.
- `godot --dump-gdextension-interface-json` writes `gdextension_interface.json`: the C function interface that GDExtensions call.

Both dumps depend solely on the editor binary. Godot 4.7.2 produces byte-identical dumps on macOS and Linux x86_64, and repeated runs produce identical bytes. Once a repository pins its editor by SHA-256 in `pinned-files.json`, the API is already pinned. Repositories do not need to commit a separate copy of the API files.

Committed copies and bundled copies drift easily. For instance, `godot-cpp` bundles `extension_api-4-7.json` keyed only by minor version: its header names 4.7.0, and even when its sections match 4.7.2, nothing guarantees they stay aligned with later 4.7 patch releases. Manual dumps only update when someone remembers to regenerate them.

## CLI usage and cache behavior

```sh
# Print the cache folder holding both API files (e.g. ~/.cache/stellar-build/godot-api/c58a24e3…)
stellar-build godot api

# Select a specific editor when pinned-files.json pins more than one Godot version
stellar-build godot api --version 4.7.2

# Print the two CMake flags for godot-cpp, one per line
stellar-build godot api --cmake-arguments
```

`godot api` uses only the Godot editor pinned for this host in the lock file (`--lock`, defaulting to `pinned-files.json`): an entry named `godot-<version>-*` with an executable, using the same matching rules as `findGodot` (see [docs/godot.md](godot.md)). Without `--version`, the lock must pin exactly one editor for this host. `GODOT` and `PATH` are never consulted because an unpinned local editor could produce a different API.

### Cache path and generation

The API files live in `<cache>/godot-api/<sha256>/`, where `<sha256>` is the editor entry's download SHA-256 (see [docs/pinned-files.md](pinned-files.md)). Upgrading to a new Godot editor produces a new folder path, which causes CMake to reconfigure automatically.

If both files already exist in that folder, `godot api` prints the folder path immediately without fetching or running Godot.

Otherwise, `godot api` performs the following steps:

1. Fetches the pinned editor.
2. Reads its version string with `godot --headless --version`.
3. Runs `godot --headless --dump-extension-api --dump-gdextension-interface-json` in a temporary folder beside the destination, with no project loaded.
4. Validates both files against the Zod schemas and checks that the dump matches the editor version:
   - The dump header formats the version as `major.minor[.patch].status.build` (omitting `.0` when patch is 0), such as `4.7.2.stable.official`.
   - `header.version_full_name` must equal `Godot Engine v` followed by that version string.
   - The last line of `--version` must start with that version string followed by a dot, such as `4.7.2.stable.official.ed1daf0bf`.
5. Atomically renames the temporary folder into `<cache>/godot-api/<sha256>/`.

If two processes dump the same editor at once, the second rename sees the finished folder and removes its temporary copy. If the destination folder exists but is missing one of the two files (for example, after manual deletion), `godot api` detects the incomplete folder after the rename, reports its path so you can delete it, and exits 2.

The dumped files remain byte-for-byte as Godot wrote them. `godot-cpp`'s `make_interface_header.py` re-serializes `gdextension_interface.json` with Python's `json.dumps(data, indent=4)` and fails if the output differs from the file on disk.

### Exit codes

| Exit code | Meaning                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------- |
| `0`       | Success; prints the folder path or CMake arguments to stdout                                              |
| `1`       | The dump run failed, or a dumped file failed schema or version validation                                 |
| `2`       | No matching editor pin, ambiguous lock without `--version`, fetch failed, launch failed, or partial cache |

On failure, stdout stays empty. All diagnostics and Godot's output from a failed run go to stderr.

From TypeScript, call `deriveGodotApi(env, { lockPath, version })`. Its pure planning and validation helpers are exported as `planGodotApiDump` and `godotApiDumpProblems`.

## Schemas and parsing

```ts
import { readGodotApi } from '@besuperstellar/stellar-build/godot-api'

const api = await readGodotApi(folder)
if ('problems' in api) throw new Error(api.problems.join('\n'))
const refCounted = api.extensionApi.classes.filter(apiClass => apiClass.is_refcounted)
```

Key design choices for the schemas:

- **Full coverage.** `ExtensionApiSchema` covers every section of `extension_api.json` written by Godot 4.7. `GdextensionInterfaceSchema` covers `gdextension_interface.json`.
- **Strict objects.** Unknown fields fail parsing so format changes in newer Godot releases stop early instead of generating broken bindings. Fields added by `--dump-extension-api-with-docs` are also rejected.
- **Exact optionality.** Fields are optional wherever Godot 4.7.2's dumper (`core/extension/extension_api_dump.cpp`) writes them conditionally, even if every entry in 4.7.2 happens to include them.
- **64-bit integer precision.** `parseExtensionApi` parses integers outside `Number.MAX_SAFE_INTEGER` (such as `INT64_MIN` and `INT64_MAX` in `global_constants`) directly from the source text as `bigint`. A 64-bit field accepts `number | bigint`, and an unsafe integer arriving as a rounded `number` fails validation. Method hashes are validated as 32-bit unsigned integers.
- **Parity with Godot's JSON Schema.** `GdextensionInterfaceSchema` is tested via `ajv` against Godot 4.7.2-stable's `core/extension/gdextension_interface.schema.json` in `test/fixtures/godot-api/`.
- **Inferred TypeScript types.** `ExtensionApi`, `GdextensionInterface`, and named sub-types (`ExtensionApiClass`, `ExtensionApiMethod`, `ExtensionApiArgument`, `GdextensionInterfaceFunction`, and others) are inferred with `z.infer` and exported alongside their schemas (such as `ExtensionApiClassSchema`). Binding generators can import these types directly.

`parseExtensionApi(text)` and `parseGdextensionInterface(text)` are pure functions that return either the parsed structure or every validation problem found. `readGodotApi(folder)` reads `EXTENSION_API_FILE` and `GDEXTENSION_INTERFACE_FILE` from `folder` and returns `{ extensionApi, gdextensionInterface }` or all combined problems. Parsing the 7 MB `extension_api.json` takes under 100 ms on an Apple M5 Max.

Neither schema is published in `schemas/`: they describe Godot's files rather than a format owned by this package, and JSON Schema cannot represent `bigint` (so `z.toJSONSchema()` rejects `ExtensionApiSchema`).

## Building `godot-cpp` against the cached API

`godot-cpp` generates most of its C++ bindings from `extension_api.json` and `gdextension_interface.json`. Pass two CMake flags from `godotCppCmakeArguments(apiFolder)` (or `stellar-build godot api --cmake-arguments`) to point `godot-cpp` at the cached folder:

- `-DGODOTCPP_CUSTOM_API_FILE=<folder>/extension_api.json` (overrides `GODOTCPP_API_VERSION` and the bundled `extension_api-<version>.json`)
- `-DGODOTCPP_GDEXTENSION_DIR=<folder>` (where `godot-cpp` reads `gdextension_interface.json` and generates the C header)

### Pinning `godot-cpp`'s source

Pin `godot-cpp` as an `unpack` entry pointing at the GitHub archive of a specific release commit, since git tags can move:

```sh
stellar-build lock --name godot-cpp-10.0.0-stable \
  --url https://github.com/godotengine/godot-cpp/archive/507ed9d840c01a3c5b2a39af8bb4000bfac30bf5.zip \
  --unpack zip --strip-single-top-folder
```

This writes:

```json
{
  "name": "godot-cpp-10.0.0-stable",
  "url": "https://github.com/godotengine/godot-cpp/archive/507ed9d840c01a3c5b2a39af8bb4000bfac30bf5.zip",
  "sha256": "ac9e011a40bcfae1f5cd94cc9d066439c80a984ff487052955224383c919aa53",
  "size": 2721884,
  "unpack": { "format": "zip", "stripSingleTopFolder": true }
}
```

On Linux, `10.0.0-stable` leaks the C++ runtime into the extension's exports. godot-cpp links libstdc++ and libgcc statically there (`GODOTCPP_USE_STATIC_CPP`, on by default) and, before godot-cpp [#2066](https://github.com/godotengine/godot-cpp/pull/2066), nothing kept their symbols out of the library's dynamic symbol table: a small extension exports about 4,000 symbols where Godot looks up one. #2066 is in no release yet, so link the extension with `-Wl,--exclude-libs=libstdc++.a:libgcc.a:libgcc_eh.a` (shown below), and check the result with `stellar-build godot library-exports` ([docs/godot.md](godot.md#checking-a-librarys-exports)).

Every repository pinning the same commit shares one unpacked copy in the cache. Because GitHub generates commit archives on demand, if GitHub ever changes the generated zip bytes, `stellar-build fetch` fails with a hash mismatch instead of silently accepting different bytes. Verify the URL still points to the same commit and re-run `stellar-build lock` to update the entry.

### CMake and Makefile setup

Require the flags in `CMakeLists.txt` so CMake never falls back to `godot-cpp`'s bundled API files:

```cmake
set(GODOT_CPP_SOURCE "" CACHE PATH "godot-cpp's source folder, from stellar-build pinned-path")
if(NOT GODOT_CPP_SOURCE OR NOT GODOTCPP_CUSTOM_API_FILE OR NOT GODOTCPP_GDEXTENSION_DIR)
    message(FATAL_ERROR "pass -DGODOT_CPP_SOURCE and the flags of stellar-build godot api --cmake-arguments")
endif()
add_subdirectory("${GODOT_CPP_SOURCE}" godot-cpp)
target_link_libraries(example PRIVATE godot-cpp)
# Keeps the statically linked libstdc++ out of the exports, until a godot-cpp release holds #2066.
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_link_options(example PRIVATE -Wl,--exclude-libs=libstdc++.a:libgcc.a:libgcc_eh.a)
endif()
```

In a `Makefile`, fetch `godot-cpp`, run `godot api` as its own command, and pass the flags into CMake:

```make
export PYTHONDONTWRITEBYTECODE := 1
STELLAR_BUILD := node_modules/.bin/stellar-build

build:
	$(STELLAR_BUILD) fetch godot-cpp-10.0.0-stable
	$(STELLAR_BUILD) godot api
	cmake -S . -B build/cmake -DGODOT_CPP_SOURCE="$$($(STELLAR_BUILD) pinned-path godot-cpp-10.0.0-stable)" \
	  $$($(STELLAR_BUILD) godot api --cmake-arguments)
	cmake --build build/cmake
	$(STELLAR_BUILD) godot library-exports build/bin/libexample.so --gdextension example.gdextension
```

Running `$(STELLAR_BUILD) godot api` on its own line before `cmake` ensures that a failed dump stops `make` immediately, since the shell ignores the exit code of a command substitution passed as an argument. The subsequent `godot api --cmake-arguments` call reuses the cached folder.

### Important build details

- **Absolute paths only.** `godot api` prints absolute paths, and `godotCppCmakeArguments` rejects relative ones. CMake resolves relative values for these flags against its current working directory, which may differ from the directory where the flags were computed.
- **Keep `PYTHONDONTWRITEBYTECODE=1` set for both configure and build.** `godot-cpp`'s CMake runs Python with `godot-cpp`'s source directory as its working directory during both configure and build. Without `PYTHONDONTWRITEBYTECODE=1`, Python writes `__pycache__/` into the shared cached source folder. Setting `ENV{PYTHONDONTWRITEBYTECODE}` inside `CMakeLists.txt` affects only the configure step, so export it in the `Makefile` or calling environment instead. (`godot-cpp` writes `gen/` and object files into the build directory, not the source directory.)
- **Linux exports.** Link with `-Wl,--exclude-libs=libstdc++.a:libgcc.a:libgcc_eh.a` while the pin predates godot-cpp #2066 (see [Pinning `godot-cpp`'s source](#pinning-godot-cpps-source)). The fixture's `CMakeLists.txt` does, and the integration test fails without it.
- **Container builds.** Mount both the `godot-cpp` folder and the API folder read-only inside the container, and pass container paths with `godotCppCmakeArguments('/godot-api')`. A Linux container running on macOS can reuse the API folder dumped by the macOS editor because both editors produce identical dumps.

`test/fixtures/godot-cpp-extension/` demonstrates this setup. Running `STELLAR_BUILD_GODOT_CPP_TEST=1` executes `test/godot-cpp-integration.test.ts`, which builds the fixture on macOS and inside an `ubuntu:24.04` container with only `build-essential`, `cmake`, and `python3`, checks each library's exports with `godot library-exports`, then loads the resulting extension in Godot 4.7.2. CI runs it on Ubuntu. Both hosts generate the same 2,135 files in `gen/`, and the cached `godot-cpp` directory remains unmodified.

## Why host Python is used

Tools in this package are TypeScript running on Node 24. Python is used only where an upstream build system requires it: `godot-cpp`'s CMake calls `find_package(Python3 3.4 REQUIRED)` and invokes `binding_generator.py` during configure and build, along with `make_interface_header.py`.

Both scripts use only the Python standard library, so the host `python3` runs them with no installed packages. macOS command line tools, GitHub runners, and Ubuntu's `python3` package all provide a compatible interpreter; macOS Python 3.9.6 and Ubuntu 24.04 Python 3.12.3 generate identical bindings.

Avoiding host Python would cost more than keeping it:

- Porting `binding_generator.py` (~3,600 lines tied to `godot-cpp` internals) to TypeScript would require re-porting at every `godot-cpp` update.
- Publishing prebuilt binding trees would introduce a second build definition that can drift from upstream and require a release step on every bump.

Tools that require third-party Python packages, such as Rockchip's model converter, run inside containers instead.

## Upgrading versions

- **Upgrading Godot:** update the editor entry in `pinned-files.json`. `godot api` automatically dumps into a new cache folder for the new SHA-256. If the new Godot version adds a field unknown to the schemas, `godot api` fails until `stellar-build` adds support for that field.
- **Upgrading `godot-cpp`:** update the `unpack` entry to the new release commit.
