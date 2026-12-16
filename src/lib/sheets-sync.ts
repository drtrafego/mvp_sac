import { createHash } from 'node:crypto'
import postgres from 'postgres'
import { and, asc, desc, eq, inArray, ne, or, exists, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { db } from '@/lib/db'
import {
  companyPauseSwitches,
  recoveryLeads,
  sacAuditEvents,
  sheetsIntegrations,
  syncCursors,
} from '@/lib/db/schema'
import { extractSpreadsheetId, fetchSheetData, getSpreadsheetMeta, GoogleSheetsError } from '@/lib/google-sheets'
import { SHEET_SHARING_REQUIRED } from '@/lib/sheets-messages'
import { formatBrazilianPhone } from '@/lib/phone'
import { canonicalUazapiPhone, phoneLookupVariants } from '@/lib/whatsapp/uazapi-phone'
import { pauseFieldsFromSwitch, pickBlockingSwitch, isPauseSwitchScope, type PauseSwitchState } from '@/lib/bot-pause'
import { NewLeadNotificationRound } from '@/lib/notify-lead'
import { shouldReuseOpportunity, type OpportunityCandidate } from '@/lib/lead-opportunity-dedup'

export const ATRASO_MAXIMO_MS = 60 * 60 * 1000 // 60 minutos
export const CRON_SYNC_SHEETS_ADVISORY_LOCK_KEY = 77422003
export const SHEETS_CRON_BUDGET_MS = 45_000
export const SHEET_ACCESS_CONFLICT = 'Planilha indisponível para esta integração.'
export const SHEET_ACCESS_DENIED = 'Planilha ainda não liberada pelo administrador do sistema.'
export const SHEET_LINKED_TO_ANOTHER_COMPANY = 'Essa planilha já está vinculada a outra empresa'
const ROWS_PER_BATCH = 100
const CURSOR_SOURCE = 'google_sheets'
const SHEET_RANGE_COLUMNS = 'A:ZZ'
const SHEETS_REGISTRATION_LOCK_NAMESPACE = 77423

export const META_TECHNICAL = new Set<string>([
  'id',
  'lead_id',
  'created_time',
  'ad_id',
  'ad_name',
  'adset_id',
  'adset_name',
  'campaign_id',
  'campaign_name',
  'form_id',
  'form_name',
  'is_organic',
  'organic_lead',
  'platform',
  'lead_status',
  'partner_name',
  'retailer_item_id',
  'custom_disclaimer_responses',
])

const NAME_ALIASES = [
  'full_name',
  'nome_completo',
  'nome',
  'name',
  'nome_e_sobrenome',
  'seu_nome',
  'qual_e_o_seu_nome',
  'qual_seu_nome',
  'lead_name',
  'cliente',
  'contato',
]

const FIRST_NAME_ALIASES = ['first_name', 'primeiro_nome', 'nome_proprio']
const LAST_NAME_ALIASES = ['last_name', 'sobrenome', 'ultimo_nome']

const PHONE_ALIASES = [
  'phone_number',
  'phone',
  'telefone',
  'whatsapp',
  'celular',
  'fone',
  'tel',
  'numero_de_telefone',
  'numero_telefone',
  'numero_whatsapp',
  'whatsapp_com_ddd',
  'telefone_com_ddd',
  'seu_whatsapp',
  'seu_telefone',
  'mobile',
  'mobile_phone',
  'work_phone_number',
]

const EMAIL_ALIASES = [
  'email',
  'e_mail',
  'mail',
  'email_address',
  'endereco_de_email',
  'endereco_de_e_mail',
  'seu_email',
  'seu_e_mail',
  'work_email',
  'email_corporativo',
  'e_mail_corporativo',
]

const COMPANY_ALIASES = [
  'company_name',
  'company',
  'empresa',
  'nome_da_empresa',
  'nome_empresa',
  'organizacao',
  'negocio',
  'clinica',
  'consultorio',
  'loja',
]

const JOB_TITLE_ALIASES = [
  'job_title',
  'cargo',
  'funcao',
  'profissao',
  'ocupacao',
  'posicao',
  'papel',
  'role',
  'title',
  'seu_cargo',
  'qual_e_o_seu_cargo',
  'qual_seu_cargo',
]

const STANDARD_CONTACT_SLUGS = new Set<string>([
  ...NAME_ALIASES,
  ...FIRST_NAME_ALIASES,
  ...LAST_NAME_ALIASES,
  ...PHONE_ALIASES,
  ...EMAIL_ALIASES,
  ...COMPANY_ALIASES,
  ...JOB_TITLE_ALIASES,
])

const META_TEST_LEAD_MARKER_RE = /<test\s+lead\b/i

export type SheetsIntegrationRow = typeof sheetsIntegrations.$inferSelect

export interface ParsedSheetLead {
  name: string | null
  phone: string | null
  email: string | null
  company: string | null
  jobTitle: string | null
  createdTimeRaw: string | null
  metaLeadgenId: string | null
  metaAdId: string | null
  adName: string | null
  metaAdsetId: string | null
  adsetName: string | null
  metaCampaignId: string | null
  utmCampaign: string | null
  metaFormId: string | null
  metaFormName: string | null
  isOrganic: boolean
  metaPlatform: string | null
  hasMetaAttribution: boolean
  formData: Record<string, unknown>
}

export interface SheetSyncResult {
  ok: boolean
  created: number
  skipped: number
  conflicts: number
  total: number
  error?: string
  status?: 403
  partial?: boolean
}

export interface SheetsCronResult {
  processed: number
  succeeded: number
  failed: number
  created: number
  skipped: number
  conflicts: number
  totalRows: number
  stoppedEarly: boolean
  remaining: number
}

export interface SyncDependencies {
  dbClient?: typeof db
  fetchSheetDataFn?: typeof fetchSheetData
  now?: () => Date
  deadlineMs?: number
}

/**
 * Escapa o nome da aba para notação A1 do Google Sheets, preservando espaços,
 * hifens, parênteses e apóstrofos (`'` duplicado como `''`).
 */
export function quoteTab(tabName: string): string {
  const escaped = tabName.replace(/'/g, "''")
  return `'${escaped}'`
}

/**
 * Monta o range de leitura sempre em A:ZZ (nunca A:Z) para suportar planilhas
 * da Meta com mais de 26 colunas.
 */
export function buildSheetRange(sheetName?: string | null): string {
  const trimmed = typeof sheetName === 'string' ? sheetName.trim() : ''
  if (!trimmed) return SHEET_RANGE_COLUMNS
  return `${quoteTab(trimmed)}!${SHEET_RANGE_COLUMNS}`
}

/**
 * Normaliza cabeçalho de coluna para slug ASCII sem acentos nem underscore inicial.
 */
export function slugifyHeader(raw: string): string {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^_+/, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/**
 * Preserva acentos e espaços do cabeçalho removendo underscores iniciais.
 */
export function displayKey(raw: string): string {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .replace(/^_+/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function cleanMetaPrefixedId(raw: string | null | undefined, prefix: string): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const re = new RegExp(`^${prefix}:(?=\\d+$)`, 'i')
  return trimmed.replace(re, '')
}

function parseOrganicFlag(raw: string | null | undefined): boolean | null {
  if (!raw) return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  if (['true', '1', 'sim', 'yes', 'verdadeiro'].includes(normalized)) return true
  if (['false', '0', 'nao', 'não', 'no', 'falso'].includes(normalized)) return false
  return null
}

/**
 * Converte created_time vindo da Meta / Google Sheets para Date.
 * Aceita ISO 8601 e formato brasileiro DD/MM/YYYY [HH:mm[:ss]].
 */
export function parseMetaCreatedTime(raw: string | null | undefined): Date | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  // Formato brasileiro DD/MM/YYYY HH:mm:ss
  const brMatch = trimmed.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
  )
  if (brMatch) {
    const [, dd, mm, yyyy, hh = '0', min = '0', ss = '0'] = brMatch
    const parsed = new Date(
      Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(min), Number(ss)),
    )
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  const parsed = new Date(trimmed)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * Regra ATRASO_MAXIMO_MS (60 min):
 * - Atraso <= 60 min (ou created_time ausente/inválido): usa `now`.
 * - Atraso > 60 min (lead antigo/backfill): preserva o `created_time` da Meta.
 */
export function resolveLeadCreatedAt(
  createdTimeRaw: string | null | undefined,
  now: Date = new Date(),
): { createdAt: Date; originalCreatedTime: Date | null; usedOriginal: boolean } {
  const original = parseMetaCreatedTime(createdTimeRaw)
  if (!original) {
    return { createdAt: now, originalCreatedTime: null, usedOriginal: false }
  }
  const delayMs = now.getTime() - original.getTime()
  if (delayMs > ATRASO_MAXIMO_MS) {
    return { createdAt: original, originalCreatedTime: original, usedOriginal: true }
  }
  return { createdAt: now, originalCreatedTime: original, usedOriginal: false }
}

function firstByAliases(valuesBySlug: Map<string, string>, aliases: readonly string[]): string | null {
  for (const alias of aliases) {
    const val = valuesBySlug.get(alias)
    if (val) return val
  }
  return null
}

function normalizeSheetPhone(raw: string | null): string | null {
  if (!raw) return null
  const digits = raw.replace(/\D/g, '').replace(/^0+/, '')
  const withCountryCode = /^55\d{10,11}$/.test(digits)
  const local = withCountryCode ? digits.slice(2) : digits
  if (withCountryCode || !raw.startsWith('+')) {
    // O comprimento distingue DDD 55 de DDI 55. Fixo conserva oito dígitos.
    if (/^\d{2}[2-5]\d{7}$/.test(local)) return `55${local}`
    if (/^\d{2}([6-9]\d{7}|9\d{8})$/.test(local)) {
      const canonical = canonicalUazapiPhone(`55${local}`)
      if (canonical) return canonical
    }
  }
  const phone = formatBrazilianPhone(raw)
  return phone.length >= 7 ? phone : null
}

const SYNC_ERROR_CLASSES = [
  'erro de banco', 'planilha inacessível', 'linha inválida', SHEET_ACCESS_DENIED, SHEET_SHARING_REQUIRED,
] as const
type SyncErrorClass = typeof SYNC_ERROR_CLASSES[number]

// Never propagate exception text or parameters, including legacy errors saved in the database.
export function sanitizeSyncError(value: unknown, fallback: SyncErrorClass = 'erro de banco'): string {
  const known = SYNC_ERROR_CLASSES.find(errorClass => errorClass === value)
  return known ?? fallback
}

function spreadsheetVetoes(): ((companyId: number, spreadsheetId: string) => boolean) {
  const companiesBySheet = new Map<string, Set<string>>()
  try {
    const map: unknown = JSON.parse(process.env.GOOGLE_SHEETS_COMPANY_MAP?.trim() || '{}')
    if (!map || typeof map !== 'object' || Array.isArray(map)) return () => true

    for (const [company, ids] of Object.entries(map)) {
      if (!/^[1-9]\d*$/.test(company) || !Array.isArray(ids)) return () => true
      for (const id of ids) {
        if (typeof id !== 'string' || extractSpreadsheetId(id) !== id) return () => true
        const companies = companiesBySheet.get(id) ?? new Set<string>()
        companies.add(company)
        companiesBySheet.set(id, companies)
      }
    }
  } catch {
    return () => true
  }
  return (companyId, spreadsheetId) => {
    const companies = companiesBySheet.get(spreadsheetId)
    return !!companies && (companies.size > 1 || !companies.has(String(companyId)))
  }
}

export async function loadSheetIntegrations(
  scope: SQL | undefined,
  orderBy: SQL[] = [],
  dbClient = db,
) {
  // Inclui vínculos pausados e abas de todas as empresas para determinar o dono do arquivo.
  // A promoção pelo menor ID só vale para duplicatas entre empresas anteriores ao bloqueio com HTTP 409.
  const owners = dbClient.selectDistinctOn([sheetsIntegrations.spreadsheetId], {
    spreadsheetId: sheetsIntegrations.spreadsheetId,
    companyId: sheetsIntegrations.companyId,
  }).from(sheetsIntegrations).orderBy(sheetsIntegrations.spreadsheetId, sheetsIntegrations.id).as('sheet_owners')
  const rows = await dbClient.select({ integration: sheetsIntegrations, ownerCompanyId: owners.companyId })
    .from(sheetsIntegrations)
    .innerJoin(owners, eq(owners.spreadsheetId, sheetsIntegrations.spreadsheetId))
    .where(scope)
    .orderBy(...orderBy)
  const vetoes = spreadsheetVetoes()
  return rows.map(({ integration, ownerCompanyId }) => ({
    integration,
    allowed: ownerCompanyId === integration.companyId && !vetoes(integration.companyId, integration.spreadsheetId),
  }))
}

export async function isSpreadsheetAuthorized(companyId: number, spreadsheetId: string): Promise<boolean> {
  const [link] = await loadSheetIntegrations(and(
    eq(sheetsIntegrations.companyId, companyId), eq(sheetsIntegrations.spreadsheetId, spreadsheetId),
  ))
  return link?.allowed ?? false
}

export async function registerSheetIntegration(companyId: number, spreadsheetId: string, sheetName: string | null) {
  const foreignLink = exists(db.select({ id: sheetsIntegrations.id }).from(sheetsIntegrations).where(and(
    eq(sheetsIntegrations.spreadsheetId, spreadsheetId), ne(sheetsIntegrations.companyId, companyId),
  )))
  const vetoed = spreadsheetVetoes()(companyId, spreadsheetId)
  // O segundo comando da transação lê o vínculo confirmado pelo cadastro anterior após obter o lock.
  const [, result] = await db.batch([
    db.execute(sql`select pg_advisory_xact_lock(${SHEETS_REGISTRATION_LOCK_NAMESPACE}, hashtext(${spreadsheetId}))`),
    db.execute<{ conflict: boolean; id: number | null }>(sql`
      with registered as (
        insert into ${sheetsIntegrations} (company_id, spreadsheet_id, sheet_name)
        select ${companyId}::integer, ${spreadsheetId}::text, ${sheetName}::text
        where not ${foreignLink} and not ${vetoed}::boolean
        on conflict do nothing
        returning id
      )
      select ${foreignLink} as conflict, (select id from registered) as id
    `),
  ])
  const { conflict, id } = result.rows[0]
  if (conflict) return { error: SHEET_LINKED_TO_ANOTHER_COMPANY, status: 409 } as const
  if (vetoed) return { error: SHEET_ACCESS_DENIED, status: 403 } as const
  if (id === null) return { error: SHEET_ACCESS_CONFLICT, status: 409 } as const

  const [link] = await db.select().from(sheetsIntegrations).where(and(
    eq(sheetsIntegrations.id, id), eq(sheetsIntegrations.companyId, companyId),
  ))
  if (!link) return { error: SHEET_ACCESS_CONFLICT, status: 409 } as const
  return { integration: link }
}

function conflictMessage(count: number): string {
  return `${count} conflito(s) de identificação.`
}

export function publicSheetIntegration(
  integration: SheetsIntegrationRow,
  allowed: boolean,
) {
  if (!allowed) {
    return {
      ...integration, spreadsheetId: null, sheetName: null, title: null,
      lastSyncedAt: null, lastSyncStatus: 'error', lastSyncCount: 0, lastSyncError: SHEET_ACCESS_DENIED,
    }
  }
  const { lastSyncError, lastSyncStatus } = integration
  const conflicts = lastSyncStatus === 'success' || lastSyncStatus === 'partial'
    ? lastSyncError?.match(/^([1-9]\d{0,7}) conflito\(s\) de identificação\.$/)
    : null
  return {
    ...integration,
    lastSyncError: conflicts ? conflictMessage(Number(conflicts[1]))
      : lastSyncError === null ? null : sanitizeSyncError(lastSyncError),
  }
}

const MAPPED_HEADERS = {
  name: NAME_ALIASES,
  firstName: FIRST_NAME_ALIASES,
  lastName: LAST_NAME_ALIASES,
  phone: PHONE_ALIASES,
  email: EMAIL_ALIASES,
  company: COMPANY_ALIASES,
  jobTitle: JOB_TITLE_ALIASES,
}

export function mappedSheetHeaders(headers: string[]): string[] {
  const slugs = new Set(headers.map(slugifyHeader))
  return [
    ...Object.entries(MAPPED_HEADERS).filter(([, aliases]) => aliases.some(alias => slugs.has(alias))).map(([field]) => field),
    ...Array.from(META_TECHNICAL).filter(field => slugs.has(field)),
  ]
}

function cursorScope(companyId: number, integrationId: number) {
  return and(
    eq(syncCursors.companyId, companyId),
    eq(syncCursors.source, CURSOR_SOURCE),
    eq(syncCursors.sourceKey, String(integrationId)),
  )
}

export async function deleteSheetIntegration(companyId: number, integrationId: number) {
  const [deleted] = await db.batch([
    db.execute<{ id: number }>(sql`
      delete from sheets_integrations where company_id = ${companyId} and id = ${integrationId} returning id
    `),
    db.delete(syncCursors).where(cursorScope(companyId, integrationId)),
  ])
  return deleted.rows[0]
}

/**
 * Interpreta as linhas brutas de uma aba do Google Sheets segundo as regras
 * de Meta Lead Ads (portado do CRM antigo).
 */
export function parseSheetRows(
  rows: string[][],
  sheetName?: string | null,
): ParsedSheetLead[] {
  if (!Array.isArray(rows) || rows.length < 2) return []

  const headerRow = rows[0] ?? []
  const columns = headerRow.map((rawHeader, index) => ({
    index,
    slug: slugifyHeader(rawHeader ?? ''),
    display: displayKey(rawHeader ?? ''),
  }))

  // Preserva o displayKey da primeira ocorrência de cada slug (mantendo acentos)
  const displayBySlug = new Map<string, string>()
  for (const col of columns) {
    if (!col.slug) continue
    if (!displayBySlug.has(col.slug)) {
      displayBySlug.set(col.slug, col.display || col.slug)
    }
  }

  const trimmedSheetName = typeof sheetName === 'string' && sheetName.trim() ? sheetName.trim() : null
  const leads: ParsedSheetLead[] = []

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]
    if (!Array.isArray(row) || row.length === 0) continue

    const valuesBySlug = new Map<string, string>()
    let hasMetaTestMarker = false

    for (const col of columns) {
      if (!col.slug) continue
      const rawCell = row[col.index]
      const value = typeof rawCell === 'string' ? rawCell.trim() : rawCell == null ? '' : String(rawCell).trim()
      if (!value) continue

      if (META_TEST_LEAD_MARKER_RE.test(value)) {
        hasMetaTestMarker = true
      }

      // Colunas duplicadas com mesmo slug: vence o primeiro valor preenchido
      if (!valuesBySlug.has(col.slug)) {
        valuesBySlug.set(col.slug, value)
      }
    }

    if (valuesBySlug.size === 0 || hasMetaTestMarker) continue

    const rawEmail = firstByAliases(valuesBySlug, EMAIL_ALIASES)
    const email = rawEmail ? rawEmail.trim().toLowerCase() : null
    if (email === 'test@meta.com') continue

    const phone = normalizeSheetPhone(firstByAliases(valuesBySlug, PHONE_ALIASES))

    // Precisa de telefone ou e-mail para identificar/contatar o lead
    if (!phone && !email) continue

    const fullName = firstByAliases(valuesBySlug, NAME_ALIASES)
    const firstName = firstByAliases(valuesBySlug, FIRST_NAME_ALIASES)
    const lastName = firstByAliases(valuesBySlug, LAST_NAME_ALIASES)
    const name = fullName || [firstName, lastName].filter(Boolean).join(' ') || null

    const company = firstByAliases(valuesBySlug, COMPANY_ALIASES)
    const jobTitle = firstByAliases(valuesBySlug, JOB_TITLE_ALIASES)

    const metaLeadgenId = cleanMetaPrefixedId(
      valuesBySlug.get('lead_id') ?? valuesBySlug.get('id'),
      'l',
    )
    const createdTimeRaw = valuesBySlug.get('created_time') ?? null
    const metaAdId = cleanMetaPrefixedId(valuesBySlug.get('ad_id'), 'ag')
    const adName = valuesBySlug.get('ad_name') ?? null
    const metaAdsetId = cleanMetaPrefixedId(valuesBySlug.get('adset_id'), 'as')
    const adsetName = valuesBySlug.get('adset_name') ?? null
    const metaCampaignId = cleanMetaPrefixedId(valuesBySlug.get('campaign_id'), 'c')
    const utmCampaign = valuesBySlug.get('campaign_name') ?? null
    const metaFormId = cleanMetaPrefixedId(valuesBySlug.get('form_id'), 'f')
    const metaFormName = valuesBySlug.get('form_name') ?? null
    const organicFlag = parseOrganicFlag(
      valuesBySlug.get('is_organic') ?? valuesBySlug.get('organic_lead'),
    )
    const isOrganic = organicFlag === true
    const metaPlatform = valuesBySlug.get('platform') ?? null

    const hasMetaAttribution = Boolean(
      metaLeadgenId ||
      metaFormId ||
      metaFormName ||
      metaAdId ||
      adName ||
      metaAdsetId ||
      adsetName ||
      metaCampaignId ||
      utmCampaign ||
      organicFlag !== null ||
      metaPlatform,
    )

    const formData: Record<string, unknown> = {}
    for (const [slug, value] of valuesBySlug.entries()) {
      if (META_TECHNICAL.has(slug) || STANDARD_CONTACT_SLUGS.has(slug)) {
        continue
      }
      const key = displayBySlug.get(slug) || slug
      formData[key] = value
    }

    formData._is_organic = isOrganic
    if (metaPlatform) formData._platform = metaPlatform
    if (trimmedSheetName) formData._sheet_name = trimmedSheetName

    leads.push({
      name,
      phone,
      email,
      company,
      jobTitle,
      createdTimeRaw,
      metaLeadgenId,
      metaAdId,
      adName,
      metaAdsetId,
      adsetName,
      metaCampaignId,
      utmCampaign,
      metaFormId,
      metaFormName,
      isOrganic,
      metaPlatform,
      hasMetaAttribution,
      formData,
    })
  }

  return leads
}

async function resolvePauseFields(
  dbClient: typeof db,
  companyId: number,
  channel: string,
  now: Date,
): Promise<Partial<ReturnType<typeof pauseFieldsFromSwitch>>> {
  try {
    const rows = await dbClient
      .select()
      .from(companyPauseSwitches)
      .where(eq(companyPauseSwitches.companyId, companyId))
    const switches: PauseSwitchState[] = rows
      .filter(row => isPauseSwitchScope(row.scope))
      .map(row => ({
        scope: row.scope as PauseSwitchState['scope'],
        active: row.active,
        pausedAt: row.pausedAt ?? null,
        pausedBy: row.pausedBy ?? null,
        reason: row.reason ?? null,
      }))
    const blocking = pickBlockingSwitch(switches, channel)
    return blocking ? pauseFieldsFromSwitch(blocking, now) : {}
  } catch {
    return {}
  }
}

interface MatchingLeadCandidate extends OpportunityCandidate {
  id: number
}

async function findExistingLeadsForCompany(
  dbClient: typeof db,
  companyId: number,
  phone: string | null,
  email: string | null,
): Promise<MatchingLeadCandidate[]> {
  if (!phone && !email) return []

  const withDdi = phone ? phoneLookupVariants(phone) : []
  const variants = phone && /^55\d{10,11}$/.test(phone)
    ? [...withDdi, ...withDdi.map(variant => variant.slice(2))]
    : withDdi
  const storedDigits = sql<string>`ltrim(regexp_replace(${recoveryLeads.phone}, '[^0-9]', '', 'g'), '0')`
  const contactMatch = phone
    ? and(sql`${recoveryLeads.phone} ~ '^[+0-9(). -]+$'`, inArray(storedDigits, variants))
    : or(
      eq(recoveryLeads.phone, `email:${email!.toLowerCase()}`),
      sql`lower(btrim(coalesce(${recoveryLeads.email}, ''))) = ${email!.toLowerCase()}`,
    )
  const existing = await dbClient
    .select({
      id: recoveryLeads.id,
      createdAt: recoveryLeads.createdAt,
      metaLeadgenId: recoveryLeads.metaLeadgenId,
      lastSubmissionAt: sql<Date | null>`(
        select max(${sacAuditEvents.occurredAt})
        from ${sacAuditEvents}
        where ${sacAuditEvents.companyId} = ${companyId}
          and ${sacAuditEvents.leadId} = ${recoveryLeads.id}
          and ${sacAuditEvents.type} = 'lead_form_submitted'
      )`.mapWith(sacAuditEvents.occurredAt),
    })
    .from(recoveryLeads)
    .where(and(
      eq(recoveryLeads.companyId, companyId),
      contactMatch,
    ))
    .orderBy(desc(recoveryLeads.createdAt), desc(recoveryLeads.id))
  return existing.map(row => ({
    id: row.id,
    occurredAt: row.lastSubmissionAt ?? row.createdAt ?? null,
    sourceSubmissionId: row.metaLeadgenId ?? null,
  }))
}

function fillSheetLeadBlanks(dbClient: typeof db, companyId: number, id: number, lead: ParsedSheetLead) {
  const formData = recoveryLeads.formData
  const fillTextBlank = (field: SQLWrapper, value: string | null) => sql`case
    when nullif(btrim(${field}), '') is null then coalesce(${value}, ${field})
    else ${field} end`
  return dbClient.update(recoveryLeads).set({
    name: fillTextBlank(recoveryLeads.name, lead.name),
    email: fillTextBlank(recoveryLeads.email, lead.email),
    company: fillTextBlank(recoveryLeads.company, lead.company),
    jobTitle: fillTextBlank(recoveryLeads.jobTitle, lead.jobTitle),
    formData: sql`case when ${formData} is null or jsonb_typeof(${formData}) in ('object', 'null') then
      coalesce(nullif(${formData}, 'null'::jsonb), '{}'::jsonb) || coalesce((
        select jsonb_object_agg(key, value)
        from jsonb_each(${JSON.stringify(lead.formData)}::jsonb)
        where ${formData} ->> key is null or (
          jsonb_typeof(${formData} -> key) = 'string' and btrim(${formData} ->> key) = ''
        )
      ), '{}'::jsonb)
      else ${formData} end`,
  }).where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, companyId)))
}

