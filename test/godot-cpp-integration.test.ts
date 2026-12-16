import { execFile } from 'node:child_process'
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CommandContext } from '../src/command.ts'
import {
  godotExtensionListCommand,
  godotImportCommand,
  godotLibraryExportsCommand,
  godotRunCommand,
} from '../src/godot/commands.ts'
import { godotCppCmakeArguments } from '../src/godot-api/cmake.ts'
import { godotApiCommand } from '../src/godot-api/commands.ts'
import { fetchCommand, pinnedPathCommand } from '../src/pinned-files/commands.ts'
import { sha256File } from '../src/sha256-file.ts'

const PACKAGE_ROOT = join(import.meta.dirname, '..')
const PACKAGE_LOCK = join(PACKAGE_ROOT, 'pinned-files.json')
const FIXTURE = join(PACKAGE_ROOT, 'test/fixtures/godot-cpp-extension')
const GODOT_CPP_ENTRY = 'godot-cpp-10.0.0-stable'
const LINUX_GODOT_ENTRY = 'godot-4.7.2-linux-x86_64'
const EXPECTED_LINE = '[godot-cpp-fixture] ok'
const BUILD_TIMEOUT = 30 * 60 * 1000

// Prevent Python from writing __pycache__ into the shared cached godot-cpp source folder during
// CMake configure and build.
const BUILD_ENV = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }

// Docker on Linux writes into /work as root, so the script gives /work back to the host's user on
// exit, or the test couldn't remove it.
const CONTAINER_SCRIPT = `set -eu
trap 'chown -R "$HOST_OWNER" /work' EXIT
export DEBIAN_FRONTEND=noninteractive PYTHONDONTWRITEBYTECODE=1
apt-get update -qq
apt-get install -y -qq --no-install-recommends build-essential cmake python3 > /dev/null
cmake -S /work/fixture -B /work/build -DGODOT_CPP_SOURCE=/godot-cpp "$@"
cmake --build /work/build -j "$(nproc)"
mkdir /work/dump
cd /work/dump
"/godot/$GODOT_EXECUTABLE" --headless --dump-extension-api --dump-gdextension-interface-json
"/godot/$GODOT_EXECUTABLE" --headless --path /work/fixture/project --import
"/godot/$GODOT_EXECUTABLE" --headless --path /work/fixture/project
`

/**
 * Checks every library in a built fixture project's bin/ against its .gdextension: each exports the
 * entry symbol, and no C++ runtime symbol with global binding. On Linux that holds only with the
 * fixture's --exclude-libs link option.
 */
async function expectCleanExports(project: string, projectContext: CommandContext): Promise<void> {
  const libraries = (await readdir(join(project, 'bin'))).map(name => join('bin', name))
  expect(libraries.length).toBeGreaterThan(0)
  const result = await godotLibraryExportsCommand(
    [...libraries, '--gdextension', 'godot_cpp_fixture.gdextension'],
    projectContext,
  )
  expect(result.problems).toEqual([])
}

/** Runs `command`, and throws with the end of its output when it exits other than with 0. */
function runOrThrow(
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd: options.cwd, env: options.env ?? process.env, maxBuffer: 256 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const output = stdout + stderr
        if (error === null) return resolve(output)
        const tail = output.split('\n').slice(-60).join('\n')
        reject(new Error(`${command} ${args.join(' ')} failed: ${error.message}\n${tail}`))
      },
    )
  })
}

/** Maps every path under `folder` to its file's SHA-256, its link's target, or `folder`. */
async function folderDigest(folder: string): Promise<Map<string, string>> {
  const digest = new Map<string, string>()
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    const key = relative(folder, path)
    if (entry.isSymbolicLink()) digest.set(key, `link ${await readlink(path)}`)
    else if (entry.isDirectory()) digest.set(key, 'folder')
    else digest.set(key, await sha256File(path))
  }
  return digest
}

