import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isErrorCode } from '../errors.ts'
import { type CacheFolders, cacheFolders, unpackedFolderName } from '../pinned-files/cache.ts'
import { readLock } from '../pinned-files/commands.ts'
import type { Host, PinnedFile } from '../pinned-files/lock.ts'
import { detectHost, selectFiles } from '../pinned-files/plan-fetch.ts'

/** What an Android build needs: a JDK's major version, and SDK packages by path. */
export type AndroidRequirements = { jdkMajor: number; sdkPackages: readonly string[] }

export type AndroidToolchain = { javaHome: string; androidHome: string }

/** The environment variables that name a toolchain, in the order `android toolchain` prints them. */
export type AndroidToolchainVariables = {
  JAVA_HOME: string
  ANDROID_HOME: string
  ANDROID_SDK_ROOT: string
}

/**
 * Returns the variables that name `toolchain`, with `ANDROID_SDK_ROOT` set to the same SDK as
 * `ANDROID_HOME`. The Android Gradle plugin refuses to configure when the two variables name
 * different SDKs, and a caller's own `ANDROID_SDK_ROOT` names another SDK whenever the toolchain
 * chose a different one.
 */
export function androidToolchainVariables(toolchain: AndroidToolchain): AndroidToolchainVariables {
  return {
    JAVA_HOME: toolchain.javaHome,
    ANDROID_HOME: toolchain.androidHome,
    ANDROID_SDK_ROOT: toolchain.androidHome,
  }
}

export type FoundToolchain = ({ ok: true } & AndroidToolchain) | { ok: false; problems: string[] }

export type ToolchainLocks = { lock: string; sdkLock: string }

/**
 * Finds a JDK and an Android SDK separately, so that a JDK 21 in `JAVA_HOME` doesn't stop a
 * good `ANDROID_HOME` from being used.
 *
 * The JDK: `JAVA_HOME_<major>`, `JAVA_HOME`, the lock's pinned JDK, then Android Studio's JDK, the
 * first with a `release` file naming the major version. The SDK: `ANDROID_HOME`, `ANDROID_SDK_ROOT`,
 * the pinned SDK in the cache, then the default folder, the first holding every required package.
 * Without `locks`, the pinned JDK and SDK aren't candidates.
 */
export async function findAndroidToolchain(
  env: NodeJS.ProcessEnv,
  requirements: AndroidRequirements,
  locks: ToolchainLocks | null,
  platform: NodeJS.Platform = process.platform,
): Promise<FoundToolchain> {
  const home = env.HOME || homedir()
  const cache = cacheFolders(env, home)
  const jdk = await findJdk(env, requirements.jdkMajor, locks, platform)
  const sdk = await findAndroidSdk(env, requirements.sdkPackages, locks, cache, platform)
  if (jdk.ok && sdk.ok) return { ok: true, javaHome: jdk.path, androidHome: sdk.path }
  return { ok: false, problems: [...(jdk.ok ? [] : jdk.problems), ...(sdk.ok ? [] : sdk.problems)] }
}

type Found = { ok: true; path: string } | { ok: false; problems: string[] }

/** Finds a JDK of `major`, as `findAndroidToolchain` does. */
export async function findJdk(
  env: NodeJS.ProcessEnv,
  major: number,
  locks: ToolchainLocks | null,
  platform: NodeJS.Platform = process.platform,
): Promise<Found> {
  const home = env.HOME || homedir()
  const candidates: { label: string; path: string }[] = []
  const named = env[`JAVA_HOME_${major}`]
  if (named) candidates.push({ label: `JAVA_HOME_${major}`, path: named })
  if (env.JAVA_HOME) candidates.push({ label: 'JAVA_HOME', path: env.JAVA_HOME })
  if (locks !== null) {
    const pinned = await pinnedJdkHome(env, locks.lock, major, platform)
    if (pinned !== null) candidates.push({ label: `the JDK pinned in ${locks.lock}`, path: pinned })
  }
  for (const path of androidStudioJdks(home, platform)) {
    candidates.push({ label: "Android Studio's JDK", path })
  }
  const rejected: string[] = []
  for (const candidate of candidates) {
    const found = await javaMajorVersion(candidate.path)
    if (found === major) return { ok: true, path: candidate.path }
    if (found !== null) rejected.push(`${candidate.label} (${candidate.path}) is JDK ${found}`)
  }
  const setup =
    locks === null
      ? `set JAVA_HOME_${major} to one`
      : `set JAVA_HOME_${major} to one, or pin one in ${locks.lock} as jdk-${major}-* and run ` +
        `stellar-build android setup`
  return {
    ok: false,
    problems: [
      `no JDK ${major}: ${setup}${rejected.length === 0 ? '' : `; ${rejected.join('; ')}`}`,
    ],
  }
}

