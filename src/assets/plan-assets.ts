import { NORMALIZED_RELATIVE_PATH, type Sha256, Sha256Schema } from '../pinned-files/lock.ts'
import {
  type AssetsLock,
  type AssetsSyncState,
  casObjectKeyFromSha256,
  casObjectUriFromStore,
  parseCasStore,
} from './manifest.ts'
import { matchesGlobPatterns } from './patterns.ts'

export type KnownManifestRoot = {
  /** Names the manifest folder relative to the project root, or `""` for root `assets.lock.json`. */
  folder: string
  /** Protects unsaved local edits in this folder instead of overwriting modified files. */
  isAuthored: boolean
}

export type DiscoveredAssetManifest = KnownManifestRoot & {
  lock: AssetsLock
}

export type AssetBlobDownload = {
  sha256: Sha256
  size: number
  store: string
}

export type AssetMaterializeAction =
  | { kind: 'copy-from-cache'; repoPath: string; sha256: Sha256; size: number }
  | { kind: 'remove-stale'; repoPath: string }

export type AssetsVivificationPlan = {
  downloads: readonly AssetBlobDownload[]
  actions: readonly AssetMaterializeAction[]
  unchangedPaths: readonly string[]
  preservedLocalPaths: readonly string[]
  nextState: AssetsSyncState
  problems: readonly string[]
}

export type AssetUploadItem = {
  sha256: Sha256
  size: number
  bucket: string
  key: string
  sourceRelPath: string
}

export type AssetsPushPlan = {
  uploads: readonly AssetUploadItem[]
  unchangedHashes: readonly Sha256[]
  nextLock: AssetsLock
  nextLockJson: string
  problems: readonly string[]
}

export type AssetsCheckPlan = {
  checkedFiles: number
  checkedBlobs: number
  problems: readonly string[]
}

/**
 * Returns deduplicated folders checked for `assets.lock.json`: root `""`, authored addon folders,
 * and resolved `godotAddon` folders. Never enters `node_modules/`.
 */
export function knownAssetManifestFolders(input: {
  resolvedAddonFolders: readonly string[]
  authoredFolders: ReadonlySet<string>
  linkedFolders?: ReadonlySet<string>
}): KnownManifestRoot[] {
  const roots = new Map<string, boolean>()
  roots.set('', true)
  for (const folder of input.authoredFolders) {
    roots.set(folder, true)
  }
  for (const folder of input.resolvedAddonFolders) {
    const isAuthored =
      input.authoredFolders.has(folder) || (input.linkedFolders?.has(folder) ?? false)
    roots.set(folder, (roots.get(folder) ?? false) || isAuthored)
  }
  return [...roots.entries()]
    .sort(([left], [right]) => compare(left, right))
    .map(([folder, isAuthored]) => ({ folder, isAuthored }))
}

/**
 * Plans content-addressed binary vivification across discovered `assets.lock.json` manifests.
 * Deduplicates `(sha256, store, size)` across manifests, skips network downloads for hashes already
 * in `~/.cache/stellar-build/files/<sha256>`, swaps unmodified files across `jj` revisions, and
 * preserves locally edited files in authored folders.
 */
