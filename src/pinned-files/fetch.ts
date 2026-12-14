import { createHash, randomUUID } from 'node:crypto'
import type { Dirent, Stats } from 'node:fs'
import { chmod, copyFile, mkdir, readdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  fileSource,
  httpRangeSource,
  type RandomAccessSource,
} from '../archives/random-access-source.ts'
import { unpackTarGz, unpackZip } from '../archives/unpack.ts'
import {
  extractZipEntry,
  readZipEntries,
  streamZipEntry,
  type ZipEntry,
} from '../archives/zip-reader.ts'
import { describeError, isErrorCode } from '../errors.ts'
import { sha256File } from '../sha256-file.ts'
import {
  type CacheFolders,
  downloadIntoCache,
  exists,
  readCacheContents,
  unpackedFolderName,
  withHashLock,
} from './cache.ts'
import { describeSource, GITHUB_SIGN_IN_ADVICE, resolveDownloadRequest } from './github.ts'
import { type PinnedFile, type RepoPath, type Sha256, Sha256Schema } from './lock.ts'
import {
  type FetchPlan,
  type FetchSelection,
  type FolderState,
  type InstalledFiles,
  planFetch,
  planUnzipFolder,
  selectFiles,
  type UnzipPlan,
  type ZipMember,
} from './plan-fetch.ts'
import {
  emptyStamps,
  ensureStateFolder,
  LocalBuildsSchema,
  localBuildsPath,
  readStateFile,
  STATE_FOLDER,
  type Stamps,
  StampsSchema,
  stampsPath,
  writeJsonFile,
} from './state.ts'

export type FetchOptions = {
  root: string
  files: readonly PinnedFile[]
  cache: CacheFolders
  selection: FetchSelection
  /** `check` reports what is missing or wrong and changes nothing. */
  mode: 'fetch' | 'check'
  /** Turns a failed download into a warning. */
  optional: boolean
  githubToken: () => Promise<string | null>
}

export type FetchOutcome = { problems: string[]; output: string[]; unknownNames: string[] }

/** Fetches, or with mode `check` checks, the selected entries of a lock. */
export async function fetchPinnedFiles(options: FetchOptions): Promise<FetchOutcome> {
  const { root, cache, mode } = options
  const output: string[] = []
  const stampsFile = await readStateFile(stampsPath(root), StampsSchema, emptyStamps())
  const localFile = await readStateFile(localBuildsPath(root), LocalBuildsSchema, { paths: [] })
  for (const warning of [stampsFile.warning, localFile.warning]) {
    if (warning !== null) output.push(`warning: ${warning}`)
  }
  const stamps = stampsFile.value
  const localBuilds = new Set<RepoPath>(localFile.value.paths)
  const selected = selectFiles(options.files, options.selection)
  const cacheContents = await readCacheContents(cache)
  const installed = await gatherInstalled(root, cache, selected, cacheContents.files, stamps)
  const plan = planFetch(options.files, installed, cacheContents, localBuilds, options.selection)
  if (plan.unknownNames.length > 0) {
    return { problems: [], output, unknownNames: plan.unknownNames }
  }
  if (mode === 'check') {
    return {
      problems: checkProblems(plan),
      output: [...output, ...keptLines(plan)],
      unknownNames: [],
    }
  }
  await ensureStateFolder(root)
  if (localFile.warning !== null) await writeJsonFile(localBuildsPath(root), { paths: [] })
  const run = new FetchRun(options, stamps, output)
  await run.execute(plan, localBuilds)
  await writeJsonFile(stampsPath(root), stamps)
  output.push(...keptLines(plan), ...run.keptLines)
  output.push(
    `${plan.unchanged.length} unchanged, ${run.downloaded} downloaded, ` +
      `${run.installed} installed, ${run.failed} failed`,
  )
  return { problems: run.problems, output, unknownNames: [] }
}

