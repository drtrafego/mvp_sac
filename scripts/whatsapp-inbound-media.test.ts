import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mock, test } from 'node:test'
import { NextRequest, NextResponse } from 'next/server'
import { settings, companies, whatsappMessages } from '../src/lib/db/schema'
import {
  contentTypeFor,
  describeNonMediaMessage,
  describeUnsupportedMetaMessage,
  documentDisposition,
  extractMetaFileMedia,
  fileKindLabel,
  fileMediaId,
  fileMediaMarker,
  fileMediaName,
  inboundFileUrl,
  isAllowedMetaMediaUrl,
  isFileMediaMarker,
  isValidMetaMediaId,
  previewLabelForType,
  sanitizeCaption,
  sanitizeFilename,
} from '../src/lib/whatsapp/inbound-media'

const BIDI_RLO = String.fromCharCode(0x202e)
const ZWSP = String.fromCharCode(0x200b)
const ZWJ = String.fromCharCode(0x200d)
const LINE_SEP = String.fromCharCode(0x2028)

// ─── Helper puro ──────────────────────────────────────────────────────────────

test('id de mídia: mesma regra do áudio (5 a 60 dígitos)', () => {
  assert.equal(isValidMetaMediaId('12345'), true)
  assert.equal(isValidMetaMediaId('9'.repeat(60)), true)
  assert.equal(isValidMetaMediaId('1234'), false)
  assert.equal(isValidMetaMediaId('9'.repeat(61)), false)
  assert.equal(isValidMetaMediaId('12ab34'), false)
  assert.equal(isValidMetaMediaId('123456\n'), false)
  assert.equal(isValidMetaMediaId('../../etc'), false)
  assert.equal(isValidMetaMediaId(123456), false)
  assert.equal(isValidMetaMediaId(null), false)
})

test('marcador wa-file: grava, lê e nunca confunde com wa-media:', () => {
  assert.equal(fileMediaMarker('1234567890'), 'wa-file:1234567890')
  assert.equal(fileMediaMarker('abc'), null)
  assert.equal(fileMediaMarker(null), null)
  assert.equal(fileMediaId('wa-file:1234567890'), '1234567890')
  assert.equal(fileMediaId('wa-file:12'), null)
  assert.equal(fileMediaId('wa-file:abc12345'), null)
  assert.equal(fileMediaId('wa-media:1234567890'), null, 'marcador de áudio não vale como arquivo')
  assert.equal(fileMediaId('https://cdn.example.test/x.png'), null)
  assert.equal(fileMediaId(null), null)
  assert.equal(isFileMediaMarker('wa-file:qualquer-coisa'), true)
  assert.equal(isFileMediaMarker('wa-media:1234567890'), false)
})

test('marcador de documento carrega o nome saneado e codificado', () => {
  const marker = fileMediaMarker('1234567890', 'Contrato final: v2/ok.pdf')
  assert.equal(marker, 'wa-file:1234567890:Contrato%20final_%20v2_ok.pdf')
  assert.equal(fileMediaId(marker), '1234567890')
  assert.equal(fileMediaName(marker), 'Contrato final_ v2_ok.pdf')
  assert.equal(fileMediaName('wa-file:1234567890'), null)
  assert.equal(fileMediaName('wa-file:1234567890:%E0%A4%A'), null, 'percent-encoding quebrado não lança')
  assert.equal(fileMediaName('wa-media:1234567890:x.pdf'), null)
})

test('URL do arquivo só existe para mensagem e marcador válidos', () => {
  assert.equal(inboundFileUrl(42, 'wa-file:12345'), '/api/inbox/messages/42/media')
  assert.equal(inboundFileUrl(42, 'wa-file:12345:nome.pdf'), '/api/inbox/messages/42/media')
  assert.equal(inboundFileUrl(0, 'wa-file:12345'), null)
  assert.equal(inboundFileUrl(-3, 'wa-file:12345'), null)
  assert.equal(inboundFileUrl(1.5, 'wa-file:12345'), null)
  assert.equal(inboundFileUrl(42, 'wa-file:xx'), null)
  assert.equal(inboundFileUrl(42, 'wa-media:12345'), null)
  assert.equal(inboundFileUrl(42, 'https://example.test/a.png'), null)
  assert.equal(inboundFileUrl(undefined, 'wa-file:12345'), null)
})

test('legenda: sem caractere de controle, no máximo 1000, quebra de linha preservada', () => {
  assert.equal(sanitizeCaption('  olá\x00\x07 mundo\x7f  '), 'olá mundo')
  assert.equal(sanitizeCaption('linha 1\r\nlinha 2\n\n\n\nlinha 3'), 'linha 1\nlinha 2\n\nlinha 3')
  assert.equal(sanitizeCaption(`a${BIDI_RLO}b${ZWSP}c${LINE_SEP}d`), 'abcd')
  assert.equal(sanitizeCaption(`família 👨${ZWJ}👩${ZWJ}👧`), `família 👨${ZWJ}👩${ZWJ}👧`, 'emoji com ZWJ continua inteiro')
  assert.equal(sanitizeCaption('x'.repeat(5000))?.length, 1000)
  assert.equal(sanitizeCaption('😀'.repeat(2000))?.length, 2000, '1000 emojis = 2000 unidades UTF-16, sem cortar no meio')
  assert.equal(Array.from(sanitizeCaption('😀'.repeat(2000)) ?? '').length, 1000)
  assert.equal(sanitizeCaption('   '), null)
  assert.equal(sanitizeCaption('\x00\x01'), null)
  assert.equal(sanitizeCaption(123), null)
  assert.equal(sanitizeCaption(null), null)
})

