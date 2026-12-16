import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'
import * as schema from '../src/lib/db/schema'
import { ATTACHMENT_MAX_BYTES, attachmentSizeError } from '../src/lib/whatsapp/attachment'
import { matchesAttachmentSignature } from '../src/lib/whatsapp/attachment-signature'
import { createSacTestDatabase } from './sac-test-pglite'

// Fixtures pequenas de mídia válida, produzidas offline com ImageMagick e FFmpeg.
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8Q' +
  'EBEQCgwSExIQEw8QEBD/wAALCAACAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAI' +
  'AQEAAD8AVN//2Q==',
  'base64',
)
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQAAAABazTCJAAAADElEQVQI12M4wHAAAAMEAYHFO6KpAAAAAElFTkSuQmCC',
  'base64',
)
const ogg = Buffer.from(
  'T2dnUwACAAAAAAAAAAAfYMAQAAAAAGr3eEsBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAB9gwBABAAAAgUMGnwE8' +
  'T3B1c1RhZ3MMAAAATGF2ZjYxLjEuMTAwAQAAABwAAABlbmNvZGVyPUxhdmM2MS4zLjEwMCBsaWJvcHVzT2dnUwAE6AUAAAAAAAAf' +
  'YMAQAgAAALVbTZMCAwP4//74//4=',
  'base64',
)
const mp4 = Buffer.from(
  'AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAAhmcmVlAAAAI21kYXTcAExhdmM2MS4zLjEwMAACMEAOARggBwEYIAcAAAMG' +
  'bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAABoAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAA' +
  'AAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAjF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAA' +
  'ABoAAAAAAAAAAAAAAAEBAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAkZWR0cwAAABxl' +
  'bHN0AAAAAAAAAAEAAAAZAAAEAAABAAAAAAGpbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAACsRAAACE9VxAAAAAAALWhkbHIAAAAA' +
  'AAAAAHNvdW4AAAAAAAAAAAAAAABTb3VuZEhhbmRsZXIAAAABVG1pbmYAAAAQc21oZAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAA' +
  'AAAAAAABAAAADHVybCAAAAABAAABGHN0YmwAAABqc3RzZAAAAAAAAAABAAAAWm1wNGEAAAAAAAAAAQAAAAAAAAAAAAEAEAAAAACs' +
  'RAAAAAAANmVzZHMAAAAAA4CAgCUAAQAEgICAF0AVAAAAAAENiAAAEX4FgICABRIIVuUABoCAgAECAAAAIHN0dHMAAAAAAAAAAgAA' +
  'AAIAAAQAAAAAAQAAAE8AAAAcc3RzYwAAAAAAAAABAAAAAQAAAAMAAAABAAAAIHN0c3oAAAAAAAAAAAAAAAMAAAATAAAABAAAAAQA' +
  'AAAUc3RjbwAAAAAAAAABAAAALAAAABpzZ3BkAQAAAHJvbGwAAAACAAAAAf//AAAAHHNiZ3AAAAAAcm9sbAAAAAEAAAADAAAAAQAA' +
  'AGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRh' +
  'AAAAAQAAAABMYXZmNjEuMS4xMDA=',
  'base64',
)
const mp3 = Buffer.from(
  'SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYxLjEuMTAwAAAAAAAAAAAAAAD/+0DAAAAAAAAAAAAAAAAAAAAAAABJbmZvAAAADwAA' +
  'AAIAAAJXAKampqampqampqampqampqampqampqampqampqampqampqampqampqampqampqampqb/////////////////////////' +
  '/////////////////////////////////////////wAAAABMYXZjNjEuMy4AAAAAAAAAAAAAAAAkAnEAAAAAAAACV0MQDRYAAAAA' +
  'AP/7UMQAA8AAAaQAAAAgAAA0gAAABExBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+1LEXYPAAAGkAAAAIAAA' +
  'NIAAAARVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==',
  'base64',
)
const aac = Buffer.from(
  '//FQQANf/NwATGF2YzYxLjMuMTAwAAIwQA7/8VBAAX/8ARggB//xUEABf/wBGCAH',
  'base64',
)
const amr = Buffer.concat([Buffer.from('#!AMR\n\x04'), Buffer.alloc(12)])
const phone = '5511999990001'

function createPdf(padding = 0, root = '<< /Type /Catalog /Pages 2 0 R >>') {
  let doc = '%PDF-1.4\n%' + ' '.repeat(padding) + '\n'
  const offsets = [0]
  for (const [index, body] of [
    root,
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
  ].entries()) {
    offsets.push(doc.length)
    doc += `${index + 1} 0 obj\n${body}\nendobj\n`
  }
  const xref = doc.length
  doc += 'xref\n0 4\n0000000000 65535 f \n'
  doc += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  return Buffer.from(doc + `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`)
}

const pdf = createPdf()

function createCompressedPdf() {
  const header = '%PDF-1.5\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
  ]
  const offsets = '1 0 2 ' + (objects[0].length + 1) + ' 3 ' + (objects[0].length + objects[1].length + 2) + ' '
  const stream = deflateSync(Buffer.from(offsets + objects.join('\n')))
  const objectStream = Buffer.concat([
    Buffer.from('4 0 obj\n<< /Type /ObjStm /N 3 /First ' + offsets.length + ' /Filter /FlateDecode /Length ' + stream.length + ' >>\nstream\n'),
    stream, Buffer.from('\nendstream\nendobj\n'),
  ])
  const xref = header.length + objectStream.length
  const entries = Buffer.alloc(6 * 7)
  for (const [i, type, offset, generation] of [
    [0, 0, 0, 65535], [1, 2, 4, 0], [2, 2, 4, 1], [3, 2, 4, 2], [4, 1, header.length, 0], [5, 1, xref, 0],
  ]) {
    entries[i * 7] = type
    entries.writeUInt32BE(offset, i * 7 + 1)
    entries.writeUInt16BE(generation, i * 7 + 5)
  }
  return Buffer.concat([
    Buffer.from(header), objectStream,
    Buffer.from('5 0 obj\n<< /Type /XRef /Size 6 /Root 1 0 R /W [1 4 2] /Length ' + entries.length + ' >>\nstream\n'),
    entries, Buffer.from('\nendstream\nendobj\nstartxref\n' + xref + '\n%%EOF\n'),
  ])
}

const compressedPdf = createCompressedPdf()

