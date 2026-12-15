import { crc32, inflateSync } from 'node:zlib'
import type { attachmentFormat } from './attachment'

type Extension = NonNullable<ReturnType<typeof attachmentFormat>>['extension']

function starts(bytes: Buffer, signature: string, offset = 0) {
  return bytes.toString('latin1', offset, offset + signature.length) === signature
}

function isOfficeZip(bytes: Buffer, mainPart: string) {
  if (!starts(bytes, 'PK\x03\x04')) return false
  // Validate the central directory and local entry bounds without inflating uploads.
  const end = bytes.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'))
  if (end < 0 || end + 22 > bytes.length || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length
      || bytes.readUInt32LE(end + 4) || bytes.readUInt16LE(end + 8) !== bytes.readUInt16LE(end + 10)) return false
  const directory = bytes.readUInt32LE(end + 16)
  if (directory + bytes.readUInt32LE(end + 12) !== end) return false
  let offset = directory
  const names = new Set<string>()
  for (let index = 0; index < bytes.readUInt16LE(end + 10); index++) {
    if (offset + 46 > end || !starts(bytes, 'PK\x01\x02', offset)) return false
    const nameLength = bytes.readUInt16LE(offset + 28)
    const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
    const local = bytes.readUInt32LE(offset + 42)
    if (next > end || local + 30 > directory || !starts(bytes, 'PK\x03\x04', local)) return false
    const size = bytes.readUInt32LE(offset + 20)
    const unpacked = bytes.readUInt32LE(offset + 24)
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength)
    const data = local + 30 + nameLength + bytes.readUInt16LE(local + 28)
    const flags = bytes.readUInt16LE(local + 6)
    const method = bytes.readUInt16LE(local + 8)
    if (bytes.readUInt16LE(local + 26) !== nameLength || !name.equals(bytes.subarray(local + 30, local + 30 + nameLength))
        || data + size > directory || flags !== bytes.readUInt16LE(offset + 8) || (flags & 1)
        || method !== bytes.readUInt16LE(offset + 10) || ![0, 8].includes(method)
        || (method === 0 && size !== unpacked)) return false
    if (flags & 8) {
      const descriptor = data + size + (starts(bytes, 'PK\x07\x08', data + size) ? 4 : 0)
      if (descriptor + 12 > directory || !bytes.subarray(descriptor, descriptor + 12).equals(bytes.subarray(offset + 16, offset + 28))) return false
    } else if (!bytes.subarray(local + 14, local + 26).equals(bytes.subarray(offset + 16, offset + 28))) return false
    if (size > 0 && unpacked > 0) names.add(name.toString('utf8'))
    offset = next
  }
  return offset === end && names.has('[Content_Types].xml') && names.has(mainPart)
}

