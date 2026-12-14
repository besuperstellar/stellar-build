import { type LockEntry, type LockFile, parseLock } from './lock.ts'

export type PlannedLock = { ok: true; lock: LockFile } | { ok: false; problems: string[] }

/**
 * Returns `lock` with `entry` added, or replacing the entry of the same name, and the entries
 * sorted by name. `members` lists the archive's paths: a zip's entry names, or for `unpack` the
 * files of the unpacked folder.
 */
export function planLockEntry(
  lock: LockFile,
  entry: LockEntry,
  members: readonly string[],
): PlannedLock {
  const problems = archivePathProblems(entry, members)
  if (problems.length > 0) return { ok: false, problems }
  const files = [...lock.files.filter(file => file.name !== entry.name), entry].sort(
    (left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
  )
  const planned = { ...lock, files }
  const parsed = parseLock(planned)
  return parsed.ok ? { ok: true, lock: planned } : { ok: false, problems: parsed.problems }
}

/** Returns a problem for each path the entry names inside its archive that `members` lacks. */
export function archivePathProblems(entry: LockEntry, members: readonly string[]): string[] {
  if ('unzip' in entry) {
    const prefix = `${entry.unzip.folder}/`
    const found = members.some(member => member.startsWith(prefix) && !member.endsWith('/'))
    return found ? [] : [`the archive holds nothing under ${prefix}`]
  }
  if ('extract' in entry) {
    const found = members.includes(entry.extract.member)
    return found ? [] : [`the archive has no member ${entry.extract.member}`]
  }
  if ('unpack' in entry && entry.unpack.executable !== undefined) {
    const found = members.includes(entry.unpack.executable)
    return found ? [] : [`the unpacked archive has no ${entry.unpack.executable}`]
  }
  return []
}
