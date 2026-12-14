import { describe, expect, it } from 'vitest'
import { resolveDownloadRequest, resolveGithubToken } from './github.ts'

describe('resolveGithubToken', () => {
  const fromGh = async () => 'gh-token'

  it('takes GH_TOKEN first', async () => {
    expect(await resolveGithubToken({ GH_TOKEN: 'a', GITHUB_TOKEN: 'b' }, fromGh)).toBe('a')
  })

  it('takes GITHUB_TOKEN next', async () => {
    expect(await resolveGithubToken({ GITHUB_TOKEN: 'b' }, fromGh)).toBe('b')
  })

  it('asks gh auth token last', async () => {
    expect(await resolveGithubToken({}, fromGh)).toBe('gh-token')
  })

  it('gives null without any', async () => {
    expect(await resolveGithubToken({ GH_TOKEN: '' }, async () => null)).toBeNull()
  })
})

describe('resolveDownloadRequest', () => {
  it('downloads a public release asset without a token from its download address', async () => {
    const source = { kind: 'github' as const, repo: 'o/r', tag: 'v1', asset: 'a.zip' }
    expect(await resolveDownloadRequest(source, null)).toEqual({
      url: 'https://github.com/o/r/releases/download/v1/a.zip',
      headers: {},
    })
  })
})
