import { spawn } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, expect, it } from 'vitest'
import { serveWebCommand } from './commands.ts'

const commandsModule = join(import.meta.dirname, 'commands.ts')

describe('serveWebCommand', () => {
  it('prints the bound address first with --port 0, serves, and stops on SIGTERM', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'serve-web-'))
    await writeFile(join(folder, 'index.html'), '<html></html>')
    const script =
      `const { serveWebCommand } = await import(${JSON.stringify(commandsModule)});` +
      `const result = await serveWebCommand(['.', '--port', '0'], { cwd: ${JSON.stringify(folder)}, ` +
      `env: process.env, homeDirectory: '', readStdin: async () => '' });` +
      `process.exitCode = result.problems.length > 0 ? 1 : 0`
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)))
    try {
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      const first = await lines.next()
      expect(first.value).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      const response = await fetch(`${first.value}/`)
      expect(await response.text()).toBe('<html></html>')
    } finally {
      child.kill('SIGTERM')
    }
    expect(await exited).toBe(0)
  })

  it('refuses a missing folder, and prints its usage with --help', async () => {
    const context = { cwd: tmpdir(), env: {}, homeDirectory: '', readStdin: async () => '' }
    expect(await serveWebCommand(['missing-folder-here'], context)).toMatchObject({
      usageError: true,
    })
    expect((await serveWebCommand(['--help'], context)).output[0]).toMatch(
      /^Usage: stellar-build serve-web /,
    )
  })
})
