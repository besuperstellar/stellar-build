import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { publishCacheFolder } from '../archives/extraction-folder.ts'
import { describeError } from '../errors.ts'
import { fetchPinnedGodot, pinnedGodotEntries, readGodotVersion } from '../godot/find-godot.ts'
import { type GodotRun, godotRunProblems, runGodotProcess } from '../godot/run.ts'
import { cacheFolders } from '../pinned-files/cache.ts'
import { readLock } from '../pinned-files/commands.ts'
import type { Host, PinnedFile } from '../pinned-files/lock.ts'
import { detectHost } from '../pinned-files/plan-fetch.ts'
import {
  EXTENSION_API_FILE,
  GDEXTENSION_INTERFACE_FILE,
  type GodotApi,
  readGodotApi,
} from './read-godot-api.ts'

const DUMP_TIMEOUT_SECONDS = 300

export type GodotApiDumpPlan =
  | { kind: 'reuse'; folder: string }
  | { kind: 'dump'; entry: PinnedFile; folder: string }
  | { kind: 'problems'; problems: string[] }

export type DerivedGodotApi =
  | { ok: true; folder: string }
  | { ok: false; problems: string[]; usageError: boolean }

/**
 * Returns the folder holding `extension_api.json` and `gdextension_interface.json` as the lock's
 * Godot editor for this host writes them, dumping them into `<cache>/godot-api/<editor sha256>/`
 * the first time. The API is a function of the editor alone, so the folder is named by the
 * editor's SHA-256 and never pinned separately. `GODOT` and `PATH` are not consulted.
 */
export async function deriveGodotApi(
  env: NodeJS.ProcessEnv,
  options: { lockPath: string; version: string | null },
): Promise<DerivedGodotApi> {
  const lock = await readLock(options.lockPath)
  if (!lock.ok) return { ok: false, problems: lock.problems, usageError: true }
  const host = detectHost(process.platform, process.arch)
  const editorEntries = pinnedGodotEntries(lock.files, options.version, host)
  const cache = cacheFolders(env, env.HOME || homedir())
  const completeFolders = new Set<string>()
  for (const entry of editorEntries) {
    const sha256 = entry.download?.sha256
    if (sha256 !== undefined && (await holdsGodotApi(join(cache.godotApi, sha256)))) {
      completeFolders.add(sha256)
    }
  }
  const plan = planGodotApiDump(editorEntries, completeFolders, {
    version: options.version,
    host,
    godotApiRoot: cache.godotApi,
    lockName: basename(options.lockPath),
  })
  switch (plan.kind) {
    case 'problems':
      return { ok: false, problems: plan.problems, usageError: true }
    case 'reuse':
      return { ok: true, folder: plan.folder }
    case 'dump':
      return dumpGodotApi(env, { lockPath: options.lockPath, files: lock.files }, plan)
  }
}

/**
 * Chooses the editor among `editorEntries`, the lock's Godot editors for this host, and returns
 * `reuse` when `completeFolders` names its SHA-256, else `dump`. Without a version, the lock must
 * pin exactly one editor for this host; with one, the first entry of that version is chosen.
 */
export function planGodotApiDump(
  editorEntries: readonly PinnedFile[],
  completeFolders: ReadonlySet<string>,
  options: { version: string | null; host: Host | null; godotApiRoot: string; lockName: string },
): GodotApiDumpPlan {
  const where = options.host ?? 'this computer'
  const [entry] = editorEntries
  if (entry === undefined) {
    const named = options.version === null ? '' : ` named godot-${options.version}-*`
    return {
      kind: 'problems',
      problems: [`${options.lockName} pins no Godot editor for ${where}${named}`],
    }
  }
  if (options.version === null && editorEntries.length > 1) {
    const names = editorEntries.map(candidate => candidate.name).join(', ')
    return {
      kind: 'problems',
      problems: [
        `${options.lockName} pins several Godot editors for ${where} (${names}): choose one with --version`,
      ],
    }
  }
  if (entry.download === null) {
    return {
      kind: 'problems',
      problems: [`${entry.name} has no pinned SHA-256 to name its folder`],
    }
  }
  const folder = join(options.godotApiRoot, entry.download.sha256)
  return completeFolders.has(entry.download.sha256)
    ? { kind: 'reuse', folder }
    : { kind: 'dump', entry, folder }
}

