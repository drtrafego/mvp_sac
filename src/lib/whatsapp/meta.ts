import { matchesProviderRecipient, providerObject, providerReportsFailure } from './attachment-provider-response'
import { isValidMetaMediaId } from './inbound-media'
import type { AttachmentKind } from './attachment'

interface MetaConfig {
  phoneNumberId: string
  accessToken: string
}

export interface ButtonOption {
  id: string
  label: string
}

export interface MetaTemplate {
  id?: string
  name: string
  status: string
  language: string
  category: string
  components: unknown[]
  rejected_reason?: string
}

export interface MetaTemplateDocumentHeader {
  link: string
  filename: string
}

function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, '')
}

export class MetaRateLimitError extends Error {
  readonly status = 429

  constructor(message: string, readonly retryAfterMs: number | null) {
    super(message)
    this.name = 'MetaRateLimitError'
  }
}

export function parseRetryAfter(value: string | null, nowMs = Date.now()): number | null {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000)
  const dateMs = Date.parse(value)
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - nowMs) : null
}

async function metaPost(config: MetaConfig, body: unknown, attachmentPhone?: string): Promise<string | null> {
  const res = await fetch(
    `https://graph.facebook.com/v19.0/${config.phoneNumberId}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      ...(attachmentPhone ? { signal: AbortSignal.timeout(30_000), redirect: 'error' as const } : {}),
    }
  )
  if (attachmentPhone) {
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return null
    }
    const data = providerObject(await res.json().catch(() => null))
    const allowedEnvelope = new Set(['messaging_product', 'contacts', 'messages'])
    if (!data || Object.keys(data).some(key => !allowedEnvelope.has(key))
        || ('messaging_product' in data && data.messaging_product !== 'whatsapp')
        || !Array.isArray(data.messages) || data.messages.length !== 1) return null
    const message = providerObject(data.messages[0])
    const id = message?.id
    const allowedMessage = new Set(['id', 'message_status'])
    if (!message || Object.keys(message).some(key => !allowedMessage.has(key))
        || typeof id !== 'string' || !/^(?!error$|failed?$|failure$|rejected$|invalid$)[\x21-\x7e]{4,1024}$/i.test(id)
        || ('message_status' in message && message.message_status !== 'accepted')
        || providerReportsFailure(data, attachmentPhone)) return null
    if ('contacts' in data) {
      if (!Array.isArray(data.contacts) || !data.contacts.length || !data.contacts.every(value => {
        const contact = providerObject(value)
        return contact && ('input' in contact || 'wa_id' in contact)
          && (!('input' in contact) || matchesProviderRecipient(contact.input, attachmentPhone))
          && (!('wa_id' in contact) || matchesProviderRecipient(contact.wa_id, attachmentPhone))
      })) return null
    }
    return id
  }
  if (!res.ok) {
    const err = await res.text()
    if (res.status === 429) {
      throw new MetaRateLimitError(
        `Meta API rate limit 429: ${err}`,
        parseRetryAfter(res.headers.get('Retry-After')),
      )
    }
    throw new Error(`Meta API erro ${res.status}: ${err}`)
  }
  const data = await res.json() as { messages?: { id: string }[] }
  return data.messages?.[0]?.id ?? null
}

export async function uploadMetaMedia(config: MetaConfig, file: Blob, filename: string): Promise<string> {
  const form = new FormData()
  form.set('messaging_product', 'whatsapp')
  form.set('type', file.type)
  form.set('file', file, filename)
  const response = await fetch(`https://graph.facebook.com/v19.0/${config.phoneNumberId}/media`, {
    method: 'POST', headers: { Authorization: `Bearer ${config.accessToken}` }, body: form,
    signal: AbortSignal.timeout(90_000), redirect: 'error',
  })
  const data = response.ok ? await response.json() as { id?: unknown } : null
  if (!response.ok) await response.body?.cancel().catch(() => undefined)
  if (!data || providerReportsFailure(data) || !isValidMetaMediaId(data.id)) throw new Error('Não foi possível carregar o arquivo na Meta.')
  return data.id
}

export function sendMetaMediaById(
  config: MetaConfig, phone: string, type: AttachmentKind, id: string, caption?: string, filename?: string,
) {
  return metaPost(config, {
    messaging_product: 'whatsapp', to: phone, type,
    [type]: {
      id,
      ...(type !== 'audio' && caption ? { caption } : {}),
      ...(type === 'document' && filename ? { filename } : {}),
    },
  }, phone)
}

export async function sendMetaText(config: MetaConfig, phone: string, text: string): Promise<string | null> {
  return metaPost(config, {
    messaging_product: 'whatsapp',
    to: normalizePhone(phone),
    type: 'text',
    text: { body: text },
  })
}

