# Godot addons

`@besuperstellar/stellar-build/addons` syncs Godot addons installed through npm or pnpm into `addons/`, updates `project.godot` and `.godot/extension_list.cfg`, generates TypeScript path mappings in `.stellar-build/tsconfig.addons.json`, links local checkouts for cross-repository editing, and validates or packs publishable addon packages.

## Quick reference

```sh
# Sync transitive godotAddon packages, locked binary assets, project.godot, and tsconfig.addons.json
stellar-build addons sync

# Verify in CI that addons and project.godot are up to date with no active local links
stellar-build addons sync --check

# Validate an addon package before publishing
stellar-build addons pack --check

# Stage a clean addon package directory or write a reproducible .tgz tarball
stellar-build addons pack --stage dist/package
stellar-build addons pack --pack-destination dist-pack

# Link a local addon repository or multi-package workspace into addons/
stellar-build addons link ../example-addon
stellar-build addons link ../example-workspace

# Remove one link or all local links and restore copied packages from node_modules/
stellar-build addons unlink addons/example-addon
stellar-build addons unlink --all
```

## Declaring `godotAddon` in `package.json`

Any npm package (GDExtension, TypeScript library, or game kit) becomes a Godot addon by adding a `godotAddon` field to its `package.json`:

```json
{
  "name": "@example/audio",
  "version": "0.1.0",
  "files": ["addon/"],
  "godotAddon": {
    "folder": "addons/example-audio",
    "source": "addon",
    "gdextension": "example_audio.gdextension",
    "editorPlugins": ["res://addons/example-audio/plugin.cfg"],
    "evaluateAtStart": ["res://addons/example-audio/"],
    "exclude": ["**/*.test.ts", "**/*.config.ts", "**/__fixtures__/"],
    "imports": {
      "@example/audio": "res://addons/example-audio/index.ts"
    },
    "types": {
      "godot": "types/godot.d.ts",
      "godotEditor": "types/godot-editor.d.ts",
      "godotWorker": "types/godot-worker.d.ts"
    }
  }
}
```

You can validate `godotAddon` directly in an editor or script against `@besuperstellar/stellar-build/schemas/godot-addon.schema.json`.

### Fields

| Field             | Required | Meaning                                                                                                            |
| ----------------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `folder`          | Yes      | Destination folder in the Godot project (`addons/<kebab-case>`, with optional kebab-case subfolders).              |
| `source`          | Yes      | Subfolder inside the npm package copied into `folder` (for example `addon`, `src`, or `godot`).                    |
| `gdextension`     | No       | Path to the `.gdextension` file inside `source`. Checked for missing binary libraries and dependencies.            |
| `editorPlugins`   | No       | `res://addons/...` `plugin.cfg` paths merged into `[editor_plugins]` `enabled` in `project.godot`.                 |
| `evaluateAtStart` | No       | `res://addons/...` prefixes merged into `[typescript]` `modules/evaluate_at_start` in `project.godot`.             |
| `exclude`         | No       | Glob patterns merged into `[typescript]` `modules/exclude` and stripped during staging and packing.                |
| `imports`         | No       | Bare specifier mappings (`specifier` to `res://addons/...`) written to `project.godot` and `tsconfig.addons.json`. |
| `types`           | No       | Ambient `.d.ts` files (`godot`, `godotEditor`, `godotWorker`) relative to `folder` or starting with `res://`.      |

## How `addons sync` works

Consumers typically wire `addons sync` into `postinstall` in `package.json`:

```json
{
  "name": "example-game",
  "private": true,
  "scripts": {
    "postinstall": "stellar-build addons sync"
  },
  "dependencies": {
    "@example/kit": "^0.1.0"
  },
  "devDependencies": {
    "@besuperstellar/stellar-build": "^0.3.0"
  }
}
```

Running `stellar-build addons sync` performs seven steps:

