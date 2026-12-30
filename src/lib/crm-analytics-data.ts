// Analytics de leads do SAC com paridade das 5 abas do CRM antigo (crm-unico,
// src/components/features/crm/analytics): Visão geral, Aquisição, Conversão,
// Acompanhamentos e Dados e qualidade. Pedido do Gastão, 30/12/2026:
// "Todas as funções que estão lá no CRM têm que estar funcionando hoje".
//
// Módulo PURO: recebe linhas de lead (já lidas do banco) e devolve os números
// de cada aba. Quem lê o banco é src/lib/dashboard/crm-analytics.ts. Os
// critérios são os do CRM antigo (column-semantics: ganho/perda pelo título da
// coluna, a mesma regra que dispara o evento de Fechamento no Meta e no GA4).
//
// Diferenças assumidas contra o CRM antigo, e por quê:
// - o funil é pela ETAPA ATUAL do lead (o SAC não guarda o histórico completo
//   de movimentos que o CRM guardava em lead_history); a tela avisa isso.
// - "Keywords vs Páginas" vira "Termos vs Campanhas": o SAC não tem a página de
//   entrada do lead (page_path não existe em recovery_leads).
// - "Primeiro atendimento" usa first_contact_at, que a importação do CRM
//   antigo não copiou: aparece como "sem dado" onde o campo é vazio, nunca como zero.
import { followupDayKey, isFollowUpOverdue, isFollowUpToday } from '@/lib/sac-followup-date'
import { isClosedPipelineStage, isHardLostColumnTitle, isLostPipelineStage, isSchedulingPipelineStage, pipelineStageTitle } from '@/lib/column-semantics'
import { DEFAULT_PIPELINE_COLUMNS } from '@/lib/pipeline-columns-update'
import { inferPipelineStage } from '@/lib/pipeline-stage'
import { normalizeOrigin } from '@/lib/origins'

export const CRM_ANALYTICS_TABS = [
  { key: 'visao-geral', label: 'Visão geral' },
  { key: 'aquisicao', label: 'Aquisição' },
  { key: 'conversao', label: 'Conversão' },
  { key: 'acompanhamentos', label: 'Acompanhamentos' },
  { key: 'qualidade', label: 'Dados e qualidade' },
] as const
export type CrmAnalyticsTab = (typeof CRM_ANALYTICS_TABS)[number]['key']

export function resolveCrmAnalyticsTab(value: string | null | undefined): CrmAnalyticsTab {
  return CRM_ANALYTICS_TABS.find(tab => tab.key === value)?.key ?? 'visao-geral'
}

/** Menos de 5 leads: o número aparece, mas marcado como amostra pequena (igual ao CRM antigo). */
export const SMALL_SAMPLE = 5
const STALE_DAYS = 15
const UNANSWERED_AFTER_MS = 60 * 60_000
const DAY_MS = 86_400_000

export interface AnalyticsLeadRow {
  id: number
  name: string | null
  phone: string
  email: string | null
  company: string | null
  pipelineStage: string | null
  status: string | null
  eventType: string | null
  priority: number | null
  platform: string | null
  channel: string | null
  trackingSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  utmContent: string | null
  utmTerm: string | null
  adName: string | null
  /** Centavos (recovery_leads.product_value). */
  productValue: number | null
  createdAt: Date
  firstContactAt: Date | null
  firstHumanMessageAt: Date | null
  lastActionAt: Date | null
  followUpDate: Date | null
  followUpHasTime: boolean
  followUpNote: string | null
}

export interface AnalyticsColumn { id: string; label: string; color?: string }

export interface AnalyticsFilters {
  origin?: string | null
  state?: string | null
  stage?: string | null
}

