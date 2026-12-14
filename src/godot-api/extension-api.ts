import { z } from 'zod'
import { describeError } from '../errors.ts'
import { issueProblems } from './issue-problems.ts'

/**
 * A 64-bit integer: a `number` when it is a safe integer, else a `bigint`, which
 * `parseExtensionApi` makes from the integer's source text. An unsafe integer that reaches the
 * schema as a `number` has already been rounded, so it fails.
 */
const Int64Schema = z.union([
  z.int(),
  z
    .bigint()
    .min(-(2n ** 63n))
    .max(2n ** 63n - 1n),
])
const HashSchema = z.int().min(0).max(0xffff_ffff)
const CountSchema = z.int().min(0)
const BuildConfigurationSchema = z.enum(['float_32', 'float_64', 'double_32', 'double_64'])

export const ExtensionApiHeaderSchema = z.strictObject({
  version_major: CountSchema,
  version_minor: CountSchema,
  version_patch: CountSchema,
  version_status: z.string(),
  version_build: z.string(),
  version_full_name: z.string(),
  precision: z.string(),
})

export const ExtensionApiClassSizesSchema = z.strictObject({
  build_configuration: BuildConfigurationSchema,
  sizes: z.array(z.strictObject({ name: z.string(), size: CountSchema })),
})

export const ExtensionApiClassMemberOffsetsSchema = z.strictObject({
  build_configuration: BuildConfigurationSchema,
  classes: z.array(
    z.strictObject({
      name: z.string(),
      members: z.array(
        z.strictObject({ member: z.string(), offset: CountSchema, meta: z.string() }),
      ),
    }),
  ),
})

/** An enum value, or a class's integer constant. */
export const ExtensionApiConstantSchema = z.strictObject({ name: z.string(), value: Int64Schema })

export const ExtensionApiGlobalConstantSchema = z.strictObject({
  name: z.string(),
  value: Int64Schema,
  is_bitfield: z.boolean(),
})

/** A global enum, or a class's enum. */
export const ExtensionApiEnumSchema = z.strictObject({
  name: z.string(),
  is_bitfield: z.boolean(),
  values: z.array(ExtensionApiConstantSchema),
})

/** An argument of a method, signal, utility function or builtin class constructor. */
export const ExtensionApiArgumentSchema = z.strictObject({
  name: z.string(),
  type: z.string(),
  meta: z.string().optional(),
  default_value: z.string().optional(),
})

/** A class method's return value. */
export const ExtensionApiValueSchema = z.strictObject({
  type: z.string(),
  meta: z.string().optional(),
})

export const ExtensionApiUtilityFunctionSchema = z.strictObject({
  name: z.string(),
  return_type: z.string().optional(),
  category: z.string(),
  is_vararg: z.boolean(),
  hash: HashSchema,
  arguments: z.array(ExtensionApiArgumentSchema).optional(),
})

export const ExtensionApiBuiltinMemberSchema = z.strictObject({
  name: z.string(),
  type: z.string(),
})

/** A builtin class's constant. Its value is constructor text, such as `Vector2(0, 0)`. */
export const ExtensionApiBuiltinConstantSchema = z.strictObject({
  name: z.string(),
  type: z.string(),
  value: z.string(),
})

export const ExtensionApiBuiltinEnumSchema = z.strictObject({
  name: z.string(),
  values: z.array(ExtensionApiConstantSchema),
})

/** An operator, with no `right_type` when it is unary. */
export const ExtensionApiOperatorSchema = z.strictObject({
  name: z.string(),
  right_type: z.string().optional(),
  return_type: z.string(),
})

export const ExtensionApiBuiltinMethodSchema = z.strictObject({
  name: z.string(),
  return_type: z.string().optional(),
  is_vararg: z.boolean(),
  is_const: z.boolean(),
  is_static: z.boolean(),
  hash: HashSchema,
  hash_compatibility: z.array(HashSchema).optional(),
  arguments: z.array(ExtensionApiArgumentSchema).optional(),
})

export const ExtensionApiConstructorSchema = z.strictObject({
  index: CountSchema,
  arguments: z.array(ExtensionApiArgumentSchema).optional(),
})

export const ExtensionApiBuiltinClassSchema = z.strictObject({
  name: z.string(),
  indexing_return_type: z.string().optional(),
  is_keyed: z.boolean(),
  members: z.array(ExtensionApiBuiltinMemberSchema).optional(),
  constants: z.array(ExtensionApiBuiltinConstantSchema).optional(),
  enums: z.array(ExtensionApiBuiltinEnumSchema).optional(),
  operators: z.array(ExtensionApiOperatorSchema).optional(),
  methods: z.array(ExtensionApiBuiltinMethodSchema).optional(),
  constructors: z.array(ExtensionApiConstructorSchema).optional(),
  has_destructor: z.boolean(),
})

/** A class method. Only a virtual method has `is_required`. */
export const ExtensionApiMethodSchema = z.strictObject({
  name: z.string(),
  is_const: z.boolean(),
  is_vararg: z.boolean(),
  is_static: z.boolean(),
  is_virtual: z.boolean(),
  is_required: z.boolean().optional(),
  hash: HashSchema,
  hash_compatibility: z.array(HashSchema).optional(),
  return_value: ExtensionApiValueSchema.optional(),
  arguments: z.array(ExtensionApiArgumentSchema).optional(),
})

export const ExtensionApiSignalSchema = z.strictObject({
  name: z.string(),
  arguments: z.array(ExtensionApiArgumentSchema).optional(),
})

