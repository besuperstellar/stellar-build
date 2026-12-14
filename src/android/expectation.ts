import { z } from 'zod'
import type { NativeLibrary } from '../native-library/native-library.ts'
import type { InspectedPackage } from './inspect.ts'

const ClassNameSchema = z
  .string()
  .regex(/^[^./;\s][^.;\s]*$/, 'must be a class name with slashes, such as com/example/Name')
const PackagePathSchema = z.string().min(1)

export const ExpectationSchema = z
  .strictObject({
    $schema: z.string().optional(),
    about: z.string().optional(),
    plugins: z
      .record(z.string().min(1), z.string().min(1))
      .optional()
      .meta({ description: 'Each Godot plugin the manifest must declare, with its class.' }),
    onlyThesePlugins: z
      .boolean()
      .optional()
      .meta({ description: 'Rejects any Godot plugin that plugins does not name.' }),
    classes: z
      .array(ClassNameSchema)
      .optional()
      .meta({ description: 'Classes the package must define, as com/example/Name.' }),
    forbiddenClasses: z
      .array(ClassNameSchema)
      .optional()
      .meta({ description: 'Classes the package must not define.' }),
    nativeLibraries: z
      .array(PackagePathSchema)
      .optional()
      .meta({ description: 'Native libraries the package must hold, by full path.' }),
    onlyTheseNativeLibraries: z
      .boolean()
      .optional()
      .meta({ description: 'Rejects any native library that nativeLibraries does not name.' }),
    forbiddenNativeLibraries: z
      .array(z.string().regex(/^[^/]+$/, 'must be a file name'))
      .optional()
      .meta({ description: 'File names no native library may have, in any folder.' }),
    declaredSystemLibraries: z
      .array(z.string().min(1))
      .optional()
      .meta({ description: 'Libraries the manifest must name in <uses-native-library>.' }),
    exportedSymbols: z
      .record(PackagePathSchema, z.array(z.string().min(1)))
      .optional()
      .meta({ description: 'Symbols each native library, by full path, must export.' }),
    permissions: z
      .array(z.string().min(1))
      .optional()
      .meta({ description: 'Permissions the manifest must name in <uses-permission>.' }),
    exportedLauncher: z.boolean().optional().meta({
      description: 'Requires a launcher activity, with every launcher activity exported.',
    }),
    nativeLibraryPageSize: z
      .int()
      .min(1)
      .optional()
      .meta({
        description:
          "Requires each native library's PT_LOAD alignments to be multiples of this, and in an " +
          "APK a stored library's data to start at a multiple of it.",
      }),
    assets: z
      .array(PackagePathSchema)
      .optional()
      .meta({ description: 'Files the package must hold, by full path.' }),
  })
  .meta({
    title: 'Inspection expectation',
    description: 'What stellar-build android inspect --expect checks an APK or .aar against.',
  })

export type Expectation = z.infer<typeof ExpectationSchema>

