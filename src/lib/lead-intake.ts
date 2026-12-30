// Entrada pública de leads por formulário de site / Elementor / API (substitui, quando o
// Gastão mandar, o "site_api" e o webhook do Elementor do CRM antigo). Pedido de 30/12/2026:
// "todas as funções que estão lá no CRM têm que estar funcionando hoje".
//
// Contrato de campos = o do CRM antigo (crm-unico: /api/webhooks/[orgSlug] e /api/sync/leads):
// nome/name, email, telefone/whatsapp/phone, empresa, mensagem, utm_*, ids de clique, ids do GA4,
// coluna de entrada (stage/etapa/coluna), formato do Elementor (fields[nome][value]) e honeypot.
//
// Segurança:
// - Token POR EMPRESA, derivado (HMAC-SHA256) do segredo de webhook que já existe na Vercel:
//   nada novo no banco nem em variável de ambiente, e o token de uma empresa não vale em outra.
//   Sem segredo configurado a rota falha fechada (503). Slug inexistente e token errado dão a
//   mesma resposta 401 (não dá para descobrir quais empresas existem).
// - Limite de chamadas por empresa contado em webhook_received (serverless não tem memória comum).
// - Idempotência: o mesmo telefone (com as variações do 9º dígito) ou o mesmo e-mail na mesma
//   empresa nunca cria um segundo lead; devolve o que já existe.
// - Nada de dado pessoal em log. Em webhook_received vão só os nomes dos campos e o resultado.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, gte, sql } from 'drizzle-orm'
import type { db as productionDatabase } from '@/lib/db'
import { companies, recoveryLeads, sacAuditEvents, settings, webhookReceived } from '@/lib/db/schema'
import { normalizeLeadFormContact, sanitizeFormAnswers, type LeadFormAnswerInput } from '@/lib/lead-form-ingest'
import { brazilianMobilePhoneAlternatives } from '@/lib/whatsapp/sheet-lead-phone'
import { getInheritedPauseFields } from '@/lib/bot-pause'
import { isClosedPipelineStage, isLostColumnTitle, isWonColumnTitle, normalizeColumnText } from '@/lib/column-semantics'
import { DEFAULT_PIPELINE_COLUMNS } from '@/lib/pipeline-columns-update'

export type LeadIntakeDatabase = typeof productionDatabase

export const LEAD_INTAKE_SOURCE = 'lead_intake'
export const LEAD_INTAKE_MAX_BODY_BYTES = 64 * 1024
export const LEAD_INTAKE_RATE_LIMIT_PER_MINUTE = 120
const MAX_TRACKING_VALUE = 128

// ───────────────────────── token por empresa ─────────────────────────

export function leadIntakeSecret(): string | null {
  return process.env.SAC_WEBHOOK_SECRET || process.env.RECUPERAVENDAS_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET || null
}

export function leadIntakeToken(companyId: number, secret: string): string {
  return createHmac('sha256', secret).update(`lead-intake:${companyId}`).digest('base64url')
}

export function verifyLeadIntakeToken(companyId: number, incoming: string | null | undefined, secret: string): boolean {
  if (!incoming) return false
  const expected = Buffer.from(leadIntakeToken(companyId, secret))
  const received = Buffer.from(incoming.trim())
  return received.length === expected.length && timingSafeEqual(received, expected)
}

// ───────────────────────── leitura do corpo ─────────────────────────

const ALIASES: Record<string, string[]> = {
  name: ['name', 'nome', 'fullname', 'nomecompleto', 'seunome'],
  firstName: ['firstname', 'primeironome'],
  lastName: ['lastname', 'sobrenome'],
  email: ['email', 'emailaddress', 'seuemail'],
  phone: ['phone', 'telefone', 'whatsapp', 'celular', 'tel', 'fone', 'mobile', 'phonenumber', 'whatsappnumber', 'seuwhatsapp'],
  company: ['company', 'empresa', 'nomedaempresa'],
  message: ['message', 'mensagem', 'notes', 'observacao', 'observacoes', 'msg'],
  stage: ['stage', 'estagio', 'coluna', 'column', 'etapa'],
  utmSource: ['utmsource'],
  utmMedium: ['utmmedium'],
  utmCampaign: ['utmcampaign'],
  utmTerm: ['utmterm'],
  utmContent: ['utmcontent'],
  sourceFallback: ['campaignsource', 'origem', 'source'],
  pagePath: ['pagepath', 'page', 'pageurl', 'url', 'landingpage'],
  eventId: ['eventid', 'metaeventid'],
  pixel: ['pixel'],
  redirect: ['redirect', 'redirecturl'],
}

