import { unpackedFolderName } from './cache.ts'
import type { Host, PinnedFile, RepoPath, Sha256 } from './lock.ts'

/** A file an unzip entry's archive holds, by its path relative to `unzip.folder`. */
export type ZipMember = { path: string; sha256: Sha256 }

/** The files in a folder, by path relative to it, with their SHA-256s. */
export type FolderState = ReadonlyMap<string, Sha256>

/** What an unzip folder needs, each a path relative to the folder. */
export type UnzipPlan = {
  /** Members missing from the folder or different there. */
  write: string[]
  /** Files in the folder that the archive lacks. */
  delete: string[]
  /** Local builds left as they are, though the archive lacks them or holds other bytes. */
  kept: string[]
}

export type InstalledFiles = {
  /** The SHA-256 of each file present at a `file` or `extract` entry's path. */
  files: ReadonlyMap<string, Sha256>
  /** The files present in each `unzip` entry's folder, by the entry's path. */
  folders: ReadonlyMap<string, FolderState>
  /** The members of each `unzip` entry's archive that are known without downloading it, by name. */
  knownMembers: ReadonlyMap<string, readonly ZipMember[]>
}

export type FetchSelection = {
  names: ReadonlySet<string> | 'all'
  groups: ReadonlySet<string> | 'all'
  /** `null` on a computer that is none of the hosts, where only entries without `hosts` apply. */
  host: Host | 'all' | null
}

export type FetchPlan = {
  /** Names the selection asked for that the lock lacks. */
  unknownNames: string[]
  /** Entries with a download missing from `files/`, one per SHA-256. */
  download: PinnedFile[]
  /** `extract` entries without a pinned download, with a member missing from `files/`. */
  readMemberByRange: PinnedFile[]
  /** `extract` entries with a pinned download, with a member missing from `files/`. */
  extractFromCachedArchive: PinnedFile[]
  /** `unpack` entries with a folder missing from `unpacked/`. */
  unpackIntoCache: PinnedFile[]
  /** `file` and `extract` entries with a path that is missing or different. */
  copyFromCache: PinnedFile[]
  /**
   * `unzip` entries with a folder that needs changes, with `folderPlan` null when the folder can't
   * be planned before its archive is cached.
   */
  unzip: { file: PinnedFile; folderPlan: UnzipPlan | null }[]
  /** Paths that local builds hold instead of the lock's files. */
  keptLocal: string[]
  unchanged: PinnedFile[]
  /**
   * The cache files of `file` and `extract` entries with `executable: true` and no path, which run
   * from the cache and so need mode 0755 there.
   */
  executableInCache: Sha256[]
}

export const GODOT_SIDECAR_SUFFIXES = ['.uid', '.import'] as const

