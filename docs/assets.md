# Content-addressed assets

`@besuperstellar/stellar-build/assets` keeps binary art, audio, and 3D models (`.glb`, `.png`, `.ogg`, `.mp4`, `.onnx`) co-located beside their Godot `.import` sidecars, shaders, and scripts on disk without storing large binaries in Git, Git LFS, or npm tarballs.

Authors lock per-file SHA-256 hashes in `assets.lock.json` and upload new blobs once to a content-addressed store (`s3://` or `https://`). Consumers materialize those blobs automatically during `stellar-build addons sync` or `stellar-build assets pull` through the shared local cache (`~/.cache/stellar-build/files/<sha256>`) using copy-on-write clones (`COPYFILE_FICLONE`).

## Quick reference

```sh
# Upload new or changed binary files matching patterns to S3 CAS and update assets.lock.json
stellar-build assets push
stellar-build assets push --manifest addons/example-kit/assets.lock.json --dry-run

# Materialize locked binary files on a fresh checkout or jj workspace
stellar-build assets pull

# Verify in CI that all matching binaries and .import sidecars are locked and present in CAS
stellar-build assets check
```

## `assets.lock.json` format

Place `assets.lock.json` at the root of a project (`./assets.lock.json`) or at the root of an addon (`addons/example-kit/assets.lock.json`), and add matching binary extensions to `.gitignore`:

```json
{
  "$schema": "./node_modules/@besuperstellar/stellar-build/schemas/assets-lock.schema.json",
  "store": "s3://example-assets-cas/sha256",
  "patterns": ["kit/cast/**/*.glb", "kit/cast/**/*.png", "kit/cast/**/*.ogg"],
  "files": {
    "kit/cast/character/hero.glb": {
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "size": 4128768
    },
    "kit/cast/stage/hand-open.png": {
      "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "size": 28410
    }
  }
}
```

### Fields and CAS layout

- `store`: `s3://<bucket>[/<prefix>]` (authenticated through the `aws` CLI) or `https://<host>[/<prefix>]` (fetched over HTTPS). Each blob is stored once under two-character hex prefix sharding: `<store>/<sha256[0..2]>/<sha256>`.
- `patterns`: one or more `/` glob patterns (`*`, `?`, `**`, trailing `/`, and `!` exclusions) relative to `assets.lock.json`'s folder.
- `files`: map from normalized relative file path to `{ sha256, size }`.

## Author workflow

1. Add or edit binary files on disk beside their scripts and scenes, and run Godot import so `.import` sidecars update.
2. Run `stellar-build assets push` (pass `--profile <profile>` or `--region <region>` when `aws` needs explicit settings, or `--dry-run` to preview uploads).
   - `assets push` scans files matching `patterns`, rejects Git LFS pointer files, lists existing keys in the `s3://` CAS bucket, uploads only new SHA-256 blobs with `Cache-Control: max-age=31536000, immutable`, seeds the local cache, and writes sorted `files` entries into `assets.lock.json`.
3. Commit the updated `assets.lock.json` and text `.import` / `.uid` sidecars to version control while keeping the binary files gitignored.
4. When packing an npm addon (`stellar-build addons pack`), binary files listed in `assets.lock.json` are excluded from the npm tarball automatically while `assets.lock.json` and `.import` sidecars ship in the package.

## Consumer vivification and `jj` revision switches

Both `stellar-build addons sync` and `stellar-build assets pull` run the same vivification planner:

- **Known-root discovery only.** Reads `assets.lock.json` only from `./assets.lock.json`, authored `addons/*` folders, and resolved `godotAddon` folders, never scanning `node_modules/`.
- **Cross-manifest deduplication and offline cache hits.** Identical `(sha256, store, size)` blobs shared across manifests download at most once. Hashes already present in `$STELLAR_BUILD_CACHE/files/<sha256>` (default `~/.cache/stellar-build/files/<sha256>`) make zero network or `aws` calls.
- **Verified caching and copy-on-write.** Uncached blobs download with bounded concurrency into temporary `.part` files, verify byte length and SHA-256 before entering `files/<sha256>`, and materialize into the workspace via `COPYFILE_FICLONE`.
- **Local edit protection across `jj` revisions.** `.stellar-build/assets-state.json` records the SHA-256 last materialized for each path:
  - Switching `jj` revisions where `assets.lock.json` points to a different hash sees that the on-disk file still matches `assets-state.json` (unmodified) and swaps it cleanly (or removes unmodified files dropped from `assets.lock.json`).
  - Editing a binary file locally in an authored folder leaves an on-disk SHA-256 that differs from both `assets.lock.json` and `assets-state.json`, so `addons sync` and `assets pull` preserve the local file and print a reminder to run `stellar-build assets push`.

## CI verification (`assets check`)

Run `stellar-build assets check` in CI (before or after materializing binaries) to guarantee zero forgotten uploads:

- Every `.import` sidecar with a `[deps]` `source_file` matching `patterns` must have an entry in `assets.lock.json` (catching gitignored binaries when a `.import` sidecar was committed without running `assets push`).
- Every binary file present on disk matching `patterns` must be locked in `assets.lock.json` with matching byte size and SHA-256, and must not be a Git LFS pointer.
- Every SHA-256 recorded in `assets.lock.json` must exist in the remote `s3://` or `https://` CAS store.

## Programmatic API

Import pure planners, schemas, and helpers from `@besuperstellar/stellar-build/assets`:

- `AssetsLockSchema`, `AssetsSyncStateSchema`, `parseCasStore`, `casObjectKeyFromSha256`, `casObjectUriFromStore`
- `knownAssetManifestFolders`, `planAssetsVivification`, `planAssetsPush`, `planAssetsCheck`
- `matchesGlobPattern`, `matchesGlobPatterns`, `sourceFileFromImportText`
- `vivifyProjectAssets`, `copyFileCloned`, `assetsPushCommand`, `assetsPullCommand`, `assetsCheckCommand`
