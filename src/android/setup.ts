import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { unpackZip } from '../archives/unpack.ts'
import { isErrorCode } from '../errors.ts'
import type { CacheFolders } from '../pinned-files/cache.ts'
import { type Host, type PinnedFile, type Sha256, Sha256Schema } from '../pinned-files/lock.ts'
import type { AndroidSdkLock } from './sdk-lock.ts'
import { sdkPackageFolder } from './toolchain.ts'

/** The stamp in each package folder `android setup` writes, naming what the folder holds. */
export const PACKAGE_STAMP = '.stellar-build-package.json'

export const PackageStampSchema = z.strictObject({
  archiveSha256: Sha256Schema,
  packageXmlSha256: Sha256Schema,
})
export type PackageStamp = z.infer<typeof PackageStampSchema>

export type SdkPackageInstall = {
  sdkPackage: string
  entryName: string
  archiveSha256: Sha256
  packageXml: string
  stamp: PackageStamp
  /** The folder held a package from another archive or `package.xml`. */
  replaces: boolean
}

export type AndroidSetupPlan = {
  install: SdkPackageInstall[]
  unchanged: string[]
  problems: string[]
}

/**
 * Plans the SDK packages. A package is installed from its cached archive unless the stamp in its
 * folder names its archive and `package.xml`. `stamps` gives each package's stamp, or null when
 * its folder has none.
 */
export function planAndroidSetup(
  sdkLock: AndroidSdkLock,
  files: readonly PinnedFile[],
  host: Host | null,
  stamps: ReadonlyMap<string, PackageStamp | null>,
): AndroidSetupPlan {
  const plan: AndroidSetupPlan = { install: [], unchanged: [], problems: [] }
  for (const [sdkPackage, locked] of Object.entries(sdkLock.packages)) {
    const entryName = host === null ? undefined : locked.entries[host]
    if (entryName === undefined) {
      plan.problems.push(`${sdkPackage} has no archive for ${host ?? 'this computer'}`)
      continue
    }
    const entry = files.find(file => file.name === entryName)
    if (entry?.download === undefined || entry.download === null) {
      plan.problems.push(`${sdkPackage}: the lock has no downloaded entry ${entryName}`)
      continue
    }
    const stamp: PackageStamp = {
      archiveSha256: entry.download.sha256,
      packageXmlSha256: sha256Text(locked.packageXml),
    }
    const present = stamps.get(sdkPackage) ?? null
    if (
      present !== null &&
      present.archiveSha256 === stamp.archiveSha256 &&
      present.packageXmlSha256 === stamp.packageXmlSha256
    ) {
      plan.unchanged.push(sdkPackage)
      continue
    }
    plan.install.push({
      sdkPackage,
      entryName,
      archiveSha256: entry.download.sha256,
      packageXml: locked.packageXml,
      stamp,
      replaces: present !== null,
    })
  }
  return plan
}

/** Reads each package's stamp in the SDK. A missing or unreadable stamp is null. */
export async function readPackageStamps(
  sdk: string,
  sdkPackages: readonly string[],
): Promise<Map<string, PackageStamp | null>> {
  const stamps = new Map<string, PackageStamp | null>()
  for (const sdkPackage of sdkPackages) {
    let text: string
    try {
      text = await readFile(join(sdkPackageFolder(sdk, sdkPackage), PACKAGE_STAMP), 'utf8')
    } catch (error) {
      if (!isErrorCode(error, 'ENOENT') && !isErrorCode(error, 'ENOTDIR')) throw error
      stamps.set(sdkPackage, null)
      continue
    }
    let json: unknown = null
    try {
      json = JSON.parse(text)
    } catch {}
    const parsed = PackageStampSchema.safeParse(json)
    stamps.set(sdkPackage, parsed.success ? parsed.data : null)
  }
  return stamps
}

/**
 * Unpacks a package from its cached archive into a folder beside its place, writes its
 * `package.xml` and stamp there, then moves it into place, so a package folder holds a whole
 * package or none.
 */
export async function installSdkPackage(
  cache: CacheFolders,
  install: SdkPackageInstall,
): Promise<void> {
  const target = sdkPackageFolder(cache.androidSdk, install.sdkPackage)
  await mkdir(dirname(target), { recursive: true })
  const unpacked = join(dirname(target), `.${basename(target)}.${randomUUID()}.new`)
  try {
    await unpackZip(join(cache.files, install.archiveSha256), unpacked, {
      stripSingleTopFolder: true,
    })
    await writeFile(join(unpacked, 'package.xml'), install.packageXml)
    await writeFile(join(unpacked, PACKAGE_STAMP), `${JSON.stringify(install.stamp, null, 2)}\n`)
    const aside = join(dirname(target), `.${basename(target)}.${randomUUID()}.old`)
    try {
      await rename(target, aside)
    } catch (error) {
      if (!isErrorCode(error, 'ENOENT')) throw error
    }
    try {
      await rename(unpacked, target)
    } catch (error) {
      // Another process installed a package into target between the two renames.
      if (!isErrorCode(error, 'ENOTEMPTY') && !isErrorCode(error, 'EEXIST')) throw error
    }
    await rm(aside, { recursive: true, force: true })
  } finally {
    await rm(unpacked, { recursive: true, force: true })
  }
}

function sha256Text(text: string): Sha256 {
  return Sha256Schema.parse(createHash('sha256').update(text).digest('hex'))
}
