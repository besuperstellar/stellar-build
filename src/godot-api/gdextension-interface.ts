import { z } from 'zod'
import { describeError } from '../errors.ts'
import { issueProblems } from './issue-problems.ts'

// Leave unanchored to match "4\\.[0-9]+" in Godot's gdextension_interface.schema.json.
const SincePattern = /4\.[0-9]+/
const DescriptionSchema = z.array(z.string())

export const GdextensionDeprecationSchema = z.strictObject({
  since: z.string().regex(SincePattern),
  message: z.string().regex(/\.$/).optional(),
  replace_with: z.string().optional(),
})

export const GdextensionArgumentSchema = z.strictObject({
  type: z.string(),
  name: z.string().optional(),
  description: DescriptionSchema.optional(),
})

export const GdextensionReturnValueSchema = z.strictObject({
  type: z.string(),
  description: DescriptionSchema.optional(),
})

const typeCommon = {
  name: z.string(),
  description: DescriptionSchema.optional(),
  deprecated: GdextensionDeprecationSchema.optional(),
}

/** A C type the interface declares, by its `kind`. */
export const GdextensionTypeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...typeCommon,
    kind: z.literal('enum'),
    is_bitfield: z.boolean().optional(),
    values: z.array(
      z.strictObject({
        name: z.string(),
        value: z.number(),
        description: DescriptionSchema.optional(),
      }),
    ),
  }),
  z.strictObject({
    ...typeCommon,
    kind: z.literal('handle'),
    parent: z.string().optional(),
    is_const: z.boolean().optional(),
    is_uninitialized: z.boolean().optional(),
  }),
  z.strictObject({ ...typeCommon, kind: z.literal('alias'), type: z.string() }),
  z.strictObject({
    ...typeCommon,
    kind: z.literal('struct'),
    members: z.array(
      z.strictObject({
        name: z.string(),
        type: z.string(),
        description: DescriptionSchema.optional(),
      }),
    ),
  }),
  z.strictObject({
    ...typeCommon,
    kind: z.literal('function'),
    return_value: GdextensionReturnValueSchema.optional(),
    arguments: z.array(GdextensionArgumentSchema),
  }),
])

/** A function an extension gets from Godot by name. */
export const GdextensionInterfaceFunctionSchema = z.strictObject({
  name: z.string(),
  return_value: GdextensionReturnValueSchema.optional(),
  arguments: z.array(GdextensionArgumentSchema),
  description: DescriptionSchema,
  since: z.string().regex(SincePattern),
  deprecated: GdextensionDeprecationSchema.optional(),
  see: z.array(z.string()).optional(),
  legacy_type_name: z.string().optional(),
})

/**
 * Describes `gdextension_interface.json` as Godot writes it with
 * `--dump-gdextension-interface-json`, matching Godot's `gdextension_interface.schema.json` for
 * `format_version` 1. Every object is strict, as in Godot's schema.
 */
export const GdextensionInterfaceSchema = z.strictObject({
  _copyright: z.array(z.string()),
  $schema: z.literal('./gdextension_interface.schema.json'),
  format_version: z.literal(1),
  types: z.array(GdextensionTypeSchema),
  interface: z.array(GdextensionInterfaceFunctionSchema),
})

export type GdextensionDeprecation = z.infer<typeof GdextensionDeprecationSchema>
export type GdextensionArgument = z.infer<typeof GdextensionArgumentSchema>
export type GdextensionReturnValue = z.infer<typeof GdextensionReturnValueSchema>
export type GdextensionType = z.infer<typeof GdextensionTypeSchema>
export type GdextensionInterfaceFunction = z.infer<typeof GdextensionInterfaceFunctionSchema>
export type GdextensionInterface = z.infer<typeof GdextensionInterfaceSchema>

/** Parses `gdextension_interface.json`'s text, returning the interface or every problem. */
export function parseGdextensionInterface(
  text: string,
): GdextensionInterface | { problems: string[] } {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (error) {
    return { problems: [`not JSON: ${describeError(error)}`] }
  }
  const result = GdextensionInterfaceSchema.safeParse(json)
  return result.success ? result.data : { problems: issueProblems(result.error) }
}
