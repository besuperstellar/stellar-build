import { randomUUID } from 'node:crypto'
import { constants, type Dirent } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { CommandContext, CommandResult } from '../command.ts'
import { parseCommandArgs, usageProblem } from '../command.ts'
import { describeError, isErrorCode } from '../errors.ts'
import {
  type CacheFolders,
  cacheFolders,
  downloadIntoCache,
  readCacheContents,
  withHashLock,
} from '../pinned-files/cache.ts'
import { type Sha256, Sha256Schema } from '../pinned-files/lock.ts'
import { ensureStateFolder, readStateFile, writeJsonFile } from '../pinned-files/state.ts'
import { type AwsSettings, CACHE_CONTROL, listKeys, runAws } from '../publish/aws.ts'
import { inspectFileHashAndLfs, sha256File } from '../sha256-file.ts'
import {
  type AssetsLock,
  AssetsLockSchema,
  AssetsSyncStateSchema,
  assetsStatePath,
  type CasStore,
  casObjectKeyFromSha256,
  casObjectUriFromStore,
  emptyAssetsSyncState,
  parseCasStore,
} from './manifest.ts'
import { matchesGlobPatterns, sourceFileFromImportText } from './patterns.ts'
import {
  type AssetBlobDownload,
  type DiscoveredAssetManifest,
  type KnownManifestRoot,
  planAssetsCheck,
  planAssetsPush,
  planAssetsVivification,
} from './plan-assets.ts'

const ASSETS_PUSH_USAGE = `Usage: stellar-build assets push [--manifest <path>] [--profile <profile>] [--region <region>]
                                 [--dry-run]

Hashes binary files matching patterns in assets.lock.json, uploads new SHA-256 blobs to its s3://
store, and updates assets.lock.json.
  --manifest <path>   path to assets.lock.json (defaults to authored manifests in this repository)
  --profile, --region passed to aws; without them aws uses its environment
  --dry-run           prints planned uploads and changes nothing`

const ASSETS_PULL_USAGE = `Usage: stellar-build assets pull [--manifest <path>] [--profile <profile>] [--region <region>]

Materializes binary files locked in assets.lock.json through the shared stellar-build cache using
copy-on-write clones where supported, while preserving unsaved local edits in authored folders.
  --manifest <path>   path to assets.lock.json (defaults to known manifests in this repository)
  --profile, --region passed to aws for s3:// stores; without them aws uses its environment`

const ASSETS_CHECK_USAGE = `Usage: stellar-build assets check [--manifest <path>] [--profile <profile>] [--region <region>]

Checks that every binary file on disk and every .import source_file matching patterns is locked in
assets.lock.json, and that every locked SHA-256 exists in the remote CAS store.
  --manifest <path>   path to assets.lock.json (defaults to known manifests in this repository)
  --profile, --region passed to aws for s3:// stores; without them aws uses its environment`

/** Copies `sourcePath` to `destinationPath`, preferring `COPYFILE_FICLONE` copy-on-write clones. */
export async function copyFileCloned(
  sourcePath: string,
  destinationPath: string,
  preserveExecutable = false,
): Promise<void> {
  await mkdir(dirname(destinationPath), { recursive: true })
  try {
    await copyFile(sourcePath, destinationPath, constants.COPYFILE_FICLONE)
  } catch (error) {
    const unsupported = ['ENOTSUP', 'EXDEV', 'EINVAL', 'ENOSYS', 'EOPNOTSUPP'].some(code =>
      isErrorCode(error, code),
    )
    if (!unsupported) throw error
    await copyFile(sourcePath, destinationPath)
  }
  if (preserveExecutable) {
    const sourceMode = (await stat(sourcePath)).mode
    if ((sourceMode & 0o111) !== 0) {
      await chmod(destinationPath, 0o755)
    }
  }
}

