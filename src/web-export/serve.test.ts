import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startWebServer, type WebServer } from './serve.ts'

let server: WebServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

async function exportFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'web-export-'))
  await mkdir(join(folder, 'scripts'))
  await writeFile(join(folder, 'index.html'), '<html></html>')
  await writeFile(join(folder, 'scripts/main.ts'), 'export {}')
  await writeFile(join(folder, 'scripts/loader.mjs'), 'export {}')
  await writeFile(join(folder, 'game.wasm'), new Uint8Array([0, 97, 115, 109]))
  await writeFile(join(folder, 'game.pck'), 'pck')
  return folder
}

describe('startWebServer', () => {
  it('serves each file with the three headers and its type', async () => {
    server = await startWebServer(await exportFolder(), 0)
    const types: Record<string, string | null> = {}
    for (const path of [
      '/scripts/main.ts',
      '/scripts/loader.mjs',
      '/game.wasm',
      '/game.pck',
      '/',
    ]) {
      const response = await fetch(`${server.url}${path}`)
      expect(response.status).toBe(200)
      expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin')
      expect(response.headers.get('cross-origin-embedder-policy')).toBe('require-corp')
      expect(response.headers.get('cache-control')).toBe('no-store')
      types[path] = response.headers.get('content-type')
      await response.arrayBuffer()
    }
    expect(types).toEqual({
      '/scripts/main.ts': 'text/javascript',
      '/scripts/loader.mjs': 'text/javascript',
      '/game.wasm': 'application/wasm',
      '/game.pck': 'application/octet-stream',
      '/': 'text/html; charset=utf-8',
    })
  })

  it('answers 404 for a missing file and a path outside the folder', async () => {
    server = await startWebServer(await exportFolder(), 0)
    for (const path of ['/missing.js', '/%2e%2e/%2e%2e/etc/passwd']) {
      const response = await fetch(`${server.url}${path}`)
      expect(response.status).toBe(404)
      await response.arrayBuffer()
    }
  })

  it('names the port it binds in its address', async () => {
    server = await startWebServer(await exportFolder(), 0)
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(server.url).not.toBe('http://127.0.0.1:0')
  })
})
