import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NATIVE_LIBRARY_FIXTURES } from '../../test/support/native-libraries.ts'
import { type CommandContext, commandExitCode } from '../command.ts'
import { nativeLibraryFloorCommand } from './commands.ts'

async function scratch(): Promise<CommandContext> {
  const work = await mkdtemp(join(tmpdir(), 'native-library-commands-'))
  return {
    cwd: NATIVE_LIBRARY_FIXTURES,
    env: { HOME: work },
    homeDirectory: work,
    readStdin: async () => '',
  }
}

describe('nativeLibraryFloorCommand', () => {
  const libraries = ['mach-o-universal.dylib', 'elf-x86_64.so']

  it('checks Mach-O and ELF libraries in one call, each against its own floor', async () => {
    const result = await nativeLibraryFloorCommand(
      [...libraries, '--macos', '12.0', '--glibc', '2.38'],
      await scratch(),
    )
    expect(result).toEqual({
      problems: [],
      output: [
        'mach-o-universal.dylib: macOS 10.13 (x86_64), macOS 12.0 (arm64)',
        'elf-x86_64.so: glibc 2.38',
      ],
      usageError: false,
    })
    expect(commandExitCode(result)).toBe(0)
  })

  it('exits 1 when a library needs a newer system than its floor', async () => {
    const result = await nativeLibraryFloorCommand(
      [...libraries, '--macos', '12.0', '--glibc', '2.35'],
      await scratch(),
    )
    expect(result.problems).toEqual([
      'elf-x86_64.so requires glibc 2.38, newer than the floor 2.35',
    ])
    expect(commandExitCode(result)).toBe(1)
  })

  it('treats no floor, or a floor that is not a version, as a usage error', async () => {
    const context = await scratch()
    expect((await nativeLibraryFloorCommand(libraries, context)).usageError).toBe(true)
    const malformed = await nativeLibraryFloorCommand([...libraries, '--macos', 'twelve'], context)
    expect(malformed.problems).toEqual(['--macos takes a version such as 12.0, not twelve'])
    expect(malformed.usageError).toBe(true)
  })

  it('names every file it cannot read as a library, and exits 2', async () => {
    const result = await nativeLibraryFloorCommand(
      ['missing.so', 'java.class', '--glibc', '2.35'],
      await scratch(),
    )
    expect(result.problems).toHaveLength(2)
    expect(result.problems[0]).toMatch(/^missing\.so: .*ENOENT/)
    expect(result.problems[1]).toBe('java.class: not an ELF or Mach-O library')
    expect(commandExitCode(result)).toBe(2)
  })

  it('prints its usage with --help', async () => {
    const result = await nativeLibraryFloorCommand(['--help'], await scratch())
    expect(result.output[0]).toMatch(/^Usage: stellar-build native-library floor /)
  })
})
