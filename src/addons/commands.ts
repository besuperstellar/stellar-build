import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, type Dirent } from 'node:fs'
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { copyFileCloned, readAssetsLockFile, vivifyProjectAssets } from '../assets/commands.ts'
import type { AssetsLock } from '../assets/manifest.ts'
import { sourceFileFromImportText } from '../assets/patterns.ts'
import { knownAssetManifestFolders } from '../assets/plan-assets.ts'
import type { CommandContext, CommandResult } from '../command.ts'
import { parseCommandArgs, usageProblem } from '../command.ts'
import { describeError, isErrorCode } from '../errors.ts'
import { writeExtensionList } from '../godot/extension-list.ts'
import { parseGdextension } from '../godot/gdextension.ts'
import { cacheFolders } from '../pinned-files/cache.ts'
import { ensureStateFolder, readStateFile, writeJsonFile } from '../pinned-files/state.ts'
import type { ReleaseGdextension } from '../release/plan-release.ts'
import { inspectFileHashAndLfs } from '../sha256-file.ts'
import {
  computeAddonSourceIntegrity,
  installedAddonsFromDependencyGraph,
  isExcludedAddonFilePath,
  type ResolvedAddonPackage,
} from './dependency-graph.ts'
import {
  ADDON_FOLDER_PATTERN,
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
  PackageManifestSchema,
  tsconfigAddonsPath,
} from './manifest.ts'
import { planAddonPack } from './plan-pack.ts'
import { planAddonSync } from './plan-sync.ts'

const ADDONS_SYNC_USAGE = `Usage: stellar-build addons sync [--check] [--profile <profile>] [--region <region>]

Resolves transitive godotAddon packages from node_modules/, stages changed addons atomically using
copy-on-write clones, materializes transitive and root assets.lock.json binaries, updates
.stellar-build/tsconfig.addons.json, node_modules/.gdignore, .godot/extension_list.cfg, and
project.godot.
  --check             verifies everything is synced without active links and modifies nothing
  --profile, --region passed to aws when fetching s3:// asset blobs`

const ADDONS_PACK_USAGE = `Usage: stellar-build addons pack [--package <folder>]
                                 [--check | --stage <folder> | --pack-destination <folder>]

Validates package.json's godotAddon manifest, .gdextension targets, Git LFS pointers, .import
source_file coverage, and imports/editorPlugins/types targets. When packing or staging, strips
*.test.ts, *.config.ts, __fixtures__/, excluded patterns, and binary files listed in
assets.lock.json.
  --package <folder>          addon package directory (defaults to current folder)
  --check                     runs all checks without writing a stage folder or tarball
  --stage <folder>            writes a clean publishable package directory to <folder>
  --pack-destination <folder> writes an npm .tgz tarball to <folder> (default when packing)`

const ADDONS_LINK_USAGE = `Usage: stellar-build addons link <checkout-or-folder> [<target>]

Records local addon overrides in .stellar-build/addons-links.json and runs addons sync so live
edits appear through symlinks under addons/. Accepts a single addon package, a multi-package
workspace with members declaring godotAddon, or a source folder paired with <target>.`

const ADDONS_UNLINK_USAGE = `Usage: stellar-build addons unlink (<folder> | --all)

Removes one or all local addon overrides from .stellar-build/addons-links.json and runs addons sync
to restore copied packages from node_modules/.`

export async function addonsSyncCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, ADDONS_SYNC_USAGE, {
    check: { type: 'boolean' },
    profile: { type: 'string' },
    region: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [ADDONS_SYNC_USAGE], usageError: false }
  if (positionals.length > 0) {
    return usageProblem(
      `addons sync takes no positionals: ${positionals.join(' ')}`,
      ADDONS_SYNC_USAGE,
    )
  }

  return executeAddonsSync({
    rootDir: context.cwd,
    checkOnly: values.check === true,
    profile: values.profile ?? null,
    region: values.region ?? null,
    context,
  })
}

