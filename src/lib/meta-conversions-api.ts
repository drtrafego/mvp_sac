/**
 * Meta Conversions API (CAPI): fecha o ciclo de otimização de anúncio,
 * avisando o Meta que um lead trazido por anúncio virou venda de verdade.
 *
 * Espelha o padrão de ads-attribution.ts: token por empresa (settings),
 * timeout curto, nunca lança exceção pro chamador, fire-and-forget do lado de
 * quem chama. Generalizado desde o início (não hardcoded pra nenhum cliente):
 * qualquer empresa que preencher settings.metaPixelId + metaAdsAccessToken
 * ganha o envio automaticamente, igual fetchAdAttribution já faz hoje.
 *
 * As vendas dos gateways não são reenviadas como conversão: Hotmart, Greenn,
 * Zouti e Kiwify já registram a compra nos próprios sistemas (Purchase segue
 * bloqueado). Eventos operacionais enviados pelo SAC: `Lead`, `Schedule`
 * (reservas confirmadas pelo Hermes) e `CRM - Contrato Fechado`, disparado
 * quando um lead ENTRA numa coluna de fechamento (ver lead-stage-conversion.ts).
 */

import { and, eq, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import { db } from '@/lib/db'
import { metaConversionEvents, settings } from '@/lib/db/schema'
import { isUniqueViolation } from '@/lib/webhook-dedup'
import { sendGa4Conversion, type SendGa4ConversionResult } from '@/lib/ga4-conversions-sender'

const GRAPH_VERSION = (process.env.META_GRAPH_VERSION || 'v21.0').trim()
const GRAPH_HOST = 'https://graph.facebook.com'
const REQUEST_TIMEOUT_MS = 15000

export const META_EVENT_NAMES = {
  purchase: 'Purchase',
  schedule: 'Schedule',
  lead: 'Lead',
  /**
   * Fechamento do CRM antigo (30/12/2026, Telegram 17598): evento
   * personalizado, igual ao `meta_event_name` que o CRM antigo guardava em
   * ad_conversion_integrations para todas as empresas. Não é `Purchase`: o
   * Purchase continua bloqueado aqui porque os gateways já o registram.
   */
  crmClosedContract: 'CRM - Contrato Fechado',
} as const

export type MetaConversionEventName = (typeof META_EVENT_NAMES)[keyof typeof META_EVENT_NAMES]

export interface SendConversionEventParams {
  companyId: number
  leadId: number | null
  eventName: MetaConversionEventName
  /** Determinístico e reproduzível: ver purchaseEventId()/scheduleEventId() abaixo. */
  eventId: string
  phone?: string | null
  email?: string | null
  /** Dados de correspondência adicionais aceitos pela CAPI. */
  name?: string | null
  city?: string | null
  state?: string | null
  country?: string | null
  zipcode?: string | null
  /** Identificador estável do cliente, como CPF/CNPJ normalizado. */
  externalId?: string | null
  /** Payload original do provedor, usado apenas para extrair fbc/fbp/IP. */
  rawPayload?: unknown
  productId?: string | null
  productName?: string | null
  transactionId?: string | null
  /** Em REAIS, não centavos (a CAPI não usa centavos). */
  value?: number | null
  currency?: string
  eventTime?: Date
  /** client_id/session_id reais do GA4 (cookie _ga) quando o lead os trouxe. */
  ga4ClientId?: string | null
  ga4SessionId?: string | null
  /** Sem client_id real do GA4 o evento não vai (contrato do CRM antigo). */
  ga4RequireClientId?: boolean
}

export type SendConversionEventResult = { ok: true } | { ok: false; error: string }

/**
 * event_id para os 4 webhooks de checkout: a transação já é única por design
 * (mesma chave que sustenta recovery_leads_txn_dedup_unique), então isto é
 * reproduzível — reenviar o mesmo transactionId nunca gera um evento novo.
 */
export function purchaseEventId(transactionId: string): string {
  return `purchase_${transactionId}`
}

/**
 * event_id para reserva/agendamento (Gramado e futuros clientes do tipo).
 * Não existe hoje um id de reserva vindo do restaurante disponível no SAC,
 * então usa o que existe: empresa + lead + timestamp da reserva.
 */
export function scheduleEventId(companyId: number, leadId: number, reservationTime: Date | number): string {
  const t = reservationTime instanceof Date ? reservationTime.getTime() : reservationTime
  return `schedule_${companyId}_${leadId}_${t}`
}

/**
 * event_id para o primeiro contato de um lead via WhatsApp API oficial da
 * Meta (Gastão, 29/12/2026: "todo o contato que chegar... de API oficial...
 * tem que criar essa pessoa no pixel"). Sem timestamp: o lead só nasce uma
 * vez por empresa+telefone (índice único em recovery_leads), então isto é
 * reproduzível por natureza — nunca duplica mesmo que o webhook reentregue.
 */
export function leadEventId(companyId: number, leadId: number): string {
  return `lead_${companyId}_${leadId}`
}

function sha256Hex(v: string): string {
  return createHash('sha256').update(v).digest('hex')
}

function normalizeText(v: string | null | undefined): string | null {
  const normalized = (v || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
  return normalized || null
}

function hashText(v: string | null | undefined): string | null {
  const normalized = normalizeText(v)
  return normalized ? sha256Hex(normalized) : null
}

function hashDigits(v: string | null | undefined): string | null {
  const digits = (v || '').replace(/\D/g, '')
  return digits ? sha256Hex(digits) : null
}

// DDD brasileiro -> UF, pra inferir o parâmetro `st` do EMQ quando o lead não
// tem estado gravado (achado real, 29/12/2026: os 2546 leads 'hermes' do
// Gramado Plaza têm email/city/state/zipcode/cpf 100% nulos — o bot de
// reserva só manda phone+nome. O telefone é o único dado sempre presente, e
// já carrega o DDD, então dá pra preencher `st`/`country` sem pedir nada novo
// ao hóspede. Tabela oficial Anatel, sem UF duplicada entre DDDs.
const DDD_TO_UF: Record<string, string> = {
  '11': 'sp', '12': 'sp', '13': 'sp', '14': 'sp', '15': 'sp', '16': 'sp', '17': 'sp', '18': 'sp', '19': 'sp',
  '21': 'rj', '22': 'rj', '24': 'rj',
  '27': 'es', '28': 'es',
  '31': 'mg', '32': 'mg', '33': 'mg', '34': 'mg', '35': 'mg', '37': 'mg', '38': 'mg',
  '41': 'pr', '42': 'pr', '43': 'pr', '44': 'pr', '45': 'pr', '46': 'pr',
  '47': 'sc', '48': 'sc', '49': 'sc',
  '51': 'rs', '53': 'rs', '54': 'rs', '55': 'rs',
  '61': 'df', '62': 'go', '64': 'go', '63': 'to',
  '65': 'mt', '66': 'mt', '67': 'ms',
  '68': 'ac', '69': 'ro',
  '71': 'ba', '73': 'ba', '74': 'ba', '75': 'ba', '77': 'ba',
  '79': 'se', '81': 'pe', '87': 'pe', '82': 'al', '83': 'pb', '84': 'rn', '85': 'ce', '88': 'ce',
  '86': 'pi', '89': 'pi', '91': 'pa', '93': 'pa', '94': 'pa', '92': 'am', '97': 'am',
  '95': 'rr', '96': 'ap', '98': 'ma', '99': 'ma',
}

// DDI (sem "+") -> country ISO minúsculo, pra inferir `country` quando ausente.
// Cobre os DDIs já vistos de verdade em leads reais (vizinhos do Mercosul
// hospedados no Gramado Plaza, achado real 29/12/2026) mais os mais comuns.
const DDI_TO_COUNTRY: Array<{ prefix: string; country: string }> = [
  { prefix: '54', country: 'ar' },
  { prefix: '595', country: 'py' },
  { prefix: '598', country: 'uy' },
  { prefix: '56', country: 'cl' },
  { prefix: '51', country: 'pe' },
  { prefix: '351', country: 'pt' },
  { prefix: '33', country: 'fr' },
  { prefix: '44', country: 'gb' },
  { prefix: '39', country: 'it' },
  { prefix: '353', country: 'ie' },
  { prefix: '1', country: 'us' },
]

/**
 * Deriva country (sempre que possível) e state (só quando BR) a partir do
 * telefone E.164 sem "+". Nunca sobrescreve um valor que já veio preenchido
 * — só serve de fallback pra quando o lead não tem geo cadastrado.
 */
export function inferGeoFromPhone(phone: string | null | undefined): { country: string | null; state: string | null } {
  const raw = phone || ''
  // Lead de Instagram guarda phone como "ig_<id numérico>" (ver
  // src/app/api/leads/[leadId]/route.ts): sem essa guarda, o replace(/\D/g)
  // abaixo tiraria só o "ig_" e trataria o ID do Instagram como DDI/DDD real
  // (achado do qa, 29/12/2026). Qualquer letra na string original já descarta.
  if (/[a-zA-Z]/.test(raw)) return { country: null, state: null }
  const digits = raw.replace(/\D/g, '')
  // Abaixo de 11 dígitos não dá pra distinguir DDI de ruído: "123" bateria
  // falsamente no prefixo "1" (EUA/Canadá) sem essa guarda mínima.
  if (!digits || digits.length < 11) return { country: null, state: null }
  if (digits.startsWith('55') && digits.length >= 12) {
    const ddd = digits.slice(2, 4)
    return { country: 'br', state: DDD_TO_UF[ddd] ?? null }
  }
  for (const { prefix, country } of DDI_TO_COUNTRY) {
    if (digits.startsWith(prefix)) return { country, state: null }
  }
  return { country: null, state: null }
}

function firstPayloadValue(payload: unknown, keys: string[], depth = 0): string | null {
  if (depth > 5 || payload == null) return null
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = firstPayloadValue(item, keys, depth + 1)
      if (found) return found
    }
    return null
  }
  if (typeof payload !== 'object') return null
  const object = payload as Record<string, unknown>
  for (const [key, value] of Object.entries(object)) {
    if (keys.includes(key.toLowerCase()) && typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  for (const value of Object.values(object)) {
    const found = firstPayloadValue(value, keys, depth + 1)
    if (found) return found
  }
  return null
}

function extractRawAttribution(payload: unknown): {
  fbc: string | null
  fbp: string | null
  ctwaClid: string | null
  clientIpAddress: string | null
  clientUserAgent: string | null
} {
  return {
    fbc: firstPayloadValue(payload, ['fbc']),
    fbp: firstPayloadValue(payload, ['fbp']),
    ctwaClid: firstPayloadValue(payload, ['ctwa_clid', 'ctwaclid']),
    clientIpAddress: firstPayloadValue(payload, ['client_ip_address', 'ip_address', 'ip']),
    clientUserAgent: firstPayloadValue(payload, ['client_user_agent', 'user_agent', 'useragent']),
  }
}

/** E-mail: lowercase + trim antes de hashear, exigência da própria Meta. */
export function hashEmail(email: string | null | undefined): string | null {
  const v = (email || '').trim().toLowerCase()
  if (!v) return null
  return sha256Hex(v)
}

/**
 * Telefone: E.164 sem "+" antes de hashear. recoveryLeads.phone já chega
 * normalizado assim por formatBrazilianPhone() (src/lib/whatsapp/index.ts:
 * "55" + DDD + 9 dígitos, só dígitos, sem "+"). Aqui só defende contra
 * qualquer não-dígito residual (espaço, traço, "+"), nunca reformata DDI.
 */
export function hashPhone(phone: string | null | undefined): string | null {
  const digits = (phone || '').replace(/\D/g, '')
  if (!digits) return null
  return sha256Hex(digits)
}

export interface CapiEventPayload {
  event_name: string
  event_time: number
  event_id: string
  action_source: 'system_generated'
  user_data: {
    ph?: string[]
    em?: string[]
    fn?: string[]
    ln?: string[]
    ct?: string[]
    st?: string[]
    zp?: string[]
    country?: string[]
    external_id?: string[]
    fbc?: string
    fbp?: string
    ctwa_clid?: string
    client_ip_address?: string
    client_user_agent?: string
  }
  custom_data?: {
    value?: number
    currency?: string
    order_id?: string
    content_ids?: string[]
    content_name?: string
    content_type?: string
  }
}

export interface CapiPayload {
  data: CapiEventPayload[]
}

/**
 * Monta o payload da Graph API. Função pura (sem I/O), testável sem token
 * real: ver scripts/meta-conversions-api.test.ts.
 *
 * action_source: 'system_generated' — nunca 'website' (não veio de
 * navegador) nem 'business_messaging' (esse é o valor certo só quando existe
 * ctwa_clid de Click-to-WhatsApp, que este projeto ainda não captura, ver
 * operacao/meta-conversions-api-20260921.md, seção 3.5).
 */
export function buildCapiPayload(params: {
  eventName: MetaConversionEventName
  eventId: string
  eventTime: Date
  phone?: string | null
  email?: string | null
  name?: string | null
  city?: string | null
  state?: string | null
  country?: string | null
  zipcode?: string | null
  externalId?: string | null
  rawPayload?: unknown
  productId?: string | null
  productName?: string | null
  transactionId?: string | null
  value?: number | null
  currency?: string
}): CapiPayload {
  const userData: CapiEventPayload['user_data'] = {}
  const ph = hashPhone(params.phone)
  const em = hashEmail(params.email)
  const nameParts = (params.name || '').trim().split(/\s+/).filter(Boolean)
  const fn = hashText(nameParts[0])
  const ln = hashText(nameParts.length > 1 ? nameParts.slice(1).join(' ') : null)
  const ct = hashText(params.city)
  // hashText(params.state) primeiro, não "params.state ?? inferredGeo.state":
  // "??" só cai no fallback com null/undefined, nunca com string vazia (achado
  // do qa, 29/12/2026) — um bot que manda `"estado": ""` em vez de omitir o
  // campo bloquearia a inferência mesmo sem nenhum dado real.
  const inferredGeo = inferGeoFromPhone(params.phone)
  const st = hashText(params.state) ?? hashText(inferredGeo.state)
  const zp = hashDigits(params.zipcode)
  const country = hashText(params.country) ?? hashText(inferredGeo.country)
  const externalId = hashDigits(params.externalId) ?? hashText(params.externalId)
  const rawAttribution = extractRawAttribution(params.rawPayload)
  if (ph) userData.ph = [ph]
  if (em) userData.em = [em]
  if (fn) userData.fn = [fn]
  if (ln) userData.ln = [ln]
  if (ct) userData.ct = [ct]
  if (st) userData.st = [st]
  if (zp) userData.zp = [zp]
  if (country) userData.country = [country]
  if (externalId) userData.external_id = [externalId]
  if (rawAttribution.fbc) userData.fbc = rawAttribution.fbc
  if (rawAttribution.fbp) userData.fbp = rawAttribution.fbp
  if (rawAttribution.ctwaClid) userData.ctwa_clid = rawAttribution.ctwaClid
  if (rawAttribution.clientIpAddress) userData.client_ip_address = rawAttribution.clientIpAddress
  if (rawAttribution.clientUserAgent) userData.client_user_agent = rawAttribution.clientUserAgent

  const entry: CapiEventPayload = {
    event_name: params.eventName,
    event_time: Math.floor(params.eventTime.getTime() / 1000),
    event_id: params.eventId,
    action_source: 'system_generated',
    user_data: userData,
  }
  const customData: NonNullable<CapiEventPayload['custom_data']> = {}
  // Só entra quando existir valor real: reserva sem transação financeira
  // direta (Gramado) não tem custom_data.value, e a Meta não exige em todo evento.
  if (params.value != null) {
    customData.value = params.value
    customData.currency = params.currency || 'BRL'
  }
  if (params.transactionId) customData.order_id = params.transactionId
  if (params.productId) customData.content_ids = [params.productId]
  if (params.productName) customData.content_name = params.productName
  if (params.productId || params.productName) customData.content_type = 'product'
  if (Object.keys(customData).length > 0) entry.custom_data = customData
  return { data: [entry] }
}

/**
 * Envia um evento de conversão pro Meta. NUNCA lança exceção: todo caminho
 * (config ausente, rede fora, Graph API recusando) devolve {ok:false, error},
 * pra fire-and-forget do lado de quem chama (`sendConversionEvent(...).catch(...)`
 * é só rede de segurança extra, o catch nunca deveria disparar de verdade).
 *
 * Idempotência: grava a linha em meta_conversion_events com status 'pending'
 * ANTES de chamar a Graph API (nunca perde o registro se o processo morrer no
 * meio), e o uniqueIndex(companyId, eventId) garante que o mesmo evento de
 * negócio nunca é mandado duas vezes, mesmo em retry futuro.
 */
async function sendMetaConversionEvent(params: SendConversionEventParams): Promise<SendConversionEventResult> {
  try {
    const eventTime = params.eventTime ?? new Date()
    const phone = params.phone ?? null
    const email = params.email ?? null

    if (!phone && !email) {
      return { ok: false, error: 'evento sem telefone nem e-mail, nada para identificar o cliente em user_data' }
    }

    const [config] = await db.select().from(settings).where(eq(settings.companyId, params.companyId))
    const pixelId = (config?.metaPixelId || '').trim()
    const token = (config?.metaAdsAccessToken || '').trim()
    if (!pixelId || !token) {
      return { ok: false, error: 'empresa sem metaPixelId/metaAdsAccessToken configurado (Conversions API desligada)' }
    }

    try {
      await db.insert(metaConversionEvents).values({
        companyId: params.companyId,
        leadId: params.leadId,
        eventName: params.eventName,
        eventId: params.eventId,
        pixelId,
        status: 'pending',
      })
    } catch (err) {
      if (!isUniqueViolation(err)) {
        return { ok: false, error: err instanceof Error ? err.message.slice(0, 200) : 'falha ao gravar log de envio' }
      }
      // Fechamento do CRM: tentativa que FALHOU (token vencido, Graph fora do ar) pode ser
      // refeita quando o lead entrar de novo na coluna, como no CRM antigo (só o 'sent'
      // travava). Enviado, pendente ou resultado incerto (timeout) continua barrado. Máx. 5.
      const retry = params.eventName === META_EVENT_NAMES.crmClosedContract
        ? await db.update(metaConversionEvents)
            .set({ status: 'pending', errorMessage: null, httpStatus: null })
            .where(and(
              eq(metaConversionEvents.companyId, params.companyId),
              eq(metaConversionEvents.eventId, params.eventId),
              eq(metaConversionEvents.status, 'failed'),
              // Só resposta HTTP real (4xx/5xx) é falha definitiva. Timeout/rede (http_status nulo)
              // pode ter chegado ao destino: refazer duplicaria a conversão (o Measurement Protocol
              // do GA4 não deduplica e a Meta só deduplica Pixel x servidor).
              sql`${metaConversionEvents.httpStatus} is not null`,
              sql`${metaConversionEvents.attempts} < 5`,
            ))
            .returning({ id: metaConversionEvents.id })
            .catch(() => [] as Array<{ id: number }>)
        : []
      if (!retry.length) return { ok: false, error: 'evento já enviado antes (event_id duplicado), não reenviado' }
    }

    const payload = buildCapiPayload({
      eventName: params.eventName,
      eventId: params.eventId,
      eventTime,
      phone,
      email,
      name: params.name,
      city: params.city,
      state: params.state,
      country: params.country,
      zipcode: params.zipcode,
      externalId: params.externalId,
      rawPayload: params.rawPayload,
      productId: params.productId,
      productName: params.productName,
      transactionId: params.transactionId,
      value: params.value ?? null,
      currency: params.currency ?? 'BRL',
    })

    const url = new URL(`${GRAPH_HOST}/${GRAPH_VERSION}/${pixelId}/events`)
    const markSent = (httpStatus: number, metaResponse: unknown) =>
      db.update(metaConversionEvents)
        .set({ status: 'sent', httpStatus, metaResponse, sentAt: new Date(), attempts: sql`${metaConversionEvents.attempts} + 1` })
        .where(and(eq(metaConversionEvents.companyId, params.companyId), eq(metaConversionEvents.eventId, params.eventId)))
        .catch(() => {})
    const markFailed = (httpStatus: number | null, metaResponse: unknown, errorMessage: string) =>
      db.update(metaConversionEvents)
        .set({ status: 'failed', httpStatus: httpStatus ?? undefined, metaResponse, errorMessage, attempts: sql`${metaConversionEvents.attempts} + 1` })
        .where(and(eq(metaConversionEvents.companyId, params.companyId), eq(metaConversionEvents.eventId, params.eventId)))
        .catch(() => {})

    try {
      const res = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      const data: { error?: { message?: string } } = await res.json().catch(() => ({}))

      if (!res.ok) {
        const errorMessage = (data?.error?.message || `graph ${res.status}`).slice(0, 300)
        await markFailed(res.status, data, errorMessage)
        return { ok: false, error: errorMessage }
      }

      await markSent(res.status, data)
      return { ok: true }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message.slice(0, 300) : 'falha na chamada à Graph API'
      await markFailed(null, null, errorMessage)
      return { ok: false, error: errorMessage }
    }
  } catch (err) {
    // Rede de segurança final: nenhum caminho acima deveria cair aqui, mas
    // "nunca lança exceção pro chamador" é o contrato desta função.
    return { ok: false, error: err instanceof Error ? err.message.slice(0, 300) : 'falha inesperada no envio de conversão' }
  }
}

/**
 * Dispara Meta e GA4 em paralelo. O resultado retornado continua sendo o da
 * Meta para preservar o contrato dos callers; o GA4 tem log e idempotência
 * próprios e nunca bloqueia o atendimento. O Google Ads importa o key event
 * do GA4 manualmente depois, sem uma segunda conversão direta.
 */
export async function sendConversionEventDetailed(params: SendConversionEventParams): Promise<{
  meta: SendConversionEventResult
  ga4: SendGa4ConversionResult | { ok: false; skipped: true; error: string }
}> {
  if (params.eventName === META_EVENT_NAMES.purchase) {
    const blocked = { ok: false as const, error: 'Purchase não é enviado pelo SAC; a compra já é registrada pelo gateway' }
    return { meta: blocked, ga4: { ...blocked, skipped: true } }
  }
  // GA4 só cobre 'Purchase'/'Schedule'/Fechamento (Ga4SourceEventName): o
  // evento 'Lead' (primeiro contato via WhatsApp API oficial) é só Meta, por
  // pedido do Gastão — não existe hoje um "generate_lead" de GA4 pedido pra
  // isso, e reaproveitar o mesmo nome GA4 do Schedule misturaria os dois
  // conceitos.
  const [meta, ga4] = await Promise.all([
    sendMetaConversionEvent(params),
    params.eventName === META_EVENT_NAMES.lead
      ? Promise.resolve({ ok: false as const, skipped: true as const, error: 'GA4 não cobre o evento Lead' })
      : sendGa4Conversion({
          companyId: params.companyId,
          leadId: params.leadId,
          eventId: params.eventId,
          eventName: params.eventName,
          eventTime: params.eventTime,
          value: params.value,
          currency: params.currency,
          transactionId: params.transactionId,
          productId: params.productId,
          productName: params.productName,
          email: params.email,
          phone: params.phone,
          rawPayload: params.rawPayload,
          clientId: params.ga4ClientId,
          sessionId: params.ga4SessionId,
          requireClientId: params.ga4RequireClientId,
        }),
  ])
  return { meta, ga4 }
}

export async function sendConversionEvent(params: SendConversionEventParams): Promise<SendConversionEventResult> {
  return (await sendConversionEventDetailed(params)).meta
}
