import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  declaredNativeLibraries,
  godotPlugins,
  launcherActivities,
  manifestPermissions,
  parseAapt2Xmltree,
  parseManifestXml,
} from './manifest.ts'

const fixtures = join(import.meta.dirname, '../../test/fixtures/android')

describe('parseManifestXml and parseAapt2Xmltree', () => {
  it('read an .aar manifest and aapt2 xmltree output of the same manifest into the same tree', async () => {
    const plain = parseManifestXml(await readFile(join(fixtures, 'AndroidManifest.xml'), 'utf8'))
    const dumped = parseAapt2Xmltree(await readFile(join(fixtures, 'xmltree.txt'), 'utf8'))
    expect(dumped).toEqual(plain)
    expect(plain.attributes).toEqual({
      package: 'com.example.fixture',
      'android:compileSdkVersion': '36',
      'android:compileSdkVersionCodename': '16',
      platformBuildVersionCode: '36',
      platformBuildVersionName: '16',
    })
    const application = plain.children.find(child => child.name === 'application')
    expect(application?.attributes).toEqual({ 'android:label': 'Fixture & Probe' })
  })

  it('give each field of the inspected package', async () => {
    const manifest = parseManifestXml(await readFile(join(fixtures, 'AndroidManifest.xml'), 'utf8'))
    expect(launcherActivities(manifest)).toEqual([
      { name: 'com.godot.game.GodotAppLauncher', exported: true },
    ])
    expect(manifestPermissions(manifest)).toEqual([
      'android.permission.CAMERA',
      'android.permission.RECORD_AUDIO',
    ])
    expect(godotPlugins(manifest)).toEqual(new Map([['Probe', 'com.example.Probe']]))
    expect(declaredNativeLibraries(manifest)).toEqual([{ name: 'librknnrt.so', required: false }])
  })

  it('reads aapt2 output with android: prefixes and (type 0x12) booleans', () => {
    const tree = parseAapt2Xmltree(`N: android=http://schemas.android.com/apk/res/android (line=2)
  E: manifest (line=2)
    A: package="com.example" (Raw: "com.example")
      E: application (line=3)
          E: activity (line=4)
            A: android:name(0x01010003)="Main" (Raw: "Main")
            A: android:exported(0x01010010)=(type 0x12)0xffffffff
              E: intent-filter (line=5)
                  E: action (line=6)
                    A: android:name(0x01010003)="android.intent.action.MAIN" (Raw: "android.intent.action.MAIN")
                  E: category (line=7)
                    A: android:name(0x01010003)="android.intent.category.LAUNCHER" (Raw: "android.intent.category.LAUNCHER")
          E: activity (line=8)
            A: android:name(0x01010003)="Other" (Raw: "Other")
            A: android:exported(0x01010010)=(type 0x12)0x0
          E: uses-native-library (line=9)
            A: android:name(0x01010003)="libOpenCL.so" (Raw: "libOpenCL.so")
`)
    expect(launcherActivities(tree)).toEqual([{ name: 'Main', exported: true }])
    const other = tree.children[0]?.children[1]
    expect(other?.attributes).toEqual({ 'android:name': 'Other', 'android:exported': 'false' })
    expect(declaredNativeLibraries(tree)).toEqual([{ name: 'libOpenCL.so', required: true }])
  })

  it('gives a launcher without android:exported a null exported', () => {
    const tree = parseManifestXml(`<manifest xmlns:a="http://schemas.android.com/apk/res/android">
  <application>
    <activity a:name="Main">
      <intent-filter>
        <action a:name="android.intent.action.MAIN"/>
        <category a:name="android.intent.category.LAUNCHER"/>
      </intent-filter>
    </activity>
  </application>
</manifest>`)
    expect(launcherActivities(tree)).toEqual([{ name: 'Main', exported: null }])
  })

  it('reports a malformed manifest with its line', () => {
    expect(() => parseManifestXml('<manifest>\n<application a="1\n')).toThrow(/line 2/)
  })
})
