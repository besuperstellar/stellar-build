import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { ExtensionApiSchema, parseExtensionApi } from './extension-api.ts'

const FIXTURE = join(import.meta.dirname, '../../test/fixtures/godot-api/extension_api.json')

let text = ''

beforeAll(async () => {
  text = await readFile(FIXTURE, 'utf8')
})

function parsed(source: string) {
  const api = parseExtensionApi(source)
  if ('problems' in api) throw new Error(api.problems.join('\n'))
  return api
}

/** Returns `text` with `from` replaced once, failing when `from` isn't there. */
function edited(from: string, to: string): string {
  expect(text).toContain(from)
  return text.replace(from, to)
}

describe('parseExtensionApi', () => {
  it('parses every section of the trimmed 4.7.2 dump', () => {
    const api = parsed(text)
    expect(api.header.version_full_name).toBe('Godot Engine v4.7.2.stable.official')
    expect(api.classes.map(apiClass => apiClass.name)).toContain('RefCounted')
    expect(api.builtin_class_sizes.map(sizes => sizes.build_configuration)).toEqual([
      'float_32',
      'float_64',
      'double_32',
      'double_64',
    ])
  })

  it('keeps integers beyond MAX_SAFE_INTEGER exact, as bigint', () => {
    const constants = new Map(parsed(text).global_constants.map(c => [c.name, c.value]))
    expect(constants.get('INT64_MAX')).toBe(9223372036854775807n)
    expect(constants.get('INT64_MIN')).toBe(-9223372036854775808n)
    expect(constants.get('UINT32_MAX')).toBe(4294967295)
  })

  it('fails an unsafe integer that reached the schema as a rounded number', () => {
    const result = ExtensionApiSchema.safeParse(JSON.parse(text))
    expect(result.success).toBe(false)
    expect(result.error?.issues.map(issue => issue.path.join('.'))).toEqual([
      'global_constants.9.value',
      'global_constants.10.value',
    ])
  })

  it('fails a 64-bit value beyond INT64_MAX', () => {
    const api = parseExtensionApi(
      edited('"value": 9223372036854775807', '"value": 9223372036854775808'),
    )
    expect(api).toEqual({
      problems: [expect.stringMatching(/^global_constants\[10\]\.value: /)],
    })
  })

  it('fails a hash beyond 32 bits, and passes the largest 32-bit hash', () => {
    expect(parseExtensionApi(edited('"hash": 2140049587', '"hash": 4294967296'))).toEqual({
      problems: [expect.stringMatching(/^utility_functions\[0\]\.hash: /)],
    })
    expect(parsed(edited('"hash": 2140049587', '"hash": 4294967295'))).toBeDefined()
  })

  it('fails an unknown field, naming where it is', () => {
    expect(
      parseExtensionApi(edited('"name": "Object",', '"name": "Object", "is_new": true,')),
    ).toEqual({
      problems: [expect.stringMatching(/^classes\[\d+\]: Unrecognized key: "is_new"$/)],
    })
    expect(parseExtensionApi(edited('"header": {', '"new_section": [], "header": {'))).toEqual({
      problems: ['Unrecognized key: "new_section"'],
    })
  })

  it('fails an unknown api_type or build_configuration', () => {
    expect(parseExtensionApi(edited('"api_type": "core"', '"api_type": "plugin"'))).toEqual({
      problems: [expect.stringMatching(/^classes\[\d+\]\.api_type: /)],
    })
    expect(
      parseExtensionApi(edited('"build_configuration": "float_32"', '"build_configuration": "x"')),
    ).toEqual({
      problems: [expect.stringMatching(/^builtin_class_sizes\[0\]\.build_configuration/)],
    })
  })

  it('fails a missing section, and text that is not JSON', () => {
    expect(parseExtensionApi('{}')).toMatchObject({
      problems: expect.arrayContaining([expect.stringMatching(/^header: /)]),
    })
    expect(parseExtensionApi('{')).toEqual({
      problems: [expect.stringMatching(/^not JSON: /)],
    })
  })
})
