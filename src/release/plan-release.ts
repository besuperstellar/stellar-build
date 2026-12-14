import { join } from 'node:path'
import type { ZipInput } from '../archives/zip-writer.ts'
import { type Gdextension, namedFiles, resolveGdextensionPath } from '../godot/gdextension.ts'

/** A folder of files for a release, each by its path relative to the folder. */
export type ReleaseTree = {
  root: string
  files: ReadonlyMap<string, { sha256: string; executable: boolean }>
}

/** A `.gdextension` file in the trees, by its path relative to them, and its content. */
export type ReleaseGdextension = { path: string; gdextension: Gdextension }

export type ReleasePlan = { inputs: ZipInput[]; problems: string[] }

/**
 * Plans a release zip of several trees merged under `folder`. A path in more than one tree must
 * have the same bytes in each. With a `.gdextension`, every library and dependency it names must be
 * in the trees. Lists every problem at once; the zip is written only when there is none.
 */
export function planRelease(
  trees: readonly ReleaseTree[],
  folder: string,
  gdextension: ReleaseGdextension | null,
): ReleasePlan {
  const problems: string[] = []
  const merged = new Map<string, { tree: ReleaseTree; sha256: string; executable: boolean }>()
  const holders = new Map<string, ReleaseTree[]>()
  for (const tree of trees) {
    for (const [path, file] of tree.files) {
      holders.set(path, [...(holders.get(path) ?? []), tree])
      if (!merged.has(path)) merged.set(path, { tree, ...file })
    }
  }
  for (const [path, trees] of [...holders].sort(([left], [right]) => compare(left, right))) {
    const hashes = new Set(trees.map(tree => tree.files.get(path)?.sha256))
    if (hashes.size > 1) {
      problems.push(`${path}: its bytes differ between ${trees.map(tree => tree.root).join(', ')}`)
    }
  }
  if (gdextension !== null) {
    const projectPath = `${folder}/${gdextension.path}`
    for (const named of namedFiles(gdextension.gdextension)) {
      if (named === '') continue
      const resolved = resolveGdextensionPath(projectPath, named)
      const prefix = `${folder}/`
      if (!resolved.startsWith(prefix)) {
        problems.push(`${gdextension.path} names ${named}, which isn't under ${prefix}`)
      } else if (!merged.has(resolved.slice(prefix.length))) {
        problems.push(`${gdextension.path} names ${named}, which no tree holds`)
      }
    }
  }
  const inputs = [...merged]
    .sort(([left], [right]) => compare(left, right))
    .map(([path, file]) => ({
      nameInZip: `${folder}/${path}`,
      sourcePath: join(file.tree.root, path),
      executable: file.executable,
    }))
  return { inputs: problems.length > 0 ? [] : inputs, problems }
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
