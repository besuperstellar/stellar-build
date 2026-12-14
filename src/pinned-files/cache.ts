import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { link, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { describeError, isErrorCode } from '../errors.ts'
import { sha256File } from '../sha256-file.ts'
import { type Sha256, Sha256Schema } from './lock.ts'

export type CacheFolders = {
  root: string
  files: string
  unpacked: string
  androidSdk: string
  godotApi: string
}

export type DownloadRequest = { url: string; headers: Readonly<Record<string, string>> }

/**
 * Returns the cache's folders: `$STELLAR_BUILD_CACHE`, else `$XDG_CACHE_HOME/stellar-build`, else
 * `~/.cache/stellar-build`, on macOS too.
 */
export function cacheFolders(env: NodeJS.ProcessEnv, homeDirectory: string): CacheFolders {
  const root =
    env.STELLAR_BUILD_CACHE ||
    join(env.XDG_CACHE_HOME || join(homeDirectory, '.cache'), 'stellar-build')
  return {
    root,
    files: join(root, 'files'),
    unpacked: join(root, 'unpacked'),
    androidSdk: join(root, 'android-sdk'),
    godotApi: join(root, 'godot-api'),
  }
}

/**
 * Returns the name of an archive's folder in `unpacked/`: `<sha256>`, or `<sha256>-stripped` when
 * the archive's single top folder is stripped. One archive unpacked both ways gives two folders.
 */
export function unpackedFolderName(archiveSha256: Sha256, stripSingleTopFolder: boolean): string {
  return stripSingleTopFolder ? `${archiveSha256}-stripped` : archiveSha256
}

/** Returns the SHA-256s that name a file in `files/`, and the folder names in `unpacked/`. */
export async function readCacheContents(
  cache: CacheFolders,
): Promise<{ files: Set<Sha256>; unpacked: Set<string> }> {
  return {
    files: await readHashNames(cache.files),
    unpacked: await readUnpackedFolderNames(cache.unpacked),
  }
}

async function readUnpackedFolderNames(folder: string): Promise<Set<string>> {
  let entries: string[]
  try {
    entries = await readdir(folder)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return new Set()
    throw error
  }
  return new Set(entries.filter(name => /^[0-9a-f]{64}(-stripped)?$/.test(name)))
}

async function readHashNames(folder: string): Promise<Set<Sha256>> {
  const names = new Set<Sha256>()
  let entries: string[]
  try {
    entries = await readdir(folder)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return names
    throw error
  }
  for (const name of entries) {
    const parsed = Sha256Schema.safeParse(name)
    if (parsed.success) names.add(parsed.data)
  }
  return names
}

/**
 * Runs `write` while holding `files/<sha256>.lock`, unless `files/<sha256>` appears first. The
 * lock file holds the holder's process ID. A lock naming a process that is gone is stale and taken
 * over; any other lock is waited for. Returns null when the file appeared without `write` running.
 */
export async function withHashLock<T>(
  cache: CacheFolders,
  sha256: Sha256,
  write: () => Promise<T>,
): Promise<T | null> {
  await mkdir(cache.files, { recursive: true })
  const target = join(cache.files, sha256)
  const lockPath = `${target}.lock`
  let delay = 50
  for (;;) {
    if (await exists(target)) return null
    try {
      const handle = await open(lockPath, 'wx')
      await handle.writeFile(`${process.pid}\n`)
      await handle.close()
      break
    } catch (error) {
      if (!isErrorCode(error, 'EEXIST')) throw error
    }
    const holder = await readLockHolder(lockPath)
    if (holder !== null && !isProcessAlive(holder)) {
      await takeOverStaleLock(lockPath, holder)
      continue
    }
    await sleep(delay)
    delay = Math.min(delay * 2, 1000)
  }
  try {
    if (await exists(target)) return null
    return await write()
  } finally {
    await rm(lockPath, { force: true })
  }
}

// Rename the stale lock aside so only one process removes the lock. If the renamed file names a
// live PID, that process replaced the stale lock first, so link the lock back.
async function takeOverStaleLock(lockPath: string, staleHolder: number): Promise<void> {
  const aside = `${lockPath}.${randomUUID()}.stale`
  try {
    await rename(lockPath, aside)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return
    throw error
  }
  const holder = await readLockHolder(aside)
  if (holder !== null && holder !== staleHolder && isProcessAlive(holder)) {
    await link(aside, lockPath).catch(() => {})
  }
  await rm(aside, { force: true })
}

async function readLockHolder(lockPath: string): Promise<number | null> {
  try {
    const text = (await readFile(lockPath, 'utf8')).trim()
    return /^\d+$/.test(text) ? Number(text) : null
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

function isProcessAlive(processId: number): boolean {
  try {
    process.kill(processId, 0)
    return true
  } catch (error) {
    return isErrorCode(error, 'EPERM')
  }
}

/**
 * Downloads into `files/<sha256>`, resuming `files/<sha256>.part`. The file takes its name only
 * after the whole `.part` matches the SHA-256 and size, so a file in the cache is always named by
 * its content. Returns the problem, or null.
 */
export async function downloadIntoCache(
  cache: CacheFolders,
  request: DownloadRequest,
  expected: { sha256: Sha256; sizeInBytes: number },
): Promise<string | null> {
  const problem = await withHashLock(cache, expected.sha256, async () => {
    const target = join(cache.files, expected.sha256)
    const partPath = `${target}.part`
    const downloadProblem = await downloadResuming(request, partPath, expected.sizeInBytes)
    if (downloadProblem !== null) return downloadProblem
    const size = (await stat(partPath)).size
    const sha256 = await sha256File(partPath)
    if (size !== expected.sizeInBytes || sha256 !== expected.sha256) {
      await rm(partPath, { force: true })
      return (
        `${request.url}: got ${size} bytes with SHA-256 ${sha256}, but the lock pins ` +
        `${expected.sizeInBytes} bytes with SHA-256 ${expected.sha256}`
      )
    }
    await rename(partPath, target)
    return null
  })
  return problem ?? null
}

/**
 * Downloads a file with a SHA-256 not known yet, for writing a lock entry, and moves it to
 * `files/<sha256>` once hashed. Returns its SHA-256 and size, or the problem.
 */
export async function downloadUnpinned(
  cache: CacheFolders,
  request: DownloadRequest,
): Promise<{ sha256: Sha256; sizeInBytes: number } | { problem: string }> {
  await mkdir(cache.files, { recursive: true })
  const temporaryPath = join(cache.files, `${randomUUID()}.download`)
  try {
    const problem = await downloadResuming(request, temporaryPath, Number.MAX_SAFE_INTEGER)
    if (problem !== null) return { problem }
    return await moveIntoCache(cache, temporaryPath)
  } finally {
    await rm(temporaryPath, { force: true })
  }
}

/**
 * Hashes a file and renames it to `files/<sha256>`. When that name exists, its content is the same,
 * and the file is removed instead.
 */
export async function moveIntoCache(
  cache: CacheFolders,
  path: string,
): Promise<{ sha256: Sha256; sizeInBytes: number }> {
  const sha256 = Sha256Schema.parse(await sha256File(path))
  const sizeInBytes = (await stat(path)).size
  const target = join(cache.files, sha256)
  if (await exists(target)) {
    await rm(path, { force: true })
  } else {
    await rename(path, target)
  }
  return { sha256, sizeInBytes }
}

/**
 * Downloads into `partPath`, continuing from its current size with `Range: bytes=<size>-`. A 206
 * appends; a 200 means the server ignored the range, so the file starts over; a 416 means the file
 * may already be whole, which the caller's hash check decides.
 */
async function downloadResuming(
  request: DownloadRequest,
  partPath: string,
  expectedSize: number,
): Promise<string | null> {
  let start = (await statOrNull(partPath))?.size ?? 0
  if (start > expectedSize) {
    await rm(partPath, { force: true })
    start = 0
  }
  const headers: Record<string, string> = { 'User-Agent': 'stellar-build', ...request.headers }
  if (start > 0) headers.Range = `bytes=${start}-`
  let response: Response
  try {
    response = await fetch(request.url, { headers })
  } catch (error) {
    return `${request.url}: ${describeError(error)}`
  }
  if (start > 0 && response.status === 416) {
    await response.body?.cancel()
    return null
  }
  const appends = start > 0 && response.status === 206
  if (appends && !(response.headers.get('content-range') ?? '').startsWith(`bytes ${start}-`)) {
    await response.body?.cancel()
    await rm(partPath, { force: true })
    return `${request.url}: answered a resumed download from the wrong offset`
  }
  if (!appends && response.status !== 200) {
    await response.body?.cancel()
    return `${request.url}: answered ${response.status}`
  }
  if (response.body === null) return `${request.url}: answered without a body`
  try {
    await pipeline(response.body, createWriteStream(partPath, { flags: appends ? 'a' : 'w' }))
  } catch (error) {
    return `${request.url}: ${describeError(error)}`
  }
  return null
}

async function statOrNull(path: string) {
  try {
    return await stat(path)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

export async function exists(path: string): Promise<boolean> {
  return (await statOrNull(path)) !== null
}