function reopenSheetLeadOpportunity(
  dbClient: typeof db,
  companyId: number,
  id: number,
  lead: ParsedSheetLead,
  createdAt: Date,
  now: Date,
  event: ReturnType<typeof sheetSubmission>,
) {
  const trackingSource = lead.isOrganic
    ? 'meta_lead_ads_organic'
    : lead.hasMetaAttribution
      ? 'meta_lead_ads'
      : 'google_sheets'
  return dbClient.batch([
    dbClient.update(recoveryLeads).set({
      name: lead.name ?? undefined,
      email: lead.email ?? undefined,
      company: lead.company ?? undefined,
      jobTitle: lead.jobTitle ?? undefined,
      notes: lead.createdTimeRaw ? `Criado no formulário: ${lead.createdTimeRaw}` : undefined,
      trackingSource,
      utmCampaign: lead.utmCampaign,
      adsetName: lead.adsetName,
      adName: lead.adName,
      metaCampaignId: lead.metaCampaignId,
      metaAdsetId: lead.metaAdsetId,
      metaAdId: lead.metaAdId,
      metaFormId: lead.metaFormId,
      metaLeadgenId: lead.metaLeadgenId,
      metaFormName: lead.metaFormName,
      formData: lead.formData,
      status: 'pending',
      pipelineStage: null,
      sacCaseState: 'reaberto',
      sacCaseEpisode: sql`coalesce(${recoveryLeads.sacCaseEpisode}, 1) + 1`,
      lastActionAt: createdAt,
      updatedAt: now,
    }).where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, companyId))),
    dbClient.insert(sacAuditEvents).values({ ...event, leadId: id }),
  ])
}

