import { copyFile, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readGodotApi } from './read-godot-api.ts'

const FIXTURES = join(import.meta.dirname, '../../test/fixtures/godot-api')

describe('readGodotApi', () => {
  it('reads and parses both files', async () => {
    const api = await readGodotApi(FIXTURES)
    if ('problems' in api) throw new Error(api.problems.join('\n'))
    expect(api.extensionApi.header.version_patch).toBe(2)
    expect(api.gdextensionInterface.format_version).toBe(1)
  })

  it("lists every problem of both files, each with the file's path", async () => {
    const folder = await mkdtemp(join(tmpdir(), 'read-godot-api-'))
    await writeFile(join(folder, 'extension_api.json'), '{}')
    expect(await readGodotApi(folder)).toEqual({
      problems: [
        ...[
          'header',
          'builtin_class_sizes',
          'builtin_class_member_offsets',
          'global_constants',
          'global_enums',
          'utility_functions',
          'builtin_classes',
          'classes',
          'singletons',
          'native_structures',
        ].map(section =>
          expect.stringMatching(new RegExp(`^${join(folder, 'extension_api.json')}: ${section}: `)),
        ),
        expect.stringMatching(new RegExp(`^${join(folder, 'gdextension_interface.json')}: ENOENT`)),
      ],
    })
  })

  it('reads one good file and reports the other', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'read-godot-api-'))
    await copyFile(join(FIXTURES, 'extension_api.json'), join(folder, 'extension_api.json'))
    await writeFile(join(folder, 'gdextension_interface.json'), 'not json')
    expect(await readGodotApi(folder)).toEqual({
      problems: [expect.stringMatching(/gdextension_interface\.json: not JSON: /)],
    })
  })
})
