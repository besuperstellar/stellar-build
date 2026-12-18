import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'
import { GodotAddonSchema } from './addons/manifest.ts'
import { ExpectationSchema } from './android/expectation.ts'
import { AssetsLockSchema } from './assets/manifest.ts'
import { LockFileSchema } from './pinned-files/lock.ts'
import { generateSchemaFiles, PackageJsonSchema } from './schemas.ts'

const root = join(import.meta.dirname, '..')

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'))
}

describe('the published JSON Schemas', () => {
  it('equal a fresh z.toJSONSchema() of their Zod schemas', async () => {
    const { version } = PackageJsonSchema.parse(await readJson(join(root, 'package.json')))
    for (const { file, text } of generateSchemaFiles(version)) {
      expect(await readFile(join(root, 'schemas', file), 'utf8')).toBe(text)
    }
  })

  it('agree with Zod on each fixture lock, except duplicate names, which only Zod catches', async () => {
    const schema = await readJson(join(root, 'schemas/pinned-files.schema.json'))
    const validate = new Ajv2020({ strict: true, validateFormats: false }).compile(
      typeof schema === 'object' && schema !== null ? schema : {},
    )
    const folder = join(root, 'test/fixtures/pinned-files')
    const verdicts: Record<string, { zod: boolean; jsonSchema: boolean }> = {}
    for (const file of (await readdir(folder)).filter(name => name.endsWith('.json')).sort()) {
      const lock = await readJson(join(folder, file))
      verdicts[file] = { zod: LockFileSchema.safeParse(lock).success, jsonSchema: validate(lock) }
    }
    expect(verdicts).toEqual({
      'duplicate-names.json': { zod: false, jsonSchema: true },
      'invalid.json': { zod: false, jsonSchema: false },
      'valid.json': { zod: true, jsonSchema: true },
    })
    const invalid = await readJson(join(folder, 'invalid.json'))
    const entries =
      typeof invalid === 'object' && invalid !== null && 'files' in invalid ? invalid.files : []
    for (const entry of Array.isArray(entries) ? entries : []) {
      const alone = { files: [entry] }
      expect(validate(alone)).toBe(LockFileSchema.safeParse(alone).success)
    }
  })

  it('agree with Zod on each fixture expectation file', async () => {
    const schema = await readJson(join(root, 'schemas/inspection-expectation.schema.json'))
    const validate = new Ajv2020({ strict: true, validateFormats: false }).compile(
      typeof schema === 'object' && schema !== null ? schema : {},
    )
    const folder = join(root, 'test/fixtures/inspection-expectations')
    const verdicts: Record<string, { zod: boolean; jsonSchema: boolean }> = {}
    for (const file of (await readdir(folder)).filter(name => name.endsWith('.json')).sort()) {
      const expectation = await readJson(join(folder, file))
      verdicts[file] = {
        zod: ExpectationSchema.safeParse(expectation).success,
        jsonSchema: validate(expectation),
      }
    }
    expect(verdicts).toEqual({
      'invalid.json': { zod: false, jsonSchema: false },
      'valid.json': { zod: true, jsonSchema: true },
    })
    const invalid = await readJson(join(folder, 'invalid.json'))
    for (const [key, value] of Object.entries(
      typeof invalid === 'object' && invalid !== null ? invalid : {},
    )) {
      const alone = { [key]: value }
      expect(validate(alone)).toBe(ExpectationSchema.safeParse(alone).success)
      expect(validate(alone)).toBe(false)
    }
  })

  it('agrees with Zod on valid and invalid godotAddon manifests', async () => {
    const schema = await readJson(join(root, 'schemas/godot-addon.schema.json'))
    const validate = new Ajv2020({ strict: true, validateFormats: false }).compile(
      typeof schema === 'object' && schema !== null ? schema : {},
    )
    const cases: { value: unknown; expected: boolean }[] = [
      {
        value: {
          folder: 'addons/example-kit',
          source: 'addon',
          gdextension: 'example.gdextension',
          editorPlugins: ['res://addons/example-kit/plugin.cfg'],
          evaluateAtStart: ['res://addons/example-kit/'],
          exclude: ['**/*.test.ts'],
          imports: { '@example/kit': 'res://addons/example-kit/index.ts' },
          types: {
            godot: 'types/godot.d.ts',
            godotEditor: 'types/godot-editor.d.ts',
            godotWorker: 'types/godot-worker.d.ts',
          },
        },
        expected: true,
      },
      {
        value: { folder: 'addons/example-core/vendor', source: 'godot' },
        expected: true,
      },
      {
        value: { folder: 'addons/snake_case', source: 'addon' },
        expected: false,
      },
      {
        value: {
          folder: 'addons/example',
          source: 'addon',
          imports: { '@example/bad': 'res://src/outside.ts' },
        },
        expected: false,
      },
      {
        value: { folder: 'addons/example', source: 'addon', extraField: true },
        expected: false,
      },
    ]
    for (const testCase of cases) {
      expect(GodotAddonSchema.safeParse(testCase.value).success).toBe(testCase.expected)
      expect(validate(testCase.value)).toBe(testCase.expected)
    }
  })

  it('agrees with Zod on valid and invalid assets.lock.json manifests', async () => {
    const schema = await readJson(join(root, 'schemas/assets-lock.schema.json'))
    const validate = new Ajv2020({ strict: true, validateFormats: false }).compile(
      typeof schema === 'object' && schema !== null ? schema : {},
    )
    const cases: { value: unknown; expected: boolean }[] = [
      {
        value: {
          $schema: './node_modules/@besuperstellar/stellar-build/schemas/assets-lock.schema.json',
          store: 's3://example-assets-cas/sha256',
          patterns: ['**/*.glb', '**/*.png'],
          files: {
            'cast/character.glb': { sha256: 'a'.repeat(64), size: 4096 },
          },
        },
        expected: true,
      },
      {
        value: {
          store: 'https://assets.example.com/sha256',
          patterns: ['*.png'],
          files: {},
        },
        expected: true,
      },
      {
        value: {
          store: 'ftp://assets.example.com/sha256',
          patterns: ['*.png'],
          files: {},
        },
        expected: false,
      },
      {
        value: {
          store: 's3://example-assets-cas/sha256',
          patterns: [],
          files: {},
        },
        expected: false,
      },
      {
        value: {
          store: 's3://example-assets-cas/sha256',
          patterns: ['*.png'],
          files: { 'bad.png': { sha256: 'not-a-sha256', size: 10 } },
        },
        expected: false,
      },
    ]
    for (const testCase of cases) {
      expect(AssetsLockSchema.safeParse(testCase.value).success).toBe(testCase.expected)
      expect(validate(testCase.value)).toBe(testCase.expected)
    }
  })
})
