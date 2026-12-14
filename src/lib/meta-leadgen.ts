import { normalizeLeadFormContact } from '@/lib/lead-form-ingest'

const GRAPH_HOST = 'https://graph.facebook.com'
const REQUEST_TIMEOUT_MS = 5_000
const PAGE_SIZE = 25

const LEADGEN_FIELDS = [
  'id',
  'created_time',
  'field_data',
  'ad_id',
  'ad_name',
  'adset_id',
  'adset_name',
  'campaign_id',
  'campaign_name',
  'form_id',
  'is_organic',
  'platform',
].join(',')

const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g

export interface MetaLeadgenFieldDataItem {
  name?: string
  values?: unknown[]
}

export interface MappedMetaFieldData {
  name: string | null
  phoneRaw: string | null
  email: string | null
  company: string | null
  jobTitle: string | null
  answers: Array<{ key: string; label: string; value: string }>
}

function resolveGraphVersion(): string {
  const raw = (process.env.META_GRAPH_VERSION || 'v21.0').trim()
  return /^v\d+\.\d+$/.test(raw) ? raw : 'v21.0'
}

function cleanScalar(value: unknown, max: number): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, max) : null
}

function isMetaFieldDataItem(value: unknown): value is Required<MetaLeadgenFieldDataItem> {
  if (!value || typeof value !== 'object') return false
  const { name, values } = value as { name?: unknown; values?: unknown }
  return typeof name === 'string' && Boolean(name.trim()) && Array.isArray(values) &&
    values.every(item => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
}

function normalizeFieldKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function humanizeFieldKey(key: string): string {
  const spaced = key.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!spaced) return ''
  return spaced === spaced.toLowerCase()
    ? spaced.charAt(0).toUpperCase() + spaced.slice(1)
    : spaced
}

const FULL_NAME_KEYS = new Set([
  'full_name',
  'nome',
  'nome_completo',
  'name',
  'seu_nome',
  'qual_o_seu_nome',
  'qual_seu_nome',
])
const FIRST_NAME_KEYS = new Set(['first_name', 'primeiro_nome'])
const LAST_NAME_KEYS = new Set(['last_name', 'sobrenome', 'ultimo_nome'])
const PHONE_KEYS = new Set([
  'phone_number',
  'phone',
  'telefone',
  'celular',
  'whatsapp',
  'whatsapp_number',
  'numero_de_telefone',
  'numero_whatsapp',
  'fone',
  'tel',
  'work_phone_number',
])
const EMAIL_KEYS = new Set([
  'email',
  'e_mail',
  'work_email',
  'email_corporativo',
  'seu_email',
  'endereco_de_email',
])
const COMPANY_KEYS = new Set([
  'company_name',
  'company',
  'empresa',
  'nome_da_empresa',
  'nome_empresa',
  'organizacao',
  'negocio',
])
const JOB_TITLE_KEYS = new Set([
  'job_title',
  'cargo',
  'funcao',
  'profissao',
  'role',
  'position',
  'ocupacao',
])

/**
 * Valida identificador numérico da Meta (leadgen_id / form_id / page_id) para bloquear path traversal.
 */
export function isValidMetaNumericId(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return /^\d{1,40}$/.test(trimmed)
}

/**
 * Mapeia o array `field_data` ({ name, values }) retornado pela Graph API,
 * separando contato/empresa/cargo das respostas customizadas e filtrando chaves "_".
 */
