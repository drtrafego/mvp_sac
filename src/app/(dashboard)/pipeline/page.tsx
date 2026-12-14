export const dynamic = 'force-dynamic'

import { PageHeader } from '@/components/ui/page-header'
import { db } from '@/lib/db'
import { recoveryLeads } from '@/lib/db/schema'
import { eq, desc, and, gte, lte } from 'drizzle-orm'
import { requireCompany } from '@/lib/auth'
import { KanbanBoard, KanbanLead } from '@/components/pipeline/kanban-board'
import { Columns3, Target } from 'lucide-react'
import PeriodBar from '@/components/shared/PeriodBar'
import { resolvePeriod } from '@/lib/period'
import { kanbanLeadFromRow } from '@/components/pipeline/kanban-card-save'
import { Suspense } from 'react'
import Link from 'next/link'
import { channelWhereCondition } from '@/lib/inbox-channel-filter'
import { drizzleExecutor, loadLeadAdOrigins } from '@/lib/lead-origin-loader'

interface PageProps {
  searchParams: Promise<{ from?: string; to?: string; period?: string; source?: string }>
}

// Mesmos rótulos usados em /leads e /origens pro badge de "Filtrando por
// origem" (?source=). Mantido local e enxuto de propósito: só os valores que
// o menu lateral realmente manda pro Pipeline hoje (mineracaoNav).
const SOURCE_FILTER_LABELS: Record<string, string> = {
  instagram: '📸 Instagram',
  mineracao: '⛏️ Mineração',
  whatsapp: '💬 WhatsApp',
  email: '✉️ E-mail',
  anuncio: '📣 Anúncio',
}

export default async function PipelinePage({ searchParams }: PageProps) {
  const [company, params] = await Promise.all([requireCompany(), searchParams])

  const { from, to } = resolvePeriod(params)
  const fromDate = new Date(`${from}T00:00:00-03:00`)
  const toDate = new Date(`${to}T23:59:59.999-03:00`)
  const source = params.source?.trim() || null

  // channelWhereCondition é a ÚNICA fonte da verdade de classificação de
  // canal (src/lib/inbox-channel-filter.ts, mesma usada em /api/inbox e
  // agora em /api/leads): reaproveitada aqui pra "Pipeline Prospecção" não
  // misturar lead de Mineração com todo o resto do funil de vendas.
  const sourceCondition = source ? channelWhereCondition(source) : undefined

  const rawLeads = await db
    .select()
    .from(recoveryLeads)
    .where(
      and(
        eq(recoveryLeads.companyId, company.id),
        gte(recoveryLeads.createdAt, fromDate),
        lte(recoveryLeads.createdAt, toDate),
        sourceCondition,
      )
    )
    .orderBy(desc(recoveryLeads.createdAt))

  // Mapear eventos e status para as etapas do Pipeline (mesmo mapa do card
  // recarregado depois de um 409; inclui a versão usada nas gravações).
  const adOrigins = await loadLeadAdOrigins(drizzleExecutor(db), company.id, rawLeads)
  const leads: KanbanLead[] = rawLeads.map(lead => kanbanLeadFromRow({ ...lead, adOrigin: adOrigins.get(lead.id) }))

  return (
    <div className="flex min-w-0 flex-col gap-[var(--space-gutter)] pb-1">
      {/* Cabeçalho do Pipeline */}
      <PageHeader
        icon={<Columns3 size={22} />}
        title="CRM de Atendimento & Vendas"
        description="Quadro Kanban com etapas personalizadas, lembretes de follow-up e origem das campanhas."
        eyebrow={<>
          <div className="flex items-center gap-2 mb-1">
            <span className="inline-flex items-center gap-1.5 text-[11px] uppercase font-bold tracking-wider text-brand-ink bg-brand-glow px-2.5 py-0.5 rounded-full border border-brand-solid/30">
              <Columns3 size={12} />
              Empresa: {company.name} · Funil de Vendas
            </span>
          </div>
        </>}
        actions={<>
          <Suspense fallback={null}>
            <PeriodBar from={from} to={to} />
          </Suspense>
        </>}
        className="page-heading-compact shrink-0"
      >
        {source && (
          <div className="flex items-center gap-2 text-micro mt-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-brand-ink bg-brand-glow px-2.5 py-1 rounded-full border border-brand-solid/30">
              <Target size={12} />
              Filtrando por origem: {SOURCE_FILTER_LABELS[source] ?? source} ({leads.length} leads)
            </span>
            <Link
              href={`/pipeline?from=${from}&to=${to}`}
              className="text-fg-subtle hover:text-fg underline underline-offset-2"
            >
              Limpar filtro
            </Link>
          </div>
        )}
      </PageHeader>

      <KanbanBoard initialLeads={leads} companySlug={company.slug} />
    </div>
  )
}