function isLegacyOffice(bytes: Buffer, names: string[]) {
  if (bytes.length < 512 || !starts(bytes, '\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1')
      || bytes.readUInt16LE(28) !== 0xfffe || bytes.readUInt16LE(32) !== 6) return false
  const version = bytes.readUInt16LE(26)
  const shift = bytes.readUInt16LE(30)
  if (!((version === 3 && shift === 9) || (version === 4 && shift === 12))) return false
  const sectorSize = 1 << shift
  if (bytes.length % sectorSize || bytes.length < sectorSize * 3) return false
  const sectors = bytes.length / sectorSize - 1
  const fatCount = bytes.readUInt32LE(44)
  // A 3 MiB file needs fewer than 109 FAT sectors, all referenced in its header.
  if (!fatCount || fatCount > 109 || bytes.readUInt32LE(56) !== 4096) return false
  const sectorOffset = (sector: number) => (sector + 1) * sectorSize
  const fatSectors = Array.from({ length: fatCount }, (_, i) => bytes.readUInt32LE(76 + i * 4))
  if (fatSectors.some(sector => sector >= sectors) || new Set(fatSectors).size !== fatCount) return false
  const entriesPerSector = sectorSize / 4
  const end = 0xfffffffe
  const next = (sector: number) => {
    const fatSector = fatSectors[Math.floor(sector / entriesPerSector)]
    return fatSector === undefined ? -1 : bytes.readUInt32LE(sectorOffset(fatSector) + (sector % entriesPerSector) * 4)
  }
  function chain(first: number, length = 0) {
    const seen = new Set<number>()
    let sector = first
    while (sector !== end) {
      if (sector < 0 || sector >= sectors || seen.has(sector) || (length && seen.size >= length)) return null
      seen.add(sector)
      sector = next(sector)
    }
    return !length || seen.size === length ? [...seen] : null
  }
  const directory = chain(bytes.readUInt32LE(48))
  if (!directory?.length) return false
  const root = sectorOffset(directory[0])
  if (bytes[root + 66] !== 5) return false
  const miniSize = Number(bytes.readBigUInt64LE(root + 120))
  for (const sector of directory) {
    for (let offset = sectorOffset(sector); offset < sectorOffset(sector) + sectorSize; offset += 128) {
      const nameLength = bytes.readUInt16LE(offset + 64)
      if (bytes[offset + 66] !== 2 || nameLength < 2 || nameLength > 64 || nameLength % 2
          || !names.includes(bytes.toString('utf16le', offset, offset + nameLength - 2))) continue
      const start = bytes.readUInt32LE(offset + 116)
      const length = Number(bytes.readBigUInt64LE(offset + 120))
      if (length < 1 || length > bytes.length) continue
      if (length >= 4096) {
        if (chain(start, Math.ceil(length / sectorSize))) return true
        continue
      }
      if (!miniSize || miniSize > bytes.length
          || !chain(bytes.readUInt32LE(root + 116), Math.ceil(miniSize / sectorSize))) continue
      const miniFatCount = bytes.readUInt32LE(64)
      const miniFat = miniFatCount && chain(bytes.readUInt32LE(60), miniFatCount)
      if (!miniFat) continue
      let mini = start
      for (let remaining = length; remaining > 0; remaining -= 64) {
        const fatSector = miniFat[Math.floor(mini / entriesPerSector)]
        if (fatSector === undefined || (mini + 1) * 64 > miniSize) break
        mini = bytes.readUInt32LE(sectorOffset(fatSector) + (mini % entriesPerSector) * 4)
        if (remaining <= 64 && mini === end) return true
      }
    }
  }
  return false
}

function isJpeg(bytes: Buffer) {
  if (!starts(bytes, '\xff\xd8')) return false
  let frame = false
  let scan = false
  let hasData = false
  for (let offset = 2; offset < bytes.length;) {
    if (bytes[offset++] !== 0xff) {
      if (!scan) return false
      hasData = true
      continue
    }
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
      hasData ||= marker === 0
      continue
    }
    if (scan && !hasData) return false
    scan = false
    if (marker === 0xd9) return frame && hasData && offset === bytes.length
    if (marker < 0xc0 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || offset + 2 > bytes.length) return false
    const size = bytes.readUInt16BE(offset)
    if (size < 2 || offset + size > bytes.length) return false
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (size < 11 || !bytes.readUInt16BE(offset + 3) || !bytes.readUInt16BE(offset + 5)
          || size !== 8 + 3 * bytes[offset + 7]) return false
      frame = true
    }
    if (marker === 0xda) {
      if (!frame || size < 8 || size !== 6 + 2 * bytes[offset + 2]) return false
      scan = true
      hasData = false
    }
    offset += size
  }
  return false
}

function isPng(bytes: Buffer) {
  if (!starts(bytes, '\x89PNG\r\n\x1a\n') || bytes.length < 33
      || bytes.readUInt32BE(8) !== 13 || !starts(bytes, 'IHDR', 12)) return false
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const [depth, color, compression, filter, interlace] = bytes.subarray(24, 29)
  const channels = [1, 0, 3, 1, 2, 0, 4][color]
  const validDepths = [[1, 2, 4, 8, 16], [], [8, 16], [1, 2, 4, 8], [8, 16], [], [8, 16]][color]
  if (!width || !height || !channels || !validDepths.includes(depth) || compression || filter || interlace > 1) return false

  // Cada linha inclui o byte de filtro. Adam7 distribui os pixels em sete passes.
  const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]]
  const rows = passes.map(([x, y, dx, dy]) => ({
    stride: 1 + Math.ceil(Math.ceil((width - x) / dx) * channels * depth / 8),
    count: x < width && y < height ? Math.ceil((height - y) / dy) : 0,
  }))
  const expected = rows.reduce((size, row) => size + row.count * row.stride, 0)
  if (expected > 64 * 1024 ** 2 + 4096) return false

  const idat: Buffer[] = []
  let dataEnded = false
  let hasPalette = false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + 12 + length
    if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)) return false
    if (/^[A-Z]/.test(type) && !['IHDR', 'PLTE', 'IDAT', 'IEND'].includes(type)) return false
    if (type === 'IDAT') {
      if (dataEnded || (color === 3 && !hasPalette)) return false
      idat.push(bytes.subarray(offset + 8, end - 4))
    } else if (idat.length) dataEnded = true
    if (type === 'IHDR' && offset !== 8) return false
    if (type === 'PLTE') {
      if (hasPalette || idat.length || !length || length % 3 || length > 768 || (color === 3 && length / 3 > 2 ** depth)) return false
      hasPalette = true
    }
    if (type === 'IEND') {
      if (length || end !== bytes.length || !idat.length) return false
      const compressed = Buffer.concat(idat)
      try {
        const { buffer: pixels, engine } = inflateSync(compressed, { maxOutputLength: expected, info: true }) as unknown as {
          buffer: Buffer; engine: { bytesWritten: number };
        }
        if (pixels.length !== expected || engine.bytesWritten !== compressed.length) return false
        let at = 0
        for (const { stride, count } of rows) {
          for (let row = 0; row < count; row++, at += stride) {
            if (pixels[at] > 4) return false
          }
        }
        return true
      } catch {
        return false
      }
    }
    offset = end
  }
  return false
}

