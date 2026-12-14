import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { parseLock, Sha256Schema } from '../pinned-files/lock.ts'
import type { AndroidSdkLock } from './sdk-lock.ts'
import { planAndroidSetup } from './setup.ts'

const archive = Sha256Schema.parse('1'.repeat(64))
const parsed = parseLock({
  files: [
    {
      name: 'android-sdk-platform-tools-macos',
      group: 'android',
      hosts: ['macos-arm64'],
      url: 'https://example.com/platform-tools.zip',
      sha256: archive,
      size: 1,
    },
  ],
})
const files = parsed.ok ? parsed.files : []
const packageXml = '<platform-tools/>'
const packageXmlSha256 = Sha256Schema.parse(createHash('sha256').update(packageXml).digest('hex'))
const sdkLock: AndroidSdkLock = {
  packages: {
    'platform-tools': {
      manifest: 'https://example.com/repository2-3.xml',
      manifestSha256: archive,
      packageXml,
      entries: { 'macos-arm64': 'android-sdk-platform-tools-macos' },
    },
  },
}

describe('planAndroidSetup', () => {
  it('installs a package without a stamp', () => {
    const plan = planAndroidSetup(
      sdkLock,
      files,
      'macos-arm64',
      new Map([['platform-tools', null]]),
    )
    expect(plan).toEqual({
      install: [
        {
          sdkPackage: 'platform-tools',
          entryName: 'android-sdk-platform-tools-macos',
          archiveSha256: archive,
          packageXml,
          stamp: { archiveSha256: archive, packageXmlSha256 },
          replaces: false,
        },
      ],
      unchanged: [],
      problems: [],
    })
  })

  it('leaves a package with a matching stamp, and replaces one with a stamp naming another archive', () => {
    const matching = new Map([['platform-tools', { archiveSha256: archive, packageXmlSha256 }]])
    expect(planAndroidSetup(sdkLock, files, 'macos-arm64', matching)).toMatchObject({
      install: [],
      unchanged: ['platform-tools'],
    })
    const other = Sha256Schema.parse('2'.repeat(64))
    const another = new Map([['platform-tools', { archiveSha256: other, packageXmlSha256 }]])
    expect(planAndroidSetup(sdkLock, files, 'macos-arm64', another).install).toMatchObject([
      { sdkPackage: 'platform-tools', replaces: true },
    ])
  })

  it('reports a package without an archive for this host, or without its lock entry', () => {
    expect(planAndroidSetup(sdkLock, files, 'linux-x86_64', new Map()).problems).toEqual([
      'platform-tools has no archive for linux-x86_64',
    ])
    expect(planAndroidSetup(sdkLock, [], 'macos-arm64', new Map()).problems).toEqual([
      'platform-tools: the lock has no downloaded entry android-sdk-platform-tools-macos',
    ])
  })
})
