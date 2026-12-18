import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { AssetsLockSchema } from '../assets/manifest.ts'
import { matchesGlobPatterns } from '../assets/patterns.ts'
import { describeError } from '../errors.ts'
import { type GodotAddon, GodotAddonSchema, PackageManifestSchema } from './manifest.ts'

export type ResolvedAddonPackage = {
  name: string
  version: string
  integrity: string
  packageDir: string
  dependencyChain: readonly string[]
  addon: GodotAddon
}

export const BUILTIN_ADDON_EXCLUDE_PATTERNS = [
  '**/node_modules/',
  '**/*.test.ts',
  '**/*.test.ts.uid',
  '**/*.config.ts',
  '**/*.config.ts.uid',
  '**/__fixtures__/',
] as const

/**
 * Determines if `relativePath` (inside `addonFolder`) is excluded from addon staging and packing
 * by the built-in test/config/fixture filters or `extraExcludes`.
 */
export function isExcludedAddonFilePath(
  relativePath: string,
  addonFolder: string,
  extraExcludes: readonly string[] = [],
): boolean {
  const normalized = relativePath.replaceAll('\\', '/').replace(/^\.\//, '')
  if (normalized === '.DS_Store' || normalized.endsWith('/.DS_Store')) return true
  if (matchesGlobPatterns(normalized, BUILTIN_ADDON_EXCLUDE_PATTERNS)) return true
  if (extraExcludes.length === 0) return false
  const projectPath = `${addonFolder}/${normalized}`
  const resPath = `res://${projectPath}`
  const cleanedExcludes = extraExcludes.map(pattern =>
    pattern.startsWith('res://') ? pattern.slice('res://'.length) : pattern,
  )
  return (
    matchesGlobPatterns(normalized, cleanedExcludes) ||
    matchesGlobPatterns(projectPath, cleanedExcludes) ||
    matchesGlobPatterns(resPath, extraExcludes)
  )
}

/**
 * Walks `dependencies` and root `devDependencies` from `<rootDir>/package.json`. Resolves each
 * package's `node_modules` folder directly because `require.resolve` rejects packages that omit
 * `./package.json` from `exports` and pnpm does not hoist transitive packages.
 */
export function installedAddonsFromDependencyGraph(rootDir: string): {
  addons: ResolvedAddonPackage[]
  problems: string[]
} {
  const problems: string[] = []
  let rootRealDir: string
  try {
    rootRealDir = realpathSync(rootDir)
  } catch (error) {
    return { addons: [], problems: [`${rootDir}: ${describeError(error)}`] }
  }
  const rootManifestResult = readPackageManifest(rootRealDir)
  if ('problem' in rootManifestResult) {
    return { addons: [], problems: [rootManifestResult.problem] }
  }
  const rootManifest = rootManifestResult.manifest
  const rootName = rootManifest.name ?? 'root'
  const addons: ResolvedAddonPackage[] = []
  const deduplicatedKeys = new Set<string>()

  const recordAddonIfPresent = (
    pkgRealDir: string,
    manifest: typeof rootManifest,
    chain: readonly string[],
  ): void => {
    if (manifest.godotAddon === undefined) return
    const label = `${manifest.name ?? pkgRealDir}@${manifest.version ?? '0.0.0'}`
    const parsedAddon = GodotAddonSchema.safeParse(manifest.godotAddon)
    if (!parsedAddon.success) {
      problems.push(
        `${label} (${join(pkgRealDir, 'package.json')}): invalid godotAddon: ${parsedAddon.error.issues.map(issue => `${issue.path.join('.') || 'godotAddon'}: ${issue.message}`).join('; ')}`,
      )
      return
    }
    const addon = parsedAddon.data
    const sourceDir = resolve(pkgRealDir, addon.source)
    if (!isInsideOrEqual(sourceDir, pkgRealDir)) {
      problems.push(`${label}: godotAddon.source "${addon.source}" escapes ${pkgRealDir}`)
      return
    }
    if (!isDirectoryOnDisk(sourceDir)) {
      problems.push(`${label}: godotAddon.source "${addon.source}" doesn't exist at ${sourceDir}`)
      return
    }
    const integrity = computeAddonSourceIntegrity(sourceDir, addon)
    const name = manifest.name ?? basename(pkgRealDir)
    const version = manifest.version ?? '0.0.0'
    const dedupeKey = `${name}\0${version}\0${integrity}\0${addon.folder}`
    if (deduplicatedKeys.has(dedupeKey)) return
    deduplicatedKeys.add(dedupeKey)
    addons.push({
      name,
      version,
      integrity,
      packageDir: pkgRealDir,
      dependencyChain: chain,
      addon,
    })
  }

  recordAddonIfPresent(rootRealDir, rootManifest, [rootName])

  type QueueItem = {
    fromRealDir: string
    depName: string
    required: boolean
    parentChain: readonly string[]
  }
  const queue: QueueItem[] = []
  const rootDeps = new Map<string, boolean>()
  for (const name of Object.keys(rootManifest.devDependencies ?? {})) rootDeps.set(name, false)
  for (const name of Object.keys(rootManifest.dependencies ?? {})) rootDeps.set(name, true)
  for (const depName of [...rootDeps.keys()].sort(compare)) {
    queue.push({
      fromRealDir: rootRealDir,
      depName,
      required: rootDeps.get(depName) === true,
      parentChain: [rootName],
    })
  }

  const visitedRealDirs = new Set<string>([rootRealDir])
  for (let index = 0; index < queue.length; index += 1) {
    const item = queue[index]
    if (item === undefined) continue
    const resolvedDir = resolveDependencyPackageDir(item.fromRealDir, rootRealDir, item.depName)
    const chain = [...item.parentChain, item.depName]
    if (resolvedDir === null) {
      if (item.required) {
        problems.push(
          `cannot resolve dependency ${item.depName} (${chain.join(' -> ')}); run pnpm install`,
        )
      }
      continue
    }
    if (visitedRealDirs.has(resolvedDir)) continue
    visitedRealDirs.add(resolvedDir)

    const manifestResult = readPackageManifest(resolvedDir)
    if ('problem' in manifestResult) {
      problems.push(manifestResult.problem)
      continue
    }
    const manifest = manifestResult.manifest
    recordAddonIfPresent(resolvedDir, manifest, chain)

    for (const nextDep of Object.keys(manifest.dependencies ?? {}).sort(compare)) {
      queue.push({
        fromRealDir: resolvedDir,
        depName: nextDep,
        required: true,
        parentChain: chain,
      })
    }
  }

  return { addons, problems }
}

function resolveDependencyPackageDir(
  fromRealDir: string,
  rootRealDir: string,
  depName: string,
): string | null {
  let current = fromRealDir
  for (;;) {
    if (basename(current) !== 'node_modules') {
      const candidateDir = join(current, 'node_modules', depName)
      if (existsSync(join(candidateDir, 'package.json'))) {
        try {
          return realpathSync(candidateDir)
        } catch {
          return candidateDir
        }
      }
    }
    if (current === rootRealDir) break
    const parent = dirname(current)
    if (parent === current) break
    const insideRoot = isInsideOrEqual(parent, rootRealDir)
    const insideNodeModules = current.split(sep).includes('node_modules')
    const workspaceParent =
      existsSync(join(parent, 'pnpm-workspace.yaml')) || existsSync(join(parent, 'package.json'))
    if (!insideRoot && !insideNodeModules && !workspaceParent) break
    current = parent
  }

  const rootCandidate = join(rootRealDir, 'node_modules', depName)
  if (existsSync(join(rootCandidate, 'package.json'))) {
    try {
      return realpathSync(rootCandidate)
    } catch {
      return rootCandidate
    }
  }
  return null
}

function readPackageManifest(
  packageDir: string,
): { manifest: ReturnType<typeof PackageManifestSchema.parse> } | { problem: string } {
  const manifestPath = join(packageDir, 'package.json')
  let text: string
  try {
    text = readFileSync(manifestPath, 'utf8')
  } catch (error) {
    return { problem: `${manifestPath}: ${describeError(error)}` }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { problem: `${manifestPath}: invalid JSON: ${describeError(error)}` }
  }
  const parsed = PackageManifestSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      problem: `${manifestPath}: ${parsed.error.issues.map(issue => `${issue.path.join('.') || 'package.json'}: ${issue.message}`).join('; ')}`,
    }
  }
  return { manifest: parsed.data }
}