export function mapMetaFieldData(
  fieldData: MetaLeadgenFieldDataItem[] | null | undefined,
  phoneKeys: string[] = [],
): MappedMetaFieldData {
  let fullName: string | null = null
  let firstName: string | null = null
  let lastName: string | null = null
  let phoneRaw: string | null = null
  let invalidPhone: string | null = null
  let email: string | null = null
  let company: string | null = null
  let jobTitle: string | null = null
  const answers: Array<{ key: string; label: string; value: string }> = []

  for (const item of fieldData ?? []) {
    if (!item || typeof item.name !== 'string') continue
    const rawName = item.name.trim()
    if (!rawName || rawName.startsWith('_')) continue

    const rawValues = Array.isArray(item.values) ? item.values : []
    const scalars = rawValues.filter(v => typeof v === 'string' || typeof v === 'number')
    const value = scalars.map(v => cleanScalar(v, 500)).filter(Boolean).join(', ')
    if (!value) continue

    const normalized = normalizeFieldKey(rawName)
    if (FULL_NAME_KEYS.has(normalized)) {
      if (!fullName) fullName = value
    } else if (FIRST_NAME_KEYS.has(normalized)) {
      if (!firstName) firstName = value
    } else if (LAST_NAME_KEYS.has(normalized)) {
      if (!lastName) lastName = value
    } else if (PHONE_KEYS.has(normalized) || phoneKeys.includes(normalized)) {
      phoneRaw ??= scalars.map(String).find(phone => normalizeLeadFormContact({ phoneRaw: phone }).phone) ?? null
      invalidPhone ??= value
    } else if (EMAIL_KEYS.has(normalized)) {
      if (!email) email = value
    } else if (COMPANY_KEYS.has(normalized)) {
      if (!company) company = value
    } else if (JOB_TITLE_KEYS.has(normalized)) {
      if (!jobTitle) jobTitle = value
    } else {
      const label = humanizeFieldKey(rawName)
      if (!label) continue
      // A ingestão verifica o conteúdo completo antes de truncar campos livres.
      answers.push({ key: rawName, label, value: scalars.join(', ') })
    }
  }

  const resolvedName = fullName || [firstName, lastName].filter(Boolean).join(' ').trim() || null

  return {
    name: resolvedName,
    phoneRaw: phoneRaw ?? invalidPhone,
    email,
    company,
    jobTitle,
    answers,
  }
}

type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null
}

function graphId(value: unknown): string | null {
  return typeof value === 'string' && isValidMetaNumericId(value) ? value.trim() : null
}

export class MetaGraphError extends Error {
  constructor(readonly kind: 'request-failed' | 'invalid-response' | 'invalid-cursor' | 'deadline') {
    super(kind)
  }
}

interface GraphPageOptions {
  token: string
  after: string | null
  timeLeft: () => number
}

async function fetchGraphPage(edge: string, query: URLSearchParams, options: GraphPageOptions) {
  const { after, token, timeLeft } = options
  const remaining = timeLeft()
  if (remaining <= 0) throw new MetaGraphError('deadline')

  query.set('limit', String(PAGE_SIZE))
  if (after) query.set('after', after)
  const url = new URL(`/${resolveGraphVersion()}/${edge}`, GRAPH_HOST)
  url.search = query.toString()
  let response: Response
  let data: unknown
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, Math.max(1, remaining))),
    })
    data = await response.json()
  } catch {
    throw new MetaGraphError(timeLeft() <= 0 ? 'deadline' : 'request-failed')
  }
  if (timeLeft() <= 0) throw new MetaGraphError('deadline')
  const payload = asObject(data)
  if (!response.ok || payload?.error) {
    const error = asObject(payload?.error)
    if (after && response.status === 400 && error?.code === 100 &&
        typeof error.message === 'string' && /\b(?:cursor|pagination)\b/i.test(error.message)) {
      throw new MetaGraphError('invalid-cursor')
    }
    throw new MetaGraphError('request-failed')
  }
  if (!Array.isArray(payload?.data)) throw new MetaGraphError('invalid-response')

  const paging = asObject(payload.paging)
  if (payload.paging != null && !paging) throw new MetaGraphError('invalid-response')
  const next = paging?.next
  if (next == null) return { entries: payload.data as unknown[], after: null }
  const cursor = asObject(paging?.cursors)?.after
  // Reconstitui a próxima requisição na Graph com a consulta original.
  // A URL "next" pode vir com credenciais ou outros parâmetros.
  if (typeof next !== 'string' || !next || typeof cursor !== 'string' ||
      !/^[A-Za-z0-9_+=/-]{1,2048}$/.test(cursor) || cursor.includes(token) || cursor === after) {
    throw new MetaGraphError('invalid-response')
  }
  return { entries: payload.data as unknown[], after: cursor }
}

