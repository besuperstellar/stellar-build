import { access } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import type { CommandContext, CommandResult } from '../command.ts'
import { parseCommandArgs, usageProblem } from '../command.ts'
import { describeError } from '../errors.ts'
import { cacheFolders } from '../pinned-files/cache.ts'
import { DEFAULT_LOCK, readLock, readLockJson } from '../pinned-files/commands.ts'
import { fetchPinnedFiles } from '../pinned-files/fetch.ts'
import { resolveGithubToken } from '../pinned-files/github.ts'
import { detectHost } from '../pinned-files/plan-fetch.ts'
import { writeJsonFile } from '../pinned-files/state.ts'
import {
  copyTemplates,
  godotTemplatesFolder,
  hashTemplateMembers,
  parseGodotRelease,
  planTemplateInstall,
  planTemplateLockEntries,
  readTemplatesFolder,
  requestedTemplateNames,
  selectNamedTemplates,
  selectTemplateEntries,
  templateFileName,
} from './export-templates.ts'
import { EXTENSION_LIST, writeExtensionList } from './extension-list.ts'
import { findGodot } from './find-godot.ts'
import { type GodotRun, godotRunProblems, runGodotProcess } from './run.ts'

const DEFAULT_TIMEOUT_SECONDS = 600

const FIND_OPTIONS = `  --version <x.y.z>  the Godot version, such as 4.7.2
  --lock <file>      the lock that may pin Godot as godot-<version>-*, ${DEFAULT_LOCK} by default`

const VERSION_USAGE = `Usage: stellar-build godot version --version <x.y.z> [--lock <file>]

Prints the path of a Godot editor of that version: GODOT, else the lock's entry for this computer,
fetched first, else godot on PATH.
${FIND_OPTIONS}`

const EXTENSION_LIST_USAGE = `Usage: stellar-build godot extension-list [--project <folder>]

Writes ${EXTENSION_LIST}, naming every .gdextension in the folders Godot scans.
  --project <folder>  the Godot project, the current folder by default`

const IMPORT_USAGE = `Usage: stellar-build godot import --version <x.y.z> [--lock <file>] [--project <folder>]
                                  [--timeout <seconds>]

Writes the extension list, then runs godot --headless --path <project> --import.
${FIND_OPTIONS}
  --project <folder>   the Godot project, the current folder by default
  --timeout <seconds>  stops Godot after this long, ${DEFAULT_TIMEOUT_SECONDS} by default`

const RUN_USAGE = `Usage: stellar-build godot run --version <x.y.z> [--lock <file>] [--project <folder>]
                               [--expect-line <line>…] [--timeout <seconds>] [-- <Godot arguments>…]

Writes the extension list, then runs godot --headless --path <project> <Godot arguments>, and fails
on a non-zero exit, a timeout, or an expected line Godot doesn't print.
${FIND_OPTIONS}
  --project <folder>     the Godot project, the current folder by default
  --expect-line <line>   a line Godot must print (repeatable)
  --timeout <seconds>    stops Godot after this long, ${DEFAULT_TIMEOUT_SECONDS} by default`

const TEMPLATES_LOCK_USAGE = `Usage: stellar-build godot export-templates lock --version <tag> --only <name>… [--lock <file>]
                                                 [--url <address>]

Pins the named export templates of a Godot release, such as --version 4.7.2-stable
--only android_release.apk linux_release.x86_64, plus templates/version.txt, in the lock's
export-templates group. Each is read by range from the release's templates archive, and stays
in the cache.
  --only <name>…   members of the archive's templates/ folder
  --lock <file>    the lock, ${DEFAULT_LOCK} by default
  --url <address>  the templates archive, the release's on GitHub by default`

const TEMPLATES_INSTALL_USAGE = `Usage: stellar-build godot export-templates install --version <tag> [--only <name>…]
                                                    [--lock <file>]

Fetches the release's pinned export templates, or only those named, then copies them into the
folder Godot reads them from. version.txt always comes too.
  --only <name>…  members of the archive's templates/ folder, as lock --only takes them
  --lock <file>   the lock, ${DEFAULT_LOCK} by default`

export async function godotVersionCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, VERSION_USAGE, {
    version: { type: 'string' },
    lock: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [VERSION_USAGE], usageError: false }
  if (positionals.length > 0) return usageProblem('godot version takes no arguments', VERSION_USAGE)
  const found = await findGodotForCommand(values, context, VERSION_USAGE)
  if ('result' in found) return found.result
  return { problems: [], output: [found.path], usageError: false }
}

