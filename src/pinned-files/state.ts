import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { isErrorCode } from '../errors.ts'
import { RepoPathSchema, Sha256Schema } from './lock.ts'

/**
 * The folder of per-repository state. Godot skips it as a dot-folder, and the `.gitignore` in it
 * ignores everything there.
 */
export const STATE_FOLDER = '.stellar-build'

export const StampsSchema = z.strictObject({
  /** Each installed file's size and modification time when its SHA-256 was taken. */
  files: z.record(
    z.string(),
    z.strictObject({ size: z.int().min(0), mtimeMs: z.number(), sha256: Sha256Schema }),
  ),
  /** Each unzip folder's archive and members as last written, by path relative to the folder. */
  folders: z.record(
    z.string(),
    z.strictObject({
      archiveSha256: Sha256Schema,
      members: z.record(z.string(), Sha256Schema),
    }),
  ),
})
export type Stamps = z.infer<typeof StampsSchema>

export const LocalBuildsSchema = z.strictObject({
  about: z.string().optional(),
  paths: z.array(RepoPathSchema),
})
export type LocalBuilds = z.infer<typeof LocalBuildsSchema>

export const LOCAL_BUILDS_ABOUT =
  'Files stellar-build fetch keeps as they are: built on this computer. ' +
  'Delete this file, then run stellar-build fetch, to install the pinned files instead.'

export function stampsPath(root: string): string {
  return join(root, STATE_FOLDER, 'stamps.json')
}

export function localBuildsPath(root: string): string {
  return join(root, STATE_FOLDER, 'local-builds.json')
}

export function emptyStamps(): Stamps {
  return { files: {}, folders: {} }
}

/**
 * Reads a state file through its schema. A missing file gives `empty`. A file that fails its
 * schema gives `empty` and a warning, and the caller writes it again.
 */
export async function readStateFile<T>(
  path: string,
  schema: z.ZodType<T>,
  empty: T,
): Promise<{ value: T; warning: string | null }> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return { value: empty, warning: null }
    throw error
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return { value: empty, warning: `${path} isn't JSON; starting from an empty one` }
  }
  const parsed = schema.safeParse(json)
  if (parsed.success) return { value: parsed.data, warning: null }
  return {
    value: empty,
    warning: `${path} doesn't match its schema (${z.prettifyError(parsed.error).replaceAll('\n', ' ')}); starting from an empty one`,
  }
}

/** Creates `.stellar-build/` with a `.gitignore` that ignores everything in it. */
export async function ensureStateFolder(root: string): Promise<void> {
  const folder = join(root, STATE_FOLDER)
  await mkdir(folder, { recursive: true })
  try {
    await writeFile(join(folder, '.gitignore'), '*\n', { flag: 'wx' })
  } catch (error) {
    if (!isErrorCode(error, 'EEXIST')) throw error
  }
}

/** Writes JSON through a temporary file beside `path`, so a reader never sees half a file. */
export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  const temporaryPath = `${path}.${randomUUID()}.part`
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`)
  await rename(temporaryPath, path)
}