// Chaves de rastreio guardadas em form_data com "_" na frente, como as do CRM antigo e do que já foi importado.
const TRACKING_KEYS: Array<[string, string]> = [
  ['fbclid', '_fbclid'], ['gclid', '_gclid'], ['gbraid', '_gbraid'], ['wbraid', '_wbraid'],
  ['msclkid', '_msclkid'], ['ttclid', '_ttclid'], ['fbc', '_fbc'], ['fbp', '_fbp'],
  ['trackingv', '_tracking_v'], ['gaclientid', '_ga_client_id'], ['gasessionid', '_ga_session_id'],
]

// 'website' fica de fora de propósito: é campo comum de formulário B2B e descartaria lead real.
const HONEYPOT_KEYS = ['empresawebsite', 'urlcheck', 'honeypot', 'hp']
const SPAM_EMAIL_DOMAINS = new Set(['mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com', 'yopmail.com', 'sharklasers.com'])

function compactKey(key: string): string {
  return key.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '')
}

/** Página de origem sem a query (UTMs e ids de clique já vêm nos próprios campos e não devem ficar duplicados no histórico). */
function pathOnly(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  return value.split(/[?#]/)[0]
}

/** Achata o formato do Elementor (fields[nome][value], form_fields[nome]) e do JSON aninhado em pares chave/valor. */
export function flattenIntakeBody(input: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const put = (key: string, value: unknown) => {
    if (value === null || value === undefined) return
    if (key === 'meta' && typeof value === 'object') return // metadados do Elementor (data, hora, navegador, crédito)
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      if (!(key in out)) out[key] = String(value)
    } else if (Array.isArray(value)) {
      const joined = value.filter(item => typeof item === 'string' || typeof item === 'number').join(', ')
      if (joined && !(key in out)) out[key] = joined
    } else if (typeof value === 'object') {
      const record = value as Record<string, unknown>
      // Elementor em JSON: { fields: { nome: { value: "x", title: "Nome" } } }
      if ('value' in record && Object.keys(record).every(k => ['value', 'title', 'id', 'type', 'raw_value', 'required'].includes(k))) {
        put(key, record.value)
        return
      }
      for (const [childKey, child] of Object.entries(record)) put(childKey, child)
    }
  }
  if (input && typeof input === 'object') {
    for (const [rawKey, value] of Object.entries(input as Record<string, unknown>)) {
      if (/^fields\[[^\]]+\]\[(?!value\])/.test(rawKey)) continue // fields[x][title], [type], [id], [raw_value]
      if (/^meta\[/.test(rawKey)) {
        // Metadados do Elementor: só a página de origem interessa.
        if (/^meta\[page_url\]\[value\]$/.test(rawKey)) put('page_path', pathOnly(value))
        continue
      }
      const elementor = rawKey.match(/^(?:fields|form_fields)\[([^\]]+)\](?:\[value\])?$/)
      if (elementor) {
        put(elementor[1], value)
        continue
      }
      put(rawKey, value)
    }
  }
  return out
}

export interface IntakeFields {
  name: string | null
  email: string | null
  phoneRaw: string | null
  company: string | null
  message: string | null
  stage: string | null
  utmSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  utmTerm: string | null
  utmContent: string | null
  pagePath: string | null
  eventId: string | null
  pixelOff: boolean
  redirect: string | null
  honeypot: boolean
  tracking: Record<string, string>
  extras: LeadFormAnswerInput[]
}

function clean(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, max) : null
}

/** event_id do pixel do navegador: só caracteres simples e nunca um id interno (crm_fechado_, lead_, purchase_...) que bloquearia outro evento. */
function safeEventId(value: string | null): string | null {
  if (!value || !/^[A-Za-z0-9_.:-]{1,64}$/.test(value)) return null
  return /^(crm_fechado|lead|purchase|schedule)_/i.test(value) ? null : value
}

