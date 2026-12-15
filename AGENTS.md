# AGENTS.md

`@besuperstellar/stellar-build` fetches pinned files reproducibly, runs Godot headless, sets up and inspects
Android builds, and packages and publishes releases, for any Godot repository. Its command is `stellar-build`.

## Layout

```
src/
  archives.ts, archives/              zip reading and writing, HTTP range reads, unpacking .tar.gz and .zip
  pinned-files.ts, pinned-files/      the lock (pinned-files.json), fetch, the shared cache, lock entries, local builds
  native-library.ts, native-library/  ELF and Mach-O headers, macOS and glibc floors, the native-library floor command
  godot.ts, godot/                    the folders Godot scans, .gdextension files, finding and running Godot, export templates
  godot-api.ts, godot-api/            Godot's API description derived from the pinned editor, its schemas, godot-cpp's CMake flags
  android.ts, android/                the pinned JDK and SDK, the toolchain, Godot's Android settings, inspecting APKs and .aar files
  release.ts, release/                reproducible release zips and SHA256SUMS
  publish.ts, publish/                uploads to an S3 bucket served over HTTPS, through the aws command
  web-export.ts, web-export/          serving a web export with cross-origin isolation headers
  cli.ts, cli/                        the stellar-build command: one dispatcher over every subcommand's handler
  schemas.ts                          the JSON Schemas generated into schemas/
  command.ts                          what a command handler returns, the exit code that follows, argument parsing
  versions.ts                         version comparison, shared by native-library and android
  *.test.ts                           Vitest tests, beside the code they test
docs/                                 one document per subject
schemas/                              generated JSON Schemas (make schemas), published with the package
scripts/generate-schemas.ts           writes schemas/, or with --check compares them
test/fixtures/                        archives, locks, native libraries, Android files, a Godot project and a
                                      GDExtension built with godot-cpp, which the tests read; the README.md in each
                                      folder of made files says how each was made
test/fixtures/godot-api/              Godot's gdextension_interface.schema.json, and both API dumps trimmed, for the
                                      godot-api tests; its README.md says where each came from
test/support/                         a local HTTP server, tar and zip builders, Android packages, a fake JDK and SDK,
                                      the native library fixtures' readers, a fake Godot and a fake aws for the tests
test/godot-integration.test.ts        runs the real Godot 4.7.2, when STELLAR_BUILD_GODOT_TEST=1
test/godot-cpp-integration.test.ts    builds a GDExtension with godot-cpp on this host and in an ubuntu:24.04
                                      container, then loads it in Godot 4.7.2, when STELLAR_BUILD_GODOT_CPP_TEST=1
test/tarball.test.ts                  installs dist-pack/'s tarball and runs it, when STELLAR_BUILD_TARBALL_TEST=1
pinned-files.json                     Godot 4.7.2's editor and godot-cpp 10.0.0-stable, for the integration tests
tools/biome/                          Biome's Grit rules
```

Each `src/<entry point>.ts` is a published entry point (`@besuperstellar/stellar-build/<entry point>`), and
`package.json`'s `exports` names each one.

## Commands

```sh
make            # make check, then make test
make check      # Biome, tsc, and a comparison of schemas/ with a fresh make schemas
make test       # Vitest
make schemas    # writes schemas/*.schema.json from the Zod schemas
make dist       # make schemas, builds dist/, then npm pack into dist-pack/
make clean      # removes dist/ and dist-pack/
```

`make check` and `make test` install the dependencies with pnpm 10 first. While changing one file, run its
tests alone: `node_modules/.bin/vitest run src/pinned-files/fetch.test.ts`.

## Rules

- **TypeScript only,** run directly by Node 24 in development and compiled to `dist/` for publishing.
- **No runtime dependency but `zod`.** Everything else is a `node:` module.
- **Every JSON read from outside goes through a Zod schema,** and its type comes from `z.infer`. That covers
  locks, `.stellar-build/` state, `package.json`, and what `aws` and the GitHub API print.
- **The published JSON Schemas are generated, never edited.** Change the Zod schema, then run `make schemas`.
  `make check` fails when `schemas/` differs from a fresh generation.
- **No knowledge of any one company or repository:** the package names no stack, profile, domain, plugin or
  class, and the caller names them. The repository is public, so tests, fixtures and documents use example names
  (`example-game`, `assets.example.com`, `com.example`), and no file comes from a private repository.
- **Gather, plan, execute.** A command gathers what it needs from disk and the network, a pure function plans
  from that, and the execute step performs the plan. Tests cover the plan functions directly.
- **Biome's rules,** with two Grit rules in `tools/biome/`: no type assertion except `as const`, and no
  function name that ends in a preposition (`summaryOf`, `libraryFor`). Biome also refuses the non-null `!`.
- **How a command reports:** its handler returns `{ problems, output, usageError }`, listing every problem at
  once. The exit code follows: 0 without problems, 1 when a check found a problem, 2 for a usage or environment
  error.
- **Comments say what the code can't:** a constraint, or a reason a reader would otherwise undo. Plain present
  tense, no em dashes.

## Describing a change

Title each commit as a conventional commit (`feat:`, `fix:`, `refactor:`, `build:`, `test:`, `docs:`, `ci:`,
`chore:`). Below the title:

- Add a line or two saying why, only when the bullets don't make it plain.
- List the changes as bullets, one change each, each starting with a verb: `- Drop NODE_AUTH_TOKEN from
  release.yml.`
- Keep it short: a reviewer reads the diff for the details.