/** Runs `worker` over `items` with at most `concurrency` active promises at once. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runWorker = async (): Promise<void> => {
    for (;;) {
      const current = nextIndex
      nextIndex += 1
      if (current >= items.length) return
      const item = items[current]
      if (item !== undefined) {
        results[current] = await worker(item)
      }
    }
  }
  const count = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(Array.from({ length: count }, () => runWorker()))
  return results
}

/**
 * Reads `assets.lock.json` manifests from `knownRoots` and materializes or checks the locked
 * blobs through `cache`.
 */
export async function vivifyProjectAssets(options: {
  rootDir: string
  knownRoots: readonly KnownManifestRoot[]
  cache: CacheFolders
  awsSettings: AwsSettings
  checkOnly: boolean
}): Promise<{ problems: string[]; output: string[]; materializedCount: number }> {
  const { rootDir, knownRoots, cache, awsSettings, checkOnly } = options
  const output: string[] = []
  const problems: string[] = []
  const manifests: DiscoveredAssetManifest[] = []

  for (const candidate of knownRoots) {
    const manifestPath =
      candidate.folder === ''
        ? join(rootDir, 'assets.lock.json')
        : join(rootDir, candidate.folder, 'assets.lock.json')
    if (!(await fileExists(manifestPath))) continue
    const parsed = await readAssetsLockFile(manifestPath)
    if ('problem' in parsed) {
      problems.push(parsed.problem)
      continue
    }
    manifests.push({
      folder: candidate.folder,
      isAuthored: candidate.isAuthored,
      lock: parsed.lock,
    })
  }
  if (problems.length > 0) return { problems, output, materializedCount: 0 }

  const stateFile = await readStateFile(
    assetsStatePath(rootDir),
    AssetsSyncStateSchema,
    emptyAssetsSyncState(),
  )
  if (stateFile.warning !== null) output.push(`warning: ${stateFile.warning}`)
  const hasPreviousState = Object.keys(stateFile.value.files).length > 0
  if (manifests.length === 0 && !hasPreviousState) {
    return { problems: [], output, materializedCount: 0 }
  }

  const candidateRepoPaths = new Set<string>(Object.keys(stateFile.value.files))
  for (const manifest of manifests) {
    for (const relPath of Object.keys(manifest.lock.files)) {
      candidateRepoPaths.add(manifest.folder === '' ? relPath : `${manifest.folder}/${relPath}`)
    }
  }

  const diskHashes = new Map<string, string>()
  for (const repoPath of candidateRepoPaths) {
    const absolutePath = join(rootDir, repoPath)
    if (await regularFileExists(absolutePath)) {
      diskHashes.set(repoPath, await sha256File(absolutePath))
    }
  }

  const cacheContents = await readCacheContents(cache)
  const plan = planAssetsVivification({
    manifests,
    cachedHashes: cacheContents.files,
    diskHashes,
    previousState: stateFile.value,
    checkOnly,
  })
  if (plan.problems.length > 0 || checkOnly) {
    return { problems: [...plan.problems], output, materializedCount: 0 }
  }

  if (plan.downloads.length > 0) {
    const downloadProblems = (
      await mapConcurrent(plan.downloads, 8, blob =>
        downloadCasBlobIntoCache(cache, blob, awsSettings),
      )
    ).filter((problem): problem is string => problem !== null)
    if (downloadProblems.length > 0) {
      return { problems: downloadProblems, output, materializedCount: 0 }
    }
  }

  let materializedCount = 0
  for (const action of plan.actions) {
    const targetPath = join(rootDir, action.repoPath)
    if (action.kind === 'copy-from-cache') {
      const temporaryPath = join(
        dirname(targetPath),
        `.asset-${action.sha256.slice(0, 12)}-${randomUUID()}.part`,
      )
      await copyFileCloned(join(cache.files, action.sha256), temporaryPath)
      await rename(temporaryPath, targetPath)
      materializedCount += 1
    } else {
      await rm(targetPath, { force: true })
    }
  }

  for (const preserved of plan.preservedLocalPaths) {
    output.push(
      `preserved local edit at ${preserved}; run stellar-build assets push to update assets.lock.json`,
    )
  }

  await ensureStateFolder(rootDir)
  await writeJsonFile(assetsStatePath(rootDir), plan.nextState)
  return { problems: [], output, materializedCount }
}