function sheetSubmission(integration: SheetsIntegrationRow, lead: ParsedSheetLead, occurredAt: Date) {
  const fingerprint = createHash('sha256').update(JSON.stringify([
    lead.metaLeadgenId, lead.createdTimeRaw,
    Object.entries(lead.formData).sort(([a], [b]) => a.localeCompare(b)),
  ])).digest('hex')
  const { id: integrationId, companyId, spreadsheetId, sheetName } = integration
  return {
    companyId,
    type: 'lead_form_submitted',
    actorType: 'system',
    actorId: 'google_sheets_sync',
    actorName: 'Google Sheets Sync',
    referenceType: 'sheets_integration',
    referenceId: String(integrationId),
    payload: {
      source: 'google_sheets', integrationId, spreadsheetId, sheetName,
      submissionFingerprint: fingerprint,
      metaFormId: lead.metaFormId,
      metaFormName: lead.metaFormName,
      metaLeadgenId: lead.metaLeadgenId,
      isOrganic: lead.isOrganic,
      platform: lead.metaPlatform,
      createdTimeRaw: lead.createdTimeRaw,
      formData: lead.formData,
    },
    occurredAt,
  }
}

async function ingestSheetLeadRow(
  dbClient: typeof db,
  integration: SheetsIntegrationRow,
  lead: ParsedSheetLead,
  now: Date,
): Promise<{ id: number; createdAt: Date | null } | 'skipped' | 'conflict'> {
  const { companyId } = integration
  const { createdAt, originalCreatedTime } = resolveLeadCreatedAt(lead.createdTimeRaw, now)
  const event = sheetSubmission(integration, lead, createdAt)
  const [recordedSubmission] = await dbClient.select({ leadId: sacAuditEvents.leadId }).from(sacAuditEvents).where(and(
    eq(sacAuditEvents.companyId, companyId), eq(sacAuditEvents.type, event.type),
    eq(sacAuditEvents.referenceType, event.referenceType), eq(sacAuditEvents.referenceId, event.referenceId),
    sql`${sacAuditEvents.payload} ->> 'submissionFingerprint' = ${event.payload.submissionFingerprint}`,
  )).limit(1)
  if (recordedSubmission?.leadId) {
    await fillSheetLeadBlanks(dbClient, companyId, recordedSubmission.leadId, lead)
    return 'skipped'
  }

  let candidates = await findExistingLeadsForCompany(dbClient, companyId, lead.phone, lead.email)
  const reuseExisting = shouldReuseOpportunity({
    incomingAt: originalCreatedTime,
    sourceSubmissionId: lead.metaLeadgenId,
    candidates,
  })
  let existingId = reuseExisting ? candidates[0]?.id ?? null : null
  const channel = lead.phone ? 'whatsapp' : 'email'
  const storedPhone = lead.phone ?? `email:${lead.email}`
  const trackingSource = lead.isOrganic
    ? 'meta_lead_ads_organic'
    : lead.hasMetaAttribution
      ? 'meta_lead_ads'
      : 'google_sheets'
  const notes = lead.createdTimeRaw
    ? `Criado no formulário: ${lead.createdTimeRaw}`
    : null

  if (!reuseExisting && candidates[0]) {
    await reopenSheetLeadOpportunity(dbClient, companyId, candidates[0].id, lead, createdAt, now, event)
    return { id: candidates[0].id, createdAt: originalCreatedTime }
  }

  if (existingId === null) {
    const pauseFields = await resolvePauseFields(dbClient, companyId, channel, now)
    const insertLead = dbClient
      .insert(recoveryLeads)
      .values({
        companyId,
        platform: 'import_planilha',
        eventType: 'lead_form_submitted',
        phone: storedPhone,
        name: lead.name,
        email: lead.email,
        company: lead.company,
        jobTitle: lead.jobTitle,
        notes,
        channel,
        trackingSource,
        utmCampaign: lead.utmCampaign,
        adsetName: lead.adsetName,
        adName: lead.adName,
        metaCampaignId: lead.metaCampaignId,
        metaAdsetId: lead.metaAdsetId,
        metaAdId: lead.metaAdId,
        metaFormId: lead.metaFormId,
        metaLeadgenId: lead.metaLeadgenId,
        metaFormName: lead.metaFormName,
        formData: lead.formData,
        status: 'pending',
        ...pauseFields,
        lastActionAt: createdAt,
        createdAt,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: recoveryLeads.id })

    // Se o histórico falhar, o PostgreSQL reverte a inserção do lead na mesma instrução.
    const { rows } = await dbClient.execute<{ lead_id: number }>(sql`
      with inserted_lead as (${insertLead.getSQL()})
      insert into ${sacAuditEvents}
        (company_id, lead_id, type, actor_type, actor_id, actor_name, reference_type, reference_id, payload, occurred_at)
      select ${event.companyId}, id, ${event.type}, ${event.actorType}, ${event.actorId}, ${event.actorName},
        ${event.referenceType}, ${event.referenceId}, ${JSON.stringify(event.payload)}::jsonb,
        ${sql.param(event.occurredAt, sacAuditEvents.occurredAt)}
      from inserted_lead
      returning lead_id
    `)
    // O aviso exige a data explícita da fonte. `createdAt` pode usar `now`
    // para persistência, mas data ausente/inválida nunca prova lead recente.
    if (rows.length > 0) return { id: rows[0].lead_id, createdAt: originalCreatedTime }

    if (lead.metaLeadgenId) {
      const [bySubmission] = await dbClient.select({ id: recoveryLeads.id }).from(recoveryLeads).where(and(
        eq(recoveryLeads.companyId, companyId), eq(recoveryLeads.metaLeadgenId, lead.metaLeadgenId),
      )).limit(1)
      existingId = bySubmission?.id ?? null
    }
    candidates = await findExistingLeadsForCompany(dbClient, companyId, lead.phone, lead.email)
    existingId ??= shouldReuseOpportunity({
      incomingAt: originalCreatedTime,
      sourceSubmissionId: lead.metaLeadgenId,
      candidates,
    }) ? candidates[0]?.id ?? null : null
    if (existingId === null) return 'conflict'
  }

  const fillBlanks = fillSheetLeadBlanks(dbClient, companyId, existingId, lead)
  await dbClient.batch([fillBlanks, dbClient.insert(sacAuditEvents).values({ ...event, leadId: existingId })])
  return 'skipped'
}

