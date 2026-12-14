import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { writeAndroidPackages } from '../../test/support/android-packages.ts'
import { fileSource } from '../archives/random-access-source.ts'
import { readZipEntries, readZipEntryDataOffset } from '../archives/zip-reader.ts'
import { type Expectation, inspectionProblems } from './expectation.ts'
import {
  type InspectedPackage,
  inspectAndroidPackage,
  type PackagedNativeLibrary,
} from './inspect.ts'

let apk: InspectedPackage
let aar: InspectedPackage
let aarPath: string

beforeAll(async () => {
  const folder = await mkdtemp(join(tmpdir(), 'expectation-'))
  const paths = await writeAndroidPackages(folder)
  apk = await inspectAndroidPackage(paths.apk, { aapt2: paths.aapt2 })
  aar = await inspectAndroidPackage(paths.aar, { aapt2: null })
  aarPath = paths.aar
})

/** The APK without its 4 KB-aligned library, which meets every rule of `fullExpectation`. */
function goodApk(): InspectedPackage {
  return {
    ...apk,
    nativeLibraries: apk.nativeLibraries.filter(library => !library.path.endsWith('libsmall.so')),
  }
}

function withLibrary(
  inspected: InspectedPackage,
  path: string,
  change: (library: PackagedNativeLibrary) => PackagedNativeLibrary,
): InspectedPackage {
  return {
    ...inspected,
    nativeLibraries: inspected.nativeLibraries.map(library =>
      library.path === path ? change(library) : library,
    ),
  }
}

function withAlignments(library: PackagedNativeLibrary, loadAlignments: number[]) {
  if ('problem' in library.headers || library.headers.format !== 'elf') return library
  return { ...library, headers: { ...library.headers, loadAlignments } }
}

const fullExpectation: Expectation = {
  plugins: { Probe: 'com.example.Probe' },
  onlyThesePlugins: true,
  classes: ['com/example/Probe', 'com/example/Second$Inner'],
  forbiddenClasses: ['com/example/Referenced'],
  nativeLibraries: ['lib/arm64-v8a/libaligned.so', 'lib/x86_64/libdeflated.so'],
  onlyTheseNativeLibraries: true,
  forbiddenNativeLibraries: ['librknnrt.so'],
  declaredSystemLibraries: ['librknnrt.so'],
  exportedSymbols: { 'lib/arm64-v8a/libaligned.so': ['stellar_exported', 'stellar_weak'] },
  permissions: ['android.permission.CAMERA'],
  exportedLauncher: true,
  nativeLibraryPageSize: 16384,
  assets: ['assets/model.task'],
}

