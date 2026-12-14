import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { serveBytes, startServer, type TestServer } from '../../test/support/http-server.ts'
import { httpRangeSource } from './random-access-source.ts'
import { readZipEntries, readZipEntryBytes } from './zip-reader.ts'

const fixture = join(import.meta.dirname, '../../test/fixtures/archives/info-zip.zip')
let server: TestServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

describe('httpRangeSource', () => {
  it('follows a redirect, then reads ranges from the final URL', async () => {
    const bytes = await readFile(fixture)
    server = await startServer((request, response) => {
      if (request.url === '/release.zip') {
        response.writeHead(302, { Location: '/storage/release.zip?signature=1' })
        response.end()
      } else {
        serveBytes(request, response, bytes)
      }
    })
    const source = await httpRangeSource(`${server.origin}/release.zip`)
    if ('problem' in source) throw new Error(source.problem)
    expect(source.sizeInBytes).toBe(bytes.length)
    const entries = await readZipEntries(source)
    const readme = entries.find(entry => entry.name === 'tree/README.txt')
    if (readme === undefined) throw new Error('no README.txt')
    expect(Buffer.from(await readZipEntryBytes(source, readme)).toString()).toBe('read me\n')
    expect(server.requests[0]).toEqual({ method: 'GET', url: '/release.zip', range: 'bytes=0-0' })
    expect(server.requests.slice(2).every(request => request.url.startsWith('/storage/'))).toBe(
      true,
    )
  })

  it('sends no Authorization to the final URL on another origin', async () => {
    const bytes = await readFile(fixture)
    const storageAuthorizations: (string | null)[] = []
    const storage = await startServer((request, response) => {
      storageAuthorizations.push(request.headers.authorization ?? null)
      serveBytes(request, response, bytes)
    })
    try {
      server = await startServer((_, response) => {
        response.writeHead(302, { Location: `${storage.origin}/release.zip?signature=1` })
        response.end()
      })
      const source = await httpRangeSource(`${server.origin}/release.zip`, {
        Authorization: 'Bearer secret',
        Accept: 'application/octet-stream',
      })
      if ('problem' in source) throw new Error(source.problem)
      await readZipEntries(source)
      expect(storage.requests.length).toBeGreaterThan(1)
      expect(storageAuthorizations.every(authorization => authorization === null)).toBe(true)
    } finally {
      await storage.close()
    }
  })

  it('keeps Authorization for a final URL on the same origin', async () => {
    const bytes = await readFile(fixture)
    const authorizations: (string | null)[] = []
    server = await startServer((request, response) => {
      authorizations.push(request.headers.authorization ?? null)
      if (request.url === '/release.zip') {
        response.writeHead(302, { Location: '/storage/release.zip' })
        response.end()
      } else {
        serveBytes(request, response, bytes)
      }
    })
    const source = await httpRangeSource(`${server.origin}/release.zip`, {
      Authorization: 'Bearer secret',
    })
    if ('problem' in source) throw new Error(source.problem)
    await source.read(0, 4)
    expect(authorizations).toEqual(['Bearer secret', 'Bearer secret', 'Bearer secret'])
  })

  it('reports a server that ignores Range', async () => {
    server = await startServer((_, response) => {
      response.writeHead(200, { 'Content-Length': 3 })
      response.end('abc')
    })
    expect(await httpRangeSource(`${server.origin}/file`)).toEqual({
      problem: `${server.origin}/file: the server answered a range request with the whole file`,
    })
  })

  it('resolves the final URL again, once, after a 403 on a later read', async () => {
    const bytes = await readFile(fixture)
    let signature = 1
    server = await startServer((request, response) => {
      if (request.url === '/release.zip') {
        response.writeHead(302, { Location: `/storage/release.zip?signature=${signature}` })
        response.end()
      } else if (request.url === `/storage/release.zip?signature=${signature}`) {
        serveBytes(request, response, bytes)
      } else {
        response.writeHead(403)
        response.end()
      }
    })
    const source = await httpRangeSource(`${server.origin}/release.zip`)
    if ('problem' in source) throw new Error(source.problem)
    signature = 2
    expect(Buffer.from(await source.read(0, 4))).toEqual(bytes.subarray(0, 4))
    expect(server.requests.map(request => request.url)).toEqual([
      '/release.zip',
      '/storage/release.zip?signature=1',
      '/storage/release.zip?signature=1',
      '/release.zip',
      '/storage/release.zip?signature=2',
      '/storage/release.zip?signature=2',
    ])
  })
})