test('nome do arquivo: uma linha, sem barra, sem controle, até 200', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), '_.._etc_passwd')
  assert.equal(sanitizeFilename('a\\b\x00c.pdf'), 'a_bc.pdf')
  assert.equal(sanitizeFilename(`recibo${BIDI_RLO}fdp.exe`), 'recibofdp.exe')
  assert.equal(sanitizeFilename('linha\nquebrada\t.pdf'), 'linha quebrada .pdf')
  assert.equal(sanitizeFilename('.oculto'), 'oculto')
  assert.equal(sanitizeFilename('x'.repeat(500))?.length, 200)
  assert.equal(sanitizeFilename(''), null)
  assert.equal(sanitizeFilename(7), null)
})

test('extractMetaFileMedia: imagem, vídeo, documento e figurinha', () => {
  assert.deepEqual(
    extractMetaFileMedia({ type: 'image', image: { id: '1234567890', mime_type: 'image/jpeg', caption: ' Olá\x00 ' } }),
    { id: '1234567890', caption: 'Olá', filename: null, mime: 'image/jpeg' },
  )
  assert.deepEqual(
    extractMetaFileMedia({ type: 'document', document: { id: '1234567890', mime_type: 'application/pdf; charset=x', filename: 'Proposta.pdf', caption: 'segue' } }),
    { id: '1234567890', caption: 'segue', filename: 'Proposta.pdf', mime: 'application/pdf' },
  )
  assert.deepEqual(
    extractMetaFileMedia({ type: 'sticker', sticker: { id: '1234567890', mime_type: 'image/webp', animated: false } }),
    { id: '1234567890', caption: null, filename: null, mime: 'image/webp' },
  )
  assert.deepEqual(
    extractMetaFileMedia({ type: 'video', video: { id: '1234567890', mime_type: 'video/mp4' } }),
    { id: '1234567890', caption: null, filename: null, mime: 'video/mp4' },
  )
  // Filename só vale em documento.
  assert.equal(extractMetaFileMedia({ type: 'image', image: { id: '1234567890', filename: 'x.png' } })?.filename, null)
})

test('extractMetaFileMedia: entrada hostil não quebra e não perde a legenda', () => {
  assert.equal(extractMetaFileMedia(null), null)
  assert.equal(extractMetaFileMedia({ type: 'text', text: { body: 'oi' } }), null)
  assert.equal(extractMetaFileMedia({ type: 'image' }), null)
  assert.equal(extractMetaFileMedia({ type: 'image', image: [] }), null)
  assert.equal(extractMetaFileMedia({ type: 'audio', audio: { id: '1234567890' } }), null, 'áudio segue o caminho próprio')
  const bad = extractMetaFileMedia({ type: 'image', image: { id: '12; DROP', caption: 'legenda boa', mime_type: 'text/html\r\nX-Evil: 1' } })
  assert.deepEqual(bad, { id: null, caption: 'legenda boa', filename: null, mime: null })
})

test('describeNonMediaMessage: localização', () => {
  assert.equal(
    describeNonMediaMessage({ type: 'location', location: { latitude: -23.5505199, longitude: -46.6333094, name: 'Casa do Zé', address: 'Rua A, 10' } }),
    '📍 Localização: Casa do Zé (-23.55052, -46.633309)',
  )
  assert.equal(
    describeNonMediaMessage({ type: 'location', location: { latitude: -23.5, longitude: -46.6, address: 'Rua A, 10' } }),
    '📍 Localização: Rua A, 10 (-23.5, -46.6)',
  )
  assert.equal(describeNonMediaMessage({ type: 'location', location: { latitude: -23.5, longitude: -46.6 } }), '📍 Localização (-23.5, -46.6)')
  assert.equal(describeNonMediaMessage({ type: 'location', location: { latitude: 999, longitude: 'x' } }), '📍 Localização compartilhada')
  assert.equal(describeNonMediaMessage({ type: 'location' }), '📍 Localização compartilhada')
  assert.equal(describeNonMediaMessage({ type: 'location', location: { name: 'Lugar\x00\nbom', latitude: 1, longitude: 2 } }), '📍 Localização: Lugar bom (1, 2)')
})

