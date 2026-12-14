import { open, stat } from 'node:fs/promises'
import { describeError } from '../errors.ts'

export type RandomAccessSource = {
  /** The file's path or address, for messages. */
  name: string
  sizeInBytes: number
  read(offset: number, length: number): Promise<Uint8Array>
}

/** Returns a source that reads the file at `path`, opening it for each read. */
export async function fileSource(path: string): Promise<RandomAccessSource> {
  const { size } = await stat(path)
  return {
    name: path,
    sizeInBytes: size,
    async read(offset, length) {
      checkRange(path, size, offset, length)
      const handle = await open(path, 'r')
      try {
        const bytes = new Uint8Array(length)
        let filled = 0
        while (filled < length) {
          const { bytesRead } = await handle.read(bytes, filled, length - filled, offset + filled)
          if (bytesRead === 0)
            throw new Error(`${path}: ended at ${offset + filled} of ${size} bytes`)
          filled += bytesRead
        }
        return bytes
      } finally {
        await handle.close()
      }
    },
  }
}

/**
 * Returns a source that reads the file at `url` by HTTP range requests, or the reason it can't.
 *
 * It opens with a GET for `Range: bytes=0-0`, not a HEAD: GitHub redirects a release download to
 * signed storage, which may refuse HEAD. Later reads go to the final URL. A signed URL expires,
 * so a 401 or 403 on a later read resolves the final URL again, once.
 *
 * Later reads to a final URL on another origin carry no `Authorization`: `fetch` drops it on a
 * redirect to another origin, and the token must not reach that origin on a direct request either.
 */
export async function httpRangeSource(
  url: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<RandomAccessSource | { problem: string }> {
  const opened = await resolveRangeUrl(url, headers)
  if ('problem' in opened) return opened
  const sizeInBytes = opened.sizeInBytes
  let finalUrl = opened.finalUrl
  let laterHeaders = laterReadHeaders(headers, url, finalUrl)
  return {
    name: url,
    sizeInBytes,
    async read(offset, length) {
      checkRange(url, sizeInBytes, offset, length)
      if (length === 0) return new Uint8Array(0)
      let response = await rangeRequest(finalUrl, laterHeaders, offset, length)
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel()
        const reopened = await resolveRangeUrl(url, headers)
        if ('problem' in reopened) throw new Error(reopened.problem)
        finalUrl = reopened.finalUrl
        laterHeaders = laterReadHeaders(headers, url, finalUrl)
        response = await rangeRequest(finalUrl, laterHeaders, offset, length)
      }
      if (response.status !== 206) {
        await response.body?.cancel()
        throw new Error(`${url}: answered ${response.status} to a range request`)
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.length !== length) {
        throw new Error(`${url}: asked for ${length} bytes at ${offset}, got ${bytes.length}`)
      }
      return bytes
    },
  }
}

async function resolveRangeUrl(
  url: string,
  headers: Readonly<Record<string, string>>,
): Promise<{ finalUrl: string; sizeInBytes: number } | { problem: string }> {
  let response: Response
  try {
    response = await fetch(url, { headers: { ...headers, Range: 'bytes=0-0' } })
  } catch (error) {
    return { problem: `${url}: ${describeError(error)}` }
  }
  await response.body?.cancel()
  if (response.status === 200) {
    return { problem: `${url}: the server answered a range request with the whole file` }
  }
  if (response.status !== 206) {
    return { problem: `${url}: answered ${response.status} to a range request` }
  }
  const found = /^bytes 0-0\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
  if (found?.[1] === undefined) {
    return { problem: `${url}: a range answer without the file's size in Content-Range` }
  }
  return { finalUrl: response.url || url, sizeInBytes: Number(found[1]) }
}

function laterReadHeaders(
  headers: Readonly<Record<string, string>>,
  url: string,
  finalUrl: string,
): Readonly<Record<string, string>> {
  if (new URL(finalUrl).origin === new URL(url).origin) return headers
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'authorization'),
  )
}

function rangeRequest(
  url: string,
  headers: Readonly<Record<string, string>>,
  offset: number,
  length: number,
): Promise<Response> {
  return fetch(url, { headers: { ...headers, Range: `bytes=${offset}-${offset + length - 1}` } })
}

function checkRange(name: string, size: number, offset: number, length: number): void {
  if (offset < 0 || length < 0 || offset + length > size) {
    throw new Error(`${name}: ${length} bytes at ${offset} lie outside its ${size} bytes`)
  }
}
