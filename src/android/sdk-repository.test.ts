import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  packageXmlFromManifest,
  remotePackageBody,
  sdkArchives,
  sdkManifestPath,
  selectSdkArchive,
} from './sdk-repository.ts'

const fixtures = join(import.meta.dirname, '../../test/fixtures/android')
const manifest = await readFile(join(fixtures, 'repository2-3.xml'), 'utf8')

describe('packageXmlFromManifest', () => {
  it("gives the package.xml android_setup.py's package_xml gives", async () => {
    for (const [sdkPackage, file] of [
      ['platforms;android-36', 'platforms-android-36.xml'],
      ['ndk;27.1.12297006', 'ndk.xml'],
      ['platform-tools', 'platform-tools.xml'],
      ['emulator', 'emulator.xml'],
    ] as const) {
      expect(packageXmlFromManifest(manifest, sdkPackage)).toBe(
        await readFile(join(fixtures, 'package-xml', file), 'utf8'),
      )
    }
  })

  it('gives null for a package the manifest lacks', () => {
    expect(packageXmlFromManifest(manifest, 'ndk;1.0.0')).toBeNull()
  })
})

describe('remotePackageBody', () => {
  it("takes the stable channel's body of a package listed twice", () => {
    expect(remotePackageBody(manifest, 'platform-tools')).toContain('<micro>3</micro>')
  })
})

describe('selectSdkArchive', () => {
  it("chooses each host's archive by OS and architecture", () => {
    const chosen = (sdkPackage: string) =>
      (['macos-arm64', 'macos-x86_64', 'linux-x86_64'] as const).map(
        host =>
          selectSdkArchive(sdkArchives(remotePackageBody(manifest, sdkPackage) ?? ''), host)?.url,
      )
    expect(chosen('platforms;android-36')).toEqual([
      'platform-36_r02.zip',
      'platform-36_r02.zip',
      'platform-36_r02.zip',
    ])
    expect(chosen('ndk;27.1.12297006')).toEqual([
      'android-ndk-r27b-darwin.zip',
      'android-ndk-r27b-darwin.zip',
      'android-ndk-r27b-linux.zip',
    ])
    expect(chosen('emulator')).toEqual([
      'emulator-darwin_aarch64-16970787.zip',
      'emulator-darwin_x64-16970787.zip',
      'emulator-linux_x64-16970787.zip',
    ])
  })

  it('reads the size and SHA-1 of an archive', () => {
    const [platform] = sdkArchives(remotePackageBody(manifest, 'platforms;android-36') ?? '')
    expect(platform).toEqual({
      url: 'platform-36_r02.zip',
      sha1: '2c1a80dd4d9f7d0e6dd336ec603d9b5c55a6f576',
      sizeInBytes: 65878410,
      hostOs: null,
      hostArch: null,
    })
  })
})

describe('sdkManifestPath', () => {
  it('names the system images manifest of a tag, and repository2-3.xml for the rest', () => {
    expect(sdkManifestPath('system-images;android-36;google_apis;arm64-v8a')).toBe(
      'sys-img/google_apis/sys-img2-3.xml',
    )
    expect(sdkManifestPath('ndk;27.1.12297006')).toBe('repository2-3.xml')
  })
})
