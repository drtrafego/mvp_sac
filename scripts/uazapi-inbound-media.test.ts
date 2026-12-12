// Mídia recebida pelo provedor UazAPI (WhatsApp não oficial): marcador gravado pelo webhook
// e rota autenticada /api/inbox/messages/[id]/media. Sem banco real e sem rede real:
// o db e o fetch são simulados, e nenhum token de instância verdadeiro entra aqui.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { extractUazapi, extractUazapiLegacy, extractUazapiV2 } from '../src/lib/whatsapp/uazapi-webhook'
import {
  contentTypeFor,
  fileMediaId,
  fileMediaMarker,
  fileMediaName,
  inboundFileUrl,
  isFileMediaMarker,
  isUazapiFileMarker,
  isValidUazapiMessageId,
  uazapiFileId,
  uazapiFileMarker,
  uazapiFileName,
} from '../src/lib/whatsapp/inbound-media'
import {
  isBlockedAddress,
  isUazapiFileUrlForBase,
  parseUazapiBaseUrl,
  parseUazapiDownloadResult,
  uazapiDownloadEndpoint,
} from '../src/lib/whatsapp/uazapi-media'

const LONE_SURROGATE = String.fromCharCode(0xd800)
const BIDI_RLO = String.fromCharCode(0x202e)

// ─── Extração do webhook (V2 e legado) ────────────────────────────────────────

function v2(message: Record<string, unknown>) {
  return {
    EventType: 'messages',
    owner: '5511999999999',
    token: 'TOKEN_DE_TESTE_NAO_REAL',
    message: {
      id: '5511999999999:3EB0AAA111',
      messageid: '3EB0AAA111',
      chatid: '5511888888888@s.whatsapp.net',
      senderName: 'Maria',
      fromMe: false,
      isGroup: false,
      ...message,
    },
  }
}

test('V2: imagem com legenda grava tipo, legenda e marcador wa-file:uaz', () => {
  const parsed = extractUazapi(v2({ messageType: 'ImageMessage', mediaType: 'image', text: 'Olha isso', content: { URL: 'https://mmg.whatsapp.net/x.enc', mimetype: 'image/jpeg' } }))
  assert.ok(parsed)
  assert.equal(parsed.messageType, 'image')
  assert.equal(parsed.content, 'Olha isso')
  assert.equal(parsed.mediaUrl, 'wa-file:uaz:3EB0AAA111')
  assert.equal(parsed.externalId, '3EB0AAA111')
  assert.equal(parsed.provider, 'uazapi')
  assert.equal(JSON.stringify(parsed).includes('mmg.whatsapp.net'), false, 'a URL .enc do payload nunca é gravada')
})

test('V2: imagem sem legenda (o caso real da Carol) grava marcador e content nulo', () => {
  const parsed = extractUazapi(v2({ messageType: 'ImageMessage', text: '' }))
  assert.ok(parsed)
  assert.deepEqual([parsed.messageType, parsed.content, parsed.mediaUrl], ['image', null, 'wa-file:uaz:3EB0AAA111'])
})

test('V2: figurinha vira sticker (antes virava image), vídeo, documento e áudio', () => {
  const kind = (patch: Record<string, unknown>) => extractUazapi(v2(patch))
  assert.equal(kind({ messageType: 'StickerMessage' })?.messageType, 'sticker')
  assert.equal(kind({ messageType: 'StickerMessage' })?.mediaUrl, 'wa-file:uaz:3EB0AAA111')
  assert.equal(kind({ messageType: 'VideoMessage', text: 'treino' })?.messageType, 'video')
  assert.equal(kind({ messageType: 'VideoMessage', text: 'treino' })?.content, 'treino')
  assert.equal(kind({ messageType: 'DocumentMessage' })?.messageType, 'document')
  assert.equal(kind({ messageType: 'DocumentWithCaptionMessage', text: 'segue' })?.messageType, 'document')
  assert.equal(kind({ messageType: 'AudioMessage' })?.messageType, 'audio')
  assert.equal(kind({ messageType: 'AudioMessage' })?.mediaUrl, 'wa-file:uaz:3EB0AAA111')
  assert.equal(kind({ messageType: 'PttMessage' })?.messageType, 'audio')
})

test('V2: sem messageType, mediaType decide (image, ptt, document, sticker)', () => {
  assert.equal(extractUazapi(v2({ mediaType: 'image' }))?.messageType, 'image')
  assert.equal(extractUazapi(v2({ mediaType: 'ptt' }))?.messageType, 'audio')
  assert.equal(extractUazapi(v2({ mediaType: 'document' }))?.messageType, 'document')
  assert.equal(extractUazapi(v2({ mediaType: 'sticker' }))?.messageType, 'sticker')
})

