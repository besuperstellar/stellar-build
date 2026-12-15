import { createHash } from 'node:crypto'
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeAndroidPackages } from '../../test/support/android-packages.ts'
import { fakeJdk, fakeSdk } from '../../test/support/android-toolchain.ts'
import { serveBytes, startServer, type TestServer } from '../../test/support/http-server.ts'
import { buildTarGz } from '../../test/support/tar-builder.ts'
import { buildZip } from '../../test/support/zip-builder.ts'
import type { CommandContext, CommandHandler } from '../command.ts'
import { detectHost } from '../pinned-files/plan-fetch.ts'
import {
  androidInspectCommand,
  androidLockSdkCommand,
  androidSetupCommand,
  androidToolchainCommand,
} from './commands.ts'
import { PACKAGE_STAMP } from './setup.ts'

let server: TestServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sha1(bytes: Uint8Array): string {
  return createHash('sha1').update(bytes).digest('hex')
}

async function serve(files: Record<string, Uint8Array>): Promise<TestServer> {
  server = await startServer((request, response) => {
    const bytes = files[new URL(request.url ?? '/', 'http://x').pathname]
    if (bytes === undefined) {
      response.writeHead(404)
      response.end()
      return
    }
    serveBytes(request, response, bytes)
  })
  return server
}

async function scratch(): Promise<{ work: string; context: CommandContext }> {
  const work = await mkdtemp(join(tmpdir(), 'android-commands-'))
  return {
    work,
    context: {
      cwd: work,
      env: { HOME: join(work, 'home'), PATH: '', STELLAR_BUILD_CACHE: join(work, 'cache') },
      homeDirectory: join(work, 'home'),
      readStdin: async () => '',
    },
  }
}

describe('the android commands', () => {
  const handlers: [string, CommandHandler][] = [
    ['android lock-sdk', androidLockSdkCommand],
    ['android setup', androidSetupCommand],
    ['android toolchain', androidToolchainCommand],
    ['android inspect', androidInspectCommand],
  ]
  for (const [name, handler] of handlers) {
    it(`${name} prints its usage with --help`, async () => {
      const { context } = await scratch()
      const result = await handler(['--help'], context)
      expect(result).toMatchObject({ problems: [], usageError: false })
      expect(result.output[0]).toMatch(new RegExp(`^Usage: stellar-build ${name} `))
    })
  }
})

const platformZip = buildZip([
  { name: 'android-36/source.properties', content: 'Pkg.Revision=2\n' },
  { name: 'android-36/android.jar', content: 'jar' },
])
const ndkDarwinZip = buildZip([{ name: 'android-ndk-r27b/source.properties', content: 'darwin\n' }])
const ndkLinuxZip = buildZip([{ name: 'android-ndk-r27b/source.properties', content: 'linux\n' }])

function repositoryManifest(): string {
  const archive = (bytes: Uint8Array, url: string, os: string | null) => `
      <archive>
        <complete>
          <size>${bytes.length}</size>
          <checksum type="sha1">${sha1(bytes)}</checksum>
          <url>${url}</url>
        </complete>${os === null ? '' : `\n        <host-os>${os}</host-os>`}
      </archive>`
  return `<?xml version='1.0' encoding='utf-8'?>
<sdk:sdk-repository xmlns:sdk="http://schemas.android.com/sdk/android/repo/repository2/03" xmlns:common="http://schemas.android.com/repository/android/common/02">
  <license id="android-sdk-license" type="text">Terms</license>
  <remotePackage path="platforms;android-36">
    <display-name>Android SDK Platform 36</display-name>
    <uses-license ref="android-sdk-license"/>
    <channelRef ref="channel-0"/>
    <archives>${archive(platformZip, 'platform-36_r02.zip', null)}
    </archives>
  </remotePackage>
  <remotePackage path="ndk;27.1.12297006">
    <display-name>NDK (Side by side) 27.1.12297006</display-name>
    <uses-license ref="android-sdk-license"/>
    <channelRef ref="channel-0"/>
    <archives>${archive(ndkLinuxZip, 'ndk-linux.zip', 'linux')}${archive(ndkDarwinZip, 'ndk-darwin.zip', 'macosx')}
    </archives>
  </remotePackage>
</sdk:sdk-repository>
`
}