async function findAndroidSdk(
  env: NodeJS.ProcessEnv,
  sdkPackages: readonly string[],
  locks: ToolchainLocks | null,
  cache: CacheFolders,
  platform: NodeJS.Platform,
): Promise<Found> {
  const home = env.HOME || homedir()
  const candidates: { label: string; path: string }[] = []
  if (env.ANDROID_HOME) candidates.push({ label: 'ANDROID_HOME', path: env.ANDROID_HOME })
  if (env.ANDROID_SDK_ROOT) {
    candidates.push({ label: 'ANDROID_SDK_ROOT', path: env.ANDROID_SDK_ROOT })
  }
  if (locks !== null) candidates.push({ label: 'the pinned SDK', path: cache.androidSdk })
  candidates.push({ label: 'the default SDK folder', path: defaultSdkFolder(home, platform) })
  const lacking: string[] = []
  for (const candidate of candidates) {
    if (!(await isFolder(candidate.path))) continue
    const missing = await missingSdkPackages(candidate.path, sdkPackages)
    if (missing.length === 0) return { ok: true, path: candidate.path }
    lacking.push(`${candidate.label} (${candidate.path}) lacks ${missing.join(', ')}`)
  }
  const setup =
    locks === null
      ? 'set ANDROID_HOME to an SDK holding them'
      : `set ANDROID_HOME to an SDK holding them, or run stellar-build android setup --lock ` +
        `${locks.lock} --sdk-lock ${locks.sdkLock}`
  if (lacking.length === 0) return { ok: false, problems: [`no Android SDK: ${setup}`] }
  return { ok: false, problems: [...lacking, `no Android SDK holds every package: ${setup}`] }
}

/** Returns the SDK folder Android Studio installs into: `~/Library/Android/sdk` on macOS, else `~/Android/Sdk`. */
export function defaultSdkFolder(home: string, platform: NodeJS.Platform): string {
  return platform === 'darwin' ? join(home, 'Library/Android/sdk') : join(home, 'Android/Sdk')
}

function androidStudioJdks(home: string, platform: NodeJS.Platform): string[] {
  if (platform === 'darwin') {
    return ['/Applications/Android Studio.app/Contents/jbr/Contents/Home']
  }
  return ['/opt/android-studio/jbr', join(home, 'android-studio/jbr')]
}

/** Returns a package's folder in an SDK: `ndk;27.1.12297006` is `ndk/27.1.12297006`. */
export function sdkPackageFolder(sdk: string, sdkPackage: string): string {
  return join(sdk, ...sdkPackage.split(';'))
}

/**
 * Returns the packages an SDK lacks. A package is there when its folder holds the `package.xml`
 * sdkmanager writes or the `source.properties` every archive holds.
 */
export async function missingSdkPackages(
  sdk: string,
  sdkPackages: readonly string[],
): Promise<string[]> {
  const missing: string[] = []
  for (const sdkPackage of sdkPackages) {
    const folder = sdkPackageFolder(sdk, sdkPackage)
    const found =
      (await isFile(join(folder, 'package.xml'))) ||
      (await isFile(join(folder, 'source.properties')))
    if (!found) missing.push(sdkPackage)
  }
  return missing
}

/** Returns the major version a JDK's `release` file names (`JAVA_VERSION="17.0.21"`), or null. */
export async function javaMajorVersion(javaHome: string): Promise<number | null> {
  let text: string
  try {
    text = await readFile(join(javaHome, 'release'), 'utf8')
  } catch (error) {
    if (isErrorCode(error, 'ENOENT') || isErrorCode(error, 'ENOTDIR')) return null
    throw error
  }
  const found = /^JAVA_VERSION="(\d+)/m.exec(text)
  return found?.[1] === undefined ? null : Number(found[1])
}

/**
 * Returns the lock's JDK for `host`: an `unpack` entry named `jdk-<major>-*`, such as
 * `jdk-17-macos-arm64`.
 */
export function pinnedJdkEntry(
  files: readonly PinnedFile[],
  major: number,
  host: Host | null,
): PinnedFile | null {
  return (
    selectFiles(files, { names: 'all', groups: 'all', host }).find(
      file => file.name.startsWith(`jdk-${major}-`) && file.install.kind === 'unpack',
    ) ?? null
  )
}

/**
 * Returns a JDK's home in its unpacked archive: macOS's Temurin archive holds a bundle with the home at
 * `Contents/Home`, and Linux's holds the home itself.
 */
export function jdkHome(unpackedFolder: string, platform: NodeJS.Platform): string {
  return platform === 'darwin' ? join(unpackedFolder, 'Contents/Home') : unpackedFolder
}

async function pinnedJdkHome(
  env: NodeJS.ProcessEnv,
  lockPath: string,
  major: number,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const lock = await readLock(lockPath)
  if (!lock.ok) return null
  const entry = pinnedJdkEntry(lock.files, major, detectHost(process.platform, process.arch))
  if (entry === null || entry.download === null || entry.install.kind !== 'unpack') return null
  const cache = cacheFolders(env, env.HOME || homedir())
  const folderName = unpackedFolderName(entry.download.sha256, entry.install.stripSingleTopFolder)
  return jdkHome(join(cache.unpacked, folderName), platform)
}

async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}