/** Decides what each selected entry of the lock needs. */
export function planFetch(
  files: readonly PinnedFile[],
  installed: InstalledFiles,
  cache: { files: ReadonlySet<Sha256>; unpacked: ReadonlySet<string> },
  localBuilds: ReadonlySet<RepoPath>,
  selection: FetchSelection,
): FetchPlan {
  const plan: FetchPlan = {
    unknownNames:
      selection.names === 'all'
        ? []
        : [...selection.names].filter(name => !files.some(file => file.name === name)).sort(),
    download: [],
    readMemberByRange: [],
    extractFromCachedArchive: [],
    unpackIntoCache: [],
    copyFromCache: [],
    unzip: [],
    keptLocal: [],
    unchanged: [],
    executableInCache: [],
  }
  const downloads = new Set<Sha256>()
  const needDownload = (file: PinnedFile): void => {
    if (file.download === null || cache.files.has(file.download.sha256)) return
    if (downloads.has(file.download.sha256)) return
    downloads.add(file.download.sha256)
    plan.download.push(file)
  }
  for (const file of selectFiles(files, selection)) {
    const install = file.install
    if (install.kind === 'file' || install.kind === 'extract') {
      const wanted = install.kind === 'file' ? file.download?.sha256 : install.memberSha256
      const path = install.path
      if (path === null && install.executable && wanted !== undefined) {
        plan.executableInCache.push(wanted)
      }
      const present = path === null ? undefined : installed.files.get(path)
      if (path !== null && present === wanted) {
        plan.unchanged.push(file)
        continue
      }
      if (path !== null && present !== undefined && localBuilds.has(path)) {
        plan.keptLocal.push(path)
        continue
      }
      const cached = wanted !== undefined && cache.files.has(wanted)
      if (path === null && cached) {
        plan.unchanged.push(file)
        continue
      }
      if (path !== null) plan.copyFromCache.push(file)
      if (cached) continue
      if (install.kind === 'file') {
        needDownload(file)
      } else if (file.download === null) {
        plan.readMemberByRange.push(file)
      } else {
        plan.extractFromCachedArchive.push(file)
        needDownload(file)
      }
    } else if (install.kind === 'unpack') {
      if (
        file.download !== null &&
        cache.unpacked.has(unpackedFolderName(file.download.sha256, install.stripSingleTopFolder))
      ) {
        plan.unchanged.push(file)
        continue
      }
      plan.unpackIntoCache.push(file)
      needDownload(file)
    } else {
      const members = installed.knownMembers.get(file.name)
      if (members === undefined) {
        plan.unzip.push({ file, folderPlan: null })
        needDownload(file)
        continue
      }
      const prefix = `${install.path}/`
      const folderPlan = planUnzipFolder(
        members,
        installed.folders.get(install.path) ?? new Map(),
        new Set(
          [...localBuilds]
            .filter(path => path.startsWith(prefix))
            .map(path => path.slice(prefix.length)),
        ),
        GODOT_SIDECAR_SUFFIXES,
      )
      plan.keptLocal.push(...folderPlan.kept.map(path => `${prefix}${path}`))
      if (folderPlan.write.length === 0 && folderPlan.delete.length === 0) {
        plan.unchanged.push(file)
        continue
      }
      plan.unzip.push({ file, folderPlan })
      needDownload(file)
    }
  }
  return plan
}

/**
 * Decides how a folder that holds `present` comes to hold exactly the archive's `members`. It keeps
 * each present local build, and each file named by a member's path plus a sidecar suffix: Godot
 * writes `<file>.uid` and `<file>.import` beside the files it imports, and would only write them
 * again.
 */
export function planUnzipFolder(
  members: readonly ZipMember[],
  present: FolderState,
  localBuilds: ReadonlySet<string>,
  sidecarSuffixes: readonly string[] = GODOT_SIDECAR_SUFFIXES,
): UnzipPlan {
  const memberHashes = new Map(members.map(member => [member.path, member.sha256]))
  const keptHere = (path: string): boolean => localBuilds.has(path) && present.has(path)
  const isSidecar = (path: string): boolean =>
    sidecarSuffixes.some(
      suffix => path.endsWith(suffix) && memberHashes.has(path.slice(0, -suffix.length)),
    )
  return {
    write: [...memberHashes]
      .filter(([path, sha256]) => present.get(path) !== sha256 && !keptHere(path))
      .map(([path]) => path)
      .sort(),
    delete: [...present.keys()]
      .filter(path => !memberHashes.has(path) && !keptHere(path) && !isSidecar(path))
      .sort(),
    kept: [...present]
      .filter(([path, sha256]) => keptHere(path) && memberHashes.get(path) !== sha256)
      .map(([path]) => path)
      .sort(),
  }
}

/** Returns the entries the selection names, in the lock's order. */
export function selectFiles(files: readonly PinnedFile[], selection: FetchSelection): PinnedFile[] {
  return files.filter(file => isSelected(file, selection))
}

function isSelected(file: PinnedFile, selection: FetchSelection): boolean {
  if (selection.names !== 'all' && !selection.names.has(file.name)) return false
  if (selection.groups !== 'all' && (file.group === null || !selection.groups.has(file.group))) {
    return false
  }
  if (file.hosts === null || selection.host === 'all') return true
  return selection.host !== null && file.hosts.includes(selection.host)
}

/** Returns this computer's host, or null on a computer that is none of them. */
export function detectHost(platform: NodeJS.Platform, architecture: string): Host | null {
  if (platform === 'darwin' && architecture === 'arm64') return 'macos-arm64'
  if (platform === 'darwin' && architecture === 'x64') return 'macos-x86_64'
  if (platform === 'linux' && architecture === 'x64') return 'linux-x86_64'
  return null
}
