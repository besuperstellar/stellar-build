import type { Host } from '../pinned-files/lock.ts'

/** Google's SDK repository, which holds `repository2-3.xml` and the package archives. */
export const GOOGLE_SDK_REPOSITORY = 'https://dl.google.com/android/repository/'

const COMMON_NAMESPACE = 'http://schemas.android.com/repository/android/common/02'
const STABLE_CHANNEL = 'channel-0'

/** One archive of an SDK package, as the repository manifest lists it. */
export type SdkArchive = {
  /** The archive's address, relative to the manifest's or absolute. */
  url: string
  sha1: string
  sizeInBytes: number
  /** `macosx`, `linux` or `windows`, or null for an archive every OS unpacks. */
  hostOs: string | null
  /** `aarch64` or `x64`, or null for an archive every architecture unpacks. */
  hostArch: string | null
}

const HOST_PLATFORMS: Record<Host, { os: string; arch: string }> = {
  'macos-arm64': { os: 'macosx', arch: 'aarch64' },
  'macos-x86_64': { os: 'macosx', arch: 'x64' },
  'linux-x86_64': { os: 'linux', arch: 'x64' },
}

/**
 * Returns the manifest that lists an SDK package, relative to the repository: system images have
 * one per tag (`sys-img/google_apis/sys-img2-3.xml`), and everything else is in `repository2-3.xml`.
 */
export function sdkManifestPath(sdkPackage: string): string {
  const parts = sdkPackage.split(';')
  if (parts[0] === 'system-images' && parts[2] !== undefined) {
    return `sys-img/${parts[2]}/sys-img2-3.xml`
  }
  return 'repository2-3.xml'
}

/**
 * Returns the body of a package's `<remotePackage>`: the stable channel's when the manifest lists
 * the package more than once, else the first. Returns null when the manifest doesn't list it.
 */
export function remotePackageBody(manifest: string, sdkPackage: string): string | null {
  const pattern = new RegExp(
    `<remotePackage path="${escapeRegExp(sdkPackage)}"[^>]*>([\\s\\S]*?)</remotePackage>`,
    'g',
  )
  const bodies = [...manifest.matchAll(pattern)].map(found => found[1] ?? '')
  const stable = bodies.find(body => body.includes(`<channelRef ref="${STABLE_CHANNEL}"/>`))
  return stable ?? bodies[0] ?? null
}

/** Returns every archive a `<remotePackage>` body lists. */
export function sdkArchives(body: string): SdkArchive[] {
  return [...body.matchAll(/<archive>([\s\S]*?)<\/archive>/g)].flatMap(found => {
    const archive = found[1] ?? ''
    const complete = /<complete>([\s\S]*?)<\/complete>/.exec(archive)?.[1] ?? ''
    const url = /<url>([^<]+)<\/url>/.exec(complete)?.[1]
    const sha1 = /<checksum type="sha1">([0-9a-f]+)<\/checksum>/.exec(complete)?.[1]
    const size = /<size>(\d+)<\/size>/.exec(complete)?.[1]
    if (url === undefined || sha1 === undefined || size === undefined) return []
    return [
      {
        url,
        sha1,
        sizeInBytes: Number(size),
        hostOs: /<host-os>([^<]+)<\/host-os>/.exec(archive)?.[1] ?? null,
        hostArch: /<host-arch>([^<]+)<\/host-arch>/.exec(archive)?.[1] ?? null,
      },
    ]
  })
}

/** Returns the first archive `host` unpacks: one naming its OS or none, and its architecture or none. */
export function selectSdkArchive(archives: readonly SdkArchive[], host: Host): SdkArchive | null {
  const { os, arch } = HOST_PLATFORMS[host]
  return (
    archives.find(
      archive =>
        (archive.hostOs === null || archive.hostOs === os) &&
        (archive.hostArch === null || archive.hostArch === arch),
    ) ?? null
  )
}

/**
 * Returns the `package.xml` sdkmanager writes into a package's folder: a `<common:repository>` root,
 * with the namespaces of the manifest's root and whatever prefix the manifest gives the common
 * namespace, holding the licenses the package uses and its `<remotePackage>` body as a
 * `<localPackage>`, without archives or channel. Returns null when the manifest doesn't list the
 * package.
 */
export function packageXmlFromManifest(manifest: string, sdkPackage: string): string | null {
  const body = remotePackageBody(manifest, sdkPackage)
  const root = /<[\w-]+:[\w-]+[^>]*xmlns[^>]*>/.exec(manifest)?.[0]
  if (body === null || root === undefined) return null
  const namespaces = new Map(
    [...root.matchAll(/xmlns:([\w-]+)="([^"]+)"/g)].map(found => [found[1] ?? '', found[2] ?? '']),
  )
  let common = [...namespaces].find(([, uri]) => uri === COMMON_NAMESPACE)?.[0]
  if (common === undefined) {
    common = 'common'
    namespaces.set(common, COMMON_NAMESPACE)
  }
  const declarations = [...namespaces].map(([prefix, uri]) => `xmlns:${prefix}="${uri}"`).join(' ')
  const localBody = body
    .replace(/<archives>[\s\S]*?<\/archives>/g, '')
    .replace(/<channelRef[^>]*\/>/g, '')
  const licenses = [
    ...new Set(
      [...localBody.matchAll(/<uses-license ref="([^"]+)"/g)].map(found => found[1] ?? ''),
    ),
  ].sort()
  const licenseText = licenses
    .map(
      name =>
        new RegExp(`<license id="${escapeRegExp(name)}"[\\s\\S]*?</license>`).exec(manifest)?.[0] ??
        '',
    )
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<${common}:repository ${declarations}>${licenseText}` +
    `<localPackage path="${sdkPackage}" obsolete="false">${localBody}</localPackage></${common}:repository>`
  )
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