const DDD_TO_STATE: Record<string, string> = {
  '11': 'SP', '12': 'SP', '13': 'SP', '14': 'SP', '15': 'SP', '16': 'SP', '17': 'SP', '18': 'SP', '19': 'SP',
  '21': 'RJ', '22': 'RJ', '24': 'RJ', '27': 'ES', '28': 'ES', '31': 'MG', '32': 'MG', '33': 'MG', '34': 'MG',
  '35': 'MG', '37': 'MG', '38': 'MG', '41': 'PR', '42': 'PR', '43': 'PR', '44': 'PR', '45': 'PR', '46': 'PR',
  '47': 'SC', '48': 'SC', '49': 'SC', '51': 'RS', '53': 'RS', '54': 'RS', '55': 'RS', '61': 'DF', '62': 'GO',
  '64': 'GO', '63': 'TO', '65': 'MT', '66': 'MT', '67': 'MS', '68': 'AC', '69': 'RO', '71': 'BA', '73': 'BA',
  '74': 'BA', '75': 'BA', '77': 'BA', '79': 'SE', '81': 'PE', '87': 'PE', '82': 'AL', '83': 'PB', '84': 'RN',
  '85': 'CE', '88': 'CE', '86': 'PI', '89': 'PI', '91': 'PA', '93': 'PA', '94': 'PA', '92': 'AM', '97': 'AM',
  '95': 'RR', '96': 'AP', '98': 'MA', '99': 'MA',
}

export function stateFromPhone(phone: string | null | undefined): string {
  if (!phone) return 'Desc.'
  let digits = phone.replace(/\D/g, '')
  if (digits.length >= 12 && digits.startsWith('55')) digits = digits.slice(2)
  if (digits.length < 10) return 'Desc.'
  return DDD_TO_STATE[digits.slice(0, 2)] ?? 'Outros'
}

export const NO_ORIGIN_LABEL = 'Direto / sem origem'

export function leadOriginLabel(row: AnalyticsLeadRow): string {
  const raw = (row.trackingSource ?? '').trim()
  if (!raw && !(row.utmMedium ?? '').trim()) return NO_ORIGIN_LABEL
  return normalizeOrigin(row.trackingSource, row.utmMedium, row.platform, row.eventType, row.channel).label
}

/** Colunas do pipeline da empresa; sem configuração, o pipeline padrão. */
export function resolveAnalyticsColumns(pipelineColumns: unknown): AnalyticsColumn[] {
  if (Array.isArray(pipelineColumns) && pipelineColumns.length > 0) {
    const parsed: AnalyticsColumn[] = []
    for (const column of pipelineColumns) {
      if (!column || typeof column !== 'object') continue
      const { id, label, color } = column as { id?: unknown; label?: unknown; color?: unknown }
      if (typeof id !== 'string' || !id) continue
      parsed.push({ id, label: typeof label === 'string' && label.trim() ? label.trim() : id, color: typeof color === 'string' ? color : undefined })
    }
    if (parsed.length > 0) return parsed
  }
  return DEFAULT_PIPELINE_COLUMNS.map(column => ({ id: column.id, label: column.label, color: column.color }))
}

type Enriched = {
  row: AnalyticsLeadRow
  stage: string
  won: boolean
  lost: boolean
  scheduling: boolean
  /** Ganho ou perda explícita: sai das filas de retorno e do calendário. */
  closed: boolean
  origin: string
  state: string
  value: number
}

function enrich(rows: AnalyticsLeadRow[], pipelineColumns: unknown): Enriched[] {
  const columnIds = new Set(resolveAnalyticsColumns(pipelineColumns).map(column => column.id))
  const entryStageId = resolveAnalyticsColumns(pipelineColumns)[0]?.id ?? 'novo_contato'
  return rows.map(row => {
    const inferred = inferPipelineStage(row)
    const won = isClosedPipelineStage(inferred, pipelineColumns)
    const lost = !won && isLostPipelineStage(inferred, pipelineColumns)
    // Lead novo sem etapa gravada (inferida) ou com etapa que a empresa não tem: conta na primeira coluna,
    // senão o funil não fecha com o total. Ganho/perda de etapa fora das colunas mantém a etapa original.
    const stage = columnIds.has(inferred) || won || lost ? inferred : entryStageId
    return {
      row,
      stage,
      won,
      lost,
      scheduling: !won && !lost && isSchedulingPipelineStage(inferred, pipelineColumns),
      closed: won || /^(perdid|cancelad)/.test(inferred) || isHardLostColumnTitle(pipelineStageTitle(inferred, pipelineColumns)),
      origin: leadOriginLabel(row),
      state: stateFromPhone(row.phone),
      value: Math.max(0, row.productValue ?? 0),
    }
  })
}

