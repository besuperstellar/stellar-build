import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type NativeLibrary, readNativeLibrary } from '../../src/native-library/native-library.ts'

/** The folder of native library fixtures, which its README.md describes. */
export const NATIVE_LIBRARY_FIXTURES = join(import.meta.dirname, '../fixtures/native-libraries')

/** Returns the bytes of a fixture in `test/fixtures/native-libraries/`. */
export async function nativeLibraryFixtureBytes(name: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(join(NATIVE_LIBRARY_FIXTURES, name)))
}

/** Reads a fixture in `test/fixtures/native-libraries/`, and throws when it isn't a library. */
export async function readNativeLibraryFixture(name: string): Promise<NativeLibrary> {
  const library = readNativeLibrary(await nativeLibraryFixtureBytes(name))
  if ('problem' in library) throw new Error(library.problem)
  return library
}
