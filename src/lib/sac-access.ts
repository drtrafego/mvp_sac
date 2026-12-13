import { and, eq, sql, isNull, or, SQL } from 'drizzle-orm'
import { db } from '@/lib/db'
import { companyMembers, recoveryLeads, settings, whatsappMessages } from '@/lib/db/schema'
import { followupDayToIso, followUpHasTimeOverride, isFollowUpDateOnly, isSaoPauloNoon } from '@/lib/sac-followup-date'

export class SacInputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = 'SacInputError' }
}

export function isUniqueConstraintError(error: unknown): boolean {
  let current = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    if ('code' in current && current.code === '23505') return true
    current = 'cause' in current ? current.cause : null
  }
  return false
}

export function parseSacObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SacInputError('O corpo da requisição deve ser um objeto JSON.')
  return value as Record<string, unknown>
}

export function parsePositiveId(value: unknown, label = 'ID'): number {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^\d+$/.test(String(value))) throw new SacInputError(`${label} inválido.`)
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new SacInputError(`${label} inválido.`)
  return id
}

export function parseExpectedVersion(value: unknown): number {
  if (value === undefined) throw new SacInputError('Informe a versão que está sendo editada.', 428)
  return parsePositiveId(value, 'Versão')
}

function nullableText(value: unknown, label: string): string | null {
  if (value === null || value === '') return null
  if (typeof value !== 'string') throw new SacInputError(`${label} deve ser texto ou nulo.`)
  if (value.length > 64000) throw new SacInputError(`${label} excede o tamanho permitido.`)
  return value.trim() || null
}

export function nullableDate(value: unknown, label: string): Date | null {
  if (value === null || value === '') return null
  if (typeof value !== 'string') throw new SacInputError(`${label} deve ser uma data válida ou nulo.`)
  const calendar = value.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (calendar) {
    const [, y, m, d] = calendar
    const check = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)))
    if (check.getUTCFullYear() !== Number(y) || check.getUTCMonth() + 1 !== Number(m) || check.getUTCDate() !== Number(d)) throw new SacInputError(`${label} inválida.`)
  }
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) throw new SacInputError(`${label} inválida.`)
  return date
}

export const JOB_TITLE_MAX_LENGTH = 120

export function parseJobTitle(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string') throw new SacInputError('Cargo deve ser texto ou nulo.')
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > JOB_TITLE_MAX_LENGTH) {
    throw new SacInputError(`Cargo excede o limite de ${JOB_TITLE_MAX_LENGTH} caracteres.`)
  }
  return trimmed
}

const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/

/** Neutraliza injeção de fórmula em planilhas (Excel/Sheets) antes de escapar CSV. */
export function escapeCsvCell(val: unknown): string {
  if (val == null) return '""'
  const raw = String(val)
  const safe = typeof val === 'number' ? raw : (CSV_FORMULA_PREFIX.test(raw) ? `'${raw}` : raw)
  return `"${safe.replace(/"/g, '""')}"`
}

/** Formata valor monetário em centavos (pt-BR) como número sem prefixo de fórmula, preservando negativos. */
export function escapeCsvMoneyCell(cents: number | null | undefined): string {
  const num = typeof cents === 'number' && Number.isFinite(cents) ? cents : 0
  return `"${(num / 100).toFixed(2).replace('.', ',')}"`
}

function utcTimestampParam(value: unknown): string | null {
  if (value === null) return null
  const date = value instanceof Date ? value : new Date(String(value))
  if (!Number.isFinite(date.getTime())) return null
  return date.toISOString().replace(/Z$/, '')
}

type FollowUpWriter = 'leads' | 'context' | 'v1-post' | 'v1-patch'
type FollowUpWrite = { followUpDate?: Date | null; followUpHasTime?: boolean | SQL }
const V1_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]00:?00)$/i