/** Etapa que tira o lead das filas e do calendário: ganho ou perda explícita (id perdido/cancelado ou título Perdido/Desqualificado). Colunas como "Sem resposta" seguem com retorno marcado. */
const closedForFollowUp = (item: Enriched) => item.closed

function applyFilters(items: Enriched[], filters: AnalyticsFilters): Enriched[] {
  return items.filter(item => {
    if (filters.origin && item.origin !== filters.origin) return false
    if (filters.state && item.state !== filters.state) return false
    if (filters.stage && item.stage !== filters.stage) return false
    return true
  })
}

export interface Kpi { current: number; previous: number; deltaPct: number | null }

function kpi(current: number, previous: number): Kpi {
  return { current, previous, deltaPct: previous > 0 ? Math.round(((current - previous) / previous) * 1000) / 10 : null }
}

const pct = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 1000) / 10 : 0)

function averageHours(values: number[]): number | null {
  if (values.length === 0) return null
  return Math.round((values.reduce((sum, v) => sum + v, 0) / values.length) * 10) / 10
}

/** Horas entre a criação e o primeiro contato registrado; só amostra o que tem o campo. */
function ttfrSample(items: Enriched[]): { avgHours: number | null; sample: number } {
  const hours: number[] = []
  for (const { row } of items) {
    const first = row.firstContactAt ?? row.firstHumanMessageAt
    if (!first) continue
    const diff = (first.getTime() - row.createdAt.getTime()) / 3_600_000
    if (diff >= 0) hours.push(diff)
  }
  return { avgHours: averageHours(hours), sample: hours.length }
}

export interface CampaignPoint { campaign: string; leads: number; won: number; ratePct: number; smallSample: boolean }
export interface StageCount { id: string; label: string; color?: string; leads: number; reached: number; reachedPct: number; kind: 'ganho' | 'perda' | 'agendamento' | 'andamento' }
export interface OriginStageRow { origin: string; total: number; byStage: Record<string, number>; won: number; wonPct: number }
export interface NamedCount { name: string; leads: number; advanced: number; advancedPct: number; won: number; wonPct: number; scheduled: number; scheduledPct: number; smallSample: boolean }
export interface UtmRow { source: string; medium: string; campaign: string; term: string; leads: number; won: number }
export interface FollowUpItem { id: number; name: string; company: string | null; dueIso: string | null; hasTime: boolean; note: string | null; stage: string; stageLabel: string; lastActivityIso: string }
export interface DayPoint { day: string; total: number; won: number; previousTotal: number | null }

export interface CrmAnalyticsReport {
  generatedAtIso: string
  totalInPeriod: number
  filters: AnalyticsFilters
  options: { origins: string[]; states: string[]; stages: { id: string; label: string }[] }
  overview: {
    wonValueCents: Kpi
    totalLeads: Kpi
    won: Kpi
    conversionPct: Kpi
    averageTicketCents: Kpi
    averageTicketSample: number
    upcomingFollowUps: Kpi
    ttfrHours: { current: number | null; sample: number; previous: number | null }
    valueCoverage: { withValue: number; closings: number }
    daily: DayPoint[]
    originStage: OriginStageRow[]
  }
  acquisition: {
    campaigns: CampaignPoint[]
    heatmap: number[][]
    heatmapPeak: { weekday: number; hour: number; leads: number } | null
    creatives: NamedCount[]
    placements: NamedCount[]
    terms: NamedCount[]
    termCampaign: { term: string; campaign: string; leads: number }[]
  }
  conversion: {
    funnel: StageCount[]
    crossFunnel: OriginStageRow[]
    keywordsScheduling: NamedCount[]
    keywordsWon: NamedCount[]
    weekdays: { weekday: number; leads: number; scheduled: number; won: number }[]
  }
  quality: {
    wonWithValue: number
    closings: number
    withAttendance: number
    withoutOrigin: number
    totalActive: number
    utmRows: UtmRow[]
    regional: { state: string; leads: number }[]
    stageVolume: { id: string; label: string; leads: number }[]
  }
}

