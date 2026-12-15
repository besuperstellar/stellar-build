import { lstat, mkdtemp, readFile, readlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  androidEditorSettings,
  godotHomeLayout,
  godotToolEnvironment,
  writeGodotHome,
} from './godot-home.ts'
import { debugKeystore } from './keystore.ts'

const toolchain = { javaHome: '/jdk "17"', androidHome: '/sdk' }
const keystore = debugKeystore({}, '/home/a')

// The editor settings a Python setup script wrote for this toolchain and keystore.
const RECORDED_EDITOR_SETTINGS =
  '[gd_resource type="EditorSettings" format=3]\n\n[resource]\n' +
  'export/android/java_sdk_path = "/jdk \\"17\\""\n' +
  'export/android/android_sdk_path = "/sdk"\n' +
  'export/android/debug_keystore = "/home/a/.android/debug.keystore"\n' +
  'export/android/debug_keystore_user = "androiddebugkey"\n' +
  'export/android/debug_keystore_pass = "android"\n' +
  'export/android/shutdown_adb_on_exit = false\n'

describe('androidEditorSettings', () => {
  it("gives the recorded settings, which hold godot-typescript's and shutdown_adb_on_exit", () => {
    const settings = androidEditorSettings(toolchain, keystore, '4.7.2')
    expect(settings).toEqual({
      fileName: 'editor_settings-4.7.tres',
      text: RECORDED_EDITOR_SETTINGS,
    })
    const typescriptSettings = RECORDED_EDITOR_SETTINGS.replace(
      'export/android/shutdown_adb_on_exit = false\n',
      '',
    )
    expect(settings.text.startsWith(typescriptSettings)).toBe(true)
  })

  it("takes the keystore from Godot's variables", () => {
    expect(
      debugKeystore(
        {
          GODOT_ANDROID_KEYSTORE_DEBUG_PATH: '/k.keystore',
          GODOT_ANDROID_KEYSTORE_DEBUG_USER: 'me',
          GODOT_ANDROID_KEYSTORE_DEBUG_PASSWORD: 'secret',
        },
        '/home/a',
      ),
    ).toEqual({ path: '/k.keystore', alias: 'me', password: 'secret' })
  })

  it('refuses a version without a minor number', () => {
    expect(() => androidEditorSettings(toolchain, keystore, '4')).toThrow(/isn't a Godot version/)
  })
})

describe('godotHomeLayout', () => {
  it("gives macOS's HOME and Linux's XDG folders, as both repositories' layouts do", () => {
    expect(godotHomeLayout({ HOME: '/home/a' }, '/g', 'darwin')).toEqual({
      godotHome: '/g',
      environment: { HOME: '/g' },
      settingsFolder: '/g/Library/Application Support/Godot',
      links: [
        {
          path: '/g/Library/Application Support/Godot/export_templates',
          target: '/home/a/Library/Application Support/Godot/export_templates',
        },
        { path: '/g/.android', target: '/home/a/.android' },
      ],
      gradleUserHome: '/home/a/.gradle',
    })
    expect(
      godotHomeLayout(
        { HOME: '/home/a', XDG_DATA_HOME: '/data', GRADLE_USER_HOME: '/gradle' },
        '/g',
        'linux',
      ),
    ).toEqual({
      godotHome: '/g',
      environment: { XDG_CONFIG_HOME: '/g/config', XDG_DATA_HOME: '/g/data' },
      settingsFolder: '/g/config/godot',
      links: [
        { path: '/g/data/godot/export_templates', target: '/data/godot/export_templates' },
        { path: '/g/.android', target: '/home/a/.android' },
      ],
      gradleUserHome: '/gradle',
    })
  })
})

describe('godotToolEnvironment', () => {
  it("gives the engine's tool environment, with Gradle's cache and the Godot home's folders", () => {
    const layout = godotHomeLayout({ HOME: '/home/a' }, '/g', 'linux')
    expect(
      godotToolEnvironment(
        {
          HOME: '/home/a',
          PATH: '/usr/bin',
          X: '1',
          ANDROID_HOME: '/other-sdk',
          ANDROID_SDK_ROOT: '/other-sdk',
        },
        layout,
        { javaHome: '/jdk', androidHome: '/sdk' },
      ),
    ).toEqual({
      HOME: '/home/a',
      PATH: '/jdk/bin:/usr/bin',
      X: '1',
      ANDROID_HOME: '/sdk',
      ANDROID_SDK_ROOT: '/sdk',
      JAVA_HOME: '/jdk',
      GRADLE_USER_HOME: '/home/a/.gradle',
      XDG_CONFIG_HOME: '/g/config',
      XDG_DATA_HOME: '/g/data',
    })
  })
})

describe('writeGodotHome', () => {
  it('writes the settings and links the templates and .android, again without change', async () => {
    const work = await mkdtemp(join(tmpdir(), 'godot-home-'))
    const layout = godotHomeLayout({ HOME: join(work, 'home') }, join(work, 'godot-home'), 'linux')
    const settings = androidEditorSettings(toolchain, keystore, '4.7')
    await writeGodotHome(layout, settings)
    await writeGodotHome(layout, settings)
    expect(await readFile(join(layout.settingsFolder, 'editor_settings-4.7.tres'), 'utf8')).toBe(
      RECORDED_EDITOR_SETTINGS,
    )
    for (const link of layout.links) {
      expect((await lstat(link.path)).isSymbolicLink()).toBe(true)
      expect(await readlink(link.path)).toBe(link.target)
    }
  })
})