export async function addonsPackCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, ADDONS_PACK_USAGE, {
    package: { type: 'string' },
    check: { type: 'boolean' },
    stage: { type: 'string' },
    'pack-destination': { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [ADDONS_PACK_USAGE], usageError: false }
  if (positionals.length > 0) {
    return usageProblem(
      `addons pack takes no positionals: ${positionals.join(' ')}`,
      ADDONS_PACK_USAGE,
    )
  }
  const modeCount = [
    values.check === true,
    values.stage !== undefined,
    values['pack-destination'] !== undefined,
  ].filter(Boolean).length
  if (modeCount > 1) {
    return usageProblem(
      'give at most one of --check, --stage and --pack-destination',
      ADDONS_PACK_USAGE,
    )
  }

  const packageDir = resolve(context.cwd, values.package ?? '.')
  const manifestRead = await readAddonPackageFromFolder(packageDir)
  if ('problems' in manifestRead) {
    return { problems: manifestRead.problems, output: [], usageError: manifestRead.usageError }
  }
  const { manifest, addon, sourceDir } = manifestRead

  const gathered = await gatherAddonSourceFiles(sourceDir, addon)
  if (gathered.problems.length > 0) {
    return { problems: gathered.problems, output: [], usageError: false }
  }

  const packPlan = planAddonPack({
    addon,
    files: gathered.files,
    gdextension: gathered.gdextension,
    assetsLock: gathered.assetsLock,
    importSources: gathered.importSources,
  })
  if (packPlan.problems.length > 0) {
    return { problems: packPlan.problems, output: [], usageError: false }
  }

  const label = `${manifest.name ?? basename(packageDir)}@${manifest.version ?? '0.0.0'}`
  if (values.check === true) {
    return {
      problems: [],
      output: [`${label}: ${packPlan.includedFiles.length} addon files verified`],
      usageError: false,
    }
  }

  if (values.stage !== undefined) {
    const stageDir = resolve(context.cwd, values.stage)
    await stageCleanAddonPackage(
      packageDir,
      stageDir,
      addon,
      packPlan.includedFiles,
      manifest.files,
    )
    return {
      problems: [],
      output: [
        `staged ${label} (${packPlan.includedFiles.length} addon files) at ${relative(context.cwd, stageDir) || '.'}`,
      ],
      usageError: false,
    }
  }

  const destinationDir = resolve(context.cwd, values['pack-destination'] ?? packageDir)
  const tempRoot = await mkdtemp(join(tmpdir(), 'stellar-addon-pack-'))
  const stageDir = join(tempRoot, 'package')
  try {
    await stageCleanAddonPackage(
      packageDir,
      stageDir,
      addon,
      packPlan.includedFiles,
      manifest.files,
    )
    await mkdir(destinationDir, { recursive: true })
    const packageSlug = (manifest.name ?? basename(packageDir))
      .replace(/^@/, '')
      .replaceAll('/', '-')
    const tarballName = `${packageSlug}-${manifest.version ?? '0.0.0'}.tgz`
    const tarballPath = join(destinationDir, tarballName)
    await writeReproducibleNpmTarball(stageDir, tarballPath)
    return {
      problems: [],
      output: [
        `${relative(context.cwd, tarballPath) || tarballName} (${packPlan.includedFiles.length} addon files)`,
      ],
      usageError: false,
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
}

export async function addonsLinkCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, ADDONS_LINK_USAGE, {
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [ADDONS_LINK_USAGE], usageError: false }
  const [checkoutArg, targetArg, ...extra] = positionals
  if (checkoutArg === undefined || extra.length > 0) {
    return usageProblem('give <checkout-or-folder> and optionally [<target>]', ADDONS_LINK_USAGE)
  }
  if (targetArg !== undefined && !ADDON_FOLDER_PATTERN.test(targetArg)) {
    return usageProblem(
      `<target> must be addons/<kebab-case-name>, got ${targetArg}`,
      ADDONS_LINK_USAGE,
    )
  }

  const checkoutDir = resolve(context.cwd, checkoutArg)
  if (!(await directoryExists(checkoutDir))) {
    return {
      problems: [`${checkoutArg} isn't an existing folder`],
      output: [],
      usageError: true,
    }
  }

  const discovered = await discoverLinkableAddons(checkoutDir)
  const linksState = await readStateFile(
    addonsLinksPath(context.cwd),
    AddonLinksFileSchema,
    emptyAddonLinksFile(),
  )
  const nextLinks: Record<string, string> = { ...linksState.value.links }
  const linkedSummary: string[] = []

  if (discovered.length === 1 && discovered[0]?.packageDir === checkoutDir) {
    const single = discovered[0]
    const folder = targetArg ?? single.addon.folder
    nextLinks[folder] = single.sourceDir
    linkedSummary.push(`linked ${folder} -> ${single.sourceDir}`)
  } else if (discovered.length > 0 && targetArg === undefined) {
    const graph = installedAddonsFromDependencyGraph(context.cwd)
    const installedFolders = new Set(graph.addons.map(item => item.addon.folder))
    const matched =
      installedFolders.size > 0
        ? discovered.filter(item => installedFolders.has(item.addon.folder))
        : discovered
    const chosen = matched.length > 0 ? matched : discovered
    for (const member of chosen) {
      nextLinks[member.addon.folder] = member.sourceDir
      linkedSummary.push(`linked ${member.addon.folder} -> ${member.sourceDir}`)
    }
  } else if (targetArg !== undefined) {
    nextLinks[targetArg] = checkoutDir
    linkedSummary.push(`linked ${targetArg} -> ${checkoutDir}`)
  } else {
    return {
      problems: [
        `${checkoutArg} has no package.json declaring godotAddon; pass <target> (such as addons/example) to link a plain folder`,
      ],
      output: [],
      usageError: true,
    }
  }

  await ensureStateFolder(context.cwd)
  await writeJsonFile(addonsLinksPath(context.cwd), { links: sortRecord(nextLinks) })

  const synced = await executeAddonsSync({
    rootDir: context.cwd,
    checkOnly: false,
    profile: null,
    region: null,
    context,
  })
  return {
    problems: synced.problems,
    output: [...linkedSummary, ...synced.output],
    usageError: synced.usageError,
  }
}

export async function addonsUnlinkCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, ADDONS_UNLINK_USAGE, {
    all: { type: 'boolean' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true)
    return { problems: [], output: [ADDONS_UNLINK_USAGE], usageError: false }
  if ((values.all === true) === positionals.length > 0 || positionals.length > 1) {
    return usageProblem('give either <folder> or --all', ADDONS_UNLINK_USAGE)
  }

  const linksPath = addonsLinksPath(context.cwd)
  const linksState = await readStateFile(linksPath, AddonLinksFileSchema, emptyAddonLinksFile())
  const currentLinks = { ...linksState.value.links }
  const removedFolders: string[] = []

  if (values.all === true) {
    removedFolders.push(...Object.keys(currentLinks).sort(compare))
    await rm(linksPath, { force: true })
  } else {
    const requested = positionals[0] ?? ''
    const normalizedFolder = requested.startsWith('addons/') ? requested : `addons/${requested}`
    const resolvedPath = resolve(context.cwd, requested)
    for (const [folder, targetDir] of Object.entries(currentLinks)) {
      if (folder === requested || folder === normalizedFolder || targetDir === resolvedPath) {
        removedFolders.push(folder)
        delete currentLinks[folder]
      }
    }
    if (removedFolders.length === 0) {
      return {
        problems: [`no active addon link matches ${requested}`],
        output: [],
        usageError: false,
      }
    }
    await ensureStateFolder(context.cwd)
    if (Object.keys(currentLinks).length === 0) {
      await rm(linksPath, { force: true })
    } else {
      await writeJsonFile(linksPath, { links: sortRecord(currentLinks) })
    }
  }

  const synced = await executeAddonsSync({
    rootDir: context.cwd,
    checkOnly: false,
    profile: null,
    region: null,
    context,
  })
  const unlinkedLines = removedFolders.map(folder => `unlinked ${folder}`)
  return {
    problems: synced.problems,
    output: [...unlinkedLines, ...synced.output],
    usageError: synced.usageError,
  }
}

async function executeAddonsSync(options: {
  rootDir: string
  checkOnly: boolean
  profile: string | null
  region: string | null
  context: CommandContext
}): Promise<CommandResult> {
  const { rootDir, checkOnly, profile, region, context } = options
  const output: string[] = []

  const graph = installedAddonsFromDependencyGraph(rootDir)
  if (graph.problems.length > 0) {
    return { problems: graph.problems, output: [], usageError: false }
  }

  const stateFile = await readStateFile(
    addonsStatePath(rootDir),
    AddonSyncStateSchema,
    emptyAddonSyncState(),
  )
  const linksFile = await readStateFile(
    addonsLinksPath(rootDir),
    AddonLinksFileSchema,
    emptyAddonLinksFile(),
  )
  for (const warning of [stateFile.warning, linksFile.warning]) {
    if (warning !== null) output.push(`warning: ${warning}`)
  }

  const activeLinks = new Map<string, string>(Object.entries(linksFile.value.links))
  const resolvedAddons = await overlayLinkedAddonManifests(graph.addons, activeLinks)

  const rootRealDir = await realpath(rootDir).catch(() => resolve(rootDir))
  const authoredFolders = await gatherAuthoredAddonFolders({
    rootDir,
    rootRealDir,
    resolvedAddons,
    previousState: stateFile.value,
    activeLinks,
  })
  const effectiveState = await reconcileOnDiskAddonState(rootDir, stateFile.value, resolvedAddons)

  const projectGodotPath = join(rootDir, 'project.godot')
  const projectGodotText = await readFile(projectGodotPath, 'utf8').catch(error => {
    if (isErrorCode(error, 'ENOENT')) return null
    throw error
  })

  const plan = planAddonSync({
    resolvedAddons,
    authoredFolders,
    previousState: effectiveState,
    activeLinks,
    projectGodotText,
    checkOnly,
  })

  const knownAssetRoots = knownAssetManifestFolders({
    resolvedAddonFolders: resolvedAddons.map(item => item.addon.folder),
    authoredFolders,
    linkedFolders: new Set(activeLinks.keys()),
  })

  if (checkOnly) {
    const assetCheck = await vivifyProjectAssets({
      rootDir,
      knownRoots: knownAssetRoots,
      cache: cacheFolders(context.env, context.homeDirectory),
      awsSettings: { profile, region, env: context.env },
      checkOnly: true,
    })
    const allProblems = [...plan.problems, ...assetCheck.problems]
    return {
      problems: allProblems,
      output:
        allProblems.length === 0 ? [...output, `${resolvedAddons.length} addons checked`] : output,
      usageError: false,
    }
  }

  if (plan.problems.length > 0) {
    return { problems: [...plan.problems], output, usageError: false }
  }

  const addonByFolder = new Map<string, GodotAddon>(
    resolvedAddons.map(item => [item.addon.folder, item.addon]),
  )

  let copiedCount = 0
  let linkedCount = 0
  let skippedCount = 0
  let removedCount = 0

  for (const action of plan.actions) {
    if (action.kind === 'skip') {
      skippedCount += 1
    } else if (action.kind === 'copy') {
      const addon = addonByFolder.get(action.folder)
      await stageAndSwapAddonCopy(rootDir, action.folder, action.sourceDir, addon?.exclude ?? [])
      copiedCount += 1
    } else if (action.kind === 'symlink') {
      await placeAddonSymlink(rootDir, action.folder, action.targetDir)
      linkedCount += 1
    } else if (action.kind === 'remove') {
      await removeManagedAddonFolder(rootDir, action.folder)
      removedCount += 1
    }
  }

  const vivified = await vivifyProjectAssets({
    rootDir,
    knownRoots: knownAssetRoots,
    cache: cacheFolders(context.env, context.homeDirectory),
    awsSettings: { profile, region, env: context.env },
    checkOnly: false,
  })
  output.push(...vivified.output)
  if (vivified.problems.length > 0) {
    return { problems: vivified.problems, output, usageError: false }
  }

  await ensureStateFolder(rootDir)
  await writeFileAtomic(addonsStatePath(rootDir), plan.nextStateJson)
  await writeFileAtomic(tsconfigAddonsPath(rootDir), plan.tsconfigAddonsJson)

  const nodeModulesDir = join(rootDir, 'node_modules')
  if (await directoryExists(nodeModulesDir)) {
    const gdignorePath = join(nodeModulesDir, '.gdignore')
    if (!(await fileExists(gdignorePath))) {
      await writeFile(gdignorePath, '')
    }
  }

  await writeExtensionList(rootDir)

  if (plan.nextProjectGodotText !== null && plan.nextProjectGodotText !== projectGodotText) {
    await writeFileAtomic(projectGodotPath, plan.nextProjectGodotText)
  }

  output.push(
    `addons sync: ${copiedCount} copied, ${linkedCount} linked, ${skippedCount} unchanged, ${removedCount} removed, ${vivified.materializedCount} assets materialized`,
  )
  return { problems: [], output, usageError: false }
}

async function stageAndSwapAddonCopy(
  rootDir: string,
  folder: string,
  sourceDir: string,
  extraExcludes: readonly string[],
): Promise<void> {
  const addonsRoot = join(rootDir, 'addons')
  await mkdir(addonsRoot, { recursive: true })
  const slug = folder.replace(/^addons\//, '').replaceAll('/', '-')
  const stagingDir = join(addonsRoot, `.staging-${slug}-${process.pid}`)
  const retiringDir = join(
    addonsRoot,
    `.retiring-${slug}-${process.pid}-${randomUUID().slice(0, 8)}`,
  )
  await rm(stagingDir, { recursive: true, force: true })
  await mkdir(stagingDir, { recursive: true })

  try {
    const copyTree = async (currentSource: string): Promise<void> => {
      for (const entry of await readdir(currentSource, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.jj') {
          continue
        }
        const fullSource = join(currentSource, entry.name)
        const relPath = relative(sourceDir, fullSource).split(sep).join('/')
        if (isExcludedAddonFilePath(relPath, folder, extraExcludes)) continue
        const fullDest = join(stagingDir, relPath)
        if (entry.isDirectory()) {
          await mkdir(fullDest, { recursive: true })
          await copyTree(fullSource)
        } else if (entry.isFile()) {
          await copyFileCloned(fullSource, fullDest, true)
        }
      }
    }
    await copyTree(sourceDir)

    const targetPath = join(rootDir, folder)
    await mkdir(dirname(targetPath), { recursive: true })
    const existing = await lstatOrNull(targetPath)
    if (existing !== null) {
      if (existing.isSymbolicLink()) {
        await rm(targetPath, { force: true })
        await rename(stagingDir, targetPath)
      } else {
        await rename(targetPath, retiringDir)
        await rename(stagingDir, targetPath)
        await rm(retiringDir, { recursive: true, force: true })
      }
    } else {
      await rename(stagingDir, targetPath)
    }
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    await rm(retiringDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function placeAddonSymlink(
  rootDir: string,
  folder: string,
  targetDir: string,
): Promise<void> {
  const linkPath = join(rootDir, folder)
  await mkdir(dirname(linkPath), { recursive: true })
  const existing = await lstatOrNull(linkPath)
  if (existing !== null) {
    if (existing.isSymbolicLink() && (await readlink(linkPath)) === targetDir) return
    await rm(linkPath, { recursive: true, force: true })
  }
  await symlink(targetDir, linkPath, 'dir')
}

async function removeManagedAddonFolder(rootDir: string, folder: string): Promise<void> {
  const targetPath = join(rootDir, folder)
  await rm(targetPath, { recursive: true, force: true })
  const addonsRoot = join(rootDir, 'addons')
  let parent = dirname(targetPath)
  while (parent !== addonsRoot && parent.startsWith(`${addonsRoot}${sep}`)) {
    const removed = await rmdir(parent).then(
      () => true,
      () => false,
    )
    if (!removed) break
    parent = dirname(parent)
  }
}

async function gatherAuthoredAddonFolders(input: {
  rootDir: string
  rootRealDir: string
  resolvedAddons: readonly ResolvedAddonPackage[]
  previousState: AddonSyncState
  activeLinks: ReadonlyMap<string, string>
}): Promise<Set<string>> {
  const authored = new Set<string>()
  const managedSet = new Set(Object.keys(input.previousState.managed))
  const externalFolders = new Set<string>()

  for (const resolved of input.resolvedAddons) {
    if (resolved.packageDir === input.rootRealDir) {
      const selfSource = resolve(resolved.packageDir, resolved.addon.source)
      const selfTarget = resolve(input.rootRealDir, resolved.addon.folder)
      if (selfSource === selfTarget) authored.add(resolved.addon.folder)
    } else {
      externalFolders.add(resolved.addon.folder)
    }
  }

  const addonsRoot = join(input.rootDir, 'addons')
  if (!(await directoryExists(addonsRoot))) return authored

  const hasManagedDescendant = (prefix: string): boolean => {
    const slash = `${prefix}/`
    return (
      [...managedSet].some(folder => folder.startsWith(slash)) ||
      [...input.activeLinks.keys()].some(folder => folder.startsWith(slash)) ||
      [...externalFolders].some(folder => folder.startsWith(slash))
    )
  }

  const walk = async (relDir: string): Promise<void> => {
    for (const entry of await readdir(join(input.rootDir, relDir), { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const rel = `${relDir}/${entry.name}`
      const info = await lstatOrNull(join(input.rootDir, rel))
      if (info === null || info.isSymbolicLink() || !info.isDirectory()) continue
      if (managedSet.has(rel) || input.activeLinks.has(rel)) continue
      if (hasManagedDescendant(rel)) {
        await walk(rel)
      } else {
        authored.add(rel)
      }
    }
  }

  await walk('addons')
  return authored
}

async function reconcileOnDiskAddonState(
  rootDir: string,
  previousState: AddonSyncState,
  resolvedAddons: readonly ResolvedAddonPackage[],
): Promise<AddonSyncState> {
  const claimedFolders = new Set(resolvedAddons.map(item => item.addon.folder))
  const reconciled: Record<string, ManagedAddonEntry> = {}
  for (const [folder, entry] of Object.entries(previousState.managed)) {
    const info = await lstatOrNull(join(rootDir, folder))
    if (info === null) {
      if (!claimedFolders.has(folder)) continue
      // Omit from previous state so planAddonSync schedules a copy to restore the missing folder.
      continue
    }
    if (info.isSymbolicLink() && entry.linkedTarget === undefined) {
      reconciled[folder] = { ...entry, linkedTarget: await readlink(join(rootDir, folder)) }
    } else {
      reconciled[folder] = entry
    }
  }
  return { managed: reconciled }
}

async function overlayLinkedAddonManifests(
  resolvedAddons: readonly ResolvedAddonPackage[],
  activeLinks: ReadonlyMap<string, string>,
): Promise<ResolvedAddonPackage[]> {
  if (activeLinks.size === 0) return [...resolvedAddons]
  const byFolder = new Map<string, ResolvedAddonPackage>(
    resolvedAddons.map(addon => [addon.addon.folder, addon]),
  )

  for (const [folder, targetSourceDir] of activeLinks) {
    const linkedPkg = await findEnclosingAddonPackage(targetSourceDir, folder)
    if (linkedPkg === null) continue
    const existing = byFolder.get(folder)
    byFolder.set(folder, {
      name: linkedPkg.name,
      version: linkedPkg.version,
      integrity:
        existing?.integrity ?? computeAddonSourceIntegrity(linkedPkg.sourceDir, linkedPkg.addon),
      packageDir: linkedPkg.packageDir,
      dependencyChain: existing?.dependencyChain ?? ['linked', linkedPkg.name],
      addon: linkedPkg.addon,
    })
  }

  return [...byFolder.values()]
}

type DiscoveredLinkableAddon = {
  name: string
  version: string
  packageDir: string
  sourceDir: string
  addon: GodotAddon
}

async function findEnclosingAddonPackage(
  sourceDir: string,
  expectedFolder: string,
): Promise<DiscoveredLinkableAddon | null> {
  let current = sourceDir
  for (let depth = 0; depth < 4; depth += 1) {
    const candidate = await tryReadLinkablePackage(current)
    if (candidate !== null && candidate.addon.folder === expectedFolder) return candidate
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

async function discoverLinkableAddons(checkoutDir: string): Promise<DiscoveredLinkableAddon[]> {
  const results: DiscoveredLinkableAddon[] = []
  const direct = await tryReadLinkablePackage(checkoutDir)
  if (direct !== null) results.push(direct)

  const walk = async (folder: string, depth: number): Promise<void> => {
    if (depth > 3) return
    let entries: Dirent[]
    try {
      entries = await readdir(folder, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (
        entry.name.startsWith('.') ||
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name === 'dist-pack' ||
        entry.name === 'build'
      ) {
        continue
      }
      if (!entry.isDirectory()) continue
      const child = join(folder, entry.name)
      const pkg = await tryReadLinkablePackage(child)
      if (pkg !== null) {
        results.push(pkg)
      } else {
        await walk(child, depth + 1)
      }
    }
  }

  if (direct === null) {
    await walk(checkoutDir, 1)
  }
  return results.sort((left, right) => compare(left.addon.folder, right.addon.folder))
}

async function tryReadLinkablePackage(packageDir: string): Promise<DiscoveredLinkableAddon | null> {
  const manifestPath = join(packageDir, 'package.json')
  if (!(await fileExists(manifestPath))) return null
  try {
    const raw: unknown = JSON.parse(await readFile(manifestPath, 'utf8'))
    const manifest = PackageManifestSchema.safeParse(raw)
    if (!manifest.success || manifest.data.godotAddon === undefined) return null
    const addon = GodotAddonSchema.safeParse(manifest.data.godotAddon)
    if (!addon.success) return null
    const sourceDir = resolve(packageDir, addon.data.source)
    if (!(await directoryExists(sourceDir))) return null
    return {
      name: manifest.data.name ?? basename(packageDir),
      version: manifest.data.version ?? '0.0.0',
      packageDir,
      sourceDir,
      addon: addon.data,
    }
  } catch {
    return null
  }
}

async function readAddonPackageFromFolder(packageDir: string): Promise<
  | {
      manifest: ReturnType<typeof PackageManifestSchema.parse>
      addon: GodotAddon
      sourceDir: string
    }
  | { problems: string[]; usageError: boolean }
> {
  const manifestPath = join(packageDir, 'package.json')
  let text: string
  try {
    text = await readFile(manifestPath, 'utf8')
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) {
      return { problems: [`${manifestPath} doesn't exist`], usageError: true }
    }
    return { problems: [`${manifestPath}: ${describeError(error)}`], usageError: true }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return {
      problems: [`${manifestPath}: invalid JSON: ${describeError(error)}`],
      usageError: false,
    }
  }
  const parsedManifest = PackageManifestSchema.safeParse(raw)
  if (!parsedManifest.success) {
    return {
      problems: parsedManifest.error.issues.map(
        issue => `${manifestPath}: ${issue.path.join('.') || 'package.json'}: ${issue.message}`,
      ),
      usageError: false,
    }
  }
  if (parsedManifest.data.godotAddon === undefined) {
    return {
      problems: [`${manifestPath} has no godotAddon field`],
      usageError: false,
    }
  }
  const parsedAddon = GodotAddonSchema.safeParse(parsedManifest.data.godotAddon)
  if (!parsedAddon.success) {
    return {
      problems: parsedAddon.error.issues.map(
        issue => `${manifestPath}: godotAddon.${issue.path.join('.')}: ${issue.message}`,
      ),
      usageError: false,
    }
  }
  const sourceDir = resolve(packageDir, parsedAddon.data.source)
  const rel = relative(packageDir, sourceDir)
  if (rel.startsWith('..') || rel.startsWith(sep)) {
    return {
      problems: [
        `${manifestPath}: godotAddon.source "${parsedAddon.data.source}" escapes ${packageDir}`,
      ],
      usageError: false,
    }
  }
  if (!(await directoryExists(sourceDir))) {
    return {
      problems: [`${manifestPath}: godotAddon.source "${parsedAddon.data.source}" doesn't exist`],
      usageError: false,
    }
  }
  return { manifest: parsedManifest.data, addon: parsedAddon.data, sourceDir }
}

async function gatherAddonSourceFiles(
  sourceDir: string,
  addon: GodotAddon,
): Promise<{
  files: Map<string, { sha256: string; isLfsPointer: boolean }>
  gdextension: ReleaseGdextension | null
  assetsLock: AssetsLock | null
  importSources: Map<string, string>
  problems: string[]
}> {
  const files = new Map<string, { sha256: string; isLfsPointer: boolean }>()
  const importSources = new Map<string, string>()
  const problems: string[] = []

  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.jj') {
        continue
      }
      const fullPath = join(folder, entry.name)
      const relPath = relative(sourceDir, fullPath).split(sep).join('/')
      if (entry.isSymbolicLink()) {
        if (!isExcludedAddonFilePath(relPath, addon.folder, addon.exclude)) {
          problems.push(`${fullPath} is a symlink, which a packed addon doesn't hold`)
        }
        continue
      }
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile()) {
        const inspected = await inspectFileHashAndLfs(fullPath)
        files.set(relPath, { sha256: inspected.sha256, isLfsPointer: inspected.isLfsPointer })
        if (entry.name.endsWith('.import')) {
          const sourceRes = sourceFileFromImportText(await readFile(fullPath, 'utf8'))
          if (sourceRes !== null) importSources.set(relPath, sourceRes)
        }
      }
    }
  }
  await walk(sourceDir)

  let assetsLock: AssetsLock | null = null
  const lockPath = join(sourceDir, 'assets.lock.json')
  if (files.has('assets.lock.json')) {
    const readLock = await readAssetsLockFile(lockPath)
    if ('problem' in readLock) problems.push(readLock.problem)
    else assetsLock = readLock.lock
  }

  let gdextension: ReleaseGdextension | null = null
  if (addon.gdextension !== undefined && files.has(addon.gdextension)) {
    const text = await readFile(join(sourceDir, addon.gdextension), 'utf8')
    const parsed = parseGdextension(text)
    if ('problems' in parsed) {
      problems.push(...parsed.problems.map(problem => `${addon.gdextension}: ${problem}`))
    } else {
      gdextension = { path: addon.gdextension, gdextension: parsed }
    }
  }

  return { files, gdextension, assetsLock, importSources, problems }
}

async function stageCleanAddonPackage(
  packageDir: string,
  stageDir: string,
  addon: GodotAddon,
  includedAddonFiles: readonly string[],
  manifestFilesField: readonly string[] | undefined,
): Promise<void> {
  await rm(stageDir, { recursive: true, force: true })
  await mkdir(stageDir, { recursive: true })

  await copyFileCloned(join(packageDir, 'package.json'), join(stageDir, 'package.json'))
  for (const entry of await readdir(packageDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (/^(README|LICENSE|LICENCE|CHANGELOG)(\..+)?$/i.test(entry.name)) {
      await copyFileCloned(join(packageDir, entry.name), join(stageDir, entry.name))
    }
  }

  const normalizedSource = relative(packageDir, resolve(packageDir, addon.source))
    .split(sep)
    .join('/')
  for (const declared of manifestFilesField ?? []) {
    const cleaned = declared.replace(/^\.\//, '').replace(/\/+$/, '')
    if (cleaned === '' || cleaned === normalizedSource) continue
    if (normalizedSource !== '' && cleaned.startsWith(`${normalizedSource}/`)) continue
    const candidatePath = join(packageDir, cleaned)
    const info = await stat(candidatePath).catch(() => null)
    if (info === null) continue
    if (info.isDirectory()) {
      await cp(candidatePath, join(stageDir, cleaned), { recursive: true })
    } else if (info.isFile()) {
      await copyFileCloned(candidatePath, join(stageDir, cleaned), true)
    }
  }

  const sourceRoot = resolve(packageDir, addon.source)
  const stageSourceRoot = resolve(stageDir, addon.source)
  for (const relPath of includedAddonFiles) {
    await copyFileCloned(join(sourceRoot, relPath), join(stageSourceRoot, relPath), true)
  }
}

const NPM_REPRODUCIBLE_MTIME_SECONDS = 499_162_500

async function writeReproducibleNpmTarball(stageDir: string, tarballPath: string): Promise<void> {
  const entries: { relPath: string; fullPath: string; size: number; mode: number }[] = []
  const collect = async (folder: string): Promise<void> => {
    for (const dirent of await readdir(folder, { withFileTypes: true })) {
      const fullPath = join(folder, dirent.name)
      if (dirent.isDirectory()) {
        await collect(fullPath)
      } else if (dirent.isFile()) {
        const info = await stat(fullPath)
        const relPath = relative(stageDir, fullPath).split(sep).join('/')
        entries.push({
          relPath,
          fullPath,
          size: info.size,
          mode: (info.mode & 0o111) !== 0 ? 0o755 : 0o644,
        })
      }
    }
  }
  await collect(stageDir)
  entries.sort((left, right) => compare(left.relPath, right.relPath))

  const temporaryTarball = `${tarballPath}.${randomUUID()}.part`
  async function* tarBlocks(): AsyncGenerator<Buffer> {
    for (const entry of entries) {
      const archivePath = `package/${entry.relPath}`
      if (Buffer.byteLength(archivePath, 'utf8') > 100) {
        const paxBody = buildPaxPathRecord(archivePath)
        yield buildUstarHeader(`PaxHeader/${basename(entry.relPath)}`, 'x', paxBody.length, 0o644)
        yield paxBody
        const paxPad = (512 - (paxBody.length % 512)) % 512
        if (paxPad > 0) yield Buffer.alloc(paxPad)
      }
      yield buildUstarHeader(archivePath, '0', entry.size, entry.mode)
      for await (const chunk of createReadStream(entry.fullPath)) {
        yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      }
      const pad = (512 - (entry.size % 512)) % 512
      if (pad > 0) yield Buffer.alloc(pad)
    }
    yield Buffer.alloc(1024)
  }

  await pipeline(tarBlocks(), createGzip({ level: 9 }), createWriteStream(temporaryTarball))
  await rename(temporaryTarball, tarballPath)
}

function buildPaxPathRecord(archivePath: string): Buffer {
  const body = ` path=${archivePath}\n`
  const bodyBytes = Buffer.byteLength(body, 'utf8')
  let total = bodyBytes + 1
  while (String(total).length + bodyBytes !== total) {
    total = String(total).length + bodyBytes
  }
  return Buffer.from(`${total}${body}`, 'utf8')
}

function buildUstarHeader(name: string, typeFlag: '0' | 'x', size: number, mode: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(name.slice(0, 100), 0, 'utf8')
  writeTarOctal(header, mode, 100, 8)
  writeTarOctal(header, 0, 108, 8)
  writeTarOctal(header, 0, 116, 8)
  if (size >= 0o77777777777) {
    header[124] = 0x80
    header.writeUIntBE(size, 136 - 6, 6)
  } else {
    writeTarOctal(header, size, 124, 12)
  }
  writeTarOctal(header, NPM_REPRODUCIBLE_MTIME_SECONDS, 136, 12)
  header.write(typeFlag, 156, 'latin1')
  header.write('ustar\u0000', 257, 'latin1')
  header.write('00', 263, 'latin1')
  header.fill(0x20, 148, 156)
  let checksum = 0
  for (const byte of header) checksum += byte
  writeTarOctal(header, checksum, 148, 7)
  return header
}

function writeTarOctal(header: Buffer, value: number, offset: number, length: number): void {
  header.write(`${value.toString(8).padStart(length - 1, '0')}\u0000`, offset, 'latin1')
}

async function writeFileAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${randomUUID()}.part`
  await writeFile(temporaryPath, text)
  await rename(temporaryPath, path)
}

function sortRecord(record: Readonly<Record<string, string>>): Record<string, string> {
  const ordered: Record<string, string> = {}
  for (const key of Object.keys(record).sort(compare)) {
    const value = record[key]
    if (value !== undefined) ordered[key] = value
  }
  return ordered
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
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

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
