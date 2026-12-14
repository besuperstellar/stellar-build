import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileSource } from '../archives/random-access-source.ts'
import { unpackTarGz, unpackZip } from '../archives/unpack.ts'
import { extractZipEntry, readZipEntries } from '../archives/zip-reader.ts'
import type { CommandContext, CommandResult } from '../command.ts'
import { parseCommandArgs, usageProblem } from '../command.ts'
import { describeError, isErrorCode } from '../errors.ts'
import {
  cacheFolders,
  downloadUnpinned,
  exists,
  moveIntoCache,
  unpackedFolderName,
} from './cache.ts'
import { fetchPinnedFiles, seedCache } from './fetch.ts'
import { resolveDownloadRequest, resolveGithubToken } from './github.ts'
import {
  HostSchema,
  LockEntrySchema,
  type LockFile,
  LockFileSchema,
  type PinnedFile,
  parseLock,
  RepoPathSchema,
  type Sha256,
  Sha256Schema,
} from './lock.ts'
import { resolvePinnedPath } from './pinned-path.ts'
import { detectHost, selectFiles } from './plan-fetch.ts'
import { archivePathProblems, planLockEntry } from './plan-lock-entry.ts'
import {
  ensureStateFolder,
  LOCAL_BUILDS_ABOUT,
  LocalBuildsSchema,
  localBuildsPath,
  readStateFile,
  STATE_FOLDER,
  writeJsonFile,
} from './state.ts'

export const DEFAULT_LOCK = 'pinned-files.json'
export const LOCK_SCHEMA_REFERENCE =
  './node_modules/@besuperstellar/stellar-build/schemas/pinned-files.schema.json'

const FETCH_USAGE = `Usage: stellar-build fetch [<name>…] [--lock <file>] [--group <group>…] [--all-hosts]
                           [--optional] [--check] [--seed <folder>]

Fetches the lock's files for this computer into the repository and the cache, by name or group.
  --lock <file>     the lock, ${DEFAULT_LOCK} by default; paths in it are relative to its folder
  --group <group>   only the entries of this group (repeatable)
  --all-hosts       every host's entries, not only this computer's
  --optional        a failed download is a warning
  --check           report what is missing or wrong, and change nothing
  --seed <folder>   copy files named by SHA-256 from another cache, and download nothing`

const LOCK_USAGE = `Usage: stellar-build lock --name <name> (--url <address> | --github <owner/repo> --tag <tag> --asset <asset>)
                          [--path <path>] [--executable]
                          [--unzip-folder <folder> | --extract <member> | --unpack tar.gz|zip
                           [--unpack-executable <path>] [--strip-single-top-folder]]
                          [--group <group>] [--host <host>…] [--lock <file>]

Downloads a file into the cache, hashes it, and adds or replaces its entry in the lock.`

const MARK_LOCAL_USAGE = `Usage: stellar-build mark-local <path>… [--lock <file>]
       stellar-build mark-local - [--lock <file>]

Records files built on this computer in ${STATE_FOLDER}/local-builds.json, so that fetch keeps them.
With -, reads the paths from standard input, one per line.`

const PINNED_PATH_USAGE = `Usage: stellar-build pinned-path <name> [--executable] [--lock <file>]

Prints where an entry's file or folder is once fetched, or with --executable its executable.`

export async function fetchCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, FETCH_USAGE, {
    lock: { type: 'string' },
    group: { type: 'string', multiple: true },
    'all-hosts': { type: 'boolean' },
    optional: { type: 'boolean' },
    check: { type: 'boolean' },
    seed: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [FETCH_USAGE], usageError: false }
  if (values.check === true && values.seed !== undefined) {
    return usageProblem('--check and --seed go separately', FETCH_USAGE)
  }
  const lockPath = resolve(context.cwd, values.lock ?? DEFAULT_LOCK)
  const lock = await readLock(lockPath)
  if (!lock.ok) return { problems: lock.problems, output: [], usageError: true }
  const cache = cacheFolders(context.env, context.homeDirectory)
  const selection = {
    names: positionals.length === 0 ? ('all' as const) : new Set(positionals),
    groups: values.group === undefined ? ('all' as const) : new Set(values.group),
    host:
      values['all-hosts'] === true ? ('all' as const) : detectHost(process.platform, process.arch),
  }
  const unknown = positionals.filter(name => !lock.files.some(file => file.name === name))
  if (unknown.length > 0) {
    return usageProblem(
      `${relative(context.cwd, lockPath)} has no entry ${unknown.join(', ')}`,
      FETCH_USAGE,
    )
  }
  if (values.seed !== undefined) {
    const seeded = await seedCache(
      cache,
      selectFiles(lock.files, selection),
      resolve(context.cwd, values.seed),
    )
    return { ...seeded, usageError: false }
  }
  const outcome = await fetchPinnedFiles({
    root: dirname(lockPath),
    files: lock.files,
    cache,
    selection,
    mode: values.check === true ? 'check' : 'fetch',
    optional: values.optional === true,
    githubToken: () => resolveGithubToken(context.env),
  })
  return { problems: outcome.problems, output: outcome.output, usageError: false }
}

