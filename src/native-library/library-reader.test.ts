import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  NATIVE_LIBRARY_FIXTURES,
  nativeLibraryFixtureBytes,
} from '../../test/support/native-libraries.ts'
import { runLibraryReader, runLibraryReaderModule } from './library-reader.ts'
import { ReaderOutputSchema } from './reader-output.ts'

/** Returns a WebAssembly section: its id, then its contents' length, each under 128 bytes. */
function section(id: number, ...contents: number[]): number[] {
  return [id, contents.length, ...contents]
}

function name(text: string): number[] {
  return [text.length, ...new TextEncoder().encode(text)]
}

/**
 * Returns a module with the reader's exports, whose `read_library` runs `unreachable`, as a reader
 * that panics does.
 */
function trappingModule(): WebAssembly.Module {
  const i32 = 0x7f
  const end = 0x0b
  return new WebAssembly.Module(
    new Uint8Array([
      ...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
      // Types: (i32) -> i32, (i32, i32) -> i32, () -> i32.
      ...section(1, 3, 0x60, 1, i32, 1, i32, 0x60, 2, i32, i32, 1, i32, 0x60, 0, 1, i32),
      ...section(3, 3, 0, 1, 2),
      ...section(5, 1, 0x00, 1),
      ...section(
        7,
        4,
        ...name('memory'),
        0x02,
        0,
        ...name('allocate'),
        0x00,
        0,
        ...name('read_library'),
        0x00,
        1,
        ...name('result_length'),
        0x00,
        2,
      ),
      // Bodies: return 0; unreachable; return 0.
      ...section(10, 3, 4, 0, 0x41, 0, end, 3, 0, 0x00, end, 4, 0, 0x41, 0, end),
    ]),
  )
}

describe('runLibraryReaderModule', () => {
  it('reports a trap as a malformed library, and the next call reads normally', async () => {
    const bytes = await nativeLibraryFixtureBytes('elf-x86_64.so')
    expect(runLibraryReaderModule(trappingModule(), bytes)).toEqual({
      kind: 'malformed',
      message: expect.stringMatching(/^the reader stopped: /),
    })
    expect(runLibraryReader(bytes)).toMatchObject({ kind: 'elf', is64: true })
  })
})

// These files are what any reader must report: replacing the object crate means matching them.
describe("library-reader.wasm's facts about each fixture", () => {
  for (const fixture of [
    'elf-x86_64.so',
    'elf-aarch64.so',
    'elf-cxx-x86_64.so',
    'mach-o-arm64.dylib',
    'mach-o-x86_64.dylib',
    'mach-o-universal.dylib',
    'mach-o-universal-64.dylib',
  ]) {
    it(fixture, async () => {
      const output = ReaderOutputSchema.parse(
        runLibraryReader(await nativeLibraryFixtureBytes(fixture)),
      )
      await expect(`${JSON.stringify(output, null, 2)}\n`).toMatchFileSnapshot(
        join(NATIVE_LIBRARY_FIXTURES, 'reader-output', `${fixture}.json`),
      )
    })
  }
})