describe('androidLockSdkCommand', () => {
  it('pins each archive in the lock and each package in the SDK lock', async () => {
    const { work, context } = await scratch()
    const manifest = repositoryManifest()
    const { origin } = await serve({
      '/repository/repository2-3.xml': Buffer.from(manifest),
      '/repository/platform-36_r02.zip': platformZip,
      '/repository/ndk-linux.zip': ndkLinuxZip,
      '/repository/ndk-darwin.zip': ndkDarwinZip,
    })
    const result = await androidLockSdkCommand(
      ['platforms;android-36', 'ndk;27.1.12297006', '--repository', `${origin}/repository/`],
      context,
    )
    expect(result.problems).toEqual([])
    const lock = JSON.parse(await readFile(join(work, 'pinned-files.json'), 'utf8'))
    expect(lock.files.map((file: { name: string }) => file.name)).toEqual([
      'android-sdk-ndk-27.1.12297006-linux',
      'android-sdk-ndk-27.1.12297006-macos',
      'android-sdk-platforms-android-36',
    ])
    expect(lock.files[1]).toEqual({
      name: 'android-sdk-ndk-27.1.12297006-macos',
      group: 'android',
      hosts: ['macos-arm64', 'macos-x86_64'],
      url: `${origin}/repository/ndk-darwin.zip`,
      sha256: sha256(ndkDarwinZip),
      size: ndkDarwinZip.length,
    })
    const sdkLock = JSON.parse(await readFile(join(work, 'android-sdk.lock.json'), 'utf8'))
    expect(sdkLock.packages['platforms;android-36']).toMatchObject({
      manifest: `${origin}/repository/repository2-3.xml`,
      manifestSha256: sha256(manifest),
      entries: {
        'macos-arm64': 'android-sdk-platforms-android-36',
        'macos-x86_64': 'android-sdk-platforms-android-36',
        'linux-x86_64': 'android-sdk-platforms-android-36',
      },
    })
    expect(sdkLock.packages['platforms;android-36'].packageXml).toContain(
      '<localPackage path="platforms;android-36" obsolete="false">',
    )
  })

  it("refuses an archive with a SHA-1 other than the manifest's", async () => {
    const { work, context } = await scratch()
    const { origin } = await serve({
      '/repository/repository2-3.xml': Buffer.from(repositoryManifest()),
      '/repository/platform-36_r02.zip': ndkLinuxZip,
    })
    const result = await androidLockSdkCommand(
      ['platforms;android-36', '--repository', `${origin}/repository/`],
      context,
    )
    expect(result.problems[0]).toMatch(
      /platform-36_r02\.zip: got \d+ bytes with SHA-1 [0-9a-f]+, but the manifest lists/,
    )
    await expect(access(join(work, 'pinned-files.json'))).rejects.toThrow()
  })

  it('names a package the manifest lacks', async () => {
    const { context } = await scratch()
    const { origin } = await serve({
      '/repository/repository2-3.xml': Buffer.from(repositoryManifest()),
    })
    const result = await androidLockSdkCommand(
      ['cmake;3.22.1', '--repository', `${origin}/repository/`],
      context,
    )
    expect(result.problems).toEqual([
      `${origin}/repository/repository2-3.xml lists no package cmake;3.22.1`,
    ])
  })
})