export interface FollowUpQueues {
  overdue: FollowUpItem[]
  today: FollowUpItem[]
  upcoming: FollowUpItem[]
  unanswered: FollowUpItem[]
  stale: FollowUpItem[]
  counts: { overdue: number; today: number; upcoming: number; unanswered: number; stale: number }
}

const WEEKDAY_SHORT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb']
export const weekdayLabel = (weekday: number): string => WEEKDAY_SHORT[weekday] ?? ''

const brtParts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
function weekdayAndHour(date: Date): { weekday: number; hour: number } {
  const parts = brtParts.formatToParts(date)
  const wd = parts.find(p => p.type === 'weekday')?.value ?? 'Sun'
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
  return { weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd), hour }
}

function groupNamed(items: Enriched[], keyOf: (item: Enriched) => string | null, entryStageId: string, limit: number, minLeads = 1): NamedCount[] {
  const map = new Map<string, Enriched[]>()
  for (const item of items) {
    const key = keyOf(item)
    if (!key) continue
    const list = map.get(key)
    if (list) list.push(item)
    else map.set(key, [item])
  }
  const result: NamedCount[] = []
  for (const [name, list] of map) {
    if (list.length < minLeads) continue
    const advanced = list.filter(item => item.stage !== entryStageId && !item.lost).length
    const won = list.filter(item => item.won).length
    const scheduled = list.filter(item => item.scheduling || item.won).length
    result.push({
      name,
      leads: list.length,
      advanced,
      advancedPct: pct(advanced, list.length),
      won,
      wonPct: pct(won, list.length),
      scheduled,
      scheduledPct: pct(scheduled, list.length),
      smallSample: list.length < SMALL_SAMPLE,
    })
  }
  return result.sort((a, b) => b.leads - a.leads || a.name.localeCompare(b.name)).slice(0, limit)
}

function cleanLabel(value: string | null | undefined): string | null {
  const text = (value ?? '').trim()
  if (!text || /^\{\{.*\}\}$/.test(text)) return null
  return text.slice(0, 120)
}

function dailySeries(current: Enriched[], previous: Enriched[], fromDay: string, toDay: string): DayPoint[] {
  const key = (date: Date) => followupDayKey(date)!
  const byDay = new Map<string, { total: number; won: number }>()
  for (const item of current) {
    const day = key(item.row.createdAt)
    const entry = byDay.get(day) ?? { total: 0, won: 0 }
    entry.total += 1
    if (item.won) entry.won += 1
    byDay.set(day, entry)
  }
  const previousByDay = new Map<string, number>()
  for (const item of previous) {
    const day = key(item.row.createdAt)
    previousByDay.set(day, (previousByDay.get(day) ?? 0) + 1)
  }
  const points: DayPoint[] = []
  const end = Date.parse(`${toDay}T12:00:00Z`)
  // Período muito longo ("Todo o período"): o gráfico mostra os últimos 400 dias.
  const start = Math.max(Date.parse(`${fromDay}T12:00:00Z`), end - 399 * DAY_MS)
  const spanDays = Math.round((end - start) / DAY_MS) + 1
  for (let index = 0; index < spanDays; index += 1) {
    const day = new Date(start + index * DAY_MS).toISOString().slice(0, 10)
    const previousDay = new Date(start + (index - spanDays) * DAY_MS).toISOString().slice(0, 10)
    const entry = byDay.get(day)
    points.push({ day, total: entry?.total ?? 0, won: entry?.won ?? 0, previousTotal: previousByDay.get(previousDay) ?? 0 })
  }
  return points
}

