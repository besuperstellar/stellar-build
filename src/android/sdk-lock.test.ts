import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Sha256Schema } from '../pinned-files/lock.ts'
import {
  AndroidSdkLockSchema,
  groupSdkArchives,
  planSdkLock,
  type ResolvedSdkPackage,
  SdkPackagePathSchema,
  sdkEntryName,
} from './sdk-lock.ts'
import { remotePackageBody, sdkArchives } from './sdk-repository.ts'

const fixtures = join(import.meta.dirname, '../../test/fixtures/android')
const manifest = await readFile(join(fixtures, 'repository2-3.xml'), 'utf8')
const manifestUrl = 'https://dl.google.com/android/repository/repository2-3.xml'
const allHosts = ['macos-arm64', 'macos-x86_64', 'linux-x86_64'] as const
const sha = (digit: string) => Sha256Schema.parse(digit.repeat(64))

function resolve(sdkPackage: string): ResolvedSdkPackage {
  const { archives } = groupSdkArchives(
    sdkArchives(remotePackageBody(manifest, sdkPackage) ?? ''),
    allHosts,
    manifestUrl,
  )
  return {
    sdkPackage,
    manifestUrl,
    manifestSha256: sha('a'),
    packageXml: `<${sdkPackage}/>`,
    archives,
  }
}

describe('groupSdkArchives', () => {
  it('gives one archive per address, with the hosts that unpack it', () => {
    const ndk = resolve('ndk;27.1.12297006')
    expect(ndk.archives.map(({ url, hosts }) => ({ url, hosts }))).toEqual([
      {
        url: 'https://dl.google.com/android/repository/android-ndk-r27b-darwin.zip',
        hosts: ['macos-arm64', 'macos-x86_64'],
      },
      {
        url: 'https://dl.google.com/android/repository/android-ndk-r27b-linux.zip',
        hosts: ['linux-x86_64'],
      },
    ])
  })

  it('names the hosts without an archive', () => {
    const archives = sdkArchives(remotePackageBody(manifest, 'ndk;27.1.12297006') ?? '').filter(
      archive => archive.hostOs !== 'linux',
    )
    expect(groupSdkArchives(archives, allHosts, manifestUrl).missingHosts).toEqual(['linux-x86_64'])
  })
})

describe('sdkEntryName', () => {
  it("names an archive by its package, and its OS and architecture when it's for one", () => {
    const names = (sdkPackage: string) =>
      resolve(sdkPackage).archives.map(({ archive }) => sdkEntryName(sdkPackage, archive))
    expect(names('platforms;android-36')).toEqual(['android-sdk-platforms-android-36'])
    expect(names('ndk;27.1.12297006')).toEqual([
      'android-sdk-ndk-27.1.12297006-macos',
      'android-sdk-ndk-27.1.12297006-linux',
    ])
    expect(names('emulator')).toEqual([
      'android-sdk-emulator-macos-arm64',
      'android-sdk-emulator-macos-x86_64',
      'android-sdk-emulator-linux-x86_64',
    ])
  })
})

