// Leitura do banco para o Analytics de leads (5 abas, paridade com o CRM antigo).
// Pedido do Gastão, 30/12/2026. A conta dos números mora em
// src/lib/crm-analytics-data.ts (funções puras, testadas com dados falsos);
// aqui só se escolhem as linhas de UMA empresa e se entregam a elas.
// Todo SELECT filtra company_id: nenhum dado cruza empresas.
import { and, desc, eq, gte, isNotNull, lt, lte, sql } from 'drizzle-orm'
import type { db as productionDatabase } from '@/lib/db'
import { recoveryLeads, settings } from '@/lib/db/schema'
import {
  buildCrmAnalyticsReport,
  buildFollowUpQueues,
  buildMonthCalendar,
  type AnalyticsFilters,
  type AnalyticsLeadRow,
  type CrmAnalyticsReport,
  type FollowUpQueues,
} from '@/lib/crm-analytics-data'
import { HOME_PERIOD_OPTIONS, resolveHomePeriod, type HomePeriod, type HomePeriodParams } from '@/lib/dashboard/home-view'

export type CrmAnalyticsDatabase = typeof productionDatabase

/** Teto de linhas por período: protege a página em empresa com dezenas de milhares de leads. */
export const CRM_ANALYTICS_ROW_LIMIT = 30_000
const QUEUE_WINDOW_ROWS = 3_000

const leadColumns = {
  id: recoveryLeads.id,
  name: recoveryLeads.name,
  phone: recoveryLeads.phone,
  email: recoveryLeads.email,
  company: recoveryLeads.company,
  pipelineStage: recoveryLeads.pipelineStage,
  status: recoveryLeads.status,
  eventType: recoveryLeads.eventType,
  priority: recoveryLeads.priority,
  platform: recoveryLeads.platform,
  channel: recoveryLeads.channel,
  trackingSource: recoveryLeads.trackingSource,
  utmMedium: recoveryLeads.utmMedium,
  utmCampaign: recoveryLeads.utmCampaign,
  utmContent: recoveryLeads.utmContent,
  utmTerm: recoveryLeads.utmTerm,
  adName: recoveryLeads.adName,
  productValue: recoveryLeads.productValue,
  createdAt: recoveryLeads.createdAt,
  firstContactAt: recoveryLeads.firstContactAt,
  firstHumanMessageAt: recoveryLeads.firstHumanMessageAt,
  lastActionAt: recoveryLeads.lastActionAt,
  followUpDate: recoveryLeads.followUpDate,
  followUpHasTime: recoveryLeads.followUpHasTime,
  followUpNote: recoveryLeads.followUpNote,
}

type RawRow = Omit<AnalyticsLeadRow, 'createdAt' | 'followUpHasTime'> & { createdAt: Date | null; followUpHasTime: boolean | null }

function toRow(row: RawRow): AnalyticsLeadRow {
  return { ...row, createdAt: row.createdAt ?? new Date(0), followUpHasTime: row.followUpHasTime ?? false }
}

function dayStart(day: string): Date {
  return new Date(`${day}T00:00:00-03:00`)
}

function dayEnd(day: string): Date {
  return new Date(`${day}T23:59:59.999-03:00`)
}

/** Período imediatamente anterior, com a mesma duração, para as comparações (deltas). */
export function previousPeriod(period: Pick<HomePeriod, 'from' | 'to'>): { from: string; to: string } {
  const from = Date.parse(`${period.from}T12:00:00Z`)
  const to = Date.parse(`${period.to}T12:00:00Z`)
  const spanDays = Math.round((to - from) / 86_400_000) + 1
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  return { from: day(from - spanDays * 86_400_000), to: day(from - 86_400_000) }
}

async function loadPipelineColumns(database: CrmAnalyticsDatabase, companyId: number): Promise<unknown> {
  const [row] = await database
    .select({ pipelineColumns: settings.pipelineColumns })
    .from(settings)
    .where(eq(settings.companyId, companyId))
    .limit(1)
  return row?.pipelineColumns ?? null
}

export interface CrmAnalyticsPageData {
  period: HomePeriod
  report: CrmAnalyticsReport
  truncated: boolean
}

export async function loadCrmAnalytics(
  database: CrmAnalyticsDatabase,
  companyId: number,
  params: HomePeriodParams,
  filters: AnalyticsFilters = {},
  now: Date = new Date(),
): Promise<CrmAnalyticsPageData> {
  // Analytics é uma visão de período mais longo que o Início (que abre em "Hoje"): sem nada na URL abre em 30 dias.
  const validKey = HOME_PERIOD_OPTIONS.some(option => option.key === params.period)
  const realDay = (value: string | undefined) => Boolean(value && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) === value)
  const hasRange = realDay(params.from) && realDay(params.to)
  const resolved = resolveHomePeriod(hasRange ? params : { period: validKey ? params.period : '30d' }, now)
  // "Todo o período" começa em 01/01/2026 no Início; aqui abre desde o primeiro lead possível e não compara com período anterior.
  const period: HomePeriod = resolved.key === 'all' ? { ...resolved, from: '2000-01-01' } : resolved
  const before = previousPeriod(period)
  const pipelineColumns = await loadPipelineColumns(database, companyId)

  const fetchRange = (from: string, to: string) => database
    .select(leadColumns)
    .from(recoveryLeads)
    .where(and(eq(recoveryLeads.companyId, companyId), gte(recoveryLeads.createdAt, dayStart(from)), lte(recoveryLeads.createdAt, dayEnd(to))))
    .orderBy(desc(recoveryLeads.createdAt))
    .limit(CRM_ANALYTICS_ROW_LIMIT + 1)

  const [currentRaw, previousRaw] = await Promise.all([
    fetchRange(period.from, period.to),
    period.key === 'all' ? Promise.resolve([]) : fetchRange(before.from, before.to),
  ])
  const truncated = currentRaw.length > CRM_ANALYTICS_ROW_LIMIT
  const report = buildCrmAnalyticsReport({
    current: currentRaw.slice(0, CRM_ANALYTICS_ROW_LIMIT).map(toRow),
    previous: previousRaw.slice(0, CRM_ANALYTICS_ROW_LIMIT).map(toRow),
    pipelineColumns,
    fromDay: period.from,
    toDay: period.to,
    filters,
    now,
  })
  return { period, report, truncated }
}

