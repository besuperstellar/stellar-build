import { execFile } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CommandContext } from '../command.ts'
import { COMMANDS, runCommandLine } from './dispatch.ts'

async function scratch(): Promise<CommandContext> {
  const work = await mkdtemp(join(tmpdir(), 'cli-'))
  return {
    cwd: work,
    env: { HOME: work, PATH: '', STELLAR_BUILD_CACHE: join(work, 'cache') },
    homeDirectory: work,
    readStdin: async () => '',
  }
}

describe('runCommandLine', () => {
  it('lists every command with --help, and exits 0', async () => {
    const result = await runCommandLine(['--help'], await scratch())
    expect(result.exitCode).toBe(0)
    for (const command of COMMANDS) {
      expect(result.stdout[0]).toContain(`  ${command.words.join(' ')} `)
    }
  })

  it("prints each command's usage with --help", async () => {
    const context = await scratch()
    for (const command of COMMANDS) {
      const result = await runCommandLine([...command.words, '--help'], context)
      expect(result.exitCode).toBe(0)
      expect(result.stdout[0]).toMatch(
        new RegExp(`^Usage: stellar-build ${command.words.join(' ')} `),
      )
    }
  })

  it('names no company repository, host, stack or plugin in any usage', async () => {
    const context = await scratch()
    const usages = [(await runCommandLine(['--help'], context)).stdout.join('\n')]
    for (const command of COMMANDS) {
      usages.push((await runCommandLine([...command.words, '--help'], context)).stdout.join('\n'))
    }
    // `host` is the placeholder in publish's `--origin <https://host>`.
    const ALLOWED_USAGE_HOSTS = new Set(['dl.google.com', '127.0.0.1', 'host'])
    for (const usage of usages) {
      const hosts = [...usage.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map(match => match[1])
      expect(hosts.filter(host => !ALLOWED_USAGE_HOSTS.has(host ?? ''))).toEqual([])
      expect(usage.replaceAll('@besuperstellar/', '')).not.toMatch(/superstellar/i)
    }
  })

  it('lists the commands of a group, exiting 2 without --help and 0 with it', async () => {
    const context = await scratch()
    const bare = await runCommandLine(['android'], context)
    expect(bare.exitCode).toBe(2)
    expect(bare.stderr[0]).toMatch(/^Usage: stellar-build android <command>/)
    expect(bare.stderr[0]).toContain('android inspect')
    expect(bare.stderr[0]).not.toContain('godot run')
    expect((await runCommandLine(['godot', 'export-templates', '--help'], context)).exitCode).toBe(
      0,
    )
  })

  it('exits 2 for an unknown command, and for a usage error, with the usage on standard error', async () => {
    const context = await scratch()
    const unknown = await runCommandLine(['frobnicate'], context)
    expect(unknown).toMatchObject({ exitCode: 2, stdout: [] })
    expect(unknown.stderr[0]).toBe('stellar-build has no command frobnicate')
    const usage = await runCommandLine(['release', 'zip', '--nope'], context)
    expect(usage.exitCode).toBe(2)
    expect(usage.stdout).toEqual([])
    expect(usage.stderr.at(-1)).toMatch(/^Usage: stellar-build release zip /)
  })

  it('exits 1 when a command finds a problem, printing the problem on standard error', async () => {
    const context = await scratch()
    await writeFile(
      join(context.cwd, 'pinned-files.json'),
      JSON.stringify({
        files: [
          { name: 'a', url: 'https://example.com/a', sha256: 'a'.repeat(64), size: 1, path: 'a' },
        ],
      }),
    )
    const result = await runCommandLine(['fetch', '--check'], context)
    expect(result).toEqual({ exitCode: 1, stdout: [], stderr: ['a: a is missing or wrong'] })
    expect(
      (await runCommandLine(['fetch', '--check', '--lock', 'missing.json'], context)).exitCode,
    ).toBe(2)
  })
})

describe('src/cli.ts', () => {
  it('runs as a program, printing the usage and exiting 0 with --help', async () => {
    const { code, stdout } = await new Promise<{ code: number; stdout: string }>(resolve => {
      execFile(
        process.execPath,
        [join(import.meta.dirname, '../cli.ts'), '--help'],
        (error, out) => {
          resolve({ code: error === null ? 0 : Number(error.code), stdout: out })
        },
      )
    })
    expect(code).toBe(0)
    expect(stdout).toMatch(/^Usage: stellar-build <command>/)
  })
})