function integrationScope(integration: SheetsIntegrationRow) {
  return and(eq(sheetsIntegrations.id, integration.id), eq(sheetsIntegrations.companyId, integration.companyId))
}

async function saveSyncProgress(
  dbClient: typeof db,
  integration: SheetsIntegrationRow,
  progress: { nextRow: number; created: number; conflicts: number; historical: boolean },
  status: 'success' | 'partial',
  now: Date,
) {
  const scope = cursorScope(integration.companyId, integration.id)
  const { nextRow, created, conflicts, historical } = progress
  // O cursor anterior guardava só a linha. O segundo campo acumula conflitos da mesma varredura.
  const position = `${nextRow}:${conflicts}`
  const newestSyncedId = historical ? 'historical' : 'incremental'
  const cursor = status === 'success' ? dbClient.delete(syncCursors).where(scope) : dbClient
    .insert(syncCursors)
    .values({
      companyId: integration.companyId, source: CURSOR_SOURCE, sourceKey: String(integration.id),
      backfillBeforeId: position, newestSyncedId, lastRunAt: now, updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [syncCursors.companyId, syncCursors.source, syncCursors.sourceKey],
      set: { backfillBeforeId: position, newestSyncedId, lastRunAt: now, updatedAt: now },
    })
  await dbClient.batch([
    cursor,
    dbClient.update(sheetsIntegrations).set({
      lastSyncedAt: now, lastSyncStatus: status, lastSyncCount: created,
      lastSyncError: conflicts ? conflictMessage(conflicts) : null, updatedAt: now,
    }).where(integrationScope(integration)),
  ])
}

