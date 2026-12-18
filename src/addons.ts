export {
  addonsLinkCommand,
  addonsPackCommand,
  addonsSyncCommand,
  addonsUnlinkCommand,
} from './addons/commands.ts'
export {
  BUILTIN_ADDON_EXCLUDE_PATTERNS,
  computeAddonSourceIntegrity,
  installedAddonsFromDependencyGraph,
  isExcludedAddonFilePath,
  type ResolvedAddonPackage,
} from './addons/dependency-graph.ts'
export {
  ADDON_FOLDER_PATTERN,
  type AddonLinksFile,
  AddonLinksFileSchema,
  type AddonSyncState,
  AddonSyncStateSchema,
  addonsLinksPath,
  addonsStatePath,
  emptyAddonLinksFile,
  emptyAddonSyncState,
  type GodotAddon,
  GodotAddonSchema,
  type ManagedAddonEntry,
  ManagedAddonEntrySchema,
  type PackageManifest,
  PackageManifestSchema,
  tsconfigAddonsPath,
} from './addons/manifest.ts'
export { planAddonPack } from './addons/plan-pack.ts'
export {
  type AddonPlacementAction,
  type AddonSyncPlan,
  planAddonSync,
} from './addons/plan-sync.ts'
export { addonImportsProblems, updatedProjectGodotFromAddons } from './addons/project-godot.ts'
export { addonsTsconfigFromAddons } from './addons/tsconfig-addons.ts'
export {
  gitLfsPointerPathsFromTree,
  missingGdextensionFilesFromTree,
} from './release/plan-release.ts'
export { GIT_LFS_POINTER_PREFIX, isGitLfsPointerBytes } from './sha256-file.ts'
