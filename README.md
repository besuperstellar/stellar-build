# stellar-build

`@besuperstellar/stellar-build` is a CLI (`stellar-build`) and TypeScript library for Godot repositories. It downloads SHA-256-pinned tools and assets through a shared cache, syncs npm-packaged Godot addons and content-addressed binary assets (`assets.lock.json`), runs Godot headless, derives GDExtension API files from the pinned editor, sets up and inspects Android builds, and packages and publishes releases without coupling to any specific repository, AWS account, or plugin.

## Requirements and installation

- **Node.js 24 or later.** The only runtime dependency is `zod`.
- **Supported hosts:** `macos-arm64`, `macos-x86_64`, and `linux-x86_64`. Hosts outside this list still fetch entries without a `hosts` restriction.
- **Optional external tools:** `aws` for `publish` and `s3://` `assets` stores, `aapt2` from Android SDK build-tools for `android inspect` on APKs, and `GH_TOKEN`, `GITHUB_TOKEN`, or `gh` for private GitHub release assets.

```sh
# With pnpm
pnpm add --save-dev @besuperstellar/stellar-build
pnpm exec stellar-build --help

# Or with npm
npm install --save-dev @besuperstellar/stellar-build
npx stellar-build --help
```

## Quick start

1. Pin a Godot editor (or any asset or addon) in `pinned-files.json`:

   ```sh
   stellar-build lock --name godot-4.7.2-macos --host macos-arm64 --host macos-x86_64 \
     --url https://github.com/godotengine/godot/releases/download/4.7.2-stable/Godot_v4.7.2-stable_macos.universal.zip \
     --unpack zip --unpack-executable Godot.app/Contents/MacOS/Godot
   ```

   This creates or updates `pinned-files.json`:

   ```json
   {
     "$schema": "./node_modules/@besuperstellar/stellar-build/schemas/pinned-files.schema.json",
     "files": [
       {
         "name": "godot-4.7.2-macos",
         "hosts": ["macos-arm64", "macos-x86_64"],
         "url": "https://github.com/godotengine/godot/releases/download/4.7.2-stable/Godot_v4.7.2-stable_macos.universal.zip",
         "sha256": "c58a24e31d720be9d62f60cb5627c4e695fb72f21b0cfe1bc9ccaa9a3b3ba63e",
         "size": 170622178,
         "unpack": {
           "format": "zip",
           "executable": "Godot.app/Contents/MacOS/Godot"
         }
       }
     ]
   }
   ```

2. Fetch every entry for the current host into the shared cache and repository:

   ```sh
   stellar-build fetch
   ```

3. Run Godot headless using the pinned editor:

   ```sh
   stellar-build godot import --version 4.7.2
   ```

## How it works

A repository commits `pinned-files.json` listing external binaries, export templates, addons, models, JDKs, and Android SDK packages with their SHA-256 hashes.

- **Shared cache.** Downloads go through one cache shared across every repository and worktree on the machine: `$STELLAR_BUILD_CACHE`, otherwise `$XDG_CACHE_HOME/stellar-build`, otherwise `~/.cache/stellar-build`.
- **Full diagnostics.** Every command reports all problems it finds in a single run instead of stopping at the first error.
- **Exit codes.** `0` when everything succeeded, `1` when a check found a problem, and `2` for a usage or environment error.
- **Built-in help.** Pass `--help` to `stellar-build` or any subcommand to see its options.

## Commands

### Pinned files

Manage `pinned-files.json`, download verified entries into the cache or repository, and preserve locally built files. Full guide: [docs/pinned-files.md](docs/pinned-files.md).

```sh
# Fetch every entry for the current platform
stellar-build fetch

# Verify a group without changing any files on disk
stellar-build fetch --group export-templates --check

# Add or update an entry in pinned-files.json
stellar-build lock --name model.task --url https://example.com/model.task --path inputs/model.task

# Keep a locally built file so fetch does not overwrite it
stellar-build mark-local addons/example/bin/libexample.so

# Print the resolved path of a fetched entry
stellar-build pinned-path --executable godot-4.7.2-macos
```

### Godot addons and content-addressed assets

Sync `godotAddon` npm packages into `addons/` with copy-on-write staging, update `project.godot` and `.stellar-build/tsconfig.addons.json`, link local checkouts, pack clean addon tarballs, and manage binary art and 3D models via `assets.lock.json`. Full guides: [docs/addons.md](docs/addons.md) and [docs/assets.md](docs/assets.md).

