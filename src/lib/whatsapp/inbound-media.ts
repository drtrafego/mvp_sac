/**
 * Mídia recebida pelo WhatsApp (Meta Cloud API) que não é áudio: imagem, vídeo,
 * documento e figurinha, mais as mensagens sem arquivo (localização, contato e
 * reação). Tudo aqui é função pura e trata o payload do webhook como entrada
 * externa não confiável.
 *
 * O marcador gravado em whatsapp_messages.media_url é `wa-file:<id>`. Ele NÃO
 * reaproveita `wa-media:`, que dispara os fluxos de IA e transcrição só de
 * áudio. Para documento, o nome do arquivo pode vir depois do id, codificado:
 * `wa-file:<id>:<nome%20codificado>` (o webhook é o único lugar em que a Meta
 * informa o nome; o endpoint de mídia da Meta não devolve).
 */

const META_MEDIA_ID = /^\d{5,60}$/
const SAFE_MIME = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i

export const FILE_MEDIA_PREFIX = 'wa-file:'
export const MAX_CAPTION_LENGTH = 1000
export const MAX_FILENAME_LENGTH = 200
const MAX_INFO_TEXT = 200
const MAX_CONTACT_NAMES = 5

/** Tipos da Meta que viram arquivo baixável no Inbox. */
export const INBOUND_FILE_TYPES = ['image', 'video', 'document', 'sticker'] as const
export type InboundFileType = typeof INBOUND_FILE_TYPES[number]

/** Tipos da Meta sem arquivo: viram uma linha de texto legível. */
export const INBOUND_INFO_TYPES = ['location', 'contacts', 'reaction'] as const
export type InboundInfoType = typeof INBOUND_INFO_TYPES[number]

/**
 * A Cloud API usa `unsupported` quando não entrega o conteúdo original ao
 * webhook. Isso não é um arquivo baixável: os códigos conhecidos distinguem
 * tipo não suportado (131051) de mensagem temporariamente indisponível
 * (131060). Nunca inclui o texto bruto de `errors`, que é entrada externa.
 */
export function describeUnsupportedMetaMessage(msg: unknown): string | null {
  const message = asRecord(msg)
  if (!message || message.type !== 'unsupported') return null

  const errors = Array.isArray(message.errors) ? message.errors : []
  const firstError = asRecord(errors[0])
  const rawCode = firstError?.code
  const code = typeof rawCode === 'number' && Number.isSafeInteger(rawCode)
    ? rawCode
    : typeof rawCode === 'string' && /^\d{1,9}$/.test(rawCode)
      ? Number(rawCode)
      : null

  if (code === 131060) {
    return '⚠️ Mensagem indisponível na API do WhatsApp. Abra o WhatsApp Business para ver o conteúdo original.'
  }
  if (code === 131051) {
    return '⚠️ Tipo de mensagem não suportado pela API do WhatsApp. Abra o WhatsApp Business para ver o conteúdo original.'
  }
  return '⚠️ Mensagem não disponibilizada pela API do WhatsApp. Abra o WhatsApp Business para ver o conteúdo original.'
}

export function isInboundFileType(value: unknown): value is InboundFileType {
  return typeof value === 'string' && (INBOUND_FILE_TYPES as readonly string[]).includes(value)
}

export function isInboundInfoType(value: unknown): value is InboundInfoType {
  return typeof value === 'string' && (INBOUND_INFO_TYPES as readonly string[]).includes(value)
}

/** Mesma regra de id do áudio: só dígitos, 5 a 60. */
export function isValidMetaMediaId(value: unknown): value is string {
  return typeof value === 'string' && META_MEDIA_ID.test(value)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

// Controles C0/C1/DEL, separadores de linha Unicode e os caracteres bidi que
// invertem a leitura (usados para disfarçar extensão de arquivo).
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069\u200B\u200E\u200F\uFEFF]/g