export function buildCrmAnalyticsReport(input: {
  current: AnalyticsLeadRow[]
  previous: AnalyticsLeadRow[]
  pipelineColumns: unknown
  fromDay: string
  toDay: string
  filters?: AnalyticsFilters
  now?: Date
}): CrmAnalyticsReport {
  const now = input.now ?? new Date()
  const filters = input.filters ?? {}
  const columns = resolveAnalyticsColumns(input.pipelineColumns)
  const entryStageId = columns[0]?.id ?? 'novo_contato'

  const allCurrent = enrich(input.current, input.pipelineColumns)
  const current = applyFilters(allCurrent, filters)
  const previous = applyFilters(enrich(input.previous, input.pipelineColumns), filters)

  // ── Visão geral ──
  const won = current.filter(item => item.won)
  const previousWon = previous.filter(item => item.won)
  const wonValue = won.reduce((sum, item) => sum + item.value, 0)
  const previousWonValue = previousWon.reduce((sum, item) => sum + item.value, 0)
  const wonWithValue = won.filter(item => item.value > 0)
  const previousWonWithValue = previousWon.filter(item => item.value > 0)
  const openFuture = (items: Enriched[]) => items.filter(item => !item.won && !item.lost && item.row.followUpDate && item.row.followUpDate.getTime() >= now.getTime()).length
  const ttfrCurrent = ttfrSample(current)
  const ttfrPrevious = ttfrSample(previous)

  const originStage = buildOriginStage(current, columns, 8)

  // ── Aquisição ──
  const campaigns = groupCampaigns(current)
  const heatmap = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0))
  for (const item of current) {
    const { weekday, hour } = weekdayAndHour(item.row.createdAt)
    if (weekday >= 0) heatmap[weekday][hour] += 1
  }
  let peak: { weekday: number; hour: number; leads: number } | null = null
  heatmap.forEach((hours, weekday) => hours.forEach((leads, hour) => { if (leads > 0 && (!peak || leads > peak.leads)) peak = { weekday, hour, leads } }))

  const termMap = new Map<string, number>()
  for (const item of current) {
    const term = cleanLabel(item.row.utmTerm)
    const campaign = cleanLabel(item.row.utmCampaign)
    if (!term || !campaign) continue
    const key = `${term}\u0000${campaign}`
    termMap.set(key, (termMap.get(key) ?? 0) + 1)
  }
  const termCampaign = [...termMap.entries()]
    .map(([key, leads]) => { const [term, campaign] = key.split('\u0000'); return { term, campaign, leads } })
    .sort((a, b) => b.leads - a.leads || a.term.localeCompare(b.term))
    .slice(0, 20)

  // ── Conversão ──
  const funnel: StageCount[] = columns.map(column => ({
    id: column.id,
    label: column.label,
    color: column.color,
    leads: current.filter(item => item.stage === column.id).length,
    reached: 0,
    reachedPct: 0,
    kind: isClosedPipelineStage(column.id, input.pipelineColumns) ? 'ganho'
      : isLostPipelineStage(column.id, input.pipelineColumns) ? 'perda'
      : isSchedulingPipelineStage(column.id, input.pipelineColumns) ? 'agendamento' : 'andamento',
  }))
  // Ganho/perda em etapa que a empresa não tem como coluna: aparece em linhas próprias para o funil fechar com o total.
  const columnIdSet = new Set(columns.map(column => column.id))
  const orphanWon = current.filter(item => !columnIdSet.has(item.stage) && item.won).length
  const orphanLost = current.filter(item => !columnIdSet.has(item.stage) && item.lost).length
  const orphanOther = current.filter(item => !columnIdSet.has(item.stage) && !item.won && !item.lost).length
  for (const [id, label, leads, kind] of [
    ['__ganho_sem_coluna', 'Fechado (sem coluna no quadro)', orphanWon, 'ganho'],
    ['__perda_sem_coluna', 'Perdido (sem coluna no quadro)', orphanLost, 'perda'],
    ['__outras_etapas', 'Outras etapas', orphanOther, 'andamento'],
  ] as const) {
    if (leads > 0) funnel.push({ id, label, leads, reached: 0, reachedPct: 0, kind })
  }
  // "Chegaram": quem está nesta etapa ou numa posterior do quadro (perdas ficam de fora, porque a posição delas não diz até onde o lead foi).
  const orderOf = new Map(columns.map((column, index) => [column.id, index]))
  for (const [index, stage] of funnel.entries()) {
    stage.reached = columnIdSet.has(stage.id) ? current.filter(item => !item.lost && (orderOf.get(item.stage) ?? -1) >= index).length : stage.leads
    stage.reachedPct = pct(stage.reached, current.length)
  }
  const keywordPool = groupNamed(current, item => cleanLabel(item.row.utmTerm), entryStageId, 200, SMALL_SAMPLE)
  const weekdays = Array.from({ length: 7 }, (_, weekday) => ({ weekday, leads: 0, scheduled: 0, won: 0 }))
  for (const item of current) {
    const { weekday } = weekdayAndHour(item.row.createdAt)
    if (weekday < 0) continue
    weekdays[weekday].leads += 1
    if (item.scheduling || item.won) weekdays[weekday].scheduled += 1
    if (item.won) weekdays[weekday].won += 1
  }

  // ── Dados e qualidade ──
  const utmMap = new Map<string, UtmRow>()
  for (const item of current) {
    const source = (item.row.trackingSource ?? '').trim() || '(sem origem)'
    const medium = (item.row.utmMedium ?? '').trim() || '(sem)'
    const campaign = cleanLabel(item.row.utmCampaign) ?? '(sem)'
    const term = cleanLabel(item.row.utmTerm) ?? '(sem)'
    const key = [source, medium, campaign, term].join('\u0000')
    const entry = utmMap.get(key) ?? { source, medium, campaign, term, leads: 0, won: 0 }
    entry.leads += 1
    if (item.won) entry.won += 1
    utmMap.set(key, entry)
  }
  const regionalMap = new Map<string, number>()
  for (const item of current) regionalMap.set(item.state, (regionalMap.get(item.state) ?? 0) + 1)

  return {
    generatedAtIso: now.toISOString(),
    totalInPeriod: allCurrent.length,
    filters,
    options: {
      origins: [...new Set(allCurrent.map(item => item.origin))].sort(),
      states: [...new Set(allCurrent.map(item => item.state))].sort(),
      stages: columns.map(column => ({ id: column.id, label: column.label })),
    },
    overview: {
      wonValueCents: kpi(wonValue, previousWonValue),
      totalLeads: kpi(current.length, previous.length),
      won: kpi(won.length, previousWon.length),
      conversionPct: kpi(pct(won.length, current.length), pct(previousWon.length, previous.length)),
      averageTicketCents: kpi(
        wonWithValue.length ? Math.round(wonValue / wonWithValue.length) : 0,
        previousWonWithValue.length ? Math.round(previousWonValue / previousWonWithValue.length) : 0,
      ),
      averageTicketSample: wonWithValue.length,
      upcomingFollowUps: kpi(openFuture(current), openFuture(previous)),
      ttfrHours: { current: ttfrCurrent.avgHours, sample: ttfrCurrent.sample, previous: ttfrPrevious.avgHours },
      valueCoverage: { withValue: wonWithValue.length, closings: won.length },
      daily: dailySeries(current, previous, input.fromDay, input.toDay),
      originStage,
    },
    acquisition: {
      campaigns,
      heatmap,
      heatmapPeak: peak,
      creatives: groupNamed(current, item => cleanLabel(item.row.utmContent) ?? cleanLabel(item.row.adName), entryStageId, 15),
      placements: groupNamed(current, item => cleanLabel(item.row.utmMedium), entryStageId, 10),
      terms: groupNamed(current, item => cleanLabel(item.row.utmTerm) ?? 'Direto / sem termo', entryStageId, 15),
      termCampaign,
    },
    conversion: {
      funnel,
      crossFunnel: buildOriginStage(current, columns, 6),
      keywordsScheduling: [...keywordPool].filter(k => k.scheduled > 0).sort((a, b) => b.scheduledPct - a.scheduledPct || b.leads - a.leads).slice(0, 8),
      keywordsWon: [...keywordPool].filter(k => k.won > 0).sort((a, b) => b.wonPct - a.wonPct || b.leads - a.leads).slice(0, 8),
      weekdays,
    },
    quality: {
      wonWithValue: wonWithValue.length,
      closings: won.length,
      withAttendance: ttfrCurrent.sample,
      withoutOrigin: current.filter(item => item.origin === NO_ORIGIN_LABEL).length,
      totalActive: current.length,
      utmRows: [...utmMap.values()].sort((a, b) => b.leads - a.leads).slice(0, 30),
      regional: [...regionalMap.entries()].map(([state, leads]) => ({ state, leads })).sort((a, b) => b.leads - a.leads).slice(0, 8),
      stageVolume: funnel.map(stage => ({ id: stage.id, label: stage.label, leads: stage.leads })),
    },
  }
}

