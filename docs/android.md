# Android

`@besuperstellar/stellar-build/android` pins and installs a JDK and Android SDK packages, resolves the Android toolchain, configures isolated Godot editor settings for Android exports, and inspects APKs and `.aar` archives.

## Locking and installing the JDK and SDK

Google's SDK index (`repository2-3.xml`) changes in place whenever any package updates, while individual package archives live at versioned URLs. `stellar-build` reads the index once during locking so that `setup` only downloads pinned archives.

```sh
# Pin Android SDK packages into pinned-files.json and android-sdk.lock.json
stellar-build android lock-sdk 'platforms;android-36' 'build-tools;35.0.0' 'ndk;27.1.12297006' \
  'cmake;3.22.1' platform-tools 'cmdline-tools;latest'

# Install the pinned JDK, SDK packages, and debug keystore
stellar-build android setup
```

### Locking SDK packages

`android lock-sdk` reads `repository2-3.xml` (and `sys-img/<tag>/sys-img2-3.xml` for system images) and processes every requested package for each host (all hosts by default, or specific ones with `--host`):

1. Downloads each archive, verifies it against the index's SHA-1 and size, and writes a SHA-256 entry into the `android` group of `pinned-files.json`, named `android-sdk-<package>[-<os>][-<arch>]` (for example, `android-sdk-ndk-27.1.12297006-macos`).
2. Writes `android-sdk.lock.json` containing the index URL and SHA-256, the `package.xml` that `sdkmanager` would write (generated from the index), and the archive entry for each host.

Commit both `pinned-files.json` and `android-sdk.lock.json`. Use `--lock` and `--sdk-lock` to target different files, and `--repository` to point at an alternate copy of Google's SDK repository. Passing `--host` updates only those hosts and leaves entries for other hosts unchanged.

### Pinning the JDK

Pin the JDK as an `unpack` entry in the `android` group named `jdk-<major>-*`:

```sh
stellar-build lock --name jdk-17-macos-arm64 --group android --host macos-arm64 \
  --url https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.21%2B9/OpenJDK17U-jdk_aarch64_mac_hotspot_17.0.21_9.tar.gz \
  --unpack tar.gz --strip-single-top-folder
```

### Running `android setup`

`android setup` reads only what the lock files pin:

1. Fetches the `android` group from `pinned-files.json` for this host. The JDK unpacks into the cache (its home is the unpacked folder on Linux and `Contents/Home` inside it on macOS). SDK archives remain in `files/<sha256>`.
2. Installs each package from `android-sdk.lock.json` into the shared SDK directory `<cache>/android-sdk/` at its SDK path (such as `ndk/27.1.12297006` or `cmdline-tools/latest`). Each package unpacks into a temporary sibling directory, receives its `package.xml` and a `.stellar-build-package.json` stamp, and moves into place atomically.
3. Creates a debug keystore with the JDK's `keytool` if missing, at `$GODOT_ANDROID_KEYSTORE_DEBUG_PATH` or `~/.android/debug.keystore`.

`sdkmanager` is not used to download packages because it deletes partial downloads on interruption, whereas the shared cache resumes them.

### Sharing `<cache>/android-sdk/` across repositories

If an installed package's `.stellar-build-package.json` stamp matches both the archive's SHA-256 and `package.xml`'s SHA-256, `setup` leaves it untouched.

Because every repository shares `<cache>/android-sdk/`, repositories using the same SDK path should pin the same archive revision. A single SDK path can correspond to different archives over time: Google publishes new revisions under the same path (such as `platforms;android-36` `_r01` and `_r02`), and unversioned paths like `platform-tools` or `cmdline-tools;latest` change with every release. If two repositories pin different archives for the same path, each `setup` replaces the other's package and prints which SDK lock it followed. Copy one repository's locked entries into the other to avoid churn.

## Finding the toolchain

```sh
# Print JAVA_HOME=..., ANDROID_HOME=... and ANDROID_SDK_ROOT=... for use in a Makefile or shell
stellar-build android toolchain

# Require a specific JDK major version and specific SDK packages
stellar-build android toolchain --jdk 17 --package 'ndk;27.1.12297006'
```

When `--package` is omitted, `android toolchain` requires all packages listed in `android-sdk.lock.json`.

From TypeScript:

```ts
findAndroidToolchain(
  env,
  { jdkMajor: 17, sdkPackages: ['platforms;android-36', 'ndk;27.1.12297006'] },
  { lock: 'pinned-files.json', sdkLock: 'android-sdk.lock.json' },
)
```

