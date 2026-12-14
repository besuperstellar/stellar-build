import type { Dirent } from 'node:fs'
import { access, readdir, realpath, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isErrorCode } from '../errors.ts'

/** What Godot sees an entry as: a link counts as its target; a broken link as neither. */
type GodotEntryKind = 'folder' | 'file' | null

/** A folder Godot scans, by its path through any link, with the names of the files Godot sees in it. */
export type GodotFolder = { path: string; files: string[] }

/**
 * A folder the walk will visit. `realChain` holds the real path of this folder and of every folder above
 * it, the root's from `realpath`, so a link back to any of them is refused.
 */
export type ScannedFolder = { path: string; realPath: string; realChain: ReadonlySet<string> }

/** A subfolder, gathered from disk, before the skip rules. */
export type GatheredSubfolder = {
  name: string
  realPath: string
  holdsGdignore: boolean
  holdsProjectGodot: boolean
}

/**
 * Yields every folder Godot scans under `projectRoot`, as `godotVisibleFolders` describes, with the
 * files Godot sees in each. Each folder is read once.
 */
export async function* scanGodotProject(projectRoot: string): AsyncIterable<GodotFolder> {
  // A real subfolder's real path is joined onto the root's, and a link's comes from realpath. Under a
  // linked folder, such as macOS's /var, the two match only if the root is resolved too.
  const rootRealPath = await realpath(projectRoot)
  const pending: ScannedFolder[] = [
    { path: projectRoot, realPath: rootRealPath, realChain: new Set([rootRealPath]) },
  ]
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    const entered = basename(folder.path) !== 'node_modules'
    const { files, subfolders } = await gatherFolder(folder, entered)
    yield { path: folder.path, files }
    // The last folder pushed is the next one popped, so the visiting order goes on reversed.
    if (entered) pending.push(...planSubfolders(folder, subfolders).toReversed())
  }
}

/**
 * Yields every folder Godot scans under `projectRoot`, the root first, then each folder before the
 * folders inside it, in name order. Godot skips dot-folders, and folders below the root holding a
 * `.gdignore` or a `project.godot`. A link counts as what it points at, and a folder reached through
 * a link keeps the link's path. A `node_modules` folder is yielded but not entered: it holds
 * thousands of entries and links to other packages.
 */
export async function* godotVisibleFolders(projectRoot: string): AsyncIterable<string> {
  for await (const folder of scanGodotProject(projectRoot)) yield folder.path
}

/**
 * Returns the subfolders the walk enters, in the order it visits them: by name, without those
 * holding `.gdignore` or `project.godot`, and without a link back to a folder in `parent`'s chain.
 */
export function planSubfolders(
  parent: ScannedFolder,
  subfolders: readonly GatheredSubfolder[],
): ScannedFolder[] {
  return (
    subfolders
      .filter(subfolder => !subfolder.holdsGdignore && !subfolder.holdsProjectGodot)
      // Godot has no such guard: it follows a loop of links until the path is too long. Entering
      // each folder of the loop once finds every file Godot could load from it.
      .filter(subfolder => !parent.realChain.has(subfolder.realPath))
      .toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      .map(subfolder => ({
        path: join(parent.path, subfolder.name),
        realPath: subfolder.realPath,
        realChain: new Set([...parent.realChain, subfolder.realPath]),
      }))
  )
}

async function gatherFolder(
  folder: ScannedFolder,
  withSubfolders: boolean,
): Promise<{ files: string[]; subfolders: GatheredSubfolder[] }> {
  const files: string[] = []
  const subfolders: GatheredSubfolder[] = []
  for (const entry of await readdir(folder.path, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const kind = await godotEntryKind(folder.path, entry)
    if (kind === 'file') {
      files.push(entry.name)
    } else if (kind === 'folder' && withSubfolders) {
      const path = join(folder.path, entry.name)
      subfolders.push({
        name: entry.name,
        realPath: entry.isSymbolicLink() ? await realpath(path) : join(folder.realPath, entry.name),
        holdsGdignore: await exists(join(path, '.gdignore')),
        holdsProjectGodot: await exists(join(path, 'project.godot')),
      })
    }
  }
  return { files, subfolders }
}

/**
 * Returns what Godot 4.7.2's `DirAccessUnix::get_next` sees: a link is followed by `stat`, and
 * anything that isn't a folder is a file. Godot lists a broken link as a file too, but a
 * `.gdextension` that can't be read is no extension to list.
 */
async function godotEntryKind(folder: string, entry: Dirent): Promise<GodotEntryKind> {
  if (!entry.isSymbolicLink()) return entry.isDirectory() ? 'folder' : 'file'
  try {
    return (await stat(join(folder, entry.name))).isDirectory() ? 'folder' : 'file'
  } catch (error) {
    const broken = ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'].some(code => isErrorCode(error, code))
    if (broken) return null
    throw error
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