function groupCampaigns(items: Enriched[]): CampaignPoint[] {
  const map = new Map<string, { leads: number; won: number }>()
  for (const item of items) {
    const campaign = cleanLabel(item.row.utmCampaign) ?? '(sem campanha)'
    const entry = map.get(campaign) ?? { leads: 0, won: 0 }
    entry.leads += 1
    if (item.won) entry.won += 1
    map.set(campaign, entry)
  }
  return [...map.entries()]
    .map(([campaign, entry]) => ({ campaign, leads: entry.leads, won: entry.won, ratePct: pct(entry.won, entry.leads), smallSample: entry.leads < SMALL_SAMPLE }))
    .sort((a, b) => b.leads - a.leads || a.campaign.localeCompare(b.campaign))
    .slice(0, 30)
}

function buildOriginStage(items: Enriched[], columns: AnalyticsColumn[], limit: number): OriginStageRow[] {
  const map = new Map<string, Enriched[]>()
  for (const item of items) {
    const list = map.get(item.origin)
    if (list) list.push(item)
    else map.set(item.origin, [item])
  }
  return [...map.entries()]
    .map(([origin, list]) => {
      const byStage: Record<string, number> = {}
      for (const column of columns) byStage[column.id] = 0
      for (const item of list) byStage[item.stage] = (byStage[item.stage] ?? 0) + 1
      const won = list.filter(item => item.won).length
      return { origin, total: list.length, byStage, won, wonPct: pct(won, list.length) }
    })
    .sort((a, b) => b.total - a.total || a.origin.localeCompare(b.origin))
    .slice(0, limit)
}

