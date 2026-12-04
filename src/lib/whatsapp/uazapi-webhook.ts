import { normalizeUazapiJid } from './jid'
import { canonicalUazapiPhone } from './uazapi-phone'

/**
 * Leitura do webhook de mensagens da UazAPI.
 *
 * Existem dois formatos na natureza:
 * - o atual da UazAPI (docs.uazapi.com, evento `messages`): envelope com
 *   `EventType`, `owner`, `token` (token da instância) e `message.{chatid,
 *   messageid, fromMe, isGroup, messageType, text, senderName}`;
 * - o formato antigo, no estilo Baileys, que o SAC já aceitava
 *   (`data.key.remoteJid`, `instanceToken`).
 * Os dois ficam suportados. Só mensagem RECEBIDA de pessoa vira lead/mensagem:
 * enviada por nós (fromMe / API), grupo, canal e identificador @lid sem número
 * são ignorados.
 */

export interface UazapiInbound {
  phone: string | null
  name: string | null
  content: string | null
  mediaUrl: null
  messageType: string
  externalId: string | null
  instanceToken: string | null
  optOutRequested: false
  provider: 'uazapi'
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Envelope atual da UazAPI: `EventType` + `token` na raiz. */
export function isUazapiV2Envelope(body: Record<string, unknown>): boolean {
  return typeof body.EventType === 'string' && typeof body.token === 'string'
}

/** Token da instância que o payload declara, em qualquer um dos formatos. */
export function readUazapiInstanceToken(body: Record<string, unknown>): string | null {
  const legacy = str(body.instanceToken) ?? str(body.instance)
  if (legacy) return legacy
  return isUazapiV2Envelope(body) ? str(body.token) : null
}

type V2Kind = 'text' | 'image' | 'audio' | 'video' | null

/**
 * Lista branca. Reação, revogação, protocolo, enquete e afins não são fala do
 * cliente: viram null e a mensagem é ignorada (não cria lead nem aciona a IA).
 */
function classifyV2Message(rawType: string | null, text: string | null): V2Kind {
  const type = (rawType ?? '').toLowerCase()
  if (type.includes('reaction') || type.includes('protocol') || type.includes('revoke') || type.includes('edited')) return null
  if (type.includes('image') || type.includes('sticker')) return 'image'
  if (type.includes('audio') || type.includes('ptt')) return 'audio'
  if (type.includes('video')) return 'video'
  return text ? 'text' : null
}

/** Telefone do chat: JID numérico; para @lid usa o número resolvido pela UazAPI, quando houver. */
function resolveV2Phone(message: Record<string, unknown>, chatid: string): string | null {
  let digits = normalizeUazapiJid(chatid).phone
  if (!digits && chatid.toLowerCase().endsWith('@lid')) {
    const resolved = str(message.sender_pn)
    if (resolved) digits = normalizeUazapiJid(resolved).phone
  }
  if (!digits) return null
  return canonicalUazapiPhone(digits) ?? digits
}

export function extractUazapiV2(body: Record<string, unknown>): UazapiInbound | null {
  const eventType = str(body.EventType)
  if (eventType && eventType.toLowerCase() !== 'messages') return null
  const message = body.message
  if (!isObject(message)) return null
  if (message.fromMe === true || message.wasSentByApi === true || message.isGroup === true) return null

  const chatid = str(message.chatid)
  if (!chatid) return null
  const text = str(message.text)
  const kind = classifyV2Message(str(message.messageType), text)
  if (!kind) return null

  return {
    phone: resolveV2Phone(message, chatid),
    name: str(message.senderName),
    content: text,
    mediaUrl: null,
    messageType: kind,
    externalId: str(message.messageid) ?? str(message.id),
    instanceToken: readUazapiInstanceToken(body),
    optOutRequested: false,
    provider: 'uazapi',
  }
}

export function extractUazapiLegacy(body: Record<string, unknown>): UazapiInbound | null {
  const data = body.data
  if (!isObject(data)) return null
  const key = data.key
  if (!isObject(key) || key.fromMe === true) return null
  const remoteJid = str(key.remoteJid)
  if (!remoteJid) return null

  const legacyDigits = normalizeUazapiJid(remoteJid).phone
  const phone = legacyDigits ? (canonicalUazapiPhone(legacyDigits) ?? legacyDigits) : null
  const msgObj = isObject(data.message) ? data.message : undefined
  const msgType = str(data.messageType) ?? 'conversation'

  let content: string | null = null
  let messageType = 'text'
  if (msgType === 'conversation' || msgType === 'extendedTextMessage') {
    content = str(msgObj?.conversation) ?? (isObject(msgObj?.extendedTextMessage) ? str(msgObj.extendedTextMessage.text) : null)
  } else if (msgType === 'imageMessage') {
    messageType = 'image'
  } else if (msgType === 'audioMessage') {
    messageType = 'audio'
  } else if (msgType === 'videoMessage') {
    messageType = 'video'
  }

  return {
    phone,
    name: str(data.pushName),
    content,
    mediaUrl: null,
    messageType,
    externalId: str(key.id),
    instanceToken: readUazapiInstanceToken(body),
    optOutRequested: false,
    provider: 'uazapi',
  }
}

export function extractUazapi(body: Record<string, unknown>): UazapiInbound | null {
  if (isUazapiV2Envelope(body) || isObject(body.message)) {
    const modern = extractUazapiV2(body)
    if (modern || isUazapiV2Envelope(body)) return modern
  }
  return extractUazapiLegacy(body)
}
