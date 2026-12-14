# Pinned files

`@besuperstellar/stellar-build/pinned-files` downloads files listed in `pinned-files.json`, verifies each file against its SHA-256 hash, stores downloads in a cache shared across repositories, and installs them into the repository or leaves them in the cache.

## Quick reference

```sh
# Fetch every entry for this host platform
stellar-build fetch

# Fetch specific entries by name
stellar-build fetch godot-4.7.2-macos

# Fetch all entries in a group
stellar-build fetch --group android

# Verify installed and cached files without modifying anything
stellar-build fetch --check

# Print the resolved path of a fetched entry
stellar-build pinned-path <name>
```

Every pinned-files command accepts `--lock <file>` and defaults to `pinned-files.json`. Paths inside the lock are resolved relative to the lock file's directory, which is normally the repository root.

## Lock file format

Here is an example `pinned-files.json` from a repository that installs an addon, downloads a model file, and pins a Godot editor:

```json
{
  "$schema": "./node_modules/@besuperstellar/stellar-build/schemas/pinned-files.schema.json",
  "files": [
    {
      "name": "godot-typescript",
      "path": "addons/typescript",
      "github": {
        "repo": "besuperstellar/godot-typescript",
        "tag": "v0.0.7",
        "asset": "godot-typescript.zip"
      },
      "sha256": "…",
      "size": 61079142,
      "unzip": { "folder": "addons/typescript" }
    },
    {
      "name": "hand_landmarker.task",
      "path": "inputs/models/hand_landmarker.task",
      "url": "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
      "sha256": "…",
      "size": 7819105
    },
    {
      "name": "godot-4.7.2-macos",
      "hosts": ["macos-arm64", "macos-x86_64"],
      "url": "https://github.com/godotengine/godot/releases/download/4.7.2-stable/Godot_v4.7.2-stable_macos.universal.zip",
      "sha256": "…",
      "size": 170622178,
      "unpack": { "format": "zip", "executable": "Godot.app/Contents/MacOS/Godot" }
    }
  ]
}
```

### Sources and hashes

Each entry requires a unique `name` and exactly one source:

- `url`: an `http` or `https` download URL.
- `github`: a GitHub release asset specified as `{ "repo": "<owner>/<name>", "tag": "<tag>", "asset": "<filename>" }`.

`sha256` and `size` pin the downloaded bytes. They are required on every entry except `extract` entries fetched through HTTP range reads.

### Install modes

Each entry uses one of four install modes:

| Key                                                      | What `fetch` does                                                       | `path`      |
| -------------------------------------------------------- | ----------------------------------------------------------------------- | ----------- |
| None                                                     | Installs the download as a file at `path`, or keeps it in the cache     | Optional    |
| `extract: { member, sha256 }`                            | Extracts one member from a zip archive, pinned by the member's SHA-256  | Optional    |
| `unzip: { folder }`                                      | Syncs the directory at `path` to match `folder/` inside the zip archive | Required    |
| `unpack: { format, executable?, stripSingleTopFolder? }` | Unpacks a `.tar.gz` or `.zip` archive into the shared cache             | Not allowed |

### Optional entry fields

- `executable: true`: sets mode `0755` on a file or `extract` entry, either at `path` or in the cache (where `stellar-build pinned-path --executable <name>` locates it). For `unpack` entries, use `unpack.executable` to name the binary inside the unpacked directory, such as `Godot.app/Contents/MacOS/Godot`.
- `unpack.stripSingleTopFolder`: removes a single wrapping top-level directory when unpacking an archive, such as a JDK's `jdk-17.0.21+9/`.
- `group`: tags entries so commands can fetch a subset, such as `export-templates` or `android`.
- `hosts`: restricts an entry to one or more of `macos-arm64`, `macos-x86_64`, and `linux-x86_64`. Hosts outside that list fetch only entries without `hosts`. Pass `--all-hosts` to fetch entries for every platform.
- `about`: an optional top-level string for human readers explaining the lock file.

### Schema validation

`schemas/pinned-files.schema.json` describes the lock format so editors can validate `pinned-files.json` through `$schema`. Because JSON Schema cannot enforce unique entry names, `stellar-build` validates uniqueness itself and reports every problem in the lock at once, naming the entry and field for each issue.

## Adding and updating entries

`stellar-build lock` downloads a file into the cache, computes its SHA-256 and size, and adds or replaces the matching entry in `pinned-files.json`. Entries are sorted by `name` and formatted with `JSON.stringify` using two-space indentation. If your repository formats JSON with another tool such as Biome, exclude `pinned-files.json` from that formatter.

```sh
# Pin a direct file download
stellar-build lock --name hand_landmarker.task --path inputs/models/hand_landmarker.task \
  --url https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task

# Pin a GitHub release zip and sync one folder from it
stellar-build lock --name godot-typescript --github besuperstellar/godot-typescript --tag v0.0.7 \
  --asset godot-typescript.zip --path addons/typescript --unzip-folder addons/typescript

# Pin a tarball to unpack into the cache for a specific host and group
stellar-build lock --name jdk-17-linux-x86_64 --group android --host linux-x86_64 \
  --url https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21%2B9/OpenJDK17U-jdk_x64_linux_hotspot_17.0.21_9.tar.gz \
  --unpack tar.gz --strip-single-top-folder
```