async function saveSyncError(
  dbClient: typeof db,
  integration: SheetsIntegrationRow,
  lastSyncError: string,
  now: Date,
) {
  await dbClient.update(sheetsIntegrations).set({
    ...(integration.lastSyncedAt === null ? {} : { lastSyncedAt: now }),
    lastSyncStatus: 'error', lastSyncError, updatedAt: now,
  }).where(integrationScope(integration)).catch(error => {
    console.error('[sheets-sync] Falha ao gravar erro de sincronização', sanitizeSyncError(error))
  })
}

export async function syncSingleIntegration(
  integration: SheetsIntegrationRow,
  deps: SyncDependencies = {},
  allowed?: boolean,
  round?: NewLeadNotificationRound,
): Promise<SheetSyncResult> {
  const dbClient = deps.dbClient ?? db
  const fetchFn = deps.fetchSheetDataFn ?? fetchSheetData
  const now = deps.now ?? (() => new Date())
  const timeLeft = () => (deps.deadlineMs ?? Infinity) - now().getTime()
  const signal = () => deps.deadlineMs === undefined ? undefined : AbortSignal.timeout(Math.max(1, timeLeft()))
  let created = 0
  let skipped = 0
  let conflicts = 0
  let nextRow = 2
  let previousCount = 0
  let previousConflicts = 0
  let checkpointRow = nextRow
  let errorClass: SyncErrorClass = 'erro de banco'
  const notifications = round ?? new NewLeadNotificationRound()
  let historical = integration.lastSyncedAt === null

  const result = () => ({ ok: true, created, skipped, conflicts, total: created + skipped + conflicts })
  const save = async (status: 'success' | 'partial') => {
    await saveSyncProgress(dbClient, integration, {
      nextRow, created: previousCount + created, conflicts: previousConflicts + conflicts, historical,
    }, status, now())
    checkpointRow = nextRow
  }
  const suspend = async () => {
    await save('partial')
    return { ...result(), partial: true }
  }

  try {
    const authorized = allowed ?? (await loadSheetIntegrations(and(
      integrationScope(integration), eq(sheetsIntegrations.spreadsheetId, integration.spreadsheetId),
    ), [], dbClient))[0]?.allowed
    if (!authorized) {
      await saveSyncError(dbClient, integration, SHEET_ACCESS_DENIED, now())
      return { ...result(), ok: false, status: 403, error: SHEET_ACCESS_DENIED }
    }
    const [cursor] = await dbClient.select({
      position: syncCursors.backfillBeforeId, scanKind: syncCursors.newestSyncedId,
    })
      .from(syncCursors).where(cursorScope(integration.companyId, integration.id))
    // Cursores legados não registravam a fase. Retomada parcial/erro sem a
    // marca explícita `incremental` é tratada como histórica por segurança.
    historical ||= cursor?.scanKind === 'historical'
      || (Boolean(cursor?.position) && cursor?.scanKind !== 'incremental')
      || (['partial', 'error'].includes(integration.lastSyncStatus ?? '') && cursor?.scanKind !== 'incremental')
    if (cursor?.position) {
      const [row, count] = cursor.position.split(':')
      nextRow = Math.max(2, Number(row) || 2)
      previousConflicts = Number(count) || 0
      previousCount = integration.lastSyncCount
      checkpointRow = nextRow
    }
    if (timeLeft() <= 0) return await suspend()

    errorClass = 'planilha inacessível'
    const { spreadsheetId, sheetName } = integration
    const meta = await getSpreadsheetMeta(spreadsheetId, signal())
    const tab = meta.grid.find(grid => grid.title === (sheetName ?? meta.tabs[0]))
    if (!tab) throw new Error('Aba inexistente ou sem grade')
    if (timeLeft() <= 0) {
      errorClass = 'erro de banco'
      return await suspend()
    }
    // O CRM antigo lê a faixa útil da aba em uma única chamada. Fazer uma
    // chamada por bloco de 100 linhas usa o rowCount físico do Google (em
    // geral 1.000+ linhas, quase todas vazias) e estoura a cota por minuto
    // quando várias planilhas entram juntas. A API já omite linhas vazias no
    // final; o cursor continua permitindo retomar só o processamento local.
    const sheetRows = await fetchFn(spreadsheetId, buildSheetRange(tab.title), signal())
    const [headers = []] = sheetRows
    const finalRow = sheetRows.length

    while (nextRow <= finalRow && timeLeft() > 0) {
      const endRow = Math.min(finalRow, nextRow + ROWS_PER_BATCH - 1)
      const rows = sheetRows.slice(nextRow - 1, endRow)
      const startRow = nextRow
      while (nextRow < startRow + rows.length && nextRow <= endRow && timeLeft() > 0) {
        errorClass = 'linha inválida'
        const [lead] = parseSheetRows([headers, rows[nextRow - startRow] ?? []], tab.title)
        errorClass = 'erro de banco'
        if (lead) {
          const insertedAt = now()
          const outcome = await ingestSheetLeadRow(dbClient, integration, lead, insertedAt)
          if (typeof outcome === 'object') {
            created += 1
            if (!historical && outcome.createdAt) {
              notifications.add(integration.companyId, { ...outcome, createdAt: outcome.createdAt, insertedAt })
            }
          }
          else if (outcome === 'conflict') conflicts += 1
          else skipped += 1
        }
        nextRow += 1
      }

      if (nextRow === startRow + rows.length) nextRow = endRow + 1
      errorClass = 'erro de banco'
      if (nextRow > finalRow) break
      await save('partial')
      if (timeLeft() <= 0) return { ...result(), partial: true }
    }

    errorClass = 'erro de banco'
    if (nextRow <= finalRow) return await suspend()
    await save('success')
    return result()
  } catch (error) {
    if (errorClass === 'planilha inacessível' && timeLeft() <= 0) {
      try {
        return await suspend()
      } catch (checkpointError) {
        console.error('[sheets-sync] Falha ao gravar progresso', sanitizeSyncError(checkpointError))
        errorClass = 'erro de banco'
      }
    }
    const fallback = errorClass === 'planilha inacessível' && error instanceof GoogleSheetsError && error.statusCode === 403
      ? SHEET_SHARING_REQUIRED : errorClass
    const safeError = sanitizeSyncError(error, fallback)
    console.error('[sheets-sync] Falha ao sincronizar planilha', safeError)
    if (nextRow > checkpointRow) {
      await save('partial').catch(checkpointError => {
        console.error('[sheets-sync] Falha ao gravar progresso', sanitizeSyncError(checkpointError))
      })
    }
    await saveSyncError(dbClient, integration, safeError, now())
    return { ...result(), ok: false, error: safeError }
  } finally {
    if (!round) await notifications.flush(dbClient)
  }
}