test('describeNonMediaMessage: contato mostra só o nome, nunca o telefone', () => {
  const one = describeNonMediaMessage({
    type: 'contacts',
    contacts: [{ name: { formatted_name: 'Maria Souza', first_name: 'Maria' }, phones: [{ phone: '+55 11 98888-7777', wa_id: '5511988887777' }] }],
  })
  assert.equal(one, '👤 Contato compartilhado: Maria Souza')
  const many = describeNonMediaMessage({
    type: 'contacts',
    contacts: [
      { name: { formatted_name: 'Ana' }, phones: [{ phone: '11911112222' }] },
      { name: { first_name: 'João', last_name: 'Silva' }, phones: [{ phone: '11933334444' }] },
    ],
  })
  assert.equal(many, '👤 Contatos compartilhados: Ana, João Silva')
  // Contato salvo só com o número: o nome É o telefone, então não aparece.
  const numberAsName = describeNonMediaMessage({ type: 'contacts', contacts: [{ name: { formatted_name: '+55 11 97777-6666' }, phones: [{ phone: '+5511977776666' }] }] })
  assert.equal(numberAsName, '👤 Contato compartilhado')
  const seven = describeNonMediaMessage({ type: 'contacts', contacts: Array.from({ length: 7 }, (_, i) => ({ name: { formatted_name: `Pessoa ${i + 1}` } })) })
  assert.equal(seven, '👤 Contatos compartilhados: Pessoa 1, Pessoa 2, Pessoa 3, Pessoa 4, Pessoa 5 e mais 2')
  assert.equal(describeNonMediaMessage({ type: 'contacts', contacts: [] }), '👤 Contato compartilhado')
  for (const text of [one, many, numberAsName, seven]) assert.doesNotMatch(String(text), /\d{6,}/)
})

test('describeNonMediaMessage: reação e tipos que não são dela', () => {
  assert.equal(describeNonMediaMessage({ type: 'reaction', reaction: { message_id: 'wamid.X', emoji: '👍' } }), 'Reagiu com 👍')
  assert.equal(describeNonMediaMessage({ type: 'reaction', reaction: { message_id: 'wamid.X' } }), 'Removeu a reação')
  assert.equal(describeNonMediaMessage({ type: 'reaction', reaction: { emoji: 'x'.repeat(100) } })?.length, 'Reagiu com '.length + 16)
  assert.equal(describeNonMediaMessage({ type: 'text', text: { body: 'oi' } }), null)
  assert.equal(describeNonMediaMessage({ type: 'image' }), null)
  assert.equal(describeNonMediaMessage(null), null)
  assert.equal(describeNonMediaMessage('location'), null)
})

test('describeUnsupportedMetaMessage: explica indisponibilidade sem expor erro bruto', () => {
  assert.equal(
    describeUnsupportedMetaMessage({ type: 'unsupported', errors: [{ code: 131060, title: 'segredo externo' }], unsupported: { type: 'image' } }),
    '⚠️ Mensagem indisponível na API do WhatsApp. Abra o WhatsApp Business para ver o conteúdo original.',
  )
  assert.equal(
    describeUnsupportedMetaMessage({ type: 'unsupported', errors: [{ code: '131051', message: 'texto hostil' }], unsupported: { type: 'reaction' } }),
    '⚠️ Tipo de mensagem não suportado pela API do WhatsApp. Abra o WhatsApp Business para ver o conteúdo original.',
  )
  const generic = describeUnsupportedMetaMessage({ type: 'unsupported', errors: [{ code: '<script>' }], unsupported: { type: '<img>' } })
  assert.equal(generic, '⚠️ Mensagem não disponibilizada pela API do WhatsApp. Abra o WhatsApp Business para ver o conteúdo original.')
  assert.doesNotMatch(String(generic), /script|img|hostil|segredo/)
  assert.equal(describeUnsupportedMetaMessage({ type: 'text' }), null)
  assert.equal(describeUnsupportedMetaMessage(null), null)
})

test('rótulos de mídia e de prévia', () => {
  assert.equal(fileKindLabel('image'), 'Imagem')
  assert.equal(fileKindLabel('video'), 'Vídeo')
  assert.equal(fileKindLabel('document'), 'Documento')
  assert.equal(fileKindLabel('sticker'), 'Figurinha')
  assert.equal(fileKindLabel('audio'), null)
  assert.equal(fileKindLabel('text'), null)
  assert.equal(previewLabelForType('image'), '📷 Imagem')
  assert.equal(previewLabelForType('sticker'), '🏷️ Figurinha')
  assert.equal(previewLabelForType('unsupported'), '⚠️ Mensagem indisponível')
  assert.equal(previewLabelForType('text'), null)
  assert.equal(previewLabelForType(null), null)
})

test('host de download: mesma lista da rota de áudio', () => {
  for (const ok of ['https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', 'https://scontent.xx.fbcdn.net/a.jpg', 'https://media.whatsapp.net/a', 'https://graph.facebook.com/x']) {
    assert.equal(isAllowedMetaMediaUrl(ok), true, ok)
  }
  for (const bad of ['http://media.whatsapp.net/a', 'https://attacker.example/a', 'https://fbcdn.net.attacker.example/a', 'https://media.whatsapp.net:8443/a', 'https://user:pw@media.whatsapp.net/a', 'https://evilfacebook.com/a', 'https://other.fbsbx.com/a', 'file:///etc/passwd', 'não é url', null, 42]) {
    assert.equal(isAllowedMetaMediaUrl(bad), false, String(bad))
  }
})

