import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractUazapi,
  isUazapiV2Envelope,
  readUazapiInstanceToken,
} from '../src/lib/whatsapp/uazapi-webhook'
import { canonicalUazapiPhone, phoneLookupVariants } from '../src/lib/whatsapp/uazapi-phone'
import {
  fetchUazApiAddressBook,
  maskPhoneForPreview,
  UazApiContactsError,
} from '../src/lib/whatsapp/uazapi-contacts'

const v2Text = {
  EventType: 'messages',
  owner: '5511999999999',
  token: 'TOKEN_DA_INSTANCIA',
  BaseUrl: 'https://servidor.example',
  instanceName: 'Carol',
  message: {
    id: '5511999999999:ABC',
    messageid: 'ABC',
    chatid: '5511888888888@s.whatsapp.net',
    sender: '5511888888888@s.whatsapp.net',
    senderName: 'Maria',
    fromMe: false,
    isGroup: false,
    messageType: 'Conversation',
    text: 'Olá, preciso de ajuda.',
  },
}

test('webhook atual da UazAPI: texto recebido vira mensagem de pessoa', () => {
  assert.equal(isUazapiV2Envelope(v2Text), true)
  assert.equal(readUazapiInstanceToken(v2Text), 'TOKEN_DA_INSTANCIA')
  const parsed = extractUazapi(v2Text)
  assert.ok(parsed)
  assert.equal(parsed.phone, '5511888888888')
  assert.equal(parsed.name, 'Maria')
  assert.equal(parsed.content, 'Olá, preciso de ajuda.')
  assert.equal(parsed.messageType, 'text')
  assert.equal(parsed.externalId, 'ABC')
  assert.equal(parsed.instanceToken, 'TOKEN_DA_INSTANCIA')
})

test('webhook atual: ignora o que nós enviamos, grupo, canal, @lid e outros eventos', () => {
  const withMessage = (patch: Record<string, unknown>) => ({ ...v2Text, message: { ...v2Text.message, ...patch } })
  assert.equal(extractUazapi(withMessage({ fromMe: true })), null)
  assert.equal(extractUazapi(withMessage({ wasSentByApi: true })), null)
  assert.equal(extractUazapi(withMessage({ isGroup: true, chatid: '120363@g.us' })), null)
  assert.equal(extractUazapi(withMessage({ chatid: '999@lid' }))?.phone ?? null, null)
  assert.equal(extractUazapi(withMessage({ chatid: '120363@newsletter' }))?.phone ?? null, null)
  assert.equal(extractUazapi({ ...v2Text, EventType: 'connection' }), null)
  assert.equal(extractUazapi({ ...v2Text, EventType: 'messages_update' }), null)
})

test('webhook atual: tipos de mídia', () => {
  const type = (messageType: string) => extractUazapi({ ...v2Text, message: { ...v2Text.message, messageType, text: '' } })?.messageType
  assert.equal(type('ImageMessage'), 'image')
  assert.equal(type('AudioMessage'), 'audio')
  assert.equal(type('VideoMessage'), 'video')
  assert.equal(type('StickerMessage'), 'sticker')
  assert.equal(type('DocumentMessage'), 'document')
  assert.equal(type('DocumentWithCaptionMessage'), 'document')
  assert.equal(type('Conversation'), undefined) // texto sem texto: ignorado
  assert.equal(extractUazapi(v2Text)?.messageType, 'text')
})

test('token de instância só vem de `token` quando o envelope é o da UazAPI', () => {
  assert.equal(readUazapiInstanceToken({ token: 'x', outro: 1 }), null)
  assert.equal(readUazapiInstanceToken({ instanceToken: ' abc ' }), 'abc')
  assert.equal(readUazapiInstanceToken({ instance: 'inst' }), 'inst')
})