export async function assetsPushCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, ASSETS_PUSH_USAGE, {
    manifest: { type: 'string' },
    profile: { type: 'string' },
    region: { type: 'string' },
    'dry-run': { type: 'boolean' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [ASSETS_PUSH_USAGE], usageError: false }
  if (positionals.length > 0) {
    return usageProblem(
      `assets push takes no positionals: ${positionals.join(' ')}`,
      ASSETS_PUSH_USAGE,
    )
  }

  const resolvedManifests = await resolveCommandManifests(context.cwd, values.manifest, true)
  if ('result' in resolvedManifests) return resolvedManifests.result

  const awsSettings: AwsSettings = {
    profile: values.profile ?? null,
    region: values.region ?? null,
    env: context.env,
  }
  const cache = cacheFolders(context.env, context.homeDirectory)
  const output: string[] = []
  const problems: string[] = []

  for (const entry of resolvedManifests.manifests) {
    const read = await readAssetsLockFile(entry.manifestPath)
    if ('problem' in read) {
      problems.push(read.problem)
      continue
    }
    const store = parseCasStore(read.lock.store)
    if ('problem' in store) {
      problems.push(`${entry.manifestPath}: ${store.problem}`)
      continue
    }
    if (store.kind !== 's3') {
      problems.push(
        `${entry.manifestPath}: assets push requires an s3:// store, got ${read.lock.store}`,
      )
      continue
    }
    const existingResult = await readExistingCasHashes(store, read.lock, awsSettings)
    if ('problem' in existingResult) {
      return { problems: [existingResult.problem], output, usageError: true }
    }
    const scanned = await scanManifestDirectory(dirname(entry.manifestPath), read.lock.patterns)
    const plan = planAssetsPush({
      lock: read.lock,
      manifestFolder: entry.folder,
      matchedFiles: scanned.matchedFiles,
      importSources: scanned.importSources,
      existingCasHashes: existingResult.hashes,
    })
    if (plan.problems.length > 0) {
      problems.push(...plan.problems.map(problem => `${entry.label}: ${problem}`))
      continue
    }

    output.push(
      `${entry.label}: ${Object.keys(plan.nextLock.files).length} locked files (${plan.unchangedHashes.length} cached in CAS, ${plan.uploads.length} to upload)`,
    )
    for (const upload of plan.uploads) {
      output.push(`  upload ${upload.sourceRelPath} -> s3://${upload.bucket}/${upload.key}`)
    }
    if (values['dry-run'] === true) {
      output.push('--dry-run: uploaded nothing and left assets.lock.json unchanged')
      continue
    }

    const uploadProblems = (
      await mapConcurrent(plan.uploads, 4, async item => {
        const sourcePath = join(dirname(entry.manifestPath), item.sourceRelPath)
        const ran = await runAws(
          [
            's3',
            'cp',
            sourcePath,
            `s3://${item.bucket}/${item.key}`,
            '--cache-control',
            CACHE_CONTROL,
            '--content-type',
            'application/octet-stream',
            '--only-show-errors',
          ],
          awsSettings,
        )
        if ('problem' in ran) return ran.problem
        await seedLocalCacheFromSource(cache, item.sha256, sourcePath)
        return null
      })
    ).filter((problem): problem is string => problem !== null)
    if (uploadProblems.length > 0) {
      problems.push(...uploadProblems)
      continue
    }

    const temporaryLock = `${entry.manifestPath}.${randomUUID()}.part`
    await mkdir(dirname(entry.manifestPath), { recursive: true })
    await rename(await writeTextTemp(temporaryLock, plan.nextLockJson), entry.manifestPath)

    // Update `.stellar-build/assets-state.json` so subsequent revision switches recognize these hashes.
    const stateFile = await readStateFile(
      assetsStatePath(context.cwd),
      AssetsSyncStateSchema,
      emptyAssetsSyncState(),
    )
    const nextStateFiles = { ...stateFile.value.files }
    for (const [relPath, locked] of Object.entries(plan.nextLock.files)) {
      const repoPath = entry.folder === '' ? relPath : `${entry.folder}/${relPath}`
      if (scanned.matchedFiles.has(relPath)) {
        nextStateFiles[repoPath] = Sha256Schema.parse(locked.sha256)
      }
    }
    await ensureStateFolder(context.cwd)
    await writeJsonFile(assetsStatePath(context.cwd), { files: nextStateFiles })
  }

  return { problems, output, usageError: false }
}