export async function syncCompanyIntegrations(
  companyId: number,
  deps: SyncDependencies = {},
): Promise<SheetSyncResult> {
  const dbClient = deps.dbClient ?? db
  const links = await loadSheetIntegrations(eq(sheetsIntegrations.companyId, companyId), [
    sql`${sheetsIntegrations.lastSyncedAt} ASC NULLS FIRST`, asc(sheetsIntegrations.id),
  ], dbClient)
  const result: SheetSyncResult = { ok: true, created: 0, skipped: 0, conflicts: 0, total: 0 }
  if (!links.some(link => link.allowed)) {
    return { ...result, ok: false, status: 403, error: SHEET_ACCESS_DENIED }
  }

  const notifications = new NewLeadNotificationRound()
  for (const { integration, allowed } of links) {
    if (!integration.isActive) continue
    if (deps.deadlineMs !== undefined && (deps.now?.().getTime() ?? Date.now()) >= deps.deadlineMs) {
      result.partial = true
      break
    }
    const res = await syncSingleIntegration(integration, deps, allowed, notifications)
    result.created += res.created
    result.skipped += res.skipped
    result.conflicts += res.conflicts
    result.total += res.total
    if (res.partial) result.partial = true
    if (!res.ok) {
      result.ok = false
      if (!result.error || res.status) {
        result.error = res.error
        result.status = res.status
      }
    }
  }
  await notifications.flush(dbClient)
  return result
}