export interface MetaLeadForm {
  id: string
  name: string | null
  phoneKeys: string[] | null
}

export async function fetchMetaLeadForms(pageId: string, options: GraphPageOptions) {
  if (!isValidMetaNumericId(pageId)) throw new MetaGraphError('invalid-response')
  const page = await fetchGraphPage(`${pageId.trim()}/leadgen_forms`,
    new URLSearchParams({ fields: 'id,name,questions{key,type}' }), options)
  const forms = page.entries.map((row): MetaLeadForm | null => {
    const form = asObject(row)
    const id = graphId(form?.id)
    if (!form || !id) return null
    const questions = Array.isArray(form.questions) ? form.questions.map(asObject) : null
    const phoneKeys = questions?.every(question => typeof question?.key === 'string' || typeof question?.type === 'string')
      ? questions.flatMap(question => {
        const key = typeof question?.key === 'string' ? normalizeFieldKey(question.key) : ''
        if (question?.type === 'PHONE') return [key || 'phone_number']
        return PHONE_KEYS.has(key) ? [key] : []
      })
      : null
    return {
      id,
      name: cleanScalar(form.name, 200),
      phoneKeys,
    }
  })
  return { forms, after: page.after }
}

export async function fetchMetaFormLeads(formId: string, since: Date | null, options: GraphPageOptions) {
  if (!isValidMetaNumericId(formId)) throw new MetaGraphError('invalid-response')
  const query = new URLSearchParams({ fields: LEADGEN_FIELDS })
  // A Graph filtra em segundos. Repete o segundo da fronteira para cobrir empates.
  if (since) query.set('filtering', JSON.stringify([{
    field: 'time_created', operator: 'GREATER_THAN', value: Math.floor(since.getTime() / 1000) - 1,
  }]))
  return fetchGraphPage(`${formId.trim()}/leads`, query, options)
}

export function metaFormLeadPosition(row: unknown) {
  const lead = asObject(row)
  const id = graphId(lead?.id)
  const createdTime = new Date(typeof lead?.created_time === 'string' ? lead.created_time : '')
  return { id, submittedAt: Number.isFinite(createdTime.getTime()) ? createdTime : null }
}

export function parseMetaFormLead(row: unknown, form: MetaLeadForm) {
  const lead = asObject(row)
  const { id, submittedAt } = metaFormLeadPosition(row)
  const fields = lead?.field_data
  if (!lead || !id || !submittedAt ||
      !Array.isArray(fields) || fields.length === 0 || !fields.every(isMetaFieldDataItem)) return null
  if (lead.form_id != null && graphId(lead.form_id) !== form.id) return null

  const contact = mapMetaFieldData(fields, form.phoneKeys ?? [])
  if (!normalizeLeadFormContact(contact).phone) {
    // O campo vazio é uma resposta completa. Um campo esperado que sumiu
    // pode ser uma leitura parcial da Graph, e deve voltar no próximo ciclo.
    const answeredKeys = new Set(fields.map(field => normalizeFieldKey(field.name)))
    if (!form.phoneKeys?.every(key => answeredKeys.has(key))) return null
  }
  return {
    ...contact,
    leadgenId: id,
    submittedAt,
    adId: graphId(lead.ad_id),
    adName: cleanScalar(lead.ad_name, 200),
    adsetId: graphId(lead.adset_id),
    adsetName: cleanScalar(lead.adset_name, 200),
    campaignId: graphId(lead.campaign_id),
    campaignName: cleanScalar(lead.campaign_name, 200),
    isOrganic: typeof lead.is_organic === 'boolean' ? lead.is_organic : null,
    metaPlatform: cleanScalar(lead.platform, 50),
  }
}
