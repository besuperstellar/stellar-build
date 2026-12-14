import { posix } from 'node:path'

/** A local file and the key it goes to. */
export type PublishFile = { key: string; sourcePath: string; sha256: string; contentType: string }

export type PublishPlan = { upload: PublishFile[]; unchanged: PublishFile[]; problems: string[] }

const CONTENT_TYPES = new Map([
  ['.zip', 'application/zip'],
  ['.json', 'application/json'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.js', 'text/javascript'],
  ['.ts', 'text/javascript'],
])
const FILE_CONTENT_TYPES = new Map([['SHA256SUMS', 'text/plain; charset=utf-8']])
const DEFAULT_CONTENT_TYPE = 'application/octet-stream'

/**
 * Returns a file's content type: an override for its name or extension first, then the type of its
 * name (`SHA256SUMS`) or extension, else `application/octet-stream`, as for `.rknn` and `.onnx`.
 * `overrides` maps a file name or an extension with its dot to a type.
 */
export function publishContentType(
  fileName: string,
  overrides: ReadonlyMap<string, string> = new Map(),
): string {
  const extension = posix.extname(fileName)
  return (
    overrides.get(fileName) ??
    (extension === '' ? undefined : overrides.get(extension)) ??
    FILE_CONTENT_TYPES.get(fileName) ??
    CONTENT_TYPES.get(extension) ??
    DEFAULT_CONTENT_TYPE
  )
}

/**
 * Sorts each file into an upload, an unchanged key, or a problem. `published` holds each key the
 * bucket lists, with the SHA-256 of the bytes at its public address, or null when that address
 * can't be read. A key the bucket doesn't list is uploaded. When there is any problem, nothing is
 * uploaded, since a published key is cached for a year and must never change.
 */
export function planPublish(
  files: readonly PublishFile[],
  published: ReadonlyMap<string, string | null>,
): PublishPlan {
  const upload: PublishFile[] = []
  const unchanged: PublishFile[] = []
  const problems: string[] = []
  for (const file of files) {
    if (!published.has(file.key)) {
      upload.push(file)
      continue
    }
    const sha256 = published.get(file.key)
    if (sha256 === null || sha256 === undefined) {
      problems.push(`${file.key} is in the bucket, but its public address can't be read`)
    } else if (sha256 === file.sha256) {
      unchanged.push(file)
    } else {
      problems.push(
        `${file.key} holds bytes with SHA-256 ${sha256}, not ${file.sourcePath}'s ${file.sha256}`,
      )
    }
  }
  return { upload: problems.length > 0 ? [] : upload, unchanged, problems }
}

/** Returns a key's public address: the origin, then each segment of the key, URL-encoded. */
export function publicAddress(origin: string, key: string): string {
  return `${origin.replace(/\/+$/, '')}/${key.split('/').map(encodeURIComponent).join('/')}`
}
