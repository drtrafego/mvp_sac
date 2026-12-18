// Analytics do SaaS CRM (pedido do Gastão, 18/12/2026): primeira versão
// enxuta, recomendada na nota do cofre Renato/sac-modo-crm.md — números do
// topo + leads por dia + leads por origem, reaproveitando as mesmas
// agregações do funil que o Dashboard completo já usa (lead-stats.ts), para
// não duplicar a definição de cada etapa do funil por modelo de negócio.
import { and, eq, gte, lte, sql } from 'drizzle-orm'
import type { db as productionDatabase } from '@/lib/db'
import { recoveryLeads } from '@/lib/db/schema'
import { dashboardLeadStatsSelect, resolveDashboardBusinessModel } from './lead-stats'
import { resolveHomePeriod, brtDayKey, type HomePeriodParams, type HomePeriod } from './home-view'

export type CrmAnalyticsDatabase = typeof productionDatabase

export interface CrmAnalyticsDayPoint {
  day: string // AAAA-MM-DD, fuso BRT
  total: number
}

export interface CrmAnalyticsOriginPoint {
  origin: string
  total: number
}

export interface CrmAnalyticsData {
  period: HomePeriod
  topo: {
    total: number
    novoContato: number
    qualificado: number
    agendado: number
    proposta: number
    fechado: number
    compareceu: number
    perdido: number
  }
  leadsPorDia: CrmAnalyticsDayPoint[]
  leadsPorOrigem: CrmAnalyticsOriginPoint[]
}

export async function loadCrmAnalytics(
  database: CrmAnalyticsDatabase,
  companySlug: string,
  companyId: number,
  params: HomePeriodParams,
): Promise<CrmAnalyticsData> {
  // Analytics é uma visão de período mais longo que o Início (que abre em
  // "Hoje"): sem nada na URL, abre em 30 dias — mesmo truque de home-data.ts
  // (passar '30d' explícito, já que o resolvePeriod sem período também cai
  // em 30 dias, então o resultado é o mesmo em ambos os casos).
  const period = resolveHomePeriod({ ...params, period: params.period ?? '30d' })
  const fromDate = new Date(`${period.from}T00:00:00-03:00`)
  const toDate = new Date(`${period.to}T23:59:59.999-03:00`)

  const businessModel = resolveDashboardBusinessModel(companySlug)
  const baseWhere = and(
    eq(recoveryLeads.companyId, companyId),
    gte(recoveryLeads.createdAt, fromDate),
    lte(recoveryLeads.createdAt, toDate),
  )

  const [[stats], dayRows, originRows] = await Promise.all([
    database
      .select(dashboardLeadStatsSelect(businessModel))
      .from(recoveryLeads)
      .where(baseWhere),

    database
      .select({
        day: sql<string>`to_char(${recoveryLeads.createdAt} at time zone 'America/Sao_Paulo', 'YYYY-MM-DD')`,
        total: sql<number>`cast(count(*) as int)`,
      })
      .from(recoveryLeads)
      .where(baseWhere)
      .groupBy(sql`1`)
      .orderBy(sql`1`),

    database
      .select({
        origin: sql<string>`coalesce(nullif(trim(${recoveryLeads.trackingSource}), ''), 'Direto / sem origem')`,
        total: sql<number>`cast(count(*) as int)`,
      })
      .from(recoveryLeads)
      .where(baseWhere)
      .groupBy(sql`1`)
      .orderBy(sql`2 desc`)
      .limit(8),
  ])

  // Preenche os dias sem lead com 0, para o gráfico não pular datas — o
  // group by só devolve dias com pelo menos um lead.
  const byDay = new Map(dayRows.map(row => [row.day, row.total]))
  const leadsPorDia: CrmAnalyticsDayPoint[] = []
  for (let cursor = new Date(fromDate); cursor <= toDate; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    const key = brtDayKey(cursor)
    leadsPorDia.push({ day: key, total: byDay.get(key) ?? 0 })
  }

  return {
    period,
    topo: {
      total: stats?.total ?? 0,
      novoContato: stats?.novoContato ?? 0,
      qualificado: stats?.qualificado ?? 0,
      agendado: stats?.agendado ?? 0,
      proposta: stats?.proposta ?? 0,
      fechado: stats?.fechado ?? 0,
      compareceu: stats?.compareceu ?? 0,
      perdido: stats?.perdido ?? 0,
    },
    leadsPorDia,
    leadsPorOrigem: originRows.map(row => ({ origin: row.origin, total: row.total })),
  }
}