export const ExtensionApiPropertySchema = z.strictObject({
  type: z.string(),
  name: z.string(),
  setter: z.string().optional(),
  getter: z.string().optional(),
  index: z.int().optional(),
})

export const ExtensionApiClassSchema = z.strictObject({
  name: z.string(),
  is_refcounted: z.boolean(),
  is_instantiable: z.boolean(),
  inherits: z.string().optional(),
  api_type: z.enum(['core', 'editor', 'extension', 'editor_extension']),
  constants: z.array(ExtensionApiConstantSchema).optional(),
  enums: z.array(ExtensionApiEnumSchema).optional(),
  methods: z.array(ExtensionApiMethodSchema).optional(),
  signals: z.array(ExtensionApiSignalSchema).optional(),
  properties: z.array(ExtensionApiPropertySchema).optional(),
})

export const ExtensionApiSingletonSchema = z.strictObject({ name: z.string(), type: z.string() })

/** A native structure. Its format lists C fields, such as `float left;float right`. */
export const ExtensionApiNativeStructureSchema = z.strictObject({
  name: z.string(),
  format: z.string(),
})

/**
 * Describes `extension_api.json` as Godot 4.7 writes it with `--dump-extension-api`. Every object is
 * strict, so a field a new Godot version adds fails here instead of reaching a binding generator.
 * The `description` fields `--dump-extension-api-with-docs` adds fail too. `z.toJSONSchema()`
 * refuses this schema, since JSON Schema has no `bigint`.
 */
export const ExtensionApiSchema = z.strictObject({
  header: ExtensionApiHeaderSchema,
  builtin_class_sizes: z.array(ExtensionApiClassSizesSchema),
  builtin_class_member_offsets: z.array(ExtensionApiClassMemberOffsetsSchema),
  global_constants: z.array(ExtensionApiGlobalConstantSchema),
  global_enums: z.array(ExtensionApiEnumSchema),
  utility_functions: z.array(ExtensionApiUtilityFunctionSchema),
  builtin_classes: z.array(ExtensionApiBuiltinClassSchema),
  classes: z.array(ExtensionApiClassSchema),
  singletons: z.array(ExtensionApiSingletonSchema),
  native_structures: z.array(ExtensionApiNativeStructureSchema),
})

export type ExtensionApiHeader = z.infer<typeof ExtensionApiHeaderSchema>
export type ExtensionApiClassSizes = z.infer<typeof ExtensionApiClassSizesSchema>
export type ExtensionApiClassMemberOffsets = z.infer<typeof ExtensionApiClassMemberOffsetsSchema>
export type ExtensionApiConstant = z.infer<typeof ExtensionApiConstantSchema>
export type ExtensionApiGlobalConstant = z.infer<typeof ExtensionApiGlobalConstantSchema>
export type ExtensionApiEnum = z.infer<typeof ExtensionApiEnumSchema>
export type ExtensionApiArgument = z.infer<typeof ExtensionApiArgumentSchema>
export type ExtensionApiValue = z.infer<typeof ExtensionApiValueSchema>
export type ExtensionApiUtilityFunction = z.infer<typeof ExtensionApiUtilityFunctionSchema>
export type ExtensionApiBuiltinMember = z.infer<typeof ExtensionApiBuiltinMemberSchema>
export type ExtensionApiBuiltinConstant = z.infer<typeof ExtensionApiBuiltinConstantSchema>
export type ExtensionApiBuiltinEnum = z.infer<typeof ExtensionApiBuiltinEnumSchema>
export type ExtensionApiOperator = z.infer<typeof ExtensionApiOperatorSchema>
export type ExtensionApiBuiltinMethod = z.infer<typeof ExtensionApiBuiltinMethodSchema>
export type ExtensionApiConstructor = z.infer<typeof ExtensionApiConstructorSchema>
export type ExtensionApiBuiltinClass = z.infer<typeof ExtensionApiBuiltinClassSchema>
export type ExtensionApiMethod = z.infer<typeof ExtensionApiMethodSchema>
export type ExtensionApiSignal = z.infer<typeof ExtensionApiSignalSchema>
export type ExtensionApiProperty = z.infer<typeof ExtensionApiPropertySchema>
export type ExtensionApiClass = z.infer<typeof ExtensionApiClassSchema>
export type ExtensionApiSingleton = z.infer<typeof ExtensionApiSingletonSchema>
export type ExtensionApiNativeStructure = z.infer<typeof ExtensionApiNativeStructureSchema>
export type ExtensionApi = z.infer<typeof ExtensionApiSchema>

/** Parses `extension_api.json`'s text, returning the API or every problem. */
export function parseExtensionApi(text: string): ExtensionApi | { problems: string[] } {
  let json: unknown
  try {
    json = JSON.parse(text, exactIntegerReviver)
  } catch (error) {
    return { problems: [`not JSON: ${describeError(error)}`] }
  }
  const result = ExtensionApiSchema.safeParse(json)
  return result.success ? result.data : { problems: issueProblems(result.error) }
}

/**
 * Returns an integer that a `number` can't hold exactly as a `bigint` made from its source text.
 * `global_constants` holds `INT64_MIN` and `INT64_MAX`.
 */
function exactIntegerReviver(_key: string, value: unknown, context?: { source: string }): unknown {
  if (typeof value === 'number' && !Number.isSafeInteger(value) && context !== undefined) {
    if (/^-?\d+$/.test(context.source)) return BigInt(context.source)
  }
  return value
}
