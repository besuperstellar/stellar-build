import { createHash } from 'node:crypto'
import { access, cp, mkdtemp, readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CommandContext } from '../src/command.ts'
import { godotImportCommand, godotRunCommand } from '../src/godot/commands.ts'
import { deriveGodotApi } from '../src/godot-api/dump.ts'
import { parseExtensionApi } from '../src/godot-api/extension-api.ts'
import { readGodotApi } from '../src/godot-api/read-godot-api.ts'

const PACKAGE_ROOT = join(import.meta.dirname, '..')
const PACKAGE_LOCK = join(PACKAGE_ROOT, 'pinned-files.json')

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

describe.runIf(process.env.STELLAR_BUILD_GODOT_TEST === '1')('Godot 4.7.2 headless', () => {
  it('imports the fixture project, then runs it', { timeout: 15 * 60 * 1000 }, async () => {
    const work = await mkdtemp(join(tmpdir(), 'godot-integration-'))
    const projectRoot = join(work, 'project')
    await cp(join(PACKAGE_ROOT, 'test/fixtures/godot-project'), projectRoot, { recursive: true })
    const context: CommandContext = {
      cwd: projectRoot,
      env: process.env,
      homeDirectory: homedir(),
      readStdin: async () => '',
    }
    const lock = (await exists(PACKAGE_LOCK)) ? ['--lock', PACKAGE_LOCK] : []
    const imported = await godotImportCommand(['--version', '4.7.2', ...lock], context)
    expect(imported.problems).toEqual([])
    const ran = await godotRunCommand(
      ['--version', '4.7.2', ...lock, '--expect-line', '[fixture] ok', '--timeout', '120'],
      context,
    )
    expect(ran.problems).toEqual([])
  })
})

describe.runIf(process.env.STELLAR_BUILD_GODOT_TEST === '1')("Godot 4.7.2's API", () => {
  it('derives the folder from the pinned editor, and parses both full dumps', {
    timeout: 15 * 60 * 1000,
  }, async () => {
    const derived = await deriveGodotApi(
      { ...process.env, HOME: process.env.HOME || homedir() },
      { lockPath: PACKAGE_LOCK, version: null },
    )
    if (!derived.ok) throw new Error(derived.problems.join('\n'))
    const sha256 = async (file: string) =>
      createHash('sha256')
        .update(await readFile(join(derived.folder, file)))
        .digest('hex')
    expect(await sha256('extension_api.json')).toBe(
      'd0e4c08c03b165156dabe6bfb6a906baf0069189f62035341230a246c86d6986',
    )
    expect(await sha256('gdextension_interface.json')).toBe(
      '7d8c0a039d9743eb8ebf88681ae0c641d8d3aa5ffca11081745a84da803e09a1',
    )
    const api = await readGodotApi(derived.folder)
    if ('problems' in api) throw new Error(api.problems.join('\n'))
    const hashes = [
      ...api.extensionApi.utility_functions,
      ...api.extensionApi.builtin_classes.flatMap(builtin => builtin.methods ?? []),
      ...api.extensionApi.classes.flatMap(apiClass => apiClass.methods ?? []),
    ]
    expect(hashes).toHaveLength(17_935)
    const text = await readFile(join(derived.folder, 'extension_api.json'), 'utf8')
    const started = performance.now()
    expect('problems' in parseExtensionApi(text)).toBe(false)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
