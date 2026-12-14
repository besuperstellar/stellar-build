import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { writeReproducibleZip } from '../../src/archives/zip-writer.ts'
import { serveBytes, startServer, type TestServer } from './http-server.ts'

/**
 * Writes a shell script at `path` that stands in for Godot: with `--version` it prints `version`,
 * as Godot prints `4.7.2.stable.official.ed1daf0bf`; otherwise it runs `body`, a shell script that
 * sees Godot's arguments as `$@`.
 */
export async function writeFakeGodot(
  path: string,
  version: string,
  body = 'exit 0',
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(
    path,
    `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "--version" ]; then echo "${version}"; exit 0; fi
done
${body}
`,
  )
  await chmod(path, 0o755)
}

export type PinnedFakeGodot = {
  lockPath: string
  /** The SHA-256 of the zip the lock pins, which names the editor's folders in the cache. */
  sha256: string
  /** `STELLAR_BUILD_CACHE` set to `<work>/cache`, and `HOME` to `work`. */
  env: NodeJS.ProcessEnv
  server: TestServer
}

/**
 * Pins a fake Godot, written by `writeFakeGodot` and zipped as `bin/godot`, in
 * `<work>/repo/pinned-files.json` as `godot-4.7.2-any`, served by a local HTTP server that the
 * caller closes.
 */
export async function pinFakeGodot(
  work: string,
  version: string,
  body: string,
): Promise<PinnedFakeGodot> {
  await writeFakeGodot(join(work, 'fake/godot'), version, body)
  const zipPath = join(work, 'fake/godot.zip')
  await writeReproducibleZip(
    [{ nameInZip: 'bin/godot', sourcePath: join(work, 'fake/godot'), executable: true }],
    zipPath,
  )
  const zip = await readFile(zipPath)
  const server = await startServer((request, response) => serveBytes(request, response, zip))
  const sha256 = createHash('sha256').update(zip).digest('hex')
  const lockPath = join(work, 'repo/pinned-files.json')
  await mkdir(join(work, 'repo'), { recursive: true })
  await writeFile(
    lockPath,
    JSON.stringify({
      files: [
        {
          name: 'godot-4.7.2-any',
          url: `${server.origin}/godot.zip`,
          sha256,
          size: zip.length,
          unpack: { format: 'zip', executable: 'bin/godot' },
        },
      ],
    }),
  )
  return { lockPath, sha256, env: { STELLAR_BUILD_CACHE: join(work, 'cache'), HOME: work }, server }
}
