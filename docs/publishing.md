# Publishing, releases, and web exports

This guide covers building reproducible release zips (`release zip`), uploading immutable release artifacts to S3 (`publish`), serving Godot web exports locally (`serve-web`), and releasing `@besuperstellar/stellar-build` itself.

## Release zips

```sh
stellar-build release zip --from build/addons/example --folder addons/example \
  --out dist/example.zip --gdextension example.gdextension
```

`release zip` packages one or more input trees under `--folder` into a reproducible zip archive, then writes a sibling `SHA256SUMS` file beside `--out`.

The resulting zip depends only on file names, file bytes, and execute bits:

- Entry names are sorted lexicographically.
- Timestamps are fixed to `1980-01-01 00:00`.
- Permissions are normalized to `0644` or `0755`.
- Compression uses deflate level 9 with no extra fields.

Useful options:

- **Merging multiple trees:** pass `--from` multiple times to combine outputs from several CI jobs. If the same path appears in more than one tree, its bytes must match.
- **Validating `.gdextension` files:** pass `--gdextension` to name a `.gdextension` file inside the input trees. Every library and dependency it references must be present in the packaged files.

All validation errors are reported together, and nothing is written unless every check passes.

Consumers lock the release with the matching `--folder` value: a zip built with `--folder addons/example` corresponds to an `unzip` entry with `"unzip": { "folder": "addons/example" }` in `pinned-files.json`.

## Publishing to an S3 bucket served over HTTPS

`stellar-build publish` uploads release files to an S3 bucket served publicly through a CDN. Callers must specify the target bucket and public origin; the package has no default bucket, CloudFormation stack, AWS profile, or domain.

```sh
# Specify bucket and origin directly
stellar-build publish --bucket example-public-assets --origin https://assets.example.com \
  --prefix example/v1.2.0 dist/example.zip dist/SHA256SUMS

# Or read bucket and origin from CloudFormation stack outputs
stellar-build publish --cfn-stack ExampleAssets --bucket-output AssetsBucketName --origin-output AssetsDomain \
  --prefix example/v1.2.0 --profile example-dev dist/example.zip dist/SHA256SUMS
```

An origin output without a URL scheme (such as `assets.example.com`) automatically gets `https://`. Passing both direct flags and CloudFormation flags, or neither, is a usage error. When `--profile` or `--region` is omitted, `aws` falls back to its ambient environment.

### How publishing works

Each file is uploaded to `<prefix>/<filename>` with `Cache-Control: max-age=31536000, immutable`. Because keys are cached immutably for a year, an existing key must never be overwritten with different bytes.

`publish` runs in three stages:

1. **Gather:** lists all existing keys under `<prefix>` via `aws s3api list-objects-v2` (across all pages). For listed keys only, downloads `<origin>/<key>` and computes its SHA-256. Unlisted keys are never requested before upload because CloudFront caches negative responses (such as a 403 for a missing key) for 10 seconds by default, which would poison the post-upload verification check.
2. **Plan:** schedules unlisted keys for upload, skips listed keys whose public bytes already match the local file's SHA-256, and reports a problem if a listed key holds different bytes or cannot be fetched publicly. If any problem is found, nothing is uploaded.
3. **Execute:** uploads planned files with `aws s3 cp`, setting `Cache-Control: max-age=31536000, immutable` and the inferred content type, then downloads each uploaded file from `<origin>/<key>` to verify its SHA-256.

Pass `--dry-run` to print the plan without uploading.

### Content types

| Extension or filename                 | Content-Type                |
| ------------------------------------- | --------------------------- |
| `.zip`                                | `application/zip`           |
| `.json`                               | `application/json`          |
| `.txt`, `SHA256SUMS`                  | `text/plain; charset=utf-8` |
| `.wasm`                               | `application/wasm`          |
| `.js`, `.ts`                          | `text/javascript`           |
| Anything else (e.g. `.rknn`, `.onnx`) | `application/octet-stream`  |

Override a content type by extension or filename with `--content-type`, such as `--content-type .task=application/x-task`.

### Exit codes

| Exit code | Meaning                                                                                                  |
| --------- | -------------------------------------------------------------------------------------------------------- |
| `0`       | All files uploaded or already matched publicly                                                           |
| `1`       | A remote key held different bytes, an upload failed, or post-upload verification failed                  |
| `2`       | Usage error, missing local file, or `aws` failed to describe the CloudFormation stack or list the bucket |

## Serving a web export

```sh
stellar-build serve-web build/web --port 8060
```

`serve-web` serves a folder on `127.0.0.1` with headers required by Godot web exports:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `Cache-Control: no-store`

It serves `.js`, `.mjs`, and `.ts` as `text/javascript` (browsers reject ES modules served as `video/mp2t`) and `.wasm` as `application/wasm`.

Pass `--port 0` to bind an available ephemeral port. The first line printed to stdout is `http://127.0.0.1:<port>`, which test harnesses can read to connect.

## Releasing `@besuperstellar/stellar-build`

`@besuperstellar/stellar-build` publishes to the public npm registry from GitHub Actions with provenance via npm trusted publishing. The `release.yml` workflow triggers on `v*` tags, verifies the tag matches `v` plus `package.json`'s `version`, runs `make check test dist`, and executes `npm publish --provenance` using GitHub's OIDC token. After the first publish, no npm token is stored in GitHub secrets. A ruleset lets only repository admins create, update, or delete `v*` tags, since any `v*` tag publishes.

### Routine releases

1. Update `version` in `package.json` and add an entry to `CHANGELOG.md`.
2. Run `make schemas` so every generated schema's `$id` reflects the new version.
3. Commit the changes, create the `v<version>` tag, and push the tag.

Before 1.0, any change to the lock format, the expectation file format, or `InspectedPackage` requires a minor version bump so generated schemas receive a new `$id`.

### The first publish

npm sets a trusted publisher only on a package that already exists, and trusted publishing can't create a package. So the first version, `0.1.0`, publishes from `release.yml` with a short-lived token, and trusted publishing takes over from the next version:

1. On npmjs.com, create a granular access token: **Read and write** on the `@besuperstellar` scope, **Bypass 2FA** on (CI can't answer a 2FA prompt), and the shortest expiry offered. Bypass-2FA tokens can publish directly until npm removes that, expected in January 2027.
2. Add it to the repository as the Actions secret `NPM_FIRST_PUBLISH_TOKEN`. The `Publish` step passes it as `NODE_AUTH_TOKEN`; npm tries trusted publishing first, finds no trusted publisher, and uses the token.
3. Push the `v0.1.0` tag. `release.yml` publishes `0.1.0` with provenance, since the repository is public.
4. On npmjs.com, in the package's settings, add a trusted publisher for GitHub Actions: repository `besuperstellar/stellar-build`, workflow `release.yml`. A new trusted publisher must publish within 2 days, or it expires, so add it close to the next release, or add it again then.
5. Delete the secret, then revoke the token on npmjs.com. Without the secret, `NODE_AUTH_TOKEN` is empty and every publish goes through trusted publishing.