/** Returns every way an inspected package fails an expectation. */
export function inspectionProblems(
  inspected: InspectedPackage,
  expectation: Expectation,
): string[] {
  const problems: string[] = []
  const libraryPaths = new Set(inspected.nativeLibraries.map(library => library.path))
  const entryNames = new Set(inspected.entries.map(entry => entry.name))
  for (const [plugin, className] of Object.entries(expectation.plugins ?? {})) {
    const declared = inspected.godotPlugins.get(plugin)
    if (declared === undefined) {
      problems.push(`the manifest declares no Godot plugin ${plugin}`)
    } else if (declared !== className) {
      problems.push(`the Godot plugin ${plugin} names the class ${declared}, not ${className}`)
    }
  }
  if (expectation.onlyThesePlugins === true) {
    for (const plugin of inspected.godotPlugins.keys()) {
      if (expectation.plugins?.[plugin] === undefined) {
        problems.push(`the manifest declares the Godot plugin ${plugin}, which isn't expected`)
      }
    }
  }
  for (const className of expectation.classes ?? []) {
    if (!inspected.classes.has(className))
      problems.push(`the package defines no class ${className}`)
  }
  for (const className of expectation.forbiddenClasses ?? []) {
    if (inspected.classes.has(className)) {
      problems.push(`the package defines ${className}, which it must not`)
    }
  }
  for (const path of expectation.nativeLibraries ?? []) {
    if (!libraryPaths.has(path)) problems.push(`the package holds no native library ${path}`)
  }
  if (expectation.onlyTheseNativeLibraries === true) {
    const expected = new Set(expectation.nativeLibraries ?? [])
    for (const library of inspected.nativeLibraries) {
      if (!expected.has(library.path)) {
        problems.push(`the package holds the native library ${library.path}, which isn't expected`)
      }
    }
  }
  const forbidden = new Set(expectation.forbiddenNativeLibraries ?? [])
  for (const library of inspected.nativeLibraries) {
    const fileName = library.path.split('/').at(-1) ?? ''
    if (forbidden.has(fileName))
      problems.push(`the package holds ${library.path}, which it must not`)
  }
  const declared = new Set(inspected.declaredNativeLibraries.map(library => library.name))
  for (const name of expectation.declaredSystemLibraries ?? []) {
    if (!declared.has(name)) problems.push(`the manifest has no <uses-native-library> for ${name}`)
  }
  for (const [path, symbols] of Object.entries(expectation.exportedSymbols ?? {})) {
    const library = inspected.nativeLibraries.find(candidate => candidate.path === path)
    if (library === undefined) {
      problems.push(`the package holds no native library ${path} to export ${symbols.join(', ')}`)
      continue
    }
    if ('problem' in library.headers) {
      problems.push(`${path}: ${library.headers.problem}`)
      continue
    }
    const exported = exportedSymbols(library.headers)
    const missing = symbols.filter(symbol => !exported.has(symbol))
    if (missing.length > 0) problems.push(`${path} doesn't export ${missing.join(', ')}`)
  }
  const permissions = new Set(inspected.permissions)
  for (const permission of expectation.permissions ?? []) {
    if (!permissions.has(permission)) problems.push(`the manifest doesn't declare ${permission}`)
  }
  if (expectation.exportedLauncher === true) {
    if (inspected.launcherActivities.length === 0) {
      problems.push('the manifest has no activity with a MAIN action and a LAUNCHER category')
    }
    for (const launcher of inspected.launcherActivities) {
      if (launcher.exported !== true) {
        problems.push(`the launcher ${launcher.name} isn't android:exported="true"`)
      }
    }
  }
  if (expectation.nativeLibraryPageSize !== undefined) {
    problems.push(...pageSizeProblems(inspected, expectation.nativeLibraryPageSize))
  }
  for (const path of expectation.assets ?? []) {
    if (!entryNames.has(path)) problems.push(`the package holds no ${path}`)
  }
  return problems
}

/**
 * Applies Android's two rules for loading a native library on a device with `pageSize` pages:
 * every library's PT_LOAD segments must be aligned to a multiple of the page size, and a library
 * stored uncompressed in an APK, which Android maps in place, must also start at a multiple of it.
 * An `.aar` is packed again by Gradle, so the data offset in an `.aar` doesn't matter.
 */
function pageSizeProblems(inspected: InspectedPackage, pageSize: number): string[] {
  const problems: string[] = []
  for (const library of inspected.nativeLibraries) {
    if ('problem' in library.headers) {
      problems.push(`${library.path}: ${library.headers.problem}`)
      continue
    }
    if (library.headers.format !== 'elf') {
      problems.push(`${library.path} isn't an ELF library`)
      continue
    }
    const misaligned = library.headers.loadAlignments.filter(
      alignment => alignment < pageSize || alignment % pageSize !== 0,
    )
    if (misaligned.length > 0) {
      problems.push(
        `${library.path} has PT_LOAD alignments ${misaligned.join(', ')}, not multiples of ${pageSize}`,
      )
    }
    if (
      inspected.kind === 'apk' &&
      library.stored &&
      library.dataOffset !== null &&
      library.dataOffset % pageSize !== 0
    ) {
      problems.push(
        `${library.path} is stored uncompressed at offset ${library.dataOffset}, not a multiple of ${pageSize}`,
      )
    }
  }
  return problems
}

function exportedSymbols(library: NativeLibrary): Set<string> {
  if (library.format === 'elf') return library.exportedSymbols
  return new Set(library.architectures.flatMap(architecture => [...architecture.exportedSymbols]))
}
