import { resolve } from 'node:path'
import type { ResolvedAddonPackage } from './dependency-graph.ts'
import type { AddonSyncState, ManagedAddonEntry } from './manifest.ts'
import { addonImportsProblems, updatedProjectGodotFromAddons } from './project-godot.ts'
import { addonsTsconfigFromAddons } from './tsconfig-addons.ts'

export type AddonPlacementAction =
  | { kind: 'skip'; folder: string; packageName: string; version: string }
  | {
      kind: 'copy'
      folder: string
      sourceDir: string
      packageName: string
      version: string
      integrity: string
    }
  | { kind: 'symlink'; folder: string; targetDir: string; packageName: string }
  | { kind: 'remove'; folder: string }

export type AddonSyncPlan = {
  actions: readonly AddonPlacementAction[]
  nextProjectGodotText: string | null
  tsconfigAddonsJson: string
  nextStateJson: string
  problems: readonly string[]
}

/**
 * Plans addon folder placement, `.stellar-build/addons-state.json`, `.stellar-build/tsconfig.addons.json`,
 * and `project.godot` updates from the resolved dependency graph.
 */
export function planAddonSync(input: {
  resolvedAddons: readonly ResolvedAddonPackage[]
  authoredFolders: ReadonlySet<string>
  previousState: AddonSyncState | null
  activeLinks: ReadonlyMap<string, string>
  projectGodotText: string | null
  checkOnly: boolean
}): AddonSyncPlan {
  const problems: string[] = []
  const byFolder = new Map<string, ResolvedAddonPackage>()

  for (const candidate of input.resolvedAddons) {
    const folder = candidate.addon.folder
    const existing = byFolder.get(folder)
    if (existing === undefined) {
      byFolder.set(folder, candidate)
      continue
    }
    if (
      existing.name === candidate.name &&
      existing.version === candidate.version &&
      existing.integrity === candidate.integrity
    ) {
      continue
    }
    problems.push(
      `${folder} is claimed by both ${existing.name}@${existing.version} (${existing.dependencyChain.join(' -> ')}) and ${candidate.name}@${candidate.version} (${candidate.dependencyChain.join(' -> ')})`,
    )
  }

  const uniqueAddons = [...byFolder.values()].sort((left, right) =>
    compare(left.addon.folder, right.addon.folder),
  )

  for (let index = 0; index < uniqueAddons.length; index += 1) {
    const outer = uniqueAddons[index]
    if (outer === undefined) continue
    for (let nextIndex = index + 1; nextIndex < uniqueAddons.length; nextIndex += 1) {
      const inner = uniqueAddons[nextIndex]
      if (inner === undefined) continue
      if (inner.addon.folder.startsWith(`${outer.addon.folder}/`)) {
        problems.push(
          `${inner.addon.folder} (${inner.name}@${inner.version}) overlaps parent addon folder ${outer.addon.folder} (${outer.name}@${outer.version})`,
        )
      }
    }
  }

  let nextProjectGodotText: string | null = null
  if (input.projectGodotText !== null) {
    const updated = updatedProjectGodotFromAddons(input.projectGodotText, uniqueAddons)
    problems.push(...updated.problems)
    nextProjectGodotText = updated.text
  } else {
    problems.push(...addonImportsProblems(uniqueAddons))
  }

  const tsconfigAddonsJson = addonsTsconfigFromAddons(uniqueAddons)
  const previousManaged = input.previousState?.managed ?? {}
  const actions: AddonPlacementAction[] = []
  const nextManaged: Record<string, ManagedAddonEntry> = {}
  const claimedFolders = new Set<string>()

  for (const resolved of uniqueAddons) {
    const folder = resolved.addon.folder
    claimedFolders.add(folder)
    if (input.authoredFolders.has(folder)) {
      continue
    }
    const linkedTarget = input.activeLinks.get(folder)
    if (linkedTarget !== undefined) {
      actions.push({
        kind: 'symlink',
        folder,
        targetDir: linkedTarget,
        packageName: resolved.name,
      })
      nextManaged[folder] = {
        packageName: resolved.name,
        version: resolved.version,
        integrity: resolved.integrity,
        linkedTarget,
      }
      continue
    }
    const previous = previousManaged[folder]
    if (
      previous !== undefined &&
      previous.linkedTarget === undefined &&
      previous.packageName === resolved.name &&
      previous.version === resolved.version &&
      previous.integrity === resolved.integrity
    ) {
      actions.push({
        kind: 'skip',
        folder,
        packageName: resolved.name,
        version: resolved.version,
      })
    } else {
      actions.push({
        kind: 'copy',
        folder,
        sourceDir: resolve(resolved.packageDir, resolved.addon.source),
        packageName: resolved.name,
        version: resolved.version,
        integrity: resolved.integrity,
      })
    }
    nextManaged[folder] = {
      packageName: resolved.name,
      version: resolved.version,
      integrity: resolved.integrity,
    }
  }

  for (const [folder, targetDir] of [...input.activeLinks.entries()].sort(([left], [right]) =>
    compare(left, right),
  )) {
    if (claimedFolders.has(folder) || input.authoredFolders.has(folder)) continue
    actions.push({ kind: 'symlink', folder, targetDir, packageName: folder })
    nextManaged[folder] = {
      packageName: folder,
      version: '0.0.0-linked',
      integrity: `linked:${targetDir}`,
      linkedTarget: targetDir,
    }
  }

  for (const folder of Object.keys(previousManaged).sort(compare)) {
    if (
      !claimedFolders.has(folder) &&
      !input.activeLinks.has(folder) &&
      !input.authoredFolders.has(folder)
    ) {
      actions.push({ kind: 'remove', folder })
    }
  }

  if (input.checkOnly) {
    for (const [folder, targetDir] of [...input.activeLinks.entries()].sort(([left], [right]) =>
      compare(left, right),
    )) {
      problems.push(
        `${folder} has an active local link to ${targetDir}; run stellar-build addons unlink --all`,
      )
    }
    for (const action of actions) {
      if (action.kind === 'copy') {
        problems.push(
          `${action.folder} (${action.packageName}@${action.version}) is out of date on disk; run stellar-build addons sync`,
        )
      } else if (action.kind === 'remove') {
        problems.push(
          `${action.folder} is still on disk after uninstall; run stellar-build addons sync`,
        )
      }
    }
    if (
      input.projectGodotText !== null &&
      nextProjectGodotText !== null &&
      input.projectGodotText !== nextProjectGodotText
    ) {
      problems.push('project.godot differs from installed addons; run stellar-build addons sync')
    }
  }

  const orderedManaged: Record<string, ManagedAddonEntry> = {}
  for (const folder of Object.keys(nextManaged).sort(compare)) {
    const entry = nextManaged[folder]
    if (entry !== undefined) orderedManaged[folder] = entry
  }

  return {
    actions,
    nextProjectGodotText,
    tsconfigAddonsJson,
    nextStateJson: `${JSON.stringify({ managed: orderedManaged }, null, 2)}\n`,
    problems,
  }
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
