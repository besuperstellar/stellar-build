import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

export const GIT_LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1'
const GIT_LFS_HEADER_BYTES = Buffer.from(GIT_LFS_POINTER_PREFIX, 'utf8')

/** Determines if `bytes` start with the Git LFS pointer header. */
export function isGitLfsPointerBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < GIT_LFS_HEADER_BYTES.byteLength) return false
  for (let index = 0; index < GIT_LFS_HEADER_BYTES.byteLength; index += 1) {
    if (bytes[index] !== GIT_LFS_HEADER_BYTES[index]) return false
  }
  return true
}

/** Returns the SHA-256 of the file at `path`, as 64 lowercase hexadecimal digits. */
export async function sha256File(path: string): Promise<string> {
  const inspected = await inspectFileHashAndLfs(path)
  return inspected.sha256
}

/** Reads `path` in one pass and returns the SHA-256, byte size, and Git LFS pointer flag. */
export async function inspectFileHashAndLfs(
  path: string,
): Promise<{ sha256: string; size: number; isLfsPointer: boolean }> {
  const hash = createHash('sha256')
  const headerChunks: Buffer[] = []
  let headerBytes = 0
  let size = 0
  for await (const chunk of createReadStream(path)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    hash.update(buffer)
    size += buffer.byteLength
    if (headerBytes < GIT_LFS_HEADER_BYTES.byteLength) {
      const needed = GIT_LFS_HEADER_BYTES.byteLength - headerBytes
      headerChunks.push(buffer.subarray(0, needed))
      headerBytes += Math.min(buffer.byteLength, needed)
    }
  }
  return {
    sha256: hash.digest('hex'),
    size,
    isLfsPointer: isGitLfsPointerBytes(Buffer.concat(headerChunks)),
  }
}
