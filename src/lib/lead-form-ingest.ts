import { createHash } from 'node:crypto'
import { and, desc, eq, sql, type SQL } from 'drizzle-orm'
import { after } from 'next/server'
import { db } from '@/lib/db'
import { recoveryLeads, sacAuditEvents, whatsappMessages } from '@/lib/db/schema'
import { getInheritedPauseFields } from '@/lib/bot-pause'
import { sacSqlRows } from '@/lib/sac-pending-rules'
import { isUniqueViolation } from '@/lib/webhook-dedup'
import { normalizeWhatsAppPhone } from '@/lib/whatsapp/jid'
import { canonicalUazapiPhone } from '@/lib/whatsapp/uazapi-phone'
import { brazilianMobilePhoneAlternatives } from '@/lib/whatsapp/sheet-lead-phone'
import { notifyNewLead, type NewLeadNotificationRound } from '@/lib/notify-lead'
import { META_EVENT_NAMES, leadEventId, sendConversionEvent } from '@/lib/meta-conversions-api'

export type LeadFormSource = 'meta_leadgen' | 'google_sheets'
export type LeadFormPlatform = 'sac' | 'import_planilha'

export interface LeadFormAnswerInput {
  key?: string | null
  label?: string | null
  value: unknown
}

export interface LeadFormSubmissionInput {
  companyId: number
  source: LeadFormSource
  platform: LeadFormPlatform
  name?: string | null
  phoneRaw?: string | null
  email?: string | null
  company?: string | null
  jobTitle?: string | null
  formId?: string | null
  formName?: string | null
  pageId?: string | null
  leadgenId?: string | null
  adId?: string | null
  adName?: string | null
  adsetId?: string | null
  adsetName?: string | null
  campaignId?: string | null
  campaignName?: string | null
  isOrganic?: boolean | null
  metaPlatform?: string | null
  sheetName?: string | null
  submittedAt?: Date | string | number | null
  answers?: LeadFormAnswerInput[] | null
  notes?: string | null
}

export interface SanitizedFormAnswer {
  label: string
  value: string
}

export interface NormalizedLeadFormContact {
  phone: string | null
  email: string | null
}

const LEAD_FORM_NO_PHONE = 'lead_form_no_phone'

export type LeadFormIngestResult =
  | { status: 'created'; leadId: number; auditEventRecorded: boolean }
  | { status: 'enriched'; leadId: number; auditEventRecorded: boolean }
  | { status: 'duplicate'; leadId: number }
  | { status: 'skipped'; reason: 'test_lead' | 'sem-telefone' }

/**
 * Erro retentável enquanto a etapa não crítica prepara o índice das submissões Meta.
 */
export class LeadFormAuditIndexUnavailableError extends Error {
  readonly code = 'AUDIT_INDEX_UNAVAILABLE'
  constructor(message = 'Índice único parcial de lead_form_submitted indisponível') {
    super(message)
    this.name = 'LeadFormAuditIndexUnavailableError'
  }
}

// Controles, bidi (U+202A-202E, U+2066-2069, U+200E/200F), largura zero e BOM.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g
const TEST_LEAD_MARKER = /<test\s+lead\b/i
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

const BRAZILIAN_AREA_CODES = new Set([
  '11', '12', '13', '14', '15', '16', '17', '18', '19',
  '21', '22', '24', '27', '28',
  '31', '32', '33', '34', '35', '37', '38',
  '41', '42', '43', '44', '45', '46', '47', '48', '49',
  '51', '53', '54', '55',
  '61', '62', '63', '64', '65', '66', '67', '68', '69',
  '71', '73', '74', '75', '77', '79',
  '81', '82', '83', '84', '85', '86', '87', '88', '89',
  '91', '92', '93', '94', '95', '96', '97', '98', '99',
])

const MAX_ANSWERS = 50
const MAX_ANSWER_VALUE_LENGTH = 500
const MAX_ANSWER_LABEL_LENGTH = 200
const MAX_CREATED_AT_DELAY_MS = 60 * 60 * 1000

const PRIVATE_ANSWER_KEY = /tel|fone|phone|cpf|cnpj|token|senha|secret|key|email|clid|msclkid/
const PRIVATE_ANSWER_TEXT = /@|(?:[[(]\s*(?:at|arroba)\s*[\])])|\b(?:[a-z]*clid|msclkid|_?fbc|_?fbp)\b|\p{Nd}(?:[^\p{L}\p{N}]*\p{Nd}){6}|[a-z\d_~+./=-]{24,}/iu

const GENERIC_TRACKING_SOURCES_SQL = sql`(${recoveryLeads.trackingSource} IS NULL OR lower(trim(${recoveryLeads.trackingSource})) IN ('', 'whatsapp_direto', 'whatsapp', 'whatsapp_sac', 'direto', 'direct', 'agente_ia', 'meta_messaging_unattributed'))`

