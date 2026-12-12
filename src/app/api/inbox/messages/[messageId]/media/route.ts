import { and, eq, inArray } from 'drizzle-orm'
import { NextResponse } from 'next/server'

import { requireCompany } from '@/lib/auth'
import { db } from '@/lib/db'
import { settings, whatsappMessages } from '@/lib/db/schema'
import {
  INBOUND_FILE_TYPES,
  contentTypeFor,
  documentDisposition,
  fileMediaId,
  fileMediaName,
  isAllowedMetaMediaUrl,
  type InboundFileType,
} from '@/lib/whatsapp/inbound-media'

// Imagem, vídeo, documento e figurinha recebidos pelo WhatsApp (Meta Cloud API).
// Mesmo desenho de segurança da rota de áudio: a mensagem precisa ser da empresa
// logada, o token da empresa só vai para o Graph e para hosts da lista, redirect
// nunca é seguido, o tamanho e o tempo são limitados e o corpo é repassado em stream.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const META_API_VERSION = 'v19.0'
const MAX_FILE_BYTES = 25 * 1024 * 1024
// 15 s para a Meta responder (metadados e início do download); depois do início,
// o corpo tem um teto próprio para não cortar um vídeo grande no meio.
const META_TIMEOUT_MS = 15_000
const BODY_TIMEOUT_MS = 60_000
const UNAVAILABLE = 'Mídia indisponível (a Meta guarda a mídia por 30 dias).'

type Params = { params: Promise<{ messageId: string }> }

function unavailable() {
  return NextResponse.json({ error: UNAVAILABLE }, { status: 404 })
}

function metaFailure() {
  return NextResponse.json({ error: 'Não foi possível obter a mídia da Meta.' }, { status: 502 })
}

function tooLarge() {
  return NextResponse.json({ error: 'Arquivo grande demais para abrir aqui (limite de 25 MB).' }, { status: 413 })
}

function isOverSizeLimit(response: Response): boolean {
  const contentLength = response.headers.get('content-length')
  if (contentLength) {
    const size = Number(contentLength)
    if (Number.isFinite(size) && size > MAX_FILE_BYTES) return true
  }
  const totalFromRange = response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1]
  return totalFromRange !== undefined && Number(totalFromRange) > MAX_FILE_BYTES
}

function limitStream(body: ReadableStream<Uint8Array>, onFinished: () => void): ReadableStream<Uint8Array> {
  let totalBytes = 0
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      totalBytes += chunk.byteLength
      if (totalBytes > MAX_FILE_BYTES) {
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

export async function GET(request: Request, { params }: Params): Promise<Response> {
  const { messageId: rawMessageId } = await params
  const messageId = Number(rawMessageId)
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    return NextResponse.json({ error: 'Mensagem inválida.' }, { status: 400 })
  }

  const company = await requireCompany()
  const [message] = await db
    .select({ mediaUrl: whatsappMessages.mediaUrl, messageType: whatsappMessages.messageType })
    .from(whatsappMessages)
    .where(and(
      eq(whatsappMessages.id, messageId),
      eq(whatsappMessages.companyId, company.id),
      eq(whatsappMessages.direction, 'inbound'),
      inArray(whatsappMessages.messageType, [...INBOUND_FILE_TYPES]),
    ))
    .limit(1)

  if (!message) return unavailable()

  const messageType = message.messageType as InboundFileType
  const mediaId = fileMediaId(message.mediaUrl)
  if (!mediaId || !(INBOUND_FILE_TYPES as readonly string[]).includes(messageType)) return unavailable()

  // Mesmas credenciais usadas por sendWhatsAppMessage() para o provedor Meta.
  const [config] = await db
    .select({ metaAccessToken: settings.metaAccessToken })
    .from(settings)
    .where(eq(settings.companyId, company.id))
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
    if (downloadResponse.ok && isOverSizeLimit(downloadResponse)) {
      controller.abort()
      await downloadResponse.body?.cancel().catch(() => undefined)
      return tooLarge()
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
    const body = limitStream(downloadResponse.body, stopTimer)
    streamOwnsTimer = true
    return new Response(body, { status: downloadResponse.status, headers })
  } finally {
    if (!streamOwnsTimer) stopTimer()
  }
}