export function parseIntakeFields(flat: Record<string, string>): IntakeFields {
  const byCompact = new Map<string, { key: string; value: string }>()
  for (const [key, value] of Object.entries(flat)) {
    const compact = compactKey(key)
    if (compact && !byCompact.has(compact)) byCompact.set(compact, { key, value })
  }
  const used = new Set<string>()
  const pick = (field: keyof typeof ALIASES): string | null => {
    for (const alias of ALIASES[field]) {
      const hit = byCompact.get(alias)
      if (hit && hit.value.trim()) {
        used.add(alias)
        return hit.value
      }
    }
    return null
  }
  const first = pick('firstName')
  const last = pick('lastName')
  const name = pick('name') ?? ([first, last].filter(Boolean).join(' ') || null)
  const utmSource = pick('utmSource') ?? pick('sourceFallback')
  const tracking: Record<string, string> = {}
  for (const [alias, storeKey] of TRACKING_KEYS) {
    const hit = byCompact.get(alias)
    if (hit) {
      used.add(alias)
      const value = clean(hit.value, MAX_TRACKING_VALUE)
      if (value) tracking[storeKey] = value
    }
  }
  const pagePath = pick('pagePath')
  const pixel = pick('pixel')
  const honeypot = HONEYPOT_KEYS.some(alias => {
    const hit = byCompact.get(alias)
    if (hit) used.add(alias)
    return Boolean(hit && hit.value.trim())
  })
  const fields: IntakeFields = {
    name: clean(name, 200),
    email: clean(pick('email'), 254),
    phoneRaw: clean(pick('phone'), 61),
    company: clean(pick('company'), 200),
    message: clean(pick('message'), 2000),
    stage: clean(pick('stage'), 150),
    utmSource: clean(utmSource, 200),
    utmMedium: clean(pick('utmMedium'), 200),
    utmCampaign: clean(pick('utmCampaign'), 200),
    utmTerm: clean(pick('utmTerm'), 200),
    utmContent: clean(pick('utmContent'), 200),
    pagePath: clean(pathOnly(pagePath), 300),
    eventId: safeEventId(clean(pick('eventId'), MAX_TRACKING_VALUE)),
    pixelOff: pixel !== null && ['0', 'false', 'off', 'nao', 'não', 'no'].includes(pixel.trim().toLowerCase()),
    redirect: clean(pick('redirect'), 500),
    honeypot,
    tracking,
    extras: [],
  }
  for (const [compact, { key, value }] of byCompact) {
    if (used.has(compact) || !value.trim()) continue
    if (['token', 'orgslug', 'slug', 'source', 'action', 'formid', 'formname', 'postid', 'referer', 'queriedid'].includes(compact)) continue
    fields.extras.push({ key, label: key, value })
  }
  return fields
}

export function isSpamEmail(email: string | null): boolean {
  const domain = email?.split('@')[1]?.toLowerCase()
  return Boolean(domain && SPAM_EMAIL_DOMAINS.has(domain))
}

// ───────────────────────── gravação ─────────────────────────

export interface IntakeCompany { id: number; slug: string; name: string }

export type IntakeOutcome =
  | { status: 'created'; leadId: number; pipelineStage: string; phone: string; email: string | null; name: string | null; createdAt: Date }
  | { status: 'exists'; leadId: number }
  | { status: 'ignored'; reason: 'honeypot' | 'spam' }
  | { status: 'invalid'; reason: 'sem_contato' }

/** Coluna de entrada: a pedida (por id ou título) se existir; senão a primeira coluna da empresa. */
export function resolveEntryStage(requested: string | null, pipelineColumns: unknown): string {
  const columns = Array.isArray(pipelineColumns) && pipelineColumns.length > 0
    ? (pipelineColumns as Array<{ id?: unknown; label?: unknown }>).filter(c => typeof c?.id === 'string')
    : DEFAULT_PIPELINE_COLUMNS
  if (requested) {
    const wanted = normalizeColumnText(requested)
    const hit = columns.find(column => normalizeColumnText(String(column.id)) === wanted || normalizeColumnText(typeof column.label === 'string' ? column.label : '') === wanted)
    // Entrada pública nunca cria lead já ganho ou perdido (inflaria o Analytics e dispararia o fechamento).
    const title = hit ? (typeof hit.label === 'string' ? hit.label : String(hit.id)) : ''
    if (hit && !isWonColumnTitle(title) && !isLostColumnTitle(title) && !isClosedPipelineStage(String(hit.id), columns)) return String(hit.id)
  }
  return String(columns[0]?.id ?? 'novo_contato')
}

