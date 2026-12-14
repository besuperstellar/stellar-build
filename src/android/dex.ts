const DEX_MAGIC = 'dex\n'
const HEADER_SIZE = 0x70
const CLASS_DEF_SIZE = 32

/**
 * Returns the classes a dex file defines, as `com/example/Name`: each `class_defs` item's type,
 * through `type_ids` and `string_ids` to its descriptor. A class the file only references, and a
 * string that reads like a type descriptor, are not in `class_defs`.
 */
export function dexClassNames(bytes: Uint8Array, name: string): string[] {
  if (bytes.length < HEADER_SIZE || new TextDecoder().decode(bytes.subarray(0, 4)) !== DEX_MAGIC) {
    throw new Error(`${name} isn't a dex file`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u32 = (offset: number): number => {
    if (offset + 4 > bytes.length) throw new Error(`${name} is cut short at byte ${offset}`)
    return view.getUint32(offset, true)
  }
  const stringIdsSize = u32(56)
  const stringIdsOffset = u32(60)
  const typeIdsSize = u32(64)
  const typeIdsOffset = u32(68)
  const classDefsSize = u32(96)
  const classDefsOffset = u32(100)
  const names: string[] = []
  for (let index = 0; index < classDefsSize; index++) {
    const typeIndex = u32(classDefsOffset + index * CLASS_DEF_SIZE)
    if (typeIndex >= typeIdsSize) throw new Error(`${name} names type ${typeIndex} out of range`)
    const stringIndex = u32(typeIdsOffset + typeIndex * 4)
    if (stringIndex >= stringIdsSize) {
      throw new Error(`${name} names string ${stringIndex} out of range`)
    }
    const descriptor = readDexString(bytes, u32(stringIdsOffset + stringIndex * 4), name)
    if (descriptor.startsWith('L') && descriptor.endsWith(';')) names.push(descriptor.slice(1, -1))
  }
  return names
}

/** Reads a `string_data_item`: a ULEB128 length in UTF-16 units, then MUTF-8 bytes ending in 0. */
function readDexString(bytes: Uint8Array, offset: number, name: string): string {
  let at = offset
  while (at < bytes.length && ((bytes[at] ?? 0) & 0x80) !== 0) at++
  const start = at + 1
  const end = bytes.indexOf(0, start)
  if (end === -1) throw new Error(`${name} has a string past its end`)
  return new TextDecoder().decode(bytes.subarray(start, end))
}