test('V2: mediaType só vale quando messageType vem vazio ou desconhecido; texto nunca é reclassificado', () => {
  for (const messageType of ['ExtendedTextMessage', 'Conversation', 'TextMessage', 'ButtonsResponseMessage']) {
    for (const mediaType of ['image', 'document', 'video', 'audio', 'sticker', 'ptt']) {
      const parsed = extractUazapi(v2({ messageType, mediaType, text: 'veja https://exemplo.com' }))
      assert.deepEqual([parsed?.messageType, parsed?.mediaUrl, parsed?.content], ['text', null, 'veja https://exemplo.com'], `${messageType}+${mediaType}`)
    }
  }
  // tipo de texto sem texto continua ignorado (base), mesmo com mediaType de mídia
  assert.equal(extractUazapi(v2({ messageType: 'ExtendedTextMessage', mediaType: 'image', text: '' })), null)
  // mediaType de reação em texto não derruba a mensagem (a base só olhava messageType)
  assert.equal(extractUazapi(v2({ messageType: 'Conversation', mediaType: 'reaction', text: 'oi' }))?.messageType, 'text')
  // vazio ou desconhecido: mediaType decide
  assert.equal(extractUazapi(v2({ messageType: '', mediaType: 'image', text: '' }))?.messageType, 'image')
  assert.equal(extractUazapi(v2({ messageType: 'media', mediaType: 'document', text: '' }))?.messageType, 'document')
  assert.equal(extractUazapi(v2({ messageType: 'AlgumTipoNovo', mediaType: 'ptt', text: '' }))?.messageType, 'audio')
  // mídia de verdade continua pelo messageType, e mediaType de reação em mídia segue ignorando
  assert.equal(extractUazapi(v2({ messageType: 'ImageMessage', mediaType: 'document' }))?.messageType, 'image')
  assert.equal(extractUazapi(v2({ messageType: 'ImageMessage', mediaType: 'reaction' })), null)
})

test('V2: documento guarda o nome do arquivo (content objeto ou JSON em texto), saneado', () => {
  const doc = extractUazapi(v2({ messageType: 'DocumentMessage', content: { fileName: 'Contrato final.pdf', mimetype: 'application/pdf' } }))
  assert.equal(doc?.mediaUrl, 'wa-file:uaz:3EB0AAA111:Contrato%20final.pdf')
  assert.equal(uazapiFileName(doc?.mediaUrl), 'Contrato final.pdf')
  const asJson = extractUazapi(v2({ messageType: 'DocumentMessage', content: JSON.stringify({ fileName: 'Planilha.xlsx' }) }))
  assert.equal(uazapiFileName(asJson?.mediaUrl), 'Planilha.xlsx')
  // imagem não carrega nome
  assert.equal(extractUazapi(v2({ messageType: 'ImageMessage', content: { fileName: 'x.jpg' } }))?.mediaUrl, 'wa-file:uaz:3EB0AAA111')
})

test('V2: legenda só em content.caption é aproveitada; text continua mandando', () => {
  assert.equal(extractUazapi(v2({ messageType: 'ImageMessage', content: { caption: 'só aqui' } }))?.content, 'só aqui')
  assert.equal(extractUazapi(v2({ messageType: 'ImageMessage', text: 'principal', content: { caption: 'outra' } }))?.content, 'principal')
  assert.equal(extractUazapi(v2({ messageType: 'ImageMessage', content: { caption: { text: 'objeto' } } }))?.content, null)
})

test('V2: id com ":" (owner:id) vai codificado e volta igual', () => {
  const parsed = extractUazapi(v2({ messageType: 'ImageMessage', messageid: '5511999999999:3EB0AAA111' }))
  assert.equal(parsed?.mediaUrl, 'wa-file:uaz:5511999999999%3A3EB0AAA111')
  assert.equal(uazapiFileId(parsed?.mediaUrl), '5511999999999:3EB0AAA111')
  // sem messageid cai para id
  const noMessageId = extractUazapi(v2({ messageType: 'ImageMessage', messageid: undefined, id: '5511999999999:ZZZ999' }))
  assert.equal(uazapiFileId(noMessageId?.mediaUrl), '5511999999999:ZZZ999')
})

test('V2: payload hostil: id perigoso não vira marcador, mas a mensagem e o tipo são gravados', () => {
  const hostile = ['../../etc/passwd', 'a b', 'A\r\nSet-Cookie: x', 'x'.repeat(200), 'ab', '<script>', 'id/with/slash', 'id%00', '-startsdash', 'id\u0000nul']
  for (const messageid of hostile) {
    const parsed = extractUazapi(v2({ messageType: 'ImageMessage', messageid, text: 'legenda' }))
    assert.ok(parsed, messageid)
    assert.equal(parsed.messageType, 'image', messageid)
    assert.equal(parsed.content, 'legenda', messageid)
    assert.equal(parsed.mediaUrl, null, `id recusado: ${JSON.stringify(messageid)}`)
  }
  assert.equal(extractUazapi(v2({ messageType: 'ImageMessage', messageid: 12345 as unknown as string, id: undefined }))?.mediaUrl, null)
  assert.equal(extractUazapi(v2({ messageType: 'ImageMessage', messageid: undefined, id: undefined }))?.mediaUrl, null)
})