/** Copies files named by SHA-256 from another cache into this one, and never downloads. */
export async function seedCache(
  cache: CacheFolders,
  files: readonly PinnedFile[],
  seedFolder: string,
): Promise<{ problems: string[]; output: string[] }> {
  const output: string[] = []
  const problems: string[] = []
  const contents = await readCacheContents(cache)
  for (const file of files) {
    const wanted = [
      file.download?.sha256,
      file.install.kind === 'extract' ? file.install.memberSha256 : undefined,
    ]
    for (const sha256 of wanted) {
      if (sha256 === undefined || contents.files.has(sha256)) continue
      const found = join(seedFolder, sha256)
      if (!(await exists(found))) {
        output.push(`not in ${seedFolder}: ${file.name} (${sha256})`)
        continue
      }
      const problem = await withHashLock(cache, sha256, async () => {
        const temporaryPath = join(cache.files, `${sha256}.${randomUUID()}.seed`)
        await copyFile(found, temporaryPath)
        if ((await sha256File(temporaryPath)) !== sha256) {
          await rm(temporaryPath, { force: true })
          return `${found} doesn't have SHA-256 ${sha256}`
        }
        await rename(temporaryPath, join(cache.files, sha256))
        return null
      })
      if (problem === null || problem === undefined) {
        contents.files.add(sha256)
        output.push(`seeded ${file.name} from ${found}`)
      } else {
        problems.push(`${file.name}: ${problem}`)
      }
    }
  }
  return { problems, output }
}

async function gatherInstalled(
  root: string,
  cache: CacheFolders,
  selected: readonly PinnedFile[],
  cachedFiles: ReadonlySet<Sha256>,
  stamps: Stamps,
): Promise<InstalledFiles> {
  const files = new Map<string, Sha256>()
  const folders = new Map<string, FolderState>()
  const knownMembers = new Map<string, readonly ZipMember[]>()
  for (const file of selected) {
    const install = file.install
    if ((install.kind === 'file' || install.kind === 'extract') && install.path !== null) {
      const sha256 = await presentSha256(root, install.path, stamps)
      if (sha256 !== null) files.set(install.path, sha256)
    }
    if (install.kind === 'unzip' && file.download !== null) {
      folders.set(install.path, await readFolderState(root, install.path, stamps))
      const record = stamps.folders[install.path]
      if (record !== undefined && record.archiveSha256 === file.download.sha256) {
        knownMembers.set(
          file.name,
          Object.entries(record.members).map(([path, sha256]) => ({ path, sha256 })),
        )
      } else if (cachedFiles.has(file.download.sha256)) {
        // Leave unreadable archives out of knownMembers so the unzip step reports the error.
        try {
          const archive = await fileSource(join(cache.files, file.download.sha256))
          knownMembers.set(file.name, (await listUnzipMembers(archive, install.folder)).members)
        } catch {}
      }
    }
  }
  return { files, folders, knownMembers }
}

/**
 * Returns the SHA-256 of a file in the repository. It hashes the file only when the stamp's size or
 * modification time differs.
 */
async function presentSha256(root: string, path: string, stamps: Stamps): Promise<Sha256 | null> {
  let found: Stats
  try {
    found = await stat(join(root, path))
  } catch (error) {
    if (isErrorCode(error, 'ENOENT') || isErrorCode(error, 'ENOTDIR')) return null
    throw error
  }
  if (!found.isFile()) return null
  const stamp = stamps.files[path]
  if (stamp !== undefined && stamp.size === found.size && stamp.mtimeMs === found.mtimeMs) {
    return stamp.sha256
  }
  const sha256 = Sha256Schema.parse(await sha256File(join(root, path)))
  stamps.files[path] = { size: found.size, mtimeMs: found.mtimeMs, sha256 }
  return sha256
}

async function recordStamp(root: string, path: string, sha256: Sha256, stamps: Stamps) {
  const found = await stat(join(root, path))
  stamps.files[path] = { size: found.size, mtimeMs: found.mtimeMs, sha256 }
}

async function readFolderState(root: string, folder: string, stamps: Stamps): Promise<FolderState> {
  const state = new Map<string, Sha256>()
  let entries: Dirent[]
  try {
    entries = await readdir(join(root, folder), { recursive: true, withFileTypes: true })
  } catch (error) {
    if (isErrorCode(error, 'ENOENT') || isErrorCode(error, 'ENOTDIR')) return state
    throw error
  }
  const base = join(root, folder)
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const relative = join(entry.parentPath, entry.name)
      .slice(base.length + 1)
      .split('\\')
      .join('/')
    const sha256 = await presentSha256(root, `${folder}/${relative}`, stamps)
    if (sha256 !== null) state.set(relative, sha256)
  }
  return state
}