export async function sendMetaMedia(
  config: MetaConfig,
  phone: string,
  mediaType: string,
  mediaUrl: string,
  caption?: string
): Promise<string | null> {
  const typeKey = mediaType === 'image' ? 'image'
    : mediaType === 'video' ? 'video'
    : mediaType === 'audio' ? 'audio'
    : 'document'

  return metaPost(config, {
    messaging_product: 'whatsapp',
    to: normalizePhone(phone),
    type: typeKey,
    [typeKey]: { link: mediaUrl, ...(caption ? { caption } : {}) },
  })
}

export async function sendMetaInteractiveButtons(
  config: MetaConfig,
  phone: string,
  bodyText: string,
  buttons: ButtonOption[]
): Promise<string | null> {
  return metaPost(config, {
    messaging_product: 'whatsapp',
    to: normalizePhone(phone),
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: bodyText },
      action: {
        buttons: buttons.slice(0, 3).map(btn => ({
          type: 'reply',
          reply: { id: btn.id.slice(0, 256), title: btn.label.slice(0, 20) },
        })),
      },
    },
  })
}

// Envia template aprovado pela Meta (necessário para contatos frios / fora da janela 24h)
export async function sendMetaTemplate(
  config: MetaConfig,
  phone: string,
  templateName: string,
  languageCode: string,
  variableValues: string[],  // valores interpolados em ordem: [valor_{{1}}, valor_{{2}}, ...]
  variableNames?: Array<string | undefined>,
  headerDocument?: MetaTemplateDocumentHeader,
): Promise<string | null> {
  const parameters = variableValues.map((v, index) => ({
    type: 'text', text: v,
    ...(variableNames?.[index] ? { parameter_name: variableNames[index] } : {}),
  }))
  const components = [
    ...(headerDocument ? [{
      type: 'header',
      parameters: [{ type: 'document', document: { link: headerDocument.link, filename: headerDocument.filename } }],
    }] : []),
    ...(parameters.length > 0 ? [{ type: 'body', parameters }] : []),
  ]

  return metaPost(config, {
    messaging_product: 'whatsapp',
    to: normalizePhone(phone),
    type: 'template',
    template: {
      name: templateName,
      language: { code: languageCode || 'pt_BR' },
      ...(components.length > 0 ? { components } : {}),
    },
  })
}

const META_TEMPLATES_MAX_PAGES = 10

// Lista templates aprovados do WABA, seguindo paginação (paging.next) até esgotar
// ou até o limite de segurança de páginas, pra não entrar em loop infinito se a
// Graph API devolver um cursor que não avança.
export async function listAllMetaTemplates(wabaId: string, accessToken: string): Promise<MetaTemplate[]> {
  let url: string | undefined =
    `https://graph.facebook.com/v19.0/${wabaId}/message_templates?fields=id,name,status,language,category,components,rejected_reason&limit=100`

  const allTemplates: MetaTemplate[] = []
  let page = 0

  while (url && page < META_TEMPLATES_MAX_PAGES) {
    const res: Response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } })
    if (!res.ok) {
      const err = await res.text()
      throw new Error(`Meta API erro ${res.status}: ${err}`)
    }
    const data = await res.json() as { data?: MetaTemplate[]; paging?: { next?: string } }
    allTemplates.push(...(data.data ?? []))

    const next = data.paging?.next
    url = next && next !== url ? next : undefined
    page += 1
  }

  if (url) {
    console.warn(`listMetaTemplates: atingiu o teto de ${META_TEMPLATES_MAX_PAGES} páginas para WABA ${wabaId}, resultado pode estar incompleto`)
  }

  return allTemplates
}

export async function listMetaTemplates(wabaId: string, accessToken: string): Promise<MetaTemplate[]> {
  return (await listAllMetaTemplates(wabaId, accessToken)).filter(t => t.status === 'APPROVED')
}

export interface MetaTemplateSubmission {
  name: string
  language: string
  category: string
  components: unknown[]
}

export interface MetaTemplateSubmissionResult {
  id?: string
  status?: string
  raw: unknown
}

export async function submitMetaTemplate(wabaId: string, accessToken: string, template: MetaTemplateSubmission): Promise<MetaTemplateSubmissionResult> {
  const res = await fetch(`https://graph.facebook.com/v19.0/${wabaId}/message_templates`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: template.name, language: template.language, category: template.category, components: template.components }),
  })
  const raw = await res.json().catch(async () => ({ error: await res.text().catch(() => '') }))
  if (!res.ok) throw new Error(`Meta API erro ${res.status}: ${JSON.stringify(raw)}`)
  const data = raw as { id?: string; status?: string }
  return { id: data.id, status: data.status, raw }
}