describe('androidSetupCommand', () => {
  it('installs pinned packages and the JDK with no manifest request, then leaves them alone', async () => {
    const host = detectHost(process.platform, process.arch)
    if (host === null) return
    const { work, context } = await scratch()
    const jdkFolder =
      process.platform === 'darwin' ? 'jdk-17.0.21+9/Contents/Home/' : 'jdk-17.0.21+9/'
    const keytoolLog = join(work, 'keytool-arguments.txt')
    const jdk = buildTarGz([
      { name: `${jdkFolder}release`, type: '0', content: 'JAVA_VERSION="17.0.21"\n' },
      {
        name: `${jdkFolder}bin/keytool`,
        type: '0',
        mode: 0o755,
        content: `#!/bin/sh
echo "$@" > '${keytoolLog}'
while [ $# -gt 0 ]; do
  if [ "$1" = "-keystore" ]; then echo keystore > "$2"; fi
  shift
done
`,
      },
    ])
    const { origin, requests } = await serve({
      '/jdk.tar.gz': jdk,
      '/platform.zip': platformZip,
      '/ndk.zip': ndkDarwinZip,
    })
    const entry = (name: string, path: string, bytes: Uint8Array) => ({
      name,
      group: 'android',
      hosts: [host],
      url: `${origin}${path}`,
      sha256: sha256(bytes),
      size: bytes.length,
    })
    await writeFile(
      join(work, 'pinned-files.json'),
      JSON.stringify({
        files: [
          {
            ...entry('jdk-17-here', '/jdk.tar.gz', jdk),
            unpack: { format: 'tar.gz', stripSingleTopFolder: true },
          },
          entry('android-sdk-platforms-android-36', '/platform.zip', platformZip),
          entry('android-sdk-ndk-27.1.12297006-macos', '/ndk.zip', ndkDarwinZip),
        ],
      }),
    )
    const sdkLock = {
      packages: {
        'platforms;android-36': {
          manifest: `${origin}/repository2-3.xml`,
          manifestSha256: 'a'.repeat(64),
          packageXml: '<platform/>',
          entries: { [host]: 'android-sdk-platforms-android-36' },
        },
        'ndk;27.1.12297006': {
          manifest: `${origin}/repository2-3.xml`,
          manifestSha256: 'a'.repeat(64),
          packageXml: '<ndk/>',
          entries: { [host]: 'android-sdk-ndk-27.1.12297006-macos' },
        },
      },
    }
    await writeFile(join(work, 'android-sdk.lock.json'), JSON.stringify(sdkLock))

    const first = await androidSetupCommand([], context)
    expect(first.problems).toEqual([])
    const sdk = join(work, 'cache/android-sdk')
    expect(await readFile(join(sdk, 'platforms/android-36/package.xml'), 'utf8')).toBe(
      '<platform/>',
    )
    expect(await readFile(join(sdk, 'platforms/android-36/android.jar'), 'utf8')).toBe('jar')
    expect(await readFile(join(sdk, 'ndk/27.1.12297006/source.properties'), 'utf8')).toBe(
      'darwin\n',
    )
    expect(
      JSON.parse(await readFile(join(sdk, 'ndk/27.1.12297006', PACKAGE_STAMP), 'utf8')),
    ).toEqual({
      archiveSha256: sha256(ndkDarwinZip),
      packageXmlSha256: sha256('<ndk/>'),
    })
    expect(first.output).toContain(`${sdk}: 2 installed, 0 unchanged`)
    const keystore = join(work, 'home/.android/debug.keystore')
    expect(first.output).toContain(`created the debug keystore ${keystore}`)
    expect(await readFile(keytoolLog, 'utf8')).toContain(
      `-genkeypair -noprompt -keystore ${keystore} -storetype PKCS12 -alias androiddebugkey`,
    )
    expect(requests.map(request => request.url).sort()).toEqual([
      '/jdk.tar.gz',
      '/ndk.zip',
      '/platform.zip',
    ])

    const second = await androidSetupCommand([], context)
    expect(second.problems).toEqual([])
    expect(second.output).toContain(`${sdk}: 0 installed, 2 unchanged`)
    expect(second.output).toContain(`debug keystore: ${keystore}`)

    sdkLock.packages['ndk;27.1.12297006'].packageXml = '<ndk version="2"/>'
    await writeFile(join(work, 'android-sdk.lock.json'), JSON.stringify(sdkLock))
    const third = await androidSetupCommand([], context)
    expect(third.output).toContain(
      'replaced ndk;27.1.12297006 from android-sdk-ndk-27.1.12297006-macos, following android-sdk.lock.json',
    )
    expect(await readFile(join(sdk, 'ndk/27.1.12297006/package.xml'), 'utf8')).toBe(
      '<ndk version="2"/>',
    )
    expect(requests.length).toBe(3)
  })
})