export async function lockCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, LOCK_USAGE, {
    lock: { type: 'string' },
    name: { type: 'string' },
    url: { type: 'string' },
    github: { type: 'string' },
    tag: { type: 'string' },
    asset: { type: 'string' },
    path: { type: 'string' },
    executable: { type: 'boolean' },
    'unzip-folder': { type: 'string' },
    extract: { type: 'string' },
    unpack: { type: 'string' },
    'unpack-executable': { type: 'string' },
    'strip-single-top-folder': { type: 'boolean' },
    group: { type: 'string' },
    host: { type: 'string', multiple: true },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [LOCK_USAGE], usageError: false }
  const usage = lockUsageProblem(values, positionals)
  if (usage !== null) return usageProblem(usage, LOCK_USAGE)
  const flags: LockFlags = {
    name: values.name ?? '',
    url: values.url,
    github:
      values.github === undefined
        ? undefined
        : { repo: values.github, tag: values.tag ?? '', asset: values.asset ?? '' },
    path: values.path,
    executable: values.executable === true,
    unzipFolder: values['unzip-folder'],
    extract: values.extract,
    unpack:
      values.unpack === undefined
        ? undefined
        : {
            format: values.unpack,
            executable: values['unpack-executable'],
            stripSingleTopFolder: values['strip-single-top-folder'] === true,
          },
    group: values.group,
    hosts: values.host,
  }
  // Validate flag combinations with placeholder zeros before downloading so invalid flags fail
  // without network I/O.
  const zeros = Sha256Schema.parse('0'.repeat(64))
  const draft = buildLockEntry(flags, zeros, 0, zeros)
  if (!LockEntrySchema.safeParse(draft).success) {
    const described = parseLock({ files: [draft] })
    const problems = described.ok ? [] : described.problems
    return {
      problems: problems.map(problem => problem.replace(/^files\[0\]( \("[^"]*"\))?/, flags.name)),
      output: [LOCK_USAGE],
      usageError: true,
    }
  }
  const lockPath = resolve(context.cwd, values.lock ?? DEFAULT_LOCK)
  const existing = await readLockJson(lockPath)
  if ('problems' in existing) return { problems: existing.problems, output: [], usageError: true }
  const cache = cacheFolders(context.env, context.homeDirectory)
  const source =
    flags.url !== undefined
      ? { kind: 'url' as const, url: new URL(flags.url) }
      : {
          kind: 'github' as const,
          repo: values.github ?? '',
          tag: values.tag ?? '',
          asset: values.asset ?? '',
        }
  const token = source.kind === 'github' ? await resolveGithubToken(context.env) : null
  const request = await resolveDownloadRequest(source, token)
  if ('problem' in request) return { problems: [request.problem], output: [], usageError: false }
  const downloaded = await downloadUnpinned(cache, request)
  if ('problem' in downloaded)
    return { problems: [downloaded.problem], output: [], usageError: false }
  const archivePath = join(cache.files, downloaded.sha256)
  let members: string[] = []
  let memberSha256: Sha256 = zeros
  try {
    if (flags.unpack !== undefined) {
      const folder = join(
        cache.unpacked,
        unpackedFolderName(downloaded.sha256, flags.unpack.stripSingleTopFolder),
      )
      if (!(await exists(folder))) {
        const unpack = flags.unpack.format === 'zip' ? unpackZip : unpackTarGz
        await unpack(archivePath, folder, {
          stripSingleTopFolder: flags.unpack.stripSingleTopFolder,
        })
      }
      members = await listFolderFiles(folder)
    } else if (flags.unzipFolder !== undefined || flags.extract !== undefined) {
      const archive = await fileSource(archivePath)
      const entries = await readZipEntries(archive)
      members = entries.map(entry => entry.name)
      const member = entries.find(entry => entry.name === flags.extract)
      if (member !== undefined) {
        const temporaryPath = join(cache.files, `${randomUUID()}.member`)
        await extractZipEntry(archive, member, temporaryPath)
        memberSha256 = (await moveIntoCache(cache, temporaryPath)).sha256
      }
    }
  } catch (error) {
    return { problems: [`${flags.name}: ${describeError(error)}`], output: [], usageError: false }
  }
  const entry = LockEntrySchema.parse(
    buildLockEntry(flags, downloaded.sha256, downloaded.sizeInBytes, memberSha256),
  )
  const pathProblems = archivePathProblems(entry, members)
  if (pathProblems.length > 0) {
    return {
      problems: pathProblems.map(problem => `${flags.name}: ${problem}`),
      output: [],
      usageError: false,
    }
  }
  const planned = planLockEntry(existing.lock, entry, members)
  if (!planned.ok) return { problems: planned.problems, output: [], usageError: false }
  await writeJsonFile(lockPath, planned.lock)
  return {
    problems: [],
    output: [
      `locked ${flags.name}: ${downloaded.sizeInBytes} bytes, SHA-256 ${downloaded.sha256}, in ${relative(context.cwd, lockPath)}`,
    ],
    usageError: false,
  }
}

export async function markLocalCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, MARK_LOCAL_USAGE, {
    lock: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [MARK_LOCAL_USAGE], usageError: false }
  const given =
    positionals.length === 1 && positionals[0] === '-'
      ? (await context.readStdin())
          .split('\n')
          .map(line => line.trim())
          .filter(line => line !== '')
      : positionals
  if (given.length === 0)
    return usageProblem('mark-local needs the paths of files built here', MARK_LOCAL_USAGE)
  const paths = []
  for (const path of given) {
    const parsedPath = RepoPathSchema.safeParse(path)
    if (!parsedPath.success) {
      return usageProblem(`${path}: not a relative path inside the repository`, MARK_LOCAL_USAGE)
    }
    paths.push(parsedPath.data)
  }
  const root = dirname(resolve(context.cwd, values.lock ?? DEFAULT_LOCK))
  const current = await readStateFile(localBuildsPath(root), LocalBuildsSchema, { paths: [] })
  const marked = [...new Set([...current.value.paths, ...paths])].sort()
  await ensureStateFolder(root)
  await writeJsonFile(localBuildsPath(root), { about: LOCAL_BUILDS_ABOUT, paths: marked })
  return {
    problems: [],
    output: [
      ...(current.warning === null ? [] : [`warning: ${current.warning}`]),
      ...paths.map(
        path =>
          `${path}: a local build, kept by stellar-build fetch (in ${STATE_FOLDER}/local-builds.json)`,
      ),
    ],
    usageError: false,
  }
}

export async function pinnedPathCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, PINNED_PATH_USAGE, {
    lock: { type: 'string' },
    executable: { type: 'boolean' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [PINNED_PATH_USAGE], usageError: false }
  const [name] = positionals
  if (name === undefined || positionals.length > 1) {
    return usageProblem('pinned-path takes one entry name', PINNED_PATH_USAGE)
  }
  const lockPath = resolve(context.cwd, values.lock ?? DEFAULT_LOCK)
  const lock = await readLock(lockPath)
  if (!lock.ok) return { problems: lock.problems, output: [], usageError: true }
  const file = lock.files.find(candidate => candidate.name === name)
  if (file === undefined) {
    return usageProblem(
      `${relative(context.cwd, lockPath)} has no entry ${name}`,
      PINNED_PATH_USAGE,
    )
  }
  const found = resolvePinnedPath(
    file,
    dirname(lockPath),
    cacheFolders(context.env, context.homeDirectory),
    {
      executable: values.executable === true,
    },
  )
  if ('problem' in found) return { problems: [found.problem], output: [], usageError: false }
  if (!(await exists(found.path))) {
    return {
      problems: [`${found.path} isn't there yet: run stellar-build fetch ${name}`],
      output: [],
      usageError: false,
    }
  }
  return { problems: [], output: [found.path], usageError: false }
}

type LockFlags = {
  name: string
  url: string | undefined
  github: { repo: string; tag: string; asset: string } | undefined
  path: string | undefined
  executable: boolean
  unzipFolder: string | undefined
  extract: string | undefined
  unpack:
    | { format: string; executable: string | undefined; stripSingleTopFolder: boolean }
    | undefined
  group: string | undefined
  hosts: string[] | undefined
}

function lockUsageProblem(
  values: Record<string, string | boolean | string[] | undefined>,
  positionals: readonly string[],
): string | null {
  if (positionals.length > 0) return `lock takes no positional arguments: ${positionals.join(' ')}`
  if (values.name === undefined) return 'lock needs --name'
  if ((values.url === undefined) === (values.github === undefined)) {
    return 'lock needs one source: --url, or --github with --tag and --asset'
  }
  if (values.github !== undefined && (values.tag === undefined || values.asset === undefined)) {
    return '--github needs --tag and --asset'
  }
  if (values.github === undefined && (values.tag !== undefined || values.asset !== undefined)) {
    return '--tag and --asset go with --github'
  }
  const installs = ['unzip-folder', 'extract', 'unpack'].filter(key => values[key] !== undefined)
  if (installs.length > 1) return `give at most one of --unzip-folder, --extract and --unpack`
  if (
    values.unpack === undefined &&
    (values['unpack-executable'] !== undefined || values['strip-single-top-folder'] !== undefined)
  ) {
    return '--unpack-executable and --strip-single-top-folder go with --unpack'
  }
  if (values.unpack !== undefined && values.unpack !== 'tar.gz' && values.unpack !== 'zip') {
    return '--unpack takes tar.gz or zip'
  }
  const hosts = Array.isArray(values.host) ? values.host : []
  const badHost = hosts.find(host => !HostSchema.safeParse(host).success)
  if (badHost !== undefined) return `--host ${badHost}: give ${HostSchema.options.join(', ')}`
  return null
}

function buildLockEntry(
  flags: LockFlags,
  sha256: Sha256,
  size: number,
  memberSha256: Sha256,
): Record<string, unknown> {
  const entry: Record<string, unknown> = { name: flags.name }
  if (flags.group !== undefined) entry.group = flags.group
  if (flags.hosts !== undefined) entry.hosts = flags.hosts
  if (flags.url !== undefined) entry.url = flags.url
  if (flags.github !== undefined) entry.github = flags.github
  if (flags.path !== undefined) entry.path = flags.path
  entry.sha256 = sha256
  entry.size = size
  if (flags.executable) entry.executable = true
  if (flags.unzipFolder !== undefined) entry.unzip = { folder: flags.unzipFolder }
  if (flags.extract !== undefined) entry.extract = { member: flags.extract, sha256: memberSha256 }
  if (flags.unpack !== undefined) {
    entry.unpack = {
      format: flags.unpack.format,
      ...(flags.unpack.executable === undefined ? {} : { executable: flags.unpack.executable }),
      ...(flags.unpack.stripSingleTopFolder ? { stripSingleTopFolder: true } : {}),
    }
  }
  return entry
}

async function listFolderFiles(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true })
  return entries
    .filter(entry => !entry.isDirectory())
    .map(entry => relative(folder, join(entry.parentPath, entry.name)).split('\\').join('/'))
    .sort()
}

