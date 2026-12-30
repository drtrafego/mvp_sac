export const dynamic = 'force-dynamic'

import { BarChart3 } from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { AnalyticsBody, AnalyticsTabs, AnalyticsToolbar, resolveQueue, type AnalyticsQuery } from '@/components/crm-analytics/analytics-view'
import { db } from '@/lib/db'
import { requireCompany } from '@/lib/auth'
import { loadCrmAnalytics, loadFollowUpQueues } from '@/lib/dashboard/crm-analytics'
import { resolveCrmAnalyticsTab } from '@/lib/crm-analytics-data'

/**
 * Analytics de leads com as 5 abas do CRM antigo (Visão geral, Aquisição, Conversão,
 * Acompanhamentos, Dados e qualidade). Pedido do Gastão em 30/12/2026: "todas as funções
 * que estão lá no CRM têm que estar funcionando hoje". Período, filtros e aba vivem na URL.
 */
interface PageProps {
  searchParams: Promise<{ aba?: string; fila?: string; period?: string; from?: string; to?: string; origem?: string; uf?: string; etapa?: string }>
}

export default async function CrmAnalyticsPage({ searchParams }: PageProps) {
  const company = await requireCompany()
  const params = await searchParams
  const filters = { origin: params.origem || null, state: params.uf || null, stage: params.etapa || null }
  const data = await loadCrmAnalytics(db, company.id, params, filters)
  const query: AnalyticsQuery = {
    aba: resolveCrmAnalyticsTab(params.aba),
    period: data.period,
    origem: params.origem || undefined,
    uf: params.uf || undefined,
    etapa: params.etapa || undefined,
  }
  const queues = query.aba === 'acompanhamentos' ? await loadFollowUpQueues(db, company.id) : null

  return (
    <div className="page-stack">
      <PageHeader
        icon={<BarChart3 size={20} aria-hidden="true" />}
        title="Analytics"
        description="Leads por período, origem, campanha, etapa e acompanhamento, como no CRM."
      />
      <AnalyticsToolbar query={query} report={data.report} />
      {data.truncated ? <p role="status" className="text-body text-st-atencao">O período tem mais de 30 mil leads: os números usam os 30 mil mais recentes. Escolha um período menor para ver tudo.</p> : null}
      <AnalyticsTabs query={query} />
      <AnalyticsBody query={query} report={data.report} queues={queues} queue={resolveQueue(params.fila)} />
    </div>
  )
}