export function planAssetsVivification(input: {
  manifests: readonly DiscoveredAssetManifest[]
  cachedHashes: ReadonlySet<string>
  diskHashes: ReadonlyMap<string, string>
  previousState: AssetsSyncState | null
  checkOnly?: boolean
}): AssetsVivificationPlan {
  const problems: string[] = []
  const downloadsByHash = new Map<Sha256, AssetBlobDownload>()
  const actions: AssetMaterializeAction[] = []
  const unchangedPaths: string[] = []
  const preservedLocalPaths: string[] = []
  const nextStateFiles: Record<string, Sha256> = {}
  const targetByRepoPath = new Map<
    string,
    { sha256: Sha256; size: number; store: string; isAuthored: boolean }
  >()

  const orderedManifests = [...input.manifests].sort((left, right) =>
    compare(left.folder, right.folder),
  )
  for (const manifest of orderedManifests) {
    const parsedStore = parseCasStore(manifest.lock.store)
    if ('problem' in parsedStore) {
      problems.push(`${manifestLabel(manifest.folder)}: ${parsedStore.problem}`)
      continue
    }
    for (const [relPath, entry] of Object.entries(manifest.lock.files).sort(([left], [right]) =>
      compare(left, right),
    )) {
      if (!NORMALIZED_RELATIVE_PATH.test(relPath)) {
        problems.push(`${manifestLabel(manifest.folder)}: invalid relative path "${relPath}"`)
        continue
      }
      const repoPath = manifest.folder === '' ? relPath : `${manifest.folder}/${relPath}`
      const sha256 = Sha256Schema.parse(entry.sha256)
      const existingTarget = targetByRepoPath.get(repoPath)
      if (existingTarget !== undefined) {
        if (existingTarget.sha256 !== sha256 || existingTarget.size !== entry.size) {
          problems.push(`${repoPath} is locked with conflicting hashes across manifests`)
        }
        continue
      }
      targetByRepoPath.set(repoPath, {
        sha256,
        size: entry.size,
        store: manifest.lock.store,
        isAuthored: manifest.isAuthored,
      })
    }
  }

  const ensureBlobAvailable = (sha256: Sha256, size: number, store: string): void => {
    if (input.cachedHashes.has(sha256)) return
    const existing = downloadsByHash.get(sha256)
    if (existing !== undefined) {
      if (existing.size !== size) {
        problems.push(
          `SHA-256 ${sha256} is declared with conflicting sizes (${existing.size} vs ${size})`,
        )
      }
      return
    }
    downloadsByHash.set(sha256, { sha256, size, store })
  }

  for (const [repoPath, target] of [...targetByRepoPath.entries()].sort(([left], [right]) =>
    compare(left, right),
  )) {
    const diskSha = input.diskHashes.get(repoPath)
    const stateSha = input.previousState?.files[repoPath]
    if (diskSha === target.sha256) {
      unchangedPaths.push(repoPath)
      nextStateFiles[repoPath] = target.sha256
      continue
    }
    if (diskSha !== undefined && diskSha !== stateSha && target.isAuthored) {
      preservedLocalPaths.push(repoPath)
      if (stateSha !== undefined) nextStateFiles[repoPath] = stateSha
      continue
    }
    ensureBlobAvailable(target.sha256, target.size, target.store)
    actions.push({
      kind: 'copy-from-cache',
      repoPath,
      sha256: target.sha256,
      size: target.size,
    })
    nextStateFiles[repoPath] = target.sha256
  }

  for (const [repoPath, previousSha] of Object.entries(input.previousState?.files ?? {}).sort(
    ([left], [right]) => compare(left, right),
  )) {
    if (targetByRepoPath.has(repoPath)) continue
    const diskSha = input.diskHashes.get(repoPath)
    if (diskSha === undefined) continue
    if (diskSha === previousSha) {
      actions.push({ kind: 'remove-stale', repoPath })
    } else {
      preservedLocalPaths.push(repoPath)
      nextStateFiles[repoPath] = previousSha
    }
  }

  if (input.checkOnly === true) {
    for (const action of actions) {
      if (action.kind === 'copy-from-cache') {
        problems.push(
          `${action.repoPath} is missing or out of date with assets.lock.json; run stellar-build addons sync`,
        )
      } else {
        problems.push(`${action.repoPath} is stale on disk; run stellar-build addons sync`)
      }
    }
    for (const preserved of preservedLocalPaths) {
      problems.push(`${preserved} has unsaved local changes; run stellar-build assets push`)
    }
  }

  const orderedStateFiles: Record<string, Sha256> = {}
  for (const repoPath of Object.keys(nextStateFiles).sort(compare)) {
    const sha = nextStateFiles[repoPath]
    if (sha !== undefined) orderedStateFiles[repoPath] = sha
  }

  return {
    downloads: [...downloadsByHash.values()].sort((left, right) =>
      compare(left.sha256, right.sha256),
    ),
    actions,
    unchangedPaths: unchangedPaths.sort(compare),
    preservedLocalPaths: preservedLocalPaths.sort(compare),
    nextState: { files: orderedStateFiles },
    problems,
  }
}

