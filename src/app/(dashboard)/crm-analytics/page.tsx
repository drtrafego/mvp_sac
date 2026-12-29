export const dynamic = 'force-dynamic'

import { PageHeader } from '@/components/ui/page-header'
import { db } from '@/lib/db'
import { requireCompany } from '@/lib/auth'
import { loadCrmAnalytics } from '@/lib/dashboard/crm-analytics'
import { BarChart3 } from 'lucide-react'

/**
 * Analytics do SaaS CRM (pedido do Gastão, 17/12/2026 — ver nota do cofre
 * Renato/sac-modo-crm.md). Primeira versão enxuta: números do topo, leads
 * por dia e leads por origem. Próxima rodada, só se ele pedir: filtro por
 * data na URL (já aceita period/from/to, só falta o seletor na tela).
 */

interface PageProps {
  searchParams: Promise<{ period?: string; from?: string; to?: string }>
}

const STAGE_CARDS: { key: 'novoContato' | 'qualificado' | 'agendado' | 'proposta' | 'fechado' | 'compareceu' | 'perdido'; label: string }[] = [
  { key: 'novoContato', label: 'Novo contato' },
  { key: 'qualificado', label: 'Qualificado' },
  { key: 'agendado', label: 'Agendado' },
  { key: 'proposta', label: 'Proposta' },
  { key: 'fechado', label: 'Fechamento' },
  { key: 'compareceu', label: 'Compareceu' },
  { key: 'perdido', label: 'Perdido' },
]

function brDay(iso: string): string {
  const [, month, day] = iso.split('-')
  return `${day}/${month}`
}

export default async function CrmAnalyticsPage({ searchParams }: PageProps) {
  const company = await requireCompany()
  const params = await searchParams
  const data = await loadCrmAnalytics(db, company.slug, company.id, params)

  const maxDay = Math.max(1, ...data.leadsPorDia.map(point => point.total))
  const maxOrigin = Math.max(1, ...data.leadsPorOrigem.map(point => point.total))

  return (
    <div className="page-stack">
      <PageHeader
        icon={<BarChart3 size={20} aria-hidden="true" />}
        title="Analytics"
        description="Leads do período, por etapa, por dia e por origem."
      />

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4" aria-label="Números do período">
        <div className="panel p-4">
          <p className="text-micro uppercase text-fg-subtle">Total de leads</p>
          <p className="num text-h1">{data.topo.total}</p>
        </div>
        {STAGE_CARDS.map(stage => (
          <div key={stage.key} className="panel p-4">
            <p className="text-micro uppercase text-fg-subtle">{stage.label}</p>
            <p className="num text-h1">{data.topo[stage.key]}</p>
          </div>
        ))}
      </section>

      <section className="panel p-[var(--space-card)] space-y-3" aria-label="Leads por dia">
        <h2 className="text-h2 text-fg">Leads por dia</h2>
        {data.leadsPorDia.length === 0 ? (
          <p className="text-body text-fg-muted">Sem leads no período.</p>
        ) : (
          <div className="flex items-end gap-1 overflow-x-auto pb-1" style={{ minHeight: 120 }}>
            {data.leadsPorDia.map(point => (
              <div key={point.day} className="flex flex-col items-center gap-1" style={{ minWidth: 20 }}>
                <span className="text-micro text-fg-subtle">{point.total > 0 ? point.total : ''}</span>
                <div
                  className="w-4 rounded-t bg-brand-solid"
                  style={{ height: Math.max(2, (point.total / maxDay) * 96) }}
                  title={`${brDay(point.day)}: ${point.total} lead(s)`}
                />
                <span className="text-micro text-fg-subtle">{brDay(point.day)}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel p-[var(--space-card)] space-y-3" aria-label="Leads por origem">
        <h2 className="text-h2 text-fg">Leads por origem</h2>
        {data.leadsPorOrigem.length === 0 ? (
          <p className="text-body text-fg-muted">Sem leads no período.</p>
        ) : (
          <ul className="space-y-2">
            {data.leadsPorOrigem.map(point => (
              <li key={point.origin} className="flex items-center gap-3">
                <span className="w-36 shrink-0 truncate text-body text-fg">{point.origin}</span>
                <div className="h-2 flex-1 rounded-full bg-surface-inset">
                  <div
                    className="h-2 rounded-full bg-brand-solid"
                    style={{ width: `${Math.max(4, (point.total / maxOrigin) * 100)}%` }}
                  />
                </div>
                <span className="num w-10 shrink-0 text-right text-body text-fg">{point.total}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