test('Content-Type validado por tipo da mensagem', () => {
  assert.equal(contentTypeFor('image', 'image/jpeg'), 'image/jpeg')
  assert.equal(contentTypeFor('sticker', 'IMAGE/WEBP'), 'image/webp')
  assert.equal(contentTypeFor('image', 'image/svg+xml'), 'application/octet-stream')
  assert.equal(contentTypeFor('image', 'text/html'), 'application/octet-stream')
  assert.equal(contentTypeFor('image', 'image/png\r\nSet-Cookie: x=1'), 'application/octet-stream')
  assert.equal(contentTypeFor('video', 'video/mp4'), 'video/mp4')
  assert.equal(contentTypeFor('video', 'image/png'), 'application/octet-stream')
  assert.equal(contentTypeFor('document', 'application/pdf'), 'application/pdf')
  assert.equal(contentTypeFor('document', 'text/csv; charset=utf-8'), 'text/csv')
  assert.equal(contentTypeFor('document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  assert.equal(contentTypeFor('document', 'image/png'), 'application/octet-stream')
  assert.equal(contentTypeFor('document', undefined), 'application/octet-stream')
})

test('Content-Disposition de documento: attachment, filename* seguro', () => {
  assert.equal(documentDisposition('Proposta final.pdf', 'application/pdf', 5), "attachment; filename*=UTF-8''Proposta%20final.pdf")
  assert.equal(documentDisposition("O'Brien (1)*.pdf", 'application/pdf', 5), "attachment; filename*=UTF-8''O%27Brien%20%281%29_.pdf")
  assert.equal(documentDisposition('Relatório ç.pdf', 'application/pdf', 5), "attachment; filename*=UTF-8''Relat%C3%B3rio%20%C3%A7.pdf")
  assert.equal(documentDisposition(null, 'application/pdf', 5), "attachment; filename*=UTF-8''documento-5.pdf")
  assert.equal(documentDisposition(null, 'application/octet-stream', 5), "attachment; filename*=UTF-8''documento-5")
  assert.doesNotMatch(documentDisposition('a\r\nSet-Cookie: x', 'application/pdf', 5), /[\r\n]/)
})

test('contato: sequência de 8+ dígitos dentro do nome (telefone de terceiro) é removida', () => {
  const describe = (name: string) => describeNonMediaMessage({ type: 'contacts', contacts: [{ name: { formatted_name: name } }] })
  assert.equal(describe('Maria 11 98888-7777'), '👤 Contato compartilhado: Maria')
  assert.equal(describe('João (11) 97777-6666 Silva'), '👤 Contato compartilhado: João Silva')
  assert.equal(describe('Pedro +55 11 91111-2222'), '👤 Contato compartilhado: Pedro')
  assert.equal(describe('11988887777 Ana'), '👤 Contato compartilhado: Ana')
  // número curto (ano, apartamento) não é telefone e fica
  assert.equal(describe('Loja 24h Centro 2026'), '👤 Contato compartilhado: Loja 24h Centro 2026')
  assert.equal(describe('Sala 12'), '👤 Contato compartilhado: Sala 12')
  // nome só de número continua saindo
  assert.equal(describe('+55 11 97777-6666'), '👤 Contato compartilhado')
  assert.doesNotMatch(String(describe('Maria 11 98888-7777 / 21 97777-6666')), /\d{4}/)
})

test('surrogate solto em nome de arquivo, legenda, local e contato nunca lança', () => {
  const lone = String.fromCharCode(0xd800)
  const loneLow = String.fromCharCode(0xdc00)
  assert.equal(sanitizeFilename(`rel${lone}atorio.pdf`), 'rel�atorio.pdf')
  assert.equal(sanitizeFilename(`a${loneLow}b.pdf`), 'a�b.pdf')
  assert.equal(sanitizeCaption(`oi ${lone} tudo`), 'oi � tudo')
  assert.equal(sanitizeFilename('nome 😀.pdf'), 'nome 😀.pdf', 'par válido é preservado')
  const marker = fileMediaMarker('1234567890', `rel${lone}atorio.pdf`)
  assert.equal(typeof marker, 'string')
  assert.equal(fileMediaId(marker), '1234567890')
  assert.equal(fileMediaName(marker), 'rel�atorio.pdf')
  assert.doesNotThrow(() => describeNonMediaMessage({ type: 'location', location: { name: `Loja${lone}`, latitude: 1, longitude: 2 } }))
  assert.doesNotThrow(() => describeNonMediaMessage({ type: 'contacts', contacts: [{ name: { formatted_name: `Ana${lone}` } }] }))
  assert.doesNotThrow(() => extractMetaFileMedia({ type: 'document', document: { id: '1234567890', filename: `x${lone}.pdf`, caption: `c${lone}` } }))
})

// ─── Webhook: o que chega ao banco ────────────────────────────────────────────

const companyId = 77
const phone = '5500000000001'
const secret = 'segredo-local-do-teste'
const inserts: Array<{ table: unknown; values: Record<string, unknown> }> = []
const updates: Array<{ table: unknown; patch: Record<string, unknown> }> = []
let scheduledReplies = 0
let slug = 'site-pronto'
let profileName = 'Cliente Teste'

mock.method(globalThis, 'fetch', async () => { throw new Error('Rede proibida neste teste') })
mock.module('next/server', { namedExports: { NextRequest, NextResponse, after: () => { scheduledReplies++ } } })
mock.module('@/lib/db', {
  namedExports: {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            const rows = table === companies ? [{ slug }] : table === settings ? [{ companyId, metaAppSecret: secret }] : []
            return Object.assign(Promise.resolve(rows), { limit: async () => rows })
          },
        }),
      }),
      insert: (table: unknown) => ({
        values: (values: Record<string, unknown>) => {
          inserts.push({ table, values })
          return Object.assign(Promise.resolve(), {
            onConflictDoUpdate: () => ({ returning: async () => [{ id: 901, botPaused: false, createdAt: new Date(0) }] }),
          })
        },
      }),
      update: (table: unknown) => ({
        set: (patch: Record<string, unknown>) => ({ where: async () => { updates.push({ table, patch }) } }),
      }),
      execute: async (query: unknown) => { updates.push({ table: 'raw', patch: { query } }) },
    },
  },
})
mock.module('@/lib/bot-pause', {
  namedExports: {
    ensureLeadPausedBySwitch: async (lead: unknown) => lead,
    getInheritedPauseFields: async () => ({}),
  },
})
mock.module('@/lib/leads', { namedExports: { markLeadContacted: async () => undefined } })
mock.module('@/lib/ai-reply', { namedExports: { generateAndSendAiReply: async () => undefined } })
mock.module('@/lib/webhook-dedup', { namedExports: { isInboundMessageAlreadyProcessed: async () => false, isUniqueViolation: () => false } })
mock.module('@/lib/opt-out-tag', { namedExports: { OPT_OUT_TAG: 'Não receber mais', applyOptOutForLead: async () => undefined } })
mock.module('@/lib/automations/enroll', { namedExports: { stopAutomationEnrollmentsForPhone: async () => undefined } })