test('formato antigo (Baileys) continua funcionando', () => {
  const legacy = {
    instanceToken: 'OLD',
    data: {
      key: { remoteJid: '5511977777777@s.whatsapp.net', fromMe: false, id: 'K1' },
      pushName: 'João',
      messageType: 'conversation',
      message: { conversation: 'oi' },
    },
  }
  const parsed = extractUazapi(legacy)
  assert.ok(parsed)
  assert.equal(parsed.phone, '5511977777777')
  assert.equal(parsed.content, 'oi')
  assert.equal(parsed.instanceToken, 'OLD')
  assert.equal(extractUazapi({ ...legacy, data: { ...legacy.data, key: { ...legacy.data.key, fromMe: true } } }), null)
  assert.equal(extractUazapi({ hello: 'world' }), null)
})

function mockFetch(pages: unknown[], onCall?: (init: RequestInit) => void) {
  let call = 0
  const original = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    onCall?.(init ?? {})
    const page = pages[Math.min(call++, pages.length - 1)]
    if (page instanceof Response) return page
    return new Response(JSON.stringify(page), { status: 200 })
  }) as typeof fetch
  return () => { globalThis.fetch = original }
}

const cfg = { baseUrl: 'https://servidor.example/', instanceToken: 'SEGREDO' }

test('agenda: pagina, descarta o que não é pessoa e deduplica', async () => {
  const headers: RequestInit[] = []
  const restore = mockFetch([
    {
      contacts: [
        { jid: '5511999990001@s.whatsapp.net', contact_name: 'Ana Souza' },
        { jid: '123@lid', contact_name: 'Sem número' },
        { jid: '120363@g.us', contact_name: 'Grupo' },
      ],
      totalDeviceContacts: 5,
      pagination: { hasMore: true, nextOffset: 3 },
    },
    {
      contacts: [
        { jid: '5511999990001@s.whatsapp.net', contact_FirstName: 'Ana' },
        { jid: '5511999990002@s.whatsapp.net', contact_FirstName: 'Beto' },
      ],
      pagination: { hasMore: false },
    },
  ], init => headers.push(init))
  try {
    const result = await fetchUazApiAddressBook(cfg, { pageSize: 3 })
    assert.equal(result.received, 5)
    assert.equal(result.totalDeviceContacts, 5)
    assert.deepEqual(result.contacts.map(c => c.phone), ['5511999990001', '5511999990002'])
    assert.equal(result.contacts[0].name, 'Ana Souza')
    assert.equal(result.contacts[1].name, 'Beto')
    assert.equal(result.rejected.semTelefone, 1)
    assert.equal(result.rejected.naoPessoa, 1)
    assert.equal(result.duplicados, 1)
    assert.equal(result.truncated, false)
    assert.equal((headers[0].headers as Record<string, string>).token, 'SEGREDO')
    assert.deepEqual(JSON.parse(String(headers[0].body)), { limit: 3, offset: 0, contactScope: 'address_book' })
    assert.deepEqual(JSON.parse(String(headers[1].body)), { limit: 3, offset: 3, contactScope: 'address_book' })
  } finally {
    restore()
  }
})

test('agenda: não entra em laço infinito se a UazAPI repetir a página', async () => {
  let calls = 0
  const restore = mockFetch([{ contacts: [{ jid: '5511999990001@s.whatsapp.net' }], pagination: { hasMore: true, nextOffset: 0 } }], () => { calls++ })
  try {
    const result = await fetchUazApiAddressBook(cfg, { pageSize: 1 })
    assert.equal(calls, 1)
    assert.equal(result.contacts.length, 1)
  } finally {
    restore()
  }
})

test('agenda: respeita o teto de segurança e avisa que cortou', async () => {
  const restore = mockFetch([{
    contacts: [{ jid: '5511999990001@s.whatsapp.net' }, { jid: '5511999990002@s.whatsapp.net' }],
    pagination: { hasMore: true, nextOffset: 2 },
  }, {
    contacts: [{ jid: '5511999990003@s.whatsapp.net' }, { jid: '5511999990004@s.whatsapp.net' }],
    pagination: { hasMore: true, nextOffset: 4 },
  }])
  try {
    const result = await fetchUazApiAddressBook(cfg, { pageSize: 2, maxContacts: 4 })
    assert.equal(result.contacts.length, 4)
    assert.equal(result.truncated, true)
  } finally {
    restore()
  }
})

