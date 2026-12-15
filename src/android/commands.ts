import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import type { CommandContext, CommandResult } from '../command.ts'
import { parseCommandArgs, usageProblem } from '../command.ts'
import { describeError, isErrorCode } from '../errors.ts'
import { cacheFolders, downloadUnpinned } from '../pinned-files/cache.ts'
import { DEFAULT_LOCK, readLock, readLockJson } from '../pinned-files/commands.ts'
import { fetchPinnedFiles } from '../pinned-files/fetch.ts'
import { resolveGithubToken } from '../pinned-files/github.ts'
import { type Host, HostSchema, Sha256Schema } from '../pinned-files/lock.ts'
import { detectHost } from '../pinned-files/plan-fetch.ts'
import { writeJsonFile } from '../pinned-files/state.ts'
import { type Expectation, ExpectationSchema, inspectionProblems } from './expectation.ts'
import { findAapt2, inspectAndroidPackage, inspectedPackageJson } from './inspect.ts'
import { createDebugKeystore, debugKeystore } from './keystore.ts'
import {
  ANDROID_GROUP,
  type AndroidSdkLock,
  AndroidSdkLockSchema,
  DEFAULT_SDK_LOCK,
  type DownloadedArchive,
  groupSdkArchives,
  planSdkLock,
  type ResolvedSdkPackage,
  SdkPackagePathSchema,
} from './sdk-lock.ts'
import {
  GOOGLE_SDK_REPOSITORY,
  packageXmlFromManifest,
  remotePackageBody,
  sdkArchives,
  sdkManifestPath,
} from './sdk-repository.ts'
import { installSdkPackage, planAndroidSetup, readPackageStamps } from './setup.ts'
import {
  androidToolchainVariables,
  findAndroidToolchain,
  findJdk,
  type ToolchainLocks,
} from './toolchain.ts'

const DEFAULT_JDK_MAJOR = 17

const LOCK_SDK_USAGE = `Usage: stellar-build android lock-sdk <package>… [--lock <file>] [--sdk-lock <file>]
                                    [--host <host>…] [--repository <address>]

Pins Android SDK packages, such as ndk;27.1.12297006 or platforms;android-36: reads Google's
repository manifest once, downloads each package's archive for each host, adds it to the lock's
${ANDROID_GROUP} group by SHA-256, and records the package's package.xml in the SDK lock.
  --lock <file>             the lock, ${DEFAULT_LOCK} by default
  --sdk-lock <file>         the SDK lock, ${DEFAULT_SDK_LOCK} by default
  --host <host>             a host to pin archives for (repeatable), every host by default
  --repository <address>    the SDK repository, ${GOOGLE_SDK_REPOSITORY} by default`

const SETUP_USAGE = `Usage: stellar-build android setup [--lock <file>] [--sdk-lock <file>] [--jdk <major>]

Fetches the lock's ${ANDROID_GROUP} group for this computer, installs the SDK lock's packages into
the shared SDK in the cache, and creates the debug keystore when it's missing. Reads nothing
the locks don't pin.
  --lock <file>      the lock, ${DEFAULT_LOCK} by default
  --sdk-lock <file>  the SDK lock, ${DEFAULT_SDK_LOCK} by default
  --jdk <major>      the JDK's major version, ${DEFAULT_JDK_MAJOR} by default`

const TOOLCHAIN_USAGE = `Usage: stellar-build android toolchain [--jdk <major>] [--package <path>…] [--lock <file>]
                                     [--sdk-lock <file>]

Prints JAVA_HOME=, ANDROID_HOME= and ANDROID_SDK_ROOT= lines for a JDK and an Android SDK holding
the packages. ANDROID_SDK_ROOT names the same SDK as ANDROID_HOME.
  --jdk <major>       the JDK's major version, ${DEFAULT_JDK_MAJOR} by default
  --package <path>    an SDK package the SDK must hold (repeatable), the SDK lock's by default
  --lock <file>       the lock that pins the JDK, ${DEFAULT_LOCK} by default
  --sdk-lock <file>   the SDK lock, ${DEFAULT_SDK_LOCK} by default`

const INSPECT_USAGE = `Usage: stellar-build android inspect <file> (--expect <json> | --json) [--aapt2 <path>]

Reads an APK or an .aar (by its extension).
  --expect <json>  checks it against an expectation file, printing every problem
  --json           prints what it holds as JSON
  --aapt2 <path>   reads an APK's manifest with this aapt2, else the highest version in
                   $ANDROID_HOME/build-tools/`

