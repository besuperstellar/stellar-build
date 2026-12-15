import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { httpRangeSource } from '../archives/random-access-source.ts'
import { extractZipEntry, readZipEntries } from '../archives/zip-reader.ts'
import { isErrorCode } from '../errors.ts'
import { type CacheFolders, moveIntoCache } from '../pinned-files/cache.ts'
import {
  type LockEntry,
  LockEntrySchema,
  type LockFile,
  type PinnedFile,
  type Sha256,
  Sha256Schema,
} from '../pinned-files/lock.ts'
import { type PlannedLock, planLockEntry } from '../pinned-files/plan-lock-entry.ts'
import { sha256File } from '../sha256-file.ts'

export const EXPORT_TEMPLATES_GROUP = 'export-templates'
const MEMBER_FOLDER = 'templates/'
const VERSION_FILE = 'version.txt'

/** A Godot release, as its tag names it (`4.7.2-stable`), and the names derived from it. */
export type GodotRelease = {
  tag: string
  /** The prefix of each template's lock entry name: `godot-4.7.2-template-` for a stable release. */
  entryPrefix: string
  /** The release's templates archive on GitHub. */
  archiveUrl: string
}

/** Reads a release tag such as `4.7.2-stable` or `4.8-beta1`, or returns null for anything else. */
export function parseGodotRelease(tag: string): GodotRelease | null {
  const found = /^(\d+\.\d+(?:\.\d+)?)-([a-z]+\d*)$/.exec(tag)
  if (found === null) return null
  const [, version, status] = found
  const named = status === 'stable' ? version : tag
  return {
    tag,
    entryPrefix: `godot-${named}-template-`,
    archiveUrl: `https://github.com/godotengine/godot/releases/download/${tag}/Godot_v${tag}_export_templates.tpz`,
  }
}

/**
 * Returns the folder Godot reads the export templates of release `version` (`4.7.2-stable`) from,
 * named as Godot names it (`4.7.2.stable`): on macOS under `~/Library/Application Support/Godot/`,
 * elsewhere under `$XDG_DATA_HOME/godot/`, else `~/.local/share/godot/`, then `export_templates/`.
 */
export function godotTemplatesFolder(
  env: NodeJS.ProcessEnv,
  version: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(godotTemplatesRoot(env, platform), version.replace('-', '.'))
}

/** Returns Godot's `export_templates/` folder, which holds one folder per release. */
export function godotTemplatesRoot(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const home = env.HOME || homedir()
  const data =
    platform === 'darwin'
      ? join(home, 'Library/Application Support/Godot')
      : join(env.XDG_DATA_HOME || join(home, '.local/share'), 'godot')
  return join(data, 'export_templates')
}

/** Returns a template's file name in Godot's folder: its member name without `templates/`. */
export function templateFileName(member: string): string {
  return member.startsWith(MEMBER_FOLDER) ? member.slice(MEMBER_FOLDER.length) : member
}

/**
 * Returns the lock with one `extract` entry per template, each read by range from the release's
 * archive, kept in the cache and pinned by its member's SHA-256. `members` lists the archive's
 * entry names, and `hashes` each chosen member's SHA-256.
 */
export function planTemplateLockEntries(
  lock: LockFile,
  release: GodotRelease,
  url: string,
  members: readonly string[],
  hashes: ReadonlyMap<string, Sha256>,
): PlannedLock {
  let planned: PlannedLock = { ok: true, lock }
  for (const [member, sha256] of [...hashes].sort(([left], [right]) => compare(left, right))) {
    if (!planned.ok) break
    const entry: LockEntry = LockEntrySchema.parse({
      name: `${release.entryPrefix}${templateFileName(member)}`,
      group: EXPORT_TEMPLATES_GROUP,
      url,
      extract: { member, sha256 },
    })
    planned = planLockEntry(planned.lock, entry, members)
  }
  return planned
}

/** Returns the release's template entries in the lock. */
export function selectTemplateEntries(
  files: readonly PinnedFile[],
  release: GodotRelease,
): PinnedFile[] {
  return files.filter(
    file =>
      file.group === EXPORT_TEMPLATES_GROUP &&
      file.name.startsWith(release.entryPrefix) &&
      file.install.kind === 'extract',
  )
}