// Só promove ficha placeholder 'email:' para WhatsApp quando ela NÃO possui atendimento por e-mail
// (fichas Brevo/email_inbound, com mensagens ou eventos de e-mail, ou já contatadas mantêm phone/channel
// intactos para não quebrar brevo/[slug]/route.ts:121 e preservam o telefone do formulário em form_data).
const CAN_PROMOTE_EMAIL_LEAD_SQL = sql`(
  ${recoveryLeads.phone} LIKE 'email:%'
  AND ${recoveryLeads.eventType} = 'meta_lead_ads'
  AND ${recoveryLeads.firstContactAt} IS NULL
  AND ${recoveryLeads.firstHumanMessageAt} IS NULL
  AND coalesce(${recoveryLeads.trackingSource}, '') <> 'email_inbound'
  AND NOT EXISTS (
    SELECT 1 FROM ${whatsappMessages} m
    WHERE m.company_id = ${recoveryLeads.companyId}
      AND (m.lead_id = ${recoveryLeads.id} OR (m.phone = ${recoveryLeads.phone} AND coalesce(m.channel, 'whatsapp') = 'email'))
  )
  AND NOT EXISTS (
    SELECT 1 FROM ${sacAuditEvents} e
    WHERE e.company_id = ${recoveryLeads.companyId}
      AND e.lead_id = ${recoveryLeads.id}
      AND e.type IN ('email_received', 'email_opted_out')
  )
)`

function stripUnsafe(raw: string): string {
  return raw.replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim()
}

function cleanText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = stripUnsafe(String(value))
  if (!text) return null
  return text.slice(0, max)
}

function stringifyAnswerValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) {
    return value
      .map(item => (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean' ? String(item) : ''))
      .filter(Boolean)
      .join(', ')
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  return ''
}

function humanizeFieldKey(key: string): string {
  const spaced = key.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!spaced) return ''
  return spaced === spaced.toLowerCase()
    ? spaced.charAt(0).toUpperCase() + spaced.slice(1)
    : spaced
}

function parseTimestamp(value: Date | string | number | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1_000_000_000_000 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const date = new Date(trimmed)
    return Number.isNaN(date.getTime()) ? null : date
  }
  return null
}

function toBool(value: unknown): boolean {
  return value === true || value === 't' || value === 'true' || value === 1
}

function toIntOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  return null
}

async function ensureLeadFormAuditUniqueIndexReady(): Promise<void> {
  const [index] = sacSqlRows(await db.execute(sql`
    SELECT ix.indisunique AND ix.indisvalid AS ready
    FROM pg_index ix
    WHERE ix.indrelid = 'public.sac_audit_events'::regclass
      AND ix.indexrelid = to_regclass('public.sac_audit_events_company_meta_leadgen_ref_unique')
  `))
  if (!toBool(index?.ready)) throw new LeadFormAuditIndexUnavailableError()
}

/**
 * Aceita celular brasileiro com DDD válido. A saída usa o formato do webhook WhatsApp,
 * com DDI e sem pontuação, na forma canônica usada pelo WhatsApp e pelas planilhas.
 * Fixo e DDI estrangeiro ficam para revisão, pois o envio atual pode alterar esses números.
 */
