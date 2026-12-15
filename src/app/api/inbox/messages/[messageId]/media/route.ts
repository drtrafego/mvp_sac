import { and, eq, inArray, or } from 'drizzle-orm'
import { NextResponse } from 'next/server'

import { requireCompany } from '@/lib/auth'
import { db } from '@/lib/db'
import { settings, whatsappMessages } from '@/lib/db/schema'
import {
  INBOUND_FILE_TYPES,
  UAZAPI_FILE_TYPES,
  contentTypeFor,
  documentDisposition,
  fileMediaId,
  fileMediaName,
  isAllowedMetaMediaUrl,
  isUazapiFileType,
  uazapiFileId,
  type UazapiFileType,
} from '@/lib/whatsapp/inbound-media'
import {
  isUazapiFileUrlForBase,
  parseUazapiBaseUrl,
  parseUazapiDownloadResult,
  uazapiDownloadEndpoint,
} from '@/lib/whatsapp/uazapi-media'
import { ATTACHMENT_MAX_BYTES } from '@/lib/whatsapp/attachment'
import { resolveUazapiHost, uazapiRequest } from '@/lib/whatsapp/uazapi-network'

// Imagem, vídeo, documento e figurinha recebidos pelo WhatsApp (Meta Cloud API),
// mais imagem, figurinha, vídeo, documento e áudio do provedor UazAPI.
// Mesmo desenho de segurança da rota de áudio: a mensagem precisa ser da empresa
// logada, o token da empresa só vai para o Graph e para hosts da lista, redirect
// nunca é seguido, o tamanho e o tempo são limitados e o corpo é repassado em stream.
// UazAPI (marcador `wa-file:uaz:`): o token da instância da empresa só vai para a
// URL base cadastrada por ela (https, host público) e o arquivo só é baixado do
// MESMO host que a base; o token não vai no download do arquivo.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const PRIVATE_MEDIA_CACHE = 'private, no-store'
const META_API_VERSION = 'v19.0'
const MAX_FILE_BYTES = 25 * 1024 * 1024
// 15 s para a Meta responder (metadados e início do download); depois do início,
// o corpo tem um teto próprio para não cortar um vídeo grande no meio.
const META_TIMEOUT_MS = 15_000
const BODY_TIMEOUT_MS = 60_000
const UNAVAILABLE = 'Mídia indisponível (a Meta guarda a mídia por 30 dias).'
const UAZAPI_UNAVAILABLE = 'Mídia indisponível (o arquivo expirou ou não está mais no servidor do WhatsApp).'
// O UazAPI baixa do WhatsApp e decodifica antes de responder: pode demorar mais que a Meta.
const UAZAPI_DOWNLOAD_TIMEOUT_MS = 30_000
const MAX_DOWNLOAD_JSON_BYTES = 64 * 1024

type Params = { params: Promise<{ messageId: string }> }

function unavailable() {
  return NextResponse.json({ error: UNAVAILABLE }, { status: 404 })
}

function uazapiUnavailable() {
  return NextResponse.json({ error: UAZAPI_UNAVAILABLE }, { status: 404 })
}

function uazapiFailure() {
  return NextResponse.json({ error: 'Não foi possível obter a mídia do WhatsApp (UazAPI).' }, { status: 502 })
}

function metaFailure() {
  return NextResponse.json({ error: 'Não foi possível obter a mídia da Meta.' }, { status: 502 })
}

function tooLarge(maxBytes: number) {
  const limit = maxBytes === ATTACHMENT_MAX_BYTES ? '3 MiB' : '25 MB'
  return NextResponse.json({ error: `Arquivo grande demais para abrir aqui (limite de ${limit}).` }, { status: 413 })
}

function isOverSizeLimit(response: Response, maxBytes: number): boolean {
  const contentLength = response.headers.get('content-length')
  if (contentLength) {
    const size = Number(contentLength)
    if (Number.isFinite(size) && size > maxBytes) return true
  }
  const totalFromRange = response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1]
  return totalFromRange !== undefined && Number(totalFromRange) > maxBytes
}