export async function assetsPullCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, ASSETS_PULL_USAGE, {
    manifest: { type: 'string' },
    profile: { type: 'string' },
    region: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [ASSETS_PULL_USAGE], usageError: false }
  if (positionals.length > 0) {
    return usageProblem(
      `assets pull takes no positionals: ${positionals.join(' ')}`,
      ASSETS_PULL_USAGE,
    )
  }

  const resolvedManifests = await resolveCommandManifests(context.cwd, values.manifest, false)
  if ('result' in resolvedManifests) return resolvedManifests.result

  const outcome = await vivifyProjectAssets({
    rootDir: context.cwd,
    knownRoots: resolvedManifests.manifests.map(item => ({
      folder: item.folder,
      isAuthored: item.isAuthored,
    })),
    cache: cacheFolders(context.env, context.homeDirectory),
    awsSettings: {
      profile: values.profile ?? null,
      region: values.region ?? null,
      env: context.env,
    },
    checkOnly: false,
  })
  const summary =
    outcome.problems.length === 0 ? [`materialized ${outcome.materializedCount} asset files`] : []
  return {
    problems: outcome.problems,
    output: [...outcome.output, ...summary],
    usageError: false,
  }
}

export async function assetsCheckCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, ASSETS_CHECK_USAGE, {
    manifest: { type: 'string' },
    profile: { type: 'string' },
    region: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [ASSETS_CHECK_USAGE], usageError: false }
  if (positionals.length > 0) {
    return usageProblem(
      `assets check takes no positionals: ${positionals.join(' ')}`,
      ASSETS_CHECK_USAGE,
    )
  }

  const resolvedManifests = await resolveCommandManifests(context.cwd, values.manifest, false)
  if ('result' in resolvedManifests) return resolvedManifests.result

  const awsSettings: AwsSettings = {
    profile: values.profile ?? null,
    region: values.region ?? null,
    env: context.env,
  }
  const problems: string[] = []
  const output: string[] = []

  for (const entry of resolvedManifests.manifests) {
    const read = await readAssetsLockFile(entry.manifestPath)
    if ('problem' in read) {
      problems.push(read.problem)
      continue
    }
    const store = parseCasStore(read.lock.store)
    if ('problem' in store) {
      problems.push(`${entry.label}: ${store.problem}`)
      continue
    }
    const existingResult = await readExistingCasHashes(store, read.lock, awsSettings)
    if ('problem' in existingResult) {
      return { problems: [existingResult.problem], output, usageError: true }
    }
    const scanned = await scanManifestDirectory(dirname(entry.manifestPath), read.lock.patterns)
    const checked = planAssetsCheck({
      lock: read.lock,
      manifestFolder: entry.folder,
      matchedFiles: scanned.matchedFiles,
      importSources: scanned.importSources,
      existingCasHashes: existingResult.hashes,
    })
    if (checked.problems.length > 0) {
      problems.push(...checked.problems.map(problem => `${entry.label}: ${problem}`))
    } else {
      output.push(
        `${entry.label}: ${checked.checkedFiles} locked files (${checked.checkedBlobs} blobs) verified in ${read.lock.store}`,
      )
    }
  }

  return { problems, output, usageError: false }
}