/**
 * Plans uploading new or modified binary assets matching `lock.patterns` to an `s3://` CAS bucket
 * and producing the updated `assets.lock.json`.
 */
export function planAssetsPush(input: {
  lock: AssetsLock
  manifestFolder: string
  matchedFiles: ReadonlyMap<string, { sha256: string; size: number; isLfsPointer?: boolean }>
  importSources: ReadonlyMap<string, string>
  existingCasHashes: ReadonlySet<string>
}): AssetsPushPlan {
  const problems: string[] = []
  const parsedStore = parseCasStore(input.lock.store)
  if ('problem' in parsedStore) {
    problems.push(parsedStore.problem)
  } else if (parsedStore.kind !== 's3') {
    problems.push(`assets push requires an s3:// store, got ${input.lock.store}`)
  }

  const nextFilesMap = new Map<string, { sha256: string; size: number }>()
  for (const [relPath, file] of [...input.matchedFiles.entries()].sort(([left], [right]) =>
    compare(left, right),
  )) {
    if (!NORMALIZED_RELATIVE_PATH.test(relPath)) {
      problems.push(`${relPath}: invalid relative path`)
      continue
    }
    if (file.isLfsPointer === true) {
      problems.push(`${relPath} is a Git LFS pointer, not the binary asset's bytes`)
      continue
    }
    nextFilesMap.set(relPath, { sha256: file.sha256, size: file.size })
  }

  const resPrefix = input.manifestFolder === '' ? 'res://' : `res://${input.manifestFolder}/`
  for (const [importRelPath, sourceResPath] of [...input.importSources.entries()].sort(
    ([left], [right]) => compare(left, right),
  )) {
    if (!sourceResPath.startsWith(resPrefix)) continue
    const sourceRel = sourceResPath.slice(resPrefix.length)
    if (!matchesGlobPatterns(sourceRel, input.lock.patterns)) continue
    if (nextFilesMap.has(sourceRel)) continue
    const previouslyLocked = input.lock.files[sourceRel]
    if (previouslyLocked !== undefined && input.existingCasHashes.has(previouslyLocked.sha256)) {
      nextFilesMap.set(sourceRel, previouslyLocked)
    } else {
      problems.push(
        `${importRelPath} names source_file ${sourceResPath}, which is missing from disk and CAS`,
      )
    }
  }

  const uploadsByHash = new Map<Sha256, AssetUploadItem>()
  const unchangedSet = new Set<Sha256>()
  const s3Store = !('problem' in parsedStore) && parsedStore.kind === 's3' ? parsedStore : null

  const orderedFiles: Record<string, { sha256: string; size: number }> = {}
  for (const [relPath, entry] of [...nextFilesMap.entries()].sort(([left], [right]) =>
    compare(left, right),
  )) {
    orderedFiles[relPath] = { sha256: entry.sha256, size: entry.size }
    const sha256 = Sha256Schema.parse(entry.sha256)
    if (input.existingCasHashes.has(sha256)) {
      unchangedSet.add(sha256)
      continue
    }
    if (uploadsByHash.has(sha256)) continue
    if (!input.matchedFiles.has(relPath)) {
      problems.push(`${relPath} (${sha256}) is missing from both disk and ${input.lock.store}`)
      continue
    }
    if (s3Store !== null) {
      uploadsByHash.set(sha256, {
        sha256,
        size: entry.size,
        bucket: s3Store.bucket,
        key: casObjectKeyFromSha256(s3Store.prefix, sha256),
        sourceRelPath: relPath,
      })
    }
  }

  const nextLock: AssetsLock = {
    ...(input.lock.$schema === undefined ? {} : { $schema: input.lock.$schema }),
    store: input.lock.store,
    patterns: [...input.lock.patterns],
    files: orderedFiles,
  }

  return {
    uploads:
      problems.length > 0
        ? []
        : [...uploadsByHash.values()].sort((left, right) => compare(left.sha256, right.sha256)),
    unchangedHashes: [...unchangedSet].sort(compare),
    nextLock,
    nextLockJson: `${JSON.stringify(nextLock, null, 2)}\n`,
    problems,
  }
}

