import { describe, expect, it } from 'vitest'
import { type PublishFile, planPublish, publicAddress, publishContentType } from './plan-publish.ts'

describe('publishContentType', () => {
  it('gives each extension its type, SHA256SUMS text, anything else octet-stream, and an override', () => {
    const types = Object.fromEntries(
      [
        'a.zip',
        'a.json',
        'a.txt',
        'SHA256SUMS',
        'a.wasm',
        'a.js',
        'a.ts',
        'a.rknn',
        'a.onnx',
        'a.task',
      ].map(name => [name, publishContentType(name)]),
    )
    expect(types).toEqual({
      'a.zip': 'application/zip',
      'a.json': 'application/json',
      'a.txt': 'text/plain; charset=utf-8',
      SHA256SUMS: 'text/plain; charset=utf-8',
      'a.wasm': 'application/wasm',
      'a.js': 'text/javascript',
      'a.ts': 'text/javascript',
      'a.rknn': 'application/octet-stream',
      'a.onnx': 'application/octet-stream',
      'a.task': 'application/octet-stream',
    })
    const overrides = new Map([
      ['.task', 'application/x-task'],
      ['SHA256SUMS', 'text/plain'],
    ])
    expect(publishContentType('a.task', overrides)).toBe('application/x-task')
    expect(publishContentType('SHA256SUMS', overrides)).toBe('text/plain')
  })
})

describe('planPublish', () => {
  const file = (key: string, digest: string): PublishFile => ({
    key,
    sourcePath: `/dist/${key}`,
    sha256: digest,
    contentType: 'application/zip',
  })

  it('uploads a new key, and leaves a key with the same public bytes', () => {
    const plan = planPublish(
      [file('p/new.zip', 'a'), file('p/same.zip', 'b')],
      new Map([['p/same.zip', 'b']]),
    )
    expect(plan).toEqual({
      upload: [file('p/new.zip', 'a')],
      unchanged: [file('p/same.zip', 'b')],
      problems: [],
    })
  })

  it('reports other bytes and an unreadable key, and then uploads nothing', () => {
    const plan = planPublish(
      [file('p/new.zip', 'a'), file('p/other.zip', 'b'), file('p/unread.zip', 'c')],
      new Map([
        ['p/other.zip', 'x'],
        ['p/unread.zip', null],
      ]),
    )
    expect(plan).toEqual({
      upload: [],
      unchanged: [],
      problems: [
        "p/other.zip holds bytes with SHA-256 x, not /dist/p/other.zip's b",
        "p/unread.zip is in the bucket, but its public address can't be read",
      ],
    })
  })
})

describe('publicAddress', () => {
  it('encodes each segment of the key', () => {
    expect(publicAddress('https://a.example/', 'p/v1.0/a b.zip')).toBe(
      'https://a.example/p/v1.0/a%20b.zip',
    )
  })
})
