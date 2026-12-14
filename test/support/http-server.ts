import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export type TestServer = {
  origin: string
  requests: { method: string; url: string; range: string | null }[]
  close(): Promise<void>
}

/** Starts an HTTP server on 127.0.0.1 with a free port, recording each request it answers. */
export async function startServer(
  handle: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
): Promise<TestServer> {
  const requests: TestServer['requests'] = []
  const server = createServer((request, response) => {
    requests.push({
      method: request.method ?? '',
      url: request.url ?? '',
      range: request.headers.range ?? null,
    })
    Promise.resolve(handle(request, response)).catch(error => {
      response.statusCode = 500
      response.end(String(error))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no TCP address')
  const port = (address satisfies AddressInfo).port
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/**
 * Answers with `bytes`, honouring a `Range: bytes=<start>-[<end>]` header with a 206, or a 416
 * when the start lies past the end.
 */
export function serveBytes(request: IncomingMessage, response: ServerResponse, bytes: Uint8Array) {
  const found = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '')
  if (found === null) {
    response.writeHead(200, { 'Content-Length': bytes.length })
    response.end(bytes)
    return
  }
  const start = Number(found[1])
  const end = found[2] === '' || found[2] === undefined ? bytes.length - 1 : Number(found[2])
  if (start >= bytes.length) {
    response.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` })
    response.end()
    return
  }
  const last = Math.min(end, bytes.length - 1)
  response.writeHead(206, {
    'Content-Length': last - start + 1,
    'Content-Range': `bytes ${start}-${last}/${bytes.length}`,
  })
  response.end(bytes.subarray(start, last + 1))
}