test('V2: filename hostil (CRLF, surrogate solto, bidi, caminho) não quebra e sai saneado', () => {
  const parsed = extractUazapi(v2({
    messageType: 'DocumentMessage',
    content: { fileName: `..\\..\\rel\r\n${LONE_SURROGATE}atorio${BIDI_RLO}fdp.pdf` },
  }))
  assert.ok(parsed)
  assert.equal(parsed.messageType, 'document')
  const marker = String(parsed.mediaUrl)
  assert.match(marker, /^wa-file:uaz:3EB0AAA111:[A-Za-z0-9%._~!*'()-]+$/, 'marcador só tem caracteres seguros')
  assert.doesNotMatch(marker, /%0D|%0A|%E2%80%AE/i)
  const name = uazapiFileName(marker)
  assert.ok(name)
  assert.doesNotMatch(name, /[\r\n\\/]/)
  assert.equal(name.includes(BIDI_RLO), false)
  assert.equal(name.startsWith('.'), false)
  assert.doesNotThrow(() => extractUazapi(v2({ messageType: 'DocumentMessage', content: { fileName: LONE_SURROGATE.repeat(5) } })))
  assert.doesNotThrow(() => extractUazapi(v2({ messageType: 'ImageMessage', text: `a${LONE_SURROGATE}`, content: { caption: `b${LONE_SURROGATE}` } })))
  // filename gigante: marcador continua de tamanho limitado
  const huge = extractUazapi(v2({ messageType: 'DocumentMessage', content: { fileName: 'ç'.repeat(5000) + '.pdf' } }))
  assert.ok(String(huge?.mediaUrl).length < 3000)
})

test('V2: o que já era ignorado continua ignorado (fromMe, API, grupo, canal, reação, protocolo, outros eventos)', () => {
  const patch = (p: Record<string, unknown>) => extractUazapi(v2({ messageType: 'ImageMessage', ...p }))
  assert.equal(patch({ fromMe: true }), null)
  assert.equal(patch({ wasSentByApi: true }), null)
  assert.equal(patch({ isGroup: true, chatid: '120363@g.us' }), null)
  assert.equal(patch({ chatid: '120363@newsletter' })?.phone ?? null, null)
  assert.equal(patch({ messageType: 'ReactionMessage', mediaType: 'image' }), null, 'reação com mediaType image segue ignorada')
  assert.equal(patch({ messageType: 'ProtocolMessage' }), null)
  assert.equal(patch({ mediaType: 'revoked', messageType: 'ImageMessage' }), null)
  assert.equal(extractUazapi({ ...v2({ messageType: 'ImageMessage' }), EventType: 'connection' }), null)
})

test('V2: texto continua igual (sem marcador) e tipo sem texto e sem mídia segue ignorado', () => {
  const text = extractUazapi(v2({ messageType: 'Conversation', text: 'Olá' }))
  assert.deepEqual([text?.messageType, text?.content, text?.mediaUrl], ['text', 'Olá', null])
  assert.equal(extractUazapi(v2({ messageType: 'Conversation', text: '' })), null)
  assert.equal(extractUazapi(v2({ messageType: 'LocationMessage', text: '' })), null)
})

test('V2: dedup, telefone, nome, referral de lead e token seguem iguais', () => {
  const parsed = extractUazapiV2(v2({ messageType: 'ImageMessage' }))
  assert.equal(parsed?.externalId, '3EB0AAA111')
  assert.equal(parsed?.phone, '5511888888888')
  assert.equal(parsed?.name, 'Maria')
  assert.equal(parsed?.instanceToken, 'TOKEN_DE_TESTE_NAO_REAL')
  assert.equal(parsed?.optOutRequested, false)
})

function legacy(messageType: string, message: Record<string, unknown>, key: Record<string, unknown> = {}) {
  return {
    instanceToken: 'OLD_TOKEN_DE_TESTE',
    data: { key: { remoteJid: '5511977777777@s.whatsapp.net', fromMe: false, id: 'K1ABC', ...key }, pushName: 'João', messageType, message },
  }
}

test('legado: imagem, figurinha, vídeo, documento (também embrulhado) e áudio', () => {
  const image = extractUazapiLegacy(legacy('imageMessage', { imageMessage: { caption: 'foto' } }))
  assert.deepEqual([image?.messageType, image?.content, image?.mediaUrl], ['image', 'foto', 'wa-file:uaz:K1ABC'])
  const sticker = extractUazapiLegacy(legacy('stickerMessage', { stickerMessage: {} }))
  assert.deepEqual([sticker?.messageType, sticker?.content, sticker?.mediaUrl], ['sticker', null, 'wa-file:uaz:K1ABC'])
  const video = extractUazapiLegacy(legacy('videoMessage', { videoMessage: { caption: 'v' } }))
  assert.deepEqual([video?.messageType, video?.content], ['video', 'v'])
  const doc = extractUazapiLegacy(legacy('documentMessage', { documentMessage: { fileName: 'a b.pdf', caption: 'doc' } }))
  assert.deepEqual([doc?.messageType, doc?.content, doc?.mediaUrl], ['document', 'doc', 'wa-file:uaz:K1ABC:a%20b.pdf'])
  const wrapped = extractUazapiLegacy(legacy('documentWithCaptionMessage', { documentWithCaptionMessage: { message: { documentMessage: { fileName: 'c.pdf', caption: 'x' } } } }))
  assert.deepEqual([wrapped?.messageType, wrapped?.content, wrapped?.mediaUrl], ['document', 'x', 'wa-file:uaz:K1ABC:c.pdf'])
  const audio = extractUazapiLegacy(legacy('audioMessage', { audioMessage: {} }))
  assert.deepEqual([audio?.messageType, audio?.mediaUrl], ['audio', 'wa-file:uaz:K1ABC'])
})

test('legado: texto, fromMe e tipo desconhecido continuam como eram; nomes de protótipo não viram tipo', () => {
  const text = extractUazapiLegacy(legacy('conversation', { conversation: 'oi' }))
  assert.deepEqual([text?.messageType, text?.content, text?.mediaUrl], ['text', 'oi', null])
  assert.equal(extractUazapiLegacy(legacy('imageMessage', {}, { fromMe: true })), null)
  const unknown = extractUazapiLegacy(legacy('orderMessage', {}))
  assert.deepEqual([unknown?.messageType, unknown?.content, unknown?.mediaUrl], ['text', null, null])
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const parsed = extractUazapiLegacy(legacy(name, {}))
    assert.deepEqual([parsed?.messageType, parsed?.mediaUrl], ['text', null], name)
  }
  assert.equal(extractUazapiLegacy(legacy('imageMessage', { imageMessage: {} }, { id: '../x' }))?.mediaUrl, null)
})

// ─── Marcador ────────────────────────────────────────────────────────────────

test('marcador wa-file:uaz: nunca vira id da Meta nem o contrário', () => {
  const marker = uazapiFileMarker('3EB0AAA111')
  assert.equal(marker, 'wa-file:uaz:3EB0AAA111')
  assert.equal(isFileMediaMarker(marker), true, 'a bolha trata como marcador interno (nunca src/href)')
  assert.equal(isUazapiFileMarker(marker), true)
  assert.equal(fileMediaId(marker), null, 'a rota da Meta nunca lê marcador do UazAPI')
  assert.equal(uazapiFileId('wa-file:1234567890'), null, 'marcador da Meta não vale para o UazAPI')
  assert.equal(uazapiFileId('wa-media:1234567890'), null)
  assert.equal(uazapiFileId('https://x.test/a.png'), null)
  assert.equal(uazapiFileId('wa-file:uaz:'), null)
  assert.equal(uazapiFileId('wa-file:uaz:%E0%A4%A'), null, 'percent-encoding quebrado não lança')
  assert.equal(fileMediaMarker('1234567890'), 'wa-file:1234567890', 'marcador da Meta igual ao de antes')
  assert.equal(fileMediaName('wa-file:uaz:ABC123:x.pdf'), 'x.pdf')
  assert.equal(fileMediaName('wa-file:uaz:ABC123'), null)
  assert.equal(fileMediaName('wa-file:uaz:ABC123:%E0%A4%A'), null)
  assert.equal(fileMediaName('wa-file:1234567890:y.pdf'), 'y.pdf', 'nome do marcador da Meta igual ao de antes')
})

test('id do UazAPI: formato aceito', () => {
  for (const ok of ['3EB0AAA111', '5511999999999:3EB0AAA111', 'ABC.def_1-2', 'a'.repeat(128)]) assert.equal(isValidUazapiMessageId(ok), true, ok)
  for (const bad of ['', 'ab', 'a'.repeat(129), ':abc', ' abc', 'abc\n', 'a/b', 'a b', 'ã123', null, 123]) assert.equal(isValidUazapiMessageId(bad as unknown), false, String(bad))
})

test('inboundFileUrl: marcador do UazAPI usa a rota autenticada; inválidos não', () => {
  assert.equal(inboundFileUrl(42, 'wa-file:uaz:3EB0AAA111'), '/api/inbox/messages/42/media')
  assert.equal(inboundFileUrl(42, 'wa-file:uaz:3EB0AAA111:a.pdf'), '/api/inbox/messages/42/media')
  assert.equal(inboundFileUrl(42, 'wa-file:uaz:../x'), null)
  assert.equal(inboundFileUrl(0, 'wa-file:uaz:3EB0AAA111'), null)
  assert.equal(inboundFileUrl(42, 'wa-file:12345'), '/api/inbox/messages/42/media', 'Meta igual ao de antes')
})

test('contentTypeFor: áudio só audio/*; imagem continua recusando SVG', () => {
  assert.equal(contentTypeFor('audio', 'audio/ogg; codecs=opus'), 'audio/ogg')
  assert.equal(contentTypeFor('audio', 'text/html'), 'application/octet-stream')
  assert.equal(contentTypeFor('audio', 'video/mp4'), 'application/octet-stream')
  assert.equal(contentTypeFor('image', 'image/svg+xml'), 'application/octet-stream')
  assert.equal(contentTypeFor('sticker', 'image/webp'), 'image/webp')
  assert.equal(contentTypeFor('video', 'video/mp4'), 'video/mp4')
})

// ─── Regras anti-SSRF ────────────────────────────────────────────────────────

test('URL base do UazAPI: só https, porta 443, sem credencial e só domínio público', () => {
  assert.equal(parseUazapiBaseUrl('https://focus.uazapi.com')?.hostname, 'focus.uazapi.com')
  assert.equal(parseUazapiBaseUrl(' https://focus.uazapi.com/ ')?.hostname, 'focus.uazapi.com')
  assert.equal(parseUazapiBaseUrl('https://focus.uazapi.com:443')?.hostname, 'focus.uazapi.com')
  for (const bad of [
    'http://focus.uazapi.com', 'https://focus.uazapi.com:8443', 'https://user:pass@focus.uazapi.com',
    'https://127.0.0.1', 'https://10.0.0.5', 'https://169.254.169.254', 'https://[::1]', 'https://[fd00::1]',
    'https://localhost', 'https://app.localhost', 'https://redis', 'https://db.internal', 'https://x.local',
    'https://localhost.', 'https://foo.localhost.', 'https://metadata.google.internal.', 'https://x.internal.', 'https://printer.lan.',
    'https://x.local..', 'https://LOCALHOST.', 'https://10.0.0.5.', 'https://redis.', 'https://1.0.0.127.in-addr.arpa.',
    'ftp://focus.uazapi.com', 'javascript:alert(1)', '', '   ', 'não é url', null, undefined, 42,
  ]) assert.equal(parseUazapiBaseUrl(bad as unknown), null, String(bad))
})

test('ponto final no host é o mesmo nome: base pública com ponto final vale e o host é normalizado', () => {
  assert.equal(uazapiDownloadEndpoint(parseUazapiBaseUrl('https://Focus.Uazapi.com./') as URL), 'https://focus.uazapi.com/message/download')
  assert.equal(isUazapiFileUrlForBase('https://focus.uazapi.com./files/a.jpg', new URL('https://focus.uazapi.com')), true)
  assert.equal(isUazapiFileUrlForBase('https://focus.uazapi.com/files/a.jpg', new URL('https://focus.uazapi.com.')), true)
})

test('endereço resolvido: loopback, privado, link-local, metadata, CGNAT, mapeado e reservado são bloqueados; público passa', () => {
  for (const blocked of [
    '127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '255.255.255.255', '192.0.2.1', '198.18.0.1', '203.0.113.9',
    '::', '::1', 'fe80::1', 'fd00:ec2::254', 'fc00::1', 'ff02::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe',
    '2002:7f00:1::1', '64:ff9b::7f00:1', 'não é ip', '', '999.1.1.1',
  ]) assert.equal(isBlockedAddress(blocked), true, blocked)
  for (const open of ['93.184.216.34', '8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.255.255', '2606:2800:220:1:248:1893:25c8:1946', '::ffff:8.8.8.8']) assert.equal(isBlockedAddress(open), false, open)
})

test('endpoint de download: base + /message/download, sem barra dupla, query e hash', () => {
  assert.equal(uazapiDownloadEndpoint(new URL('https://a.uazapi.com/')), 'https://a.uazapi.com/message/download')
  assert.equal(uazapiDownloadEndpoint(new URL('https://a.uazapi.com/api/?x=1#y')), 'https://a.uazapi.com/api/message/download')
})

test('fileURL: mesmo host e porta da base, https, sem credencial', () => {
  const base = new URL('https://focus.uazapi.com')
  assert.equal(isUazapiFileUrlForBase('https://focus.uazapi.com/files/abc.jpg', base), true)
  assert.equal(isUazapiFileUrlForBase('https://FOCUS.uazapi.com/files/abc.jpg', base), true)
  assert.equal(isUazapiFileUrlForBase('https://focus.uazapi.com:443/files/abc.jpg', base), true)
  for (const bad of [
    'http://focus.uazapi.com/files/abc.jpg',
    'https://evil.example/files/abc.jpg',
    'https://focus.uazapi.com.evil.example/files/abc.jpg',
    'https://sub.focus.uazapi.com/files/abc.jpg',
    'https://uazapi.com/files/abc.jpg',
    'https://focus.uazapi.com:8443/files/abc.jpg',
    'https://user:pw@focus.uazapi.com/files/abc.jpg',
    'https://127.0.0.1/files/abc.jpg',
    '//focus.uazapi.com/files/abc.jpg',
    '/files/abc.jpg',
    'não é url', '', null, undefined, 5,
  ]) assert.equal(isUazapiFileUrlForBase(bad as unknown, base), false, String(bad))
})

test('resposta de /message/download: fileURL em texto, mimetype opcional', () => {
  assert.deepEqual(parseUazapiDownloadResult({ fileURL: ' https://a/b.jpg ', mimetype: 'image/jpeg' }), { fileURL: 'https://a/b.jpg', mimetype: 'image/jpeg' })
  assert.deepEqual(parseUazapiDownloadResult({ fileUrl: 'https://a/b.jpg' }), { fileURL: 'https://a/b.jpg', mimetype: null })
  for (const bad of [null, [], 'x', {}, { fileURL: '' }, { fileURL: 5 }, { fileURL: { x: 1 } }]) assert.equal(parseUazapiDownloadResult(bad), null)
})

// ─── Rota /api/inbox/messages/[messageId]/media (marcador UazAPI) ────────────

type MessageRow = { mediaUrl: string | null; messageType: string | null }
type SettingsRow = { uazapiBaseUrl?: string | null; uazapiInstanceToken?: string | null; metaAccessToken?: string | null }

const TOKEN = 'token-de-teste-nao-real-123'
const BASE = 'https://carol.uazapi.example'
const dialect = new PgDialect()
let messageRows: MessageRow[] = []
let settingsRows: SettingsRow[] = []
let selectCalls = 0
let messageWhere: SQL | null = null
let settingsWhere: SQL | null = null

const db = {
  select: () => {
    const call = selectCalls++
    return {
      from: () => ({
        where: (condition: SQL) => {
          if (call === 0) messageWhere = condition
          else settingsWhere = condition
          return { limit: async () => call === 0 ? messageRows : settingsRows }
        },
      }),
    }
  },
}

mock.module('@/lib/db', { namedExports: { db } })
mock.module('@/lib/auth', { namedExports: { requireCompany: async () => ({ id: 7 }) } })

// A rede real (DNS e https com conexão fixada) é testada em uazapi-network.test.ts. Aqui só a troca: a resolução devolve
// o resultado configurado e o pedido vai para o fetch simulado, registrando o endereço fixado.
type Resolution = { ok: true; pin: { address: string; family: 4 | 6 } } | { ok: false; reason: 'private' | 'dns' }
const PUBLIC_PIN = { address: '93.184.216.34', family: 4 as const }
let resolution: Resolution = { ok: true, pin: PUBLIC_PIN }
const resolvedHosts: string[] = []
const pinsUsed: Array<{ address: string; family: number }> = []
mock.module('@/lib/whatsapp/uazapi-network', {
  namedExports: {
    resolveUazapiHost: async (host: string) => { resolvedHosts.push(host); return resolution },
    uazapiRequest: async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }, pin: { address: string; family: number }) => {
      pinsUsed.push(pin)
      return globalThis.fetch(url, { ...init, redirect: 'manual' })
    },
  },
})

