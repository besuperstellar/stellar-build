import { posix } from 'node:path'
import type { ResolvedAddonPackage } from './dependency-graph.ts'

/**
 * Generates `.stellar-build/tsconfig.addons.json` with `compilerOptions.paths` relative to
 * `.stellar-build/` and `files` pointing at any `types.godot` and `types.godotEditor` declarations.
 */
export function addonsTsconfigFromAddons(addons: readonly ResolvedAddonPackage[]): string {
  const ordered = [...addons].sort(
    (left, right) =>
      compare(left.addon.folder, right.addon.folder) || compare(left.name, right.name),
  )
  const importEntries = new Map<string, string>()
  const typeFiles: string[] = []

  for (const resolved of ordered) {
    for (const [specifier, target] of Object.entries(resolved.addon.imports ?? {})) {
      if (!importEntries.has(specifier) && target.startsWith('res://')) {
        importEntries.set(specifier, `../${target.slice('res://'.length)}`)
      }
    }
    for (const declaredType of [resolved.addon.types?.godot, resolved.addon.types?.godotEditor]) {
      if (declaredType === undefined) continue
      const projectPath = declaredType.startsWith('res://')
        ? declaredType.slice('res://'.length)
        : posix.join(resolved.addon.folder, declaredType)
      const relativeFromState = `../${projectPath}`
      if (!typeFiles.includes(relativeFromState)) typeFiles.push(relativeFromState)
    }
  }

  const paths: Record<string, string[]> = {}
  for (const [specifier, mappedPath] of [...importEntries.entries()].sort(([left], [right]) =>
    compare(left, right),
  )) {
    paths[specifier] = [mappedPath]
  }
  if (!('res://*' in paths)) {
    paths['res://*'] = ['../*']
  }

  const document =
    typeFiles.length > 0
      ? { compilerOptions: { paths }, files: typeFiles }
      : { compilerOptions: { paths } }
  return `${JSON.stringify(document, null, 2)}\n`
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