function metaRequest(message: Record<string, unknown>) {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: {
      metadata: { phone_number_id: 'numero-meta-local' },
      contacts: [{ profile: { name: profileName } }],
      messages: [{ from: phone, id: 'wamid.local', ...message }],
    } }] }],
  })
  const signature = createHmac('sha256', secret).update(body).digest('hex')
  return new NextRequest('http://localhost/api/webhooks/whatsapp', {
    method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${signature}` },
  })
}

async function storedMessage(message: Record<string, unknown>, companySlug = 'site-pronto') {
  inserts.length = 0
  updates.length = 0
  scheduledReplies = 0
  slug = companySlug
  const { POST } = await import('../src/app/api/webhooks/whatsapp/route')
  const response = await POST(metaRequest(message))
  assert.equal(response.status, 200)
  const rows = inserts.filter(row => row.table === whatsappMessages)
  assert.equal(rows.length, 1, 'toda mensagem recebida vai para o banco')
  return { row: rows[0].values, body: await response.json() as Record<string, unknown> }
}

test('webhook: imagem com legenda grava tipo, marcador wa-file e legenda', async () => {
  const { row } = await storedMessage({ type: 'image', image: { id: '1234567890', mime_type: 'image/jpeg', caption: 'Olha isso' } })
  assert.equal(row.messageType, 'image')
  assert.equal(row.mediaUrl, 'wa-file:1234567890')
  assert.equal(row.content, 'Olha isso')
  assert.equal(row.direction, 'inbound')
  assert.equal(row.companyId, companyId)
  assert.equal(row.externalId, 'wamid.local')
})

test('webhook: imagem sem legenda continua com content null (IA de outras empresas não vê texto inventado)', async () => {
  const { row } = await storedMessage({ type: 'image', image: { id: '1234567890', mime_type: 'image/jpeg' } })
  assert.equal(row.messageType, 'image')
  assert.equal(row.mediaUrl, 'wa-file:1234567890')
  assert.equal(row.content, null)
})

test('webhook: imagem com id inválido não grava marcador, mas mantém tipo e legenda', async () => {
  const { row } = await storedMessage({ type: 'image', image: { id: 'abc;rm', caption: 'foto' } })
  assert.equal(row.messageType, 'image')
  assert.equal(row.mediaUrl, null)
  assert.equal(row.content, 'foto')
})

test('webhook: imagem sem objeto image continua gravando o tipo', async () => {
  const { row } = await storedMessage({ type: 'image' })
  assert.equal(row.messageType, 'image')
  assert.equal(row.mediaUrl, null)
  assert.equal(row.content, null)
})

test('webhook: figurinha, vídeo e documento', async () => {
  const sticker = (await storedMessage({ type: 'sticker', sticker: { id: '1234567890', mime_type: 'image/webp', animated: false } })).row
  assert.equal(sticker.messageType, 'sticker')
  assert.equal(sticker.mediaUrl, 'wa-file:1234567890')
  assert.equal(sticker.content, null)

  const video = (await storedMessage({ type: 'video', video: { id: '2234567890', mime_type: 'video/mp4', caption: 'treino' } })).row
  assert.equal(video.messageType, 'video')
  assert.equal(video.mediaUrl, 'wa-file:2234567890')
  assert.equal(video.content, 'treino')

  const doc = (await storedMessage({ type: 'document', document: { id: '3234567890', mime_type: 'application/pdf', filename: 'Contrato final.pdf', caption: 'assina aí' } })).row
  assert.equal(doc.messageType, 'document')
  assert.equal(doc.mediaUrl, 'wa-file:3234567890:Contrato%20final.pdf')
  assert.equal(doc.content, 'assina aí')
  assert.equal(fileMediaName(String(doc.mediaUrl)), 'Contrato final.pdf')
})

test('webhook: localização, contato e reação viram texto legível, sem telefone de terceiros', async () => {
  const loc = (await storedMessage({ type: 'location', location: { latitude: -23.55, longitude: -46.63, name: 'Escritório' } })).row
  assert.equal(loc.messageType, 'location')
  assert.equal(loc.content, '📍 Localização: Escritório (-23.55, -46.63)')
  assert.equal(loc.mediaUrl, null)

  const contacts = (await storedMessage({ type: 'contacts', contacts: [{ name: { formatted_name: 'Maria Souza' }, phones: [{ phone: '+55 11 98888-7777', wa_id: '5511988887777' }] }] })).row
  assert.equal(contacts.messageType, 'contacts')
  assert.equal(contacts.content, '👤 Contato compartilhado: Maria Souza')
  assert.doesNotMatch(JSON.stringify(contacts), /98888|5511988887777/)

  const reaction = (await storedMessage({ type: 'reaction', reaction: { message_id: 'wamid.X', emoji: '❤️' } })).row
  assert.equal(reaction.messageType, 'reaction')
  assert.equal(reaction.content, 'Reagiu com ❤️')
})

test('webhook: o que já funcionava continua igual (texto, áudio, botão, tipo desconhecido)', async () => {
  const text = (await storedMessage({ type: 'text', text: { body: 'bom dia' } })).row
  assert.deepEqual([text.messageType, text.content, text.mediaUrl], ['text', 'bom dia', null])

  const audio = (await storedMessage({ type: 'audio', audio: { id: '1234567890' } })).row
  assert.deepEqual([audio.messageType, audio.content, audio.mediaUrl], ['audio', null, 'wa-media:1234567890'])

  const button = (await storedMessage({ type: 'button', button: { text: 'Quero saber mais', payload: 'p1' } })).row
  assert.deepEqual([button.messageType, button.content, button.mediaUrl], ['button', 'Quero saber mais', null])

  const unknown = (await storedMessage({ type: 'order', order: { catalog_id: 'x' } })).row
  assert.deepEqual([unknown.messageType, unknown.content, unknown.mediaUrl], ['text', null, null])
})

test('webhook: unsupported vira aviso legível e não agenda resposta automática', async () => {
  const { row } = await storedMessage({ type: 'unsupported', errors: [{ code: 131060 }], unsupported: { type: 'image' } })
  assert.equal(row.messageType, 'unsupported')
  assert.equal(row.mediaUrl, null)
  assert.equal(row.content, '⚠️ Mensagem indisponível na API do WhatsApp. Abra o WhatsApp Business para ver o conteúdo original.')
  assert.equal(scheduledReplies, 0, 'evento sem conteúdo não pode acionar a IA')
  assert.equal(updates.length, 0, 'evento sem conteúdo não pode acionar opt-out')
})

test('webhook: legenda de mídia não dispara opt-out (comportamento anterior), texto digitado continua disparando', async () => {
  const control = await storedMessage({ type: 'text', text: { body: 'pare' } })
  assert.equal(control.body.optedOut, true, 'controle: texto "pare" segue como opt-out')

  for (const companySlug of ['site-pronto', 'isabela-fanini']) {
    const image = await storedMessage({ type: 'image', image: { id: '1234567890', caption: 'pare' } }, companySlug)
    assert.equal(image.body.optedOut, undefined, `legenda "pare" em ${companySlug}`)
    assert.equal(updates.length, 0)
    assert.equal(scheduledReplies, 1, 'a IA continua sendo acionada como antes')
  }
  const reaction = await storedMessage({ type: 'reaction', reaction: { emoji: '👍' } })
  assert.equal(reaction.body.optedOut, undefined)
})

test('webhook: surrogate solto em filename, legenda e nome de contato não derruba o webhook (200 e linha gravada)', async () => {
  const lone = String.fromCharCode(0xd800)
  const doc = await storedMessage({ type: 'document', document: { id: '1234567890', filename: `rel${lone}atorio.pdf`, caption: `segue${lone}` } })
  assert.equal(doc.row.messageType, 'document')
  assert.equal(fileMediaId(String(doc.row.mediaUrl)), '1234567890')
  assert.equal(doc.row.content, 'segue�')
  const image = await storedMessage({ type: 'image', image: { id: '1234567890', caption: `${lone}${lone}` } })
  assert.equal(image.row.messageType, 'image')
  profileName = `Cli${lone}ente`
  try {
    const named = await storedMessage({ type: 'text', text: { body: 'oi' } })
    assert.equal(named.row.content, 'oi')
  } finally { profileName = 'Cliente Teste' }
  const location = await storedMessage({ type: 'location', location: { name: `Loja${lone}`, latitude: -23.5, longitude: -46.6 } })
  assert.equal(location.row.messageType, 'location')
})

// UazAPI (V2): a legenda de imagem/vídeo/figurinha já era gravada como content e já valia como opt-out. Não pode mudar.
function uazapiRequest(messageType: string, text: string) {
  const body = JSON.stringify({
    EventType: 'messages', token: 'instancia-local',
    message: { chatid: `${phone}@s.whatsapp.net`, messageid: `uaz-${messageType}`, messageType, text, senderName: 'Cliente UazAPI' },
  })
  return new NextRequest('http://localhost/api/webhooks/whatsapp', { method: 'POST', body })
}

test('webhook UazAPI: legenda "pare" em imagem, vídeo e figurinha continua descadastrando (igual à base)', async () => {
  const { POST } = await import('../src/app/api/webhooks/whatsapp/route')
  for (const companySlug of ['site-pronto', 'isabela-fanini']) {
    for (const messageType of ['ImageMessage', 'VideoMessage', 'StickerMessage']) {
      inserts.length = 0; updates.length = 0; slug = companySlug
      const response = await POST(uazapiRequest(messageType, companySlug === 'isabela-fanini' ? 'pare' : 'PARAR'))
      const body = await response.json() as Record<string, unknown>
      assert.equal(response.status, 200, `${companySlug}/${messageType}`)
      assert.equal(body.optedOut, true, `${companySlug}/${messageType}: legenda de opt-out no UazAPI`)
      assert.ok(updates.length > 0, 'consentimento atualizado')
    }
  }
  // controle: legenda comum no UazAPI não descadastra
  inserts.length = 0; updates.length = 0; slug = 'site-pronto'
  const plain = await (await POST(uazapiRequest('ImageMessage', 'olha isso'))).json() as Record<string, unknown>
  assert.equal(plain.optedOut, undefined)
})

// ─── UazAPI: mídia recebida vai para o banco com marcador (sem baixar nada no webhook) ───

function uazapiMediaRequest(message: Record<string, unknown>) {
  const body = JSON.stringify({
    EventType: 'messages', token: 'instancia-local',
    message: { chatid: `${phone}@s.whatsapp.net`, messageid: 'UAZ3EB0AAA111', senderName: 'Cliente UazAPI', fromMe: false, isGroup: false, ...message },
  })
  return new NextRequest('http://localhost/api/webhooks/whatsapp', { method: 'POST', body })
}

async function storedUazapi(message: Record<string, unknown>) {
  inserts.length = 0
  updates.length = 0
  scheduledReplies = 0
  slug = 'site-pronto'
  const { POST } = await import('../src/app/api/webhooks/whatsapp/route')
  const response = await POST(uazapiMediaRequest(message))
  assert.equal(response.status, 200)
  const body = await response.json() as Record<string, unknown>
  return { rows: inserts.filter(row => row.table === whatsappMessages).map(row => row.values), body }
}

test('webhook UazAPI: imagem sem legenda (caso real da Carol) grava tipo image, marcador wa-file:uaz e content nulo', async () => {
  const { rows } = await storedUazapi({ messageType: 'ImageMessage', mediaType: 'image', text: '', content: { URL: 'https://mmg.whatsapp.net/x.enc', mimetype: 'image/jpeg' } })
  assert.equal(rows.length, 1, 'toda mensagem recebida vai para o banco')
  const row = rows[0]
  assert.equal(row.messageType, 'image')
  assert.equal(row.mediaUrl, 'wa-file:uaz:UAZ3EB0AAA111')
  assert.equal(row.content, null)
  assert.equal(row.direction, 'inbound')
  assert.equal(row.companyId, companyId)
  assert.equal(row.externalId, 'UAZ3EB0AAA111')
  assert.equal(row.sentBy, 'user')
  assert.doesNotMatch(JSON.stringify(row), /mmg\.whatsapp\.net|\.enc/, 'a URL criptografada do payload nunca é gravada')
  assert.equal(scheduledReplies, 1, 'a IA continua sendo acionada como antes')
})

test('webhook UazAPI: figurinha, vídeo, documento (com nome) e áudio gravam tipo certo e marcador', async () => {
  const sticker = (await storedUazapi({ messageType: 'StickerMessage' })).rows[0]
  assert.deepEqual([sticker.messageType, sticker.mediaUrl], ['sticker', 'wa-file:uaz:UAZ3EB0AAA111'])
  const video = (await storedUazapi({ messageType: 'VideoMessage', text: 'treino de hoje' })).rows[0]
  assert.deepEqual([video.messageType, video.content, video.mediaUrl], ['video', 'treino de hoje', 'wa-file:uaz:UAZ3EB0AAA111'])
  const doc = (await storedUazapi({ messageType: 'DocumentMessage', content: { fileName: 'Contrato final.pdf' } })).rows[0]
  assert.deepEqual([doc.messageType, doc.content, doc.mediaUrl], ['document', null, 'wa-file:uaz:UAZ3EB0AAA111:Contrato%20final.pdf'])
  assert.equal(fileMediaName(String(doc.mediaUrl)), 'Contrato final.pdf')
  const audio = (await storedUazapi({ messageType: 'AudioMessage' })).rows[0]
  assert.deepEqual([audio.messageType, audio.content, audio.mediaUrl], ['audio', null, 'wa-file:uaz:UAZ3EB0AAA111'])
})

test('webhook UazAPI: id hostil e filename com CRLF/surrogate solto não derrubam o webhook (200 e linha gravada)', async () => {
  const lone = String.fromCharCode(0xd800)
  const hostile = (await storedUazapi({ messageType: 'ImageMessage', messageid: '../../x\r\nSet-Cookie: a', text: 'oi' })).rows
  assert.equal(hostile.length, 1)
  assert.deepEqual([hostile[0].messageType, hostile[0].content, hostile[0].mediaUrl], ['image', 'oi', null])
  const doc = (await storedUazapi({ messageType: 'DocumentMessage', content: { fileName: `rel\r\n${lone}atorio.pdf` }, text: `segue${lone}` })).rows[0]
  assert.equal(doc.messageType, 'document')
  assert.match(String(doc.mediaUrl), /^wa-file:uaz:UAZ3EB0AAA111:[A-Za-z0-9%._~!*'()-]+$/)
})

test('webhook UazAPI: o que já era ignorado continua ignorado e texto continua igual', async () => {
  for (const patch of [{ fromMe: true }, { wasSentByApi: true }, { isGroup: true, chatid: '120363@g.us' }, { messageType: 'ReactionMessage', text: '👍' }]) {
    const { rows, body } = await storedUazapi({ messageType: 'ImageMessage', ...patch })
    assert.equal(rows.length, 0, JSON.stringify(patch))
    assert.equal(body.skipped, true)
  }
  const text = (await storedUazapi({ messageType: 'Conversation', text: 'bom dia' })).rows[0]
  assert.deepEqual([text.messageType, text.content, text.mediaUrl], ['text', 'bom dia', null])
})

test('webhook UazAPI: mídia com legenda comum não descadastra e legenda "pare" continua descadastrando', async () => {
  const plain = await storedUazapi({ messageType: 'DocumentMessage', text: 'segue o contrato', content: { fileName: 'a.pdf' } })
  assert.equal(plain.body.optedOut, undefined)
  const stop = await storedUazapi({ messageType: 'ImageMessage', text: 'pare' })
  assert.equal(stop.body.optedOut, true, 'opt-out por legenda no UazAPI segue como na base')
})

// ─── UazAPI: possível opt-out na legenda (revisão humana) não pode se perder ao trocar 'text' por 'document' ───

const POSSIBLE_OPT_OUT = ['não quero mais receber mensagens', 'remover meu número', 'me tire da lista']

test('webhook UazAPI: documento com legenda de possível descadastro vai para revisão humana (como na base, quando era text)', async () => {
  for (const caption of POSSIBLE_OPT_OUT) {
    const doc = await storedUazapi({ messageType: 'DocumentMessage', text: caption, content: { fileName: 'a.pdf' } })
    assert.equal(doc.body.optOutReview, true, `documento: ${caption}`)
    assert.equal(doc.rows[0].messageType, 'document', 'a linha segue gravada com o arquivo')
    assert.ok(String(doc.rows[0].mediaUrl).startsWith('wa-file:uaz:'))
    assert.ok(updates.some(u => u.patch.botPausedBy === 'revisao_possivel_optout'), 'lead pausado para revisão')
    assert.equal(scheduledReplies, 0, 'a IA NÃO responde a quem pediu para sair')
    // controle: texto puro (o que a base fazia com o documento) dá a mesma resposta
    const text = await storedUazapi({ messageType: 'Conversation', text: caption })
    assert.deepEqual(text.body, doc.body, `mesma resposta de texto: ${caption}`)
    assert.equal(scheduledReplies, 0)
  }
  const wrapped = await storedUazapi({ messageType: 'DocumentWithCaptionMessage', text: 'remover meu número' })
  assert.equal(wrapped.body.optOutReview, true)
})

test('webhook UazAPI: imagem, vídeo e figurinha com a mesma legenda seguem como na base (não eram revisados) e documento comum não é pausado', async () => {
  for (const messageType of ['ImageMessage', 'VideoMessage', 'StickerMessage']) {
    const media = await storedUazapi({ messageType, text: 'não quero mais receber mensagens' })
    assert.equal(media.body.optOutReview, undefined, `${messageType}: base já não revisava`)
    assert.equal(scheduledReplies, 1)
  }
  const plain = await storedUazapi({ messageType: 'DocumentMessage', text: 'segue o contrato' })
  assert.deepEqual(plain.body, { ok: true })
  assert.equal(scheduledReplies, 1)
})

test('webhook UazAPI: texto com mediaType de mídia continua texto e continua indo para a revisão de opt-out', async () => {
  const link = await storedUazapi({ messageType: 'ExtendedTextMessage', mediaType: 'image', text: 'não quero mais receber mensagens' })
  assert.equal(link.rows[0].messageType, 'text')
  assert.equal(link.rows[0].mediaUrl, null)
  assert.equal(link.body.optOutReview, true)
  const doc = await storedUazapi({ messageType: 'Conversation', mediaType: 'document', text: 'oi' })
  assert.deepEqual([doc.rows[0].messageType, doc.rows[0].mediaUrl], ['text', null])
})
