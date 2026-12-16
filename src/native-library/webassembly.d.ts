// Node provides the WebAssembly global, but neither @types/node nor TypeScript's ES libraries
// declare it: only lib.dom does, and adding that would declare the browser's globals in every file.
// This declares only the members library-reader.ts and its test use.
declare namespace WebAssembly {
  class Module {
    constructor(bytes: ArrayBufferView | ArrayBuffer)
  }
  class Instance {
    constructor(module: Module, imports?: Record<string, Record<string, unknown>>)
    readonly exports: Exports
  }
  class Memory {
    readonly buffer: ArrayBuffer
  }
  class RuntimeError extends Error {}
  // biome-ignore lint/complexity/noBannedTypes: an export is any function the module defines.
  type ExportValue = Function | Memory | object
  type Exports = Record<string, ExportValue>
}