/** Computes a deterministic content digest over the synced files inside `sourceDir`. */
export function computeAddonSourceIntegrity(sourceDir: string, addon: GodotAddon): string {
  const lockedAssetPaths = readLockedAssetSet(sourceDir)
  const entries: string[] = []
  const collect = (folder: string): void => {
    for (const dirent of readdirSync(folder, { withFileTypes: true })) {
      if (dirent.name === 'node_modules' || dirent.name === '.git' || dirent.name === '.jj') {
        continue
      }
      const fullPath = join(folder, dirent.name)
      const relPath = relative(sourceDir, fullPath).split(sep).join('/')
      if (isExcludedAddonFilePath(relPath, addon.folder, addon.exclude)) continue
      if (lockedAssetPaths.has(relPath)) continue
      if (dirent.isDirectory()) {
        collect(fullPath)
      } else if (dirent.isFile()) {
        entries.push(relPath)
      }
    }
  }
  collect(sourceDir)
  entries.sort(compare)
  const hash = createHash('sha256')
  hash.update(JSON.stringify(addon))
  hash.update('\0')
  for (const relPath of entries) {
    const fileHash = createHash('sha256')
      .update(readFileSync(join(sourceDir, relPath)))
      .digest('hex')
    hash.update(`${relPath}:${fileHash}\n`)
  }
  return `sha256-${hash.digest('hex')}`
}

function readLockedAssetSet(sourceDir: string): Set<string> {
  const lockPath = join(sourceDir, 'assets.lock.json')
  if (!existsSync(lockPath)) return new Set()
  try {
    const parsed = AssetsLockSchema.safeParse(JSON.parse(readFileSync(lockPath, 'utf8')))
    return parsed.success ? new Set(Object.keys(parsed.data.files)) : new Set()
  } catch {
    return new Set()
  }
}

function isInsideOrEqual(childPath: string, parentPath: string): boolean {
  const rel = relative(parentPath, childPath)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))
}

function isDirectoryOnDisk(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
