import { randomUUID } from 'node:crypto'
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
} from 'node:fs/promises'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { isErrorCode } from '../errors.ts'

/**
 * Tracks one unpack into a fresh temporary folder. Every path an entry names is checked to stay
 * inside it, and to reach its place through real folders only, never through a symlink an earlier
 * entry made.
 */
export type ExtractionFolder = {
  archiveName: string
  root: string
  realFolders: Set<string>
  folderModes: Map<string, number>
  /** Each symlink entry's target, by its path. */
  symlinks: Map<string, string>
}

/**
 * Unpacks into a temporary folder beside `destinationFolder`, then publishes it with
 * `publishCacheFolder`.
 */
export async function unpackIntoFolder(
  archiveName: string,
  destinationFolder: string,
  options: { stripSingleTopFolder: boolean },
  extract: (folder: ExtractionFolder) => Promise<void>,
): Promise<void> {
  await publishCacheFolder(destinationFolder, async root => {
    const folder: ExtractionFolder = {
      archiveName,
      root,
      realFolders: new Set(['']),
      folderModes: new Map(),
      symlinks: new Map(),
    }
    await extract(folder)
    await applyFolderModes(folder)
    const published = options.stripSingleTopFolder ? await singleTopFolder(root) : root
    await checkSymlinksResolveInside(folder, published)
    return published
  })
}

/**
 * Runs `populate` on a temporary folder beside `destinationFolder`, then renames the folder
 * `populate` returns into place: the temporary folder, or a folder inside it. When the rename finds
 * the destination already there, another process published the same content under the same name
 * first, and the call succeeds. When `populate` returns null or throws, no destination folder
 * appears. The temporary folder is always removed.
 */
