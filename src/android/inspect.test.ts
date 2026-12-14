import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeAndroidPackages } from '../../test/support/android-packages.ts'
import { findAapt2, inspectAndroidPackage, inspectedPackageJson } from './inspect.ts'

describe('inspectAndroidPackage', () => {
  it('reads an APK: its manifest through aapt2, its dex classes and its libraries', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'inspect-'))
    const { apk, aapt2 } = await writeAndroidPackages(folder)
    const inspected = await inspectAndroidPackage(apk, { aapt2 })
    expect(await readFile(join(folder, 'aapt2-arguments.txt'), 'utf8')).toBe(
      `dump xmltree ${apk} --file AndroidManifest.xml\n`,
    )
    expect(inspected).toMatchObject({
      kind: 'apk',
      packageName: 'com.example.fixture',
      launcherActivities: [{ name: 'com.godot.game.GodotAppLauncher', exported: true }],
      permissions: ['android.permission.CAMERA', 'android.permission.RECORD_AUDIO'],
      declaredNativeLibraries: [{ name: 'librknnrt.so', required: false }],
    })
    expect(inspected.godotPlugins).toEqual(new Map([['Probe', 'com.example.Probe']]))
    expect([...inspected.classes].sort()).toEqual([
      'com/example/Probe',
      'com/example/Second',
      'com/example/Second$Inner',
    ])
    expect(
      inspected.nativeLibraries.map(({ path, abi, stored, dataOffset, headers }) => ({
        path,
        abi,
        stored,
        dataOffset,
        loadAlignments:
          'problem' in headers || headers.format !== 'elf' ? null : headers.loadAlignments,
      })),
    ).toEqual([
      {
        path: 'lib/arm64-v8a/libaligned.so',
        abi: 'arm64-v8a',
        stored: true,
        dataOffset: 16384,
        loadAlignments: [16384, 16384, 16384],
      },
      {
        path: 'lib/arm64-v8a/libsmall.so',
        abi: 'arm64-v8a',
        stored: true,
        dataOffset: expect.any(Number),
        loadAlignments: [4096, 4096, 4096],
      },
      {
        path: 'lib/x86_64/libdeflated.so',
        abi: 'x86_64',
        stored: false,
        dataOffset: expect.any(Number),
        loadAlignments: [16384, 16384, 16384],
      },
    ])
    expect((inspected.nativeLibraries[1]?.dataOffset ?? 1) % 16384).toBe(0)
    expect(inspected.entries.map(entry => entry.name)).toContain('assets/model.task')
  })

  it('reads an .aar: its plain manifest, the classes in classes.jar, and no data offsets', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'inspect-'))
    const { aar } = await writeAndroidPackages(folder)
    const inspected = await inspectAndroidPackage(aar, { aapt2: null })
    expect(inspected.kind).toBe('aar')
    expect(inspected.godotPlugins).toEqual(new Map([['Probe', 'com.example.Probe']]))
    expect([...inspected.classes]).toEqual(['com/example/Probe'])
    expect(inspected.nativeLibraries).toMatchObject([
      { path: 'jni/arm64-v8a/libaligned.so', abi: 'arm64-v8a', stored: true, dataOffset: null },
    ])
  })

  it('needs aapt2 for an APK', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'inspect-'))
    const { apk } = await writeAndroidPackages(folder)
    await expect(inspectAndroidPackage(apk, { aapt2: null })).rejects.toThrow(/needs aapt2/)
  })

  it('gives JSON with sets as sorted arrays and the plugins as an object', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'inspect-'))
    const { aar } = await writeAndroidPackages(folder)
    const json = JSON.parse(
      JSON.stringify(inspectedPackageJson(await inspectAndroidPackage(aar, { aapt2: null }))),
    )
    expect(json.godotPlugins).toEqual({ Probe: 'com.example.Probe' })
    expect(json.classes).toEqual(['com/example/Probe'])
    expect(json.nativeLibraries[0].headers.exportedSymbols).toEqual([
      'stellar_copy',
      'stellar_exported',
      'stellar_weak',
    ])
  })
})

describe('findAapt2', () => {
  it('takes the highest build-tools version holding aapt2', async () => {
    const sdk = await mkdtemp(join(tmpdir(), 'sdk-'))
    for (const version of ['9.0.0', '36.0.0', '36.1.0-rc1', '35.0.2']) {
      await mkdir(join(sdk, 'build-tools', version), { recursive: true })
      await writeFile(join(sdk, 'build-tools', version, 'aapt2'), '')
    }
    await mkdir(join(sdk, 'build-tools/37.0.0'), { recursive: true })
    expect(await findAapt2(sdk)).toBe(join(sdk, 'build-tools/36.1.0-rc1/aapt2'))
    expect(await findAapt2(join(sdk, 'missing'))).toBeNull()
  })
})