export async function godotExtensionListCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, EXTENSION_LIST_USAGE, {
    project: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) {
    return { problems: [], output: [EXTENSION_LIST_USAGE], usageError: false }
  }
  if (positionals.length > 0) {
    return usageProblem('godot extension-list takes no arguments', EXTENSION_LIST_USAGE)
  }
  const projectRoot = resolve(context.cwd, values.project ?? '.')
  return { problems: [], output: await extensionListLines(projectRoot), usageError: false }
}

export async function godotImportCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, IMPORT_USAGE, {
    version: { type: 'string' },
    lock: { type: 'string' },
    project: { type: 'string' },
    timeout: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [IMPORT_USAGE], usageError: false }
  if (positionals.length > 0) return usageProblem('godot import takes no arguments', IMPORT_USAGE)
  return runGodotCommand(values, ['--import'], [], context, IMPORT_USAGE)
}

export async function godotRunCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, RUN_USAGE, {
    version: { type: 'string' },
    lock: { type: 'string' },
    project: { type: 'string' },
    'expect-line': { type: 'string', multiple: true },
    timeout: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [RUN_USAGE], usageError: false }
  return runGodotCommand(values, positionals, values['expect-line'] ?? [], context, RUN_USAGE)
}

export async function exportTemplatesLockCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, TEMPLATES_LOCK_USAGE, {
    version: { type: 'string' },
    only: { type: 'string', multiple: true },
    lock: { type: 'string' },
    url: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) {
    return { problems: [], output: [TEMPLATES_LOCK_USAGE], usageError: false }
  }
  const release = parseGodotRelease(values.version ?? '')
  if (release === null) {
    return usageProblem('--version takes a release tag, such as 4.7.2-stable', TEMPLATES_LOCK_USAGE)
  }
  const only = values.only ?? []
  if (only.length === 0) {
    return usageProblem('--only names the templates to pin', TEMPLATES_LOCK_USAGE)
  }
  const names = requestedTemplateNames(only, positionals)
  const lockPath = resolve(context.cwd, values.lock ?? DEFAULT_LOCK)
  const existing = await readLockJson(lockPath)
  if ('problems' in existing) return { problems: existing.problems, output: [], usageError: true }
  const url = values.url ?? release.archiveUrl
  const cache = cacheFolders(context.env, context.homeDirectory)
  let hashed: Awaited<ReturnType<typeof hashTemplateMembers>>
  try {
    hashed = await hashTemplateMembers(cache, url, names)
  } catch (error) {
    return { problems: [`${url}: ${describeError(error)}`], output: [], usageError: false }
  }
  if (!hashed.ok) return { problems: hashed.problems, output: [], usageError: false }
  const planned = planTemplateLockEntries(
    existing.lock,
    release,
    url,
    hashed.members,
    hashed.hashes,
  )
  if (!planned.ok) return { problems: planned.problems, output: [], usageError: false }
  await writeJsonFile(lockPath, planned.lock)
  return {
    problems: [],
    output: [...hashed.hashes].map(
      ([member, sha256]) =>
        `locked ${release.entryPrefix}${templateFileName(member)}: SHA-256 ${sha256}, in ${relative(context.cwd, lockPath)}`,
    ),
    usageError: false,
  }
}