export async function androidLockSdkCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, LOCK_SDK_USAGE, {
    lock: { type: 'string' },
    'sdk-lock': { type: 'string' },
    host: { type: 'string', multiple: true },
    repository: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [LOCK_SDK_USAGE], usageError: false }
  if (positionals.length === 0) {
    return usageProblem('lock-sdk needs the SDK packages to pin', LOCK_SDK_USAGE)
  }
  const badPackage = positionals.find(path => !SdkPackagePathSchema.safeParse(path).success)
  if (badPackage !== undefined) {
    return usageProblem(`${badPackage} isn't an SDK package path`, LOCK_SDK_USAGE)
  }
  const hosts: Host[] = []
  for (const host of values.host ?? HostSchema.options) {
    const parsedHost = HostSchema.safeParse(host)
    if (!parsedHost.success) {
      return usageProblem(`--host ${host}: give ${HostSchema.options.join(', ')}`, LOCK_SDK_USAGE)
    }
    hosts.push(parsedHost.data)
  }
  const repository = values.repository ?? GOOGLE_SDK_REPOSITORY
  const lockPath = resolve(context.cwd, values.lock ?? DEFAULT_LOCK)
  const sdkLockPath = resolve(context.cwd, values['sdk-lock'] ?? DEFAULT_SDK_LOCK)
  const lock = await readLockJson(lockPath)
  if ('problems' in lock) return { problems: lock.problems, output: [], usageError: true }
  const sdkLock = await readAndroidSdkLock(sdkLockPath, { missingIsEmpty: true })
  if ('problems' in sdkLock) return { problems: sdkLock.problems, output: [], usageError: true }

  const manifests = new Map<string, { url: string; text: string; sha256: string }>()
  const problems: string[] = []
  const resolved: ResolvedSdkPackage[] = []
  for (const sdkPackage of positionals) {
    const manifestPath = sdkManifestPath(sdkPackage)
    let manifest = manifests.get(manifestPath)
    if (manifest === undefined) {
      const url = new URL(manifestPath, repository).href
      const read = await readText(url)
      if ('problem' in read) {
        problems.push(read.problem)
        continue
      }
      manifest = {
        url,
        text: read.text,
        sha256: createHash('sha256').update(read.text).digest('hex'),
      }
      manifests.set(manifestPath, manifest)
    }
    const body = remotePackageBody(manifest.text, sdkPackage)
    const packageXml = packageXmlFromManifest(manifest.text, sdkPackage)
    if (body === null || packageXml === null) {
      problems.push(`${manifest.url} lists no package ${sdkPackage}`)
      continue
    }
    const grouped = groupSdkArchives(sdkArchives(body), hosts, manifest.url)
    if (grouped.missingHosts.length > 0) {
      problems.push(`${sdkPackage} has no archive for ${grouped.missingHosts.join(', ')}`)
      continue
    }
    resolved.push({
      sdkPackage,
      manifestUrl: manifest.url,
      manifestSha256: Sha256Schema.parse(manifest.sha256),
      packageXml,
      archives: grouped.archives,
    })
  }
  if (problems.length > 0) return { problems, output: [], usageError: false }

  const cache = cacheFolders(context.env, context.homeDirectory)
  const downloads = new Map<string, DownloadedArchive>()
  const output: string[] = []
  for (const { archives } of resolved) {
    for (const { archive, url } of archives) {
      if (downloads.has(url)) continue
      const downloaded = await downloadUnpinned(cache, { url, headers: {} })
      if ('problem' in downloaded) {
        problems.push(downloaded.problem)
        continue
      }
      const sha1 = await sha1File(join(cache.files, downloaded.sha256))
      if (downloaded.sizeInBytes !== archive.sizeInBytes || sha1 !== archive.sha1) {
        problems.push(
          `${url}: got ${downloaded.sizeInBytes} bytes with SHA-1 ${sha1}, but the manifest lists ` +
            `${archive.sizeInBytes} bytes with SHA-1 ${archive.sha1}`,
        )
        continue
      }
      downloads.set(url, downloaded)
      output.push(`downloaded ${url}: SHA-256 ${downloaded.sha256}`)
    }
  }
  if (problems.length > 0) return { problems, output, usageError: false }
  const planned = planSdkLock(lock.lock, sdkLock.sdkLock, resolved, downloads)
  if (!planned.ok) return { problems: planned.problems, output, usageError: false }
  await writeJsonFile(lockPath, planned.lock)
  await writeJsonFile(sdkLockPath, planned.sdkLock)
  output.push(
    `locked ${resolved.length} package(s) in ${relative(context.cwd, lockPath)} and ` +
      relative(context.cwd, sdkLockPath),
  )
  return { problems: [], output, usageError: false }
}