/**
 * Returns why a dump doesn't match the editor that wrote it. The header gives
 * `major.minor[.patch].status.build`, without the patch when it is 0, as Godot writes it:
 * `version_full_name` must be `Godot Engine v` and that, and the last line of `--version` must
 * start with that and a dot, such as `4.7.2.stable.official.ed1daf0bf`.
 */
export function godotApiDumpProblems(versionOutput: string, api: GodotApi): string[] {
  const header = api.extensionApi.header
  const patch = header.version_patch === 0 ? '' : `.${header.version_patch}`
  const version = `${header.version_major}.${header.version_minor}${patch}.${header.version_status}.${header.version_build}`
  const problems: string[] = []
  if (header.version_full_name !== `Godot Engine v${version}`) {
    problems.push(
      `${EXTENSION_API_FILE}'s header names ${header.version_full_name}, not Godot Engine v${version}`,
    )
  }
  const lines = versionOutput.split(/\r?\n/).filter(line => line.trim() !== '')
  const reported = lines.at(-1)?.trim() ?? ''
  if (!reported.startsWith(`${version}.`)) {
    problems.push(
      `the editor reports the version ${reported === '' ? 'nothing' : reported}, but ` +
        `${EXTENSION_API_FILE}'s header names ${version}`,
    )
  }
  return problems
}

async function holdsGodotApi(folder: string): Promise<boolean> {
  try {
    await access(join(folder, EXTENSION_API_FILE))
    await access(join(folder, GDEXTENSION_INTERFACE_FILE))
    return true
  } catch {
    return false
  }
}

/**
 * Runs the editor in a temporary folder and publishes the folder only once both files parse and
 * match the editor's version, so every folder it publishes is valid. The files stay as Godot
 * wrote them: godot-cpp's `make_interface_header.py` rejects a reformatted
 * `gdextension_interface.json`. Godot's lines from a failed run are problems, never output:
 * `$(stellar-build godot api --cmake-arguments)` would pass output to `cmake` as arguments.
 */
async function dumpGodotApi(
  env: NodeJS.ProcessEnv,
  lock: { lockPath: string; files: readonly PinnedFile[] },
  plan: { entry: PinnedFile; folder: string },
): Promise<DerivedGodotApi> {
  const fetched = await fetchPinnedGodot(env, { ...lock, entry: plan.entry })
  if (!fetched.ok) return { ok: false, problems: [fetched.problem], usageError: true }
  let versionOutput: string
  try {
    versionOutput = await readGodotVersion(fetched.path)
  } catch (error) {
    const problem = `${fetched.path} doesn't run: ${describeError(error)}`
    return { ok: false, problems: [problem], usageError: true }
  }
  const problems: string[] = []
  const godotLines: string[] = []
  await publishCacheFolder(plan.folder, async temporaryFolder => {
    const run: GodotRun = {
      projectRoot: null,
      workingFolder: temporaryFolder,
      args: ['--dump-extension-api', '--dump-gdextension-interface-json'],
      expectedLines: [],
      timeoutSeconds: DUMP_TIMEOUT_SECONDS,
    }
    const result = await runGodotProcess(fetched.path, run)
    const runProblems = godotRunProblems(result, run)
    if (runProblems.length > 0) {
      problems.push(...runProblems)
      godotLines.push(...result.lines)
      return null
    }
    const api = await readGodotApi(temporaryFolder)
    problems.push(...('problems' in api ? api.problems : godotApiDumpProblems(versionOutput, api)))
    return problems.length === 0 ? temporaryFolder : null
  })
  if (problems.length > 0) {
    const named = problems.map(problem => `${plan.entry.name}'s dump: ${problem}`)
    return { ok: false, problems: [...named, ...godotLines], usageError: false }
  }
  // publishCacheFolder ignores ENOTEMPTY and EEXIST assuming another process won the race, so a
  // pre-existing partial folder survives the rename.
  if (!(await holdsGodotApi(plan.folder))) {
    const problem =
      `${plan.folder} exists without both ${EXTENSION_API_FILE} and ` +
      `${GDEXTENSION_INTERFACE_FILE}: remove it, and run again`
    return { ok: false, problems: [problem], usageError: true }
  }
  return { ok: true, folder: plan.folder }
}