function lastLine(output: readonly string[], command: string): string {
  const line = output.at(-1)
  if (line === undefined) throw new Error(`${command} printed nothing`)
  return line
}

// Requires a C++ toolchain, CMake, python3, and Docker running ubuntu:24.04 as linux/amd64.
describe.runIf(process.env.STELLAR_BUILD_GODOT_CPP_TEST === '1')(
  'a GDExtension built with upstream godot-cpp and the derived API',
  () => {
    let work = ''
    let godotCppSource = ''
    let apiFolder = ''
    let cmakeArguments: string[] = []
    const context = (cwd: string): CommandContext => ({
      cwd,
      env: process.env,
      homeDirectory: homedir(),
      readStdin: async () => '',
    })

    beforeAll(async () => {
      work = await mkdtemp(join(tmpdir(), 'godot-cpp-integration-'))
      const fetched = await fetchCommand(
        [GODOT_CPP_ENTRY, LINUX_GODOT_ENTRY, '--all-hosts', '--lock', PACKAGE_LOCK],
        context(PACKAGE_ROOT),
      )
      expect(fetched.problems).toEqual([])
      const pinned = await pinnedPathCommand(
        [GODOT_CPP_ENTRY, '--lock', PACKAGE_LOCK],
        context(PACKAGE_ROOT),
      )
      godotCppSource = lastLine(pinned.output, 'pinned-path')
      const api = await godotApiCommand(['--lock', PACKAGE_LOCK], context(PACKAGE_ROOT))
      expect(api.problems).toEqual([])
      apiFolder = lastLine(api.output, 'godot api')
      const flags = await godotApiCommand(
        ['--lock', PACKAGE_LOCK, '--cmake-arguments'],
        context(PACKAGE_ROOT),
      )
      expect(flags.problems).toEqual([])
      cmakeArguments = flags.output
    }, BUILD_TIMEOUT)

    afterAll(async () => {
      if (work !== '') await rm(work, { recursive: true, force: true })
    })

    it("builds on this host, leaves godot-cpp's source unchanged, and loads in Godot", {
      timeout: BUILD_TIMEOUT,
    }, async () => {
      const fixture = join(work, 'host/fixture')
      const build = join(work, 'host/build')
      await cp(FIXTURE, fixture, { recursive: true })
      const before = await folderDigest(godotCppSource)
      await runOrThrow(
        'cmake',
        ['-S', fixture, '-B', build, `-DGODOT_CPP_SOURCE=${godotCppSource}`, ...cmakeArguments],
        { cwd: work, env: BUILD_ENV },
      )
      // Without a count, --parallel runs make -j unbounded: godot-cpp's 2,000 generated files compile at once
      // and exhaust a CI runner's memory.
      await runOrThrow('cmake', ['--build', build, '--parallel', String(availableParallelism())], {
        cwd: work,
        env: BUILD_ENV,
      })
      expect(await folderDigest(godotCppSource)).toEqual(before)

      const project = join(fixture, 'project')
      await expectCleanExports(project, context(project))
      const imported = await godotImportCommand(
        ['--version', '4.7.2', '--lock', PACKAGE_LOCK],
        context(project),
      )
      expect(imported.problems).toEqual([])
      const ran = await godotRunCommand(
        ['--version', '4.7.2', '--lock', PACKAGE_LOCK, '--expect-line', EXPECTED_LINE],
        context(project),
      )
      expect(ran.problems).toEqual([])
    })

    it('loads the extension from a symlinked addon folder, with the list stellar-build writes', {
      timeout: BUILD_TIMEOUT,
    }, async () => {
      const builtLibraries = join(work, 'host/fixture/project/bin')
      await access(builtLibraries).catch(() => {
        throw new Error(`${builtLibraries} is missing: the host build test runs first`)
      })
      // The addon sits outside the project, as a test project links a built addon in. Godot writes
      // its .uid files beside the .gdextension there.
      const addon = join(work, 'linked/addon')
      const project = join(work, 'linked/project')
      await cp(builtLibraries, join(addon, 'bin'), { recursive: true })
      await writeFile(
        join(addon, 'godot_cpp_fixture.gdextension'),
        [
          '[configuration]',
          '',
          'entry_symbol = "godot_cpp_fixture_init"',
          'compatibility_minimum = "4.7"',
          '',
          '[libraries]',
          '',
          'macos = "res://addons/fixture/bin/libgodot_cpp_fixture.dylib"',
          'linux.x86_64 = "res://addons/fixture/bin/libgodot_cpp_fixture.so"',
          '',
        ].join('\n'),
      )
      await mkdir(join(project, 'addons'), { recursive: true })
      for (const file of ['project.godot', 'main.gd', 'main.tscn']) {
        await cp(join(FIXTURE, 'project', file), join(project, file))
      }
      await symlink(addon, join(project, 'addons/fixture'))

      const listed = await godotExtensionListCommand([], context(project))
      expect(listed.problems).toEqual([])
      expect(await readFile(join(project, '.godot/extension_list.cfg'), 'utf8')).toBe(
        'res://addons/fixture/godot_cpp_fixture.gdextension\n',
      )
      const imported = await godotImportCommand(
        ['--version', '4.7.2', '--lock', PACKAGE_LOCK],
        context(project),
      )
      expect(imported.problems).toEqual([])
      const ran = await godotRunCommand(
        ['--version', '4.7.2', '--lock', PACKAGE_LOCK, '--expect-line', EXPECTED_LINE],
        context(project),
      )
      expect(ran.problems).toEqual([])
    })

    it('builds, dumps the API and loads in an ubuntu:24.04 container', {
      timeout: BUILD_TIMEOUT,
    }, async () => {
      const linux = join(work, 'linux')
      await cp(FIXTURE, join(linux, 'fixture'), { recursive: true })
      // Godot 4.7.2 crashes on exit from --import unless .godot/extension_list.cfg lists loaded
      // extensions.
      const listed = await godotExtensionListCommand([], context(join(linux, 'fixture/project')))
      expect(listed.problems).toEqual([])
      const linuxGodot = lastLine(
        (
          await pinnedPathCommand(
            [LINUX_GODOT_ENTRY, '--executable', '--lock', PACKAGE_LOCK],
            context(PACKAGE_ROOT),
          )
        ).output,
        'pinned-path',
      )
      const output = await runOrThrow(
        'docker',
        [
          'run',
          '--rm',
          '--platform',
          'linux/amd64',
          '--env',
          `GODOT_EXECUTABLE=${basename(linuxGodot)}`,
          '--env',
          `HOST_OWNER=${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
          '--volume',
          `${linux}:/work`,
          '--volume',
          `${godotCppSource}:/godot-cpp:ro`,
          '--volume',
          `${apiFolder}:/godot-api:ro`,
          '--volume',
          `${dirname(linuxGodot)}:/godot:ro`,
          'ubuntu:24.04',
          'bash',
          '-c',
          CONTAINER_SCRIPT,
          'container-script',
          ...godotCppCmakeArguments('/godot-api'),
        ],
        { cwd: work },
      )
      expect(output.split('\n')).toContain(EXPECTED_LINE)
      const linuxProject = join(linux, 'fixture/project')
      await expectCleanExports(linuxProject, context(linuxProject))
    })

    it('generates the same bindings on both hosts', async () => {
      const hostGen = await folderDigest(join(work, 'host/build/godot-cpp/gen'))
      expect(hostGen.size).toBeGreaterThan(2000)
      expect(await folderDigest(join(work, 'linux/build/godot-cpp/gen'))).toEqual(hostGen)
    })

    it("dumps the same API with the Linux editor as this host's", async () => {
      expect(await folderDigest(join(work, 'linux/dump'))).toEqual(await folderDigest(apiFolder))
    })
  },
)