`findAndroidToolchain` resolves the JDK and the SDK independently, so an incompatible JDK in `JAVA_HOME` (such as JDK 21) does not prevent using a valid `ANDROID_HOME`.

- **JDK lookup order:** `JAVA_HOME_<major>`, then `JAVA_HOME`, then the pinned JDK from the lock, then Android Studio's bundled JDK. It picks the first candidate whose `release` file matches the requested major version.
- **SDK lookup order:** `ANDROID_HOME`, then `ANDROID_SDK_ROOT`, then `<cache>/android-sdk/`, then Android Studio's default SDK (`~/Library/Android/sdk` on macOS, `~/Android/Sdk` on Linux). It picks the first candidate containing every required package (verified by `package.xml` or `source.properties` inside each package folder).

If the lock files are omitted, the pinned JDK and cached SDK are skipped. Any missing SDK package is reported by its SDK path.

### Both SDK variables name the chosen SDK

`android toolchain` prints `ANDROID_SDK_ROOT` with the same path as `ANDROID_HOME`. The Android Gradle plugin refuses to configure when the two name different SDKs ("Several environment variables and/or system properties contain different paths to the SDK"), and accepts them when they agree. This matters on GitHub's `ubuntu-24.04` runners, which set both variables to `/usr/local/lib/android/sdk`. That SDK often lacks a pinned `build-tools`, `ndk` or `cmake` version, so the toolchain picks the pinned SDK, and an `ANDROID_SDK_ROOT` left over from the runner would still name the runner's. TypeScript callers that start Gradle themselves get the same variables from `androidToolchainVariables(toolchain)`.

## Isolated Godot home for Android exports

Godot reads the JDK, Android SDK, and debug keystore from its editor settings when exporting for Android. To avoid reading or modifying a developer's personal editor settings, run exports with an isolated Godot home directory:

```ts
import { homedir } from 'node:os'
import {
  androidEditorSettings,
  debugKeystore,
  godotHomeLayout,
  godotToolEnvironment,
  writeGodotHome,
} from '@besuperstellar/stellar-build/android'

// toolchain is { javaHome, androidHome } returned by findAndroidToolchain.
const layout = godotHomeLayout(process.env, 'build/godot-home')
await writeGodotHome(
  layout,
  androidEditorSettings(toolchain, debugKeystore(process.env, homedir()), '4.7.2'),
)
const env = godotToolEnvironment(process.env, layout, toolchain) // pass to Godot, Gradle, and apksigner
```

- **Home layout:** Godot uses `HOME` on macOS and `XDG_CONFIG_HOME` / `XDG_DATA_HOME` on Linux. `writeGodotHome` links the developer's export templates directory and `~/.android` (which holds `adb` keys) into the isolated home.
- **Editor settings (`editor_settings-<major>.<minor>.tres`):** sets the JDK, Android SDK, debug keystore path, alias, and password, plus `shutdown_adb_on_exit = false`. Without `shutdown_adb_on_exit = false`, Godot runs `adb kill-server` on exit and disconnects any device the developer is actively using.
- **Tool environment:** sets `JAVA_HOME`, and `ANDROID_HOME` and `ANDROID_SDK_ROOT` to the same SDK, prepends the JDK's `bin/` to `PATH`, sets `GRADLE_USER_HOME` (defaulting to `~/.gradle`), and points Godot at the isolated home directories. Godot sets `JAVA_HOME` and `ANDROID_HOME` for Gradle from its editor settings, but passes `ANDROID_SDK_ROOT` through from its own environment, so an `ANDROID_SDK_ROOT` naming another SDK would make Gradle refuse to run.

## Inspecting APKs and `.aar` archives

```sh
# Check an APK against an expectation file
stellar-build android inspect build/app.apk --expect android-expectation.json

# Print the inspected structure of an .aar as JSON
stellar-build android inspect build/example.aar --json
```

`inspectAndroidPackage(path, { aapt2 })` inspects an APK or `.aar` (chosen by file extension) and returns an `InspectedPackage`:

| Field                     | Description                                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `kind`                    | `'apk'` or `'aar'`                                                                                       |
| `manifest`                | Parsed manifest tree where each element has `name`, `attributes`, and `children`                         |
| `packageName`             | Value of `<manifest package="...">`                                                                      |
| `launcherActivities`      | Activities or activity aliases with `MAIN` action and `LAUNCHER` category, plus their `android:exported` |
| `permissions`             | Names from `<uses-permission>` elements                                                                  |
| `godotPlugins`            | `org.godotengine.plugin.v2.<name>` `<meta-data>` entries, with each plugin's name and class              |
| `declaredNativeLibraries` | `<uses-native-library>` names and whether each is required                                               |
| `classes`                 | Classes defined by the package, formatted as `com/example/Name`                                          |
| `nativeLibraries`         | Each `.so` file: full path, ABI, whether it is stored uncompressed, data offset in an APK, ELF headers   |
| `entries`                 | All archive members                                                                                      |

