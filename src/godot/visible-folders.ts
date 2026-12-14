import { access, readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

/**
 * Yields every folder Godot scans under `projectRoot`, the root first, then each folder before the
 * folders inside it, in name order. Godot skips dot-folders, and folders below the root holding a
 * `.gdignore` or a `project.godot`. A `node_modules` folder is yielded but not entered: it holds
 * thousands of entries and links to other packages.
 */
export async function* godotVisibleFolders(projectRoot: string): AsyncIterable<string> {
  const pending = [projectRoot]
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    yield folder
    if (basename(folder) === 'node_modules') continue
    const entries = await readdir(folder, { withFileTypes: true })
    const children: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const child = join(folder, entry.name)
      if (await exists(join(child, '.gdignore'))) continue
      if (await exists(join(child, 'project.godot'))) continue
      children.push(child)
    }
    // Sort children in reverse name order so pending.pop() visits them alphabetically.
    children.sort((left, right) => (left < right ? 1 : left > right ? -1 : 0))
    pending.push(...children)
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