test('agenda: erro da UazAPI não vaza o token', async () => {
  const restore = mockFetch([new Response('{"error":"token SEGREDO inválido"}', { status: 401 })])
  try {
    await assert.rejects(fetchUazApiAddressBook(cfg), (err: unknown) => {
      assert.ok(err instanceof UazApiContactsError)
      assert.equal(err.status, 401)
      assert.ok(!err.message.includes('SEGREDO'))
      return true
    })
  } finally {
    restore()
  }
})

test('prévia esconde o miolo do telefone', () => {
  assert.equal(maskPhoneForPreview('5511999990001'), '+5511•••••0001')
  assert.equal(maskPhoneForPreview('12345'), '••••')
})

test('telefone canônico: celular antigo sem o 9, fixo e estrangeiro', () => {
  assert.equal(canonicalUazapiPhone('553188887777'), '5531988887777')
  assert.equal(canonicalUazapiPhone('5531988887777'), '5531988887777')
  assert.equal(canonicalUazapiPhone('551133334444'), null)
  assert.equal(canonicalUazapiPhone('351912345678'), '351912345678')
  assert.equal(canonicalUazapiPhone('abc'), null)
  assert.deepEqual(phoneLookupVariants('5531988887777'), ['5531988887777', '553188887777'])
  assert.deepEqual(phoneLookupVariants('351912345678'), ['351912345678'])
  assert.deepEqual(phoneLookupVariants('553188887777'), ['553188887777', '5531988887777'])
  assert.deepEqual(phoneLookupVariants('551133334444'), ['551133334444'])
})

test('webhook atual: JID de 12 dígitos grava o mesmo número que a importação', () => {
  const parsed = extractUazapi({ ...v2Text, message: { ...v2Text.message, chatid: '553188887777@s.whatsapp.net' } })
  assert.equal(parsed?.phone, '5531988887777')
})

test('webhook atual: reação, protocolo e mensagem vazia são ignorados', () => {
  const kind = (messageType: string, text = '') => extractUazapi({ ...v2Text, message: { ...v2Text.message, messageType, text } })
  assert.equal(kind('ReactionMessage'), null)
  assert.equal(kind('ProtocolMessage'), null)
  assert.equal(kind('LocationMessage'), null)
  // Figurinha agora grava como 'sticker' (antes virava 'image'): a bolha mostra figurinha pequena e a lista, o rótulo certo.
  assert.equal(kind('StickerMessage')?.messageType, 'sticker')
  assert.equal(kind('ExtendedTextMessage', 'oi')?.messageType, 'text')
})

test('webhook atual: chat @lid usa sender_pn quando a UazAPI resolve o número', () => {
  const withLid = (extra: Record<string, unknown>) => extractUazapi({ ...v2Text, message: { ...v2Text.message, chatid: '999@lid', ...extra } })
  assert.equal(withLid({ sender_pn: '5511955554444@s.whatsapp.net' })?.phone, '5511955554444')
  assert.equal(withLid({})?.phone ?? null, null)
})

test('webhook: a empresa é resolvida pelo mesmo token que autentica', () => {
  const body = { ...v2Text, instanceToken: 'A', token: 'B' }
  assert.equal(readUazapiInstanceToken(body), 'A')
  assert.equal(extractUazapi(body)?.instanceToken, 'A')
})

test('agenda: começa no offset pedido e devolve onde continuar quando corta', async () => {
  const calls: RequestInit[] = []
  const restore = mockFetch([{
    contacts: [{ jid: '5511999990001@s.whatsapp.net' }, { jid: '5511999990002@s.whatsapp.net' }],
    pagination: { hasMore: true, nextOffset: 502 },
  }], init => calls.push(init))
  try {
    const result = await fetchUazApiAddressBook(cfg, { pageSize: 2, maxContacts: 2, startOffset: 500 })
    assert.deepEqual(JSON.parse(String(calls[0].body)), { limit: 2, offset: 500, contactScope: 'address_book' })
    assert.equal(result.truncated, true)
    assert.equal(result.nextOffset, 502)
  } finally {
    restore()
  }
})