Implementation notes:

- **Manifests:** `.aar` archives contain plain XML. APKs contain binary XML parsed via `aapt2 dump xmltree` (using `--aapt2`, or the newest version found under `$ANDROID_HOME/build-tools/` or `$ANDROID_SDK_ROOT/build-tools/`). Both produce the same tree shape, with Android namespace attributes named `android:<name>` and booleans normalized to `'true'` or `'false'`.
- **Classes:** For APKs, `classes` contains only classes defined in `class_defs` across `classes*.dex` (ignoring referenced external classes and type-like strings). For `.aar` archives, it lists `.class` files inside `classes.jar`.

## Expectation files

Common validation rules live in a JSON expectation file checked by `inspectionProblems(inspected, expectation)` and `stellar-build android inspect --expect`. Every field is optional, and the schema ships at `schemas/inspection-expectation.schema.json`:

```json
{
  "$schema": "./node_modules/@besuperstellar/stellar-build/schemas/inspection-expectation.schema.json",
  "plugins": { "Example": "com.example.plugin.Example" },
  "onlyThesePlugins": true,
  "classes": ["com/example/plugin/Example"],
  "forbiddenClasses": ["com/example/plugin/other/Example"],
  "nativeLibraries": ["jni/arm64-v8a/libexample.so"],
  "onlyTheseNativeLibraries": true,
  "forbiddenNativeLibraries": ["librknnrt.so"],
  "declaredSystemLibraries": ["librknnrt.so"],
  "exportedSymbols": { "jni/arm64-v8a/libexample.so": ["JNI_OnLoad"] },
  "permissions": ["android.permission.CAMERA"],
  "exportedLauncher": true,
  "nativeLibraryPageSize": 16384,
  "assets": ["assets/models/example.task"]
}
```

Field behavior:

- `plugins`: maps each required Godot plugin name to its Java/Kotlin class; `onlyThesePlugins: true` rejects any unlisted plugin.
- `nativeLibraries`: matches full archive paths so a library placed under the wrong ABI fails. `onlyTheseNativeLibraries: true` rejects unlisted `.so` files (pair with `"nativeLibraries": []` to forbid all native libraries). `forbiddenNativeLibraries` matches filenames in any folder.
- `exportedLauncher`: requires at least one launcher activity and requires every launcher activity to have `android:exported="true"`.
- `assets`: matches full archive member paths.

`android inspect --expect` prints every problem found and exits 1 if there is at least one.

### Native library page-size alignment

Setting `nativeLibraryPageSize` (for example, `16384` for 16 KB Android page-size devices) enforces two Android rules:

1. **ELF segment alignment:** every `.so` file's `PT_LOAD` segments must have an alignment that is at least `nativeLibraryPageSize` and a multiple of it (alignment `0` fails). Compressed `.so` files are extracted at install time, so this is the only rule that applies to them.
2. **In-APK data offset:** an uncompressed (stored) `.so` inside an APK is memory-mapped directly from the zip, so its zip data offset must also be a multiple of `nativeLibraryPageSize`. A stored library linked for 4 KB pages still fails even if its zip offset is aligned.

For `.aar` files, the zip data offset is ignored because Gradle repacks the native libraries when building the APK.

## Writing repository-specific checks

Checks that depend on other repository files belong in a TypeScript script built on `InspectedPackage` rather than complicating the expectation file format:

```ts
import { readFile } from 'node:fs/promises'
import {
  inspectAndroidPackage,
  inspectionProblems,
  readExpectation,
} from '@besuperstellar/stellar-build/android'

const inspected = await inspectAndroidPackage('build/app.apk', { aapt2: process.env.AAPT2 ?? null })
const expectation = await readExpectation('android-expectation.json')
if ('problems' in expectation) throw new Error(expectation.problems.join('\n'))

const manifest = JSON.parse(await readFile('addons/example/plugin.json', 'utf8'))
const pluginClass = String(manifest.android.class).replaceAll('.', '/')

const problems = [
  ...inspectionProblems(inspected, expectation.expectation),
  ...(inspected.classes.has(pluginClass) ? [] : [`no ${pluginClass} class`]),
]
for (const problem of problems) console.error(problem)
process.exitCode = problems.length > 0 ? 1 : 0
```
