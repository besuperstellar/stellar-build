import { join } from 'node:path'
import { z } from 'zod'
import { Sha256Schema } from '../pinned-files/lock.ts'
import { STATE_FOLDER } from '../pinned-files/state.ts'

export const AssetsLockSchema = z
  .strictObject({
    $schema: z.string().optional(),
    store: z.string().regex(/^(?:s3|https):\/\/.+/),
    patterns: z.array(z.string().min(1)).min(1).readonly(),
    files: z.record(
      z.string().min(1),
      z.strictObject({
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        size: z.number().int().nonnegative(),
      }),
    ),
  })
  .meta({
    title: 'assets.lock.json',
    description:
      'Content-addressed binary asset lock file, materialized by stellar-build addons sync and stellar-build assets pull.',
  })
export type AssetsLock = z.infer<typeof AssetsLockSchema>

export const AssetsSyncStateSchema = z.strictObject({
  files: z.record(z.string().min(1), Sha256Schema),
})
export type AssetsSyncState = z.infer<typeof AssetsSyncStateSchema>

export type CasStore =
  | { kind: 's3'; bucket: string; prefix: string; baseUri: string }
  | { kind: 'https'; originUrl: string; baseUri: string }

export function assetsStatePath(root: string): string {
  return join(root, STATE_FOLDER, 'assets-state.json')
}

export function emptyAssetsSyncState(): AssetsSyncState {
  return { files: {} }
}

/** Parses `store` (`s3://<bucket>[/<prefix>]` or `https://<host>[/<prefix>]`). */
export function parseCasStore(store: string): CasStore | { problem: string } {
  const trimmed = store.replace(/\/+$/, '')
  if (trimmed.startsWith('s3://')) {
    const rest = trimmed.slice('s3://'.length)
    const slash = rest.indexOf('/')
    const bucket = slash === -1 ? rest : rest.slice(0, slash)
    const prefix = slash === -1 ? '' : rest.slice(slash + 1).replace(/^\/+|\/+$/g, '')
    if (bucket === '') return { problem: `${store}: s3:// store lacks a bucket name` }
    return { kind: 's3', bucket, prefix, baseUri: trimmed }
  }
  if (trimmed.startsWith('https://')) {
    if (!URL.canParse(trimmed)) return { problem: `${store}: invalid https:// URL` }
    return { kind: 'https', originUrl: trimmed, baseUri: trimmed }
  }
  return { problem: `${store}: store must start with s3:// or https://` }
}

/** Returns `<prefix>/<sha256[0..2]>/<sha256>`, or `<sha256[0..2]>/<sha256>` when `prefix` is empty. */
export function casObjectKeyFromSha256(prefix: string, sha256: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '')
  const sharded = `${sha256.slice(0, 2)}/${sha256}`
  return cleanPrefix === '' ? sharded : `${cleanPrefix}/${sharded}`
}

/** Returns `<store>/<sha256[0..2]>/<sha256>` without duplicate slashes. */
export function casObjectUriFromStore(store: string, sha256: string): string {
  const trimmed = store.replace(/\/+$/, '')
  return `${trimmed}/${sha256.slice(0, 2)}/${sha256}`
}