const uniquePhoneWhere = sql`${recoveryLeads.platform} in ('instagram', 'sac', 'hermes', 'import_planilha')`

async function findExisting(database: LeadIntakeDatabase, companyId: number, phone: string | null, email: string | null): Promise<number | null> {
  if (phone) {
    const variants = [phone, ...brazilianMobilePhoneAlternatives(phone)]
    const variantsSql = sql.join(variants.map(variant => sql`${variant}::text`), sql`, `)
    const storedDigits = sql`regexp_replace(${recoveryLeads.phone}, '[^0-9]', '', 'g')`
    const [byPhone] = await database
      .select({ id: recoveryLeads.id })
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        sql`btrim(${recoveryLeads.phone}) ~ '^[+]?[0-9().[:space:]-]+$'`,
        sql`${storedDigits} IN (${variantsSql})`,
      ))
      .orderBy(recoveryLeads.createdAt, recoveryLeads.id)
      .limit(1)
    if (byPhone) return byPhone.id
  }
  if (email) {
    const [byEmail] = await database
      .select({ id: recoveryLeads.id })
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        sql`(lower(trim(coalesce(${recoveryLeads.email}, ''))) = ${email} OR lower(${recoveryLeads.phone}) = ${`email:${email}`})`,
      ))
      .orderBy(recoveryLeads.createdAt, recoveryLeads.id)
      .limit(1)
    if (byEmail) return byEmail.id
  }
  return null
}

function buildFormData(fields: IntakeFields): Record<string, unknown> | null {
  const sanitized = sanitizeFormAnswers(fields.extras).formData
  const data: Record<string, unknown> = { ...sanitized, ...fields.tracking }
  if (fields.pagePath) data._page_path = fields.pagePath
  return Object.keys(data).length > 0 ? data : null
}

export async function recordLeadIntake(
  database: LeadIntakeDatabase,
  company: IntakeCompany,
  fields: IntakeFields,
  now: Date = new Date(),
): Promise<IntakeOutcome> {
  if (fields.honeypot) return { status: 'ignored', reason: 'honeypot' }
  const contact = normalizeLeadFormContact({ phoneRaw: fields.phoneRaw, email: fields.email })
  if (isSpamEmail(contact.email)) return { status: 'ignored', reason: 'spam' }
  if (!contact.phone && !contact.email) return { status: 'invalid', reason: 'sem_contato' }

  const storedPhone = contact.phone ?? `email:${contact.email}`
  const channel = contact.phone ? 'whatsapp' : 'email'

  const submissionPayload = {
    source: 'site_form',
    formName: fields.pagePath,
    utmSource: fields.utmSource,
    utmCampaign: fields.utmCampaign,
    answers: sanitizeFormAnswers(fields.extras).answers,
  }
  const writeHistory = async (leadId: number) => {
    await database.insert(sacAuditEvents).values({
      companyId: company.id,
      leadId,
      type: 'lead_form_submitted',
      actorType: 'system',
      actorId: 'site_form',
      actorName: 'Formulário do site',
      referenceType: 'site_form',
      payload: submissionPayload,
    }).catch(() => undefined)
  }

  const existingId = await findExisting(database, company.id, contact.phone, contact.email)
  if (existingId !== null) {
    await writeHistory(existingId)
    return { status: 'exists', leadId: existingId }
  }

  const [config] = await database
    .select({ pipelineColumns: settings.pipelineColumns })
    .from(settings)
    .where(eq(settings.companyId, company.id))
    .limit(1)
  const pipelineStage = resolveEntryStage(fields.stage, config?.pipelineColumns)
  const pause = await getInheritedPauseFields(company.id, channel)
  const formData = buildFormData(fields)
  const click = fields.tracking

  const [created] = await database
    .insert(recoveryLeads)
    .values({
      companyId: company.id,
      platform: 'sac',
      eventType: 'lead_form_submitted',
      phone: storedPhone,
      name: fields.name,
      email: contact.email,
      company: fields.company,
      notes: fields.message,
      channel,
      trackingSource: fields.utmSource,
      utmMedium: fields.utmMedium,
      utmCampaign: fields.utmCampaign,
      utmContent: fields.utmContent,
      utmTerm: fields.utmTerm,
      googleClickId: click._gclid ?? null,
      googleGbraid: click._gbraid ?? null,
      googleWbraid: click._wbraid ?? null,
      formData,
      status: 'pending',
      pipelineStage,
      createdAt: now,
      updatedAt: now,
      lastActionAt: now,
      botPaused: pause.botPaused ?? false,
      botPausedAt: pause.botPausedAt ?? null,
      botPausedBy: pause.botPausedBy ?? null,
      botPausedAll: pause.botPausedAll ?? false,
      botPausedChannel: pause.botPausedChannel ?? null,
    })
    .onConflictDoNothing({ target: [recoveryLeads.companyId, recoveryLeads.phone], where: uniquePhoneWhere })
    .returning({ id: recoveryLeads.id })

  if (!created) {
    // Corrida: outra requisição do mesmo contato gravou primeiro.
    const raceId = await findExisting(database, company.id, contact.phone, contact.email)
    if (raceId === null) throw new Error('lead_intake: conflito sem lead existente')
    await writeHistory(raceId)
    return { status: 'exists', leadId: raceId }
  }
  await writeHistory(created.id)
  return { status: 'created', leadId: created.id, pipelineStage, phone: storedPhone, email: contact.email, name: fields.name, createdAt: now }
}