/**
 * Returns the template names that `--only a b c` gives, unique, with `version.txt`, which Godot
 * needs beside the templates. `parseArgs` gives `--only` the first name, and the rest as positional
 * arguments.
 */
export function requestedTemplateNames(
  only: readonly string[],
  positionals: readonly string[],
): string[] {
  return [...new Set([...only, ...positionals, VERSION_FILE])]
}

/** Splits the release's template entries into those `names` lists, and the names no entry pins. */
export function selectNamedTemplates(
  entries: readonly PinnedFile[],
  names: readonly string[],
): { entries: PinnedFile[]; unpinned: string[] } {
  const pinned = new Map(
    entries.flatMap(entry =>
      entry.install.kind === 'extract'
        ? [[templateFileName(entry.install.member), entry] as const]
        : [],
    ),
  )
  return {
    entries: names.flatMap(name => pinned.get(name) ?? []),
    unpinned: names.filter(name => !pinned.has(name)),
  }
}

export type TemplateCopy = { fileName: string; sha256: Sha256 }

/**
 * Decides which templates to copy into Godot's folder: each entry with a file there that is
 * missing or has another SHA-256. `presentInFolder` holds the SHA-256 of each file in the folder by name.
 */
export function planTemplateInstall(
  entries: readonly PinnedFile[],
  presentInFolder: ReadonlyMap<string, Sha256>,
): { copy: TemplateCopy[]; inPlace: string[] } {
  const copy: TemplateCopy[] = []
  const inPlace: string[] = []
  for (const entry of entries) {
    if (entry.install.kind !== 'extract') continue
    const fileName = templateFileName(entry.install.member)
    if (presentInFolder.get(fileName) === entry.install.memberSha256) {
      inPlace.push(fileName)
    } else {
      copy.push({ fileName, sha256: entry.install.memberSha256 })
    }
  }
  return { copy, inPlace }
}

/**
 * Reads the archive's directory by range, then each named member of its `templates/` folder into
 * the cache. Returns every member name and the SHA-256 of each named one, or every name the archive
 * lacks.
 */
export async function hashTemplateMembers(
  cache: CacheFolders,
  url: string,
  names: readonly string[],
): Promise<
  { ok: true; members: string[]; hashes: Map<string, Sha256> } | { ok: false; problems: string[] }
> {
  const source = await httpRangeSource(url)
  if ('problem' in source) return { ok: false, problems: [source.problem] }
  const entries = await readZipEntries(source)
  const wanted = names.map(name => `${MEMBER_FOLDER}${name}`)
  const missing = wanted.filter(member => !entries.some(entry => entry.name === member))
  if (missing.length > 0) {
    return { ok: false, problems: missing.map(member => `${url} has no member ${member}`) }
  }
  await mkdir(cache.files, { recursive: true })
  const hashes = new Map<string, Sha256>()
  for (const member of wanted) {
    const entry = entries.find(candidate => candidate.name === member)
    if (entry === undefined) continue
    const temporaryPath = join(cache.files, `${randomUUID()}.member`)
    await extractZipEntry(source, entry, temporaryPath)
    hashes.set(member, (await moveIntoCache(cache, temporaryPath)).sha256)
  }
  return { ok: true, members: entries.map(entry => entry.name), hashes }
}

/** Returns the SHA-256 of each file in `folder` named in `fileNames`. */
export async function readTemplatesFolder(
  folder: string,
  fileNames: ReadonlySet<string>,
): Promise<Map<string, Sha256>> {
  const present = new Map<string, Sha256>()
  let names: string[]
  try {
    names = await readdir(folder)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return present
    throw error
  }
  for (const name of names.filter(candidate => fileNames.has(candidate))) {
    present.set(name, Sha256Schema.parse(await sha256File(join(folder, name))))
  }
  return present
}

/** Copies each template from `files/<sha256>` in the cache into `folder`, through a temporary file. */
export async function copyTemplates(
  cache: CacheFolders,
  folder: string,
  copies: readonly TemplateCopy[],
): Promise<void> {
  await mkdir(folder, { recursive: true })
  for (const { fileName, sha256 } of copies) {
    const destination = join(folder, fileName)
    const temporaryPath = `${destination}.${randomUUID()}.part`
    try {
      await copyFile(join(cache.files, sha256), temporaryPath)
      await rename(temporaryPath, destination)
    } finally {
      await rm(temporaryPath, { force: true })
    }
  }
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