type PdfStreamObject = { id: number; generation: number; dictionary: string; stream: Buffer }

function pdfStreamObject(bytes: Buffer, offset: number): PdfStreamObject | null {
  const tail = bytes.toString('latin1', offset)
  const head = /^(\d+)\s+(\d+)\s+obj\s*/.exec(tail)
  if (!head) return null
  const dictionaryStart = offset + head[0].length
  if (!starts(bytes, '<<', dictionaryStart)) return null
  const streamMarker = bytes.indexOf(Buffer.from('stream', 'latin1'), dictionaryStart + 2)
  if (streamMarker < 0) return null
  const dictionaryEnd = bytes.lastIndexOf(Buffer.from('>>', 'latin1'), streamMarker)
  if (dictionaryEnd < dictionaryStart) return null
  const dictionary = bytes.toString('latin1', dictionaryStart, dictionaryEnd + 2)
  const length = /\/Length\s+(\d+)\b/.exec(dictionary)
  if (!length) return null
  let streamStart = streamMarker + 6
  if (bytes[streamStart] === 13) streamStart++
  if (bytes[streamStart] !== 10) return null
  streamStart++
  const streamEnd = streamStart + Number(length[1])
  if (!Number.isSafeInteger(streamEnd) || streamEnd > bytes.length) return null
  let after = streamEnd
  if (bytes[after] === 13) after++
  if (bytes[after] === 10) after++
  if (!starts(bytes, 'endstream', after)) return null
  return {
    id: Number(head[1]), generation: Number(head[2]), dictionary,
    stream: bytes.subarray(streamStart, streamEnd),
  }
}

function pdfDecodedStream(object: PdfStreamObject) {
  if (!/\/Filter\b/.test(object.dictionary)) return object.stream
  if (!/\/Filter\s*(?:\/FlateDecode|\[\s*\/FlateDecode\s*\])/.test(object.dictionary)) return null
  try { return inflateSync(object.stream, { maxOutputLength: 32 * 1024 ** 2 }) } catch { return null }
}

function pdfRootReference(dictionary: string) {
  const root = /\/Root\s+(\d+)\s+(\d+)\s+R\b/.exec(dictionary)
  return root ? { id: Number(root[1]), generation: Number(root[2]) } : null
}

function pdfDictionaryHasCatalog(value: string) {
  let dictionaryDepth = 0
  let arrayDepth = 0
  let expectCatalog = false
  for (let i = 0; i < value.length;) {
    if (value[i] === '%') {
      while (i < value.length && value[i] !== '\r' && value[i] !== '\n') i++
      continue
    }
    if (value[i] === '(') {
      let depth = 1
      for (i++; i < value.length && depth; i++) {
        if (value[i] === '\\') i++
        else if (value[i] === '(') depth++
        else if (value[i] === ')') depth--
      }
      continue
    }
    if (value.startsWith('<<', i)) {
      dictionaryDepth++
      i += 2
      continue
    }
    if (value.startsWith('>>', i)) {
      dictionaryDepth--
      i += 2
      continue
    }
    if (value[i] === '<') {
      i = value.indexOf('>', i + 1)
      if (i < 0) return false
      i += 1
      continue
    }
    if (value[i] === '[') {
      arrayDepth++
      i++
      continue
    }
    if (value[i] === ']') {
      arrayDepth--
      i++
      continue
    }
    if (value[i] === '/') {
      const name = /^\/([^\s<>{}\[\]()%/]+)/.exec(value.slice(i))
      if (!name) {
        i++
        continue
      }
      if (dictionaryDepth === 1 && arrayDepth === 0) {
        if (expectCatalog) return name[1] === 'Catalog'
        expectCatalog = name[1] === 'Type'
      }
      i += name[0].length
      continue
    }
    if (expectCatalog && dictionaryDepth === 1 && arrayDepth === 0 && !/\s/.test(value[i])) return false
    i++
  }
  return false
}

