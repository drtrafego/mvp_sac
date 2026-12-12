import { normalizeUazapiJid } from './jid'
import { canonicalUazapiPhone } from './uazapi-phone'
import { sanitizeCaption, sanitizeFilename, uazapiFileMarker } from './inbound-media'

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
 *
 * Mídia (imagem, figurinha, vídeo, documento e áudio): o webhook NÃO baixa nada.
 * A URL do payload (`content.URL`) é um .enc criptografado e não serve. Grava-se
 * o marcador `wa-file:uaz:<messageid>[:<nome>]` em media_url (ver inbound-media.ts)
 * e a rota autenticada do Inbox pede o arquivo decodificado ao UazAPI
 * (POST /message/download) quando alguém abre a mensagem.
 */

export interface UazapiInbound {
  phone: string | null
  name: string | null
  content: string | null
  /** Marcador `wa-file:uaz:...` quando é mídia com id seguro; senão null. */
  mediaUrl: string | null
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

/** `content` da mensagem de mídia: objeto, ou JSON em texto (a UazAPI manda das duas formas). */
function contentObject(value: unknown): Record<string, unknown> | null {
  if (isObject(value)) return value
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(value)
      return isObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

type MediaKind = 'image' | 'sticker' | 'video' | 'document' | 'audio'

function isMediaKind(kind: string | null): kind is MediaKind {
  return kind === 'image' || kind === 'sticker' || kind === 'video' || kind === 'document' || kind === 'audio'
}

function fileNameOf(...sources: Array<Record<string, unknown> | null>): string | null {
  for (const source of sources) {
    if (!source) continue
    for (const key of ['fileName', 'filename', 'title']) {
      const name = sanitizeFilename(source[key])
      if (name) return name
    }
  }
  return null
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

type V2Kind = 'text' | MediaKind | null

function isIgnoredTag(tag: string): boolean {
  return tag.includes('reaction') || tag.includes('protocol') || tag.includes('revoke') || tag.includes('edited')
}

function mediaKindOf(tag: string): MediaKind | null {
  if (tag.includes('sticker')) return 'sticker'
  if (tag.includes('image')) return 'image'
  if (tag.includes('audio') || tag.includes('ptt') || tag.includes('voice')) return 'audio'
  if (tag.includes('video')) return 'video'
  if (tag.includes('document')) return 'document'
  return null
}

// messageType que o UazAPI usa para texto. Se ele disser isto, `mediaType` NUNCA reclassifica a mensagem
// (link com prévia pode vir com mediaType preenchido e continua sendo texto, com a revisão de possível opt-out).
const TEXT_TYPES = new Set([
  'conversation', 'extendedtextmessage', 'textmessage', 'text', 'chat',
  'buttonsresponsemessage', 'listresponsemessage', 'templatebuttonreplymessage', 'interactiveresponsemessage',
])

/**
 * Lista branca. Reação, revogação, protocolo, enquete e afins não são fala do
 * cliente: viram null e a mensagem é ignorada (não cria lead nem aciona a IA).
 * O tipo vem de `messageType` (ex.: ImageMessage). `mediaType` (ex.: image, ptt)
 * só vale quando `messageType` vem vazio ou desconhecido, nunca para texto.
 */
function classifyV2Message(rawType: string | null, rawMediaType: string | null, text: string | null): V2Kind {
  const type = (rawType ?? '').toLowerCase()
  const mediaType = (rawMediaType ?? '').toLowerCase()
  // Para tipo de texto, mediaType é ignorado por inteiro (igual à base, que só olhava messageType).
  const usableMediaType = TEXT_TYPES.has(type) ? '' : mediaType
  if (isIgnoredTag(type) || isIgnoredTag(usableMediaType)) return null
  const media = mediaKindOf(type) ?? mediaKindOf(usableMediaType)
  if (media) return media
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
  const kind = classifyV2Message(str(message.messageType), str(message.mediaType), text)
  if (!kind) return null

  const externalId = str(message.messageid) ?? str(message.id)
  const file = isMediaKind(kind) ? contentObject(message.content) : null
  // Legenda: `text` como sempre; se a UazAPI só a mandou dentro de `content`, usa essa.
  const content = text ?? (file ? sanitizeCaption(file.caption) : null)
  const mediaUrl = isMediaKind(kind)
    ? uazapiFileMarker(externalId, kind === 'document' ? fileNameOf(file, message) : null)
    : null

  return {
    phone: resolveV2Phone(message, chatid),
    name: str(message.senderName),
    content,
    mediaUrl,
    messageType: kind,
    externalId,
    instanceToken: readUazapiInstanceToken(body),
    optOutRequested: false,
    provider: 'uazapi',
  }
}

const LEGACY_MEDIA: Record<string, MediaKind | undefined> = {
  imageMessage: 'image',
  stickerMessage: 'sticker',
  videoMessage: 'video',
  documentMessage: 'document',
  documentWithCaptionMessage: 'document',
  audioMessage: 'audio',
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
  let mediaUrl: string | null = null
  const externalId = str(key.id)
  if (msgType === 'conversation' || msgType === 'extendedTextMessage') {
    content = str(msgObj?.conversation) ?? (isObject(msgObj?.extendedTextMessage) ? str(msgObj.extendedTextMessage.text) : null)
  } else {
    const kind = Object.hasOwn(LEGACY_MEDIA, msgType) ? LEGACY_MEDIA[msgType] : undefined
    if (kind) {
      messageType = kind
      // documentWithCaptionMessage embrulha o documentMessage.
      const wrapped = isObject(msgObj?.documentWithCaptionMessage) && isObject(msgObj.documentWithCaptionMessage.message)
        ? msgObj.documentWithCaptionMessage.message
        : null
      const own = msgObj?.[msgType]
      const node = isObject(wrapped?.documentMessage) ? wrapped.documentMessage
        : isObject(own) ? own
        : null
      content = node ? sanitizeCaption(node.caption) : null
      mediaUrl = uazapiFileMarker(externalId, kind === 'document' ? fileNameOf(node) : null)
    }
  }

  return {
    phone,
    name: str(data.pushName),
    content,
    mediaUrl,
    messageType,
    externalId,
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
