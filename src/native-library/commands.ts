import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  type CommandContext,
  type CommandResult,
  parseCommandArgs,
  usageProblem,
} from '../command.ts'
import { describeError } from '../errors.ts'
import {
  DOTTED_VERSION,
  type LibraryFloors,
  type LibraryRequirement,
  libraryFloorProblems,
  libraryRequirements,
} from './floor.ts'
import { type NativeLibrary, readNativeLibrary } from './native-library.ts'

const FLOOR_USAGE = `Usage: stellar-build native-library floor <library>… [--macos <version>] [--glibc <version>]

Prints what each library requires, then checks it against the floor for its format: each slice
of a Mach-O library against --macos, an ELF library against --glibc. Give at least one floor. A
library whose format has no floor is a problem.
  --macos <version>  the newest macOS a Mach-O slice may require, such as 12.0
  --glibc <version>  the newest glibc an ELF library may require, such as 2.35`

export async function nativeLibraryFloorCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, FLOOR_USAGE, {
    macos: { type: 'string' },
    glibc: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [FLOOR_USAGE], usageError: false }
  if (positionals.length === 0) {
    return usageProblem('native-library floor takes one or more libraries', FLOOR_USAGE)
  }
  const floors: LibraryFloors = {
    ...(values.macos === undefined ? {} : { macos: values.macos }),
    ...(values.glibc === undefined ? {} : { glibc: values.glibc }),
  }
  if (floors.macos === undefined && floors.glibc === undefined) {
    return usageProblem('give --macos <version>, --glibc <version>, or both', FLOOR_USAGE)
  }
  for (const [flag, floor] of Object.entries(floors)) {
    if (!DOTTED_VERSION.test(floor)) {
      return usageProblem(`--${flag} takes a version such as 12.0, not ${floor}`, FLOOR_USAGE)
    }
  }

  const read = await readLibraries(positionals, context.cwd)
  if ('problems' in read) return { problems: read.problems, output: [], usageError: true }
  const { libraries } = read

  return {
    problems: libraries.flatMap(({ path, library }) => libraryFloorProblems(path, library, floors)),
    output: libraries.map(({ path, library }) =>
      requirementLine(path, libraryRequirements(library)),
    ),
    usageError: false,
  }
}

/**
 * Reads each library, its path resolved from `cwd`, or returns one problem per file that isn't one,
 * naming each path as given.
 */
export async function readLibraries(
  paths: readonly string[],
  cwd: string,
): Promise<{ libraries: { path: string; library: NativeLibrary }[] } | { problems: string[] }> {
  const libraries: { path: string; library: NativeLibrary }[] = []
  const problems: string[] = []
  for (const path of paths) {
    const read = await readLibrary(resolve(cwd, path))
    if ('problem' in read) problems.push(`${path}: ${read.problem}`)
    else libraries.push({ path, library: read })
  }
  return problems.length > 0 ? { problems } : { libraries }
}

async function readLibrary(path: string): Promise<NativeLibrary | { problem: string }> {
  try {
    return readNativeLibrary(await readFile(path))
  } catch (error) {
    return { problem: describeError(error) }
  }
}

/** Returns a library's requirements as one line, such as `lib.dylib: macOS 10.13 (x86_64), macOS 12.0 (arm64)`. */
export function requirementLine(path: string, requirements: readonly LibraryRequirement[]): string {
  const parts = requirements.map(requirement => {
    if (requirement.format === 'elf') {
      return requirement.glibc === null ? 'no glibc version' : `glibc ${requirement.glibc}`
    }
    return requirement.macos === null
      ? `no minimum macOS (${requirement.cpu})`
      : `macOS ${requirement.macos} (${requirement.cpu})`
  })
  return `${path}: ${parts.join(', ')}`
}