describe('inspectionProblems', () => {
  it('finds nothing when the package meets every rule', () => {
    expect(inspectionProblems(goodApk(), fullExpectation)).toEqual([])
  })

  it('flags a missing plugin, class, permission, system library, symbol and asset', () => {
    expect(
      inspectionProblems(goodApk(), {
        plugins: { Other: 'com.example.Other' },
        classes: ['com/example/Missing'],
        permissions: ['android.permission.RECORD_AUDIO', 'android.permission.INTERNET'],
        declaredSystemLibraries: ['libOpenCL.so'],
        exportedSymbols: { 'lib/arm64-v8a/libaligned.so': ['JNI_OnLoad', 'stellar_exported'] },
        assets: ['assets/missing.task'],
      }),
    ).toEqual([
      'the manifest declares no Godot plugin Other',
      'the package defines no class com/example/Missing',
      'the manifest has no <uses-native-library> for libOpenCL.so',
      "lib/arm64-v8a/libaligned.so doesn't export JNI_OnLoad",
      "the manifest doesn't declare android.permission.INTERNET",
      'the package holds no assets/missing.task',
    ])
  })

  it('flags a plugin naming the wrong class, and an extra plugin under onlyThesePlugins', () => {
    const inspected = {
      ...goodApk(),
      godotPlugins: new Map([
        ['Probe', 'com.example.Wrong'],
        ['Extra', 'com.example.Extra'],
      ]),
    }
    expect(
      inspectionProblems(inspected, {
        plugins: { Probe: 'com.example.Probe' },
        onlyThesePlugins: true,
      }),
    ).toEqual([
      'the Godot plugin Probe names the class com.example.Wrong, not com.example.Probe',
      "the manifest declares the Godot plugin Extra, which isn't expected",
    ])
  })

  it('flags a forbidden class and a forbidden library in any folder', () => {
    expect(
      inspectionProblems(goodApk(), {
        forbiddenClasses: ['com/example/Second'],
        forbiddenNativeLibraries: ['libdeflated.so'],
      }),
    ).toEqual([
      'the package defines com/example/Second, which it must not',
      'the package holds lib/x86_64/libdeflated.so, which it must not',
    ])
  })

  it('flags an extra library under onlyTheseNativeLibraries, and a library at the wrong ABI path', () => {
    expect(
      inspectionProblems(goodApk(), {
        nativeLibraries: ['lib/arm64-v8a/libaligned.so', 'lib/arm64-v8a/libdeflated.so'],
        onlyTheseNativeLibraries: true,
      }),
    ).toEqual([
      'the package holds no native library lib/arm64-v8a/libdeflated.so',
      "the package holds the native library lib/x86_64/libdeflated.so, which isn't expected",
    ])
  })

  it('flags a launcher that is not exported, and a manifest without a launcher', () => {
    const notExported = {
      ...goodApk(),
      launcherActivities: [
        { name: 'Main', exported: false },
        { name: 'Alias', exported: null },
      ],
    }
    expect(inspectionProblems(notExported, { exportedLauncher: true })).toEqual([
      'the launcher Main isn\'t android:exported="true"',
      'the launcher Alias isn\'t android:exported="true"',
    ])
    const none = { ...goodApk(), launcherActivities: [] }
    expect(inspectionProblems(none, { exportedLauncher: true })).toEqual([
      'the manifest has no activity with a MAIN action and a LAUNCHER category',
    ])
  })

  it('flags a stored library at an offset that is not a multiple of the page size', () => {
    const inspected = withLibrary(goodApk(), 'lib/arm64-v8a/libaligned.so', library => ({
      ...library,
      dataOffset: 16384 + 4096,
    }))
    expect(inspectionProblems(inspected, { nativeLibraryPageSize: 16384 })).toEqual([
      'lib/arm64-v8a/libaligned.so is stored uncompressed at offset 20480, not a multiple of 16384',
    ])
  })

  it('flags a compressed library with 4 KB-aligned PT_LOAD segments, and an alignment of 0', () => {
    const inspected = withLibrary(goodApk(), 'lib/x86_64/libdeflated.so', library =>
      withAlignments(library, [4096, 16384, 0]),
    )
    expect(inspectionProblems(inspected, { nativeLibraryPageSize: 16384 })).toEqual([
      'lib/x86_64/libdeflated.so has PT_LOAD alignments 4096, 0, not multiples of 16384',
    ])
  })

  it('flags a stored 4 KB-linked library in an APK, though its data offset is right', () => {
    const small = apk.nativeLibraries.find(library => library.path.endsWith('libsmall.so'))
    expect((small?.dataOffset ?? 1) % 16384).toBe(0)
    expect(inspectionProblems(apk, { nativeLibraryPageSize: 16384 })).toEqual([
      'lib/arm64-v8a/libsmall.so has PT_LOAD alignments 4096, 4096, 4096, not multiples of 16384',
    ])
  })

  it("doesn't check a stored library's data offset in an .aar", async () => {
    const source = await fileSource(aarPath)
    const entry = (await readZipEntries(source)).find(
      candidate => candidate.name === 'jni/arm64-v8a/libaligned.so',
    )
    if (entry === undefined) throw new Error('the .aar fixture has no library')
    expect((await readZipEntryDataOffset(source, entry)) % 16384).not.toBe(0)
    expect(inspectionProblems(aar, { nativeLibraryPageSize: 16384 })).toEqual([])
  })

  it('expects [] native libraries from an .aar that holds none, under onlyTheseNativeLibraries', () => {
    expect(
      inspectionProblems(aar, { nativeLibraries: [], onlyTheseNativeLibraries: true }),
    ).toEqual([
      "the package holds the native library jni/arm64-v8a/libaligned.so, which isn't expected",
    ])
  })
})
