import { mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type PinnedFakeGodot, pinFakeGodot } from '../../test/support/fake-godot.ts'
import { runCommandLine } from '../cli/dispatch.ts'
import type { CommandContext } from '../command.ts'
import { godotApiCommand } from './commands.ts'

const FIXTURES = join(import.meta.dirname, '../../test/fixtures/godot-api')

let pinned: PinnedFakeGodot | null = null

afterEach(async () => {
  await pinned?.server.close()
  pinned = null
})

describe('godotApiCommand', () => {
  async function setUp(
    body = `cp "${FIXTURES}/extension_api.json" "${FIXTURES}/gdextension_interface.json" .`,
  ): Promise<{ context: CommandContext; folder: string }> {
    const work = await realpath(await mkdtemp(join(tmpdir(), 'godot-api-command-')))
    pinned = await pinFakeGodot(work, '4.7.2.stable.official.ed1daf0bf', body)
    const context: CommandContext = {
      cwd: join(work, 'repo'),
      env: pinned.env,
      homeDirectory: work,
      readStdin: async () => '',
    }
    return { context, folder: join(work, 'cache/godot-api', pinned.sha256) }
  }

  it("prints the folder, from the current folder's pinned-files.json", async () => {
    const { context, folder } = await setUp()
    expect(await godotApiCommand([], context)).toEqual({
      problems: [],
      output: [folder],
      usageError: false,
    })
  })

  it('prints the two CMake flags with --cmake-arguments', async () => {
    const { context, folder } = await setUp()
    expect(await godotApiCommand(['--cmake-arguments', '--version', '4.7.2'], context)).toEqual({
      problems: [],
      output: [
        `-DGODOTCPP_CUSTOM_API_FILE=${folder}/extension_api.json`,
        `-DGODOTCPP_GDEXTENSION_DIR=${folder}`,
      ],
      usageError: false,
    })
  })

  it("prints nothing on standard output when the dump fails, and Godot's lines on standard error", async () => {
    const { context } = await setUp('echo "ERROR: no dump"; exit 1')
    expect(await runCommandLine(['godot', 'api', '--cmake-arguments'], context)).toEqual({
      exitCode: 1,
      stdout: [],
      stderr: ["godot-4.7.2-any's dump: Godot exited 1", 'ERROR: no dump'],
    })
  })

  it('names a lock with no editor of the version as a usage error', async () => {
    const { context } = await setUp()
    expect(await godotApiCommand(['--version', '4.6'], context)).toMatchObject({
      problems: [
        expect.stringMatching(
          /^pinned-files\.json pins no Godot editor for .* named godot-4\.6-\*$/,
        ),
      ],
      usageError: true,
    })
    expect(await godotApiCommand(['--version', 'latest'], context)).toMatchObject({
      problems: ['--version takes a Godot version, such as 4.7.2'],
      usageError: true,
    })
  })
})