export async function tryAcquireSheetsSyncLock(): Promise<ReturnType<typeof postgres> | null> {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) {
    throw new Error('DATABASE_URL não configurado para advisory lock')
  }
  const client = postgres(databaseUrl, { max: 1, idle_timeout: 60, prepare: false })
  try {
    const [row] = await client<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(${CRON_SYNC_SHEETS_ADVISORY_LOCK_KEY}) AS locked
    `
    if (row?.locked === true) return client
    await client.end({ timeout: 1 })
    return null
  } catch (err) {
    await client.end({ timeout: 1 }).catch(() => {})
    throw err
  }
}

export async function releaseSheetsSyncLock(client: ReturnType<typeof postgres>): Promise<void> {
  try {
    await client`SELECT pg_advisory_unlock(${CRON_SYNC_SHEETS_ADVISORY_LOCK_KEY})`
  } catch (err) {
    console.error('[cron/sync-sheets] Falha ao liberar advisory lock', sanitizeSyncError(err))
  } finally {
    await client.end({ timeout: 1 }).catch(() => {})
  }
}

export interface RunSheetsSyncCronOptions extends SyncDependencies {
  budgetMs?: number
}

/**
 * Executa a sincronização periódica de todas as planilhas ativas de todas as
 * empresas em ordem de last_synced_at ASC NULLS FIRST, respeitando orçamento
 * de tempo (padrão 45s) e isolando erros por integração.
 */
export async function runSheetsSyncCron(
  options: RunSheetsSyncCronOptions = {},
): Promise<SheetsCronResult> {
  const dbClient = options.dbClient ?? db
  const nowFn = options.now ?? (() => new Date())
  const budgetMs = Math.max(1, Math.floor(options.budgetMs ?? SHEETS_CRON_BUDGET_MS))
  const deadlineMs = options.deadlineMs ?? nowFn().getTime() + budgetMs

  const activeIntegrations = await loadSheetIntegrations(eq(sheetsIntegrations.isActive, true), [
    sql`${sheetsIntegrations.lastSyncedAt} ASC NULLS FIRST`, asc(sheetsIntegrations.id),
  ], dbClient)

  let processed = 0
  let succeeded = 0
  let failed = 0
  let created = 0
  let skipped = 0
  let conflicts = 0
  let totalRows = 0
  let pending = 0
  const notifications = new NewLeadNotificationRound()

  for (const { integration, allowed } of activeIntegrations) {
    if (nowFn().getTime() >= deadlineMs) break

    const res = await syncSingleIntegration(integration, {
      dbClient,
      fetchSheetDataFn: options.fetchSheetDataFn,
      now: nowFn,
      deadlineMs,
    }, allowed, notifications)

    processed += 1
    if (res.partial) pending += 1
    else if (res.ok) succeeded += 1
    else failed += 1
    created += res.created
    skipped += res.skipped
    conflicts += res.conflicts
    totalRows += res.total
  }

  await notifications.flush(dbClient)
  const remaining = activeIntegrations.length - processed + pending
  return {
    processed,
    succeeded,
    failed,
    created,
    skipped,
    conflicts,
    totalRows,
    stoppedEarly: remaining > 0,
    remaining,
  }
}