/**
 * Verifies in CI or locally that every on-disk file and `.import` `source_file` matching
 * `lock.patterns` is recorded in `assets.lock.json` and that every locked hash exists in CAS.
 */
export function planAssetsCheck(input: {
  lock: AssetsLock
  manifestFolder: string
  matchedFiles: ReadonlyMap<string, { sha256: string; size: number; isLfsPointer?: boolean }>
  importSources: ReadonlyMap<string, string>
  existingCasHashes: ReadonlySet<string>
}): AssetsCheckPlan {
  const problems: string[] = []
  const parsedStore = parseCasStore(input.lock.store)
  if ('problem' in parsedStore) {
    problems.push(parsedStore.problem)
  }

  for (const [relPath, file] of [...input.matchedFiles.entries()].sort(([left], [right]) =>
    compare(left, right),
  )) {
    if (file.isLfsPointer === true) {
      problems.push(`${relPath} is a Git LFS pointer, not the binary asset's bytes`)
    }
    const locked = input.lock.files[relPath]
    if (locked === undefined) {
      problems.push(
        `${relPath} matches patterns in assets.lock.json and isn't locked; run stellar-build assets push`,
      )
    } else if (locked.sha256 !== file.sha256 || locked.size !== file.size) {
      problems.push(
        `${relPath} on disk (${file.size} bytes, ${file.sha256}) differs from assets.lock.json (${locked.size} bytes, ${locked.sha256}); run stellar-build assets push`,
      )
    }
  }

  const resPrefix = input.manifestFolder === '' ? 'res://' : `res://${input.manifestFolder}/`
  for (const [importRelPath, sourceResPath] of [...input.importSources.entries()].sort(
    ([left], [right]) => compare(left, right),
  )) {
    if (!sourceResPath.startsWith(resPrefix)) continue
    const sourceRel = sourceResPath.slice(resPrefix.length)
    if (!matchesGlobPatterns(sourceRel, input.lock.patterns)) continue
    if (!(sourceRel in input.lock.files)) {
      problems.push(
        `${importRelPath} names source_file ${sourceResPath}, which matches patterns and isn't in assets.lock.json; run stellar-build assets push`,
      )
    }
  }

  const checkedBlobs = new Set<string>()
  for (const [relPath, locked] of Object.entries(input.lock.files).sort(([left], [right]) =>
    compare(left, right),
  )) {
    if (!NORMALIZED_RELATIVE_PATH.test(relPath)) {
      problems.push(`assets.lock.json files["${relPath}"]: invalid relative path`)
      continue
    }
    checkedBlobs.add(locked.sha256)
    if (!input.existingCasHashes.has(locked.sha256)) {
      problems.push(
        `${relPath} (${locked.sha256}) is missing from CAS at ${casObjectUriFromStore(input.lock.store, locked.sha256)}; run stellar-build assets push`,
      )
    }
  }

  return {
    checkedFiles: Object.keys(input.lock.files).length,
    checkedBlobs: checkedBlobs.size,
    problems,
  }
}

function manifestLabel(folder: string): string {
  return folder === '' ? 'assets.lock.json' : `${folder}/assets.lock.json`
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