/** Returns the files under `folder/` in a zip, by path relative to it, with their SHA-256s. */
export async function listUnzipMembers(
  archive: RandomAccessSource,
  folder: string,
): Promise<{ members: ZipMember[]; entries: Map<string, ZipEntry> }> {
  const prefix = `${folder}/`
  const members: ZipMember[] = []
  const entries = new Map<string, ZipEntry>()
  for (const entry of await readZipEntries(archive)) {
    if (!entry.name.startsWith(prefix) || entry.kind === 'folder') continue
    if (entry.kind === 'symlink') {
      throw new Error(`${archive.name}: ${entry.name} is a symlink, which unzip doesn't install`)
    }
    const path = entry.name.slice(prefix.length)
    const hash = createHash('sha256')
    for await (const chunk of streamZipEntry(archive, entry)) hash.update(chunk)
    members.push({ path, sha256: Sha256Schema.parse(hash.digest('hex')) })
    entries.set(path, entry)
  }
  return { members, entries }
}

function checkProblems(plan: FetchPlan): string[] {
  const problems: string[] = []
  for (const file of plan.copyFromCache) {
    if (file.install.kind === 'file' || file.install.kind === 'extract') {
      problems.push(`${file.name}: ${file.install.path} is missing or wrong`)
    }
  }
  const copied = new Set(plan.copyFromCache)
  const notCached = [
    ...plan.download,
    ...plan.readMemberByRange,
    ...plan.extractFromCachedArchive,
    ...plan.unpackIntoCache,
  ].filter(file => !copied.has(file) && file.install.kind !== 'unzip')
  for (const file of new Set(notCached)) problems.push(`${file.name}: not in the cache`)
  for (const { file, folderPlan } of plan.unzip) {
    if (file.install.kind !== 'unzip') continue
    const path = file.install.path
    if (folderPlan === null) {
      problems.push(`${file.name}: ${path} can't be checked, since its archive isn't in the cache`)
      continue
    }
    for (const written of folderPlan.write)
      problems.push(`${file.name}: ${path}/${written} is missing or wrong`)
    for (const deleted of folderPlan.delete)
      problems.push(`${file.name}: ${path}/${deleted} isn't in the archive`)
  }
  return problems
}

function keptLines(plan: FetchPlan): string[] {
  return plan.keptLocal.length === 0 ? [] : [keptLine(plan.keptLocal)]
}

function keptLine(paths: readonly string[]): string {
  return (
    `keeping ${paths.length} local build(s) instead of the lock's files: ${paths.join(', ')} ` +
    `(delete ${STATE_FOLDER}/local-builds.json, then run stellar-build fetch, for the pinned files)`
  )
}

/** Executes a fetch plan, recording problems and output, and keeping the stamps current. */
class FetchRun {
  problems: string[] = []
  keptLines: string[] = []
  downloaded = 0
  installed = 0
  failed = 0
  #options: FetchOptions
  #stamps: Stamps
  #output: string[]
  #token: Promise<string | null> | null = null

  constructor(options: FetchOptions, stamps: Stamps, output: string[]) {
    this.#options = options
    this.#stamps = stamps
    this.#output = output
  }

  async execute(plan: FetchPlan, localBuilds: ReadonlySet<RepoPath>): Promise<void> {
    for (const file of plan.download) await this.#download(file)
    for (const file of plan.readMemberByRange) await this.#readMemberByRange(file)
    for (const file of plan.extractFromCachedArchive) await this.#extractFromCachedArchive(file)
    for (const file of plan.unpackIntoCache) await this.#unpackIntoCache(file)
    for (const file of plan.copyFromCache) await this.#copyFromCache(file)
    for (const { file, folderPlan } of plan.unzip) await this.#unzip(file, folderPlan, localBuilds)
    for (const sha256 of plan.executableInCache) {
      if (await exists(this.#cached(sha256))) await chmod(this.#cached(sha256), 0o755)
    }
  }

  #cached(sha256: Sha256): string {
    return join(this.#options.cache.files, sha256)
  }

  #fail(file: PinnedFile, problem: string, isDownload: boolean): void {
    this.failed += 1
    if (isDownload && this.#options.optional) {
      this.#output.push(`warning: ${file.name}: ${problem}`)
    } else {
      this.problems.push(`${file.name}: ${problem}`)
    }
  }

  async #request(file: PinnedFile) {
    if (file.source.kind === 'github') {
      this.#token ??= this.#options.githubToken()
    }
    const token = file.source.kind === 'github' ? await this.#token : null
    return resolveDownloadRequest(file.source, token ?? null)
  }

