import { resolve } from 'node:path'
import type { CommandContext, CommandResult } from '../command.ts'
import { parseCommandArgs, usageProblem } from '../command.ts'
import { DEFAULT_LOCK } from '../pinned-files/commands.ts'
import { godotCppCmakeArguments } from './cmake.ts'
import { deriveGodotApi } from './dump.ts'

const API_USAGE = `Usage: stellar-build godot api [--lock <file>] [--version <x.y.z>] [--cmake-arguments]

Prints the folder holding extension_api.json and gdextension_interface.json, which the lock's
Godot editor for this computer dumps into the cache the first time. GODOT and PATH are not
consulted.
  --lock <file>      the lock, ${DEFAULT_LOCK} by default
  --version <x.y.z>  the editor named godot-<version>-*, needed when the lock pins several
  --cmake-arguments  prints godot-cpp's two CMake flags for the folder instead, one per line`

export async function godotApiCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, API_USAGE, {
    lock: { type: 'string' },
    version: { type: 'string' },
    'cmake-arguments': { type: 'boolean' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [API_USAGE], usageError: false }
  if (positionals.length > 0) return usageProblem('godot api takes no arguments', API_USAGE)
  const version = values.version ?? null
  if (version !== null && !/^\d+\.\d+(\.\d+)?$/.test(version)) {
    return usageProblem('--version takes a Godot version, such as 4.7.2', API_USAGE)
  }
  const derived = await deriveGodotApi(
    { ...context.env, HOME: context.env.HOME || context.homeDirectory },
    { lockPath: resolve(context.cwd, values.lock ?? DEFAULT_LOCK), version },
  )
  if (!derived.ok) {
    return { problems: derived.problems, output: [], usageError: derived.usageError }
  }
  const folder = resolve(context.cwd, derived.folder)
  return {
    problems: [],
    output: values['cmake-arguments'] === true ? godotCppCmakeArguments(folder) : [folder],
    usageError: false,
  }
}