/** Surrogate solto vira U+FFFD: encodeURIComponent lança com ele e o webhook não pode dar 500 por conteúdo de mídia. */
function wellFormed(value: string): string {
  return typeof value.toWellFormed === 'function' ? value.toWellFormed() : value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

/** Texto de legenda: sem caracteres de controle (a quebra de linha fica), até `max`. */
export function sanitizeCaption(value: unknown, max = MAX_CAPTION_LENGTH): string | null {
  if (typeof value !== 'string') return null
  const text = wellFormed(value)
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(CONTROL_CHARS, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!text) return null
  return Array.from(text).slice(0, max).join('').trim() || null
}

/** Nome de arquivo: uma linha só, sem barra, sem controle, até `max` caracteres. */
export function sanitizeFilename(value: unknown, max = MAX_FILENAME_LENGTH): string | null {
  if (typeof value !== 'string') return null
  const name = wellFormed(value)
    .replace(CONTROL_CHARS, '')
    .replace(/[\n\r\t]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
  if (!name) return null
  return Array.from(name).slice(0, max).join('').trim() || null
}

function cleanMime(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const base = value.split(';')[0]?.trim().toLowerCase() ?? ''
  return SAFE_MIME.test(base) ? base : null
}

export interface MetaFileMedia {
  /** Id da mídia na Meta; null quando o payload trouxe um id inválido. */
  id: string | null
  caption: string | null
  filename: string | null
  mime: string | null
}

/**
 * Lê image/video/document/sticker do payload da Meta. Devolve null só quando o
 * tipo não é de arquivo ou o objeto do tipo não existe. Id inválido não perde a
 * legenda: o id vem null e o chamador decide.
 */
export function extractMetaFileMedia(msg: unknown): MetaFileMedia | null {
  const message = asRecord(msg)
  if (!message || !isInboundFileType(message.type)) return null
  const node = asRecord(message[message.type])
  if (!node) return null
  return {
    id: isValidMetaMediaId(node.id) ? node.id : null,
    caption: sanitizeCaption(node.caption),
    filename: message.type === 'document' ? sanitizeFilename(node.filename) : null,
    mime: cleanMime(node.mime_type),
  }
}

/** Valor para media_url. Sem id válido não há marcador. */
export function fileMediaMarker(id: string | null | undefined, filename?: string | null): string | null {
  if (!isValidMetaMediaId(id)) return null
  const name = sanitizeFilename(filename)
  if (!name) return `${FILE_MEDIA_PREFIX}${id}`
  try {
    return `${FILE_MEDIA_PREFIX}${id}:${encodeURIComponent(name)}`
  } catch {
    return `${FILE_MEDIA_PREFIX}${id}`
  }
}

/** True para qualquer valor que comece com o marcador interno (mesmo inválido): nunca pode virar src/href. */
export function isFileMediaMarker(mediaUrl: string | null | undefined): boolean {
  return typeof mediaUrl === 'string' && mediaUrl.startsWith(FILE_MEDIA_PREFIX)
}

// ─── UazAPI (WhatsApp não oficial) ────────────────────────────────────────────
// O marcador do UazAPI é `wa-file:uaz:<id codificado>[:<nome codificado>]`. O
// segundo segmento fixo `uaz` nunca é um id da Meta (só dígitos), então
// fileMediaId() devolve null para ele e a rota nunca manda o token da Meta para
// o UazAPI, nem o contrário. O id do UazAPI é o `messageid` do webhook e pode
// ter `:` (owner:id), por isso vai com encodeURIComponent. O webhook só grava o
// marcador: o arquivo é pedido ao UazAPI (POST /message/download) sob demanda,
// pela rota autenticada do Inbox, porque a URL do payload é um .enc criptografado.

export const UAZAPI_FILE_PREFIX = `${FILE_MEDIA_PREFIX}uaz:`
const UAZAPI_MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/

/** Tipos que o UazAPI pode gravar com marcador: os de arquivo da Meta mais áudio (o áudio da Meta usa `wa-media:`). */
export const UAZAPI_FILE_TYPES = [...INBOUND_FILE_TYPES, 'audio'] as const
export type UazapiFileType = typeof UAZAPI_FILE_TYPES[number]

export function isUazapiFileType(value: unknown): value is UazapiFileType {
  return typeof value === 'string' && (UAZAPI_FILE_TYPES as readonly string[]).includes(value)
}

export function isValidUazapiMessageId(value: unknown): value is string {
  return typeof value === 'string' && UAZAPI_MESSAGE_ID.test(value)
}

/** Valor para media_url de mídia do UazAPI. Sem id seguro não há marcador. */
export function uazapiFileMarker(id: string | null | undefined, filename?: string | null): string | null {
  if (!isValidUazapiMessageId(id)) return null
  const name = sanitizeFilename(filename)
  try {
    return name
      ? `${UAZAPI_FILE_PREFIX}${encodeURIComponent(id)}:${encodeURIComponent(name)}`
      : `${UAZAPI_FILE_PREFIX}${encodeURIComponent(id)}`
  } catch {
    return `${UAZAPI_FILE_PREFIX}${encodeURIComponent(id)}`
  }
}

/** True para marcador do UazAPI (mesmo inválido). */
export function isUazapiFileMarker(mediaUrl: string | null | undefined): boolean {
  return typeof mediaUrl === 'string' && mediaUrl.startsWith(UAZAPI_FILE_PREFIX)
}

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

/** Id do UazAPI validado a partir do marcador, ou null. */
export function uazapiFileId(mediaUrl: string | null | undefined): string | null {
  if (!isUazapiFileMarker(mediaUrl)) return null
  const first = (mediaUrl as string).slice(UAZAPI_FILE_PREFIX.length).split(':', 1)[0] ?? ''
  const id = decodeSegment(first)
  return isValidUazapiMessageId(id) ? id : null
}

/** Nome do arquivo guardado no marcador do UazAPI, já saneado, ou null. */
export function uazapiFileName(mediaUrl: string | null | undefined): string | null {
  if (!uazapiFileId(mediaUrl)) return null
  const rest = (mediaUrl as string).slice(UAZAPI_FILE_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep < 0) return null
  const decoded = decodeSegment(rest.slice(sep + 1))
  return decoded === null ? null : sanitizeFilename(decoded)
}

/** Id validado a partir do marcador, ou null. */
export function fileMediaId(mediaUrl: string | null | undefined): string | null {
  if (!isFileMediaMarker(mediaUrl)) return null
  const rest = (mediaUrl as string).slice(FILE_MEDIA_PREFIX.length)
  const id = rest.split(':', 1)[0] ?? ''
  return isValidMetaMediaId(id) ? id : null
}

/** Nome do arquivo guardado no marcador (documento), já saneado, ou null. */
export function fileMediaName(mediaUrl: string | null | undefined): string | null {
  if (isUazapiFileMarker(mediaUrl)) return uazapiFileName(mediaUrl)
  if (!fileMediaId(mediaUrl)) return null
  const rest = (mediaUrl as string).slice(FILE_MEDIA_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep < 0) return null
  try {
    return sanitizeFilename(decodeURIComponent(rest.slice(sep + 1)))
  } catch {
    return null
  }
}

/** Endpoint autenticado do SAC. O marcador nunca é exposto como src/href. */
export function inboundFileUrl(messageId: number | null | undefined, mediaUrl: string | null | undefined): string | null {
  if (typeof messageId !== 'number' || !Number.isSafeInteger(messageId) || messageId <= 0 || (!fileMediaId(mediaUrl) && !uazapiFileId(mediaUrl))) return null
  return `/api/inbox/messages/${messageId}/media`
}

const KIND_LABELS: Record<InboundFileType, string> = {
  image: 'Imagem',
  video: 'Vídeo',
  document: 'Documento',
  sticker: 'Figurinha',
}

/** Rótulo curto para mídia sem legenda ("Imagem", "Vídeo", "Documento", "Figurinha"). */
export function fileKindLabel(messageType: string | null | undefined): string | null {
  return isInboundFileType(messageType) ? KIND_LABELS[messageType] : null
}

const PREVIEW_LABELS: Record<string, string> = {
  image: '📷 Imagem',
  video: '🎥 Vídeo',
  document: '📄 Documento',
  sticker: '🏷️ Figurinha',
  audio: '🎤 Áudio',
  location: '📍 Localização',
  contacts: '👤 Contato',
  reaction: '👍 Reação',
  unsupported: '⚠️ Mensagem indisponível',
}

/** Prévia da lista de conversas quando a última mensagem não tem texto. */
export function previewLabelForType(messageType: string | null | undefined): string | null {
  return typeof messageType === 'string' ? PREVIEW_LABELS[messageType] ?? null : null
}

function finiteNumber(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

function coordinate(value: unknown, limit: number): string | null {
  const n = finiteNumber(value)
  if (n === null || Math.abs(n) > limit) return null
  return String(Number(n.toFixed(6)))
}

function looksLikePhone(name: string): boolean {
  // Contato salvo só com o número: o nome É o telefone de terceiro.
  return /^[\d\s+()\-.]+$/.test(name) && name.replace(/\D/g, '').length >= 6
}

// Telefone de terceiro escrito dentro do nome ("Maria 11 98888-7777"): sequência com 8 ou mais dígitos sai do texto gravado.
function maskPhoneLikeDigits(name: string): string {
  return name
    .replace(/[+(]?\d[\d\s().\-]*\d/g, run => (run.replace(/\D/g, '').length >= 8 ? ' ' : run))
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–,.:;()]+|[\s\-–,:;(]+$/g, '')
    .trim()
}

function contactName(entry: unknown): string | null {
  const name = asRecord(asRecord(entry)?.name)
  if (!name) return null
  const formatted = oneLine(name.formatted_name)
    ?? oneLine([name.first_name, name.middle_name, name.last_name].filter(v => typeof v === 'string' && v.trim()).join(' '))
  if (!formatted) return null
  const masked = maskPhoneLikeDigits(formatted)
  if (!masked || looksLikePhone(masked)) return null
  return masked
}

function oneLine(value: unknown): string | null {
  const text = sanitizeCaption(value, MAX_INFO_TEXT)
  return text ? text.replace(/\s+/g, ' ') : null
}

/**
 * Texto curto em pt-BR para location, contacts e reaction. Nunca inclui telefone
 * de terceiros (contato compartilhado: só o nome). Devolve null para os demais tipos.
 */
export function describeNonMediaMessage(msg: unknown): string | null {
  const message = asRecord(msg)
  if (!message) return null

  if (message.type === 'location') {
    const loc = asRecord(message.location)
    const lat = coordinate(loc?.latitude, 90)
    const lng = coordinate(loc?.longitude, 180)
    const place = oneLine(loc?.name) ?? oneLine(loc?.address)
    const coords = lat !== null && lng !== null ? `(${lat}, ${lng})` : null
    if (place && coords) return `📍 Localização: ${place} ${coords}`
    if (place) return `📍 Localização: ${place}`
    if (coords) return `📍 Localização ${coords}`
    return '📍 Localização compartilhada'
  }

  if (message.type === 'contacts') {
    const entries = Array.isArray(message.contacts) ? message.contacts : []
    const names = entries.map(contactName).filter((n): n is string => Boolean(n))
    const total = entries.length
    if (names.length === 0) return total > 1 ? `👤 ${total} contatos compartilhados` : '👤 Contato compartilhado'
    const shown = names.slice(0, MAX_CONTACT_NAMES).join(', ')
    const extra = total - Math.min(names.length, MAX_CONTACT_NAMES)
    const suffix = extra > 0 ? ` e mais ${extra}` : ''
    return `👤 ${total > 1 ? 'Contatos compartilhados' : 'Contato compartilhado'}: ${shown}${suffix}`
  }

  if (message.type === 'reaction') {
    const reaction = asRecord(message.reaction)
    const emoji = sanitizeCaption(reaction?.emoji, 16)?.replace(/\s+/g, '')
    return emoji ? `Reagiu com ${emoji}` : 'Removeu a reação'
  }

  return null
}

const ALLOWED_HOST_SUFFIXES = ['facebook.com', 'fbcdn.net', 'whatsapp.net']

/**
 * Host de download devolvido pela Meta. Mesma lista da rota de áudio: HTTPS,
 * porta 443, sem credencial na URL, só domínios Meta/WhatsApp.
 */
export function isAllowedMetaMediaUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || (url.port !== '' && url.port !== '443') || url.username || url.password) return false
    const host = url.hostname.toLowerCase()
    return ALLOWED_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
      || host === 'lookaside.fbsbx.com'
  } catch {
    return false
  }
}