function configure(message: MessageRow[], settings: SettingsRow[] = [{ uazapiBaseUrl: BASE, uazapiInstanceToken: TOKEN, metaAccessToken: 'token-meta-de-teste' }]) {
  messageRows = message
  settingsRows = settings
  selectCalls = 0
  messageWhere = null
  settingsWhere = null
  resolution = { ok: true, pin: PUBLIC_PIN }
  resolvedHosts.length = 0
  pinsUsed.length = 0
}

const json = (value: unknown, init?: ResponseInit) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' }, ...init })

interface Call { url: string; method: string; token: string | null; authorization: string | null; range: string | null; redirect: RequestRedirect | undefined; body: string | null }

async function withFetch(handler: (call: Call, index: number) => Response | Promise<Response>, run: (calls: Call[]) => Promise<void>) {
  const realFetch = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    const call: Call = {
      url: String(input), method: init?.method ?? 'GET', token: headers.get('token'), authorization: headers.get('authorization'),
      range: headers.get('range'), redirect: init?.redirect, body: typeof init?.body === 'string' ? init.body : null,
    }
    calls.push(call)
    return handler(call, calls.length - 1)
  }) as typeof fetch
  try { await run(calls) } finally { globalThis.fetch = realFetch }
}

async function main() {
  const route = await import('../src/app/api/inbox/messages/[messageId]/media/route')
  const call = (range?: string, id = '42') => route.GET(
    new Request(`https://sac.test/api/inbox/messages/${id}/media`, { headers: range ? { Range: range } : undefined }),
    { params: Promise.resolve({ messageId: id }) },
  )
  const FILE = `${BASE}/files/abc123.jpg`
  const happy = (mime = 'image/jpeg', bytes = [1, 2, 3]) => (_c: Call, index: number) =>
    index === 0 ? json({ fileURL: FILE, mimetype: mime }) : new Response(new Uint8Array(bytes), { headers: { 'Content-Length': String(bytes.length) } })

  test('UazAPI: consulta restringe empresa, direção recebida, id e os cinco tipos (inclui áudio)', async () => {
    configure([])
    const response = await call()
    assert.equal(response.status, 404)
    assert.equal(selectCalls, 1, 'sem a mensagem da empresa nem busca a credencial')
    const query = dialect.sqlToQuery(messageWhere as SQL)
    for (const param of [42, 7, 'inbound', 'image', 'video', 'document', 'sticker', 'audio']) {
      assert.ok(query.params.includes(param), `consulta deveria filtrar por ${String(param)}: ${JSON.stringify(query.params)}`)
    }
  })

  test('UazAPI: isolamento por empresa: credencial lida só da empresa logada e nenhuma rede quando a mensagem é de outra', async () => {
    configure([])
    await withFetch(() => { throw new Error('não deveria chamar rede') }, async calls => {
      assert.equal((await call()).status, 404)
      assert.equal(calls.length, 0)
    })
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    await withFetch(happy(), async () => {
      const response = await call()
      assert.equal(response.status, 200)
      await response.arrayBuffer()
    })
    assert.equal(selectCalls, 2)
    const query = dialect.sqlToQuery(settingsWhere as SQL)
    assert.ok(query.params.includes(7), `credencial filtrada pela empresa logada: ${JSON.stringify(query.params)}`)
  })

  test('UazAPI: imagem: pede /message/download com o token, baixa do mesmo host SEM token, inline e blindada', async () => {
    configure([{ mediaUrl: 'wa-file:uaz:5511999999999%3A3EB0AAA111', messageType: 'image' }])
    await withFetch(happy(), async calls => {
      const response = await call()
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'image/jpeg')
      assert.equal(response.headers.get('content-disposition'), 'inline')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(response.headers.get('cache-control'), 'private, max-age=300')
      assert.match(response.headers.get('content-security-policy') ?? '', /sandbox/)
      assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3])
      const dump = [...response.headers.entries()].join('\n')
      assert.equal(dump.includes(TOKEN), false, 'token nunca vai para a resposta')

      assert.equal(calls.length, 2)
      assert.equal(calls[0].url, `${BASE}/message/download`)
      assert.equal(calls[0].method, 'POST')
      assert.equal(calls[0].token, TOKEN)
      assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), { id: '5511999999999:3EB0AAA111' })
      assert.equal(calls[1].url, FILE)
      assert.equal(calls[1].token, null, 'o token não vai no download do arquivo')
      assert.equal(calls[1].authorization, null)
      assert.ok(calls.every(c => c.redirect === 'manual'), 'redirect nunca é seguido')
      assert.ok(calls.every(c => !c.url.includes('graph.facebook.com')), 'o token da Meta nunca é usado')
    })
  })

  test('UazAPI: Range é repassado só ao arquivo; vídeo e áudio ficam inline', async () => {
    for (const [type, mime] of [['video', 'video/mp4'], ['audio', 'audio/ogg; codecs=opus']] as const) {
      configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: type }])
      await withFetch((_c, index) => index === 0
        ? json({ fileURL: FILE, mimetype: mime })
        : new Response(new Uint8Array([9]), { status: 206, headers: { 'Content-Range': 'bytes 0-0/10', 'Accept-Ranges': 'bytes', 'Content-Length': '1' } }), async calls => {
        const response = await call('bytes=0-0')
        assert.equal(response.status, 206)
        assert.equal(response.headers.get('content-type'), type === 'video' ? 'video/mp4' : 'audio/ogg')
        assert.equal(response.headers.get('content-disposition'), 'inline')
        assert.equal(response.headers.get('content-range'), 'bytes 0-0/10')
        assert.equal(calls[0].range, null)
        assert.equal(calls[1].range, 'bytes=0-0')
        await response.arrayBuffer()
      })
    }
  })

  test('UazAPI: documento sempre attachment, com nome saneado do marcador ou padrão com extensão', async () => {
    const cases: Array<[string, string]> = [
      ['wa-file:uaz:3EB0AAA111:Contrato%20final.pdf', "attachment; filename*=UTF-8''Contrato%20final.pdf"],
      ['wa-file:uaz:3EB0AAA111', "attachment; filename*=UTF-8''documento-42.pdf"],
      ['wa-file:uaz:3EB0AAA111:%0D%0ASet-Cookie%3A%20x.pdf', "attachment; filename*=UTF-8''Set-Cookie_%20x.pdf"],
    ]
    for (const [mediaUrl, expected] of cases) {
      configure([{ mediaUrl, messageType: 'document' }])
      await withFetch(happy('application/pdf'), async () => {
        const response = await call()
        assert.equal(response.headers.get('content-disposition'), expected, mediaUrl)
        assert.equal(response.headers.get('content-type'), 'application/pdf')
        await response.arrayBuffer()
      })
    }
    // HTML num documento: continua attachment (nunca renderiza na nossa origem)
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111:x.html', messageType: 'document' }])
    await withFetch(happy('text/html'), async () => {
      const response = await call()
      assert.match(response.headers.get('content-disposition') ?? '', /^attachment/)
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      await response.arrayBuffer()
    })
  })

  test('UazAPI: SVG e mimetype fora do grupo viram octet-stream; sem mimetype usa o Content-Type do arquivo', async () => {
    for (const [mime, expected] of [['image/svg+xml', 'application/octet-stream'], ['text/html', 'application/octet-stream'], ['image/webp', 'image/webp']] as const) {
      configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'sticker' }])
      await withFetch(happy(mime), async () => {
        const response = await call()
        assert.equal(response.headers.get('content-type'), expected, mime)
        await response.arrayBuffer()
      })
    }
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    await withFetch((_c, index) => index === 0 ? json({ fileURL: FILE }) : new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } }), async () => {
      const response = await call()
      assert.equal(response.headers.get('content-type'), 'image/png')
      await response.arrayBuffer()
    })
  })

  test('UazAPI: fileURL de outro host, http, credencial, porta ou subdomínio: 502 e NADA é baixado', async () => {
    for (const fileURL of [
      'https://evil.example/files/a.jpg',
      'http://carol.uazapi.example/files/a.jpg',
      'https://user:pw@carol.uazapi.example/files/a.jpg',
      'https://carol.uazapi.example:8443/files/a.jpg',
      'https://x.carol.uazapi.example/files/a.jpg',
      'https://carol.uazapi.example.evil.example/files/a.jpg',
      'https://169.254.169.254/latest/meta-data/',
      'file:///etc/passwd',
      '/files/a.jpg',
    ]) {
      configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
      await withFetch(() => json({ fileURL, mimetype: 'image/jpeg' }), async calls => {
        const response = await call()
        assert.equal(response.status, 502, fileURL)
        assert.equal(calls.length, 1, `só o pedido ao UazAPI, nada de baixar ${fileURL}`)
        assert.equal(JSON.stringify(await response.json()).includes(TOKEN), false)
      })
    }
  })

  test('UazAPI: redirect no /message/download ou no arquivo não é seguido e o token não vaza', async () => {
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    await withFetch(() => new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } }), async calls => {
      assert.equal((await call()).status, 502)
      assert.equal(calls.length, 1)
    })
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    await withFetch((_c, index) => index === 0 ? json({ fileURL: FILE, mimetype: 'image/jpeg' }) : new Response(null, { status: 307, headers: { Location: 'https://evil.example/x' } }), async calls => {
      assert.equal((await call()).status, 502)
      assert.equal(calls.length, 2)
      assert.ok(calls.every(c => c.url.startsWith(BASE)))
    })
  })

  test('UazAPI: falhas viram resposta amigável: expirou (400/404), erro do servidor, rede, JSON ruim, sem fileURL', async () => {
    for (const status of [400, 404]) {
      configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
      await withFetch(() => json({ error: 'not found' }, { status }), async () => {
        const response = await call()
        assert.equal(response.status, 404, `download ${status}`)
        assert.match(((await response.json()) as { error: string }).error, /Mídia indisponível/)
      })
    }
    for (const status of [401, 403, 429, 500, 503]) {
      configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
      await withFetch(() => json({ error: TOKEN }, { status }), async () => {
        const response = await call()
        assert.equal(response.status, 502, `download ${status}`)
        assert.equal(JSON.stringify(await response.json()).includes(TOKEN), false)
      })
    }
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    await withFetch(() => { throw new Error(`falha de rede com ${TOKEN}`) }, async () => {
      const response = await call()
      assert.equal(response.status, 502)
      assert.equal(JSON.stringify(await response.json()).includes(TOKEN), false)
    })
    for (const body of ['não é json', '{}', '{"fileURL":""}', '[]', 'null']) {
      configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
      await withFetch(() => new Response(body), async () => assert.equal((await call()).status, 502, body))
    }
    // arquivo expirado depois do lookup
    for (const status of [404, 410]) {
      configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
      await withFetch((_c, index) => index === 0 ? json({ fileURL: FILE, mimetype: 'image/jpeg' }) : new Response('nope', { status }), async () => {
        assert.equal((await call()).status, 404, `arquivo ${status}`)
      })
    }
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    await withFetch((_c, index) => index === 0 ? json({ fileURL: FILE, mimetype: 'image/jpeg' }) : new Response('x', { status: 500 }), async () => {
      assert.equal((await call()).status, 502)
    })
  })

  test('UazAPI: resposta JSON gigante do /message/download é recusada', async () => {
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    const big = JSON.stringify({ fileURL: FILE, padding: 'x'.repeat(200_000) })
    await withFetch(() => new Response(big), async calls => {
      assert.equal((await call()).status, 502)
      assert.equal(calls.length, 1)
    })
  })

  test('UazAPI: limite de 25 MB: por Content-Length (413) e por stream sem tamanho declarado (erro no corpo)', async () => {
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'video' }])
    await withFetch((_c, index) => index === 0 ? json({ fileURL: FILE, mimetype: 'video/mp4' }) : new Response(new Uint8Array(1), { headers: { 'Content-Length': String(26 * 1024 * 1024) } }), async () => {
      const response = await call()
      assert.equal(response.status, 413)
    })
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'video' }])
    await withFetch((_c, index) => {
      if (index === 0) return json({ fileURL: FILE, mimetype: 'video/mp4' })
      let sent = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 14) { controller.close(); return }
          sent++
          controller.enqueue(new Uint8Array(2 * 1024 * 1024))
        },
      })
      return new Response(stream)
    }, async () => {
      const response = await call()
      assert.equal(response.status, 200)
      await assert.rejects(async () => { await response.arrayBuffer() }, /size limit/)
    })
  })

  test('UazAPI: empresa sem URL ou token, ou com URL insegura: 409 sem nenhuma rede', async () => {
    const bad: SettingsRow[] = [
      { uazapiBaseUrl: null, uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: BASE, uazapiInstanceToken: '  ' },
      { uazapiBaseUrl: 'http://carol.uazapi.example', uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: 'https://127.0.0.1', uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: 'https://localhost', uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: 'https://u:p@carol.uazapi.example', uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: 'https://localhost.', uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: 'https://foo.localhost.', uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: 'https://metadata.google.internal.', uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: 'https://x.internal.', uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: 'https://printer.lan.', uazapiInstanceToken: TOKEN },
      { uazapiBaseUrl: 'https://carol.uazapi.example', uazapiInstanceToken: null, metaAccessToken: 'token-meta-de-teste' },
    ]
    for (const row of bad) {
      configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }], [row])
      await withFetch(() => { throw new Error('não deveria chamar rede') }, async calls => {
        assert.equal((await call()).status, 409, JSON.stringify(row.uazapiBaseUrl))
        assert.equal(calls.length, 0)
      })
    }
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }], [])
    await withFetch(() => { throw new Error('x') }, async () => assert.equal((await call()).status, 409))
  })

  test('UazAPI: nome que resolve para IP interno (127.0.0.1.nip.io, A/AAAA misto): 409, o token NÃO sai e nada é pedido', async () => {
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }], [{ uazapiBaseUrl: 'https://127.0.0.1.nip.io', uazapiInstanceToken: TOKEN }])
    resolution = { ok: false, reason: 'private' }
    await withFetch(() => { throw new Error('não deveria chamar rede') }, async calls => {
      const response = await call()
      assert.equal(response.status, 409)
      assert.equal(calls.length, 0)
      assert.equal(JSON.stringify(await response.json()).includes(TOKEN), false)
    })
    assert.deepEqual(resolvedHosts, ['127.0.0.1.nip.io'])
    assert.equal(pinsUsed.length, 0)
  })

  test('UazAPI: DNS que falha: 502 amigável sem nenhum pedido', async () => {
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    resolution = { ok: false, reason: 'dns' }
    await withFetch(() => { throw new Error('não deveria chamar rede') }, async calls => {
      assert.equal((await call()).status, 502)
      assert.equal(calls.length, 0)
    })
  })

  test('UazAPI: o endereço validado é o MESMO nos dois pedidos (download e arquivo): sem segunda resolução', async () => {
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    resolution = { ok: true, pin: { address: '8.8.4.4', family: 4 } }
    await withFetch(happy(), async calls => {
      const response = await call()
      assert.equal(response.status, 200)
      await response.arrayBuffer()
      assert.equal(calls.length, 2)
    })
    assert.deepEqual(resolvedHosts, ['carol.uazapi.example'], 'resolve uma vez só, o host da base')
    assert.deepEqual(pinsUsed, [{ address: '8.8.4.4', family: 4 }, { address: '8.8.4.4', family: 4 }])
  })

  test('UazAPI: marcador inválido, tipo errado ou áudio da Meta: 404 sem rede', async () => {
    const cases: MessageRow[] = [
      { mediaUrl: 'wa-file:uaz:../x', messageType: 'image' },
      { mediaUrl: 'wa-file:uaz:', messageType: 'image' },
      { mediaUrl: 'wa-file:uaz:%E0%A4%A', messageType: 'image' },
      { mediaUrl: 'wa-media:1234567890', messageType: 'audio' },
      { mediaUrl: 'wa-file:1234567890', messageType: 'audio' },
      { mediaUrl: 'https://cdn.example.test/a.mp3', messageType: 'audio' },
      { mediaUrl: null, messageType: 'audio' },
    ]
    for (const row of cases) {
      configure([row])
      await withFetch(() => { throw new Error('não deveria chamar rede') }, async calls => {
        assert.equal((await call()).status, 404, String(row.mediaUrl))
        assert.equal(calls.length, 0)
      })
    }
  })

  test('UazAPI: o marcador do UazAPI nunca usa o token da Meta nem o Graph (e o da Meta nunca usa o UazAPI)', async () => {
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }])
    await withFetch(happy(), async calls => {
      await (await call()).arrayBuffer()
      assert.ok(calls.every(c => c.authorization === null))
    })
    configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'image' }])
    await withFetch((_c, index) => index === 0 ? json({ url: 'https://lookaside.fbsbx.com/a', mime_type: 'image/jpeg' }) : new Response(new Uint8Array([1])), async calls => {
      await (await call()).arrayBuffer()
      assert.ok(calls.every(c => c.token === null && !c.url.startsWith(BASE)))
      assert.ok(calls.every(c => c.authorization === 'Bearer token-meta-de-teste'))
    })
  })
}

void main()