/** Filas da aba Acompanhamentos: todos os retornos marcados mais os leads mais recentes da empresa. */
export async function loadFollowUpQueues(database: CrmAnalyticsDatabase, companyId: number, now: Date = new Date()): Promise<FollowUpQueues> {
  const pipelineColumns = await loadPipelineColumns(database, companyId)
  const staleBefore = new Date(now.getTime() - 15 * 86_400_000)
  const unansweredBefore = new Date(now.getTime() - 60 * 60_000)
  const [withFollowUp, recent, stale, unanswered] = await Promise.all([
    database
      .select(leadColumns)
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, companyId), isNotNull(recoveryLeads.followUpDate)))
      .orderBy(recoveryLeads.followUpDate)
      .limit(5_000),
    // Os mais recentes: também dizem se a empresa registra o primeiro atendimento (a fila "sem atendimento" só vale se registra).
    database
      .select(leadColumns)
      .from(recoveryLeads)
      .where(eq(recoveryLeads.companyId, companyId))
      .orderBy(desc(recoveryLeads.createdAt))
      .limit(QUEUE_WINDOW_ROWS),
    // Parados há mais de 15 dias, filtrados no banco (os mais recentes da janela acima não bastam em empresa grande).
    database
      .select(leadColumns)
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, companyId), sql`coalesce(${recoveryLeads.lastActionAt}, ${recoveryLeads.createdAt}) < ${staleBefore}`))
      .orderBy(sql`coalesce(${recoveryLeads.lastActionAt}, ${recoveryLeads.createdAt})`)
      .limit(QUEUE_WINDOW_ROWS),
    database
      .select(leadColumns)
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        lt(recoveryLeads.createdAt, unansweredBefore),
        sql`${recoveryLeads.firstContactAt} is null and ${recoveryLeads.firstHumanMessageAt} is null`,
      ))
      .orderBy(recoveryLeads.createdAt)
      .limit(QUEUE_WINDOW_ROWS),
  ])
  const byId = new Map<number, AnalyticsLeadRow>()
  for (const row of [...unanswered, ...stale, ...recent, ...withFollowUp]) byId.set(row.id, toRow(row))
  return buildFollowUpQueues([...byId.values()], pipelineColumns, now)
}

/** Mês do Calendário: AAAA-MM válido, senão o mês de hoje em Brasília. */
export function resolveCalendarMonth(value: string | null | undefined, now: Date = new Date()): string {
  if (value && /^(20\d{2})-(0[1-9]|1[0-2])$/.test(value)) return value
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(now).slice(0, 7)
}

export function shiftMonth(month: string, delta: number): string {
  const [year, monthNumber] = month.split('-').map(Number)
  const date = new Date(Date.UTC(year, monthNumber - 1 + delta, 1, 12))
  return date.toISOString().slice(0, 7)
}

export async function loadMonthCalendar(database: CrmAnalyticsDatabase, companyId: number, monthParam: string | null | undefined, now: Date = new Date()) {
  const month = resolveCalendarMonth(monthParam, now)
  const pipelineColumns = await loadPipelineColumns(database, companyId)
  const gridFrom = new Date(Date.parse(`${month}-01T12:00:00Z`) - 7 * 86_400_000)
  const gridTo = new Date(Date.parse(`${shiftMonth(month, 1)}-01T12:00:00Z`) + 7 * 86_400_000)
  const [followUps, created] = await Promise.all([
    database
      .select(leadColumns)
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        isNotNull(recoveryLeads.followUpDate),
        gte(recoveryLeads.followUpDate, gridFrom),
        lt(recoveryLeads.followUpDate, gridTo),
      ))
      .limit(3_000),
    database
      .select({
        day: sql<string>`to_char(${recoveryLeads.createdAt} at time zone 'UTC' at time zone 'America/Sao_Paulo', 'YYYY-MM-DD')`,
        total: sql<number>`cast(count(*) as int)`,
      })
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, companyId), gte(recoveryLeads.createdAt, gridFrom), lt(recoveryLeads.createdAt, gridTo)))
      .groupBy(sql`1`),
  ])
  const createdDays: Record<string, number> = {}
  for (const row of created) createdDays[row.day] = row.total
  return buildMonthCalendar({ month, followUps: followUps.map(toRow), createdDays, pipelineColumns, now })
}
