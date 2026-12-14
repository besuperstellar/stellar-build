import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectHost } from '../pinned-files/plan-fetch.ts'
import { findAndroidToolchain, jdkHome } from './toolchain.ts'

const requirements = { jdkMajor: 17, sdkPackages: ['platforms;android-36', 'ndk;27.1.12297006'] }

async function fakeJdk(path: string, version: string): Promise<string> {
  await mkdir(path, { recursive: true })
  await writeFile(
    join(path, 'release'),
    `IMPLEMENTOR="Eclipse Adoptium"\nJAVA_VERSION="${version}"\n`,
  )
  return path
}

async function fakeSdk(path: string, sdkPackages: readonly string[]): Promise<string> {
  for (const sdkPackage of sdkPackages) {
    const folder = join(path, ...sdkPackage.split(';'))
    await mkdir(folder, { recursive: true })
    await writeFile(
      join(folder, sdkPackage.startsWith('ndk') ? 'source.properties' : 'package.xml'),
      '',
    )
  }
  return path
}

async function workFolder(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'toolchain-'))
}

describe('findAndroidToolchain', () => {
  it('finds a good ANDROID_HOME beside a JDK 21 in JAVA_HOME, and names the JDK that is missing', async () => {
    const work = await workFolder()
    const env = {
      HOME: join(work, 'home'),
      JAVA_HOME: await fakeJdk(join(work, 'jdk-21'), '21.0.4'),
      ANDROID_HOME: await fakeSdk(join(work, 'sdk'), requirements.sdkPackages),
      STELLAR_BUILD_CACHE: join(work, 'cache'),
    }
    const found = await findAndroidToolchain(env, requirements, null, 'linux')
    expect(found).toEqual({
      ok: false,
      problems: [`no JDK 17: set JAVA_HOME_17 to one; JAVA_HOME (${env.JAVA_HOME}) is JDK 21`],
    })
    const withJdk17 = { ...env, JAVA_HOME_17: await fakeJdk(join(work, 'jdk-17'), '17.0.21') }
    expect(await findAndroidToolchain(withJdk17, requirements, null, 'linux')).toEqual({
      ok: true,
      javaHome: withJdk17.JAVA_HOME_17,
      androidHome: env.ANDROID_HOME,
    })
  })

  it('takes JAVA_HOME_17 before a JDK 17 in JAVA_HOME', async () => {
    const work = await workFolder()
    const env = {
      HOME: join(work, 'home'),
      JAVA_HOME: await fakeJdk(join(work, 'java-home'), '17.0.1'),
      JAVA_HOME_17: await fakeJdk(join(work, 'java-home-17'), '17.0.21'),
      ANDROID_HOME: await fakeSdk(join(work, 'sdk'), requirements.sdkPackages),
    }
    const found = await findAndroidToolchain(env, requirements, null, 'linux')
    expect(found).toMatchObject({ ok: true, javaHome: env.JAVA_HOME_17 })
  })

  it('takes ANDROID_SDK_ROOT when ANDROID_HOME lacks a package', async () => {
    const work = await workFolder()
    const env = {
      HOME: join(work, 'home'),
      JAVA_HOME: await fakeJdk(join(work, 'jdk'), '17.0.21'),
      ANDROID_HOME: await fakeSdk(join(work, 'partial'), ['platforms;android-36']),
      ANDROID_SDK_ROOT: await fakeSdk(join(work, 'whole'), requirements.sdkPackages),
    }
    expect(await findAndroidToolchain(env, requirements, null, 'linux')).toEqual({
      ok: true,
      javaHome: env.JAVA_HOME,
      androidHome: env.ANDROID_SDK_ROOT,
    })
  })

  it('names each missing package with its SDK path', async () => {
    const work = await workFolder()
    const env = {
      HOME: join(work, 'home'),
      JAVA_HOME: await fakeJdk(join(work, 'jdk'), '17.0.21'),
      ANDROID_HOME: await fakeSdk(join(work, 'sdk'), ['platforms;android-36']),
    }
    const found = await findAndroidToolchain(
      env,
      { jdkMajor: 17, sdkPackages: [...requirements.sdkPackages, 'cmake;3.22.1'] },
      null,
      'linux',
    )
    expect(found).toEqual({
      ok: false,
      problems: [
        `ANDROID_HOME (${env.ANDROID_HOME}) lacks ndk;27.1.12297006, cmake;3.22.1`,
        'no Android SDK holds every package: set ANDROID_HOME to an SDK holding them',
      ],
    })
  })

  it('finds the pinned JDK and the pinned SDK through the locks', async () => {
    const work = await workFolder()
    const sha256 = 'c'.repeat(64)
    const host = detectHost(process.platform, process.arch)
    const lock = join(work, 'pinned-files.json')
    await writeFile(
      lock,
      JSON.stringify({
        files: [
          {
            name: 'jdk-17-here',
            group: 'android',
            ...(host === null ? {} : { hosts: [host] }),
            url: 'https://example.com/jdk.tar.gz',
            sha256,
            size: 1,
            unpack: { format: 'tar.gz', stripSingleTopFolder: true },
          },
        ],
      }),
    )
    const env = {
      HOME: join(work, 'home'),
      JAVA_HOME: await fakeJdk(join(work, 'jdk-21'), '21.0.4'),
      STELLAR_BUILD_CACHE: join(work, 'cache'),
    }
    const unpacked = join(work, 'cache/unpacked', `${sha256}-stripped`)
    await fakeJdk(unpacked, '17.0.21')
    await fakeSdk(join(work, 'cache/android-sdk'), requirements.sdkPackages)
    const locks = { lock, sdkLock: join(work, 'android-sdk.lock.json') }
    expect(await findAndroidToolchain(env, requirements, locks, 'linux')).toEqual({
      ok: true,
      javaHome: unpacked,
      androidHome: join(work, 'cache/android-sdk'),
    })
    const withoutLocks = await findAndroidToolchain(env, requirements, null, 'linux')
    expect(withoutLocks.ok).toBe(false)
  })
})

describe('jdkHome', () => {
  it("is Contents/Home in macOS's bundle, and the unpacked folder on Linux", () => {
    expect(jdkHome('/cache/unpacked/abc', 'darwin')).toBe('/cache/unpacked/abc/Contents/Home')
    expect(jdkHome('/cache/unpacked/abc', 'linux')).toBe('/cache/unpacked/abc')
  })
})