function limitStream(body: ReadableStream<Uint8Array>, maxBytes: number, onFinished: () => void): ReadableStream<Uint8Array> {
  let totalBytes = 0
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      totalBytes += chunk.byteLength
      if (totalBytes > maxBytes) {
        onFinished()
        controller.error(new Error('Meta media exceeded size limit'))
        return
      }
      controller.enqueue(chunk)
    },
    flush() {
      onFinished()
    },
  }))
}

async function readLimitedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_JSON_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('resposta grande demais')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('sem corpo')
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_DOWNLOAD_JSON_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new Error('resposta grande demais')
    }
    chunks.push(value)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

interface UazapiRequest {
  request: Request
  messageId: number
  maxBytes: number
  messageType: UazapiFileType
  mediaUrl: string | null
  uazapiId: string
  baseUrl: string | null | undefined
  instanceToken: string | null | undefined
}

// Mídia do UazAPI: POST {base}/message/download {"id"} devolve {fileURL, mimetype}
// já decodificado (a URL do payload do webhook é um .enc criptografado).
async function serveUazapiMedia({ request, messageId, maxBytes, messageType, mediaUrl, uazapiId, baseUrl, instanceToken }: UazapiRequest): Promise<Response> {
  const base = parseUazapiBaseUrl(baseUrl)
  const token = instanceToken?.trim()
  if (!base || !token) {
    return NextResponse.json({ error: 'UazAPI não configurada para esta empresa.' }, { status: 409 })
  }
  // O nome do servidor é resolvido uma vez; se qualquer endereço for de rede interna o token não sai, e as duas
  // conexões (download e arquivo) ficam fixadas no endereço validado (sem DNS rebinding).
  const resolved = await resolveUazapiHost(base.hostname)
  if (!resolved.ok) {
    return resolved.reason === 'private'
      ? NextResponse.json({ error: 'UazAPI não configurada para esta empresa.' }, { status: 409 })
      : uazapiFailure()
  }
  const pin = resolved.pin

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), UAZAPI_DOWNLOAD_TIMEOUT_MS)
  const stopTimer = () => { if (timer) clearTimeout(timer); timer = undefined }
  let streamOwnsTimer = false

  try {
    let lookup: Response
    try {
      // Redirect nunca é seguido (uazapiRequest devolve o 3xx): o token só chega ao host validado e fixado.
      lookup = await uazapiRequest(uazapiDownloadEndpoint(base), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', token },
        body: JSON.stringify({ id: uazapiId }),
        signal: controller.signal,
      }, pin)
    } catch {
      return uazapiFailure()
    }
    if (lookup.status === 400 || lookup.status === 404) {
      await lookup.body?.cancel().catch(() => undefined)
      return uazapiUnavailable()
    }
    if (!lookup.ok) {
      controller.abort()
      await lookup.body?.cancel().catch(() => undefined)
      return uazapiFailure()
    }

    let result: ReturnType<typeof parseUazapiDownloadResult>
    try {
      result = parseUazapiDownloadResult(await readLimitedJson(lookup))
    } catch {
      return uazapiFailure()
    }
    // fileURL de outro host, http, com credencial ou porta diferente: recusa e não baixa nada.
    if (!result || !isUazapiFileUrlForBase(result.fileURL, base)) return uazapiFailure()

    // O arquivo decodificado é público no servidor da instância: o token NÃO vai neste pedido.
    const downloadHeaders: Record<string, string> = {}
    const range = request.headers.get('range')
    if (range) downloadHeaders.Range = range

    let download: Response
    try {
      download = await uazapiRequest(result.fileURL, { headers: downloadHeaders, signal: controller.signal }, pin)
    } catch {
      return uazapiFailure()
    }
    if (download.status === 400 || download.status === 404 || download.status === 410) {
      await download.body?.cancel().catch(() => undefined)
      return uazapiUnavailable()
    }
    if (download.ok && isOverSizeLimit(download, maxBytes)) {
      controller.abort()
      await download.body?.cancel().catch(() => undefined)
      return tooLarge(maxBytes)
    }
    if (!download.ok || !download.body) {
      controller.abort()
      await download.body?.cancel().catch(() => undefined)
      return uazapiFailure()
    }

    const contentType = contentTypeFor(messageType, result.mimetype ?? download.headers.get('content-type'))
    const headers = new Headers({
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': messageType === 'document'
        ? documentDisposition(fileMediaName(mediaUrl), contentType, messageId)
        : 'inline',
    })
    const contentLength = download.headers.get('content-length')
    const contentRange = download.headers.get('content-range')
    const acceptRanges = download.headers.get('accept-ranges')
    if (contentLength) headers.set('Content-Length', contentLength)
    if (contentRange) headers.set('Content-Range', contentRange)
    if (acceptRanges) headers.set('Accept-Ranges', acceptRanges)

    stopTimer()
    timer = setTimeout(() => controller.abort(), BODY_TIMEOUT_MS)
    const body = limitStream(download.body, maxBytes, stopTimer)
    streamOwnsTimer = true
    return new Response(body, { status: download.status, headers })
  } finally {
    if (!streamOwnsTimer) stopTimer()
  }
}

