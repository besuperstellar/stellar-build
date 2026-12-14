import { parseArgs } from 'node:util'
import { describeError } from './errors.ts'

/**
 * What a command handler returns. The exit code follows from it: 2 for a usage or environment
 * error, else 1 when there are problems, else 0.
 */
export type CommandResult = { problems: string[]; output: string[]; usageError: boolean }

export type CommandContext = {
  cwd: string
  env: NodeJS.ProcessEnv
  homeDirectory: string
  readStdin: () => Promise<string>
}

export type CommandHandler = (
  args: readonly string[],
  context: CommandContext,
) => Promise<CommandResult>

export function commandExitCode(result: CommandResult): 0 | 1 | 2 {
  if (result.usageError) return 2
  return result.problems.length > 0 ? 1 : 0
}

export function usageProblem(problem: string, usage: string): CommandResult {
  return { problems: [problem], output: [usage], usageError: true }
}

type ParseArgsOptions = NonNullable<NonNullable<Parameters<typeof parseArgs>[0]>['options']>

/** Parses a command's arguments, or returns its usage error. */
export function parseCommandArgs<const T extends ParseArgsOptions>(
  args: readonly string[],
  usage: string,
  options: T,
) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: true, strict: true })
  } catch (error) {
    return { result: usageProblem(describeError(error), usage) }
  }
}
