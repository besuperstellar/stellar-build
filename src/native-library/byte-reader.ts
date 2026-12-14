/** Thrown when a library's headers point past its end or hold an impossible value. */
export class MalformedLibraryError extends Error {}

/** Reads integers and strings from bytes, throwing `MalformedLibraryError` for any read past the end. */
export class ByteReader {
  readonly bytes: Uint8Array
  readonly #view: DataView
  readonly #littleEndian: boolean

  constructor(bytes: Uint8Array, littleEndian: boolean) {
    this.bytes = bytes
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.#littleEndian = littleEndian
  }

  get length(): number {
    return this.bytes.length
  }

  /** Returns a reader of `length` bytes from `offset`, with the same byte order. */
  slice(offset: number, length: number): ByteReader {
    this.#check(offset, length)
    return new ByteReader(this.bytes.subarray(offset, offset + length), this.#littleEndian)
  }

  u8(offset: number): number {
    this.#check(offset, 1)
    return this.#view.getUint8(offset)
  }

  u16(offset: number): number {
    this.#check(offset, 2)
    return this.#view.getUint16(offset, this.#littleEndian)
  }

  u32(offset: number): number {
    this.#check(offset, 4)
    return this.#view.getUint32(offset, this.#littleEndian)
  }

  u64(offset: number): number {
    this.#check(offset, 8)
    const value = this.#view.getBigUint64(offset, this.#littleEndian)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new MalformedLibraryError(`a 64-bit value at offset ${offset} is too large`)
    }
    return Number(value)
  }

  /** Returns the NUL-terminated UTF-8 string at `offset`. */
  cString(offset: number): string {
    this.#check(offset, 1)
    const end = this.bytes.indexOf(0, offset)
    if (end === -1) throw new MalformedLibraryError(`the string at offset ${offset} has no end`)
    return new TextDecoder().decode(this.bytes.subarray(offset, end))
  }

  /** Returns the unsigned LEB128 number at `offset`, and the offset after it. */
  uleb128(offset: number): { value: number; next: number } {
    let value = 0
    let scale = 1
    for (let at = offset; ; at += 1) {
      const byte = this.u8(at)
      value += (byte & 0x7f) * scale
      if (value > Number.MAX_SAFE_INTEGER) {
        throw new MalformedLibraryError(`the LEB128 number at offset ${offset} is too large`)
      }
      if ((byte & 0x80) === 0) return { value, next: at + 1 }
      scale *= 128
    }
  }

  #check(offset: number, length: number): void {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + length > this.bytes.length) {
      throw new MalformedLibraryError(
        `cut short: a read of ${length} byte(s) at offset ${offset} passes the end, at ${this.bytes.length} bytes`,
      )
    }
  }
}