function pdfCatalogObject(doc: string, id: number, generation: number) {
  const escaped = `${id}\\s+${generation}\\s+obj\\b([\\s\\S]*?)endobj\\b`
  const object = new RegExp(`(?:^|[\\r\\n])${escaped}`).exec(doc)
  return Boolean(object && pdfDictionaryHasCatalog(object[1]))
}

function readBigEndian(bytes: Buffer, offset: number, width: number) {
  let value = 0
  for (let i = 0; i < width; i++) value = value * 256 + bytes[offset + i]
  return value
}

function isPdf(bytes: Buffer) {
  if (!/^%PDF-[12]\.\d[\r\n]/.test(bytes.toString('latin1', 0, 9))) return false
  const doc = bytes.toString('latin1')
  const ending = /startxref\s+(\d+)\s+%%EOF[\t\f\r\n ]*$/.exec(doc)
  if (!ending) return false
  const xrefOffset = Number(ending[1])
  if (!Number.isSafeInteger(xrefOffset) || xrefOffset < 9 || xrefOffset >= bytes.length) return false

  if (starts(bytes, 'xref', xrefOffset)) {
    const trailer = /trailer\s*<<([\s\S]*?)>>/.exec(doc.slice(xrefOffset, ending.index))
    const root = trailer && pdfRootReference(trailer[1])
    return Boolean(root && pdfCatalogObject(doc.slice(0, xrefOffset), root.id, root.generation))
  }

  const xref = pdfStreamObject(bytes, xrefOffset)
  if (!xref || !/\/Type\s*\/XRef\b/.test(xref.dictionary)) return false
  const root = pdfRootReference(xref.dictionary)
  const widths = /\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(xref.dictionary)?.slice(1).map(Number)
  const size = Number(/\/Size\s+(\d+)\b/.exec(xref.dictionary)?.[1])
  const index = /\/Index\s*\[([^\]]+)\]/.exec(xref.dictionary)?.[1].trim().split(/\s+/).map(Number) ?? [0, size]
  const table = pdfDecodedStream(xref)
  if (!root || !widths || widths.length !== 3 || widths.some(width => !Number.isInteger(width) || width < 0 || width > 8)
      || !Number.isSafeInteger(size) || size < 1 || !table || index.length % 2) return false
  const rowWidth = widths.reduce((sum, width) => sum + width, 0)
  if (!rowWidth) return false
  const entries = new Map<number, [number, number, number]>()
  let at = 0
  for (let pair = 0; pair < index.length; pair += 2) {
    const [first, count] = [index[pair], index[pair + 1]]
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || first < 0 || count < 0) return false
    for (let n = 0; n < count; n++, at += rowWidth) {
      if (at + rowWidth > table.length) return false
      let cursor = at
      const fields = widths.map(width => {
        const value = width ? readBigEndian(table, cursor, width) : 0
        cursor += width
        return value
      }) as [number, number, number]
      if (widths[0] === 0) fields[0] = 1
      entries.set(first + n, fields)
    }
  }
  if (at !== table.length) return false
  const rootEntry = entries.get(root.id)
  if (!rootEntry || rootEntry[0] !== 2) return false
  const objectStreamEntry = entries.get(rootEntry[1])
  if (!objectStreamEntry || objectStreamEntry[0] !== 1) return false
  const objectStream = pdfStreamObject(bytes, objectStreamEntry[1])
  const decoded = objectStream && pdfDecodedStream(objectStream)
  const count = Number(objectStream && /\/N\s+(\d+)\b/.exec(objectStream.dictionary)?.[1])
  const first = Number(objectStream && /\/First\s+(\d+)\b/.exec(objectStream.dictionary)?.[1])
  if (!objectStream || objectStream.id !== rootEntry[1] || !/\/Type\s*\/ObjStm\b/.test(objectStream.dictionary)
      || !decoded || !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(first) || first < 1 || first > decoded.length) return false
  const header = decoded.toString('latin1', 0, first).trim().split(/\s+/).map(Number)
  if (header.length !== count * 2 || header.some(value => !Number.isSafeInteger(value) || value < 0)) return false
  const slot = rootEntry[2]
  if (slot >= count || header[slot * 2] !== root.id) return false
  const start = first + header[slot * 2 + 1]
  const end = slot + 1 < count ? first + header[(slot + 1) * 2 + 1] : decoded.length
  return start >= first && end > start && end <= decoded.length
    && pdfDictionaryHasCatalog(decoded.toString('latin1', start, end))
}