export async function GET(request: Request, { params }: Params): Promise<Response> {
  const { messageId: rawMessageId } = await params
  const messageId = Number(rawMessageId)
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    return NextResponse.json({ error: 'Mensagem inválida.' }, { status: 400 })
  }

  const company = await requireCompany()
  const [message] = await db
    .select({ mediaUrl: whatsappMessages.mediaUrl, messageType: whatsappMessages.messageType, direction: whatsappMessages.direction })
    .from(whatsappMessages)
    .where(and(
      eq(whatsappMessages.id, messageId),
      eq(whatsappMessages.companyId, company.id),
      or(
        eq(whatsappMessages.direction, 'inbound'),
        and(eq(whatsappMessages.direction, 'outbound'), eq(whatsappMessages.channel, 'whatsapp'),
          inArray(whatsappMessages.messageType, ['image', 'audio', 'document'])),
      ),
      // 'audio' entra só para o marcador do UazAPI: o áudio da Meta (wa-media:) continua na rota /audio.
      inArray(whatsappMessages.messageType, [...UAZAPI_FILE_TYPES]),
    ))
    .limit(1)

  if (!message) return unavailable()

  const outbound = message.direction === 'outbound'
  const maxBytes = outbound ? ATTACHMENT_MAX_BYTES : MAX_FILE_BYTES
  const response = await serveMessageMedia(request, messageId, company.id, message, maxBytes)
  if (outbound) response.headers.set('Cache-Control', PRIVATE_MEDIA_CACHE)
  return response
}

