import { posix } from 'node:path'
import type { AssetsLock } from '../assets/manifest.ts'
import {
  gitLfsPointerPathsFromTree,
  missingGdextensionFilesFromTree,
  type ReleaseGdextension,
} from '../release/plan-release.ts'
import { isExcludedAddonFilePath } from './dependency-graph.ts'
import type { GodotAddon } from './manifest.ts'

/**
 * Plans and validates the files shipped inside an addon package's `godotAddon.source` folder.
 * Strips test/config/fixture files and binary files locked in `assets.lock.json`, rejects Git LFS
 * pointers, and verifies `.gdextension`, `.import` `source_file`, `imports`, `editorPlugins`, and
 * `types` targets.
 */
export function planAddonPack(input: {
  addon: GodotAddon
  files: ReadonlyMap<string, { sha256: string; isLfsPointer: boolean }>
  gdextension: ReleaseGdextension | null
  assetsLock?: AssetsLock | null
  importSources?: ReadonlyMap<string, string>
}): { includedFiles: string[]; problems: string[] } {
  const { addon } = input
  const problems: string[] = []
  const lockedPaths = new Set(Object.keys(input.assetsLock?.files ?? {}))

  for (const lfsPath of gitLfsPointerPathsFromTree(input.files)) {
    if (isExcludedAddonFilePath(lfsPath, addon.folder, addon.exclude)) continue
    problems.push(`${lfsPath} is a Git LFS pointer, not the file's bytes`)
  }

  const includedFiles = [...input.files.keys()]
    .filter(
      path => !isExcludedAddonFilePath(path, addon.folder, addon.exclude) && !lockedPaths.has(path),
    )
    .sort(compare)
  const includedSet = new Set(includedFiles)
  const addonResPrefix = `res://${addon.folder}/`

  if (addon.gdextension !== undefined) {
    if (!includedSet.has(addon.gdextension)) {
      problems.push(
        `godotAddon.gdextension names ${addon.gdextension}, which the packed addon lacks`,
      )
    }
    if (input.gdextension !== null) {
      problems.push(
        ...missingGdextensionFilesFromTree(
          addon.folder,
          input.gdextension,
          includedSet,
          'the packed addon lacks',
        ),
      )
    }
  } else if (input.gdextension !== null) {
    problems.push(
      ...missingGdextensionFilesFromTree(
        addon.folder,
        input.gdextension,
        includedSet,
        'the packed addon lacks',
      ),
    )
  }

  for (const [specifier, target] of Object.entries(addon.imports ?? {}).sort(([left], [right]) =>
    compare(left, right),
  )) {
    if (!target.startsWith(addonResPrefix)) {
      problems.push(
        `godotAddon.imports["${specifier}"] names ${target}, which isn't under ${addonResPrefix}`,
      )
      continue
    }
    const relativeTarget = target.slice(addonResPrefix.length)
    if (!includedSet.has(relativeTarget)) {
      problems.push(
        `godotAddon.imports["${specifier}"] names ${target}, which the packed addon lacks`,
      )
    }
  }

  for (const pluginPath of addon.editorPlugins ?? []) {
    if (!pluginPath.startsWith(addonResPrefix)) {
      problems.push(
        `godotAddon.editorPlugins names ${pluginPath}, which isn't under ${addonResPrefix}`,
      )
      continue
    }
    const relativePlugin = pluginPath.slice(addonResPrefix.length)
    if (!includedSet.has(relativePlugin)) {
      problems.push(`godotAddon.editorPlugins names ${pluginPath}, which the packed addon lacks`)
    }
  }

  const declaredTypes: (readonly [string, string | undefined])[] = [
    ['godot', addon.types?.godot],
    ['godotEditor', addon.types?.godotEditor],
    ['godotWorker', addon.types?.godotWorker],
  ]
  for (const [role, declared] of declaredTypes) {
    if (declared === undefined) continue
    let relativeType: string
    if (declared.startsWith('res://')) {
      if (!declared.startsWith(addonResPrefix)) {
        problems.push(
          `godotAddon.types.${role} names ${declared}, which isn't under ${addonResPrefix}`,
        )
        continue
      }
      relativeType = declared.slice(addonResPrefix.length)
    } else {
      relativeType = posix.normalize(declared)
    }
    if (!includedSet.has(relativeType)) {
      problems.push(`godotAddon.types.${role} names ${declared}, which the packed addon lacks`)
    }
  }

  if (input.importSources !== undefined) {
    for (const [importPath, sourceResPath] of [...input.importSources.entries()].sort(
      ([left], [right]) => compare(left, right),
    )) {
      if (!includedSet.has(importPath)) continue
      if (!sourceResPath.startsWith(addonResPrefix)) {
        problems.push(
          `${importPath} names source_file ${sourceResPath}, which isn't under ${addonResPrefix}`,
        )
        continue
      }
      const relativeSource = sourceResPath.slice(addonResPrefix.length)
      if (!includedSet.has(relativeSource) && !lockedPaths.has(relativeSource)) {
        problems.push(
          `${importPath} names source_file ${sourceResPath}, which is neither in the packed addon nor in assets.lock.json`,
        )
      }
    }
  }

  return { includedFiles: problems.length > 0 ? [] : includedFiles, problems }
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
