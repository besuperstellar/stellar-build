import { z } from 'zod'
import { GodotAddonSchema } from './addons/manifest.ts'
import { ExpectationSchema } from './android/expectation.ts'
import { AssetsLockSchema } from './assets/manifest.ts'
import { LockFileSchema } from './pinned-files/lock.ts'

export const PACKAGE_NAME = '@besuperstellar/stellar-build'

/** The JSON Schemas the package publishes in `schemas/`, each generated from a Zod schema. */
export const PUBLISHED_SCHEMAS = [
  { file: 'pinned-files.schema.json', schema: LockFileSchema },
  { file: 'inspection-expectation.schema.json', schema: ExpectationSchema },
  { file: 'godot-addon.schema.json', schema: GodotAddonSchema },
  { file: 'assets-lock.schema.json', schema: AssetsLockSchema },
] as const

/** Returns each published schema's file name and text, with an `$id` naming the version's URL. */
export function generateSchemaFiles(version: string): { file: string; text: string }[] {
  return PUBLISHED_SCHEMAS.map(({ file, schema }) => {
    const generated = z.toJSONSchema(schema, { target: 'draft-2020-12' })
    const document = {
      $schema: generated.$schema,
      $id: `https://unpkg.com/${PACKAGE_NAME}@${version}/schemas/${file}`,
      ...generated,
    }
    return { file, text: `${JSON.stringify(document, null, 2)}\n` }
  })
}

export const PackageJsonSchema = z.object({ name: z.literal(PACKAGE_NAME), version: z.string() })