function createOfficeZip(mainPart: string) {
  let localOffset = 0
  const locals: Buffer[] = []
  const central = ['[Content_Types].xml', mainPart].map(part => {
    const name = Buffer.from(part)
    const payload = Buffer.from('<?xml version="1.0"?><local/>')
    const local = Buffer.alloc(30)
    local.write('PK\x03\x04')
    local.writeUInt32LE(crc32(payload), 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(payload.length, 22)
    local.writeUInt16LE(name.length, 26)
    const entry = Buffer.concat([local, name, payload])
    locals.push(entry)
    const header = Buffer.alloc(46)
    header.write('PK\x01\x02')
    local.copy(header, 16, 14, 28)
    header.writeUInt32LE(localOffset, 42)
    localOffset += entry.length
    return Buffer.concat([header, name])
  })
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.write('PK\x05\x06')
  end.writeUInt16LE(2, 8)
  end.writeUInt16LE(2, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(localOffset, 16)
  return Buffer.concat([...locals, directory, end])
}

function createLegacyOffice(name: string) {
  const bytes = Buffer.alloc(512 * 11)
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(bytes)
  bytes.writeUInt16LE(3, 26)
  bytes.writeUInt16LE(0xfffe, 28)
  bytes.writeUInt16LE(9, 30)
  bytes.writeUInt16LE(6, 32)
  bytes.writeUInt32LE(1, 44)
  bytes.writeUInt32LE(4096, 56)
  bytes.writeUInt32LE(9, 76)
  const directory = 512
  bytes[directory + 66] = 5
  const entry = directory + 128
  bytes.write(name + '\0', entry, 'utf16le')
  bytes.writeUInt16LE((name.length + 1) * 2, entry + 64)
  bytes[entry + 66] = 2
  bytes.writeUInt32LE(1, entry + 116)
  bytes.writeUInt32LE(4096, entry + 120)
  const fat = 5120
  bytes.fill(255, fat)
  bytes.writeUInt32LE(0xfffffffe, fat)
  for (let sector = 1; sector < 8; sector++) bytes.writeUInt32LE(sector + 1, fat + sector * 4)
  bytes.writeUInt32LE(0xfffffffe, fat + 8 * 4)
  bytes.writeUInt32LE(0xfffffffd, fat + 9 * 4)
  return bytes
}

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length)
  chunk.write(type, 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function pngWithData(compressed: Buffer) {
  return Buffer.concat([png.subarray(0, 33), pngChunk('IDAT', compressed), png.subarray(-12)])
}

const unknownCriticalPng = Buffer.concat([png.subarray(0, 33), pngChunk('ABCD', Buffer.alloc(0)), png.subarray(33)])
const ancillaryPng = Buffer.concat([png.subarray(0, 33), pngChunk('abCd', Buffer.alloc(0)), png.subarray(33)])
const invalidIdat = pngWithData(Buffer.from('zlib inválido'))
const invalidPdf = Buffer.from(pdf.toString().replace('/Type /Catalog', '/Type /Missing'))
const markerOnlyPdf = Buffer.from(pdf.toString().replace('/Type /Catalog', '/Type /Missing\n% /ObjStm'))
const commentCatalogPdf = createPdf(0, '<< /Pages 2 0 R >>\n% /Type /Catalog')

test('PNG exige zlib íntegro, tamanho e filtro de linha, mesmo com CRC válido', () => {
  assert.equal(matchesAttachmentSignature(pngWithData(deflateSync(Buffer.alloc(4))), 'png'), true)
  for (const image of [invalidIdat, pngWithData(deflateSync(Buffer.alloc(3))), pngWithData(deflateSync(Buffer.alloc(5))),
    pngWithData(deflateSync(Buffer.from([5, 0, 0, 0])))]) {
    assert.equal(matchesAttachmentSignature(image, 'png'), false)
  }
})

test('PNG recusa bloco crítico desconhecido e permite blocos auxiliares', () => {
  assert.equal(matchesAttachmentSignature(unknownCriticalPng, 'png'), false)
  assert.equal(matchesAttachmentSignature(ancillaryPng, 'png'), true)
})

test('PDF exige assinatura, fim e marcador de catálogo ou objetos comprimidos', () => {
  assert.equal(compressedPdf.includes('/Type /Catalog'), false)
  assert.equal(matchesAttachmentSignature(compressedPdf, 'pdf'), true)
  assert.equal(matchesAttachmentSignature(pdf, 'pdf'), true)
  for (const document of [invalidPdf, markerOnlyPdf, commentCatalogPdf, compressedPdf.subarray(1),
    Buffer.concat([compressedPdf, Buffer.from('dados depois do EOF')]),
    Buffer.from(compressedPdf.toString('latin1').replace('/ObjStm', '/Missing'), 'latin1')]) {
    assert.equal(matchesAttachmentSignature(document, 'pdf'), false)
  }
})

test('3 MiB de arquivo e arquivo vazio para cada tipo', () => {
  for (const kind of ['image', 'audio', 'document'] as const) {
    assert.equal(attachmentSizeError(kind, ATTACHMENT_MAX_BYTES), null)
    assert.match(attachmentSizeError(kind, ATTACHMENT_MAX_BYTES + 1)!, /3 MiB/)
    assert.match(attachmentSizeError(kind, 0)!, /conteúdo/)
  }
})

test('assinaturas completas, estruturas truncadas e arquivos vazios para todos os formatos', () => {
  const docx = createOfficeZip('word/document.xml')
  const xlsx = createOfficeZip('xl/workbook.xml')
  const doc = createLegacyOffice('WordDocument')
  const xls = createLegacyOffice('Workbook')
  for (const [format, valid, incomplete] of [
    ['jpeg', jpeg, Buffer.from([255, 216, 255, 224, 0, 2, 255, 217])],
    ['png', png, png.subarray(0, 33)],
    ['pdf', pdf, Buffer.from('%PDF-1.7\n%%EOF')],
    ['opus', ogg, ogg.subarray(0, 47)],
    ['ogg', ogg, Buffer.from('OggS\0OpusHead')],
    ['m4a', mp4, mp4.subarray(0, 64)],
    ['mp4', mp4, Buffer.from('0000ftypM4A ')],
    ['mp3', mp3, Buffer.from([0xff, 0xfb, 0x90, 0x64])],
    ['amr', amr, Buffer.from('#!AMR\n')],
    ['aac', aac, aac.subarray(0, 7)],
    ['docx', docx, Buffer.from('PK\x03\x04')],
    ['xlsx', xlsx, Buffer.from('PK\x03\x04')],
    ['doc', doc, doc.subarray(0, 1024)],
    ['xls', xls, xls.subarray(0, 1024)],
  ] as const) {
    assert.equal(matchesAttachmentSignature(valid, format), true, format)
    assert.equal(matchesAttachmentSignature(valid.subarray(0, -1), format), false, format)
    assert.equal(matchesAttachmentSignature(incomplete, format), false, format)
    assert.equal(matchesAttachmentSignature(Buffer.alloc(0), format), false, format)
  }
  assert.equal(matchesAttachmentSignature(xlsx, 'docx'), false)
  assert.equal(matchesAttachmentSignature(doc, 'xls'), false)
  assert.equal(matchesAttachmentSignature(pdf, 'jpg'), false)
  assert.equal(matchesAttachmentSignature(Buffer.from('RIFF0000WEBPVP8 '), 'webp'), false)
})

test('envio de anexos do Inbox via rotas reais com banco descartável e provedores mockados', async t => {
  const fixture = await createSacTestDatabase([
    schema.companies, schema.settings, schema.recoveryLeads, schema.whatsappMessages, schema.sacAudioAssets, schema.sacAuditEvents, schema.messageJobs,
  ])
  t.after(() => fixture.close())
  const { db, pg } = fixture
  type BatchQuery = { _prepare(): (
    { client: unknown; execute(): Promise<unknown> } |
    { getQuery(): { sql: string; params: unknown[] } }
  ) }
  // Neon HTTP usa um batch transacional. O adaptador executa as mesmas queries
  // e os mesmos mapeadores numa transação do PostgreSQL WASM.
  let beforeDispatchQuery: ((sql: string) => Promise<void>) | undefined
  let afterDispatchClaim: (() => Promise<void>) | undefined
  let beforeLockedTransaction: (() => Promise<void>) | undefined
  let afterLockedTransaction: (() => Promise<void>) | undefined
  const batch = async (queries: BatchQuery[]) => {
    let claimsDispatch = false
    if (beforeDispatchQuery) {
      for (const query of queries) {
        const prepared = query._prepare()
        if ('getQuery' in prepared && prepared.getQuery().sql.includes('dispatched as')) {
          claimsDispatch = true
          await beforeDispatchQuery(prepared.getQuery().sql)
          break
        }
      }
    } else {
      claimsDispatch = queries.some(query => {
        const prepared = query._prepare()
        return 'getQuery' in prepared && prepared.getQuery().sql.includes('dispatched as')
      })
    }
    const result = await pg.transaction(async (tx: { query(sql: string, params: unknown[]): Promise<unknown> }) => {
      const results = []
      for (const query of queries) {
        const prepared = query._prepare()
        if ('client' in prepared) {
          prepared.client = tx
          results.push(await prepared.execute())
        } else {
          const { sql, params } = prepared.getQuery()
          results.push(await tx.query(sql, params))
        }
      }
      return results
    })
    if (claimsDispatch) await afterDispatchClaim?.()
    return result
  }
  Object.assign(db, { batch })
  let companyId = 1
  let actorId = 'user-a'
  let metaFailure: (() => Response) | undefined
  let legacyUnavailable = false
  let onLegacyFailure: (() => Promise<void>) | undefined
  let onMetaUpload: (() => Promise<void>) | undefined
  let onMetaSend: (() => Promise<void>) | undefined
  let uazResponse: ((url: string) => Response) | undefined
  const metaCalls: { url: string; init?: RequestInit }[] = []
  const uazCalls: { url: string; body: Record<string, unknown>; token?: string }[] = []
  const mediaBytes = Buffer.from('arquivo local')
  const fetchProvider = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    metaCalls.push({ url, init })
    if (url.endsWith('/123456/media')) {
      await onMetaUpload?.()
      return Response.json({ id: '912345' })
    }
    if (url.endsWith('/123456/messages')) {
      await onMetaSend?.()
      return metaFailure?.() ?? Response.json({ messages: [{ id: 'wamid.local' }] })
    }
    if (url.endsWith('/912345')) return Response.json({ url: 'https://media.whatsapp.net/local', mime_type: 'image/jpeg' })
    if (url === 'https://media.whatsapp.net/local') return new Response(mediaBytes)
    throw new Error('Rede proibida')
  })
  class AuthError extends Error {}
  class ForbiddenError extends Error {}
  mock.module('@/lib/db', { namedExports: { db } })
  mock.module('@/lib/mass-dispatch-transaction', { namedExports: {
    withConfirmationTransaction: async <T>(callback: (tx: typeof db) => Promise<T>) => {
      await beforeLockedTransaction?.()
      const result = await db.transaction(tx => callback(tx as unknown as typeof db))
      await afterLockedTransaction?.()
      return result
    },
  } })
  mock.module('@/lib/auth', { namedExports: {
    AuthError, ForbiddenError,
    requireCompanyRole: async () => ({ company: { id: companyId }, user: { id: actorId, displayName: 'Atendente de teste' } }),
    requireCompany: async () => ({ id: companyId }),
    requireSacActor: async () => ({ company: { id: companyId } }),
  } })
  mock.module('../src/lib/whatsapp/uazapi-network', { namedExports: {
    resolveUazapiHost: async (host: string) => {
      assert.equal(host, 'provider.example.test')
      return { ok: true, pin: { address: '203.0.113.9', family: 4 } }
    },
    uazapiRequest: async (url: string, init: { body: string; headers: { token?: string } }) => {
      uazCalls.push({ url, body: JSON.parse(init.body), token: init.headers.token })
      if (url.endsWith('/message/sendMedia') && legacyUnavailable) {
        await onLegacyFailure?.()
        return new Response(null, { status: 405 })
      }
      return uazResponse?.(url) ?? Response.json({ message: { messageid: 'LOCAL-ABCD1234' } })
    },
  } })
  const { POST, GET } = await import('../src/app/api/inbox/[leadId]/attachments/route')
  const { GET: getMedia } = await import('../src/app/api/inbox/messages/[messageId]/media/route')
  const { POST: metaWebhook } = await import('../src/app/api/webhooks/whatsapp/route')

  await db.insert(schema.companies).values([
    { id: 1, name: 'Empresa A', slug: 'a' }, { id: 2, name: 'Empresa B', slug: 'b' },
  ])
  await db.insert(schema.settings).values([
    { companyId: 1, whatsappProvider: 'meta', metaPhoneNumberId: '123456', metaAccessToken: 'token-local-meta', metaAppSecret: 'test-signing-key' },
    { companyId: 2, whatsappProvider: 'uazapi', uazapiBaseUrl: 'https://provider.example.test', uazapiInstanceToken: 'token-local-uaz', metaPhoneNumberId: '654321', metaAppSecret: 'test-signing-key' },
  ])
  await db.insert(schema.recoveryLeads).values([
    { id: 101, companyId: 1, phone, channel: 'whatsapp', eventType: 'atendimento' },
    { id: 102, companyId: 2, phone, channel: 'whatsapp', eventType: 'atendimento' },
    { id: 103, companyId: 1, phone: 'ig_449900001', channel: 'instagram', eventType: 'atendimento' },
    { id: 104, companyId: 1, phone: '5511999990004', channel: 'whatsapp', eventType: 'atendimento' },
    { id: 105, companyId: 1, phone: '+55 (11) 99999-0005', channel: 'whatsapp', eventType: 'atendimento' },
    { id: 106, companyId: 1, phone: '(11) 9999-0004', channel: 'whatsapp', eventType: 'atendimento' },
    { id: 109, companyId: 1, phone: '5511999990009', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'meta_ads' },
  ])
  const messageRows = async (key: string) => db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.clientRequestId, key))
  const params = (lead: number) => ({ params: Promise.resolve({ leadId: String(lead) }) })
  const origin = { Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin' }
  const status = (lead: number, requestId?: string) => GET(
    new Request(`http://localhost/uploads${requestId ? '?requestId=' + requestId : ''}`), params(lead),
  )
  const ageIntent = (key: string, seconds = 601) => db.update(schema.whatsappMessages)
    .set({ createdAt: sql`now() - (${seconds} * interval '1 second')` })
    .where(eq(schema.whatsappMessages.clientRequestId, key))
  const ageDispatch = async (key: string, seconds = 601) => {
    const [message] = await messageRows(key)
    await db.update(schema.sacAuditEvents)
      .set({ payload: sql`jsonb_build_object('lastDispatchAt', extract(epoch from clock_timestamp()) - ${seconds}::int)` })
      .where(eq(schema.sacAuditEvents.referenceId, String(message.id)))
  }
  const savedStatus = async (lead: number, requestId?: string) => (await status(lead, requestId)).json()
  const providerStatus = (wamid: string, signature = 'test-signing-key', secondPhoneId?: string) => {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: {
      metadata: { phone_number_id: '123456' },
      statuses: [{ id: wamid, status: 'delivered' }],
    } }, ...(secondPhoneId ? [{ value: {
      metadata: { phone_number_id: secondPhoneId }, statuses: [{ id: 'wamid.other', status: 'read' }],
    } }] : [])] }] })
    const hash = createHmac('sha256', signature).update(body).digest('hex')
    return metaWebhook(new NextRequest('http://localhost/webhook', {
      method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${hash}` },
    }))
  }
  const request = async (lead: number, id: string, data: Buffer, name: string, options: {
    caption?: string; headers?: Record<string, string>; recipient?: string | null; scope?: string; action?: string;
  } = {}) => {
    const form = new FormData()
    form.set('file', new Blob([new Uint8Array(data)], { type: 'text/html' }), name)
    form.set('clientRequestId', id)
    if (options.recipient !== null) {
      const [displayed] = options.recipient === undefined ? await db.select({ phone: schema.recoveryLeads.phone })
        .from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, lead)) : []
      form.set('recipientPhone', options.recipient ?? displayed?.phone ?? phone)
    }
    if (options.action) form.set('action', options.action)
    if (options.scope) form.set('scope', options.scope)
    if (options.caption != null) form.set('caption', options.caption)
    return POST(new Request('http://localhost/api/inbox/attachments', { method: 'POST', body: form, headers: options.headers ?? origin }), {
      params: Promise.resolve({ leadId: String(lead) }),
    })
  }

  await t.test('empresa autenticada, canal, tamanho, corpo e tipo são verificados', async () => {
    for (const headers of [{}, { Origin: 'http://irmã.localhost', 'Sec-Fetch-Site': 'same-site' },
      { Origin: 'http://localhost', 'Sec-Fetch-Site': 'cross-site' }] as Record<string, string>[]) {
      assert.equal((await request(101, 'blocked-origin', jpeg, 'imagem.jpg', { headers })).status, 403)
    }
    assert.equal((await request(102, 'blocked-cross-tenant', jpeg, 'imagem.jpg')).status, 404)
    assert.equal((await request(103, 'blocked-instagram', jpeg, 'imagem.jpg')).status, 400)
    for (const name of ['imagem.jpg', 'manual.pdf', 'voz.amr']) {
      const oversize = await request(101, 'blocked-size', Buffer.alloc(ATTACHMENT_MAX_BYTES + 1), name)
      assert.equal(oversize.status, 413)
      assert.match((await oversize.json()).error, /3 MiB/)
      assert.equal((await request(101, 'blocked-empty', Buffer.alloc(0), name)).status, 400)
    }
    assert.equal((await request(101, 'blocked-truncated', jpeg.subarray(0, -2), 'imagem.jpg')).status, 415)
    assert.equal((await request(101, 'blocked-type', pdf, 'imagem.jpg')).status, 415)
    assert.equal((await request(101, 'invalid-idat', invalidIdat, 'imagem.png')).status, 415)
    assert.equal((await request(101, 'unknown-critical-png', unknownCriticalPng, 'imagem.png')).status, 415)
    assert.equal((await request(101, 'invalid-catalog', invalidPdf, 'arquivo.pdf')).status, 415)
    assert.equal((await request(101, 'blocked-format', jpeg, 'imagem.svg')).status, 415)
    assert.equal((await request(101, 'blocked-audio-caption', amr, 'audio.amr', { caption: 'Legenda' })).status, 400)
    const body = new FormData()
    body.set('file', new Blob([Buffer.alloc(4 * 1024 ** 2)]), 'image.jpg')
    assert.equal((await POST(new Request('http://localhost/uploads', { method: 'POST', body, headers: origin }), {
      params: Promise.resolve({ leadId: '101' }),
    })).status, 413)
    assert.equal(metaCalls.length + uazCalls.length, 0)
    assert.equal((await db.select().from(schema.whatsappMessages)).length, 0)
  })

  await t.test('janela Meta fechada e opt-out fora da conversa impedem transporte', async () => {
    await db.insert(schema.whatsappMessages).values([
      { companyId: 1, leadId: 101, phone, channel: 'whatsapp', direction: 'inbound', createdAt: new Date(Date.now() - 25 * 60 ** 2 * 1000) },
      { companyId: 1, leadId: 101, phone, channel: 'email', direction: 'inbound' },
      { companyId: 2, leadId: 102, phone, channel: 'whatsapp', direction: 'inbound', createdAt: new Date(Date.now() - 25 * 60 ** 2 * 1000) },
    ])
    const closed = await request(101, 'closed-window', jpeg, 'imagem.jpg')
    assert.equal(closed.status, 400)
    assert.match((await closed.json()).error, /template Meta aprovado/)
    companyId = 2
    await db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_out' }).where(eq(schema.recoveryLeads.id, 102))
    const stopped = await request(102, 'opt-out', amr, 'voz.amr')
    assert.equal(stopped.status, 502)
    assert.match((await stopped.json()).error, /pediu para não receber/)
    assert.equal(metaCalls.length + uazCalls.length, 0)
    for (const id of ['closed-window', 'opt-out']) assert.equal((await messageRows(id))[0].sendState, 'failed')
    await db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_in' }).where(eq(schema.recoveryLeads.id, 102))
    companyId = 1
  })

  await t.test('Meta recebe multipart e envia por ID, persiste autoria e faz replay sem redespachar', async () => {
    await db.insert(schema.whatsappMessages).values({ companyId: 1, leadId: 101, phone, channel: 'whatsapp', direction: 'inbound' })
    const send = () => request(101, 'meta-image', jpeg, 'imagem.jpg', { caption: 'Foto do produto' })
    const [first, concurrent] = await Promise.all([send(), send()])
    assert.ok([200, 202].includes(first.status))
    assert.ok([200, 202].includes(concurrent.status))
    assert.equal((await send()).status, 200)
    assert.equal(metaCalls.length, 2)
    const [upload, delivery] = metaCalls
    assert.match(upload.url, /\/123456\/media$/)
    assert.equal(new Headers(upload.init?.headers).get('authorization'), 'Bearer token-local-meta')
    assert.equal(upload.init?.method, 'POST')
    const form = upload.init?.body as FormData
    assert.equal(form.get('messaging_product'), 'whatsapp')
    assert.equal(form.get('type'), 'image/jpeg')
    assert.equal((form.get('file') as File).name, 'imagem.jpg')
    assert.deepEqual(Buffer.from(await (form.get('file') as File).arrayBuffer()), jpeg)
    assert.match(delivery.url, /\/123456\/messages$/)
    const [row, duplicate] = await messageRows('meta-image')
    assert.deepEqual(JSON.parse(String(delivery.init?.body)), {
      messaging_product: 'whatsapp', to: phone, type: 'image', image: { id: '912345', caption: 'Foto do produto' },
    })
    assert.equal(duplicate, undefined)
    assert.deepEqual([row.companyId, row.leadId, row.channel, row.direction, row.messageType, row.sentBy,
      row.senderName, row.mediaUrl, row.externalId, row.sendState, row.content], [
      1, 101, 'whatsapp', 'outbound', 'image', 'human', 'Atendente de teste',
      'wa-file:912345', 'wamid.local', 'accepted', 'Foto do produto',
    ])
    const auditRows = await db.select().from(schema.sacAuditEvents).where(eq(schema.sacAuditEvents.referenceId, String(row.id)))
    assert.deepEqual(auditRows.map(audit => [audit.companyId, audit.leadId, audit.actorId, audit.type]), [
      [1, 101, 'user-a', 'attachment_send_requested'],
    ])
    assert.equal((await request(101, 'meta-image', jpeg, 'imagem.jpg', { caption: 'Alterada' })).status, 409)
    actorId = 'outro-usuario'
    assert.equal((await send()).status, 409)
    actorId = 'user-a'
    companyId = 2
    const load = () => getMedia(new Request('http://localhost/media'), { params: Promise.resolve({ messageId: String(row.id) }) })
    assert.equal((await load()).status, 404)
    assert.equal(fetchProvider.mock.callCount(), 2)
    companyId = 1
    const media = await load()
    assert.equal(media.status, 200)
    assert.equal(media.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(Buffer.from(await media.arrayBuffer()), mediaBytes)
  })

  await t.test('erro Meta é redigido, resultado incerto mantém a chave sem novo transporte', async () => {
    metaFailure = () => new Response('Bearer token-local-meta', { status: 503 })
    await db.insert(schema.whatsappMessages).values({ companyId: 1, leadId: 104, phone: '5511999990004', channel: 'whatsapp', direction: 'inbound' })
    const id = 'meta-uncertain'
    const send = () => request(104, id, amr, 'voz.amr')
    const before = metaCalls.length
    const response = await send()
    assert.equal(response.status, 202)
    assert.doesNotMatch(await response.text(), /token-local-meta/)
    assert.equal((await send()).status, 202)
    assert.equal(metaCalls.length, before + 2)
    assert.deepEqual(JSON.parse(String(metaCalls.at(-1)?.init?.body)).audio, { id: '912345' })
    const [row] = await messageRows(id)
    assert.equal(row.mediaUrl, 'wa-media:912345')
    assert.equal(row.sendState, 'uncertain')
    const lookup = await (await status(104, id)).json()
    assert.equal(lookup.pending.id, row.id)
    assert.equal(lookup.message.sendState, 'uncertain')
    assert.equal((await request(104, 'new-key-while-uncertain', amr, 'voz.amr')).status, 409)
    assert.equal(metaCalls.length, before + 2)
    assert.equal((await savedStatus(104, id)).message.sendState, 'uncertain')
    metaFailure = undefined
  })

  await t.test('UazAPI usa o cliente de mídia e grava o identificador para o proxy', async () => {
    companyId = 2
    const sound = await request(102, 'uaz-audio', amr, 'voz.amr')
    assert.equal(sound.status, 200)
    assert.deepEqual(uazCalls[0], {
      url: 'https://provider.example.test/message/sendMedia',
      token: 'token-local-uaz',
      body: { number: phone, mediaUrl: `data:audio/amr;base64,${amr.toString('base64')}`, mediaType: 'audio' },
    })
    const [row] = await messageRows('uaz-audio')
    assert.equal(row.mediaUrl, 'wa-file:uaz:LOCAL-ABCD1234')
    assert.equal(row.externalId, 'LOCAL-ABCD1234')
    assert.equal(row.sendState, 'accepted')
    legacyUnavailable = true
    assert.equal((await request(102, 'uaz-doc', pdf, 'Contrato.pdf', { caption: 'Segue' })).status, 200)
    assert.deepEqual(uazCalls.at(-1), {
      url: 'https://provider.example.test/send/media',
      token: 'token-local-uaz',
      body: { number: phone, type: 'document', file: pdf.toString('base64'), text: 'Segue', docName: 'Contrato.pdf' },
    })
    assert.equal((await messageRows('uaz-doc'))[0].mediaUrl, 'wa-file:uaz:LOCAL-ABCD1234:Contrato.pdf')
    companyId = 1
  })

  await t.test('outra aba, outra ficha e outro atendente convergem na intenção do mesmo destinatário', async () => {
    const [uncertain] = await messageRows('meta-uncertain')
    const before = metaCalls.length
    const sameAttach = async (leadId: number, id: string, caption?: string) => request(
      leadId, id, amr, 'renomeado.amr', { caption },
    )
    assert.equal((await (await status(104)).json()).pending.id, uncertain.id)
    assert.equal((await (await status(106)).json()).pending.id, uncertain.id)
    assert.equal((await sameAttach(106, 'duplicate-lead')).status, 409)
    assert.equal((await sameAttach(104, 'second-tab')).status, 409)

    actorId = 'novo-atendente'
    const other = await (await status(106, 'meta-uncertain')).json()
    assert.equal(other.scope, '1:novo-atendente')
    assert.equal(other.message, undefined)
    assert.equal(other.pending.clientRequestId, null)
    assert.equal((await request(106, 'scope-antigo', amr, 'voz.amr', { scope: '1:user-a' })).status, 409)
    assert.equal((await sameAttach(106, 'same-number-new-user')).status, 409)
    assert.equal((await request(106, 'obsolete-action', amr, 'voz.amr', { action: 'confirm-not-received' })).status, 400)
    assert.equal((await messageRows('meta-uncertain'))[0].sendState, 'uncertain')
    assert.equal(metaCalls.length, before)
    actorId = 'user-a'
  })

  await t.test('pending e incerto barram novas chaves durante dez minutos, inclusive em outra ficha', async () => {
    let entered!: () => void
    let release!: () => void
    await db.insert(schema.whatsappMessages).values({
      companyId: 1, leadId: 106, phone: '5511999990004', channel: 'whatsapp', direction: 'inbound',
    })
    const waitForUpload = new Promise<void>(resolve => { entered = resolve })
    const waitForRelease = new Promise<void>(resolve => { release = resolve })
    const before = metaCalls.length
    onMetaUpload = async () => { entered(); await waitForRelease }
    metaFailure = () => new Response(null, { status: 503 })
    const first = request(104, 'concurrent-duplicate-1', jpeg, 'a.jpg', { caption: 'anexo' })
    try {
      await waitForUpload
      assert.equal((await savedStatus(106)).pending.sendState, 'pending')
      assert.equal((await request(106, 'concurrent-duplicate-2', jpeg, 'b.jpg', { caption: 'anexo' })).status, 409)
      assert.equal(metaCalls.length, before + 1)
    } finally {
      release()
      onMetaUpload = undefined
    }
    assert.equal((await first).status, 202)
    metaFailure = undefined
    assert.equal((await request(104, 'different-caption', jpeg, 'a.jpg', { caption: 'outra legenda' })).status, 200)
    const beforeRead = (await messageRows('concurrent-duplicate-1'))[0]
    assert.equal((await savedStatus(104, 'concurrent-duplicate-1')).message.sendState, 'uncertain')
    assert.deepEqual((await messageRows('concurrent-duplicate-1'))[0], beforeRead)
    assert.equal((await request(104, 'uncertain-new-key', jpeg, 'a.jpg', { caption: 'anexo' })).status, 409)
    await ageDispatch('concurrent-duplicate-1')
    assert.equal((await savedStatus(104, 'concurrent-duplicate-1')).message, undefined)
    assert.equal((await request(106, 'retry-expired', jpeg, 'a.jpg', { caption: 'anexo' })).status, 200)
    assert.equal((await messageRows('concurrent-duplicate-1'))[0].sendState, 'uncertain')
    assert.equal(metaCalls.length, before + 6)
  })

  await t.test('perda da resposta do PDF aceito, GET e nova chave por outra ficha não duplicam o envio', async () => {
    const before = metaCalls.length
    assert.equal((await request(104, 'pdf-lost-response', pdf, 'contrato.pdf')).status, 200)
    const [accepted] = await messageRows('pdf-lost-response')
    await ageIntent('pdf-lost-response', 601)
    await ageDispatch('pdf-lost-response', 595)
    await savedStatus(106)
    assert.equal((await savedStatus(104, 'pdf-lost-response')).message.sendState, 'accepted')
    const duplicate = await request(106, 'pdf-other-lead', pdf, 'renomeado.pdf')
    assert.equal(duplicate.status, 409)
    assert.match((await duplicate.json()).error, /mesmo anexo.*dez minutos/)
    assert.equal((await messageRows('pdf-other-lead')).length, 0)
    assert.equal(metaCalls.length, before + 2)
    await ageDispatch('pdf-lost-response', 600)
    assert.equal((await request(106, 'pdf-new-send', pdf, 'contrato.pdf')).status, 200)
    const [newSend] = await messageRows('pdf-new-send')
    assert.notEqual(newSend.id, accepted.id)
    assert.equal((await request(104, 'pdf-lost-response', pdf, 'contrato.pdf')).status, 200)
    assert.equal(metaCalls.length, before + 4)
  })

  await t.test('Meta usa histórico por telefone, aceita canal legado e ignora timestamps futuros', async () => {
    const legacyPhone = '5511999990005'
    await db.insert(schema.whatsappMessages).values({
      companyId: 1, phone: legacyPhone, channel: 'whatsapp', direction: 'inbound', createdAt: new Date(Date.now() + 60_000),
    })
    assert.equal((await request(105, 'future-window', jpeg, 'imagem.jpg')).status, 400)
    await db.insert(schema.whatsappMessages).values({ companyId: 1, phone: legacyPhone, channel: null, direction: 'inbound' })
    const before = metaCalls.length
    assert.equal((await request(105, 'legacy-window', jpeg, 'imagem.jpg')).status, 200)
    assert.equal(metaCalls.length, before + 2)

    await db.insert(schema.recoveryLeads).values({
      id: 113, companyId: 1, phone: '5511987654321', channel: 'whatsapp', eventType: 'atendimento',
    })
    await db.insert(schema.whatsappMessages).values({
      companyId: 1, leadId: 113, phone: '5511976543210', channel: 'whatsapp', direction: 'inbound',
    })
    assert.equal((await request(113, 'old-phone-does-not-open-window', jpeg, 'imagem.jpg')).status, 400)
    assert.equal(metaCalls.length, before + 2)
  })

  await t.test('opt-out bloqueia com conversa recente e é revisto antes do fallback', async () => {
    companyId = 2
    await ageDispatch('uaz-audio')
    const leadFilter = eq(schema.recoveryLeads.id, 102)
    const consent = (value: string) => db.update(schema.recoveryLeads).set({ whatsappConsentStatus: value }).where(leadFilter)
    await consent('opted_out')
    await db.insert(schema.whatsappMessages).values([
      { companyId: 2, leadId: 102, phone, channel: 'email', direction: 'inbound' },
      { companyId: 2, leadId: 102, phone, channel: null, direction: 'inbound' },
      { companyId: 2, leadId: 102, phone: '5511988880000', channel: 'whatsapp', direction: 'inbound' },
      { companyId: 2, leadId: 102, phone, channel: 'whatsapp', direction: 'inbound', createdAt: new Date(Date.now() + 60_000) },
      { companyId: 1, leadId: 101, phone, channel: 'whatsapp', direction: 'inbound' },
    ])
    const before = uazCalls.length
    assert.equal((await request(102, 'other-channel-optout', amr, 'voz.amr')).status, 502)
    assert.equal((await request(102, 'optout-forged-phone', pdf, 'manual.pdf', { recipient: '5511988880000' })).status, 409)
    assert.equal(uazCalls.length, before)
    assert.equal((await db.select().from(schema.sacAudioAssets)).length, 0)

    legacyUnavailable = true
    await consent('opted_in')
    let injectBeforeFallback = false
    onLegacyFailure = async () => { injectBeforeFallback = true }
    beforeLockedTransaction = async () => {
      if (!injectBeforeFallback) return
      injectBeforeFallback = false
      await consent('opted_out')
    }
    try {
      assert.equal((await request(102, 'fallback-optout', amr, 'voz.amr')).status, 502)
      assert.equal(uazCalls.length, before + 1)
    } finally {
      onLegacyFailure = undefined
      beforeLockedTransaction = undefined
      legacyUnavailable = false
    }
    await ageDispatch('fallback-optout')

    await db.insert(schema.whatsappMessages).values({ companyId: 2, leadId: 102, phone, channel: 'whatsapp', direction: 'inbound' })
    assert.equal((await request(102, 'recent-whatsapp-optout', amr, 'voz.amr')).status, 502)
    assert.equal(uazCalls.length, before + 1)
    await consent('opted_in')
    companyId = 1
  })

  await t.test('números internacionais com e sem DDI explícito recebem 422', async () => {
    companyId = 2
    const leadFilter = eq(schema.recoveryLeads.id, 108)
    await db.insert(schema.recoveryLeads).values({
      id: 108, companyId, phone: '+34612345678', channel: 'whatsapp', eventType: 'atendimento',
    })
    const before = uazCalls.length
    for (const [index, international] of ['+34612345678', '34612345678', '0034612345678', '+12025550142', '12025550142', '+5411933334444'].entries()) {
      await db.update(schema.recoveryLeads).set({ phone: international }).where(leadFilter)
      const id = 'foreign-' + index
      const invalid = await request(108, id, amr, 'voz.amr')
      assert.equal(invalid.status, 422, international)
      assert.equal((await invalid.json()).error, 'anexo só para números do Brasil por enquanto')
      assert.equal((await messageRows(id)).length, 0)
    }
    assert.equal((await request(102, 'foreign-from-composer', amr, 'voz.amr', { recipient: '+5411933334444' })).status, 422)
    assert.equal(uazCalls.length, before)
    companyId = 1
  })

  await t.test('Meta revalida opt-out depois do upload mesmo com inbound legado na janela', async () => {
    const leadFilter = eq(schema.recoveryLeads.id, 105)
    onMetaUpload = async () => { await db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_out' }).where(leadFilter) }
    const before = metaCalls.length
    assert.equal((await request(105, 'optout-during-meta-upload', jpeg, 'imagem.jpg', { caption: 'opt-out durante upload' })).status, 502)
    assert.equal(metaCalls.length, before + 1)
    onMetaUpload = undefined
    await db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_in' }).where(leadFilter)
  })

  await t.test('opt-out em outra ficha cobre zero de discagem e grafias de celular', async () => {
    companyId = 2
    const optOutLead = eq(schema.recoveryLeads.id, 112)
    await db.insert(schema.recoveryLeads).values({
      id: 112, companyId, phone: '0 (11) 9999-0001', channel: 'whatsapp',
      eventType: 'atendimento', whatsappConsentStatus: 'opted_out',
    })
    const before = uazCalls.length
    try {
      for (const [index, stored] of [
        '0 (11) 9999-0001', '0 21 (11) 9999-0001', '0 21 (11) 99999-0001',
        '055 (11) 99999-0001', '00551199990001', '11999990001', '+551199990001',
      ].entries()) {
        await db.update(schema.recoveryLeads).set({ phone: stored }).where(optOutLead)
        const blocked = await request(102, 'optout-equivalent-' + index, pdf, 'manual.pdf')
        assert.equal(blocked.status, 502, stored)
        assert.match((await blocked.json()).error, /Envio bloqueado/)
      }
      assert.equal(uazCalls.length, before)
    } finally {
      await db.delete(schema.recoveryLeads).where(optOutLead)
      companyId = 1
    }
  })

  await t.test('o número exibido vincula o POST, e a Meta revalida depois do upload', async () => {
    const leadFilter = eq(schema.recoveryLeads.id, 105)
    const displayed = '+55 (11) 99999-0005'
    await savedStatus(105)
    await db.update(schema.recoveryLeads).set({ phone: '5511999999999' }).where(leadFilter)
    const before = metaCalls.length
    try {
      const stale = await request(105, 'stale-recipient', pdf, 'contrato.pdf', { recipient: displayed })
      assert.equal(stale.status, 409)
      assert.match((await stale.json()).error, /número do contato mudou, reabra a conversa/)
      assert.equal((await request(105, 'missing-recipient', pdf, 'contrato.pdf', { recipient: null })).status, 400)
      assert.equal((await messageRows('stale-recipient')).length, 0)
      assert.equal(metaCalls.length, before)
      await db.update(schema.recoveryLeads).set({ phone: displayed }).where(leadFilter)
      onMetaUpload = async () => { await db.update(schema.recoveryLeads).set({ phone: '5511999999999' }).where(leadFilter) }
      assert.equal((await request(105, 'changed-during-upload', pdf, 'contrato.pdf')).status, 409)
      assert.equal(metaCalls.length, before + 1)
      assert.equal((await messageRows('changed-during-upload'))[0].sendState, 'failed')
    } finally {
      onMetaUpload = undefined
      await db.update(schema.recoveryLeads).set({ phone: displayed }).where(leadFilter)
    }
  })

  await t.test('celular nacional, celular com DDI e fixo preservam o destinatário e o opt-out', async () => {
    companyId = 2
    await db.insert(schema.recoveryLeads).values([
      { id: 109, companyId, phone: '5511933334444', channel: 'whatsapp', eventType: 'atendimento' },
      { id: 110, companyId, phone: '11933334444', channel: 'whatsapp', eventType: 'atendimento', whatsappConsentStatus: 'opted_out' },
      { id: 111, companyId, phone: '551133334444', channel: 'whatsapp', eventType: 'atendimento' },
    ])
    await db.insert(schema.whatsappMessages).values({ companyId, leadId: 111, phone: '551133334444', channel: 'whatsapp', direction: 'inbound' })
    const before = uazCalls.length
    assert.equal((await request(109, 'local-optout', pdf, 'arquivo.pdf', { recipient: '11933334444' })).status, 502)
    assert.equal((await request(109, 'fixed-mismatch', pdf, 'arquivo.pdf', { recipient: '551133334444' })).status, 409)
    assert.equal(uazCalls.length, before)
    assert.equal((await request(111, 'fixed-phone', pdf, 'arquivo.pdf')).status, 200)
    assert.equal(uazCalls.at(-1)?.body.number, '551133334444')
    await db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_in' }).where(eq(schema.recoveryLeads.id, 110))
    assert.equal((await request(110, 'br-local-phone', pdf, 'arquivo.pdf', { recipient: '5511933334444' })).status, 200)
    assert.equal(uazCalls.at(-1)?.body.number, '5511933334444')
    assert.equal((await request(109, 'br-canonical-phone', pdf, 'arquivo.pdf')).status, 409)
    companyId = 1
  })

  await t.test('SQL de disparo confere telefone, opt-out e intenção no mesmo snapshot', async () => {
    const leadFilter = eq(schema.recoveryLeads.id, 105)
    const displayed = '+55 (11) 99999-0005'
    const before = metaCalls.length
    let reads = 0
    try {
      beforeDispatchQuery = async query => {
        reads++
        assert.match(query, /"recovery_leads"\."id" =/)
        assert.match(query, /"recovery_leads"\."company_id" =/)
        assert.match(query, /regexp_replace\("recovery_leads"\."phone"/)
        assert.match(query, /"whatsapp_messages"\."send_state" =/)
        assert.match(query, /whatsapp_consent_status = 'opted_out'/)
        await db.update(schema.recoveryLeads).set({ phone: '5511999999999' }).where(leadFilter)
      }
      assert.equal((await request(105, 'phone-changed-at-dispatch', jpeg, 'foto.jpg', { caption: 'corrida' })).status, 409)
      assert.equal(reads, 1)
      assert.equal(metaCalls.length, before + 1)

      await db.update(schema.recoveryLeads).set({ phone: displayed }).where(leadFilter)
      beforeDispatchQuery = async () => {
        const [intention] = await messageRows('intention-changed-at-dispatch')
        await db.update(schema.whatsappMessages).set({ sendState: 'failed' }).where(eq(schema.whatsappMessages.id, intention.id))
      }
      assert.equal((await request(105, 'intention-changed-at-dispatch', jpeg, 'foto.jpg', { caption: 'corrida de intenção' })).status, 409)
      assert.equal(metaCalls.length, before + 2)
    } finally {
      beforeDispatchQuery = undefined
      await db.update(schema.recoveryLeads).set({ phone: displayed }).where(leadFilter)
    }
  })

  await t.test('opt-out gravado depois da reserva é revisto antes do POST ao provedor', async () => {
    const leadFilter = eq(schema.recoveryLeads.id, 105)
    const before = metaCalls.length
    try {
      afterDispatchClaim = async () => {
        await db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_out' }).where(leadFilter)
      }
      const response = await request(105, 'optout-after-claim', jpeg, 'foto.jpg', { caption: 'corrida de opt-out final' })
      assert.equal(response.status, 502)
      assert.match((await response.json()).error, /não receber|bloqueado/i)
      assert.equal(metaCalls.length, before + 1, 'só o upload ocorreu; o POST /messages não saiu')
    } finally {
      afterDispatchClaim = undefined
      await db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_in' }).where(leadFilter)
    }
  })

  await t.test('opt-out iniciado depois da conferência final espera o POST já linearizado', async () => {
    const leadFilter = eq(schema.recoveryLeads.id, 105)
    const before = metaCalls.length
    let optOutWrite: Promise<unknown> | undefined
    let optOutFinished = false
    try {
      onMetaSend = async () => {
        optOutWrite = db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_out' }).where(leadFilter)
        void optOutWrite.then(() => { optOutFinished = true })
        await Promise.resolve()
        assert.equal(optOutFinished, false, 'a gravação aguarda a trava que cobre o POST')
      }
      const response = await request(105, 'optout-after-final-lock', jpeg, 'foto.jpg', { caption: 'ordem total' })
      assert.equal(response.status, 200)
      await optOutWrite
      assert.equal(optOutFinished, true)
      assert.equal(metaCalls.length, before + 2, 'upload e POST ocorreram antes da confirmação do opt-out')
    } finally {
      onMetaSend = undefined
      await optOutWrite?.catch(() => {})
      await db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_in' }).where(leadFilter)
    }
  })

  await t.test('webhook da base aplica recibos de duas contas no mesmo lote assinado', async () => {
    await db.insert(schema.messageJobs).values([
      { id: 1, leadId: 101, externalWamid: 'wamid.shared', scheduledFor: new Date() },
      { id: 2, leadId: 102, externalWamid: 'wamid.other', scheduledFor: new Date() },
    ])
    assert.equal((await providerStatus('wamid.shared', 'wrong-secret', '654321')).status, 401)
    const receipts = () => db.select().from(schema.messageJobs).orderBy(schema.messageJobs.id)
    assert.deepEqual((await receipts()).map(job => job.deliveryStatus), [null, null])
    assert.equal((await providerStatus('wamid.shared', 'test-signing-key', '654321')).status, 200)
    assert.deepEqual((await receipts()).map(job => job.deliveryStatus), ['delivered', 'read'])
  })

  await t.test('a atualização após envio segue a empresa da intenção se a ficha mudar durante o transporte', async () => {
    const leadFilter = eq(schema.recoveryLeads.id, 105)
    const untouched = new Date(0)
    try {
      await db.update(schema.recoveryLeads).set({ updatedAt: untouched, lastActionAt: untouched, firstContactAt: null }).where(leadFilter)
      afterLockedTransaction = async () => { await db.update(schema.recoveryLeads).set({ companyId: 2 }).where(leadFilter) }
      assert.equal((await request(105, 'tenant-changed-after-send', jpeg, 'foto.jpg', { caption: 'outro envio' })).status, 200)
      const [lead] = await db.select().from(schema.recoveryLeads).where(leadFilter)
      assert.deepEqual([lead.companyId, lead.firstContactAt, lead.updatedAt, lead.lastActionAt], [2, null, untouched, untouched])
    } finally {
      afterLockedTransaction = undefined
      await db.update(schema.recoveryLeads).set({ companyId: 1 }).where(leadFilter)
    }
  })

  await t.test('408, queda da conexão e respostas inválidas da Meta não confirmam nem liberam reenvio', async () => {
    const cases = [
      () => new Response(null, { status: 408 }),
      () => { throw new DOMException('mock timeout', 'TimeoutError') },
      () => Response.json({ messages: [{ id: 7 }] }),
      () => Response.json({ messages: [{ id: '  ' }] }),
      () => Response.json({ messages: [{ id: 'wamid.contraditorio' }], statusCode: 500 }),
      () => Response.json({ messages: [{ id: 'wamid.contraditorio', code: 400 }] }),
      () => Response.json({ messages: [{ id: 'wamid.contraditorio' }], result: [{ errors: [] }] }),
      () => Response.json({ messages: [{ id: 'wamid.contraditorio' }], status: 'rejected' }),
      () => Response.json({ messages: { 0: { id: 'not-an-array' } } }),
      () => new Response('incompleto{'),
      () => Response.json({ error: { message: 'Falha' }, messages: [{ id: 'wamid.contraditorio', message_status: 'failed' }] }),
      () => Response.json({ error: null, messages: [{ id: 'wamid.contraditorio' }] }),
      () => Response.json({ messages: [{ id: 'wamid.contraditorio', message_status: 'failed' }] }),
      () => Response.json({ messages: [{ id: 'wamid.held', message_status: 'held_for_quality_assessment' }] }),
      () => Response.json({ messages: [{ id: 'wamid.unknown', message_status: 'unknown' }] }),
      () => Response.json({ messages: [{ id: 'wamid.unknown' }], status: 'unknown' }),
      () => Response.json({ messages: [{ id: 'wamid.unsent' }], sent: false }),
      () => Response.json({ messages: [{ id: 'wamid.unsent-result' }], result: false }),
      () => Response.json({ messages: [{ id: 'wamid.failed-flag' }], failed: true }),
      () => Response.json({ messages: [{ id: 'error' }] }),
      () => Response.json({ messages: [{ id: 'wamid.mismatch' }], contacts: [{ input: phone, wa_id: '5511999990009' }] }),
      () => Response.json({ messages: [{ id: 'wamid.mismatch', recipient_id: '5511999990009' }] }),
      () => Response.json({ messages: [{ id: 'wamid.contraditorio' }] }, { status: 400 }),
    ]
    for (const [ix, failure] of cases.entries()) {
      metaFailure = failure
      const id = 'ambiguous-meta-' + ix
      const before = metaCalls.length
      assert.equal((await request(101, id, jpeg, 'imagem.jpg')).status, 202)
      const record = (await messageRows(id))[0]
      assert.equal(record.sendState, 'uncertain')
      assert.equal(record.externalId, null)
      assert.equal((await request(101, id, jpeg, 'imagem.jpg')).status, 202)
      assert.equal(metaCalls.length, before + 2)
      await ageDispatch(id)
    }
    metaFailure = () => new Response(null, { status: 400 })
    const declined = await request(101, 'meta-http400', jpeg, 'imagem.jpg')
    assert.equal(declined.status, 202)
    assert.equal((await declined.json()).message.sendState, 'uncertain')
    metaFailure = undefined
    const count = metaCalls.length
    assert.equal((await request(101, 'meta-http400', jpeg, 'imagem.jpg')).status, 202)
    assert.equal((await request(101, 'after-http400', jpeg, 'imagem.jpg')).status, 409)
    assert.equal(metaCalls.length, count)
    await ageDispatch('meta-http400')
    assert.equal((await request(101, 'after-http400', jpeg, 'imagem.jpg')).status, 200)
  })

  await t.test('Meta aceita confirmação explícita e envia PDF com catálogo em objetos comprimidos', async () => {
    metaFailure = () => Response.json({
      messaging_product: 'whatsapp', contacts: [{ input: phone, wa_id: phone }],
      messages: [{ id: 'identificador-meta-local', message_status: 'accepted' }],
    }, { status: 201 })
    try {
      const response = await request(101, 'pdf-compressed-meta', compressedPdf, 'arquivo.pdf')
      assert.equal(response.status, 200)
      assert.equal((await response.json()).message.sendState, 'accepted')
      const upload = metaCalls.at(-2)?.init?.body
      assert.ok(upload instanceof FormData)
      const sent = upload.get('file')
      assert.ok(sent instanceof File)
      assert.deepEqual(Buffer.from(await sent.arrayBuffer()), compressedPdf)
    } finally {
      metaFailure = undefined
    }
  })

  await t.test('UazAPI exige messageid do envelope e mantém 408 incerto sem fallback', async () => {
    companyId = 2
    for (const [id, reply] of [
      ['generic-id', () => Response.json({ id: 'GENERIC-1234' })],
      ['wrong-shape', () => Response.json({ key: { id: 'GENERIC-1234' }, message: { messageid: 12345 } })],
      ['status-code-error', () => Response.json({ messageid: 'LOCAL-ABCD1234', statusCode: 500 })],
      ['null-errors', () => Response.json({ messageid: 'LOCAL-ABCD1234', errors: null })],
      ['nested-status', () => Response.json({ message: { messageid: 'LOCAL-ABCD1234', status: 500 } })],
      ['invalid-second-id', () => Response.json({ messageid: 'LOCAL-ABCD1234', message: { messageid: 500 } })],
      ['provider-error', () => Response.json({ messageid: 'LOCAL-ABCD1234', success: false })],
      ['nested-error', () => Response.json({ message: { messageid: 'LOCAL-ABCD1234', error: 'Falhou' } })],
      ['error-message', () => Response.json({ messageid: 'LOCAL-ABCD1234', message: 'Unable to send' })],
      ['sent-false', () => Response.json({ messageid: 'LOCAL-ABCD1234', sent: false })],
      ['status-unknown', () => Response.json({ message: { messageid: 'LOCAL-ABCD1234', status: 'unknown' } })],
      ['status-held', () => Response.json({ message: { messageid: 'LOCAL-ABCD1234', message_status: 'held_for_quality_assessment' } })],
      ['recipient-mismatch', () => Response.json({ message: { messageid: 'LOCAL-ABCD1234', chatid: '5511999990009@s.whatsapp.net' } })],
      ['unknown-field', () => Response.json({ messageid: 'LOCAL-ABCD1234', unexpected: true })],
      ['result-id-on-405', () => Response.json({ error: 'Method Not Allowed', result: { id: 'LOCAL-ABCD1234' } }, { status: 405 })],
      ['empty-result-on-405', () => Response.json({ error: 'Method Not Allowed', result: null }, { status: 405 })],
      ['ambiguous-body-405', () => new Response('Maybe sent', { status: 405 })],
      ['ambiguous-json-405', () => Response.json({}, { status: 405 })],
      ['ambiguous-result-2xx', () => Response.json({ result: { id: 'LOCAL-ABCD1234' } })],
      ['empty-2xx', () => new Response(null, { status: 204 })],
      ['connection-dropped', () => { throw Object.assign(new Error('mock'), { code: 'ECONNRESET', syscall: 'read' }) }],
      ['status-failed', () => Response.json({ message: { messageid: 'LOCAL-ABCD1234', status: 'failed' } })],
      ['different-ids', () => Response.json({ messageid: 'LOCAL-ABCD1234', message: { messageid: 'LOCAL-DCBA4321' } })],
      ['ambiguous-generic-404', () => Response.json({ id: 'GENERIC-1234' }, { status: 404 })],
      ['contradictory-405', () => Response.json({ messageid: 'LOCAL-ABCD1234' }, { status: 405 })],
      ['timeout-uazapi', () => new Response(null, { status: 408 })],
    ] as const) {
      uazResponse = reply
      const before = uazCalls.length
      assert.equal((await request(102, id, amr, 'voz.amr')).status, 202)
      assert.equal((await request(102, id, amr, 'voz.amr')).status, 202)
      const [row] = await messageRows(id)
      assert.equal(row.externalId, null)
      assert.equal(row.mediaUrl, null)
      assert.equal(row.sendState, 'uncertain')
      assert.equal(uazCalls.length, before + 1)
      await ageDispatch(id)
    }
    legacyUnavailable = true
    uazResponse = () => Response.json({ message: { messageid: 'LOCAL-FALL1234', status: 'failed_to_send' } })
    const before = uazCalls.length
    const fallback = await request(102, 'fallback-contraditorio', amr, 'voz.amr')
    assert.equal(fallback.status, 202)
    assert.equal((await fallback.json()).message.sendState, 'uncertain')
    assert.equal(uazCalls.length, before + 2)
    await ageDispatch('fallback-contraditorio')
    legacyUnavailable = false
    uazResponse = () => Response.json({ messageid: 'LOCAL-FLAT1234' })
    assert.equal((await request(102, 'top-level-messageid', amr, 'voz.amr')).status, 200)
    uazResponse = undefined
    companyId = 1
  })

  await t.test('fallback UazAPI após recusa inequívoca ou falha de conexão anterior ao POST', async () => {
    companyId = 2
    const before = uazCalls.length
    try {
      legacyUnavailable = true
      let ageBeforeFallback = false
      onLegacyFailure = async () => { ageBeforeFallback = true }
      afterLockedTransaction = async () => {
        if (!ageBeforeFallback) return
        ageBeforeFallback = false
        await ageDispatch('fallback-last-dispatch', 595)
      }
      assert.equal((await request(102, 'fallback-last-dispatch', pdf, 'manual.pdf', { caption: 'último disparo' })).status, 200)
      const [sent] = await messageRows('fallback-last-dispatch')
      const [audit] = await db.select().from(schema.sacAuditEvents)
        .where(eq(schema.sacAuditEvents.referenceId, String(sent.id)))
      const payload = audit.payload as { lastDispatchAt: number }
      assert.ok(payload.lastDispatchAt >= Date.now() / 1000 - 10)
      await ageIntent('fallback-last-dispatch')
      assert.equal((await request(102, 'fallback-window-duplicate', pdf, 'manual.pdf', { caption: 'último disparo' })).status, 409)
      assert.equal(uazCalls.length, before + 2)
      legacyUnavailable = false
      onLegacyFailure = undefined
      afterLockedTransaction = undefined

      uazResponse = url => {
        if (url.endsWith('/message/sendMedia')) {
          throw Object.assign(new Error('TCP recusou a conexão'), { code: 'ECONNREFUSED', syscall: 'connect' })
        }
        return Response.json({ messageid: 'LOCAL-CONNECT1234', sent: true, status: 'sent', number: phone })
      }
      assert.equal((await request(102, 'fallback-connect-refused', pdf, 'manual.pdf', { caption: 'sem conexão' })).status, 200)
      assert.deepEqual(uazCalls.slice(before + 2).map(call => call.url.split('/').slice(-2).join('/')), ['message/sendMedia', 'send/media'])
    } finally {
      legacyUnavailable = false
      onLegacyFailure = undefined
      afterLockedTransaction = undefined
      uazResponse = undefined
      companyId = 1
    }
  })

  await t.test('uma requisição no teto de 3 MiB entrega todos os bytes e não grava áudio de IA', async () => {
    companyId = 2
    let document = createPdf(ATTACHMENT_MAX_BYTES - pdf.length)
    document = createPdf(ATTACHMENT_MAX_BYTES - pdf.length - (document.length - ATTACHMENT_MAX_BYTES))
    assert.equal(document.length, ATTACHMENT_MAX_BYTES)
    const before = uazCalls.length
    const result = await request(102, 'documento-no-teto', document, 'manual.pdf')
    assert.equal(result.status, 200)
    assert.equal(uazCalls.length, before + 1)
    assert.deepEqual(Buffer.from(String(uazCalls.at(-1)?.body.mediaUrl).split(',')[1], 'base64'), document)
    assert.equal((await db.select().from(schema.sacAudioAssets)).length, 0)
    companyId = 1
  })

  await t.test('pending vencido pelo timeout bloqueia até dez minutos e a consulta não grava', async () => {
    const [row] = await messageRows('meta-uncertain')
    await db.update(schema.whatsappMessages).set({ leadId: null, sendState: 'pending', createdAt: new Date(Date.now() - 301_000) })
      .where(eq(schema.whatsappMessages.id, row.id))
    assert.equal((await (await status(106)).json()).pending.sendState, 'uncertain')
    const before = metaCalls.length
    assert.equal((await request(106, 'aged-pending', amr, 'voz.amr')).status, 409)
    assert.equal(metaCalls.length, before)
    assert.equal((await messageRows('meta-uncertain'))[0].sendState, 'pending')
    await ageDispatch('meta-uncertain')
    assert.equal((await savedStatus(106)).pending, undefined)
    assert.equal((await request(106, 'expired-pending', amr, 'voz.amr')).status, 200)
    assert.equal((await messageRows('meta-uncertain'))[0].sendState, 'pending')
  })

  await t.test('janela de anúncio Meta (72h) permite anexo além das 24h padrão', async () => {
    // Lead 109 tem trackingSource 'meta_ads' (vira anúncio em normalizeOrigin/getMetaWindowInfo).
    // Mesmo inbound de 25h atrás — que fecharia a janela padrão de 24h, como no teste da linha
    // 457 com o lead 101/102 — a janela de anúncio (72h) segue aberta e o anexo deve transportar.
    await db.insert(schema.whatsappMessages).values({
      companyId: 1, leadId: 109, phone: '5511999990009', channel: 'whatsapp', direction: 'inbound',
      createdAt: new Date(Date.now() - 25 * 60 ** 2 * 1000),
    })
    const before = metaCalls.length
    const opened = await request(109, 'ad-window-open', jpeg, 'imagem.jpg')
    assert.ok([200, 202].includes(opened.status))
    assert.equal(metaCalls.length, before + 2)
    assert.equal((await messageRows('ad-window-open'))[0].sendState, 'accepted')
  })
})
