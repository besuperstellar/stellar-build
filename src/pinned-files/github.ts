import { execFile } from 'node:child_process'
import { z } from 'zod'
import { describeError } from '../errors.ts'
import type { DownloadRequest } from './cache.ts'
import type { Source } from './lock.ts'

export const GITHUB_SIGN_IN_ADVICE =
  'A private release needs a GitHub token: set GH_TOKEN or GITHUB_TOKEN, or run gh auth login once.'

const GITHUB_API = 'https://api.github.com'

/** The fields of GitHub's "get a release by tag name" answer that a download needs. */
export const GithubReleaseSchema = z.object({
  assets: z.array(z.object({ name: z.string(), url: z.url() })),
})

/** Returns a GitHub token from GH_TOKEN, then GITHUB_TOKEN, then `gh auth token`, or null. */
export async function resolveGithubToken(
  env: NodeJS.ProcessEnv,
  runGhAuthToken: () => Promise<string | null> = readGhAuthToken,
): Promise<string | null> {
  if (env.GH_TOKEN) return env.GH_TOKEN
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN
  return runGhAuthToken()
}

function readGhAuthToken(): Promise<string | null> {
  return new Promise(resolve => {
    execFile('gh', ['auth', 'token'], { timeout: 30_000 }, (error, stdout) => {
      const token = stdout.trim()
      resolve(error === null && token !== '' ? token : null)
    })
  })
}

/**
 * Returns the request that downloads a source. A GitHub asset goes through GitHub's API when there
 * is a token, which a private release needs, and through its public download address otherwise.
 * The API answers with a redirect to signed storage on another origin, and fetch drops the
 * Authorization header when it follows a redirect to another origin.
 */
export async function resolveDownloadRequest(
  source: Source,
  token: string | null,
): Promise<DownloadRequest | { problem: string }> {
  if (source.kind === 'url') return { url: source.url.href, headers: {} }
  const { repo, tag, asset } = source
  if (token === null) {
    return { url: `https://github.com/${repo}/releases/download/${tag}/${asset}`, headers: {} }
  }
  const authorization = {
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'stellar-build',
  }
  const releaseUrl = `${GITHUB_API}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
  let json: unknown
  try {
    const response = await fetch(releaseUrl, {
      headers: { ...authorization, Accept: 'application/vnd.github+json' },
    })
    if (!response.ok) {
      await response.body?.cancel()
      return { problem: `${repo} release ${tag}: GitHub's API answered ${response.status}` }
    }
    json = await response.json()
  } catch (error) {
    return { problem: `${repo} release ${tag}: ${describeError(error)}` }
  }
  const release = GithubReleaseSchema.safeParse(json)
  if (!release.success) {
    return { problem: `${repo} release ${tag}: GitHub's API answered an unexpected release` }
  }
  const found = release.data.assets.find(candidate => candidate.name === asset)
  if (found === undefined) return { problem: `${repo} release ${tag} has no asset ${asset}` }
  return { url: found.url, headers: { ...authorization, Accept: 'application/octet-stream' } }
}

/** Returns where a source comes from, for messages. */
export function describeSource(source: Source): string {
  return source.kind === 'url'
    ? source.url.href
    : `${source.repo} release ${source.tag} asset ${source.asset}`
}