export async function androidSetupCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, SETUP_USAGE, {
    lock: { type: 'string' },
    'sdk-lock': { type: 'string' },
    jdk: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [SETUP_USAGE], usageError: false }
  if (positionals.length > 0) return usageProblem('android setup takes no arguments', SETUP_USAGE)
  const jdkMajor = parseJdkMajor(values.jdk)
  if (jdkMajor === null) return usageProblem('--jdk takes a major version, such as 17', SETUP_USAGE)
  const lockPath = resolve(context.cwd, values.lock ?? DEFAULT_LOCK)
  const sdkLockPath = resolve(context.cwd, values['sdk-lock'] ?? DEFAULT_SDK_LOCK)
  const lock = await readLock(lockPath)
  if (!lock.ok) return { problems: lock.problems, output: [], usageError: true }
  const sdkLock = await readAndroidSdkLock(sdkLockPath, {
    missingIsEmpty: values['sdk-lock'] === undefined,
  })
  if ('problems' in sdkLock) return { problems: sdkLock.problems, output: [], usageError: true }
  const env = { ...context.env, HOME: context.env.HOME || context.homeDirectory }
  const cache = cacheFolders(env, context.homeDirectory)
  const host = detectHost(process.platform, process.arch)
  const fetched = await fetchPinnedFiles({
    root: dirname(lockPath),
    files: lock.files,
    cache,
    selection: { names: 'all', groups: new Set([ANDROID_GROUP]), host },
    mode: 'fetch',
    optional: false,
    githubToken: () => resolveGithubToken(env),
  })
  const output = [...fetched.output]
  if (fetched.problems.length > 0) {
    return { problems: fetched.problems, output, usageError: false }
  }
  const problems: string[] = []
  const sdkPackages = Object.keys(sdkLock.sdkLock.packages)
  const plan = planAndroidSetup(
    sdkLock.sdkLock,
    lock.files,
    host,
    await readPackageStamps(cache.androidSdk, sdkPackages),
  )
  problems.push(...plan.problems)
  for (const install of plan.install) {
    try {
      await installSdkPackage(cache, install)
      output.push(
        `${install.replaces ? 'replaced' : 'installed'} ${install.sdkPackage} from ` +
          `${install.entryName}, following ${relative(context.cwd, sdkLockPath)}`,
      )
    } catch (error) {
      problems.push(`${install.sdkPackage}: ${describeError(error)}`)
    }
  }
  output.push(
    `${cache.androidSdk}: ${plan.install.length} installed, ${plan.unchanged.length} unchanged`,
  )
  const locks: ToolchainLocks = { lock: lockPath, sdkLock: sdkLockPath }
  const jdk = await findJdk(env, jdkMajor, locks)
  if (jdk.ok) output.push(`JDK ${jdkMajor}: ${jdk.path}`)
  const keystore = debugKeystore(env, env.HOME)
  if (await exists(keystore.path)) {
    output.push(`debug keystore: ${keystore.path}`)
  } else if (!jdk.ok) {
    problems.push(...jdk.problems.map(problem => `the debug keystore needs keytool: ${problem}`))
  } else {
    const problem = await createDebugKeystore(jdk.path, keystore, env)
    if (problem === null) output.push(`created the debug keystore ${keystore.path}`)
    else problems.push(problem)
  }
  return { problems, output, usageError: false }
}

export async function androidToolchainCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, TOOLCHAIN_USAGE, {
    jdk: { type: 'string' },
    package: { type: 'string', multiple: true },
    lock: { type: 'string' },
    'sdk-lock': { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [TOOLCHAIN_USAGE], usageError: false }
  if (positionals.length > 0) {
    return usageProblem('android toolchain takes no arguments', TOOLCHAIN_USAGE)
  }
  const jdkMajor = parseJdkMajor(values.jdk)
  if (jdkMajor === null) {
    return usageProblem('--jdk takes a major version, such as 17', TOOLCHAIN_USAGE)
  }
  const lockPath = resolve(context.cwd, values.lock ?? DEFAULT_LOCK)
  const sdkLockPath = resolve(context.cwd, values['sdk-lock'] ?? DEFAULT_SDK_LOCK)
  let sdkPackages = values.package ?? []
  if (values.package === undefined && (await exists(sdkLockPath))) {
    const sdkLock = await readAndroidSdkLock(sdkLockPath, { missingIsEmpty: false })
    if ('problems' in sdkLock) return { problems: sdkLock.problems, output: [], usageError: true }
    sdkPackages = Object.keys(sdkLock.sdkLock.packages)
  }
  const locks = (await exists(lockPath)) ? { lock: lockPath, sdkLock: sdkLockPath } : null
  const env = { ...context.env, HOME: context.env.HOME || context.homeDirectory }
  const found = await findAndroidToolchain(env, { jdkMajor, sdkPackages }, locks)
  if (!found.ok) return { problems: found.problems, output: [], usageError: false }
  return {
    problems: [],
    output: Object.entries(androidToolchainVariables(found)).map(
      ([name, value]) => `${name}=${value}`,
    ),
    usageError: false,
  }
}