```sh
# Sync transitive godotAddon packages, vivify assets.lock.json binaries, and update project.godot
stellar-build addons sync

# Verify in CI that addons and locked assets match with no active local links
stellar-build addons sync --check

# Validate or pack a publishable addon package
stellar-build addons pack --check
stellar-build addons pack --pack-destination dist-pack

# Link and unlink local checkouts or workspaces for live editing
stellar-build addons link ../example-addon
stellar-build addons unlink --all

# Upload new binary assets to S3 CAS, pull locked assets, or check CAS completeness in CI
stellar-build assets push
stellar-build assets pull
stellar-build assets check
```

### Godot

Locate a pinned Godot editor, run headless project imports or scripts, and manage export templates. Full guide: [docs/godot.md](docs/godot.md).

```sh
# Print the path to a Godot 4.7.2 editor (prefers GODOT, then pinned-files.json, then PATH)
stellar-build godot version --version 4.7.2

# Generate .godot/extension_list.cfg from the project's .gdextension files
stellar-build godot extension-list

# Import the project headless
stellar-build godot import --version 4.7.2

# Run headless and fail unless Godot's output contains the expected line
stellar-build godot run --version 4.7.2 --expect-line '[test] passed' -- --quit-after 60

# Pin and install export templates
stellar-build godot export-templates lock --version 4.7.2-stable --only android_release.apk
stellar-build godot export-templates install --version 4.7.2-stable

# Install only the templates one CI job needs
stellar-build godot export-templates install --version 4.7.2-stable --only android_release.apk

# Fail a GDExtension library that leaks the C++ runtime or lacks its entry symbol
stellar-build godot library-exports build/bin/libexample.so --gdextension example.gdextension
```

### Godot's API

Derive `extension_api.json` and `gdextension_interface.json` from the pinned Godot editor once into the cache and validate them with Zod. Repositories do not need to commit a copy of the API dumps. Full guide: [docs/godot-api.md](docs/godot-api.md).

```sh
# Print the cache folder holding both API dump files
stellar-build godot api

# Print the two CMake flags that point godot-cpp at the cached API
stellar-build godot api --cmake-arguments
```

### Native libraries

Check that a release's libraries load on the oldest macOS and glibc it supports. Full guide: [docs/native-library.md](docs/native-library.md).

```sh
# Check each Mach-O slice against --macos and each ELF library against --glibc
stellar-build native-library floor build/libexample.dylib build/libexample.so --macos 12.0 --glibc 2.35
```

### Android

Lock Android SDK packages against Google's repository index, install the pinned JDK and SDK, print environment variables for build tools, and inspect built packages. Full guide: [docs/android.md](docs/android.md).

```sh
# Pin SDK packages into pinned-files.json and android-sdk.lock.json
stellar-build android lock-sdk 'platforms;android-36' 'ndk;27.1.12297006'

# Install the pinned JDK, SDK packages, and debug keystore
stellar-build android setup

# Print JAVA_HOME=..., ANDROID_HOME=... and ANDROID_SDK_ROOT=... for a Makefile or CI job
stellar-build android toolchain

# Check an APK against an expectation file, or inspect an .aar as JSON
stellar-build android inspect build/app.apk --expect android-expectation.json
stellar-build android inspect build/plugin.aar --json
```

### Releases, publishing, and web exports

Package reproducible release archives, upload them to an S3 bucket served over HTTPS, and preview web exports locally with cross-origin isolation headers. Full guide: [docs/publishing.md](docs/publishing.md).

```sh
# Write a reproducible zip and a SHA256SUMS file beside it
stellar-build release zip --from build/addons/example --folder addons/example --out dist/example.zip

# Upload release files to S3; remove --dry-run to upload
stellar-build publish --bucket example-assets --origin https://assets.example.com --prefix example/v1.0.0 \
  dist/example.zip dist/SHA256SUMS --dry-run

# Serve a Godot web export with COOP/COEP headers
stellar-build serve-web build/web --port 8060
```

## Programmatic API

Repository-specific checks and build scripts can import the same TypeScript modules the CLI uses. The package has no root export; always import a subpath (`@besuperstellar/stellar-build/<module>`):

