import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { describeError } from '../errors.ts'
import { cacheFolders } from '../pinned-files/cache.ts'
import { readLock } from '../pinned-files/commands.ts'
import { fetchPinnedFiles } from '../pinned-files/fetch.ts'
import { resolveGithubToken } from '../pinned-files/github.ts'
import type { Host, PinnedFile } from '../pinned-files/lock.ts'
import { resolvePinnedPath } from '../pinned-files/pinned-path.ts'
import { detectHost, selectFiles } from '../pinned-files/plan-fetch.ts'

export type FoundGodot = { ok: true; path: string } | { ok: false; problem: string }

/**
 * Finds a Godot editor of `version` (such as `4.7.2`): `GODOT`, else the lock's Godot entry for this
 * host, fetched first, else `godot` on `PATH`. Fails unless the editor found reports that version.
 */
export async function findGodot(
  env: NodeJS.ProcessEnv,
  options: { version: string; lockPath: string | null },
): Promise<FoundGodot> {
  const located = await locateGodot(env, options)
  if (!located.ok) return located
  let output: string
  try {
    output = await readGodotVersion(located.path)
  } catch (error) {
    return { ok: false, problem: `${located.path} doesn't run: ${describeError(error)}` }
  }
  const problem = godotVersionProblem(output, options.version)
  return problem === null
    ? { ok: true, path: located.path }
    : { ok: false, problem: `${located.path} (${located.from}): ${problem}` }
}

/**
 * Returns why `godot --version`'s output, such as `4.7.2.stable.official.ed1daf0bf`, isn't
 * `version`'s, or null. The version must be followed by a dot and no digit, so that 4.7.2 doesn't
 * accept 4.7.20, and 4.7 doesn't accept 4.7.2.
 */
export function godotVersionProblem(output: string, version: string): string | null {
  const lines = output.split(/\r?\n/).filter(line => line.trim() !== '')
  const reported = lines.at(-1)?.trim() ?? ''
  if (reported.startsWith(`${version}.`) && !/^\d/.test(reported.slice(version.length + 1))) {
    return null
  }
  return `Godot reports the version ${reported === '' ? 'nothing' : reported}, not ${version}`
}

/**
 * Returns the lock's entry for Godot `version` on `host`: one named `godot-<version>-*` that names
 * an executable, which leaves out export templates.
 */
export function pinnedGodotEntry(
  files: readonly PinnedFile[],
  version: string,
  host: Host | null,
): PinnedFile | null {
  return pinnedGodotEntries(files, version, host)[0] ?? null
}

/**
 * Returns the lock's Godot editors on `host`: entries named `godot-<version>-*` that name an
 * executable, for any version when `version` is null.
 */
export function pinnedGodotEntries(
  files: readonly PinnedFile[],
  version: string | null,
  host: Host | null,
): PinnedFile[] {
  const named =
    version === null
      ? (name: string) => /^godot-\d+\.\d+(\.\d+)?-/.test(name)
      : (name: string) => name.startsWith(`godot-${version}-`)
  return selectFiles(files, { names: 'all', groups: 'all', host }).filter(
    file => named(file.name) && namesExecutable(file),
  )
}

function namesExecutable(file: PinnedFile): boolean {
  const install = file.install
  if (install.kind === 'unpack') return install.executable !== null
  return install.kind !== 'unzip' && install.executable
}

async function locateGodot(
  env: NodeJS.ProcessEnv,
  options: { version: string; lockPath: string | null },
): Promise<{ ok: true; path: string; from: string } | { ok: false; problem: string }> {
  if (env.GODOT) return { ok: true, path: env.GODOT, from: 'GODOT' }
  if (options.lockPath !== null) {
    const lock = await readLock(options.lockPath)
    if (!lock.ok) return { ok: false, problem: lock.problems.join('; ') }
    const host = detectHost(process.platform, process.arch)
    const entry = pinnedGodotEntry(lock.files, options.version, host)
    if (entry !== null) {
      const pinned = await fetchPinnedGodot(env, {
        lockPath: options.lockPath,
        files: lock.files,
        entry,
      })
      return pinned.ok ? { ...pinned, from: `${entry.name} in ${options.lockPath}` } : pinned
    }
  }
  const onPath = await findExecutableOnPath('godot', env.PATH ?? '')
  if (onPath !== null) return { ok: true, path: onPath, from: 'godot on PATH' }
  const lockAdvice =
    options.lockPath === null ? '' : `, pin it in ${options.lockPath} as godot-${options.version}-*`
  return {
    ok: false,
    problem: `no Godot ${options.version}: set GODOT${lockAdvice}, or put godot on PATH`,
  }
}

/**
 * Fetches a Godot editor entry of the lock at `lockPath` into the cache, and returns the path of its
 * executable.
 */
export async function fetchPinnedGodot(
  env: NodeJS.ProcessEnv,
  pinned: { lockPath: string; files: readonly PinnedFile[]; entry: PinnedFile },
): Promise<{ ok: true; path: string } | { ok: false; problem: string }> {
  const root = dirname(pinned.lockPath)
  const cache = cacheFolders(env, env.HOME || homedir())
  const fetched = await fetchPinnedFiles({
    root,
    files: pinned.files,
    cache,
    selection: {
      names: new Set([pinned.entry.name]),
      groups: 'all',
      host: detectHost(process.platform, process.arch),
    },
    mode: 'fetch',
    optional: false,
    githubToken: () => resolveGithubToken(env),
  })
  if (fetched.problems.length > 0) return { ok: false, problem: fetched.problems.join('; ') }
  const found = resolvePinnedPath(pinned.entry, root, cache, { executable: true })
  if ('problem' in found) return { ok: false, problem: found.problem }
  return { ok: true, path: found.path }
}

/** Returns the first executable file named `name` in the folders of `path`, or null. */
export async function findExecutableOnPath(name: string, path: string): Promise<string | null> {
  for (const folder of path.split(delimiter)) {
    if (folder === '') continue
    const candidate = join(folder, name)
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {}
  }
  return null
}

/** Returns what `godot --headless --version` prints, such as `4.7.2.stable.official.ed1daf0bf`. */
export function readGodotVersion(godotPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(godotPath, ['--headless', '--version'], { timeout: 60_000 }, (error, stdout) => {
      if (error !== null) reject(error)
      else resolve(stdout)
    })
  })
}
