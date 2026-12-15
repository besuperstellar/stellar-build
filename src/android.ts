export {
  androidInspectCommand,
  androidLockSdkCommand,
  androidSetupCommand,
  androidToolchainCommand,
  readAndroidSdkLock,
  readExpectation,
} from './android/commands.ts'
export { dexClassNames } from './android/dex.ts'
export { type Expectation, ExpectationSchema, inspectionProblems } from './android/expectation.ts'
export {
  androidEditorSettings,
  type EditorSettingsFile,
  type GodotHomeLayout,
  godotHomeLayout,
  godotToolEnvironment,
  writeGodotHome,
} from './android/godot-home.ts'
export {
  findAapt2,
  type InspectedPackage,
  inspectAndroidPackage,
  inspectedPackageJson,
  type PackagedNativeLibrary,
} from './android/inspect.ts'
export {
  createDebugKeystore,
  type DebugKeystore,
  debugKeystore,
  debugKeystoreArguments,
} from './android/keystore.ts'
export {
  declaredNativeLibraries,
  godotPlugins,
  launcherActivities,
  type ManifestTree,
  manifestElements,
  manifestPermissions,
  parseAapt2Xmltree,
  parseManifestXml,
} from './android/manifest.ts'
export {
  ANDROID_GROUP,
  type AndroidSdkLock,
  AndroidSdkLockSchema,
  DEFAULT_SDK_LOCK,
  type DownloadedArchive,
  groupSdkArchives,
  type PlannedSdkLock,
  planSdkLock,
  type ResolvedSdkPackage,
  SdkPackagePathSchema,
  sdkEntryName,
} from './android/sdk-lock.ts'
export {
  GOOGLE_SDK_REPOSITORY,
  packageXmlFromManifest,
  remotePackageBody,
  type SdkArchive,
  sdkArchives,
  sdkManifestPath,
  selectSdkArchive,
} from './android/sdk-repository.ts'
export {
  type AndroidSetupPlan,
  installSdkPackage,
  PACKAGE_STAMP,
  type PackageStamp,
  PackageStampSchema,
  planAndroidSetup,
  readPackageStamps,
  type SdkPackageInstall,
} from './android/setup.ts'
export {
  type AndroidRequirements,
  type AndroidToolchain,
  type AndroidToolchainVariables,
  androidToolchainVariables,
  defaultSdkFolder,
  type FoundToolchain,
  findAndroidToolchain,
  findJdk,
  javaMajorVersion,
  jdkHome,
  missingSdkPackages,
  pinnedJdkEntry,
  sdkPackageFolder,
  type ToolchainLocks,
} from './android/toolchain.ts'