`lock` fails if `--unzip-folder` matches no files in the zip, if `--extract` names a missing member, or if `--unpack-executable` does not exist in the archive.

Repositories that enforce custom lock rules, such as validating entries for releases they build themselves, can call `planLockEntry(lock, entry, members)` from a TypeScript script.

## HTTP range reads

When an `extract` entry omits the archive's `sha256` and `size`, `fetch` uses HTTP range requests instead of downloading the whole archive. It reads the zip central directory from the end of the file, downloads only the requested member, and verifies the member against `extract.sha256`. This lets a repository pull one template from a 1 GB export-templates archive without downloading the rest.

The first probe is a `GET` request with `Range: bytes=0-0` rather than a `HEAD` request, because GitHub redirects release downloads to signed storage that may reject `HEAD`. Later range requests go directly to the redirected URL.

The server must respond with HTTP `206 Partial Content`. If it does not, `fetch` reports the failure and the entry must pin the archive's `sha256` and `size` so `fetch` can download the full archive and extract the member locally.

## Shared cache

All repositories and worktrees on a machine share one cache directory. `stellar-build` resolves the cache path in this order, on both Linux and macOS:

1. `$STELLAR_BUILD_CACHE`
2. `$XDG_CACHE_HOME/stellar-build`
3. `~/.cache/stellar-build`

### Cache layout

| Path                          | Contents                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| `files/<sha256>`              | Downloaded files and members extracted from zip archives                                                 |
| `unpacked/<sha256>/`          | Unpacked archives                                                                                        |
| `unpacked/<sha256>-stripped/` | Archives unpacked with `stripSingleTopFolder` (kept separate so one archive can be unpacked both ways)   |
| `android-sdk/`                | Shared Android SDK assembled by `stellar-build android setup`                                            |
| `godot-api/<sha256>/`         | `extension_api.json` and `gdextension_interface.json` dumped by `stellar-build godot api` for the editor |

### Concurrency and atomic writes

Multiple processes, repositories, and worktrees can use the cache simultaneously:

- **Content-addressed downloads.** Downloads stream to `files/<sha256>.part` and are renamed to `files/<sha256>` only after the full file matches the pinned SHA-256 and size.
- **One writer per hash.** A downloading process acquires `files/<sha256>.lock` via exclusive file creation and writes its PID into it. Other processes needing the same file wait until the download finishes. Stale locks owned by dead processes are taken over automatically.
- **Resumable downloads.** Interrupted downloads resume with `Range: bytes=<size>-`. HTTP `206` appends, HTTP `200` restarts from byte 0, and HTTP `416` triggers a hash check in case the file is already complete.
- **Atomic unpacking.** Archives unpack into a temporary directory beside the destination in `unpacked/` and move into place with a rename. If two processes race to unpack the same archive, the second rename sees the existing directory and deletes its temporary copy.
- **Contained symlinks.** Unpacking keeps an archive's symlinks only when they resolve inside the destination, including through other links, and never writes through a link it extracted.

### Seeding from another cache

To reuse downloads from another cache directory, such as an older repository-local cache, run:

```sh
stellar-build fetch --seed <folder>
```

`--seed` copies files named by SHA-256 from `<folder>` into the shared cache without downloading anything from the network.

## Repository state in `.stellar-build/`

Each repository stores local state inside `.stellar-build/`. The first `fetch` creates `.stellar-build/.gitignore` containing `*`. Godot skips the folder because its name starts with a dot.

- `stamps.json`: records each installed file's size, modification time, and SHA-256 so unchanged files do not need to be hashed again, along with the archive and member list for each `unzip` folder.
- `local-builds.json`: tracks files marked with `mark-local`.

If either state file fails schema validation, `stellar-build` logs a warning, treats it as empty, and rewrites it.

## Unzipped folders

An `unzip` entry synchronizes the repository folder at `path` to match `folder/` inside the zip archive. `fetch` writes missing or changed files and deletes files that are no longer in the zip.

`fetch` preserves `.uid` and `.import` files sitting beside files that exist in the zip, since Godot generates those files next to addon assets.

A symlink member under `folder/` is an error: an `unzip` entry installs regular files only.

## Local builds

When developing a native library or addon locally, tell `fetch` not to overwrite your local build output:

```sh
# Mark a single file as locally built
stellar-build mark-local addons/typescript/bin/libtypescript.macos.dylib

# Read paths from standard input, one per line
printf '%s\n' bin/a.so bin/b.so | stellar-build mark-local -
```

Subsequent `stellar-build fetch` runs leave marked files untouched and print a notice. To switch back to the pinned versions, delete `.stellar-build/local-builds.json` and run `stellar-build fetch`.

## GitHub authentication

For `github` entries, `stellar-build` looks for a token in this order:

1. `GH_TOKEN`
2. `GITHUB_TOKEN`
3. Output of `gh auth token`

When a token is available, `fetch` queries the GitHub API for the release asset, which is required for private repositories. Without a token, public releases download from their public release URLs, and private releases fail with instructions to sign in.

The token is sent only to the GitHub API. When GitHub redirects the asset download to signed storage on another origin, neither the redirect nor subsequent range requests send the token.
