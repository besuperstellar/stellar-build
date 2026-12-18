# Responsibilities

`@besuperstellar/stellar-build` fetches pinned files reproducibly, syncs npm-packaged Godot addons and content-addressed binary assets, runs Godot headless, sets up and inspects Android builds, and packages and publishes releases for any Godot repository.

## Package layers

The package is organized into three layers. Each layer depends only on layers above it:

1. **Formats** (no knowledge of Godot, Android, or any repository)
   - `@besuperstellar/stellar-build/archives`: zip reading and writing, HTTP range reads, unpacking `.tar.gz` and `.zip`.
   - `@besuperstellar/stellar-build/native-library`: ELF and Mach-O headers, read by the object crate compiled to WebAssembly, with stellar-build's rules on what they mean; version comparison; and macOS and glibc floor checks.
2. **Pinned files and content-addressed assets** (no knowledge of Android)
   - `@besuperstellar/stellar-build/pinned-files`: lock format, SHA-256 verification, shared cache, repository installation, and local build tracking. Writes only inside the repository and the shared cache.
   - `@besuperstellar/stellar-build/assets`: per-file SHA-256 `assets.lock.json` manifests, S3 and HTTPS content-addressed storage (`<store>/<ab>/<sha256>`), shared cache materialization via `COPYFILE_FICLONE`, `.import` `source_file` checks, and local edit preservation across `jj` revisions.
3. **Adapters** (built on the layers above)
   - `@besuperstellar/stellar-build/godot`: Godot-visible folders, `.gdextension` files, editor discovery, headless execution, and export templates.
   - `@besuperstellar/stellar-build/addons`: `package.json` `godotAddon` discovery across transitive `node_modules` graphs, copy-on-write staging into `addons/`, `project.godot` and `.stellar-build/tsconfig.addons.json` generation, local symlink overrides (`addons link`), and addon validation and packing (`addons pack`).
   - `@besuperstellar/stellar-build/godot-api`: GDExtension API dumps derived from the pinned editor via `@besuperstellar/stellar-build/godot`, strict Zod schemas, and `godot-cpp` CMake flags.
   - `@besuperstellar/stellar-build/android`: pinned JDK and SDK setup, toolchain discovery, isolated Godot Android export settings and debug keystore, and APK/AAR inspection.
   - `@besuperstellar/stellar-build/release`, `@besuperstellar/stellar-build/publish`, and `@besuperstellar/stellar-build/web-export`: release packaging, S3 publishing, and local web export serving.

## Filesystem and neutrality boundaries

- **Minimal writes outside the workspace and cache.** Only `stellar-build godot export-templates install` writes outside the repository and shared cache (into Godot's export templates folder). `stellar-build android setup` also creates the debug keystore if it does not yet exist.
- **No repository-specific or company-specific hardcoding.** The package contains no AWS stack name, profile, domain, plugin name, or class name. Callers pass those on the command line or store them in files inside their own repository.
- **Example names in the repository.** This repository is public, so its tests, fixtures, and documents use example names such as `example-game`, `assets.example.com`, and `com.example`, and no file in it comes from a private repository.

## What stays in each repository

Each repository keeps its own policy as small TypeScript scripts that import `@besuperstellar/stellar-build`. For example:

- **A game repository** keeps its repository guards, the lock entry for a plugin it builds itself, rules that read its own manifests (such as which plugin classes each device build must hold), and its launcher and permission checks.
- **An addon repository** keeps its manifest's rules and a scan of its history for files it must never publish.
- **A scripting addon** keeps the fingerprint and declaration rules of its APK check.

Which exports a GDExtension library may keep beyond its entry symbol, and the ceiling passed to `godot library-exports --max-other-exports`, stay with each repository too: stellar-build fails only what no library needs, a missing entry symbol and a leaked C++ runtime.

Which architectures a release must ship and which native libraries it must hold also stay with each repository; `native-library floor` checks only that each library loads on the oldest macOS or glibc the repository names.

Checks that read other files in the repository are TypeScript functions on `InspectedPackage`, not fields of the expectation file, so the expectation file never grows into a rule language (see [docs/android.md](android.md)).

## Out of scope

`adb`, Android emulators, and running builds on physical devices are currently out of scope. Existing device scripts stay in each repository until their workflows have been compared and a later version adds shared device support.