1. **Transitive dependency walk.** Reads root `dependencies` and `devDependencies`, then walks transitive `dependencies` by resolving each package's `node_modules/` folder so pnpm's non-hoisted `node_modules/.pnpm/` layout works without hoisting or `require.resolve`.
2. **Conflict checks.** Fails when two packages claim the same `folder` with different names, versions, or contents (printing both dependency chains), when two addon folders overlap, or when two addons map the same `[typescript]` `imports` specifier to different targets.
3. **Copy-on-write staging.** Copies new or changed addons into `addons/.staging-<slug>-<pid>` using `COPYFILE_FICLONE` (falling back to standard file copies where clonefile is unavailable), strips `*.test.ts`, `*.config.ts`, `__fixtures__/`, and `exclude` patterns, and swaps each staging folder atomically into `addons/<name>`. Copying instead of symlinking prevents Godot's `--import` pass from rewriting `.import` sidecars inside pnpm's shared content-addressable store and avoids `SIGBUS` crashes when native `.dylib` files upgrade while an editor is open.
4. **Authored folder preservation.** Folders already on disk under `addons/` that are neither listed in `.stellar-build/addons-state.json` nor symlinked count as authored folders and are never overwritten or deleted. When an addon authoring repository declares `godotAddon` in root `package.json`, the authored folder stays untouched on disk while the root `godotAddon`'s `imports`, `editorPlugins`, `evaluateAtStart`, `exclude`, and `types` still populate `project.godot` and `.stellar-build/tsconfig.addons.json`.
5. **Transitive asset vivification.** Materializes co-located `assets.lock.json` binaries from every synced addon, authored addon, and root `./assets.lock.json` through the shared cache (`~/.cache/stellar-build/files/<sha256>`). See [docs/assets.md](assets.md).
6. **TypeScript configuration.** Writes `.stellar-build/tsconfig.addons.json` mapping every `imports` entry and `res://*` under `compilerOptions.paths` and listing `types.godot` and `types.godotEditor` in `files`. Extend it from `tsconfig.json`:

   ```json
   {
     "extends": "./.stellar-build/tsconfig.addons.json",
     "compilerOptions": {
       "target": "ES2023",
       "lib": ["ES2023"],
       "module": "ESNext",
       "moduleResolution": "bundler",
       "allowImportingTsExtensions": true,
       "noEmit": true,
       "strict": true,
       "types": []
     },
     "include": ["src/**/*.ts", "test/**/*.ts"],
     "exclude": ["**/*.worker.ts"]
   }
   ```

7. **Godot project metadata.** Creates `node_modules/.gdignore` when `node_modules/` exists, refreshes `.godot/extension_list.cfg` through `writeExtensionList`, and updates `[editor_plugins]` and `[typescript]` in `project.godot` while keeping project comments, non-addon entries, and every other section unchanged.

Pass `--check` in CI to verify that every managed addon is synced, `project.godot` and locked assets match, and no local `addons link` overrides remain active.

## Live cross-repository editing (`addons link` and `addons unlink`)

During local development across two repositories, `addons link` replaces copied addon folders with symlinks pointing straight into another local checkout:

```sh
# Link a single addon repository
stellar-build addons link ../example-audio

# Link every matching godotAddon package from a workspace monorepo
stellar-build addons link ../example-core-workspace

# Link a plain folder without package.json to an explicit addon path
stellar-build addons link ../scratch-plugin addons/scratch-plugin
```

Active overrides live in `.stellar-build/addons-links.json` (gitignored). While linked, `addons sync` overlays the linked checkout's `package.json` `godotAddon` metadata so newly added `imports` or `editorPlugins` take effect immediately, and `stellar-build addons sync --check` fails so CI catches forgotten local links.

Restore normal copied packages from `node_modules/` with `addons unlink`:

```sh
stellar-build addons unlink addons/example-audio
stellar-build addons unlink --all
```

## Validating and packing an addon (`addons pack`)

Before publishing an addon package to npm or a private registry, `addons pack` checks every file inside `godotAddon.source`:

- Validates `package.json`'s `godotAddon` against `GodotAddonSchema`.
- Verifies that `gdextension` exists and every library and dependency named in `[libraries]` and `[dependencies]` is present under `folder/`.
- Rejects symlinks and Git LFS pointer files (`version https://git-lfs.github.com/spec/v1`).
- Strips `*.test.ts`, `*.config.ts`, `__fixtures__/`, `exclude` matches, and binary files listed in `assets.lock.json` (keeping `assets.lock.json` and `.import` / `.uid` sidecars in the package).
- Verifies that every `.import` sidecar's `[deps]` `source_file` is either included in the packed addon or recorded in `assets.lock.json`.
- Verifies that every `imports`, `editorPlugins`, and `types` target exists in the packed addon.

Use `--check` to validate without writing files, `--stage <folder>` to write a clean publishable directory for `npm publish`, or `--pack-destination <folder>` (or no mode flag) to write a reproducible `.tgz` archive directly without spawning `npm`.

## Programmatic API

Import pure planners and schemas from `@besuperstellar/stellar-build/addons`:

- `GodotAddonSchema`, `AddonSyncStateSchema`, `AddonLinksFileSchema`
- `installedAddonsFromDependencyGraph`
- `planAddonSync`, `updatedProjectGodotFromAddons`, `addonsTsconfigFromAddons`
- `planAddonPack`, `missingGdextensionFilesFromTree`, `gitLfsPointerPathsFromTree`
- `addonsSyncCommand`, `addonsPackCommand`, `addonsLinkCommand`, `addonsUnlinkCommand`
