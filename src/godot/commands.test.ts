import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeFakeGodot } from '../../test/support/fake-godot.ts'
import type { CommandContext, CommandHandler } from '../command.ts'
import {
  exportTemplatesInstallCommand,
  exportTemplatesLockCommand,
  godotExtensionListCommand,
  godotImportCommand,
  godotRunCommand,
  godotVersionCommand,
} from './commands.ts'

async function project(godotBody = 'exit 0'): Promise<{ root: string; context: CommandContext }> {
  const work = await mkdtemp(join(tmpdir(), 'godot-commands-'))
  const root = join(work, 'project')
  await mkdir(join(root, 'addons/a'), { recursive: true })
  await writeFile(join(root, 'project.godot'), '')
  await writeFile(join(root, 'addons/a/a.gdextension'), '[libraries]\n')
  await writeFakeGodot(join(work, 'godot'), '4.7.2.stable.official.test', godotBody)
  return {
    root,
    context: {
      cwd: root,
      env: { GODOT: join(work, 'godot'), PATH: '', STELLAR_BUILD_CACHE: join(work, 'cache') },
      homeDirectory: join(work, 'home'),
      readStdin: async () => '',
    },
  }
}

describe('the godot commands', () => {
  const handlers: [string, CommandHandler][] = [
    ['godot version', godotVersionCommand],
    ['godot extension-list', godotExtensionListCommand],
    ['godot import', godotImportCommand],
    ['godot run', godotRunCommand],
    ['godot export-templates lock', exportTemplatesLockCommand],
    ['godot export-templates install', exportTemplatesInstallCommand],
  ]
  for (const [name, handler] of handlers) {
    it(`${name} prints its usage with --help`, async () => {
      const { context } = await project()
      const result = await handler(['--help'], context)
      expect(result).toMatchObject({ problems: [], usageError: false })
      expect(result.output[0]).toMatch(new RegExp(`^Usage: stellar-build ${name} `))
    })
  }
})

describe('godotVersionCommand', () => {
  it('prints the path of the Godot it finds', async () => {
    const { context } = await project()
    expect(await godotVersionCommand(['--version', '4.7.2'], context)).toEqual({
      problems: [],
      output: [context.env.GODOT],
      usageError: false,
    })
  })

  it('reports a wrong version as an environment error', async () => {
    const { context } = await project()
    const result = await godotVersionCommand(['--version', '4.7.3'], context)
    expect(result).toMatchObject({ usageError: true })
    expect(result.problems[0]).toMatch(
      /Godot reports the version 4\.7\.2\.stable\.official\.test, not 4\.7\.3$/,
    )
  })

  it('needs --version', async () => {
    const { context } = await project()
    expect((await godotVersionCommand([], context)).usageError).toBe(true)
  })
})

describe('godotExtensionListCommand', () => {
  it('writes the extension list', async () => {
    const { root, context } = await project()
    const result = await godotExtensionListCommand([], context)
    expect(result.output).toEqual([
      '.godot/extension_list.cfg: 1 extension(s)',
      '  res://addons/a/a.gdextension',
    ])
    expect(await readFile(join(root, '.godot/extension_list.cfg'), 'utf8')).toBe(
      'res://addons/a/a.gdextension\n',
    )
  })
})

describe('godotRunCommand and godotImportCommand', () => {
  it('writes the extension list, then runs Godot with the arguments after --', async () => {
    const { root, context } = await project('echo "args: $*"; echo "[fixture] ok"')
    const result = await godotRunCommand(
      ['--version', '4.7.2', '--expect-line', '[fixture] ok', '--', '--quit-after', '2'],
      context,
    )
    expect(result.problems).toEqual([])
    expect(result.output).toContain(`args: --headless --path ${root} --quit-after 2`)
    expect(await readFile(join(root, '.godot/extension_list.cfg'), 'utf8')).toBe(
      'res://addons/a/a.gdextension\n',
    )
  })

  it('reports a crash and a missing line', async () => {
    const { context } = await project('kill -ABRT $$')
    const result = await godotRunCommand(
      ['--version', '4.7.2', '--expect-line', '[fixture] ok'],
      context,
    )
    expect(result).toMatchObject({
      problems: ['Godot was ended by SIGABRT', 'Godot printed no "[fixture] ok" line'],
      usageError: false,
    })
  })

  it('imports with --import', async () => {
    const { root, context } = await project('echo "args: $*"; exit 1')
    const result = await godotImportCommand(['--version', '4.7.2'], context)
    expect(result.problems).toEqual(['Godot exited 1'])
    expect(result.output).toContain(`args: --headless --path ${root} --import`)
  })

  it('refuses a timeout that is not a whole number of seconds', async () => {
    const { context } = await project()
    const result = await godotImportCommand(['--version', '4.7.2', '--timeout', 'soon'], context)
    expect(result.usageError).toBe(true)
  })
})
