import { z } from 'zod'
import {
  type Host,
  HostSchema,
  type LockEntry,
  LockEntrySchema,
  type LockFile,
  type Sha256,
  Sha256Schema,
} from '../pinned-files/lock.ts'
import { planLockEntry } from '../pinned-files/plan-lock-entry.ts'
import { type SdkArchive, selectSdkArchive } from './sdk-repository.ts'

/** The lock group of the JDK and the SDK archives. */
export const ANDROID_GROUP = 'android'

export const DEFAULT_SDK_LOCK = 'android-sdk.lock.json'

/**
 * An SDK package path, such as `ndk;27.1.12297006`: segments of letters, digits, `.`, `_` and `-`
 * between semicolons, none of them `.` or `..`, since each segment names a folder in the SDK.
 */
export const SdkPackagePathSchema = z
  .string()
  .regex(
    /^(?!\.\.?(?:;|$))(?!.*;\.\.?(?:;|$))[A-Za-z0-9._-]+(?:;[A-Za-z0-9._-]+)*$/,
    'must be an SDK package path, such as ndk;27.1.12297006',
  )

export const AndroidSdkLockSchema = z.strictObject({
  $schema: z.string().optional(),
  about: z.string().optional(),
  packages: z.record(
    SdkPackagePathSchema,
    z.strictObject({
      /** The repository manifest that listed the package when it was locked. */
      manifest: z.url(),
      manifestSha256: Sha256Schema,
      /** The `package.xml` that setup writes into the package's folder. */
      packageXml: z.string(),
      /** The pinned-files.json entry holding the package's archive, per host. */
      entries: z.partialRecord(HostSchema, z.string().min(1)),
    }),
  ),
})
export type AndroidSdkLock = z.infer<typeof AndroidSdkLockSchema>

export const SDK_LOCK_ABOUT =
  'Android SDK packages, written by stellar-build android lock-sdk. Each names its archive in ' +
  'pinned-files.json per host, and the package.xml stellar-build android setup writes beside it.'

/** An SDK package as the repository manifest describes it, with its archive for each host. */
export type ResolvedSdkPackage = {
  sdkPackage: string
  manifestUrl: string
  manifestSha256: Sha256
  packageXml: string
  archives: { archive: SdkArchive; url: string; hosts: Host[] }[]
}

/**
 * Returns the archives of a package for `hosts`, each with its absolute address and the hosts that
 * unpack it, or the hosts the package has no archive for.
 */
export function groupSdkArchives(
  archives: readonly SdkArchive[],
  hosts: readonly Host[],
  manifestUrl: string,
): { archives: ResolvedSdkPackage['archives']; missingHosts: Host[] } {
  const grouped = new Map<string, { archive: SdkArchive; url: string; hosts: Host[] }>()
  const missingHosts: Host[] = []
  for (const host of hosts) {
    const archive = selectSdkArchive(archives, host)
    if (archive === null) {
      missingHosts.push(host)
      continue
    }
    const url = new URL(archive.url, manifestUrl).href
    const group = grouped.get(url) ?? { archive, url, hosts: [] }
    group.hosts.push(host)
    grouped.set(url, group)
  }
  return { archives: [...grouped.values()], missingHosts }
}

/**
 * Returns the lock entry name of a package's archive: `android-sdk-` and the package path with `-`
 * for `;`, then the archive's OS (`macos`, `linux`) and architecture (`arm64`, `x86_64`) when it
 * names them.
 */
export function sdkEntryName(sdkPackage: string, archive: SdkArchive): string {
  const os = archive.hostOs === null ? null : (ENTRY_OS_NAMES.get(archive.hostOs) ?? archive.hostOs)
  const arch =
    archive.hostArch === null ? null : (ENTRY_ARCH_NAMES.get(archive.hostArch) ?? archive.hostArch)
  return ['android-sdk', sdkPackage.replaceAll(';', '-'), os, arch]
    .filter(part => part !== null)
    .join('-')
}

const ENTRY_OS_NAMES = new Map([['macosx', 'macos']])
const ENTRY_ARCH_NAMES = new Map([
  ['aarch64', 'arm64'],
  ['x64', 'x86_64'],
])

export type DownloadedArchive = { sha256: Sha256; sizeInBytes: number }

export type PlannedSdkLock =
  | { ok: true; lock: LockFile; sdkLock: AndroidSdkLock }
  | { ok: false; problems: string[] }

/**
 * Returns the lock with one `android` entry per archive, and the SDK lock with each package's
 * entries and `package.xml`, replacing what either held for these packages on these hosts. The
 * hosts `packages` leave out keep their entries, and an archive's entry keeps the hosts it named.
 * `downloads` gives each archive's SHA-256 and size by address.
 */
export function planSdkLock(
  lock: LockFile,
  sdkLock: AndroidSdkLock,
  packages: readonly ResolvedSdkPackage[],
  downloads: ReadonlyMap<string, DownloadedArchive>,
): PlannedSdkLock {
  let planned: LockFile = lock
  const problems: string[] = []
  const sdkPackages = { ...sdkLock.packages }
  for (const resolved of packages) {
    const entries: Partial<Record<Host, string>> = {
      ...sdkPackages[resolved.sdkPackage]?.entries,
    }
    for (const { archive, url, hosts } of resolved.archives) {
      const downloaded = downloads.get(url)
      if (downloaded === undefined) {
        problems.push(`${resolved.sdkPackage}: ${url} wasn't downloaded`)
        continue
      }
      const name = sdkEntryName(resolved.sdkPackage, archive)
      const lockedHosts = planned.files.find(file => file.name === name)?.hosts ?? []
      const entryHosts = HostSchema.options.filter(
        host => hosts.includes(host) || lockedHosts.includes(host),
      )
      const entry: LockEntry = LockEntrySchema.parse({
        name,
        group: ANDROID_GROUP,
        ...(archive.hostOs === null && archive.hostArch === null ? {} : { hosts: entryHosts }),
        url,
        sha256: downloaded.sha256,
        size: downloaded.sizeInBytes,
      })
      const next = planLockEntry(planned, entry, [])
      if (!next.ok) {
        problems.push(...next.problems)
        continue
      }
      planned = next.lock
      for (const host of hosts) entries[host] = entry.name
    }
    sdkPackages[resolved.sdkPackage] = {
      manifest: resolved.manifestUrl,
      manifestSha256: resolved.manifestSha256,
      packageXml: resolved.packageXml,
      entries,
    }
  }
  if (problems.length > 0) return { ok: false, problems }
  const sorted = Object.fromEntries(
    Object.entries(sdkPackages).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    ),
  )
  return {
    ok: true,
    lock: planned,
    sdkLock: { ...sdkLock, about: sdkLock.about ?? SDK_LOCK_ABOUT, packages: sorted },
  }
}