/** Mantém a validação de data de cada rota e aplica a mesma regra de horário. */
export function buildFollowUpWrite(
  { followUpDate: value, followUpHasTime: flag }: Record<string, unknown>,
  writer: FollowUpWriter,
): FollowUpWrite {
  const v1 = writer === 'v1-post' || writer === 'v1-patch'
  const explicit = v1 && flag === null ? undefined : flag
  if (explicit !== undefined && typeof explicit !== 'boolean') {
    throw new SacInputError('followUpHasTime deve ser booleano.')
  }
  if (value === undefined && writer !== 'v1-post') {
    return explicit === undefined ? {} : { followUpHasTime: explicit }
  }

  let date: Date | null
  const dateInput = v1 && typeof value === 'string' ? value.trim() : value
  const dateOnly = isFollowUpDateOnly(dateInput)
  if (v1) {
    // Nas duas rotas, a conversão nativa guarda YYYY-MM-DD à meia-noite UTC.
    // As duas coerções da v1 produzem datas diferentes para alguns tipos JSON.
    // O próprio Drizzle continua gerando o erro ao serializar um Date inválido.
    if (dateOnly) return { followUpDate: new Date(dateInput), followUpHasTime: false }
    date = value ? new Date(writer === 'v1-post' ? value as string : String(value)) : null
  } else {
    try {
      date = nullableDate(dateOnly ? followupDayToIso(dateInput) : value, 'followUpDate')
    } catch (error) {
      if (writer === 'leads' || error instanceof SacInputError) throw error
      throw new SacInputError('Data de retorno inválida.')
    }
  }

  const override = followUpHasTimeOverride(date, dateOnly, explicit)
  if (!date || !Number.isFinite(date.getTime()) || override !== undefined) {
    return { followUpDate: date, followUpHasTime: override }
  }

  // A v1 também serializava retornos só com data como meia-noite UTC.
  if (v1 && typeof value === 'string' && V1_UTC_TIMESTAMP.test(value) && date.toISOString().endsWith('T00:00:00.000Z')) {
    return { followUpDate: date, followUpHasTime: false }
  }

  const fallback = !isSaoPauloNoon(date)
  return {
    followUpDate: date,
    followUpHasTime: writer === 'v1-post'
      ? fallback
      : sql`coalesce(${recoveryLeads.followUpHasTime}, ${fallback}::boolean)`,
  }
}

/**
 * Incremento atômico de context_version (+1 no mesmo UPDATE) quando etapa,
 * status, Cargo, retorno ou campos de contexto SAC mudam de fato.
 * Gravações repetidas com os mesmos valores preservam a versão atual.
 */
export function contextVersionBumpOnLeadChange(next: {
  pipelineStage?: unknown
  status?: unknown
  jobTitle?: unknown
  followUpDate?: unknown
  followUpHasTime?: unknown
  followUpNote?: unknown
  nextActionDueAt?: unknown
  requestSummary?: unknown
  commitment?: unknown
  nextAction?: unknown
  humanOwnerMemberId?: unknown
  sacCaseState?: unknown
  notes?: unknown
}): SQL | undefined {
  const changes: SQL[] = []
  const textFields = [
    ['pipelineStage', recoveryLeads.pipelineStage],
    ['status', recoveryLeads.status],
    ['jobTitle', recoveryLeads.jobTitle],
    ['followUpNote', recoveryLeads.followUpNote],
    ['requestSummary', recoveryLeads.requestSummary],
    ['commitment', recoveryLeads.commitment],
    ['nextAction', recoveryLeads.nextAction],
    ['sacCaseState', recoveryLeads.sacCaseState],
    ['notes', recoveryLeads.notes],
  ] as const
  for (const [key, column] of textFields) {
    if (next[key] !== undefined) {
      changes.push(sql`${column} is distinct from ${next[key] === null ? null : String(next[key])}::text`)
    }
  }
  if (next.followUpDate !== undefined) {
    changes.push(sql`${recoveryLeads.followUpDate} is distinct from ${utcTimestampParam(next.followUpDate)}::timestamp`)
  }
  if (next.followUpHasTime !== undefined) {
    const hasTime = next.followUpHasTime instanceof SQL ? next.followUpHasTime : Boolean(next.followUpHasTime)
    changes.push(sql`${recoveryLeads.followUpHasTime} is distinct from (${hasTime})::boolean`)
  }
  if (next.nextActionDueAt !== undefined) {
    changes.push(sql`${recoveryLeads.nextActionDueAt} is distinct from ${utcTimestampParam(next.nextActionDueAt)}::timestamp`)
  }
  if (next.humanOwnerMemberId !== undefined) {
    changes.push(sql`${recoveryLeads.humanOwnerMemberId} is distinct from ${next.humanOwnerMemberId === null ? null : Number(next.humanOwnerMemberId)}::integer`)
  }
  if (!changes.length) return undefined
  return sql`case when ${sql.join(changes, sql` or `)} then coalesce(${recoveryLeads.contextVersion}, 1) + 1 else ${recoveryLeads.contextVersion} end`
}

