import { matchesProviderRecipient, providerFieldName, providerObject, recipientFields } from './attachment-provider-response'
import { isValidUazapiMessageId } from './inbound-media'
import { parseUazapiBaseUrl } from './uazapi-media'
import { resolveUazapiHost, uazapiRequest } from './uazapi-network'

interface UazApiConfig {
  baseUrl: string
  instanceToken: string
}

export interface ButtonOption {
  id: string
  label: string
}

function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, '')
}

function base(config: UazApiConfig): string {
  return config.baseUrl.replace(/\/$/, '')
}

export async function sendUazApiText(config: UazApiConfig, phone: string, text: string): Promise<void> {
  // UazAPI v2 (servidor da Carol): o envio de texto é POST /send/text. O caminho antigo /message/sendText devolve 405 ali
  // (provado em 08/12/2026: /send/text -> 400 "Missing required fields" com corpo vazio; /message/sendText -> 405).
  const res = await fetch(`${base(config)}/send/text`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', token: config.instanceToken },
    body: JSON.stringify({ number: normalizePhone(phone), text }),
  })
  if (!res.ok) throw new Error(`UazAPI sendText erro ${res.status}`)
}

export async function sendUazApiMedia(
  config: UazApiConfig,
  phone: string,
  mediaUrl: string,
  mediaType: string,
  caption?: string
): Promise<void> {
  const res = await fetch(`${base(config)}/message/sendMedia`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', token: config.instanceToken },
    body: JSON.stringify({ number: normalizePhone(phone), mediaUrl, mediaType, caption }),
  })
  if (!res.ok) throw new Error(`UazAPI sendMedia erro ${res.status}`)
}

const attachmentSuccessStatuses = new Set(['success', 'sent', 'accepted'])

function validAttachmentResult(record: Record<string, unknown>, phone: string, envelope = false): boolean {
  return Object.entries(record).every(([key, value]) => {
    const name = providerFieldName(key)
    if (recipientFields.has(name)) return matchesProviderRecipient(value, phone)
    switch (name) {
      case 'messageid': return key === 'messageid' && isValidUazapiMessageId(value)
      case 'sent':
      case 'success':
      case 'ok': return value === true
      case 'status':
      case 'messagestatus': return typeof value === 'string' && attachmentSuccessStatuses.has(value.toLowerCase())
      case 'statuscode':
      case 'code': return typeof value === 'number' && Number.isInteger(value) && value >= 200 && value < 300
      case 'message': {
        const message = envelope && key === 'message' ? providerObject(value) : null
        return message !== null && validAttachmentResult(message, phone)
      }
      default: return false
    }
  })
}

function readAttachmentId(value: unknown, phone: string): string | null {
  const envelope = providerObject(value)
  if (!envelope || !validAttachmentResult(envelope, phone, true)) return null
  const flatId = envelope.messageid
  const nestedId = providerObject(envelope.message)?.messageid
  if (flatId !== undefined && nestedId !== undefined && flatId !== nestedId) return null
  const id = flatId ?? nestedId
  return isValidUazapiMessageId(id) ? id : null
}

function endpointRefused(status: number, text: string, value: unknown) {
  if (status !== 404 && status !== 405) return false
  if (!text.trim()) return true
  const refusal = /^(?:404(?: page)? not found|not found|method not allowed|405 method not allowed|cannot post \/message\/sendmedia)\.?$/i
  if (refusal.test(text.trim())) return true
  const body = providerObject(value)
  if (!body) return false
  const diagnostics = ['error', 'message', 'detail', 'title']
  return Object.entries(body).every(([key, field]) => {
    if (diagnostics.includes(key)) return typeof field === 'string' && refusal.test(field.trim())
    if (['status', 'statusCode', 'code'].includes(key)) return field === status
    return ['success', 'sent', 'ok'].includes(key) && field === false
  }) && Object.keys(body).some(key => diagnostics.includes(key))
}

function failedBeforeConnect(error: unknown) {
  const failure = providerObject(error)
  return failure?.syscall === 'connect' && typeof failure.code === 'string'
    && ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(failure.code)
}