function parseStrictPhone(rawPhone: string): string | null {
  const cleaned = rawPhone.replace(/^['’]+/, '').replace(/^p:\s*/i, '').trim()
  if (!/^\+?[\d\s().-]+$/.test(cleaned) || cleaned.replace(/\D/g, '').startsWith('00')) return null

  const digits = normalizeWhatsAppPhone(cleaned)
  const withCountryCode = cleaned.startsWith('+') || digits.length >= 12
  if (withCountryCode && !digits.startsWith('55')) return null

  const local = withCountryCode ? digits.slice(2) : digits
  if (!BRAZILIAN_AREA_CODES.has(local.slice(0, 2))) return null
  if (!/^\d{2}(?:[6-9]\d{7}|9\d{8})$/.test(local)) return null
  return canonicalUazapiPhone(`55${local}`)
}

/**
 * Identifica test leads gerados pela ferramenta de testes da Meta Lead Ads
 * (e-mail test@meta.com ou valores "<test lead...>").
 */
export function isMetaTestLead(
  input: Pick<LeadFormSubmissionInput, 'name' | 'phoneRaw' | 'email' | 'company' | 'jobTitle' | 'notes' | 'answers'>,
): boolean {
  const emailLower = cleanText(input.email, 254)?.toLowerCase() ?? null
  if (emailLower === 'test@meta.com') return true

  const scalarFields = [input.name, input.phoneRaw, input.email, input.company, input.jobTitle, input.notes]
  for (const field of scalarFields) {
    if (typeof field === 'string' && TEST_LEAD_MARKER.test(field)) return true
  }

  for (const answer of input.answers ?? []) {
    if (!answer) continue
    const val = stripUnsafe(stringifyAnswerValue(answer.value))
    if (val && TEST_LEAD_MARKER.test(val)) return true
  }

  return false
}

export function normalizeLeadFormContact(input: {
  phoneRaw?: string | null
  email?: string | null
}): NormalizedLeadFormContact {
  const rawEmail = cleanText(input.email, 254)?.toLowerCase() ?? null
  const rawPhone = cleanText(input.phoneRaw, 61)
  return {
    phone: rawPhone && rawPhone.length <= 60 ? parseStrictPhone(rawPhone) : null,
    email: rawEmail && EMAIL_REGEX.test(rawEmail) ? rawEmail : null,
  }
}

/**
 * Exclui respostas livres com indícios de dados pessoais ou credenciais antes dos limites de tamanho.
 */
export function sanitizeFormAnswers(answers: LeadFormAnswerInput[] | null | undefined): {
  answers: SanitizedFormAnswer[]
  formData: Record<string, string>
} {
  const cleanAnswers: SanitizedFormAnswer[] = []
  const formEntries: Array<[string, string]> = []

  for (const item of answers ?? []) {
    if (cleanAnswers.length >= MAX_ANSWERS) break
    if (!item || typeof item !== 'object') continue

    const rawKey = typeof item.key === 'string' ? item.key.trim() : ''
    const rawLabel = typeof item.label === 'string' ? item.label.trim() : ''
    if ([rawKey, rawLabel].some(text => {
      const key = text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '')
      return stripUnsafe(text).startsWith('_') || PRIVATE_ANSWER_KEY.test(key) || isPrivateAnswerText(text)
    })) continue

    const cleanKey = stripUnsafe(rawKey).slice(0, MAX_ANSWER_LABEL_LENGTH)

    const cleanLabelRaw = rawLabel ? stripUnsafe(rawLabel) : humanizeFieldKey(cleanKey)
    const cleanLabel = cleanLabelRaw.slice(0, MAX_ANSWER_LABEL_LENGTH).trim()
    if (!cleanLabel) continue

    const rawValue = stringifyAnswerValue(item.value)
    if (isPrivateAnswerText(rawValue)) continue
    const cleanValue = stripUnsafe(rawValue).slice(0, MAX_ANSWER_VALUE_LENGTH).trim()
    if (!cleanValue) continue

    cleanAnswers.push({ label: cleanLabel, value: cleanValue })
    formEntries.push([cleanKey || cleanLabel, cleanValue])
  }

  return { answers: cleanAnswers, formData: Object.fromEntries(formEntries) }
}

function isPrivateAnswerText(text: string): boolean {
  return PRIVATE_ANSWER_TEXT.test(text.normalize('NFKC').replace(UNSAFE_CHARS, ''))
}

function sanitizeMetaFormAnswers(answers: LeadFormAnswerInput[] | null | undefined) {
  const clean = sanitizeFormAnswers(answers)
  const safeAnswers: SanitizedFormAnswer[] = []
  const formData: Record<string, string> = {}
  // Campos livres podem conter nomes e segredos sem nenhum marcador.
  // Preserva somente respostas binárias de vocabulário fechado e rótulos locais.
  for (const [index, answer] of clean.answers.entries()) {
    const value = answer.value.normalize('NFC').toLowerCase()
    if (!['sim', 'não', 'nao', 'yes', 'no'].includes(value)) continue
    const label = `Pergunta ${index + 1}`
    const choice = value === 'sim' || value === 'yes' ? 'Sim' : 'Não'
    formData[label] = choice
    safeAnswers.push({ label, value: choice })
  }
  return { answers: safeAnswers, formData }
}

/**
 * Respeita atraso máximo de 60 minutos para createdAt (igual ao CRM antigo):
 * se submittedAt estiver dentro dos últimos 60 minutos (e não no futuro), usa submittedAt;
 * caso contrário, usa o instante atual.
 */
export function resolveLeadCreatedAt(
  submittedAt: Date | string | number | null | undefined,
  now: Date = new Date(),
): Date {
  const parsed = parseTimestamp(submittedAt)
  if (!parsed) return now
  const diffMs = now.getTime() - parsed.getTime()
  if (diffMs < 0 || diffMs > MAX_CREATED_AT_DELAY_MS) return now
  return parsed
}

export function buildSubmissionReferenceId(params: {
  companyId: number
  source: LeadFormSource
  leadgenId: string | null
  formId: string | null
  formName: string | null
  sheetName: string | null
  phone: string | null
  email: string | null
  submittedAtIso: string | null
  answers: SanitizedFormAnswer[]
}): string {
  if (params.leadgenId) return params.leadgenId
  const canonical = JSON.stringify({
    companyId: params.companyId,
    source: params.source,
    formId: params.formId,
    formName: params.formName,
    sheetName: params.sheetName,
    phone: params.phone,
    email: params.email,
    submittedAtIso: params.submittedAtIso,
    answers: params.answers,
  })
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32)
}