/**
 * Filas da aba Acompanhamentos (Central de lembretes do CRM antigo): retornos
 * vencidos, de hoje e futuros, leads sem atendimento registrado e leads sem
 * atividade há 15 dias. Lead ganho ou perdido não entra em nenhuma fila.
 */
export function buildFollowUpQueues(rows: AnalyticsLeadRow[], pipelineColumns: unknown, now: Date = new Date(), limitPerQueue = 50): FollowUpQueues {
  const queues: FollowUpQueues = {
    overdue: [], today: [], upcoming: [], unanswered: [], stale: [],
    counts: { overdue: 0, today: 0, upcoming: 0, unanswered: 0, stale: 0 },
  }
  const items = enrich(rows, pipelineColumns).filter(item => !closedForFollowUp(item))
  // A importação do CRM não copiou o primeiro atendimento: sem nenhum lead da empresa com o campo, a fila não faz sentido.
  const attendanceTracked = rows.some(row => row.firstContactAt || row.firstHumanMessageAt)
  const toItem = (item: Enriched): FollowUpItem => ({
    id: item.row.id,
    name: item.row.name?.trim() || 'Sem nome',
    company: item.row.company,
    dueIso: item.row.followUpDate ? item.row.followUpDate.toISOString() : null,
    hasTime: item.row.followUpHasTime,
    note: item.row.followUpNote,
    stage: item.stage,
    stageLabel: pipelineStageTitle(item.stage, pipelineColumns),
    lastActivityIso: (item.row.lastActionAt ?? item.row.createdAt).toISOString(),
  })
  const dueOf = (item: Enriched) => item.row.followUpDate!.getTime()
  const lists: Record<keyof FollowUpQueues['counts'], Enriched[]> = { overdue: [], today: [], upcoming: [], unanswered: [], stale: [] }
  for (const item of items) {
    const due = item.row.followUpDate
    if (due) {
      if (isFollowUpOverdue(due, item.row.followUpHasTime, now)) lists.overdue.push(item)
      else if (isFollowUpToday(due, item.row.followUpHasTime, now)) lists.today.push(item)
      else if (due.getTime() > now.getTime()) lists.upcoming.push(item)
    }
    const attended = item.row.firstContactAt || item.row.firstHumanMessageAt
    if (attendanceTracked && !attended && now.getTime() - item.row.createdAt.getTime() >= UNANSWERED_AFTER_MS) lists.unanswered.push(item)
    const last = (item.row.lastActionAt ?? item.row.createdAt).getTime()
    if (now.getTime() - last > STALE_DAYS * DAY_MS) lists.stale.push(item)
  }
  lists.overdue.sort((a, b) => dueOf(a) - dueOf(b))
  lists.today.sort((a, b) => dueOf(a) - dueOf(b))
  lists.upcoming.sort((a, b) => dueOf(a) - dueOf(b))
  lists.unanswered.sort((a, b) => a.row.createdAt.getTime() - b.row.createdAt.getTime())
  lists.stale.sort((a, b) => (a.row.lastActionAt ?? a.row.createdAt).getTime() - (b.row.lastActionAt ?? b.row.createdAt).getTime())
  for (const key of Object.keys(lists) as Array<keyof FollowUpQueues['counts']>) {
    queues.counts[key] = lists[key].length
    queues[key] = lists[key].slice(0, limitPerQueue).map(toItem)
  }
  return queues
}