export async function sendUazApiAttachment(
  config: UazApiConfig,
  media: { bytes: Buffer; mime: string; filename: string },
  mediaType: string,
  caption: string | undefined,
  beforeRequest: (phase: 'send' | 'fallback') => Promise<string>,
  withLockedRequest: <T>(claimedPhone: string, request: (phone: string) => Promise<T>) => Promise<T>,
): Promise<string | null> {
  const url = parseUazapiBaseUrl(config.baseUrl)
  if (!url) throw new Error('UazAPI não configurada para envio de anexos.')
  const resolved = await resolveUazapiHost(url.hostname)
  if (!resolved.ok) throw new Error('UazAPI não configurada para envio de anexos.')
  const encoded = media.bytes.toString('base64')
  const signal = AbortSignal.timeout(90_000)
  const endpoint = `${url.origin}${url.pathname.replace(/\/+$/, '')}`

  const post = async (path: string, payload: object, phase: 'send' | 'fallback') => {
    const number = await beforeRequest(phase)
    return withLockedRequest(number, async confirmedNumber => {
      let response: Response
      try {
        response = await uazapiRequest(`${endpoint}${path}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', token: config.instanceToken },
          body: JSON.stringify({ number: confirmedNumber, ...payload }), signal,
        }, resolved.pin)
      } catch (error) {
        if (phase === 'send' && failedBeforeConnect(error)) return { id: null, retry: true }
        throw error
      }

      const text = await response.text()
      let value: unknown
      try { value = JSON.parse(text) } catch { value = null }
      if (response.ok) return { id: readAttachmentId(value, confirmedNumber), retry: false }
      return { id: null, retry: phase === 'send' && endpointRefused(response.status, text, value) }
    })
  }

  const first = await post('/message/sendMedia', {
    mediaUrl: `data:${media.mime};base64,${encoded}`, mediaType, caption,
    ...(mediaType === 'document' ? { fileName: media.filename } : {}),
  }, 'send')
  if (!first.retry) return first.id
  // O primeiro POST liberou a trava. Cede um turno para um opt-out que tenha
  // chegado enquanto o provedor recusava a rota antiga confirmar antes de a
  // rota de fallback adquirir uma nova trava e conferir o estado outra vez.
  await new Promise<void>(resolve => setImmediate(resolve))
  const second = await post('/send/media', {
    type: mediaType, file: encoded, text: caption,
    ...(mediaType === 'document' ? { docName: media.filename } : {}),
  }, 'fallback')
  return second.id
}

export async function sendUazApiButtons(
  config: UazApiConfig,
  phone: string,
  text: string,
  buttons: ButtonOption[]
): Promise<void> {
  const res = await fetch(`${base(config)}/message/sendButtons`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', token: config.instanceToken },
    body: JSON.stringify({
      number: normalizePhone(phone),
      text,
      buttons: buttons.slice(0, 3).map(btn => ({ id: btn.id, text: btn.label })),
    }),
  })
  if (!res.ok) throw new Error(`UazAPI sendButtons erro ${res.status}`)
}

export type UazApiConnectionState = 'connected' | 'connecting' | 'disconnected' | 'unknown'

export interface UazApiConnectionStatus {
  state: UazApiConnectionState
  lastDisconnect: string | null
}

// Consulta somente leitura (GET /instance/status): não envia mensagem nem muda a instância.
// Qualquer falha de rede, token inválido ou resposta inesperada vira 'unknown' (nunca "conectado").
export async function getUazApiConnectionStatus(config: UazApiConfig, timeoutMs = 4000): Promise<UazApiConnectionStatus> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${base(config)}/instance/status`, {
      headers: { token: config.instanceToken },
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!res.ok) return { state: 'unknown', lastDisconnect: null }
    const body = await res.json() as {
      instance?: { status?: unknown; lastDisconnect?: unknown }
      status?: { connected?: unknown }
    }
    const raw = typeof body.instance?.status === 'string' ? body.instance.status.toLowerCase() : ''
    const lastDisconnect = typeof body.instance?.lastDisconnect === 'string' && body.instance.lastDisconnect
      ? body.instance.lastDisconnect
      : null
    if (raw === 'connected' && body.status?.connected === true) return { state: 'connected', lastDisconnect }
    if (raw === 'connecting') return { state: 'connecting', lastDisconnect }
    if (raw === 'disconnected') return { state: 'disconnected', lastDisconnect }
    return { state: 'unknown', lastDisconnect }
  } catch {
    return { state: 'unknown', lastDisconnect: null }
  } finally {
    clearTimeout(timer)
  }
}