describe('androidToolchainCommand', () => {
  const packages = ['platforms;android-36', 'ndk;27.1.12297006']
  const packageArguments = packages.flatMap(sdkPackage => ['--package', sdkPackage])

  it('prints JAVA_HOME, ANDROID_HOME and ANDROID_SDK_ROOT lines', async () => {
    const { work, context } = await scratch()
    const jdk = await fakeJdk(join(work, 'jdk'), '17.0.21')
    const env = { ...context.env, JAVA_HOME_17: jdk, ANDROID_HOME: work }
    const result = await androidToolchainCommand([], { ...context, env })
    expect(result).toEqual({
      problems: [],
      output: [`JAVA_HOME=${jdk}`, `ANDROID_HOME=${work}`, `ANDROID_SDK_ROOT=${work}`],
      usageError: false,
    })
  })

  it("names the pinned SDK under both variables when the runner's SDK lacks a package", async () => {
    const { work, context } = await scratch()
    // The pinned SDK is a candidate only when pinned-files.json exists, and the command parses that file.
    await writeFile(join(work, 'pinned-files.json'), JSON.stringify({ files: [] }))
    const runnerSdk = await fakeSdk(join(work, 'runner-sdk'), ['platforms;android-36'])
    const pinnedSdk = await fakeSdk(join(work, 'cache/android-sdk'), packages)
    const env = {
      ...context.env,
      JAVA_HOME_17: await fakeJdk(join(work, 'jdk'), '17.0.21'),
      ANDROID_HOME: runnerSdk,
      ANDROID_SDK_ROOT: runnerSdk,
    }
    const result = await androidToolchainCommand(packageArguments, { ...context, env })
    expect(result.problems).toEqual([])
    expect(result.output.slice(1)).toEqual([
      `ANDROID_HOME=${pinnedSdk}`,
      `ANDROID_SDK_ROOT=${pinnedSdk}`,
    ])
  })

  it('names an SDK found only through ANDROID_SDK_ROOT under both variables', async () => {
    const { work, context } = await scratch()
    const sdk = await fakeSdk(join(work, 'sdk'), packages)
    const env = {
      ...context.env,
      JAVA_HOME_17: await fakeJdk(join(work, 'jdk'), '17.0.21'),
      ANDROID_SDK_ROOT: sdk,
    }
    const result = await androidToolchainCommand(packageArguments, { ...context, env })
    expect(result.problems).toEqual([])
    expect(result.output.slice(1)).toEqual([`ANDROID_HOME=${sdk}`, `ANDROID_SDK_ROOT=${sdk}`])
  })
})

describe('androidInspectCommand', () => {
  it('checks a package against an expectation file and exits 1 on a problem', async () => {
    const { work, context } = await scratch()
    const { aar } = await writeAndroidPackages(work)
    await writeFile(
      join(work, 'expect.json'),
      JSON.stringify({ plugins: { Probe: 'com.example.Probe' }, classes: ['com/example/Missing'] }),
    )
    expect(await androidInspectCommand([aar, '--expect', 'expect.json'], context)).toEqual({
      problems: ['the package defines no class com/example/Missing'],
      output: [],
      usageError: false,
    })
  })

  it('refuses an expectation file that fails its schema as a usage error', async () => {
    const { work, context } = await scratch()
    const { aar } = await writeAndroidPackages(work)
    await writeFile(join(work, 'expect.json'), JSON.stringify({ plugin: {} }))
    const result = await androidInspectCommand([aar, '--expect', 'expect.json'], context)
    expect(result.usageError).toBe(true)
    expect(result.problems[0]).toMatch(/expect\.json: Unrecognized key/)
  })

  it('prints the package as JSON', async () => {
    const { work, context } = await scratch()
    const { apk, aapt2 } = await writeAndroidPackages(work)
    const result = await androidInspectCommand([apk, '--json', '--aapt2', aapt2], context)
    expect(result.problems).toEqual([])
    expect(JSON.parse(result.output[0] ?? '')).toMatchObject({
      kind: 'apk',
      packageName: 'com.example.fixture',
    })
  })
})