  async #download(file: PinnedFile): Promise<void> {
    if (file.download === null) return
    const request = await this.#request(file)
    const problem =
      'problem' in request
        ? request.problem
        : await downloadIntoCache(this.#options.cache, request, file.download)
    if (problem !== null) {
      const advice =
        file.source.kind === 'github' && /\b(401|403|404)\b/.test(problem)
          ? ` ${GITHUB_SIGN_IN_ADVICE}`
          : ''
      this.#fail(file, `${problem}${advice}`, true)
      return
    }
    this.downloaded += 1
    this.#output.push(`downloaded ${file.name} from ${describeSource(file.source)}`)
  }

  async #readMemberByRange(file: PinnedFile): Promise<void> {
    if (file.install.kind !== 'extract') return
    const install = file.install
    const request = await this.#request(file)
    if ('problem' in request) {
      this.#fail(file, request.problem, true)
      return
    }
    const source = await httpRangeSource(request.url, request.headers)
    if ('problem' in source) {
      this.#fail(
        file,
        `${source.problem}. Without Range support, pin the archive's sha256 and size so that fetch downloads all of it`,
        true,
      )
      return
    }
    if (await this.#extractMember(file, install.member, install.memberSha256, source)) {
      this.downloaded += 1
    }
  }

  async #extractFromCachedArchive(file: PinnedFile): Promise<void> {
    if (file.install.kind !== 'extract' || file.download === null) return
    const archivePath = this.#cached(file.download.sha256)
    if (!(await exists(archivePath))) return
    await this.#extractMember(
      file,
      file.install.member,
      file.install.memberSha256,
      await fileSource(archivePath),
    )
  }

  async #extractMember(
    file: PinnedFile,
    member: string,
    memberSha256: Sha256,
    source: RandomAccessSource,
  ): Promise<boolean> {
    try {
      const entry = (await readZipEntries(source)).find(candidate => candidate.name === member)
      if (entry === undefined) {
        this.#fail(file, `${source.name} has no member ${member}`, false)
        return false
      }
      const problem = await withHashLock(this.#options.cache, memberSha256, async () => {
        const temporaryPath = `${this.#cached(memberSha256)}.${randomUUID()}.member`
        const sha256 = await extractZipEntry(source, entry, temporaryPath)
        if (sha256 !== memberSha256) {
          await rm(temporaryPath, { force: true })
          return `${member} has SHA-256 ${sha256}, but the lock pins ${memberSha256}`
        }
        await rename(temporaryPath, this.#cached(memberSha256))
        return null
      })
      if (problem !== null && problem !== undefined) {
        this.#fail(file, problem, false)
        return false
      }
      this.#output.push(`extracted ${member} of ${file.name}`)
      return true
    } catch (error) {
      this.#fail(file, describeError(error), false)
      return false
    }
  }

  async #unpackIntoCache(file: PinnedFile): Promise<void> {
    if (file.install.kind !== 'unpack' || file.download === null) return
    const archivePath = this.#cached(file.download.sha256)
    if (!(await exists(archivePath))) return
    const destination = join(
      this.#options.cache.unpacked,
      unpackedFolderName(file.download.sha256, file.install.stripSingleTopFolder),
    )
    const options = { stripSingleTopFolder: file.install.stripSingleTopFolder }
    try {
      await mkdir(this.#options.cache.unpacked, { recursive: true })
      if (file.install.format === 'tar.gz') {
        await unpackTarGz(archivePath, destination, options)
      } else {
        await unpackZip(archivePath, destination, options)
      }
      if (file.install.executable !== null) {
        const executable = join(destination, file.install.executable)
        if (!(await exists(executable))) {
          this.#fail(file, `the archive has no ${file.install.executable}`, false)
          return
        }
        await chmod(executable, 0o755)
      }
    } catch (error) {
      this.#fail(file, describeError(error), false)
      return
    }
    this.installed += 1
    this.#output.push(`unpacked ${file.name} into ${destination}`)
  }

  async #copyFromCache(file: PinnedFile): Promise<void> {
    const install = file.install
    if ((install.kind !== 'file' && install.kind !== 'extract') || install.path === null) return
    const sha256 = install.kind === 'file' ? file.download?.sha256 : install.memberSha256
    if (sha256 === undefined || !(await exists(this.#cached(sha256)))) return
    const destination = join(this.#options.root, install.path)
    await mkdir(dirname(destination), { recursive: true })
    const temporaryPath = `${destination}.${randomUUID()}.part`
    await copyFile(this.#cached(sha256), temporaryPath)
    if (install.executable) await chmod(temporaryPath, 0o755)
    await rename(temporaryPath, destination)
    await recordStamp(this.#options.root, install.path, sha256, this.#stamps)
    this.installed += 1
    this.#output.push(`installed ${install.path} (${file.name})`)
  }

  async #unzip(
    file: PinnedFile,
    knownPlan: UnzipPlan | null,
    localBuilds: ReadonlySet<RepoPath>,
  ): Promise<void> {
    if (file.install.kind !== 'unzip' || file.download === null) return
    const { path: folder, folder: archiveFolder } = file.install
    const archivePath = this.#cached(file.download.sha256)
    if (!(await exists(archivePath))) return
    try {
      const archive = await fileSource(archivePath)
      const { members, entries } = await listUnzipMembers(archive, archiveFolder)
      if (members.length === 0) {
        this.#fail(file, `the archive holds nothing under ${archiveFolder}/`, false)
        return
      }
      const prefix = `${folder}/`
      const folderPlan =
        knownPlan ??
        planUnzipFolder(
          members,
          await readFolderState(this.#options.root, folder, this.#stamps),
          new Set(
            [...localBuilds]
              .filter(path => path.startsWith(prefix))
              .map(path => path.slice(prefix.length)),
          ),
        )
      const hashes = new Map(members.map(member => [member.path, member.sha256]))
      for (const path of folderPlan.write) {
        const entry = entries.get(path)
        const sha256 = hashes.get(path)
        if (entry === undefined || sha256 === undefined) continue
        const destination = join(this.#options.root, folder, path)
        await mkdir(dirname(destination), { recursive: true })
        await extractZipEntry(archive, entry, destination)
        await chmod(
          destination,
          entry.unixMode !== null && (entry.unixMode & 0o111) !== 0 ? 0o755 : 0o644,
        )
        await recordStamp(this.#options.root, `${prefix}${path}`, sha256, this.#stamps)
      }
      for (const path of folderPlan.delete) {
        await rm(join(this.#options.root, folder, path), { force: true })
        delete this.#stamps.files[`${prefix}${path}`]
      }
      await removeEmptyFolders(join(this.#options.root, folder))
      this.#stamps.folders[folder] = {
        archiveSha256: file.download.sha256,
        members: Object.fromEntries(hashes),
      }
      if (knownPlan === null && folderPlan.kept.length > 0) {
        this.keptLines.push(keptLine(folderPlan.kept.map(path => `${prefix}${path}`)))
      }
      this.installed += 1
      this.#output.push(
        `${folder}: wrote ${folderPlan.write.length} and deleted ${folderPlan.delete.length} file(s) (${file.name})`,
      )
    } catch (error) {
      this.#fail(file, describeError(error), false)
    }
  }
}

async function removeEmptyFolders(folder: string): Promise<void> {
  let entries: Dirent[]
  try {
    entries = await readdir(folder, { recursive: true, withFileTypes: true })
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return
    throw error
  }
  const folders = entries
    .filter(entry => entry.isDirectory())
    .map(entry => join(entry.parentPath, entry.name))
    .sort((left, right) => right.length - left.length)
  for (const path of folders) {
    try {
      await rmdir(path)
    } catch (error) {
      if (!isErrorCode(error, 'ENOTEMPTY') && !isErrorCode(error, 'EEXIST')) throw error
    }
  }
}
