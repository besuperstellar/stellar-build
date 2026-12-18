import { join } from 'node:path'
import { z } from 'zod'
import { STATE_FOLDER } from '../pinned-files/state.ts'

export const ADDON_FOLDER_PATTERN = /^addons\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/

export const GodotAddonSchema = z
  .strictObject({
    folder: z.string().regex(ADDON_FOLDER_PATTERN),
    source: z.string().min(1),
    gdextension: z.string().min(1).optional(),
    editorPlugins: z.array(z.string().startsWith('res://addons/')).readonly().optional(),
    evaluateAtStart: z.array(z.string().startsWith('res://addons/')).readonly().optional(),
    exclude: z.array(z.string().min(1)).readonly().optional(),
    imports: z.record(z.string().min(1), z.string().startsWith('res://addons/')).optional(),
    types: z
      .strictObject({
        godot: z.string().min(1).optional(),
        godotEditor: z.string().min(1).optional(),
        godotWorker: z.string().min(1).optional(),
      })
      .optional(),
  })
  .meta({
    title: 'godotAddon',
    description: 'Godot addon declaration in package.json, synced by stellar-build addons sync.',
  })
export type GodotAddon = z.infer<typeof GodotAddonSchema>

/** Validates the `package.json` fields read during dependency resolution and addon packing. */
export const PackageManifestSchema = z.object({
  name: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  files: z.array(z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  godotAddon: z.unknown().optional(),
})
export type PackageManifest = z.infer<typeof PackageManifestSchema>

export const ManagedAddonEntrySchema = z.strictObject({
  packageName: z.string().min(1),
  version: z.string().min(1),
  integrity: z.string().min(1),
  linkedTarget: z.string().min(1).optional(),
})
export type ManagedAddonEntry = z.infer<typeof ManagedAddonEntrySchema>

export const AddonSyncStateSchema = z.strictObject({
  managed: z.record(z.string().regex(ADDON_FOLDER_PATTERN), ManagedAddonEntrySchema),
})
export type AddonSyncState = z.infer<typeof AddonSyncStateSchema>

export const AddonLinksFileSchema = z.strictObject({
  links: z.record(z.string().regex(ADDON_FOLDER_PATTERN), z.string().min(1)),
})
export type AddonLinksFile = z.infer<typeof AddonLinksFileSchema>

export function addonsStatePath(root: string): string {
  return join(root, STATE_FOLDER, 'addons-state.json')
}

export function addonsLinksPath(root: string): string {
  return join(root, STATE_FOLDER, 'addons-links.json')
}

export function tsconfigAddonsPath(root: string): string {
  return join(root, STATE_FOLDER, 'tsconfig.addons.json')
}

export function emptyAddonSyncState(): AddonSyncState {
  return { managed: {} }
}

export function emptyAddonLinksFile(): AddonLinksFile {
  return { links: {} }
}
