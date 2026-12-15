import { lstat, mkdir, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { isErrorCode } from '../errors.ts'
import { godotTemplatesRoot } from '../godot/export-templates.ts'
import type { DebugKeystore } from './keystore.ts'
import { type AndroidToolchain, androidToolchainVariables } from './toolchain.ts'

/**
 * Where a Godot started with `environment` keeps its editor settings, and the links it needs: the
 * developer's export templates, and `~/.android`, which holds adb's keys.
 */
export type GodotHomeLayout = {
  godotHome: string
  environment: Record<string, string>
  settingsFolder: string
  links: { path: string; target: string }[]
  gradleUserHome: string
}

export type EditorSettingsFile = { fileName: string; text: string }

/**
 * Returns the layout of a separate Godot home in `godotHome`. Godot on macOS finds its folders
 * from `HOME` alone, and on Linux from `XDG_CONFIG_HOME` and `XDG_DATA_HOME`.
 */
export function godotHomeLayout(
  env: NodeJS.ProcessEnv,
  godotHome: string,
  platform: NodeJS.Platform = process.platform,
): GodotHomeLayout {
  const home = env.HOME || homedir()
  const templates = godotTemplatesRoot(env, platform)
  const android = { path: join(godotHome, '.android'), target: join(home, '.android') }
  const gradleUserHome = env.GRADLE_USER_HOME || join(home, '.gradle')
  if (platform === 'darwin') {
    const settingsFolder = join(godotHome, 'Library/Application Support/Godot')
    return {
      godotHome,
      environment: { HOME: godotHome },
      settingsFolder,
      links: [{ path: join(settingsFolder, 'export_templates'), target: templates }, android],
      gradleUserHome,
    }
  }
  return {
    godotHome,
    environment: {
      XDG_CONFIG_HOME: join(godotHome, 'config'),
      XDG_DATA_HOME: join(godotHome, 'data'),
    },
    settingsFolder: join(godotHome, 'config/godot'),
    links: [{ path: join(godotHome, 'data/godot/export_templates'), target: templates }, android],
    gradleUserHome,
  }
}

/**
 * Returns the editor settings Godot's Android export reads, and only those, since Godot fills in
 * every other setting. `godotVersion` (`4.7` or `4.7.2`) names the file.
 */
export function androidEditorSettings(
  toolchain: AndroidToolchain,
  keystore: DebugKeystore,
  godotVersion: string,
): EditorSettingsFile {
  const version = /^(\d+)\.(\d+)/.exec(godotVersion)
  if (version === null) throw new Error(`${godotVersion} isn't a Godot version, such as 4.7`)
  const settings: [string, string | boolean][] = [
    ['export/android/java_sdk_path', toolchain.javaHome],
    ['export/android/android_sdk_path', toolchain.androidHome],
    ['export/android/debug_keystore', keystore.path],
    ['export/android/debug_keystore_user', keystore.alias],
    ['export/android/debug_keystore_pass', keystore.password],
    // Without false here, Godot runs `adb kill-server` on exit and disconnects active adb devices.
    ['export/android/shutdown_adb_on_exit', false],
  ]
  const lines = settings.map(([key, value]) => `${key} = ${godotSettingValue(value)}`)
  return {
    fileName: `editor_settings-${version[1]}.${version[2]}.tres`,
    text: `[gd_resource type="EditorSettings" format=3]\n\n[resource]\n${lines.join('\n')}\n`,
  }
}

function godotSettingValue(value: string | boolean): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/**
 * Returns the environment for Godot's Android export and the tools it starts: `env` with the JDK
 * and the SDK, the JDK first on `PATH`, Gradle's cache kept in the developer's home, and the Godot
 * home's folders.
 *
 * Godot sets `JAVA_HOME` and `ANDROID_HOME` for Gradle from its editor settings, but passes
 * `ANDROID_SDK_ROOT` through from this environment, so this environment must name the same SDK.
 */
export function godotToolEnvironment(
  env: NodeJS.ProcessEnv,
  layout: GodotHomeLayout,
  toolchain: AndroidToolchain,
): NodeJS.ProcessEnv {
  return {
    ...env,
    ...androidToolchainVariables(toolchain),
    PATH: [join(toolchain.javaHome, 'bin'), env.PATH ?? '']
      .filter(part => part !== '')
      .join(delimiter),
    GRADLE_USER_HOME: layout.gradleUserHome,
    ...layout.environment,
  }
}

/**
 * Writes the editor settings into a Godot home and makes its links. The folder is kept between
 * runs, so Godot's caches in it survive.
 */
export async function writeGodotHome(
  layout: GodotHomeLayout,
  settings: EditorSettingsFile,
): Promise<void> {
  await mkdir(layout.settingsFolder, { recursive: true })
  await writeFile(join(layout.settingsFolder, settings.fileName), settings.text)
  for (const link of layout.links) {
    await mkdir(link.target, { recursive: true })
    await replaceWithLink(link.path, link.target)
  }
}

async function replaceWithLink(path: string, target: string): Promise<void> {
  try {
    const found = await lstat(path)
    if (found.isSymbolicLink() && (await readlink(path)) === target) return
    await rm(path, { recursive: true, force: true })
  } catch (error) {
    if (!isErrorCode(error, 'ENOENT')) throw error
  }
  await mkdir(dirname(path), { recursive: true })
  await symlink(target, path)
}
