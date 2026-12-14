import { join } from 'node:path'
import { type CacheFolders, unpackedFolderName } from './cache.ts'
import type { PinnedFile } from './lock.ts'

/**
 * Returns where an entry's file, folder or executable is once fetched: its path in the repository,
 * else its place in the cache.
 */
export function resolvePinnedPath(
  file: PinnedFile,
  root: string,
  cache: CacheFolders,
  options: { executable: boolean },
): { path: string } | { problem: string } {
  const install = file.install
  const noExecutable = { problem: `${file.name} names no executable` }
  switch (install.kind) {
    case 'file':
    case 'extract': {
      if (options.executable && !install.executable) return noExecutable
      if (install.path !== null) return { path: join(root, install.path) }
      const sha256 = install.kind === 'extract' ? install.memberSha256 : file.download?.sha256
      if (sha256 === undefined) return { problem: `${file.name} has no pinned SHA-256` }
      return { path: join(cache.files, sha256) }
    }
    case 'unzip':
      return options.executable ? noExecutable : { path: join(root, install.path) }
    case 'unpack': {
      if (file.download === null) return { problem: `${file.name} has no pinned SHA-256` }
      const folder = join(
        cache.unpacked,
        unpackedFolderName(file.download.sha256, install.stripSingleTopFolder),
      )
      if (!options.executable) return { path: folder }
      return install.executable === null ? noExecutable : { path: join(folder, install.executable) }
    }
  }
}