| Entry point                                    | Purpose                                                                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `@besuperstellar/stellar-build/addons`         | `godotAddon` resolution, copy-on-write addon sync, `project.godot` and `tsconfig.addons.json` updates, and pack   |
| `@besuperstellar/stellar-build/archives`       | Random-access zip reading, reproducible zip writing, and unpacking `.tar.gz` and `.zip`                           |
| `@besuperstellar/stellar-build/assets`         | Per-file SHA-256 `assets.lock.json` vivification, S3/HTTPS CAS push, pull, and CI checks                          |
| `@besuperstellar/stellar-build/pinned-files`   | Lock file schema, fetching, SHA-256 verification, shared cache, and local build markers                           |
| `@besuperstellar/stellar-build/native-library` | ELF and Mach-O header inspection, export categories, version comparison, and macOS and glibc floor checks         |
| `@besuperstellar/stellar-build/godot`          | Godot-visible folder scanning, `.gdextension` parsing, editor discovery, headless execution, and export templates |
| `@besuperstellar/stellar-build/godot-api`      | API dump generation from the pinned editor, Zod schemas, and `godot-cpp` CMake arguments                          |
| `@besuperstellar/stellar-build/android`        | Pinned JDK/SDK setup, toolchain paths, Godot Android export settings, and APK/AAR inspection                      |
| `@besuperstellar/stellar-build/release`        | Reproducible release zips and `SHA256SUMS` generation                                                             |
| `@besuperstellar/stellar-build/publish`        | S3 bucket uploads through the `aws` CLI                                                                           |
| `@besuperstellar/stellar-build/web-export`     | Local HTTP server for web exports with cross-origin isolation headers                                             |

```ts
import { readFile } from 'node:fs/promises'
import { highestGlibc, readNativeLibrary } from '@besuperstellar/stellar-build/native-library'

const library = readNativeLibrary(await readFile('build/libexample.so'))
if ('problem' in library) throw new Error(library.problem)
console.log('highest glibc:', highestGlibc(library))
```

### JSON schemas

Generated JSON schemas ship with the package for editor validation and autocompletion:

- `@besuperstellar/stellar-build/schemas/pinned-files.schema.json`
- `@besuperstellar/stellar-build/schemas/inspection-expectation.schema.json`
- `@besuperstellar/stellar-build/schemas/godot-addon.schema.json`
- `@besuperstellar/stellar-build/schemas/assets-lock.schema.json`

Reference them from `pinned-files.json` or an Android expectation file via `$schema`:

```json
{
  "$schema": "./node_modules/@besuperstellar/stellar-build/schemas/pinned-files.schema.json"
}
```

## Documentation

| Document                                             | Covers                                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [docs/addons.md](docs/addons.md)                     | `godotAddon` manifests, transitive sync, `addons link`, and `addons pack`           |
| [docs/assets.md](docs/assets.md)                     | `assets.lock.json`, S3/HTTPS content-addressed storage, and `jj` revision safety    |
| [docs/pinned-files.md](docs/pinned-files.md)         | Lock format, cache layout, groups, and local build markers                          |
| [docs/godot.md](docs/godot.md)                       | Editor resolution, headless execution, `.gdextension` parsing, and export templates |
| [docs/godot-api.md](docs/godot-api.md)               | Cached API dumps, strict Zod schemas, and `godot-cpp` CMake integration             |
| [docs/native-library.md](docs/native-library.md)     | Reading ELF and Mach-O headers, comparing versions, and macOS and glibc floors      |
| [docs/android.md](docs/android.md)                   | SDK locking, toolchain setup, and APK/AAR inspection rules                          |
| [docs/publishing.md](docs/publishing.md)             | Reproducible release zips, S3 publishing, and web export serving                    |
| [docs/responsibilities.md](docs/responsibilities.md) | Package architecture, what stays in each repository, and what is out of scope       |

## Developing

```sh
make            # Run make check, then make test
make check      # Run Biome, tsc, and verify schemas/ matches the Zod schemas
make test       # Run the Vitest test suite
make schemas    # Regenerate schemas/*.schema.json from the Zod schemas
make dist       # Build dist/ and create the npm tarball in dist-pack/
make clean      # Remove dist/ and dist-pack/
make wasm       # Rebuild src/native-library/library-reader-wasm.ts in the pinned Rust image (needs Docker)
make wasm-check # Rebuild it and compare it with the committed one, as CI does (needs Docker)
```

ELF and Mach-O headers are read by `library-reader.wasm`, built from the Rust crate in `native/library-reader/` and committed as base64 in `src/native-library/library-reader-wasm.ts`. Only a change to that crate needs Docker and `make wasm`; every other change needs Node and pnpm alone.

See [AGENTS.md](AGENTS.md) for the directory layout, coding rules, and integration tests.

## License

MIT. `library-reader.wasm` also holds code from the crates listed in `native/library-reader/THIRD_PARTY_LICENSES.md`. The module is bundled into the package's JavaScript with those crates' MIT notice in an `@license` comment, and the full notice ships as `dist/native-library/THIRD_PARTY_LICENSES.md`.