export async function androidInspectCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, INSPECT_USAGE, {
    expect: { type: 'string' },
    json: { type: 'boolean' },
    aapt2: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [INSPECT_USAGE], usageError: false }
  const [file] = positionals
  if (file === undefined || positionals.length > 1) {
    return usageProblem('android inspect takes one APK or .aar', INSPECT_USAGE)
  }
  if (values.expect === undefined && values.json !== true) {
    return usageProblem('give --expect <json>, --json, or both', INSPECT_USAGE)
  }
  let expectation: Expectation | null = null
  if (values.expect !== undefined) {
    const read = await readExpectation(resolve(context.cwd, values.expect))
    if ('problems' in read) return { problems: read.problems, output: [], usageError: true }
    expectation = read.expectation
  }
  const androidHome = context.env.ANDROID_HOME || context.env.ANDROID_SDK_ROOT
  const aapt2 =
    values.aapt2 !== undefined
      ? resolve(context.cwd, values.aapt2)
      : androidHome
        ? await findAapt2(androidHome)
        : null
  const path = resolve(context.cwd, file)
  let inspected: Awaited<ReturnType<typeof inspectAndroidPackage>>
  try {
    inspected = await inspectAndroidPackage(path, { aapt2 })
  } catch (error) {
    return { problems: [describeError(error)], output: [], usageError: true }
  }
  const output =
    values.json === true ? [JSON.stringify(inspectedPackageJson(inspected), null, 2)] : []
  if (expectation === null) return { problems: [], output, usageError: false }
  const problems = inspectionProblems(inspected, expectation)
  if (problems.length === 0) output.push(`${file}: meets ${values.expect}`)
  return { problems, output, usageError: false }
}

/** Reads an SDK lock through its schema. */
export async function readAndroidSdkLock(
  path: string,
  options: { missingIsEmpty: boolean },
): Promise<{ sdkLock: AndroidSdkLock } | { problems: string[] }> {
  const json = await readJsonFile(path)
  if ('missing' in json) {
    return options.missingIsEmpty
      ? { sdkLock: { packages: {} } }
      : { problems: [`${path} doesn't exist: run stellar-build android lock-sdk`] }
  }
  if ('problem' in json) return { problems: [json.problem] }
  const parsed = AndroidSdkLockSchema.safeParse(json.value)
  if (parsed.success) return { sdkLock: parsed.data }
  return { problems: parsed.error.issues.map(issue => `${path}: ${issueText(issue)}`) }
}

/** Reads an expectation file through its schema. */
export async function readExpectation(
  path: string,
): Promise<{ expectation: Expectation } | { problems: string[] }> {
  const json = await readJsonFile(path)
  if ('missing' in json) return { problems: [`${path} doesn't exist`] }
  if ('problem' in json) return { problems: [json.problem] }
  const parsed = ExpectationSchema.safeParse(json.value)
  if (parsed.success) return { expectation: parsed.data }
  return { problems: parsed.error.issues.map(issue => `${path}: ${issueText(issue)}`) }
}

function issueText(issue: { path: PropertyKey[]; message: string }): string {
  const where = issue.path.map(part => String(part)).join('.')
  return where === '' ? issue.message : `${where}: ${issue.message}`
}

async function readJsonFile(
  path: string,
): Promise<{ value: unknown } | { problem: string } | { missing: true }> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return { missing: true }
    throw error
  }
  try {
    return { value: JSON.parse(text) }
  } catch (error) {
    return { problem: `${path} isn't JSON: ${describeError(error)}` }
  }
}

function parseJdkMajor(given: string | undefined): number | null {
  if (given === undefined) return DEFAULT_JDK_MAJOR
  return /^\d+$/.test(given) ? Number(given) : null
}

async function readText(url: string): Promise<{ text: string } | { problem: string }> {
  try {
    const response = await fetch(url, { headers: { 'User-Agent': 'stellar-build' } })
    if (!response.ok) {
      await response.body?.cancel()
      return { problem: `${url}: answered ${response.status}` }
    }
    return { text: await response.text() }
  } catch (error) {
    return { problem: `${url}: ${describeError(error)}` }
  }
}

async function sha1File(path: string): Promise<string> {
  const hash = createHash('sha1')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