export interface CalendarDay {
  day: string
  inMonth: boolean
  followUps: { id: number; name: string; timeLabel: string | null; overdue: boolean }[]
  createdCount: number
}

/** Grade mensal do Calendário: retornos agendados (sem ganho/perda) e quantos leads entraram em cada dia. */
export function buildMonthCalendar(input: {
  month: string // AAAA-MM
  followUps: AnalyticsLeadRow[]
  createdDays: Record<string, number>
  pipelineColumns: unknown
  now?: Date
}): { month: string; weeks: CalendarDay[][]; totalFollowUps: number } {
  const now = input.now ?? new Date()
  const [yearText, monthText] = input.month.split('-')
  const year = Number(yearText)
  const monthIndex = Number(monthText) - 1
  const first = new Date(Date.UTC(year, monthIndex, 1, 12))
  const last = new Date(Date.UTC(year, monthIndex + 1, 0, 12))
  const gridStart = new Date(first.getTime() - first.getUTCDay() * DAY_MS)
  const gridEnd = new Date(last.getTime() + (6 - last.getUTCDay()) * DAY_MS)

  const open = enrich(input.followUps, input.pipelineColumns).filter(item => !closedForFollowUp(item) && item.row.followUpDate)
  const byDay = new Map<string, CalendarDay['followUps']>()
  for (const item of open) {
    const due = item.row.followUpDate!
    const day = followupDayKey(due)!
    const time = item.row.followUpHasTime
      ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(due)
      : null
    const list = byDay.get(day) ?? []
    list.push({ id: item.row.id, name: item.row.name?.trim() || 'Sem nome', timeLabel: time, overdue: isFollowUpOverdue(due, item.row.followUpHasTime, now) })
    byDay.set(day, list)
  }
  const weeks: CalendarDay[][] = []
  let totalFollowUps = 0
  for (let cursor = gridStart.getTime(); cursor <= gridEnd.getTime(); cursor += 7 * DAY_MS) {
    const week: CalendarDay[] = []
    for (let offset = 0; offset < 7; offset += 1) {
      const date = new Date(cursor + offset * DAY_MS)
      const day = date.toISOString().slice(0, 10)
      const followUps = (byDay.get(day) ?? []).sort((a, b) => (a.timeLabel ?? '99').localeCompare(b.timeLabel ?? '99'))
      if (day.startsWith(input.month)) totalFollowUps += followUps.length
      week.push({ day, inMonth: day.startsWith(input.month), followUps, createdCount: input.createdDays[day] ?? 0 })
    }
    weeks.push(week)
  }
  return { month: input.month, weeks, totalFollowUps }
}