async function downloadCasBlobIntoCache(
  cache: CacheFolders,
  blob: AssetBlobDownload,
  awsSettings: AwsSettings,
): Promise<string | null> {
  const store = parseCasStore(blob.store)
  if ('problem' in store) return store.problem
  if (store.kind === 'https') {
    return downloadIntoCache(
      cache,
      { url: casObjectUriFromStore(blob.store, blob.sha256), headers: {} },
      { sha256: blob.sha256, sizeInBytes: blob.size },
    )
  }
  const key = casObjectKeyFromSha256(store.prefix, blob.sha256)
  const s3Uri = `s3://${store.bucket}/${key}`
  const problem = await withHashLock(cache, blob.sha256, async () => {
    const target = join(cache.files, blob.sha256)
    const partPath = `${target}.${randomUUID()}.part`
    const ran = await runAws(['s3', 'cp', s3Uri, partPath, '--only-show-errors'], awsSettings)
    if ('problem' in ran) {
      await rm(partPath, { force: true })
      return `${s3Uri}: ${ran.problem}`
    }
    const actualSize = (await stat(partPath)).size
    const actualSha = await sha256File(partPath)
    if (actualSize !== blob.size || actualSha !== blob.sha256) {
      await rm(partPath, { force: true })
      return `${s3Uri}: got ${actualSize} bytes with SHA-256 ${actualSha}, expected ${blob.size} bytes with SHA-256 ${blob.sha256}`
    }
    await rename(partPath, target)
    return null
  })
  return problem ?? null
}

async function seedLocalCacheFromSource(
  cache: CacheFolders,
  sha256: Sha256,
  sourcePath: string,
): Promise<void> {
  await withHashLock(cache, sha256, async () => {
    const target = join(cache.files, sha256)
    const partPath = `${target}.${randomUUID()}.seed`
    await copyFileCloned(sourcePath, partPath)
    await rename(partPath, target)
  })
}

async function readExistingCasHashes(
  store: CasStore,
  lock: AssetsLock,
  awsSettings: AwsSettings,
): Promise<{ hashes: Set<string> } | { problem: string }> {
  if (store.kind === 's3') {
    const listPrefix = store.prefix === '' ? '' : `${store.prefix}/`
    const listed = await listKeys(store.bucket, listPrefix, awsSettings)
    if ('problem' in listed) return listed
    const hashes = new Set<string>()
    for (const key of listed) {
      const relativeKey = listPrefix === '' ? key : key.slice(listPrefix.length)
      const match = /^[0-9a-f]{2}\/([0-9a-f]{64})$/.exec(relativeKey)
      if (match?.[1] !== undefined && match[1].slice(0, 2) === relativeKey.slice(0, 2)) {
        hashes.add(match[1])
      }
    }
    return { hashes }
  }

  const candidateHashes = [...new Set(Object.values(lock.files).map(entry => entry.sha256))]
  const hashes = new Set<string>()
  const errors: string[] = []
  await mapConcurrent(candidateHashes, 8, async sha256 => {
    const url = casObjectUriFromStore(store.baseUri, sha256)
    try {
      let response = await fetch(url, {
        method: 'HEAD',
        headers: { 'User-Agent': 'stellar-build' },
      })
      if (response.status === 405) {
        await response.body?.cancel()
        response = await fetch(url, { headers: { 'User-Agent': 'stellar-build' } })
      }
      await response.body?.cancel()
      if (response.ok) hashes.add(sha256)
    } catch (error) {
      errors.push(`${url}: ${describeError(error)}`)
    }
  })
  if (errors[0] !== undefined) return { problem: errors[0] }
  return { hashes }
}

async function scanManifestDirectory(
  manifestDir: string,
  patterns: readonly string[],
): Promise<{
  matchedFiles: Map<string, { sha256: string; size: number; isLfsPointer: boolean }>
  importSources: Map<string, string>
}> {
  const matchedFiles = new Map<string, { sha256: string; size: number; isLfsPointer: boolean }>()
  const importSources = new Map<string, string>()

  const walk = async (folder: string): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(folder, { withFileTypes: true })
    } catch (error) {
      if (isErrorCode(error, 'ENOENT')) return
      throw error
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const fullPath = join(folder, entry.name)
      const relPath = relative(manifestDir, fullPath).split(sep).join('/')
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.import')) {
          const sourceRes = sourceFileFromImportText(await readFile(fullPath, 'utf8'))
          if (sourceRes !== null) importSources.set(relPath, sourceRes)
        }
        if (relPath !== 'assets.lock.json' && matchesGlobPatterns(relPath, patterns)) {
          const inspected = await inspectFileHashAndLfs(fullPath)
          matchedFiles.set(relPath, inspected)
        }
      }
    }
  }
  await walk(manifestDir)
  return { matchedFiles, importSources }
}

