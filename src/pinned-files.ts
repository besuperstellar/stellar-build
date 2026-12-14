export {
  type CacheFolders,
  cacheFolders,
  type DownloadRequest,
  downloadIntoCache,
  readCacheContents,
  withHashLock,
} from './pinned-files/cache.ts'
export {
  DEFAULT_LOCK,
  fetchCommand,
  lockCommand,
  markLocalCommand,
  pinnedPathCommand,
  readLock,
} from './pinned-files/commands.ts'
export {
  type FetchOptions,
  type FetchOutcome,
  fetchPinnedFiles,
  listUnzipMembers,
  seedCache,
} from './pinned-files/fetch.ts'
export { resolveDownloadRequest, resolveGithubToken } from './pinned-files/github.ts'
export {
  type Host,
  HostSchema,
  type Install,
  type LockEntry,
  LockEntrySchema,
  type LockFile,
  LockFileSchema,
  NORMALIZED_RELATIVE_PATH,
  type ParsedLock,
  type PinnedFile,
  PinnedFileSchema,
  parseLock,
  type RepoPath,
  RepoPathSchema,
  type Sha256,
  Sha256Schema,
  type Source,
} from './pinned-files/lock.ts'
export { resolvePinnedPath } from './pinned-files/pinned-path.ts'
export {
  detectHost,
  type FetchPlan,
  type FetchSelection,
  type FolderState,
  GODOT_SIDECAR_SUFFIXES,
  type InstalledFiles,
  planFetch,
  planUnzipFolder,
  selectFiles,
  type UnzipPlan,
  type ZipMember,
} from './pinned-files/plan-fetch.ts'
export {
  archivePathProblems,
  type PlannedLock,
  planLockEntry,
} from './pinned-files/plan-lock-entry.ts'
export { STATE_FOLDER } from './pinned-files/state.ts'