async function serveMessageMedia(
  request: Request, messageId: number, companyId: number,
  message: { mediaUrl: string | null; messageType: string | null }, maxBytes: number,
): Promise<Response> {
  const messageType = message.messageType as UazapiFileType
  const uazapiId = uazapiFileId(message.mediaUrl)
  const mediaId = fileMediaId(message.mediaUrl)
  if (uazapiId) {
    if (!isUazapiFileType(messageType)) return uazapiUnavailable()
    // Credenciais da PRÓPRIA empresa (a mensagem já foi filtrada por company.id).
    const [uazapiConfig] = await db
      .select({ uazapiBaseUrl: settings.uazapiBaseUrl, uazapiInstanceToken: settings.uazapiInstanceToken })
      .from(settings)
      .where(eq(settings.companyId, companyId))
      .limit(1)
    return serveUazapiMedia({
      request,
      messageId,
      maxBytes,
      messageType,
      mediaUrl: message.mediaUrl,
      uazapiId,
      baseUrl: uazapiConfig?.uazapiBaseUrl,
      instanceToken: uazapiConfig?.uazapiInstanceToken,
    })
  }
  if (!mediaId || !(INBOUND_FILE_TYPES as readonly string[]).includes(messageType)) return unavailable()

  // Mesmas credenciais usadas por sendWhatsAppMessage() para o provedor Meta.
  const [config] = await db
    .select({ metaAccessToken: settings.metaAccessToken })
    .from(settings)
    .where(eq(settings.companyId, companyId))
    .limit(1)
  const accessToken = config?.metaAccessToken?.trim()
  if (!accessToken) {
    return NextResponse.json({ error: 'Meta Cloud API não configurada.' }, { status: 409 })
  }

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), META_TIMEOUT_MS)
  const stopTimer = () => { if (timer) clearTimeout(timer); timer = undefined }
  const authorization = `Bearer ${accessToken}`
  let streamOwnsTimer = false

  try {
    let metadataResponse: Response
    try {
      metadataResponse = await fetch(`https://graph.facebook.com/${META_API_VERSION}/${mediaId}`, {
        headers: { Authorization: authorization },
        signal: controller.signal,
        redirect: 'manual',
      })
    } catch {
      return metaFailure()
    }

    if (metadataResponse.status === 400 || metadataResponse.status === 404) {
      await metadataResponse.body?.cancel().catch(() => undefined)
      return unavailable()
    }
    // Redirect nunca é seguido: o Bearer só pode chegar aos hosts da lista.
    if (!metadataResponse.ok) {
      controller.abort()
      await metadataResponse.body?.cancel().catch(() => undefined)
      return metaFailure()
    }

    let metadata: { url?: unknown; mime_type?: unknown }
    try {
      metadata = await metadataResponse.json() as { url?: unknown; mime_type?: unknown }
    } catch {
      return metaFailure()
    }
    if (!isAllowedMetaMediaUrl(metadata.url)) return metaFailure()

    const downloadHeaders = new Headers({ Authorization: authorization })
    const range = request.headers.get('range')
    if (range) downloadHeaders.set('Range', range)

    let downloadResponse: Response
    try {
      downloadResponse = await fetch(metadata.url, {
        headers: downloadHeaders,
        signal: controller.signal,
        redirect: 'manual',
      })
    } catch {
      return metaFailure()
    }

    if (downloadResponse.status === 400 || downloadResponse.status === 404) {
      await downloadResponse.body?.cancel().catch(() => undefined)
      return unavailable()
    }
    if (downloadResponse.ok && isOverSizeLimit(downloadResponse, maxBytes)) {
      controller.abort()
      await downloadResponse.body?.cancel().catch(() => undefined)
      return tooLarge(maxBytes)
    }
    if (!downloadResponse.ok || !downloadResponse.body) {
      controller.abort()
      await downloadResponse.body?.cancel().catch(() => undefined)
      return metaFailure()
    }

    const contentType = contentTypeFor(messageType, metadata.mime_type)
    const headers = new Headers({
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      // Mesmo aberta direto na nossa origem, a mídia não executa nada.
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': messageType === 'document'
        ? documentDisposition(fileMediaName(message.mediaUrl), contentType, messageId)
        : 'inline',
    })
    const contentLength = downloadResponse.headers.get('content-length')
    const contentRange = downloadResponse.headers.get('content-range')
    const acceptRanges = downloadResponse.headers.get('accept-ranges')
    if (contentLength) headers.set('Content-Length', contentLength)
    if (contentRange) headers.set('Content-Range', contentRange)
    if (acceptRanges) headers.set('Accept-Ranges', acceptRanges)

    // Os 15 s valeram até aqui. O corpo ganha o teto próprio, limpo ao terminar.
    stopTimer()
    timer = setTimeout(() => controller.abort(), BODY_TIMEOUT_MS)
    const body = limitStream(downloadResponse.body, maxBytes, stopTimer)
    streamOwnsTimer = true
    return new Response(body, { status: downloadResponse.status, headers })
  } finally {
    if (!streamOwnsTimer) stopTimer()
  }
}