const FALLBACK_TYPE = 'application/octet-stream'

/**
 * Content-Type vai para um cabeçalho de resposta: só aceita tipo/subtipo seguro,
 * do grupo certo para o tipo da mensagem. SVG fica de fora porque, aberto direto
 * na nossa origem, executaria script.
 */
export function contentTypeFor(messageType: UazapiFileType, value: unknown): string {
  if (typeof value !== 'string') return FALLBACK_TYPE
  const mime = value.split(';')[0]?.trim().toLowerCase() ?? ''
  if (messageType === 'image' || messageType === 'sticker') {
    return /^image\/[a-z0-9.+-]+$/.test(mime) && mime !== 'image/svg+xml' ? mime : FALLBACK_TYPE
  }
  if (messageType === 'video') {
    return /^video\/[a-z0-9.+-]+$/.test(mime) ? mime : FALLBACK_TYPE
  }
  if (messageType === 'audio') {
    return /^audio\/[a-z0-9.+-]+$/.test(mime) ? mime : FALLBACK_TYPE
  }
  return /^(?:application|text)\/[a-z0-9.+-]+$/.test(mime) ? mime : FALLBACK_TYPE
}

const EXTENSION_BY_MIME: Record<string, string> = {
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/zip': '.zip',
}

/** RFC 5987: encodeURIComponent deixa passar ' ( ) *, que não podem ir cruas no filename*. */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
}

export function documentDisposition(storedName: string | null, contentType: string, messageId: number): string {
  const safe = sanitizeFilename(storedName) ?? `documento-${messageId}${EXTENSION_BY_MIME[contentType] ?? ''}`
  return `attachment; filename*=UTF-8''${encodeRfc5987(safe)}`
}