function findFullPhoneMatch(companyId: number, phone: string, excludeId?: SQL) {
  const variants = [phone, ...brazilianMobilePhoneAlternatives(phone)]
  const variantsSql = sql.join(variants.map(variant => sql`${variant}::text`), sql`, `)
  const storedDigits = sql`regexp_replace(${recoveryLeads.phone}, '[^0-9]', '', 'g')`
  return db
    .select({ id: recoveryLeads.id })
    .from(recoveryLeads)
    .where(and(
      eq(recoveryLeads.companyId, companyId),
      sql`btrim(${recoveryLeads.phone}) ~ '^[+]?[0-9().[:space:]-]+$'`,
      sql`${storedDigits} IN (${variantsSql})`,
      excludeId && sql`${recoveryLeads.id} <> ${excludeId}`,
    ))
    .orderBy(
      sql`CASE WHEN ${recoveryLeads.whatsappConsentStatus} = 'opted_out' THEN 0 ELSE 1 END`,
      recoveryLeads.createdAt, recoveryLeads.id,
    )
    .limit(1)
}

async function findExistingLeadId(companyId: number, phone: string, email: string | null): Promise<number | null> {
  const [foundByPhone] = await findFullPhoneMatch(companyId, phone)
  if (foundByPhone) return foundByPhone.id
  if (!email) return null

  // Só busca ficha de e-mail existente depois de validar o telefone da nova submissão.
  const [foundEmailPlaceholder] = await db
    .select({ id: recoveryLeads.id })
    .from(recoveryLeads)
    .where(and(
      eq(recoveryLeads.companyId, companyId),
      sql`${recoveryLeads.phone} LIKE 'email:%'`,
      sql`(lower(${recoveryLeads.phone}) = ${`email:${email}`} OR lower(trim(coalesce(${recoveryLeads.email}, ''))) = ${email})`,
    ))
    .orderBy(
      sql`CASE WHEN ${recoveryLeads.platform} IN ('sac', 'import_planilha', 'hermes', 'instagram') THEN 0 ELSE 1 END`,
      desc(recoveryLeads.createdAt), desc(recoveryLeads.id),
    )
    .limit(1)
  return foundEmailPlaceholder?.id ?? null
}

async function executeLeadFormAuditLocked(companyId: number, referenceId: string, statement: SQL, recheck?: SQL) {
  const lock = sql`SELECT pg_advisory_xact_lock(${companyId}::integer, hashtext(${`meta_leadgen:${referenceId}`}))`
  // O comando após o lock enxerga o estado confirmado pela entrega anterior.
  if (typeof db.batch === 'function') {
    const [, result, checked] = await db.batch([
      db.execute(lock), db.execute(statement), ...(recheck ? [db.execute(recheck)] : []),
    ])
    return { result, checked }
  }
  return db.transaction(async tx => {
    await tx.execute(lock)
    const result = await tx.execute(statement)
    const checked = recheck ? await tx.execute(recheck) : undefined
    return { result, checked }
  })
}

