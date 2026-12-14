import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { godotVisibleFolders } from './visible-folders.ts'

export const EXTENSION_LIST = '.godot/extension_list.cfg'

/** Returns the `res://` paths of the `.gdextension` files in the folders Godot scans, sorted. */
export async function visibleGdextensions(projectRoot: string): Promise<string[]> {
  const found: string[] = []
  for await (const folder of godotVisibleFolders(projectRoot)) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.gdextension')) continue
      const path = relative(projectRoot, join(folder, entry.name)).split(sep).join('/')
      found.push(`res://${path}`)
    }
  }
  return found.sort()
}

/**
 * Returns `.godot/extension_list.cfg` as Godot writes it: one path per line, sorted, each ending in
 * a newline. Returns null without extensions, since Godot then writes no file.
 */
export function extensionListText(paths: readonly string[]): string | null {
  if (paths.length === 0) return null
  return paths
    .toSorted()
    .map(path => `${path}\n`)
    .join('')
}

/**
 * Writes `.godot/extension_list.cfg` for the `.gdextension` files Godot scans, or removes it when
 * there are none. An existing list is never kept, since Godot never drops the entry of an extension
 * that is gone. Returns the paths it lists.
 */
export async function writeExtensionList(projectRoot: string): Promise<string[]> {
  const paths = await visibleGdextensions(projectRoot)
  const text = extensionListText(paths)
  const listPath = join(projectRoot, EXTENSION_LIST)
  if (text === null) {
    await rm(listPath, { force: true })
  } else {
    await mkdir(join(projectRoot, '.godot'), { recursive: true })
    await writeFile(listPath, text)
  }
  return paths
}
