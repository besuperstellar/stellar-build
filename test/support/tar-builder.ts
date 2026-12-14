import { gzipSync } from 'node:zlib'

export type TarMember = {
  name: string
  type: '0' | '1' | '2' | '5' | 'x' | 'g' | 'L' | 'K'
  content?: Uint8Array | string
  linkName?: string
  mode?: number
  /** Writes the size field in base-256 instead of octal. */
  base256Size?: boolean
}

/** Returns a gzip-compressed tar of the members, in order, with the two zero blocks at its end. */
export function buildTarGz(members: readonly TarMember[]): Uint8Array {
  const blocks: Uint8Array[] = []
  for (const member of members) {
    const content =
      typeof member.content === 'string'
        ? Buffer.from(member.content, 'utf8')
        : (member.content ?? new Uint8Array(0))
    blocks.push(tarHeader(member, content.length))
    blocks.push(content)
    blocks.push(new Uint8Array((512 - (content.length % 512)) % 512))
  }
  blocks.push(new Uint8Array(1024))
  return gzipSync(Buffer.concat(blocks))
}

/** Returns pax records for `values`, each `<length> <key>=<value>\n`. */
export function paxRecords(values: Readonly<Record<string, string>>): string {
  let text = ''
  for (const [key, value] of Object.entries(values)) {
    const body = ` ${key}=${value}\n`
    let length = Buffer.byteLength(body) + 1
    while (String(length).length + Buffer.byteLength(body) !== length) {
      length = String(length).length + Buffer.byteLength(body)
    }
    text += `${length}${body}`
  }
  return text
}

function tarHeader(member: TarMember, size: number): Uint8Array {
  const header = Buffer.alloc(512)
  header.write(member.name.slice(0, 100), 0, 'utf8')
  writeOctal(header, member.mode ?? (member.type === '5' ? 0o755 : 0o644), 100, 8)
  writeOctal(header, 0, 108, 8)
  writeOctal(header, 0, 116, 8)
  if (member.base256Size === true) {
    header[124] = 0x80
    header.writeUIntBE(size, 136 - 6, 6)
  } else {
    writeOctal(header, size, 124, 12)
  }
  writeOctal(header, 0, 136, 12)
  header.write(member.type, 156, 'latin1')
  header.write((member.linkName ?? '').slice(0, 100), 157, 'utf8')
  header.write('ustar\u0000', 257, 'latin1')
  header.write('00', 263, 'latin1')
  header.fill(0x20, 148, 156)
  let sum = 0
  for (const byte of header) sum += byte
  writeOctal(header, sum, 148, 7)
  return header
}

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
  header.write(`${value.toString(8).padStart(length - 1, '0')}\u0000`, offset, 'latin1')
}