export async function publishCacheFolder(
  destinationFolder: string,
  populate: (temporaryFolder: string) => Promise<string | null>,
): Promise<void> {
  const root = `${destinationFolder}.${randomUUID()}.part`
  await mkdir(root, { recursive: true })
  try {
    const published = await populate(root)
    if (published === null) return
    try {
      await rename(published, destinationFolder)
    } catch (error) {
      if (!isErrorCode(error, 'ENOTEMPTY') && !isErrorCode(error, 'EEXIST')) throw error
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * Returns an entry's path relative to the extraction folder, or null for the folder itself. Throws
 * when the path leaves the folder.
 */
export function entryPath(folder: ExtractionFolder, name: string): string | null {
  if (name.includes('\\')) throw extractionError(folder, `${name} has a backslash`)
  if (posix.isAbsolute(name)) throw extractionError(folder, `${name} is an absolute path`)
  const normalized = posix.normalize(name).replace(/\/+$/, '')
  if (normalized === '.' || normalized === '') return null
  if (normalized === '..' || normalized.startsWith('../')) {
    throw extractionError(folder, `${name} leaves the destination`)
  }
  return normalized
}

/** Creates a folder entry, and records its mode for when every entry is written. */
export async function writeFolder(
  folder: ExtractionFolder,
  path: string,
  mode: number | null,
): Promise<void> {
  await ensureRealFolder(folder, path)
  if (mode !== null) folder.folderModes.set(path, mode & 0o777)
}

/**
 * Returns the absolute path for a file entry, with its parent folders created and any earlier
 * entry at the same path removed.
 */
export async function prepareFile(folder: ExtractionFolder, path: string): Promise<string> {
  await ensureRealFolder(folder, posix.dirname(path) === '.' ? '' : posix.dirname(path))
  const absolute = join(folder.root, path)
  const existing = await lstatOrNull(absolute)
  if (existing?.isDirectory()) throw extractionError(folder, `${path} is a folder and a file`)
  if (existing !== null) await unlink(absolute)
  folder.symlinks.delete(path)
  return absolute
}

export async function writeFileMode(absolute: string, mode: number | null): Promise<void> {
  if (mode !== null) await chmod(absolute, mode & 0o777)
}

/**
 * Creates a symlink entry. Throws when the target leaves the extraction folder as written. A target
 * that leaves it only through another symlink is caught once every entry is written.
 */
export async function writeSymlink(
  folder: ExtractionFolder,
  path: string,
  target: string,
): Promise<void> {
  if (target === '' || posix.isAbsolute(target) || target.includes('\\')) {
    throw extractionError(folder, `${path} links to ${target}, outside the destination`)
  }
  const resolved = posix.normalize(posix.join(posix.dirname(path), target))
  if (resolved === '..' || resolved.startsWith('../')) {
    throw extractionError(folder, `${path} links to ${target}, outside the destination`)
  }
  const absolute = await prepareFile(folder, path)
  await symlink(target, absolute)
  folder.symlinks.set(path, target)
}

/** Creates a hard link entry to an earlier regular file entry. */
export async function writeHardLink(
  folder: ExtractionFolder,
  path: string,
  targetName: string,
): Promise<void> {
  const target = entryPath(folder, targetName)
  if (target === null) throw extractionError(folder, `${path} links to the destination itself`)
  await ensureRealFolder(folder, posix.dirname(target) === '.' ? '' : posix.dirname(target))
  const targetStat = await lstatOrNull(join(folder.root, target))
  if (targetStat === null || !targetStat.isFile()) {
    throw extractionError(folder, `${path} links to ${targetName}, which isn't an earlier file`)
  }
  const absolute = await prepareFile(folder, path)
  await link(join(folder.root, target), absolute)
}

async function ensureRealFolder(folder: ExtractionFolder, path: string): Promise<void> {
  if (folder.realFolders.has(path)) return
  let current = ''
  for (const segment of path.split('/')) {
    current = current === '' ? segment : `${current}/${segment}`
    if (folder.realFolders.has(current)) continue
    const absolute = join(folder.root, current)
    const found = await lstatOrNull(absolute)
    if (found === null) {
      await mkdir(absolute)
    } else if (found.isSymbolicLink()) {
      throw extractionError(folder, `${path} goes through the symlink ${current}`)
    } else if (!found.isDirectory()) {
      throw extractionError(folder, `${path} goes through the file ${current}`)
    }
    folder.realFolders.add(current)
  }
}

// Force owner rwx on extracted folders so a later unpack can overwrite files and a lost publish
// race can delete the folder.
async function applyFolderModes(folder: ExtractionFolder): Promise<void> {
  const deepestFirst = [...folder.folderModes].sort(
    ([left], [right]) => right.split('/').length - left.split('/').length,
  )
  for (const [path, mode] of deepestFirst) await chmod(join(folder.root, path), mode | 0o700)
}

// writeSymlink checks each target syntactically, so chained symlinks like `a/s -> ..` and
// `t -> a/s/../../x` must be resolved after extraction. Checking against `published` also enforces
// the narrower root when stripSingleTopFolder is enabled.
async function checkSymlinksResolveInside(
  folder: ExtractionFolder,
  published: string,
): Promise<void> {
  const inside = await realpath(published)
  for (const [path, target] of folder.symlinks) {
    const resolved = await resolveSymlink(join(folder.root, path))
    if (resolved !== inside && !resolved.startsWith(`${inside}${sep}`)) {
      throw extractionError(
        folder,
        `${path} links to ${target}, which resolves outside the destination`,
      )
    }
  }
}

/**
 * Returns the real path a symlink resolves to. When its target doesn't exist, it resolves the
 * longest leading part that does, and appends the rest as written: a path below a missing part
 * holds no symlink.
 */
async function resolveSymlink(absolute: string): Promise<string> {
  // Concatenate strings instead of calling path.join, because path.join collapses `s/..` before
  // the OS follows symlink `s`.
  let candidate = `${dirname(absolute)}/${await readlink(absolute)}`
  const rest: string[] = []
  for (;;) {
    try {
      return resolve(await realpath(candidate), ...rest)
    } catch (error) {
      const unresolved =
        isErrorCode(error, 'ENOENT') || isErrorCode(error, 'ENOTDIR') || isErrorCode(error, 'ELOOP')
      if (!unresolved) throw error
    }
    const cut = candidate.lastIndexOf('/')
    rest.unshift(candidate.slice(cut + 1))
    candidate = candidate.slice(0, cut)
  }
}

async function singleTopFolder(root: string): Promise<string> {
  const entries = await readdir(root, { withFileTypes: true })
  const [only] = entries
  return entries.length === 1 && only?.isDirectory() ? join(root, only.name) : root
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

function extractionError(folder: ExtractionFolder, reason: string): Error {
  return new Error(`${folder.archiveName}: ${reason}`)
}
