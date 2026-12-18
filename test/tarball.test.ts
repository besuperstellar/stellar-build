import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { serveBytes, startServer } from './support/http-server.ts'

const PACKAGE_ROOT = join(import.meta.dirname, '..')

function run(
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(
      command,
      args,
      { cwd: options.cwd, env: options.env ?? process.env, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({ code: error === null ? 0 : Number(error.code ?? 1), stdout, stderr })
      },
    )
  })
}

describe.runIf(process.env.STELLAR_BUILD_TARBALL_TEST === '1')('the packed tarball', () => {
  it('holds only dist/, schemas/, README.md, LICENSE and package.json', async () => {
    const [tarball] = (await readdir(join(PACKAGE_ROOT, 'dist-pack'))).filter(name =>
      name.endsWith('.tgz'),
    )
    if (tarball === undefined) throw new Error('dist-pack/ holds no tarball: run make dist')
    const listed = await run('tar', ['-tzf', join('dist-pack', tarball)], { cwd: PACKAGE_ROOT })
    const paths = listed.stdout.split('\n').filter(line => line !== '')
    const outside = paths.filter(
      path =>
        !/^package\/(dist|schemas)\//.test(path) &&
        !['package/README.md', 'package/LICENSE', 'package/package.json'].includes(path),
    )
    expect(outside).toEqual([])
    expect(paths).toContain('package/dist/cli.js')
    expect(paths).toContain('package/dist/addons.js')
    expect(paths).toContain('package/dist/assets.js')
    expect(paths).toContain('package/schemas/godot-addon.schema.json')
    expect(paths).toContain('package/schemas/assets-lock.schema.json')
    expect(paths).toContain('package/dist/native-library/library-reader-wasm.js')
    expect(paths).toContain('package/dist/native-library/THIRD_PARTY_LICENSES.md')
    expect(paths.filter(path => path.endsWith('.wasm'))).toEqual([])
    expect(paths.filter(path => path.includes('.test.'))).toEqual([])
  })

  it('installs into a fresh folder, where stellar-build --help and fetch work and a bundle runs alone', {
    timeout: 5 * 60 * 1000,
  }, async () => {
    const [tarball] = (await readdir(join(PACKAGE_ROOT, 'dist-pack'))).filter(name =>
      name.endsWith('.tgz'),
    )
    if (tarball === undefined) throw new Error('dist-pack/ holds no tarball: run make dist')
    const folder = await mkdtemp(join(tmpdir(), 'tarball-'))
    await writeFile(join(folder, 'package.json'), '{ "name": "tarball-test", "private": true }\n')
    const installed = await run(
      'npm',
      ['install', '--no-audit', '--no-fund', join(PACKAGE_ROOT, 'dist-pack', tarball)],
      { cwd: folder },
    )
    expect(installed.stderr).not.toMatch(/ERR!/)
    expect(installed.code).toBe(0)
    const command = join(folder, 'node_modules/.bin/stellar-build')
    const help = await run(command, ['--help'], { cwd: folder })
    expect(help.code).toBe(0)
    expect(help.stdout).toMatch(/^Usage: stellar-build <command>/)

    const floor = await run(
      command,
      [
        'native-library',
        'floor',
        join(PACKAGE_ROOT, 'test/fixtures/native-libraries/elf-x86_64.so'),
        '--glibc',
        '2.38',
      ],
      { cwd: folder },
    )
    expect(floor.stderr).toBe('')
    expect(floor.stdout).toContain('elf-x86_64.so: glibc 2.38')
    expect(floor.code).toBe(0)

    // A consumer bundles a script that imports the package, and runs the bundle in a folder that
    // holds nothing else, so the bundle must carry the reader module and its license notice.
    await writeFile(
      join(folder, 'check.mjs'),
      [
        "import { readFileSync } from 'node:fs'",
        "import { readNativeLibrary } from '@besuperstellar/stellar-build/native-library'",
        'const library = readNativeLibrary(readFileSync(process.argv[2]))',
        "console.log('problem' in library ? library.problem : library.format)",
        '',
      ].join('\n'),
    )
    const bundles = await mkdtemp(join(tmpdir(), 'bundle-'))
    for (const minify of [false, true]) {
      const bundle = join(bundles, minify ? 'check.min.mjs' : 'check.mjs')
      const bundled = await run(
        join(PACKAGE_ROOT, 'node_modules/.bin/esbuild'),
        [
          'check.mjs',
          '--bundle',
          '--platform=node',
          '--format=esm',
          ...(minify ? ['--minify'] : []),
          `--outfile=${bundle}`,
        ],
        { cwd: folder },
      )
      expect(bundled.code).toBe(0)
      const ran = await run(
        process.execPath,
        [bundle, join(PACKAGE_ROOT, 'test/fixtures/native-libraries/elf-x86_64.so')],
        { cwd: bundles },
      )
      expect(ran.stderr).toBe('')
      expect(ran.stdout).toBe('elf\n')
      expect(ran.code).toBe(0)
      const text = await readFile(bundle, 'utf8')
      expect(text).toContain('@license')
      expect(text).toContain('object 0.41.1')
      expect(text).toContain('Permission is hereby granted')
    }

    const content = 'a pinned file\n'
    const server = await startServer((request, response) =>
      serveBytes(request, response, Buffer.from(content)),
    )
    try {
      await writeFile(
        join(folder, 'pinned-files.json'),
        JSON.stringify({
          $schema: './node_modules/@besuperstellar/stellar-build/schemas/pinned-files.schema.json',
          files: [
            {
              name: 'example',
              url: `${server.origin}/example.txt`,
              sha256: createHash('sha256').update(content).digest('hex'),
              size: content.length,
              path: 'inputs/example.txt',
            },
          ],
        }),
      )
      const env = { ...process.env, STELLAR_BUILD_CACHE: join(folder, 'cache') }
      const fetched = await run(command, ['fetch'], { cwd: folder, env })
      expect(fetched.stderr).toBe('')
      expect(fetched.code).toBe(0)
      expect(await readFile(join(folder, 'inputs/example.txt'), 'utf8')).toBe(content)
      await expect(
        readFile(
          join(
            folder,
            'node_modules/@besuperstellar/stellar-build/schemas/pinned-files.schema.json',
          ),
          'utf8',
        ),
      ).resolves.toContain('"title": "pinned-files.json"')
    } finally {
      await server.close()
    }
  })
})