export async function exportTemplatesInstallCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, TEMPLATES_INSTALL_USAGE, {
    version: { type: 'string' },
    only: { type: 'string', multiple: true },
    lock: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) {
    return { problems: [], output: [TEMPLATES_INSTALL_USAGE], usageError: false }
  }
  if (values.only === undefined && positionals.length > 0) {
    return usageProblem(
      'godot export-templates install takes no arguments but the names after --only',
      TEMPLATES_INSTALL_USAGE,
    )
  }
  const release = parseGodotRelease(values.version ?? '')
  if (release === null) {
    return usageProblem(
      '--version takes a release tag, such as 4.7.2-stable',
      TEMPLATES_INSTALL_USAGE,
    )
  }
  const lockPath = resolve(context.cwd, values.lock ?? DEFAULT_LOCK)
  const lock = await readLock(lockPath)
  if (!lock.ok) return { problems: lock.problems, output: [], usageError: true }
  const releaseEntries = selectTemplateEntries(lock.files, release)
  const lockName = relative(context.cwd, lockPath)
  if (releaseEntries.length === 0) {
    return {
      problems: [
        `${lockName} pins no export templates for ${release.tag}: ` +
          `run stellar-build godot export-templates lock --version ${release.tag} --only <name>…`,
      ],
      output: [],
      usageError: false,
    }
  }
  const named =
    values.only === undefined
      ? { entries: releaseEntries, unpinned: [] }
      : selectNamedTemplates(releaseEntries, requestedTemplateNames(values.only, positionals))
  if (named.unpinned.length > 0) {
    return {
      problems: named.unpinned.map(
        name =>
          `${lockName} pins no template ${name} for ${release.tag}: run stellar-build godot ` +
          `export-templates lock --version ${release.tag} --only ${name}`,
      ),
      output: [],
      usageError: false,
    }
  }
  const entries = named.entries
  const cache = cacheFolders(context.env, context.homeDirectory)
  const fetched = await fetchPinnedFiles({
    root: dirname(lockPath),
    files: lock.files,
    cache,
    selection: {
      names: new Set(entries.map(entry => entry.name)),
      groups: 'all',
      host: detectHost(process.platform, process.arch),
    },
    mode: 'fetch',
    optional: false,
    githubToken: () => resolveGithubToken(context.env),
  })
  if (fetched.problems.length > 0) {
    return { problems: fetched.problems, output: fetched.output, usageError: false }
  }
  const folder = godotTemplatesFolder(
    { ...context.env, HOME: context.env.HOME || context.homeDirectory },
    release.tag,
  )
  const fileNames = new Set(
    entries.flatMap(entry =>
      entry.install.kind === 'extract' ? [templateFileName(entry.install.member)] : [],
    ),
  )
  const plan = planTemplateInstall(entries, await readTemplatesFolder(folder, fileNames))
  await copyTemplates(cache, folder, plan.copy)
  return {
    problems: [],
    output: [
      ...fetched.output,
      `${folder}: copied ${plan.copy.length}, ${plan.inPlace.length} already in place`,
    ],
    usageError: false,
  }
}

type FindValues = { version?: string | undefined; lock?: string | undefined }

async function findGodotForCommand(
  values: FindValues,
  context: CommandContext,
  usage: string,
): Promise<{ path: string } | { result: CommandResult }> {
  if (values.version === undefined || !/^\d+\.\d+(\.\d+)?$/.test(values.version)) {
    return { result: usageProblem('--version takes a Godot version, such as 4.7.2', usage) }
  }
  const lockPath = await defaultLockPath(context.cwd, values.lock)
  const found = await findGodot(
    { ...context.env, HOME: context.env.HOME || context.homeDirectory },
    { version: values.version, lockPath },
  )
  if (!found.ok) return { result: { problems: [found.problem], output: [], usageError: true } }
  return { path: found.path }
}

/** Returns `--lock`, else the default lock when it exists, else null. */
async function defaultLockPath(cwd: string, given: string | undefined): Promise<string | null> {
  if (given !== undefined) return resolve(cwd, given)
  const path = resolve(cwd, DEFAULT_LOCK)
  try {
    await access(path)
    return path
  } catch {
    return null
  }
}

async function extensionListLines(projectRoot: string): Promise<string[]> {
  const paths = await writeExtensionList(projectRoot)
  return paths.length === 0
    ? [`no .gdextension in the folders Godot scans, so no ${EXTENSION_LIST}`]
    : [`${EXTENSION_LIST}: ${paths.length} extension(s)`, ...paths.map(path => `  ${path}`)]
}

async function runGodotCommand(
  values: FindValues & { project?: string | undefined; timeout?: string | undefined },
  args: readonly string[],
  expectedLines: readonly string[],
  context: CommandContext,
  usage: string,
): Promise<CommandResult> {
  const timeoutSeconds = Number(values.timeout ?? DEFAULT_TIMEOUT_SECONDS)
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0) {
    return usageProblem('--timeout takes a whole number of seconds', usage)
  }
  const found = await findGodotForCommand(values, context, usage)
  if ('result' in found) return found.result
  const projectRoot = resolve(context.cwd, values.project ?? '.')
  const output = await extensionListLines(projectRoot)
  const run: GodotRun = { projectRoot, args, expectedLines, timeoutSeconds }
  try {
    const result = await runGodotProcess(found.path, run)
    return {
      problems: godotRunProblems(result, run),
      output: [...output, ...result.lines],
      usageError: false,
    }
  } catch (error) {
    return {
      problems: [`${found.path} doesn't run: ${describeError(error)}`],
      output,
      usageError: true,
    }
  }
}
