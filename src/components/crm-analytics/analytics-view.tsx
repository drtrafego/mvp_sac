// Telas do Analytics de leads (5 abas). Componentes de SERVIDOR, sem JavaScript no
// navegador: período, filtros e abas são links e um formulário GET, então o estado
// vive na URL (compartilhável e sem corrida). O único botão com script é o
// "Concluir retorno" (complete-follow-up-button.tsx).
import Link from 'next/link'
import { HOME_PERIOD_OPTIONS, customRangeLabel, type HomePeriod } from '@/lib/dashboard/home-view'
import {
  CRM_ANALYTICS_TABS,
  SMALL_SAMPLE,
  weekdayLabel,
  type CrmAnalyticsReport,
  type CrmAnalyticsTab,
  type FollowUpItem,
  type FollowUpQueues,
  type Kpi,
  type NamedCount,
  type OriginStageRow,
} from '@/lib/crm-analytics-data'
import { cn } from '@/lib/utils'
import { CompleteFollowUpButton } from './complete-follow-up-button'

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
const money = (cents: number) => brl.format(cents / 100)
const brDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`
const dateTimeBr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const dateBr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' })

export interface AnalyticsQuery {
  aba: CrmAnalyticsTab
  period: HomePeriod
  origem?: string
  uf?: string
  etapa?: string
}

export function analyticsHref(query: AnalyticsQuery, patch: Partial<Record<'aba' | 'period' | 'from' | 'to', string | null>> = {}): string {
  const params = new URLSearchParams()
  const aba = patch.aba ?? query.aba
  if (aba && aba !== 'visao-geral') params.set('aba', aba)
  if (patch.period !== undefined) {
    if (patch.period) params.set('period', patch.period)
  } else if (query.period.key === 'custom') {
    params.set('from', query.period.from)
    params.set('to', query.period.to)
  } else {
    params.set('period', query.period.key)
  }
  if (patch.from && patch.to) { params.set('from', patch.from); params.set('to', patch.to) }
  if (query.origem) params.set('origem', query.origem)
  if (query.uf) params.set('uf', query.uf)
  if (query.etapa) params.set('etapa', query.etapa)
  return `/crm-analytics?${params.toString()}`
}

const CHIP = 'focus-ring inline-flex h-10 shrink-0 items-center justify-center whitespace-nowrap rounded-xl px-4 text-sm font-semibold transition-colors'
const CHIP_ON = 'bg-surface-panel text-fg shadow-sm'
const CHIP_OFF = 'text-fg-muted hover:bg-surface-panel/60 hover:text-fg'

export function AnalyticsToolbar({ query, report }: { query: AnalyticsQuery; report: CrmAnalyticsReport }) {
  const exportHref = `/api/leads?export=csv&from=${query.period.from}&to=${query.period.to}`
  return (
    <div className="space-y-3">
      <nav aria-label="Período" className="rounded-2xl bg-surface-inset p-1">
        <div className="flex gap-1 overflow-x-auto [scrollbar-width:none]">
          {HOME_PERIOD_OPTIONS.filter(option => option.key !== 'today' && option.key !== 'yesterday').map(option => (
            <Link
              key={option.key}
              href={analyticsHref(query, { period: option.key })}
              aria-current={query.period.key === option.key ? 'true' : undefined}
              className={cn(CHIP, query.period.key === option.key ? CHIP_ON : CHIP_OFF)}
            >
              {option.label}
            </Link>
          ))}
          <span className={cn(CHIP, query.period.key === 'custom' ? CHIP_ON : CHIP_OFF)}>{customRangeLabel(query.period)}</span>
        </div>
      </nav>
      <form method="get" action="/crm-analytics" className="flex flex-wrap items-end gap-3" aria-label="Filtros do Analytics">
        {query.aba !== 'visao-geral' ? <input type="hidden" name="aba" value={query.aba} /> : null}
        <label className="text-micro uppercase text-fg-subtle">De
          <input type="date" name="from" defaultValue={query.period.from} className="mt-1 block h-10 rounded-lg border border-line-default bg-surface-panel px-2 text-body text-fg" />
        </label>
        <label className="text-micro uppercase text-fg-subtle">Até
          <input type="date" name="to" defaultValue={query.period.to} className="mt-1 block h-10 rounded-lg border border-line-default bg-surface-panel px-2 text-body text-fg" />
        </label>
        <label className="text-micro uppercase text-fg-subtle">Origem
          <select name="origem" defaultValue={query.origem ?? ''} className="mt-1 block h-10 rounded-lg border border-line-default bg-surface-panel px-2 text-body text-fg">
            <option value="">Todas</option>
            {report.options.origins.map(origin => <option key={origin} value={origin}>{origin}</option>)}
          </select>
        </label>
        <label className="text-micro uppercase text-fg-subtle">Etapa
          <select name="etapa" defaultValue={query.etapa ?? ''} className="mt-1 block h-10 rounded-lg border border-line-default bg-surface-panel px-2 text-body text-fg">
            <option value="">Todas</option>
            {report.options.stages.map(stage => <option key={stage.id} value={stage.id}>{stage.label}</option>)}
          </select>
        </label>
        <label className="text-micro uppercase text-fg-subtle">Estado (DDD)
          <select name="uf" defaultValue={query.uf ?? ''} className="mt-1 block h-10 rounded-lg border border-line-default bg-surface-panel px-2 text-body text-fg">
            <option value="">Todos</option>
            {report.options.states.map(state => <option key={state} value={state}>{state}</option>)}
          </select>
        </label>
        <button type="submit" className="focus-ring h-10 rounded-xl bg-brand-solid px-4 text-sm font-semibold text-white">Aplicar</button>
        <Link href="/crm-analytics" className="focus-ring inline-flex h-10 items-center rounded-xl border border-line-default px-4 text-sm font-semibold text-fg">Resetar</Link>
        <a href={exportHref} className="focus-ring inline-flex h-10 items-center rounded-xl border border-line-default px-4 text-sm font-semibold text-fg">Exportar CSV</a>
      </form>
    </div>
  )
}

export function AnalyticsTabs({ query }: { query: AnalyticsQuery }) {
  return (
    <nav aria-label="Áreas do Analytics" className="overflow-x-auto rounded-2xl bg-surface-inset p-1 [scrollbar-width:none]">
      <div className="flex w-max min-w-full gap-1">
        {CRM_ANALYTICS_TABS.map(tab => (
          <Link
            key={tab.key}
            href={analyticsHref(query, { aba: tab.key })}
            aria-current={query.aba === tab.key ? 'page' : undefined}
            className={cn(CHIP, query.aba === tab.key ? CHIP_ON : CHIP_OFF)}
          >
            {tab.label}
          </Link>
        ))}
      </div>
    </nav>
  )
}

function Panel({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="panel space-y-3 p-[var(--space-card)]" aria-label={title}>
      <div>
        <h2 className="text-h2 text-fg">{title}</h2>
        {hint ? <p className="text-body text-fg-muted">{hint}</p> : null}
      </div>
      {children}
    </section>
  )
}

function Empty({ children = 'Sem dados no período.' }: { children?: React.ReactNode }) {
  return <p className="text-body text-fg-muted">{children}</p>
}

function Delta({ kpi, invert = false }: { kpi: Kpi; invert?: boolean }) {
  if (kpi.deltaPct === null) return <span className="text-micro text-fg-subtle">sem período anterior para comparar</span>
  const good = invert ? kpi.deltaPct <= 0 : kpi.deltaPct >= 0
  return <span className={cn('text-micro', good ? 'text-st-positivo' : 'text-st-negativo')}>{kpi.deltaPct > 0 ? '+' : ''}{kpi.deltaPct}% vs. período anterior</span>
}

function KpiCard({ label, value, kpi, note }: { label: string; value: string; kpi?: Kpi; note?: string }) {
  return (
    <div className="panel p-4">
      <p className="text-micro uppercase text-fg-subtle">{label}</p>
      <p className="num text-h1">{value}</p>
      {kpi ? <Delta kpi={kpi} /> : null}
      {note ? <p className="text-micro text-fg-subtle">{note}</p> : null}
    </div>
  )
}

function BarRow({ label, value, max, suffix, tone = 'bg-brand-solid' }: { label: string; value: number; max: number; suffix?: string; tone?: string }) {
  return (
    <li className="flex items-center gap-3">
      <span className="w-40 shrink-0 truncate text-body text-fg" title={label}>{label}</span>
      <div className="h-2 flex-1 rounded-full bg-surface-inset">
        <div className={cn('h-2 rounded-full', tone)} style={{ width: `${Math.max(3, (value / Math.max(1, max)) * 100)}%` }} />
      </div>
      <span className="num w-20 shrink-0 text-right text-body text-fg">{value}{suffix ?? ''}</span>
    </li>
  )
}

function DailyChart({ report }: { report: CrmAnalyticsReport }) {
  const daily = report.overview.daily
  const max = Math.max(1, ...daily.map(point => Math.max(point.total, point.previousTotal ?? 0)))
  if (daily.every(point => point.total === 0)) return <Empty>Sem leads no período.</Empty>
  return (
    <div className="flex items-end gap-1 overflow-x-auto pb-1" style={{ minHeight: 130 }}>
      {daily.map(point => (
        <div key={point.day} className="flex flex-col items-center gap-1" style={{ minWidth: 20 }}>
          <span className="text-micro text-fg-subtle">{point.total > 0 ? point.total : ''}</span>
          <div className="flex items-end gap-px">
            <div className="w-3 rounded-t bg-brand-solid" style={{ height: Math.max(2, (point.total / max) * 96) }} title={`${brDay(point.day)}: ${point.total} lead(s), ${point.won} ganho(s)`} />
            <div className="w-1.5 rounded-t bg-line-strong" style={{ height: Math.max(2, ((point.previousTotal ?? 0) / max) * 96) }} title={`Período anterior: ${point.previousTotal ?? 0}`} />
          </div>
          <span className="text-micro text-fg-subtle">{brDay(point.day)}</span>
        </div>
      ))}
    </div>
  )
}

function OriginStageTable({ rows, stages, title, hint }: { rows: OriginStageRow[]; stages: { id: string; label: string }[]; title: string; hint?: string }) {
  return (
    <Panel title={title} hint={hint}>
      {rows.length === 0 ? <Empty /> : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-body">
            <thead>
              <tr className="text-micro uppercase text-fg-subtle">
                <th className="py-2 pr-3">Origem</th>
                <th className="py-2 pr-3 text-right">Leads</th>
                {stages.map(stage => <th key={stage.id} className="py-2 pr-3 text-right">{stage.label}</th>)}
                <th className="py-2 text-right">Ganho</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.origin} className="border-t border-line-subtle">
                  <td className="py-2 pr-3 text-fg">{row.origin}</td>
                  <td className="num py-2 pr-3 text-right">{row.total}</td>
                  {stages.map(stage => <td key={stage.id} className="num py-2 pr-3 text-right text-fg-muted">{row.byStage[stage.id] ?? 0}</td>)}
                  <td className="num py-2 text-right text-fg">{row.wonPct}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}

function NamedTable({ rows, title, hint, nameLabel }: { rows: NamedCount[]; title: string; hint?: string; nameLabel: string }) {
  return (
    <Panel title={title} hint={hint}>
      {rows.length === 0 ? <Empty /> : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-body">
            <thead>
              <tr className="text-micro uppercase text-fg-subtle">
                <th className="py-2 pr-3">{nameLabel}</th>
                <th className="py-2 pr-3 text-right">Leads</th>
                <th className="py-2 pr-3 text-right">Avançaram</th>
                <th className="py-2 text-right">Ganho</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.name} className="border-t border-line-subtle">
                  <td className="max-w-[18rem] truncate py-2 pr-3 text-fg" title={row.name}>{row.name}{row.smallSample ? <span className="ml-2 text-micro text-st-atencao">amostra pequena</span> : null}</td>
                  <td className="num py-2 pr-3 text-right">{row.leads}</td>
                  <td className="num py-2 pr-3 text-right text-fg-muted">{row.advancedPct}%</td>
                  <td className="num py-2 text-right text-fg">{row.won} ({row.wonPct}%)</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}

function OverviewTab({ report }: { report: CrmAnalyticsReport }) {
  const o = report.overview
  return (
    <div className="space-y-4">
      <p className="text-body text-fg-muted">O período seleciona a <strong>data de entrada dos leads</strong>. Ganhos e valores mostram a situação atual dessa coorte, não o faturamento recebido no período.</p>
      {report.conversion.funnel.some(stage => stage.kind === 'ganho') ? null : (
        <p role="status" className="panel p-4 text-body text-st-atencao">
          Esta empresa não tem nenhuma coluna de fechamento reconhecida (nome como Fechado, Fechamento, Contrato fechado, Venda). Ganhos e taxa de ganho ficam em zero até existir uma. Crie ou renomeie a coluna no Pipeline.
        </p>
      )}
      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6" aria-label="Números do período">
        <KpiCard label="Valor dos ganhos" value={money(o.wonValueCents.current)} kpi={o.wonValueCents} />
        <KpiCard label="Total de leads" value={String(o.totalLeads.current)} kpi={o.totalLeads} />
        <KpiCard label="Ganhos" value={String(o.won.current)} kpi={o.won} />
        <KpiCard label="Taxa de ganho" value={`${o.conversionPct.current}%`} kpi={o.conversionPct} />
        <KpiCard
          label="Ticket médio"
          value={o.averageTicketSample > 0 ? money(o.averageTicketCents.current) : 'sem valor'}
          kpi={o.averageTicketSample > 0 ? o.averageTicketCents : undefined}
          note={o.averageTicketSample > 0 && o.averageTicketSample < 3 ? `amostra pequena (${o.averageTicketSample} ganhos com valor)` : `${o.averageTicketSample} ganhos com valor`}
        />
        <KpiCard label="Retornos futuros abertos" value={String(o.upcomingFollowUps.current)} kpi={o.upcomingFollowUps} />
      </section>
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2" aria-label="Atendimento e valor">
        <KpiCard
          label="Primeiro atendimento (média)"
          value={o.ttfrHours.current === null ? 'sem dado' : `${o.ttfrHours.current} h`}
          note={`${o.ttfrHours.sample} de ${o.totalLeads.current} leads com atendimento registrado`}
        />
        <KpiCard
          label="Cobertura de valor"
          value={o.valueCoverage.closings > 0 ? `${o.valueCoverage.withValue}/${o.valueCoverage.closings}` : '0/0'}
          note={o.valueCoverage.closings > 0 && o.valueCoverage.withValue / o.valueCoverage.closings < 0.6 ? 'ganhos com valor informado: abaixo de 60%, complete os valores antes de comparar' : 'ganhos com valor informado'}
        />
      </section>
      <Panel title="Evolução da entrada de leads" hint="Barra grande: período atual. Barra cinza: mesmo dia do período anterior.">
        <DailyChart report={report} />
      </Panel>
      <OriginStageTable rows={o.originStage} stages={report.conversion.funnel.map(stage => ({ id: stage.id, label: stage.label }))} title="Mapa do pipeline: origem e etapa atual" hint="Quantos leads de cada origem estão hoje em cada etapa." />
      <CampaignPanel report={report} />
    </div>
  )
}

function CampaignPanel({ report }: { report: CrmAnalyticsReport }) {
  const campaigns = report.acquisition.campaigns
  const max = Math.max(1, ...campaigns.map(campaign => campaign.leads))
  return (
    <Panel title="Volume e conversão por campanha" hint={`Até 30 campanhas. Menos de ${SMALL_SAMPLE} leads aparece como amostra pequena.`}>
      {campaigns.length === 0 ? <Empty /> : (
        <ul className="space-y-2">
          {campaigns.map(campaign => (
            <BarRow
              key={campaign.campaign}
              label={`${campaign.campaign}${campaign.smallSample ? ' (amostra pequena)' : ''}`}
              value={campaign.leads}
              max={max}
              suffix={` · ${campaign.ratePct}% ganho`}
            />
          ))}
        </ul>
      )}
    </Panel>
  )
}

function AcquisitionTab({ report }: { report: CrmAnalyticsReport }) {
  const a = report.acquisition
  const maxCell = Math.max(1, ...a.heatmap.flat())
  const maxTerm = Math.max(1, ...a.terms.map(term => term.leads))
  return (
    <div className="space-y-4">
      <CampaignPanel report={report} />
      <Panel title="Picos de entrada (dia da semana por hora)" hint={a.heatmapPeak ? `Maior pico: ${weekdayLabel(a.heatmapPeak.weekday)} às ${a.heatmapPeak.hour}h, com ${a.heatmapPeak.leads} lead(s). Horário de Brasília.` : 'Horário de Brasília.'}>
        {a.heatmapPeak === null ? <Empty /> : (
          <div className="overflow-x-auto">
            <table className="text-micro">
              <thead>
                <tr><th className="pr-2" />{Array.from({ length: 24 }, (_, hour) => <th key={hour} className="w-6 text-center font-normal text-fg-subtle">{hour}</th>)}</tr>
              </thead>
              <tbody>
                {a.heatmap.map((hours, weekday) => (
                  <tr key={weekday}>
                    <th className="pr-2 text-left font-normal text-fg-subtle">{weekdayLabel(weekday)}</th>
                    {hours.map((value, hour) => (
                      <td key={hour} className="p-0.5">
                        <div className="h-5 w-5 rounded bg-brand-solid" style={{ opacity: value === 0 ? 0.06 : 0.2 + 0.8 * (value / maxCell) }} title={`${weekdayLabel(weekday)} ${hour}h: ${value} lead(s)`} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <NamedTable rows={a.creatives} title="Desempenho por criativo" hint="Criativo (utm_content) ou nome do anúncio. Avançaram = saíram da primeira coluna sem ir para perda." nameLabel="Criativo" />
      <NamedTable rows={a.placements} title="Desempenho por posicionamento / mídia" nameLabel="Mídia (utm_medium)" />
      <Panel title="Performance por termo" hint="Termo de busca ou palavra-chave (utm_term). Sem termo vira Direto / sem termo.">
        {a.terms.length === 0 ? <Empty /> : <ul className="space-y-2">{a.terms.map(term => <BarRow key={term.name} label={term.name} value={term.leads} max={maxTerm} suffix={` · ${term.wonPct}% ganho`} />)}</ul>}
      </Panel>
      <Panel title="Termos e campanhas" hint="No CRM antigo esta tabela cruzava termo e página de entrada; o SAC não guarda a página, então cruza com a campanha.">
        {a.termCampaign.length === 0 ? <Empty /> : (
          <table className="w-full text-left text-body">
            <thead><tr className="text-micro uppercase text-fg-subtle"><th className="py-2 pr-3">Termo</th><th className="py-2 pr-3">Campanha</th><th className="py-2 text-right">Leads</th></tr></thead>
            <tbody>
              {a.termCampaign.map(row => (
                <tr key={`${row.term}|${row.campaign}`} className="border-t border-line-subtle">
                  <td className="max-w-[16rem] truncate py-2 pr-3 text-fg">{row.term}</td>
                  <td className="max-w-[16rem] truncate py-2 pr-3 text-fg-muted">{row.campaign}</td>
                  <td className="num py-2 text-right">{row.leads}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  )
}

function ConversionTab({ report }: { report: CrmAnalyticsReport }) {
  const c = report.conversion
  const maxStage = Math.max(1, ...c.funnel.map(stage => stage.leads))
  const maxWeek = Math.max(1, ...c.weekdays.map(day => day.leads))
  const kindTone = { ganho: 'bg-st-positivo', perda: 'bg-st-negativo', agendamento: 'bg-st-info', andamento: 'bg-brand-solid' } as const
  return (
    <div className="space-y-4">
      <Panel title="Funil por etapa" hint="Pela etapa ATUAL do lead (o SAC não guarda o caminho completo de cada um). Chegaram = está nesta etapa ou numa posterior, sem contar perdidos.">
        {report.totalInPeriod === 0 ? <Empty /> : (
          <ul className="space-y-2">
            {c.funnel.map(stage => (
              <li key={stage.id} className="space-y-1">
                <BarRow label={stage.label} value={stage.leads} max={maxStage} tone={kindTone[stage.kind]} suffix=" agora" />
                <p className="pl-[10.75rem] text-micro text-fg-subtle">{stage.reached} chegaram ({stage.reachedPct}% do total)</p>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <OriginStageTable rows={c.crossFunnel} stages={c.funnel.map(stage => ({ id: stage.id, label: stage.label }))} title="Funil cruzado por origem" hint="Até 6 origens, com a taxa de ganho de cada uma." />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <KeywordList title="Palavras que mais levam a agendamento" rows={c.keywordsScheduling} mode="scheduled" />
        <KeywordList title="Palavras que mais levam a fechamento" rows={c.keywordsWon} mode="won" />
      </div>
      <Panel title="Dia da semana de entrada" hint="Leads por dia da semana em que entraram, e quantos já agendaram ou fecharam.">
        {report.totalInPeriod === 0 ? <Empty /> : (
          <ul className="space-y-2">
            {c.weekdays.map(day => <BarRow key={day.weekday} label={weekdayLabel(day.weekday)} value={day.leads} max={maxWeek} suffix={` · ${day.scheduled} agend. · ${day.won} ganho`} />)}
          </ul>
        )}
      </Panel>
    </div>
  )
}

function KeywordList({ title, rows, mode }: { title: string; rows: NamedCount[]; mode: 'scheduled' | 'won' }) {
  return (
    <Panel title={title} hint={`Palavras (utm_term) com ${SMALL_SAMPLE} leads ou mais. Associação não demonstra causa.`}>
      {rows.length === 0 ? <Empty>Nenhuma palavra com amostra suficiente.</Empty> : (
        <ul className="space-y-1">
          {rows.map(row => (
            <li key={row.name} className="flex items-center justify-between gap-3 text-body">
              <span className="truncate text-fg" title={row.name}>{row.name}</span>
              <span className="num shrink-0 text-fg-muted">{mode === 'won' ? `${row.won}/${row.leads} (${row.wonPct}%)` : `${row.scheduled}/${row.leads} (${row.scheduledPct}%)`}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

const QUEUE_LABELS = {
  overdue: 'Vencidos',
  today: 'Hoje',
  upcoming: 'Próximos',
  unanswered: 'Sem atendimento registrado',
  stale: 'Sem atividade há 15 dias',
} as const
export type QueueKey = keyof typeof QUEUE_LABELS

export function resolveQueue(value: string | null | undefined): QueueKey {
  return (Object.keys(QUEUE_LABELS) as QueueKey[]).find(key => key === value) ?? 'overdue'
}

function FollowUpRow({ item, queue }: { item: FollowUpItem; queue: QueueKey }) {
  const due = item.dueIso ? new Date(item.dueIso) : null
  const when = due ? (item.hasTime ? dateTimeBr.format(due) : dateBr.format(due)) : dateBr.format(new Date(item.lastActivityIso))
  return (
    <li className="flex flex-wrap items-center gap-3 border-t border-line-subtle py-3 first:border-t-0">
      <div className="min-w-0 flex-1">
        <Link href={`/inbox/${item.id}`} className="focus-ring block truncate text-body font-semibold text-fg hover:underline">{item.name}</Link>
        <p className="truncate text-micro text-fg-subtle">{[item.company, item.stageLabel, item.note].filter(Boolean).join(' · ')}</p>
      </div>
      <span className={cn('num text-micro', queue === 'overdue' ? 'text-st-negativo' : 'text-fg-muted')}>{queue === 'unanswered' || queue === 'stale' ? `desde ${when}` : when}</span>
      {due ? <CompleteFollowUpButton leadId={item.id} leadName={item.name} /> : null}
    </li>
  )
}

function FollowUpsTab({ queues, query, queue }: { queues: FollowUpQueues; query: AnalyticsQuery; queue: QueueKey }) {
  const list = queues[queue]
  return (
    <div className="space-y-4">
      <p className="text-body text-fg-muted">Próximas conversas: retornos marcados nos cards, leads sem atendimento registrado e leads parados. Lead ganho ou perdido não entra. Horários em Brasília. O calendário do mês está em <Link href="/calendario" className="font-semibold text-fg underline">Calendário</Link>.</p>
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-5">
        {(Object.keys(QUEUE_LABELS) as QueueKey[]).map(key => (
          <Link
            key={key}
            href={`${analyticsHref(query, { aba: 'acompanhamentos' })}&fila=${key}`}
            aria-current={queue === key ? 'true' : undefined}
            className={cn('focus-ring panel p-4', queue === key ? 'ring-2 ring-brand-solid' : '')}
          >
            <p className="text-micro uppercase text-fg-subtle">{QUEUE_LABELS[key]}</p>
            <p className="num text-h1">{queues.counts[key]}</p>
          </Link>
        ))}
      </div>
      <Panel title={QUEUE_LABELS[queue]}>
        {list.length === 0 ? <Empty>Nada nesta fila agora.</Empty> : <ul>{list.map(item => <FollowUpRow key={item.id} item={item} queue={queue} />)}</ul>}
        {queues.counts[queue] > list.length ? <p className="text-micro text-fg-subtle">Mostrando os {list.length} primeiros de {queues.counts[queue]}.</p> : null}
      </Panel>
    </div>
  )
}

function QualityTab({ report }: { report: CrmAnalyticsReport }) {
  const q = report.quality
  const maxState = Math.max(1, ...q.regional.map(row => row.leads))
  const maxStage = Math.max(1, ...q.stageVolume.map(row => row.leads))
  return (
    <div className="space-y-4">
      <Panel title="O que sustenta os números?" hint="Confira o preenchimento antes de comparar resultados ou decidir onde investir.">
        <div className="grid gap-6 sm:grid-cols-3">
          <div><span className="num text-h1">{q.wonWithValue}/{q.closings}</span><p className="text-micro text-fg-subtle">ganhos com valor informado</p></div>
          <div><span className="num text-h1">{q.withAttendance}/{q.totalActive}</span><p className="text-micro text-fg-subtle">leads com atendimento registrado</p></div>
          <div><span className="num text-h1">{q.withoutOrigin}</span><p className="text-micro text-fg-subtle">leads sem origem preenchida</p></div>
        </div>
        <p className="text-micro text-fg-subtle">Mover um card não comprova atendimento. Investimento de anúncio não entra aqui: este painel não calcula ROI nem ROAS.</p>
      </Panel>
      <Panel title="Detalhamento de campanhas (UTMs)" hint="Até 30 combinações de origem, mídia, campanha e termo.">
        {q.utmRows.length === 0 ? <Empty /> : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-body">
              <thead><tr className="text-micro uppercase text-fg-subtle"><th className="py-2 pr-3">Origem</th><th className="py-2 pr-3">Mídia</th><th className="py-2 pr-3">Campanha</th><th className="py-2 pr-3">Termo</th><th className="py-2 pr-3 text-right">Leads</th><th className="py-2 text-right">Ganhos</th></tr></thead>
              <tbody>
                {q.utmRows.map(row => (
                  <tr key={`${row.source}|${row.medium}|${row.campaign}|${row.term}`} className="border-t border-line-subtle">
                    <td className="max-w-[10rem] truncate py-2 pr-3 text-fg">{row.source}</td>
                    <td className="max-w-[10rem] truncate py-2 pr-3 text-fg-muted">{row.medium}</td>
                    <td className="max-w-[16rem] truncate py-2 pr-3 text-fg-muted">{row.campaign}</td>
                    <td className="max-w-[12rem] truncate py-2 pr-3 text-fg-muted">{row.term}</td>
                    <td className="num py-2 pr-3 text-right">{row.leads}</td>
                    <td className="num py-2 text-right">{row.won}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Panel title="Regional (estado pelo DDD)" hint="Top 8 estados.">
          {q.regional.length === 0 ? <Empty /> : <ul className="space-y-2">{q.regional.map(row => <BarRow key={row.state} label={row.state} value={row.leads} max={maxState} />)}</ul>}
        </Panel>
        <Panel title="Volume por etapa" hint="Onde os leads do período estão agora.">
          {report.totalInPeriod === 0 ? <Empty /> : <ul className="space-y-2">{q.stageVolume.map(row => <BarRow key={row.id} label={row.label} value={row.leads} max={maxStage} />)}</ul>}
        </Panel>
      </div>
    </div>
  )
}

export function AnalyticsBody({ query, report, queues, queue }: { query: AnalyticsQuery; report: CrmAnalyticsReport; queues: FollowUpQueues | null; queue: QueueKey }) {
  switch (query.aba) {
    case 'aquisicao': return <AcquisitionTab report={report} />
    case 'conversao': return <ConversionTab report={report} />
    case 'acompanhamentos': return queues ? <FollowUpsTab queues={queues} query={query} queue={queue} /> : <Empty />
    case 'qualidade': return <QualityTab report={report} />
    default: return <OverviewTab report={report} />
  }
}