/** Reads and parses a lock file. */
export async function readLock(
  path: string,
): Promise<{ ok: true; files: PinnedFile[] } | { ok: false; problems: string[] }> {
  const json = await readJson(path)
  if ('problem' in json) return { ok: false, problems: [json.problem] }
  const parsed = parseLock(json.value)
  return parsed.ok
    ? parsed
    : { ok: false, problems: parsed.problems.map(problem => `${path}: ${problem}`) }
}

/** Reads a lock file as written, for adding entries to it, or an empty lock when it's missing. */
export async function readLockJson(
  path: string,
): Promise<{ lock: LockFile } | { problems: string[] }> {
  if (!(await exists(path))) return { lock: { $schema: LOCK_SCHEMA_REFERENCE, files: [] } }
  const json = await readJson(path)
  if ('problem' in json) return { problems: [json.problem] }
  const parsed = LockFileSchema.safeParse(json.value)
  if (parsed.success) return { lock: parsed.data }
  const described = parseLock(json.value)
  return { problems: described.ok ? [] : described.problems.map(problem => `${path}: ${problem}`) }
}

async function readJson(path: string): Promise<{ value: unknown } | { problem: string }> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return { problem: `${path} doesn't exist` }
    throw error
  }
  try {
    return { value: JSON.parse(text) }
  } catch (error) {
    return { problem: `${path} isn't JSON: ${describeError(error)}` }
  }
}
