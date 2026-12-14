import { execFile } from 'node:child_process'
import { access, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileSource, type RandomAccessSource } from '../archives/random-access-source.ts'
import {
  readZipEntries,
  readZipEntryBytes,
  readZipEntryDataOffset,
  type ZipEntry,
} from '../archives/zip-reader.ts'
import { type NativeLibrary, readNativeLibrary } from '../native-library/native-library.ts'
import { dexClassNames } from './dex.ts'
import {
  declaredNativeLibraries,
  godotPlugins,
  launcherActivities,
  type ManifestTree,
  manifestPermissions,
  parseAapt2Xmltree,
  parseManifestXml,
} from './manifest.ts'

/** A native library in an APK or `.aar`. */
export type PackagedNativeLibrary = {
  /** The library's path in the package, such as `lib/arm64-v8a/libmain.so`. */
  path: string
  /** The folder above the library, such as `arm64-v8a`. */
  abi: string
  /** The library is stored uncompressed, so Android loads it in place. */
  stored: boolean
  /** Where the library's data starts in an APK; null in an `.aar`. */
  dataOffset: number | null
  headers: NativeLibrary | { problem: string }
}

/** What an APK or `.aar` holds, for the checks of `inspectionProblems` and of each repository. */
export type InspectedPackage = {
  kind: 'apk' | 'aar'
  manifest: ManifestTree
  /** `<manifest package>`. */
  packageName: string | null
  /** Activities and activity aliases with a MAIN action and a LAUNCHER category. */
  launcherActivities: { name: string; exported: boolean | null }[]
  /** `<uses-permission>` names. */
  permissions: string[]
  /** Each `org.godotengine.plugin.v2.<name>` meta-data entry: the plugin's name and its class. */
  godotPlugins: ReadonlyMap<string, string>
  /** `<uses-native-library>` names. */
  declaredNativeLibraries: { name: string; required: boolean }[]
  /** The classes the package defines, as `com/example/Name`. */
  classes: Set<string>
  nativeLibraries: PackagedNativeLibrary[]
  /** Every member of the package. */
  entries: ZipEntry[]
}

/**
 * Reads an APK or an `.aar` (by its extension). An APK's binary manifest is read through
 * `aapt2 dump xmltree`, so an APK needs `tools.aapt2`; an `.aar`'s is plain XML.
 */
export async function inspectAndroidPackage(
  path: string,
  tools: { aapt2: string | null },
): Promise<InspectedPackage> {
  const kind = path.toLowerCase().endsWith('.aar') ? 'aar' : 'apk'
  const source = await fileSource(path)
  const entries = await readZipEntries(source)
  const byName = new Map(entries.map(entry => [entry.name, entry]))
  let manifest: ManifestTree
  if (kind === 'aar') {
    const entry = byName.get('AndroidManifest.xml')
    if (entry === undefined) throw new Error(`${path} has no AndroidManifest.xml`)
    manifest = parseManifestXml(new TextDecoder().decode(await readZipEntryBytes(source, entry)))
  } else {
    if (tools.aapt2 === null) {
      throw new Error(`reading ${path}'s manifest needs aapt2: set ANDROID_HOME, or pass --aapt2`)
    }
    manifest = parseAapt2Xmltree(await runAapt2Xmltree(tools.aapt2, path))
  }
  const classes = new Set<string>()
  if (kind === 'apk') {
    for (const entry of entries) {
      if (!/^classes\d*\.dex$/.test(entry.name)) continue
      const names = dexClassNames(await readZipEntryBytes(source, entry), `${path}!${entry.name}`)
      for (const name of names) classes.add(name)
    }
  } else {
    const jar = byName.get('classes.jar')
    if (jar !== undefined) {
      const jarSource = bytesSource(await readZipEntryBytes(source, jar), `${path}!classes.jar`)
      for (const entry of await readZipEntries(jarSource)) {
        if (entry.kind === 'file' && entry.name.endsWith('.class')) {
          classes.add(entry.name.slice(0, -'.class'.length))
        }
      }
    }
  }
  const nativeLibraries: PackagedNativeLibrary[] = []
  for (const entry of entries) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.so')) continue
    const parts = entry.name.split('/')
    nativeLibraries.push({
      path: entry.name,
      abi: parts.at(-2) ?? '',
      stored: entry.method === 'stored',
      dataOffset: kind === 'apk' ? await readZipEntryDataOffset(source, entry) : null,
      headers: readNativeLibrary(await readZipEntryBytes(source, entry)),
    })
  }
  return {
    kind,
    manifest,
    packageName: manifest.attributes.package ?? null,
    launcherActivities: launcherActivities(manifest),
    permissions: manifestPermissions(manifest),
    godotPlugins: godotPlugins(manifest),
    declaredNativeLibraries: declaredNativeLibraries(manifest),
    classes,
    nativeLibraries,
    entries,
  }
}

/** Returns the highest version's `build-tools/<version>/aapt2` in an SDK, or null. */
export async function findAapt2(androidHome: string): Promise<string | null> {
  let versions: string[]
  try {
    versions = await readdir(join(androidHome, 'build-tools'))
  } catch {
    return null
  }
  const ordered = versions.toSorted(compareVersions).reverse()
  for (const version of ordered) {
    const candidate = join(androidHome, 'build-tools', version, 'aapt2')
    try {
      await access(candidate)
      return candidate
    } catch {}
  }
  return null
}

function compareVersions(left: string, right: string): number {
  const leftParts = left.split(/[.-]/)
  const rightParts = right.split(/[.-]/)
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
    const leftPart = leftParts[index] ?? ''
    const rightPart = rightParts[index] ?? ''
    const difference =
      /^\d+$/.test(leftPart) && /^\d+$/.test(rightPart)
        ? Number(leftPart) - Number(rightPart)
        : leftPart.localeCompare(rightPart)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * Returns an inspected package as JSON: sets as sorted arrays, the plugins as an object, and each
 * library's exported symbols sorted.
 */
export function inspectedPackageJson(inspected: InspectedPackage): unknown {
  return {
    ...inspected,
    godotPlugins: Object.fromEntries(inspected.godotPlugins),
    classes: [...inspected.classes].sort(),
    nativeLibraries: inspected.nativeLibraries.map(library => ({
      ...library,
      headers: nativeLibraryJson(library.headers),
    })),
  }
}

function nativeLibraryJson(headers: NativeLibrary | { problem: string }): unknown {
  if ('problem' in headers) return headers
  if (headers.format === 'elf') {
    return { ...headers, exportedSymbols: [...headers.exportedSymbols].sort() }
  }
  return {
    ...headers,
    architectures: headers.architectures.map(architecture => ({
      ...architecture,
      exportedSymbols: [...architecture.exportedSymbols].sort(),
    })),
  }
}

function runAapt2Xmltree(aapt2: string, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      aapt2,
      ['dump', 'xmltree', path, '--file', 'AndroidManifest.xml'],
      { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
      (error, stdout, stderr) => {
        if (error === null) resolve(stdout)
        else
          reject(
            new Error(`${aapt2} dump xmltree ${path} failed: ${stderr.trim() || error.message}`),
          )
      },
    )
  })
}

function bytesSource(bytes: Uint8Array, name: string): RandomAccessSource {
  return {
    name,
    sizeInBytes: bytes.length,
    async read(offset, length) {
      if (offset < 0 || offset + length > bytes.length) {
        throw new Error(`${name}: a read of ${length} bytes at ${offset} passes its end`)
      }
      return bytes.subarray(offset, offset + length)
    },
  }
}