describe('planSdkLock', () => {
  it('adds an android entry per archive, and the package with its entries per host', () => {
    const ndk = resolve('ndk;27.1.12297006')
    const platform = resolve('platforms;android-36')
    const downloads = new Map([
      [ndk.archives[0]?.url ?? '', { sha256: sha('1'), sizeInBytes: 10 }],
      [ndk.archives[1]?.url ?? '', { sha256: sha('2'), sizeInBytes: 20 }],
      [platform.archives[0]?.url ?? '', { sha256: sha('3'), sizeInBytes: 30 }],
    ])
    const planned = planSdkLock(
      { files: [{ name: 'zzz', url: 'https://example.com/z', sha256: sha('9'), size: 1 }] },
      { packages: {} },
      [platform, ndk],
      downloads,
    )
    if (!planned.ok) throw new Error(planned.problems.join('\n'))
    expect(planned.lock.files).toEqual([
      {
        name: 'android-sdk-ndk-27.1.12297006-linux',
        group: 'android',
        hosts: ['linux-x86_64'],
        url: 'https://dl.google.com/android/repository/android-ndk-r27b-linux.zip',
        sha256: sha('2'),
        size: 20,
      },
      {
        name: 'android-sdk-ndk-27.1.12297006-macos',
        group: 'android',
        hosts: ['macos-arm64', 'macos-x86_64'],
        url: 'https://dl.google.com/android/repository/android-ndk-r27b-darwin.zip',
        sha256: sha('1'),
        size: 10,
      },
      {
        name: 'android-sdk-platforms-android-36',
        group: 'android',
        url: 'https://dl.google.com/android/repository/platform-36_r02.zip',
        sha256: sha('3'),
        size: 30,
      },
      { name: 'zzz', url: 'https://example.com/z', sha256: sha('9'), size: 1 },
    ])
    expect(Object.keys(planned.sdkLock.packages)).toEqual([
      'ndk;27.1.12297006',
      'platforms;android-36',
    ])
    expect(planned.sdkLock.packages['ndk;27.1.12297006']).toEqual({
      manifest: manifestUrl,
      manifestSha256: sha('a'),
      packageXml: '<ndk;27.1.12297006/>',
      entries: {
        'macos-arm64': 'android-sdk-ndk-27.1.12297006-macos',
        'macos-x86_64': 'android-sdk-ndk-27.1.12297006-macos',
        'linux-x86_64': 'android-sdk-ndk-27.1.12297006-linux',
      },
    })
    expect(AndroidSdkLockSchema.safeParse(planned.sdkLock).success).toBe(true)
  })

  it('keeps the hosts a run for some hosts leaves out, in the lock and the SDK lock', () => {
    const ndk = resolve('ndk;27.1.12297006')
    const downloads = new Map([
      [ndk.archives[0]?.url ?? '', { sha256: sha('1'), sizeInBytes: 10 }],
      [ndk.archives[1]?.url ?? '', { sha256: sha('2'), sizeInBytes: 20 }],
    ])
    const everyHost = planSdkLock({ files: [] }, { packages: {} }, [ndk], downloads)
    if (!everyHost.ok) throw new Error(everyHost.problems.join('\n'))
    const { archives } = groupSdkArchives(
      sdkArchives(remotePackageBody(manifest, 'ndk;27.1.12297006') ?? ''),
      ['macos-arm64'],
      manifestUrl,
    )
    const oneHost = planSdkLock(
      everyHost.lock,
      everyHost.sdkLock,
      [{ ...ndk, packageXml: '<relocked/>', archives }],
      downloads,
    )
    if (!oneHost.ok) throw new Error(oneHost.problems.join('\n'))
    expect(oneHost.lock).toEqual(everyHost.lock)
    expect(oneHost.sdkLock.packages['ndk;27.1.12297006']).toEqual({
      manifest: manifestUrl,
      manifestSha256: sha('a'),
      packageXml: '<relocked/>',
      entries: {
        'macos-arm64': 'android-sdk-ndk-27.1.12297006-macos',
        'macos-x86_64': 'android-sdk-ndk-27.1.12297006-macos',
        'linux-x86_64': 'android-sdk-ndk-27.1.12297006-linux',
      },
    })
  })

  it('reports an archive that was not downloaded', () => {
    expect(
      planSdkLock({ files: [] }, { packages: {} }, [resolve('platforms;android-36')], new Map()),
    ).toEqual({
      ok: false,
      problems: [
        "platforms;android-36: https://dl.google.com/android/repository/platform-36_r02.zip wasn't downloaded",
      ],
    })
  })
})

describe('SdkPackagePathSchema', () => {
  it('takes package paths and refuses . and .. segments', () => {
    for (const path of [
      'ndk;27.1.12297006',
      'platform-tools',
      'system-images;android-36;google_apis;arm64-v8a',
    ]) {
      expect(SdkPackagePathSchema.safeParse(path).success).toBe(true)
    }
    for (const path of ['..', 'ndk;..', 'ndk;.;x', 'ndk/27', 'ndk;', ';ndk']) {
      expect(SdkPackagePathSchema.safeParse(path).success).toBe(false)
    }
  })
})