// ───────────────────────── limite e empresa ─────────────────────────

export async function findCompanyBySlug(database: LeadIntakeDatabase, slug: string): Promise<IntakeCompany | null> {
  const [row] = await database
    .select({ id: companies.id, slug: companies.slug, name: companies.name })
    .from(companies)
    .where(eq(companies.slug, slug))
    .limit(1)
  return row ? { id: row.id, slug: row.slug, name: row.name } : null
}

/** Nome de campo seguro para o log: curto e sem cara de e-mail ou telefone. */
function logFieldName(name: string): string {
  const short = name.slice(0, 64)
  return /@|\d{7,}/.test(short) ? '[campo omitido]' : short
}

/**
 * Conta as chamadas do último minuto e, se ainda estiver dentro do limite, registra esta (sem dado pessoal).
 * Chamadas acima do limite NÃO gravam linha: quem estoura o limite não consegue manter a janela cheia nem encher a tabela.
 */
export async function registerIntakeCall(database: LeadIntakeDatabase, company: IntakeCompany, fieldNames: string[], now: Date = new Date()): Promise<{ count: number; callId: number | null }> {
  const since = new Date(now.getTime() - 60_000)
  const [{ total }] = await database
    .select({ total: sql<number>`cast(count(*) as int)` })
    .from(webhookReceived)
    .where(and(eq(webhookReceived.companyId, company.id), eq(webhookReceived.source, LEAD_INTAKE_SOURCE), gte(webhookReceived.receivedAt, since)))
  if (total >= LEAD_INTAKE_RATE_LIMIT_PER_MINUTE) return { count: total + 1, callId: null }
  const [row] = await database.insert(webhookReceived).values({
    companyId: company.id,
    slug: company.slug,
    source: LEAD_INTAKE_SOURCE,
    event: 'form_submitted',
    processed: false,
    rawBody: { fields: fieldNames.slice(0, 60).map(logFieldName) },
    receivedAt: now,
  }).returning({ id: webhookReceived.id })
  return { count: total + 1, callId: row.id }
}

export async function markIntakeResult(database: LeadIntakeDatabase, callId: number | null, outcome: IntakeOutcome['status'], leadId: number | null): Promise<void> {
  if (callId === null) return
  const handled = outcome === 'created' || outcome === 'exists'
  await database
    .update(webhookReceived)
    .set({ processed: handled, skipReason: handled ? null : outcome, leadId })
    .where(eq(webhookReceived.id, callId))
    .catch(() => undefined)
}
