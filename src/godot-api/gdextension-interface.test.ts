import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { beforeAll, describe, expect, it } from 'vitest'
import { GdextensionInterfaceSchema, parseGdextensionInterface } from './gdextension-interface.ts'

const FIXTURES = join(import.meta.dirname, '../../test/fixtures/godot-api')

let text = ''

beforeAll(async () => {
  text = await readFile(join(FIXTURES, 'gdextension_interface.json'), 'utf8')
})

/** Returns the fixture as JSON, with `change` applied to it. */
function changed(change: (json: Record<string, unknown[]>) => unknown): unknown {
  const json = JSON.parse(text)
  change(json)
  return json
}

function typeNamed(json: Record<string, unknown[]>, name: string): object {
  const found = json.types?.find(
    type => typeof type === 'object' && type !== null && 'name' in type && type.name === name,
  )
  if (typeof found !== 'object' || found === null) throw new Error(`no type ${name}`)
  return found
}

function firstFunction(json: Record<string, unknown[]>): object {
  const found = json.interface?.[0]
  if (typeof found !== 'object' || found === null) throw new Error('no interface function')
  return found
}

describe('parseGdextensionInterface', () => {
  it('parses the trimmed 4.7.2 dump', () => {
    const parsed = parseGdextensionInterface(text)
    if ('problems' in parsed) throw new Error(parsed.problems.join('\n'))
    expect(parsed.format_version).toBe(1)
    expect(new Set(parsed.types.map(type => type.kind))).toEqual(
      new Set(['enum', 'handle', 'alias', 'struct', 'function']),
    )
  })

  it('fails an unknown field, naming where it is', () => {
    const json = JSON.parse(text)
    json.interface[0].is_new = true
    expect(parseGdextensionInterface(JSON.stringify(json))).toEqual({
      problems: ['interface[0]: Unrecognized key: "is_new"'],
    })
  })
})

describe('GdextensionInterfaceSchema', () => {
  it("accepts and rejects what Godot's gdextension_interface.schema.json does", async () => {
    const godotSchema = JSON.parse(
      await readFile(join(FIXTURES, 'gdextension_interface.schema.json'), 'utf8'),
    )
    // Ajv strictRequired rejects Godot's schema because each `then` block requires `name` and
    // `kind` without defining them.
    const validate = new Ajv2020({ strict: true, strictRequired: false }).compile(godotSchema)
    const cases: Record<string, { json: unknown; valid: boolean }> = {
      'the dump': { json: JSON.parse(text), valid: true },
      'an unknown top-level field': {
        json: changed(json => Object.assign(json, { x: [] })),
        valid: false,
      },
      'format_version 2': {
        json: changed(json => Object.assign(json, { format_version: 2 })),
        valid: false,
      },
      'another $schema': {
        json: changed(json => Object.assign(json, { $schema: 'other.json' })),
        valid: false,
      },
      'no _copyright': {
        json: changed(json => Reflect.deleteProperty(json, '_copyright')),
        valid: false,
      },
      'an unknown kind': {
        json: changed(json => Object.assign(typeNamed(json, 'GDExtensionInt'), { kind: 'union' })),
        valid: false,
      },
      'an unknown field on a handle': {
        json: changed(json =>
          Object.assign(typeNamed(json, 'GDExtensionConstVariantPtr'), { x: 1 }),
        ),
        valid: false,
      },
      "another kind's field on an enum": {
        json: changed(json =>
          Object.assign(typeNamed(json, 'GDExtensionCallErrorType'), { members: [] }),
        ),
        valid: false,
      },
      'an enum without values': {
        json: changed(json =>
          Reflect.deleteProperty(typeNamed(json, 'GDExtensionCallErrorType'), 'values'),
        ),
        valid: false,
      },
      'a fractional enum value': {
        json: changed(json =>
          Object.assign(typeNamed(json, 'GDExtensionCallErrorType'), {
            values: [{ name: 'HALF', value: 0.5 }],
          }),
        ),
        valid: true,
      },
      'an alias without type': {
        json: changed(json => Reflect.deleteProperty(typeNamed(json, 'GDExtensionInt'), 'type')),
        valid: false,
      },
      'a struct member with an unknown field': {
        json: changed(json =>
          Object.assign(typeNamed(json, 'GDExtensionPropertyInfo'), {
            members: [{ name: 'a', type: 'int', x: 1 }],
          }),
        ),
        valid: false,
      },
      'a function argument without a name': {
        json: changed(json =>
          Object.assign(typeNamed(json, 'GDExtensionClassCreateInstance'), {
            arguments: [{ type: 'void*' }],
          }),
        ),
        valid: true,
      },
      'a function without arguments': {
        json: changed(json =>
          Reflect.deleteProperty(typeNamed(json, 'GDExtensionClassCreateInstance'), 'arguments'),
        ),
        valid: false,
      },
      'a deprecation in 5.0': {
        json: changed(json =>
          Object.assign(typeNamed(json, 'GDExtensionClassCreateInstance'), {
            deprecated: { since: '5.0' },
          }),
        ),
        valid: false,
      },
      'a deprecation message without a final period': {
        json: changed(json =>
          Object.assign(firstFunction(json), {
            deprecated: { since: '4.6', message: 'No period' },
          }),
        ),
        valid: false,
      },
      'an interface function without a description': {
        json: changed(json => Reflect.deleteProperty(firstFunction(json), 'description')),
        valid: false,
      },
      'an interface function since 3.5': {
        json: changed(json => Object.assign(firstFunction(json), { since: '3.5' })),
        valid: false,
      },
      'a return value with an unknown field': {
        json: changed(json =>
          Object.assign(firstFunction(json), { return_value: { type: 'void*', x: 1 } }),
        ),
        valid: false,
      },
    }
    const verdicts = Object.fromEntries(
      Object.entries(cases).map(([name, { json }]) => [
        name,
        { zod: GdextensionInterfaceSchema.safeParse(json).success, godot: validate(json) },
      ]),
    )
    expect(verdicts).toEqual(
      Object.fromEntries(
        Object.entries(cases).map(([name, { valid }]) => [name, { zod: valid, godot: valid }]),
      ),
    )
  })
})