const oggCrcTable = Array.from({ length: 256 }, (_, byte) => {
  let crc = byte << 24
  for (let i = 0; i < 8; i++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0)
  return crc
})

function isOpusOgg(bytes: Buffer) {
  let serial = 0
  let page = 0
  let packets = 0
  let packetLength = 0
  for (let offset = 0; offset + 27 <= bytes.length;) {
    if (!starts(bytes, 'OggS\x00', offset)) return false
    const flags = bytes[offset + 5]
    const segmentStart = offset + 27
    const data = segmentStart + bytes[offset + 26]
    if (data > bytes.length || Boolean(flags & 1) !== Boolean(packetLength)) return false
    if (!page) serial = bytes.readUInt32LE(offset + 14)
    if (bytes.readUInt32LE(offset + 14) !== serial || bytes.readUInt32LE(offset + 18) !== page
        || Boolean(flags & 2) !== (page === 0)) return false
    let end = data
    for (let segment = segmentStart; segment < data; segment++) {
      const length = bytes[segment]
      if (end + length > bytes.length) return false
      if (packets === 0 && (length < 19 || length === 255 || !starts(bytes, 'OpusHead', end)
          || bytes[end + 8] !== 1 || !bytes[end + 9])) return false
      if (packets === 1 && !packetLength && (length < 16 || !starts(bytes, 'OpusTags', end))) return false
      packetLength += length
      if (length < 255) {
        if (!packetLength) return false
        packets++
        packetLength = 0
      }
      end += length
    }
    let crc = 0
    for (let i = offset; i < end; i++) {
      const byte = i >= offset + 22 && i < offset + 26 ? 0 : bytes[i]
      crc = (crc << 8) ^ oggCrcTable[(crc >>> 24) ^ byte]
    }
    if ((crc >>> 0) !== bytes.readUInt32LE(offset + 22)) return false
    if (flags & 4) return end === bytes.length && !packetLength && packets > 2
    offset = end
    page++
  }
  return false
}

type Mp4Box = { name: string; start: number; end: number }

function mp4Boxes(bytes: Buffer, start: number, end: number): Mp4Box[] | null {
  const found: Mp4Box[] = []
  for (let offset = start; offset < end;) {
    if (offset + 8 > end) return null
    const size = bytes.readUInt32BE(offset)
    if (size === 1 && offset + 16 > end) return null
    const next = size === 0 ? end : size === 1
      ? offset + Number(bytes.readBigUInt64BE(offset + 8)) : offset + size
    const data = offset + (size === 1 ? 16 : 8)
    if (next < data || next > end) return null
    found.push({ name: bytes.toString('latin1', offset + 4, offset + 8), start: data, end: next })
    offset = next
  }
  return found
}

function isAudioMp4(bytes: Buffer) {
  const children = (box?: Mp4Box) => box && mp4Boxes(bytes, box.start, box.end)
  const top = mp4Boxes(bytes, 0, bytes.length)
  const ftyp = top?.[0]
  const tracks = children(top?.find(box => box.name === 'moov'))
  if (ftyp?.name !== 'ftyp' || ftyp.end - ftyp.start < 8 || (ftyp.end - ftyp.start) % 4 !== 0
      || !/^[\x20-\x7e]{4}$/.test(bytes.toString('latin1', ftyp.start, ftyp.start + 4))
      || !top?.some(box => box.name === 'mdat' && box.end > box.start) || !tracks) return false
  let audio = false
  for (const track of tracks.filter(box => box.name === 'trak')) {
    const media = children(children(track)?.find(box => box.name === 'mdia'))
    const handler = media?.find(box => box.name === 'hdlr')
    if (!handler || handler.end - handler.start < 12) return false
    const type = bytes.toString('latin1', handler.start + 8, handler.start + 12)
    if (type === 'vide') return false
    if (type !== 'soun') continue
    const info = children(media?.find(box => box.name === 'minf'))
    const table = children(info?.find(box => box.name === 'stbl'))
    const description = table?.find(box => box.name === 'stsd')
    if (!description || description.end - description.start < 8) return false
    const codecs = mp4Boxes(bytes, description.start + 8, description.end)
    if (!codecs?.length || codecs.length !== bytes.readUInt32BE(description.start + 4)
        || codecs.some(codec => codec.end - codec.start < 28)) return false
    audio = true
  }
  return audio
}

