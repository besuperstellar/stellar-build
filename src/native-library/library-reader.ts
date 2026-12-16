import { LIBRARY_READER_WASM_BASE64 } from './library-reader-wasm.ts'

let compiled: WebAssembly.Module | null = null

/**
 * Returns `library-reader.wasm`, decoded from the base64 in `library-reader-wasm.ts` and compiled
 * once per process, on the first read. Compiling synchronously keeps `readNativeLibrary`
 * synchronous.
 */
function libraryReaderModule(): WebAssembly.Module {
  compiled ??= new WebAssembly.Module(Buffer.from(LIBRARY_READER_WASM_BASE64, 'base64'))
  return compiled
}

/** Runs `library-reader.wasm` on one library, and returns its JSON for `ReaderOutputSchema` to check. */
export function runLibraryReader(bytes: Uint8Array): unknown {
  return runLibraryReaderModule(libraryReaderModule(), bytes)
}

/**
 * Runs a reader module on one library, in a new instance, so neither a trap nor the memory a large
 * library needed carries over to the next call. A trap is reported as a malformed library. The
 * module exports `memory`, `allocate(length)`, `read_library(pointer, length)` and
 * `result_length()`.
 */
export function runLibraryReaderModule(module: WebAssembly.Module, bytes: Uint8Array): unknown {
  const { exports } = new WebAssembly.Instance(module, {})
  const memory = exports.memory
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error('the library reader exports no memory')
  }
  try {
    const input = callNumber(exports, 'allocate', bytes.length)
    new Uint8Array(memory.buffer, input, bytes.length).set(bytes)
    const output = callNumber(exports, 'read_library', input, bytes.length)
    const length = callNumber(exports, 'result_length')
    return JSON.parse(new TextDecoder().decode(new Uint8Array(memory.buffer, output, length)))
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) {
      return { kind: 'malformed', message: `the reader stopped: ${error.message}` }
    }
    throw error
  }
}

function callNumber(exports: WebAssembly.Exports, name: string, ...args: number[]): number {
  const exported = exports[name]
  if (typeof exported !== 'function') throw new Error(`the library reader exports no ${name}`)
  const result: unknown = exported(...args)
  if (typeof result !== 'number') throw new Error(`the library reader's ${name} returned no number`)
  return result
}