export function buildExistingLeadJobTitleUpdate(
  rawJobTitle: unknown,
  cleanJobTitle: string | null,
): { jobTitle?: string; contextVersion?: SQL } {
  if (rawJobTitle === undefined || cleanJobTitle === null) {
    return {}
  }
  const bump = contextVersionBumpOnLeadChange({ jobTitle: cleanJobTitle })
  return {
    jobTitle: cleanJobTitle,
    ...(bump ? { contextVersion: bump } : {}),
  }
}

const TEXT_FIELDS = ['requestSummary', 'commitment', 'nextAction', 'followUpNote', 'responsibleAgent', 'notes'] as const
const CONTEXT_FIELDS = [...TEXT_FIELDS, 'jobTitle', 'requestMessageId', 'humanOwnerMemberId', 'nextActionDueAt', 'followUpDate', 'followUpHasTime', 'sacCaseState', 'pipelineStage', 'status']
const CASE_STATES = new Set(['aberto', 'em_atendimento', 'aguardando_retorno', 'transbordo', 'resolvido', 'reaberto'])
const DEFAULT_STAGES = ['novo_contato', 'em_atendimento', 'qualificado', 'agendado', 'compareceu', 'fechado', 'perdido']
const LEGACY_LEAD_STATES = ['pending', 'contacted', 'in_progress', 'converted', 'lost', 'active', 'inactive']

export async function getCompanyPipelineStageIds(companyId: number): Promise<string[]> {
  const [config] = await db.select({ columns: settings.pipelineColumns }).from(settings).where(eq(settings.companyId, companyId)).limit(1)
  const configured = Array.isArray(config?.columns) ? config.columns.flatMap((column: unknown) => column && typeof column === 'object' && 'id' in column && typeof column.id === 'string' ? [column.id] : []) : []
  return configured.length ? configured : DEFAULT_STAGES
}

export function sacEpisodeForState(nextState: string) {
  return sql`coalesce(${recoveryLeads.sacCaseEpisode}, 1) + case when (${recoveryLeads.sacCaseState} = 'resolvido' and ${nextState} <> 'resolvido') or (${nextState} = 'transbordo' and ${recoveryLeads.sacCaseState} is distinct from 'transbordo') then 1 else 0 end`
}

type SacContextUpdate = Partial<Omit<typeof recoveryLeads.$inferInsert, 'sacCaseEpisode' | keyof FollowUpWrite>>
  & FollowUpWrite

