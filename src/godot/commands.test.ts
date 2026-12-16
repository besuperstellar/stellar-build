import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeFakeGodot } from '../../test/support/fake-godot.ts'
import { NATIVE_LIBRARY_FIXTURES } from '../../test/support/native-libraries.ts'
import { type CommandContext, type CommandHandler, commandExitCode } from '../command.ts'
import {
  exportTemplatesInstallCommand,
  exportTemplatesLockCommand,
  godotExtensionListCommand,
  godotImportCommand,
  godotLibraryExportsCommand,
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
    ['godot library-exports', godotLibraryExportsCommand],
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

describe('godotLibraryExportsCommand', () => {
  // The libraries are read from the fixtures, and the .gdextension from the project.
  async function check(entrySymbol: string | null, args: readonly string[]) {
    const { root, context } = await project()
    const configuration = entrySymbol === null ? '' : `entry_symbol = "${entrySymbol}"\n`
    await writeFile(join(root, 'example.gdextension'), `[configuration]\n${configuration}`)
    const library = (name: string) => join(NATIVE_LIBRARY_FIXTURES, name)
    return godotLibraryExportsCommand(
      args.map(arg => (arg.includes('.') && !arg.endsWith('.gdextension') ? library(arg) : arg)),
      { ...context, cwd: root },
    )
  }

  it('prints each library and passes one that exports its entry symbol and leaks no runtime', async () => {
    const result = await check('stellar_exported', [
      'elf-x86_64.so',
      '--gdextension',
      'example.gdextension',
    ])
    expect(result).toEqual({
      problems: [],
      output: [
        `${join(NATIVE_LIBRARY_FIXTURES, 'elf-x86_64.so')}: 3 exports: the entry symbol, ` +
          '0 C++ runtime (weak or unique), 2 other',
      ],
      usageError: false,
    })
  })

  it('exits 1 for a missing entry symbol, or more other exports than allowed', async () => {
    const missing = await check('example_init', [
      'elf-x86_64.so',
      '--gdextension',
      'example.gdextension',
    ])
    expect(missing.problems).toEqual([
      `${join(NATIVE_LIBRARY_FIXTURES, 'elf-x86_64.so')} doesn't export the entry symbol example_init`,
    ])
    expect(commandExitCode(missing)).toBe(1)
    const ceiling = await check('stellar_exported', [
      'elf-x86_64.so',
      '--gdextension',
      'example.gdextension',
      '--max-other-exports',
      '0',
    ])
    expect(commandExitCode(ceiling)).toBe(1)
  })

  it('exits 2 for an extension without entry_symbol, a missing file, or a file that is no library', async () => {
    const noEntry = await check(null, ['elf-x86_64.so', '--gdextension', 'example.gdextension'])
    expect(noEntry.problems).toEqual(['example.gdextension names no entry_symbol'])
    expect(commandExitCode(noEntry)).toBe(2)
    const unreadable = await check('stellar_exported', [
      'missing.so',
      'java.class',
      '--gdextension',
      'example.gdextension',
    ])
    expect(unreadable.problems).toHaveLength(2)
    expect(unreadable.problems[1]).toMatch(/java\.class: not an ELF or Mach-O library$/)
    expect(commandExitCode(unreadable)).toBe(2)
    expect(commandExitCode(await check('x', ['elf-x86_64.so']))).toBe(2)
  })
})