function isAmr(bytes: Buffer) {
  const wide = starts(bytes, '#!AMR-WB\n')
  if (!wide && !starts(bytes, '#!AMR\n')) return false
  const sizes = wide ? [17, 23, 32, 36, 40, 46, 50, 58, 60, 5] : [12, 13, 15, 17, 19, 20, 26, 31, 5]
  let audio = false
  for (let offset = wide ? 9 : 6; offset < bytes.length;) {
    const toc = bytes[offset]
    const mode = (toc >> 3) & 15
    const size = sizes[mode] ?? ((mode === 15 || (wide && mode === 14)) ? 0 : -1)
    if ((toc & 0x83) || size < 0 || offset + 1 + size > bytes.length) return false
    audio ||= size > 0
    offset += 1 + size
  }
  return audio
}

function isAdts(bytes: Buffer) {
  let frames = 0
  for (let offset = 0; offset < bytes.length; frames++) {
    if (offset + 7 > bytes.length || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xf6) !== 0xf0
        || ((bytes[offset + 2] >> 2) & 15) > 12) return false
    const size = ((bytes[offset + 3] & 3) << 11) | (bytes[offset + 4] << 3) | (bytes[offset + 5] >> 5)
    if (size <= ((bytes[offset + 1] & 1) ? 7 : 9) || offset + size > bytes.length) return false
    offset += size
  }
  return frames > 0
}

function isMp3(bytes: Buffer) {
  let offset = 0
  if (starts(bytes, 'ID3')) {
    if (bytes.length < 10 || bytes.subarray(6, 10).some(byte => byte > 127)) return false
    offset = 10 + bytes.subarray(6, 10).reduce((size, byte) => (size << 7) | byte, 0)
    if (bytes[3] === 4 && (bytes[5] & 0x10)) offset += 10
  }
  const end = bytes.length > 128 && starts(bytes, 'TAG', bytes.length - 128) ? bytes.length - 128 : bytes.length
  const mpeg1Rates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
  const mpeg2Rates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
  let frames = 0
  for (; offset < end; frames++) {
    const header = bytes[offset + 1]
    const version = (header >> 3) & 3
    if (offset + 4 > end || bytes[offset] !== 0xff || (header & 0xe6) !== 0xe2 || version === 1) return false
    const rate = (version === 3 ? mpeg1Rates : mpeg2Rates)[bytes[offset + 2] >> 4]
    const hz = [44_100, 48_000, 32_000][(bytes[offset + 2] >> 2) & 3] / (version === 0 ? 4 : version === 2 ? 2 : 1)
    if (!rate || !hz) return false
    const length = Math.floor((version === 3 ? 144_000 : 72_000) * rate / hz) + ((bytes[offset + 2] >> 1) & 1)
    if (offset + length > end) return false
    offset += length
  }
  return frames > 0
}

export function matchesAttachmentSignature(bytes: Buffer, extension: Extension): boolean {
  switch (extension) {
    case 'jpg':
    case 'jpeg': return isJpeg(bytes)
    case 'png': return isPng(bytes)
    case 'pdf': return isPdf(bytes)
    case 'doc': return isLegacyOffice(bytes, ['WordDocument'])
    case 'xls': return isLegacyOffice(bytes, ['Workbook', 'Book'])
    case 'docx': return isOfficeZip(bytes, 'word/document.xml')
    case 'xlsx': return isOfficeZip(bytes, 'xl/workbook.xml')
    case 'ogg':
    case 'opus': return isOpusOgg(bytes)
    case 'm4a':
    case 'mp4': return isAudioMp4(bytes)
    case 'amr': return isAmr(bytes)
    case 'aac': return isAdts(bytes)
    case 'mp3': return isMp3(bytes)
    case 'webp': return false // O compositor converte antes do envio.
  }
}
