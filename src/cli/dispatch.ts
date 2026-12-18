import { parseArgs } from 'node:util'
import {
  addonsLinkCommand,
  addonsPackCommand,
  addonsSyncCommand,
  addonsUnlinkCommand,
} from '../addons/commands.ts'
import {
  androidInspectCommand,
  androidLockSdkCommand,
  androidSetupCommand,
  androidToolchainCommand,
} from '../android/commands.ts'
import { assetsCheckCommand, assetsPullCommand, assetsPushCommand } from '../assets/commands.ts'
import { type CommandContext, type CommandHandler, commandExitCode } from '../command.ts'
import { describeError } from '../errors.ts'
import {
  exportTemplatesInstallCommand,
  exportTemplatesLockCommand,
  godotExtensionListCommand,
  godotImportCommand,
  godotLibraryExportsCommand,
  godotRunCommand,
  godotVersionCommand,
} from '../godot/commands.ts'
import { godotApiCommand } from '../godot-api/commands.ts'
import { nativeLibraryFloorCommand } from '../native-library/commands.ts'
import {
  fetchCommand,
  lockCommand,
  markLocalCommand,
  pinnedPathCommand,
} from '../pinned-files/commands.ts'
import { publishCommand } from '../publish/commands.ts'
import { releaseZipCommand } from '../release/commands.ts'
import { serveWebCommand } from '../web-export/commands.ts'

export type CommandEntry = { words: readonly string[]; handler: CommandHandler; summary: string }

/** Every subcommand, by the words that name it. */
export const COMMANDS: readonly CommandEntry[] = [
  { words: ['fetch'], handler: fetchCommand, summary: "fetch the lock's files" },
  { words: ['lock'], handler: lockCommand, summary: 'add or replace an entry in the lock' },
  {
    words: ['mark-local'],
    handler: markLocalCommand,
    summary: 'keep files built on this computer',
  },
  { words: ['pinned-path'], handler: pinnedPathCommand, summary: 'print where an entry is' },
  {
    words: ['godot', 'version'],
    handler: godotVersionCommand,
    summary: 'print the path of a Godot editor of a version',
  },
  {
    words: ['godot', 'extension-list'],
    handler: godotExtensionListCommand,
    summary: 'write .godot/extension_list.cfg',
  },
  { words: ['godot', 'import'], handler: godotImportCommand, summary: 'import a project headless' },
  { words: ['godot', 'run'], handler: godotRunCommand, summary: 'run a project headless' },
  {
    words: ['godot', 'api'],
    handler: godotApiCommand,
    summary: "print the folder of the pinned editor's API dump",
  },
  {
    words: ['godot', 'library-exports'],
    handler: godotLibraryExportsCommand,
    summary: "check a GDExtension library's exports against its entry symbol",
  },
  {
    words: ['godot', 'export-templates', 'lock'],
    handler: exportTemplatesLockCommand,
    summary: 'pin export templates in the lock',
  },
  {
    words: ['godot', 'export-templates', 'install'],
    handler: exportTemplatesInstallCommand,
    summary: "install the pinned export templates into Godot's folder",
  },
  {
    words: ['native-library', 'floor'],
    handler: nativeLibraryFloorCommand,
    summary: 'check libraries against macOS and glibc floors',
  },
  {
    words: ['android', 'lock-sdk'],
    handler: androidLockSdkCommand,
    summary: 'pin Android SDK packages',
  },
  {
    words: ['android', 'setup'],
    handler: androidSetupCommand,
    summary: 'install the pinned JDK and SDK packages, and the debug keystore',
  },
  {
    words: ['android', 'toolchain'],
    handler: androidToolchainCommand,
    summary: 'print JAVA_HOME=, ANDROID_HOME= and ANDROID_SDK_ROOT=',
  },
  {
    words: ['android', 'inspect'],
    handler: androidInspectCommand,
    summary: 'check an APK or .aar, or print it as JSON',
  },
  { words: ['release', 'zip'], handler: releaseZipCommand, summary: 'write a release zip' },
  { words: ['publish'], handler: publishCommand, summary: 'upload files to an S3 bucket' },
  { words: ['serve-web'], handler: serveWebCommand, summary: 'serve a web export' },
  {
    words: ['addons', 'sync'],
    handler: addonsSyncCommand,
    summary: 'sync Godot addons and locked assets',
  },
  {
    words: ['addons', 'pack'],
    handler: addonsPackCommand,
    summary: 'check or pack a Godot addon package',
  },
  {
    words: ['addons', 'link'],
    handler: addonsLinkCommand,
    summary: 'link local addon checkouts into addons/',
  },
  {
    words: ['addons', 'unlink'],
    handler: addonsUnlinkCommand,
    summary: 'remove local addon links and re-sync',
  },
  {
    words: ['assets', 'push'],
    handler: assetsPushCommand,
    summary: 'upload locked binary assets and update assets.lock.json',
  },
  {
    words: ['assets', 'pull'],
    handler: assetsPullCommand,
    summary: 'materialize binary assets from assets.lock.json',
  },
  {
    words: ['assets', 'check'],
    handler: assetsCheckCommand,
    summary: 'verify binary assets against assets.lock.json and CAS',
  },
]