/** Persiste lead e histórico na mesma instrução e serializa gravações da mesma entrega. */
export async function ingestLeadFormSubmission(
  input: LeadFormSubmissionInput,
  notifications?: NewLeadNotificationRound | false,
): Promise<LeadFormIngestResult> {
  if (!Number.isSafeInteger(input.companyId) || input.companyId <= 0) {
    throw new Error('companyId inválido na ingestão de formulário')
  }

  if (isMetaTestLead(input)) {
    return { status: 'skipped', reason: 'test_lead' }
  }

  const { phone, email } = normalizeLeadFormContact(input)

  const now = new Date()
  const nowIso = now.toISOString()
  const parsedSubmittedAt = parseTimestamp(input.submittedAt)
  const cleanName = cleanText(input.name, 200)
  const cleanCompany = cleanText(input.company, 200)
  const cleanJobTitle = cleanText(input.jobTitle, 200)
  const cleanNotes = cleanText(input.notes, 2000)
  const cleanFormId = cleanText(input.formId, 80)
  const cleanFormName = cleanText(input.formName, 200)
  const cleanLeadgenId = cleanText(input.leadgenId, 80)
  const cleanAdId = cleanText(input.adId, 80)
  const cleanAdName = cleanText(input.adName, 200)
  const cleanAdsetId = cleanText(input.adsetId, 80)
  const cleanAdsetName = cleanText(input.adsetName, 200)
  const cleanCampaignId = cleanText(input.campaignId, 80)
  const cleanCampaignName = cleanText(input.campaignName, 200)
  const cleanMetaPlatform = cleanText(input.metaPlatform, 50)
  const cleanSheetName = cleanText(input.sheetName, 200)
  const isOrganic = Boolean(input.isOrganic)
  const trackingSourceValue = isOrganic ? 'meta_organico' : 'meta_lead_ads'
  const sanitized = input.source === 'meta_leadgen'
    ? sanitizeMetaFormAnswers(input.answers)
    : sanitizeFormAnswers(input.answers)
  const incomingFormDataJson =
    Object.keys(sanitized.formData).length > 0 ? JSON.stringify(sanitized.formData) : null
  const referenceType = input.source === 'meta_leadgen' ? 'meta_leadgen' : 'sheets_row'
  const actorName = input.source === 'meta_leadgen' ? 'Meta Lead Ads' : 'Planilha Google'
  const referenceId = buildSubmissionReferenceId({
    companyId: input.companyId,
    source: input.source,
    leadgenId: cleanLeadgenId,
    formId: cleanFormId,
    formName: cleanFormName,
    sheetName: cleanSheetName,
    phone: phone ?? cleanText(input.phoneRaw, 60),
    email,
    submittedAtIso: parsedSubmittedAt ? parsedSubmittedAt.toISOString() : null,
    answers: sanitized.answers,
  })
  const auditScope = sql`company_id = ${input.companyId} AND reference_type = ${referenceType} AND reference_id = ${referenceId}`
  const handledAudit = sql`
    SELECT type, lead_id FROM ${sacAuditEvents}
    WHERE ${auditScope} AND (type = 'lead_form_submitted'
      ${phone && input.source === 'meta_leadgen' ? sql.empty() : sql`OR type = ${LEAD_FORM_NO_PHONE}`})
  `
  const findHandledSubmission = async (): Promise<LeadFormIngestResult | null> => {
    const [event] = sacSqlRows(await db.execute(sql`${handledAudit} ORDER BY lead_id NULLS LAST LIMIT 1`))
    const leadId = toIntOrNull(event?.lead_id)
    if (leadId !== null) return { status: 'duplicate', leadId }
    return event?.type === LEAD_FORM_NO_PHONE ? { status: 'skipped', reason: 'sem-telefone' } : null
  }

  if (!phone) {
    const payload = JSON.stringify({
      source: input.source,
      reason: 'sem-telefone',
      pageId: input.pageId ?? null,
      formId: cleanFormId,
      adId: cleanAdId,
    })
    await executeLeadFormAuditLocked(input.companyId, referenceId, sql`
      INSERT INTO ${sacAuditEvents} (
        company_id, type, actor_type, actor_id, actor_name, reference_type, reference_id, payload
      )
      SELECT ${input.companyId}, ${LEAD_FORM_NO_PHONE}, 'system', ${input.source}, ${actorName},
        ${referenceType}, ${referenceId}, ${payload}::jsonb
      WHERE NOT EXISTS (${handledAudit})
    `)
    return { status: 'skipped', reason: 'sem-telefone' }
  }

  const handled = await findHandledSubmission()
  if (handled) return handled
  if (input.source === 'meta_leadgen') await ensureLeadFormAuditUniqueIndexReady()

  const auditPayloadJson = JSON.stringify({
    source: input.source,
    formId: cleanFormId,
    formName: input.source === 'meta_leadgen' || isPrivateAnswerText(input.formName ?? '') ? null : cleanFormName,
    leadgenId: cleanLeadgenId,
    sheetName: isPrivateAnswerText(input.sheetName ?? '') ? null : cleanSheetName,
    isOrganic,
    answers: sanitized.answers,
  })

  const enrichUpdateSetSql = sql`
    phone = CASE
      WHEN ${CAN_PROMOTE_EMAIL_LEAD_SQL} THEN ${phone}::text
      ELSE phone
    END,
    channel = CASE
      WHEN ${CAN_PROMOTE_EMAIL_LEAD_SQL} THEN 'whatsapp'
      ELSE channel
    END,
    name = COALESCE(NULLIF(trim(name), ''), ${cleanName}::text, name),
    email = COALESCE(NULLIF(trim(email), ''), ${email}::text, email),
    company = COALESCE(NULLIF(trim(company), ''), ${cleanCompany}::text, company),
    job_title = COALESCE(NULLIF(trim(job_title), ''), ${cleanJobTitle}::text, job_title),
    notes = COALESCE(NULLIF(trim(notes), ''), ${cleanNotes}::text, notes),
    meta_form_id = COALESCE(NULLIF(trim(meta_form_id), ''), ${cleanFormId}::text, meta_form_id),
    meta_leadgen_id = COALESCE(NULLIF(trim(meta_leadgen_id), ''), ${cleanLeadgenId}::text, meta_leadgen_id),
    meta_form_name = COALESCE(NULLIF(trim(meta_form_name), ''), ${cleanFormName}::text, meta_form_name),
    tracking_source = CASE
      WHEN ${GENERIC_TRACKING_SOURCES_SQL} THEN ${trackingSourceValue}::text
      ELSE tracking_source
    END,
    utm_medium = CASE
      WHEN ${GENERIC_TRACKING_SOURCES_SQL} THEN COALESCE(NULLIF(trim(utm_medium), ''), ${cleanMetaPlatform}::text, utm_medium)
      ELSE utm_medium
    END,
    utm_campaign = CASE
      WHEN ${GENERIC_TRACKING_SOURCES_SQL} THEN COALESCE(NULLIF(trim(utm_campaign), ''), ${cleanCampaignName}::text, utm_campaign)
      ELSE utm_campaign
    END,
    meta_campaign_id = CASE
      WHEN ${GENERIC_TRACKING_SOURCES_SQL} THEN COALESCE(NULLIF(trim(meta_campaign_id), ''), ${cleanCampaignId}::text, meta_campaign_id)
      ELSE meta_campaign_id
    END,
    adset_name = CASE
      WHEN ${GENERIC_TRACKING_SOURCES_SQL} THEN COALESCE(NULLIF(trim(adset_name), ''), ${cleanAdsetName}::text, adset_name)
      ELSE adset_name
    END,
    meta_adset_id = CASE
      WHEN ${GENERIC_TRACKING_SOURCES_SQL} THEN COALESCE(NULLIF(trim(meta_adset_id), ''), ${cleanAdsetId}::text, meta_adset_id)
      ELSE meta_adset_id
    END,
    ad_name = CASE
      WHEN ${GENERIC_TRACKING_SOURCES_SQL} THEN COALESCE(NULLIF(trim(ad_name), ''), ${cleanAdName}::text, ad_name)
      ELSE ad_name
    END,
    meta_ad_id = CASE
      WHEN ${GENERIC_TRACKING_SOURCES_SQL} THEN COALESCE(NULLIF(trim(meta_ad_id), ''), ${cleanAdId}::text, meta_ad_id)
      ELSE meta_ad_id
    END,
    form_data = CASE
      WHEN ${recoveryLeads.phone} LIKE 'email:%'
        AND NOT ${CAN_PROMOTE_EMAIL_LEAD_SQL}
      THEN (
        CASE
          WHEN form_data IS NOT NULL AND jsonb_typeof(form_data) = 'object' THEN form_data
          ELSE '{}'::jsonb
        END
        || COALESCE(${incomingFormDataJson}::jsonb, '{}'::jsonb)
        || jsonb_build_object('telefone_formulario', ${phone}::text)
      )
      WHEN ${incomingFormDataJson}::jsonb IS NOT NULL THEN
        CASE
          WHEN form_data IS NOT NULL AND jsonb_typeof(form_data) = 'object' THEN form_data || ${incomingFormDataJson}::jsonb
          ELSE ${incomingFormDataJson}::jsonb
        END
      ELSE form_data
    END,
    updated_at = ${nowIso}::timestamp
  `

  const enrichLeadAtomically = async (existingId: number): Promise<LeadFormIngestResult> => {
    try {
      const { result } = await executeLeadFormAuditLocked(input.companyId, referenceId, sql`
          WITH
            inserted_audit AS (
              INSERT INTO ${sacAuditEvents} (
                company_id, lead_id, type, actor_type, actor_id, actor_name, reference_type, reference_id, payload
              )
              SELECT
                ${input.companyId}::integer,
                r.id,
                'lead_form_submitted'::text,
                'system'::text,
                ${input.source}::text,
                ${actorName}::text,
                ${referenceType}::text,
                ${referenceId}::text,
                ${auditPayloadJson}::jsonb
              FROM ${recoveryLeads} r
              WHERE r.id = ${existingId}::integer
                AND r.company_id = ${input.companyId}::integer
                AND NOT EXISTS (${handledAudit})
              ${input.source === 'meta_leadgen' ? sql`
                ON CONFLICT (company_id, reference_id)
                WHERE type = 'lead_form_submitted' AND reference_type = 'meta_leadgen' AND reference_id IS NOT NULL
                DO NOTHING
              ` : sql.empty()}
              RETURNING id
            ),
            updated_lead AS (
              UPDATE ${recoveryLeads}
              SET ${enrichUpdateSetSql}
              WHERE id = ${existingId}::integer
                AND company_id = ${input.companyId}::integer
                AND EXISTS (SELECT 1 FROM inserted_audit)
              RETURNING id
            )
          SELECT
            EXISTS (SELECT 1 FROM inserted_audit) AS audit_recorded,
            EXISTS (SELECT 1 FROM updated_lead) AS updated
      `)
      const [row] = sacSqlRows(result)

      if (!toBool(row?.audit_recorded)) {
        const handled = await findHandledSubmission()
        if (handled) return handled
        throw new Error('Falha ao atualizar lead e histórico atomicamente')
      }
      if (!toBool(row?.updated)) {
        throw new Error('Falha ao atualizar lead e histórico atomicamente')
      }
      return { status: 'enriched', leadId: existingId, auditEventRecorded: true }
    } catch (err) {
      if (isUniqueViolation(err)) {
        const handled = await findHandledSubmission()
        if (handled) return handled
      }
      throw err
    }
  }

  // Busca ficha prévia pelo identificador Meta antes de procurar pelo contato.
  if (cleanLeadgenId) {
    const [existingByLeadgen] = await db
      .select({ id: recoveryLeads.id })
      .from(recoveryLeads)
      .where(
        and(
          eq(recoveryLeads.companyId, input.companyId),
          eq(recoveryLeads.metaLeadgenId, cleanLeadgenId),
        ),
      )
      .limit(1)
    if (existingByLeadgen) {
      return enrichLeadAtomically(existingByLeadgen.id)
    }
  }

  // Nível 2: dedup por telefone canônico completo (DDI+DDD+número) ou ficha 'email:' pelo mesmo e-mail
  const existingLeadId = await findExistingLeadId(input.companyId, phone, email)
  if (existingLeadId !== null) {
    return enrichLeadAtomically(existingLeadId)
  }

  // Nível 3: inserção atômica de lead novo + evento de histórico em CTE única.
  // Um conflito na gravação do histórico reverte também a inserção do lead.
  const pause = await getInheritedPauseFields(input.companyId, 'whatsapp')
  const createdAtIso = resolveLeadCreatedAt(input.submittedAt, now).toISOString()
  const botPaused = pause.botPaused ?? false
  const botPausedAtIso = pause.botPausedAt?.toISOString() ?? null
  const botPausedBy = pause.botPausedBy ?? null
  const botPausedAll = pause.botPausedAll ?? false
  const botPausedChannel = pause.botPausedChannel ?? null
  try {
    const { result, checked } = await executeLeadFormAuditLocked(input.companyId, referenceId, sql`
        WITH
          matched_phone AS (${findFullPhoneMatch(input.companyId, phone)}),
          inserted_lead AS (
            INSERT INTO ${recoveryLeads} (
              company_id, platform, event_type, phone, name, email, company, job_title, notes,
              channel, tracking_source, utm_medium, utm_campaign, meta_campaign_id,
              adset_name, meta_adset_id, ad_name, meta_ad_id,
              meta_form_id, meta_leadgen_id, meta_form_name, form_data,
              status, pipeline_stage, created_at, updated_at, last_action_at,
              bot_paused, bot_paused_at, bot_paused_by, bot_paused_all, bot_paused_channel
            )
            SELECT
              ${input.companyId}::integer,
              ${input.platform}::text,
              'meta_lead_ads'::text,
              ${phone}::text,
              ${cleanName}::text,
              ${email}::text,
              ${cleanCompany}::text,
              ${cleanJobTitle}::text,
              ${cleanNotes}::text,
              'whatsapp'::text,
              ${trackingSourceValue}::text,
              ${cleanMetaPlatform}::text,
              ${cleanCampaignName}::text,
              ${cleanCampaignId}::text,
              ${cleanAdsetName}::text,
              ${cleanAdsetId}::text,
              ${cleanAdName}::text,
              ${cleanAdId}::text,
              ${cleanFormId}::text,
              ${cleanLeadgenId}::text,
              ${cleanFormName}::text,
              ${incomingFormDataJson}::jsonb,
              'pending'::text,
              'novo_contato'::text,
              ${createdAtIso}::timestamp,
              ${nowIso}::timestamp,
              ${nowIso}::timestamp,
              ${botPaused}::boolean,
              ${botPausedAtIso}::timestamp,
              ${botPausedBy}::text,
              ${botPausedAll}::boolean,
              ${botPausedChannel}::text
            WHERE NOT EXISTS (${handledAudit})
              AND NOT EXISTS (SELECT 1 FROM matched_phone)
            RETURNING id
          ),
          inserted_audit AS (
            INSERT INTO ${sacAuditEvents} (
              company_id, lead_id, type, actor_type, actor_id, actor_name, reference_type, reference_id, payload
            )
            SELECT
              ${input.companyId}::integer,
              inserted_lead.id,
              'lead_form_submitted'::text,
              'system'::text,
              ${input.source}::text,
              ${actorName}::text,
              ${referenceType}::text,
              ${referenceId}::text,
              ${auditPayloadJson}::jsonb
            FROM inserted_lead
            RETURNING id
          )
        SELECT
          (SELECT id FROM inserted_lead) AS lead_id,
          (SELECT id FROM matched_phone) AS existing_id,
          EXISTS (SELECT 1 FROM inserted_audit) AS audit_recorded
    `, sql`
      -- Novo snapshot antes do commit. Só a ficha provisória e o evento
      -- escritos nesta transação podem ser desfeitos, sem apagar histórico.
      WITH created_audit AS (
        SELECT id, lead_id FROM ${sacAuditEvents}
        WHERE ${auditScope} AND type = 'lead_form_submitted'
          AND xmin = pg_current_xact_id()::text::xid
      ), matched_phone AS (
        SELECT created_audit.id AS audit_id, candidate.id AS existing_id
        FROM created_audit
        CROSS JOIN LATERAL (${findFullPhoneMatch(input.companyId, phone, sql`created_audit.lead_id`)}) candidate
      ), discarded_audit AS (
        DELETE FROM ${sacAuditEvents}
        WHERE id = (SELECT audit_id FROM matched_phone)
        RETURNING lead_id
      ), discarded_lead AS (
        DELETE FROM ${recoveryLeads}
        WHERE id = (SELECT lead_id FROM discarded_audit)
        RETURNING id
      )
      SELECT existing_id FROM matched_phone WHERE EXISTS (SELECT 1 FROM discarded_lead)
    `)
    const [row] = sacSqlRows(result)
    const [rechecked] = checked ? sacSqlRows(checked) : []
    const matchedId = toIntOrNull(rechecked?.existing_id ?? row?.existing_id)
    if (matchedId !== null) {
      const previouslyHandled = await findHandledSubmission()
      if (previouslyHandled) return previouslyHandled
      return enrichLeadAtomically(matchedId)
    }

    const leadId = toIntOrNull(row?.lead_id)
    if (leadId === null || !toBool(row?.audit_recorded)) {
      const handled = await findHandledSubmission()
      if (handled) return handled
      throw new Error('Falha ao inserir lead e histórico atomicamente')
    }

    if (input.source === 'meta_leadgen' && parsedSubmittedAt && notifications !== false) {
      const candidate = { id: leadId, createdAt: parsedSubmittedAt, insertedAt: now }
      if (notifications) notifications.add(input.companyId, candidate)
      else await notifyNewLead(input.companyId, candidate)
    }

    // Evento "Lead" pra Meta Conversions API: até 29/12/2026 só disparava
    // pra lead novo chegado via WhatsApp API oficial (webhooks/whatsapp/
    // route.ts) — formulário nativo da Meta (Lead Ads/Instant Forms) nunca
    // alimentava o pixel, achado real do Gastão por áudio ("nem os leads
    // das campanhas de formulário geram leads no pixel"). Só pra
    // 'meta_leadgen' (não 'google_sheets', que não vem de anúncio da Meta);
    // sem metaPixelId/metaAdsAccessToken em settings, sendConversionEvent só
    // devolve ok:false, sem lançar.
    //
    // after(), não `void` solto (achado bloqueante do qa, 29/12/2026): o
    // único chamador de produção é o cron serverless
    // (api/cron/sync-meta-leadforms/route.ts), que já usa after() pro mesmo
    // motivo (notificationRound.flush(), linha ~67 daquele arquivo) — a
    // função pode ser congelada assim que a resposta HTTP é enviada, matando
    // o fetch à Graph API ainda em voo e perdendo o evento (status fica
    // 'pending' pra sempre, sem cron de reconciliação pra essa tabela).
    if (input.source === 'meta_leadgen') {
      after(() =>
        sendConversionEvent({
          companyId: input.companyId,
          leadId,
          eventName: META_EVENT_NAMES.lead,
          eventId: leadEventId(input.companyId, leadId),
          phone,
          email,
          name: cleanName,
          productName: 'Lead Ads (formulário)',
        }).catch(() => {}),
      )
    }

    return {
      status: 'created',
      leadId,
      auditEventRecorded: true,
    }
  } catch (err) {
    // Corrida entre requisições concorrentes (índice único do histórico, de leadgen_id ou de company_id+phone)
    if (isUniqueViolation(err)) {
      const handled = await findHandledSubmission()
      if (handled) return handled

      if (cleanLeadgenId) {
        const [raceByLeadgen] = await db
          .select({ id: recoveryLeads.id })
          .from(recoveryLeads)
          .where(
            and(
              eq(recoveryLeads.companyId, input.companyId),
              eq(recoveryLeads.metaLeadgenId, cleanLeadgenId),
            ),
          )
          .limit(1)
        if (raceByLeadgen) {
          return enrichLeadAtomically(raceByLeadgen.id)
        }
      }

      const raceExistingId = await findExistingLeadId(input.companyId, phone, email)
      if (raceExistingId !== null) {
        return enrichLeadAtomically(raceExistingId)
      }
    }
    throw err
  }
}
