import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'

export type WebServer = { url: string; close(): Promise<void> }

/**
 * Headers for cross-origin isolation, which a threaded Godot web export needs, and no caching, so
 * that a browser always loads the latest export.
 */
export const WEB_EXPORT_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cache-Control': 'no-store',
} as const

// Serve `.ts` as text/javascript because browsers reject ES modules served as video/mp2t.
const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript'],
  ['.mjs', 'text/javascript'],
  ['.ts', 'text/javascript'],
  ['.wasm', 'application/wasm'],
  ['.json', 'application/json'],
  ['.css', 'text/css'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.ogg', 'audio/ogg'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
])

/** Returns the content type a file is served with, by its extension. */
export function webContentType(path: string): string {
  return CONTENT_TYPES.get(extname(path).toLowerCase()) ?? 'application/octet-stream'
}

/**
 * Serves the files of `folder` on 127.0.0.1, a folder's `index.html` for the folder. Port 0 takes a
 * free port; the returned URL names the bound one.
 */
export async function startWebServer(folder: string, port: number): Promise<WebServer> {
  const root = resolve(folder)
  const server = createServer((request, response) => {
    serveFile(root, request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500, WEB_EXPORT_HEADERS)
      response.end()
    })
  })
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolveListen()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no TCP address')
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>(resolveClose => {
        server.closeAllConnections()
        server.close(() => resolveClose())
      }),
  }
}

async function serveFile(
  root: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { ...WEB_EXPORT_HEADERS, Allow: 'GET, HEAD' })
    response.end()
    return
  }
  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname)
  } catch {
    response.writeHead(400, WEB_EXPORT_HEADERS)
    response.end()
    return
  }
  let path = resolve(join(root, pathname))
  if (path !== root && !path.startsWith(`${root}${sep}`)) {
    response.writeHead(404, WEB_EXPORT_HEADERS)
    response.end()
    return
  }
  let found = await stat(path).catch(() => null)
  if (found?.isDirectory() === true) {
    path = join(path, 'index.html')
    found = await stat(path).catch(() => null)
  }
  if (found === null || !found.isFile()) {
    response.writeHead(404, WEB_EXPORT_HEADERS)
    response.end()
    return
  }
  response.writeHead(200, {
    ...WEB_EXPORT_HEADERS,
    'Content-Type': webContentType(path),
    'Content-Length': found.size,
  })
  if (request.method === 'HEAD') {
    response.end()
    return
  }
  await pipeline(createReadStream(path), response)
}