export type CommandLineResult = { exitCode: 0 | 1 | 2; stdout: string[]; stderr: string[] }

/**
 * Runs the subcommand the arguments name, and returns what to print and the exit code. A usage
 * error prints the usage on standard error.
 */
export async function runCommandLine(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandLineResult> {
  const entry = COMMANDS.filter(candidate =>
    candidate.words.every((word, index) => args[index] === word),
  ).sort((left, right) => right.words.length - left.words.length)[0]
  if (entry === undefined) return withoutCommand(args)
  try {
    const result = await entry.handler(args.slice(entry.words.length), context)
    const exitCode = commandExitCode(result)
    return result.usageError
      ? { exitCode, stdout: [], stderr: [...result.problems, ...result.output] }
      : { exitCode, stdout: result.output, stderr: result.problems }
  } catch (error) {
    return {
      exitCode: 2,
      stdout: [],
      stderr: [`stellar-build ${entry.words.join(' ')}: ${describeError(error)}`],
    }
  }
}

function withoutCommand(args: readonly string[]): CommandLineResult {
  let help = false
  let positionals: string[] = []
  try {
    const parsed = parseArgs({
      args: [...args],
      options: { help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
      strict: true,
    })
    help = parsed.values.help === true
    positionals = parsed.positionals
  } catch (error) {
    return { exitCode: 2, stdout: [], stderr: [describeError(error), usage([])] }
  }
  const group = COMMANDS.filter(candidate =>
    positionals.every((word, index) => candidate.words[index] === word),
  )
  if (group.length === 0) {
    return {
      exitCode: 2,
      stdout: [],
      stderr: [`stellar-build has no command ${positionals.join(' ')}`, usage([])],
    }
  }
  return help
    ? { exitCode: 0, stdout: [usage(positionals)], stderr: [] }
    : { exitCode: 2, stdout: [], stderr: [usage(positionals)] }
}

function usage(prefix: readonly string[]): string {
  const listed = COMMANDS.filter(candidate =>
    prefix.every((word, index) => candidate.words[index] === word),
  )
  const width = Math.max(...listed.map(candidate => candidate.words.join(' ').length))
  const lines = listed.map(
    candidate => `  ${candidate.words.join(' ').padEnd(width)}  ${candidate.summary}`,
  )
  return [
    `Usage: stellar-build ${[...prefix, '<command>'].join(' ')} [<arguments>…]`,
    '',
    'Commands:',
    ...lines,
    '',
    'Each command prints its usage with --help. Exit codes: 0 without problems, 1 when a check',
    'found a problem, 2 for a usage or environment error.',
  ].join('\n')
}