test('agenda: totalRecords maior que o lido marca como parcial mesmo sem hasMore', async () => {
  const restore = mockFetch([{
    contacts: [{ jid: '5511999990001@s.whatsapp.net' }],
    pagination: { hasMore: false, totalRecords: 3000 },
  }])
  try {
    const result = await fetchUazApiAddressBook(cfg)
    assert.equal(result.truncated, true)
    assert.equal(result.nextOffset, 1)
  } finally {
    restore()
  }
})

test('agenda: prazo total esgotado corta e avisa', async () => {
  const restore = mockFetch([{
    contacts: [{ jid: '5511999990001@s.whatsapp.net' }],
    pagination: { hasMore: true, nextOffset: 1 },
  }])
  try {
    const result = await fetchUazApiAddressBook(cfg, { pageSize: 1, deadlineMs: 0 })
    assert.equal(result.truncated, true)
    assert.equal(result.nextOffset, 1)
  } finally {
    restore()
  }
})

test('agenda: página vazia depois do offset não vira "parcial" para sempre (totalRecords inconsistente)', async () => {
  const restore = mockFetch([{ contacts: [], pagination: { hasMore: false, totalRecords: 100 } }])
  try {
    const result = await fetchUazApiAddressBook(cfg, { startOffset: 10 })
    assert.equal(result.truncated, false)
    assert.equal(result.nextOffset, null)
  } finally {
    restore()
  }
})

test('agenda: hasMore sem avançar o offset avisa que ficou parcial, sem cursor', async () => {
  const restore = mockFetch([{ contacts: [{ jid: '5511999990001@s.whatsapp.net' }], pagination: { hasMore: true, nextOffset: 0 } }])
  try {
    const result = await fetchUazApiAddressBook(cfg, { pageSize: 1 })
    assert.equal(result.truncated, true)
    assert.equal(result.nextOffset, null)
  } finally {
    restore()
  }
})

test('agenda: cursor segue o offset da UazAPI quando ela filtra itens da página', async () => {
  const restore = mockFetch([{
    contacts: Array.from({ length: 8 }, (_, i) => ({ jid: `551199999${String(i).padStart(4, '0')}@s.whatsapp.net` })),
    pagination: { hasMore: true, nextOffset: 10 },
  }])
  try {
    const result = await fetchUazApiAddressBook(cfg, { pageSize: 10, maxContacts: 8 })
    assert.equal(result.truncated, true)
    assert.equal(result.nextOffset, 10)
  } finally {
    restore()
  }
})

test('variantes do 9 só valem quando o assinante começa em 6 a 9; ptt é áudio; edição é ignorada', () => {
  assert.deepEqual(phoneLookupVariants('5531931234567'), ['5531931234567'])
  assert.deepEqual(phoneLookupVariants('5531988887777'), ['5531988887777', '553188887777'])
  const type = (messageType: string, text = '') => extractUazapi({ ...v2Text, message: { ...v2Text.message, messageType, text } })
  assert.equal(type('PttMessage')?.messageType, 'audio')
  assert.equal(type('EditedMessage', 'corrigido'), null)
})

test('agenda: falha numa página depois de ler outras devolve o parcial com cursor', async () => {
  const restore = mockFetch([
    { contacts: [{ jid: '5511999990001@s.whatsapp.net' }], pagination: { hasMore: true, nextOffset: 1 } },
    new Response('{}', { status: 500 }),
  ])
  try {
    const result = await fetchUazApiAddressBook(cfg, { pageSize: 1 })
    assert.equal(result.contacts.length, 1)
    assert.equal(result.truncated, true)
    assert.equal(result.nextOffset, 1)
  } finally {
    restore()
  }
})

test('agenda: falha na primeira página continua sendo erro', async () => {
  const restore = mockFetch([new Response('{}', { status: 500 })])
  try {
    await assert.rejects(fetchUazApiAddressBook(cfg), UazApiContactsError)
  } finally {
    restore()
  }
})