type ResolvedManifestTarget = {
  manifestPath: string
  folder: string
  label: string
  isAuthored: boolean
}

async function resolveCommandManifests(
  rootDir: string,
  explicitManifest: string | undefined,
  authoredOnly: boolean,
): Promise<{ manifests: ResolvedManifestTarget[] } | { result: CommandResult }> {
  if (explicitManifest !== undefined) {
    const manifestPath = resolve(rootDir, explicitManifest)
    if (!(await fileExists(manifestPath))) {
      return {
        result: {
          problems: [`${explicitManifest} doesn't exist`],
          output: [],
          usageError: true,
        },
      }
    }
    const relFolder = relative(rootDir, dirname(manifestPath)).split(sep).join('/')
    const folder = relFolder.startsWith('..') ? '' : relFolder
    return {
      manifests: [
        {
          manifestPath,
          folder,
          label: relative(rootDir, manifestPath).split(sep).join('/') || 'assets.lock.json',
          isAuthored: true,
        },
      ],
    }
  }

  const discovered: ResolvedManifestTarget[] = []
  const rootLock = join(rootDir, 'assets.lock.json')
  if (await fileExists(rootLock)) {
    discovered.push({
      manifestPath: rootLock,
      folder: '',
      label: 'assets.lock.json',
      isAuthored: true,
    })
  }

  const addonsDir = join(rootDir, 'addons')
  if (await directoryExists(addonsDir)) {
    const walkAddons = async (folder: string): Promise<void> => {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue
        const full = join(folder, entry.name)
        const info = await lstat(full).catch(() => null)
        if (info === null) continue
        if (authoredOnly && info.isSymbolicLink()) continue
        const isDir = info.isDirectory() || (info.isSymbolicLink() && (await directoryExists(full)))
        if (!isDir) continue
        const candidateLock = join(full, 'assets.lock.json')
        const relFolder = relative(rootDir, full).split(sep).join('/')
        if (await fileExists(candidateLock)) {
          discovered.push({
            manifestPath: candidateLock,
            folder: relFolder,
            label: `${relFolder}/assets.lock.json`,
            isAuthored: !info.isSymbolicLink(),
          })
        } else {
          await walkAddons(full)
        }
      }
    }
    await walkAddons(addonsDir)
  }

  if (discovered.length === 0) {
    return {
      result: {
        problems: ['no assets.lock.json found; pass --manifest <path>'],
        output: [],
        usageError: true,
      },
    }
  }
  discovered.sort((left, right) =>
    left.folder < right.folder ? -1 : left.folder > right.folder ? 1 : 0,
  )
  return { manifests: discovered }
}

export async function readAssetsLockFile(
  manifestPath: string,
): Promise<{ lock: AssetsLock } | { problem: string }> {
  let text: string
  try {
    text = await readFile(manifestPath, 'utf8')
  } catch (error) {
    return { problem: `${manifestPath}: ${describeError(error)}` }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { problem: `${manifestPath}: invalid JSON: ${describeError(error)}` }
  }
  const parsed = AssetsLockSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      problem: `${manifestPath}: ${parsed.error.issues.map(issue => `${issue.path.join('.') || 'assets.lock.json'}: ${issue.message}`).join('; ')}`,
    }
  }
  return { lock: parsed.data }
}

async function writeTextTemp(temporaryPath: string, text: string): Promise<string> {
  const { writeFile } = await import('node:fs/promises')
  await writeFile(temporaryPath, text)
  return temporaryPath
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function regularFileExists(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile()
  } catch {
    return false
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}