export async function validateSacContextFields(
  body: Record<string, unknown>,
  lead: typeof recoveryLeads.$inferSelect,
): Promise<SacContextUpdate> {
  const dirty = body.dirtyFields === undefined ? CONTEXT_FIELDS : body.dirtyFields
  if (!Array.isArray(dirty) || dirty.some((key) => typeof key !== 'string' || !CONTEXT_FIELDS.includes(key))) throw new SacInputError('Lista de campos alterados inválida.')
  const allowed = new Set<string>(dirty as string[])
  const update: SacContextUpdate = {}
  for (const key of TEXT_FIELDS) if (allowed.has(key) && body[key] !== undefined) update[key] = nullableText(body[key], key)
  if (allowed.has('jobTitle') && body.jobTitle !== undefined) {
    update.jobTitle = parseJobTitle(body.jobTitle)
  }
  if (allowed.has('nextActionDueAt') && body.nextActionDueAt !== undefined) {
    const value = body.nextActionDueAt
    try {
      update.nextActionDueAt = nullableDate(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? followupDayToIso(value) : value, 'nextActionDueAt')
    } catch (error) {
      if (error instanceof SacInputError) throw error
      throw new SacInputError('Data de retorno inválida.')
    }
  }
  const followUpDate = allowed.has('followUpDate') ? body.followUpDate : undefined
  const followUpHasTime = followUpDate !== undefined || allowed.has('followUpHasTime') ? body.followUpHasTime : undefined
  Object.assign(update, buildFollowUpWrite({ followUpDate, followUpHasTime }, 'context'))
  if (allowed.has('humanOwnerMemberId') && body.humanOwnerMemberId !== undefined) {
    const id = body.humanOwnerMemberId === null || body.humanOwnerMemberId === '' ? null : parsePositiveId(body.humanOwnerMemberId, 'Responsável')
    if (id !== null) {
      const [member] = await db.select({ id: companyMembers.id }).from(companyMembers).where(and(eq(companyMembers.id, id), eq(companyMembers.companyId, lead.companyId), eq(companyMembers.status, 'ativo'), sql`${companyMembers.stackAuthUserId} is not null`)).limit(1)
      if (!member) throw new SacInputError('O responsável deve ser um membro ativo desta empresa.')
    }
    update.humanOwnerMemberId = id
  }
  if (allowed.has('requestMessageId') && body.requestMessageId !== undefined) {
    const id = body.requestMessageId === null || body.requestMessageId === '' ? null : parsePositiveId(body.requestMessageId, 'Mensagem de referência')
    if (id !== null) {
      // Legacy unbound messages may belong to the conversation by exact phone.
      // A message already bound to another lead is never a valid reference.
      const [message] = await db.select({ id: whatsappMessages.id }).from(whatsappMessages).where(and(eq(whatsappMessages.id, id), eq(whatsappMessages.companyId, lead.companyId), or(eq(whatsappMessages.leadId, lead.id), and(isNull(whatsappMessages.leadId), eq(whatsappMessages.phone, lead.phone))))).limit(1)
      if (!message) throw new SacInputError('A mensagem de referência deve pertencer a este atendimento.')
    }
    update.requestMessageId = id
  }
  if (allowed.has('sacCaseState') && body.sacCaseState !== undefined) {
    if (typeof body.sacCaseState !== 'string' || !CASE_STATES.has(body.sacCaseState)) throw new SacInputError('Estado de atendimento inválido.')
    update.sacCaseState = body.sacCaseState
  }
  if ((allowed.has('pipelineStage') && body.pipelineStage !== undefined) || (allowed.has('status') && body.status !== undefined)) {
    const stages = await getCompanyPipelineStageIds(lead.companyId)
    if (allowed.has('pipelineStage') && body.pipelineStage !== undefined) {
      if (typeof body.pipelineStage !== 'string' || !stages.includes(body.pipelineStage)) throw new SacInputError('Etapa não existe no CRM desta empresa.')
      update.pipelineStage = body.pipelineStage
    }
    if (allowed.has('status') && body.status !== undefined) {
      if (body.status === null) update.status = null
      else {
        if (typeof body.status !== 'string' || ![...stages, ...LEGACY_LEAD_STATES, lead.status].includes(body.status)) throw new SacInputError('Status do lead inválido.')
        update.status = body.status
      }
    }
  }
  return update
}
