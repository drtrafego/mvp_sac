export const dynamic = 'force-dynamic'

import { Fragment, Suspense } from 'react'
import Link from 'next/link'
import {
  CheckCircle2,
  Info,
  Megaphone,
  MessageSquare,
  Sparkles,
  Users,
} from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { requireCompany } from '@/lib/auth'
import { resolveAnalyticsPeriod } from '@/lib/analytics-period'
import { resolvePeriod } from '@/lib/period'
import {
  BEST_AD_MIN_LEADS,
  MAX_LEAD_ORIGIN_ADS,
  MAX_LEAD_ORIGIN_LEADS,
  UNIDENTIFIED_AD_LABEL,
  getLeadOriginReport,
} from '@/lib/lead-origin-report'
import { DashboardPeriodFilter } from '../dashboard-period-filter'

const TH = 'px-5 h-10 text-left text-label uppercase text-fg-subtle whitespace-nowrap'
const TH_NUM = 'px-5 h-10 text-right text-label uppercase text-fg-subtle whitespace-nowrap'
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const MAX_PERIOD_DAYS = 120
const MAX_PERIOD_MS = MAX_PERIOD_DAYS * 24 * 60 * 60 * 1000

interface PageProps {
  searchParams: Promise<{
    period?: string | string[]
    from?: string | string[]
    to?: string | string[]
  }>
}

function formatCount(value: number): string {
  return value.toLocaleString('pt-BR')
}

function formatPercent(rate: number): string {
  return `${(rate * 100).toLocaleString('pt-BR', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })}%`
}

function formatDateBr(date: Date): string {
  return date.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  })
}

function resolvePagePeriod(params: Awaited<PageProps['searchParams']>) {
  const hasCustomPeriod = Boolean(params.from || params.to)
  const period = typeof params.period === 'string' && !hasCustomPeriod ? params.period : undefined
  const { from, to } = resolvePeriod({ period })
  const fallback = {
    fromDate: new Date(`${from}T00:00:00-03:00`),
    toExclusive: new Date(`${to}T24:00:00-03:00`),
  }
  if (!hasCustomPeriod) return { ...fallback, hasCustomPeriod, periodWarning: null }

  const resolveBoundary = (value: string | string[] | undefined, time: string) => {
    if (!value) return null
    if (typeof value !== 'string') return value.join(',')
    return DATE_ONLY.test(value) ? `${value}T${time}-03:00` : value
  }
  const endsOnDate = typeof params.to === 'string' && DATE_ONLY.test(params.to)
  const resolved = resolveAnalyticsPeriod(
    resolveBoundary(params.from, '00:00:00'),
    resolveBoundary(params.to, '24:00:00'),
  )
  if ('error' in resolved || (endsOnDate && resolved.fromDate >= resolved.toDate)) {
    return { ...fallback, hasCustomPeriod, periodWarning: 'Período inválido. Exibindo os últimos 30 dias.' }
  }

  // Datas de calendário terminam na meia-noite seguinte. Horários explícitos incluem o milissegundo informado.
  const toExclusive = endsOnDate ? resolved.toDate : new Date(resolved.toDate.getTime() + 1)
  return { fromDate: resolved.fromDate, toExclusive, hasCustomPeriod, periodWarning: null }
}

export default async function OrigemLeadsPage({ searchParams }: PageProps) {
  const [company, params] = await Promise.all([requireCompany(), searchParams])
  const period = resolvePagePeriod(params)
  const { toExclusive, hasCustomPeriod } = period
  const earliestStart = toExclusive.getTime() - MAX_PERIOD_MS
  const periodLimited = period.fromDate.getTime() < earliestStart
  const fromDate = periodLimited ? new Date(earliestStart) : period.fromDate
  const periodWarning = periodLimited
    ? `Período limitado a ${MAX_PERIOD_DAYS} dias até a data final selecionada.`
    : period.periodWarning
  const report = await getLeadOriginReport(company.id, fromDate, toExclusive)
  const { unidentified } = report

  const bestAd = report.bestAdKey
    ? report.ads.find((ad) => ad.key === report.bestAdKey) ?? null
    : null

  return (
    <div className="space-y-4">
      <PageHeader
        icon={<Megaphone size={22} />}
        eyebrow={`Meta Ads · ${company.name}`}
        title="Origem dos leads"
        description="Veja de quais campanhas, conjuntos e anúncios da Meta Ads estão vindo os melhores leads no atendimento."
      />

      {/* Filtro de período */}
      <div className="card-section flex flex-col gap-2 p-3 lg:flex-row lg:items-center lg:justify-between rise rise-1">
        {hasCustomPeriod ? (
          <Link href="/origem-leads" className="focus-ring px-3 py-2 text-micro font-medium text-brand-ink">
            Limpar período personalizado
          </Link>
        ) : (
          <Suspense fallback={null}>
            <DashboardPeriodFilter />
          </Suspense>
        )}
        <span className="num px-1 text-micro text-fg-subtle whitespace-nowrap">
          {formatDateBr(fromDate)} a {formatDateBr(new Date(toExclusive.getTime() - 1))}
        </span>
      </div>

      {periodWarning && (
        <div className="card-section flex items-center gap-2 border-line-default px-4 py-3 text-micro text-fg-muted" role="status">
          <Info size={14} className="shrink-0 text-st-atencao" />
          <span>{periodWarning}</span>
        </div>
      )}

      {report.leadsTruncated && (
        <div className="card-section flex items-center gap-2 border-line-default px-4 py-3 text-micro text-fg-muted" role="status">
          <Info size={14} className="shrink-0 text-st-atencao" />
          <span>
            Totais parciais. O período tem mais de {formatCount(MAX_LEAD_ORIGIN_LEADS)} leads de anúncio.
            {' '}A página considera os {formatCount(MAX_LEAD_ORIGIN_LEADS)} mais recentes. Selecione um período menor para ver os totais completos.
          </span>
        </div>
      )}

      {/* Cartões de totais */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 rise rise-2">
        <div className="card p-5">
          <div className="mb-4 flex items-center justify-between">
            <p className="text-label uppercase text-fg-subtle">Leads de anúncio</p>
            <Users size={15} className="text-fg-faint" />
          </div>
          <p className="num text-metric text-fg">{formatCount(report.totals.leads)}</p>
          <p className="mt-2 text-micro text-fg-subtle">
            contatos via Meta Ads no período
          </p>
        </div>

        <div className="card p-5">
          <div className="mb-4 flex items-center justify-between">
            <p className="text-label uppercase text-fg-subtle">Conversando</p>
            <MessageSquare size={15} className="text-st-info" />
          </div>
          <p className="num text-metric text-fg">{formatCount(report.totals.conversando)}</p>
          <p className="mt-2 text-micro text-fg-subtle">
            {formatPercent(report.totals.conversandoRate)} dos leads mandaram 3 ou mais mensagens
          </p>
        </div>

        <div className="card-highlight p-5">
          <div className="mb-4 flex items-center justify-between">
            <p className="text-label uppercase text-fg-subtle">Fechados</p>
            <CheckCircle2 size={15} className="text-brand" />
          </div>
          <p className="num text-metric text-brand-ink">{formatCount(report.totals.fechados)}</p>
          <p className="mt-2 text-micro text-fg-subtle">
            {formatPercent(report.totals.fechadosRate)} de fechamento entre os leads de anúncio
          </p>
        </div>
      </div>

      {/* Explicação curta das colunas */}
      <div className="card-section p-4 rise rise-3">
        <div className="flex items-start gap-2.5">
          <Info size={15} className="mt-0.5 shrink-0 text-fg-subtle" />
          <div className="space-y-1 text-micro text-fg-muted">
            <p className="font-medium text-fg">Como ler este quadro</p>
            <p>
              <strong>Leads</strong> = contatos que chegaram por anúncio da Meta Ads no período.{' '}
              <strong>Conversando</strong> = 3 ou mais mensagens recebidas e vinculadas ao lead. Conversas antigas sem esse vínculo ficam fora da contagem.{' '}
              <strong>Fechados</strong> = leads na etapa Fechado ou, quando a etapa está ausente, convertidos ou com compra aprovada.{' '}
              <strong>Melhor</strong> = anúncio identificado com a maior taxa de conversando entre os que têm {BEST_AD_MIN_LEADS} ou mais leads.
            </p>
            {unidentified && <p>A Meta ainda não confirmou o anúncio destes leads.</p>}
            {bestAd && (
              <p className="pt-1 text-brand-ink">
                O anúncio <strong>{bestAd.adName}</strong> é o destaque do período ({formatPercent(bestAd.conversandoRate)} conversando em {formatCount(bestAd.leads)} leads).
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Tabela agrupada Campanha > Conjunto > Anúncio */}
      <div className="card-section overflow-hidden rise rise-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-5 py-4">
          <div>
            <h2 className="text-h2 text-fg">Campanha &gt; Conjunto &gt; Anúncio</h2>
            <p className="mt-0.5 text-micro text-fg-subtle">
              Anúncios identificados ordenados por fechados, depois conversando e volume de leads
            </p>
          </div>
          <div className="flex items-center gap-2 text-micro text-fg-subtle">
            <span className="num">
              {formatCount(report.campaigns.length)}{' '}
              {report.campaigns.length === 1 ? 'campanha' : 'campanhas'} ·{' '}
              {formatCount(report.ads.length)}{' '}
              {report.ads.length === 1 ? 'anúncio' : 'anúncios'}
            </span>
            {report.truncated && (
              <span className="badge border-line-default bg-surface-inset text-fg-muted">
                A consulta à Meta prioriza os {MAX_LEAD_ORIGIN_ADS} anúncios com mais leads.
              </span>
            )}
          </div>
        </div>

        {report.totals.leads === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-inset text-fg-faint">
              <Megaphone size={20} />
            </div>
            <p className="text-body font-medium text-fg">
              Nenhum lead de anúncio da Meta Ads neste período
            </p>
            <p className="max-w-md text-micro text-fg-subtle">
              Os leads de anúncios da Meta Ads aparecem aqui. A página agrupa os anúncios confirmados por campanha e conjunto. Tente ampliar o período se já houve campanhas anteriores.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-line-default">
                  <th scope="col" className={TH}>Campanha / Conjunto / Anúncio</th>
                  <th scope="col" className={TH_NUM}>Leads</th>
                  <th scope="col" className={TH_NUM}>Conversando</th>
                  <th scope="col" className={TH_NUM}>Taxa de conversa</th>
                  <th scope="col" className={TH_NUM}>Fechados</th>
                  <th scope="col" className={TH_NUM}>Taxa de fechamento</th>
                </tr>
              </thead>
              <tbody>
                {report.campaigns.map((campaign) => (
                  <Fragment key={campaign.key}>
                    {/* Nível 1: Campanha */}
                    <tr className="h-12 border-b border-line-subtle bg-surface-inset/70">
                      <td className="max-w-[380px] px-5 py-2.5">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="badge shrink-0 border-line-default bg-surface-raised text-fg-muted">
                            Campanha
                          </span>
                          <span
                            className="truncate text-body font-semibold text-fg"
                            title={`${campaign.campaignName} (ID: ${campaign.campaignId})`}
                          >
                            {campaign.campaignName}
                          </span>
                        </div>
                      </td>
                      <td className="num px-5 text-right text-body font-semibold text-fg">
                        {formatCount(campaign.leads)}
                      </td>
                      <td className="num px-5 text-right text-body font-semibold text-fg">
                        {formatCount(campaign.conversando)}
                      </td>
                      <td className="num px-5 text-right text-micro font-semibold text-fg-muted whitespace-nowrap">
                        {formatPercent(campaign.conversandoRate)}
                      </td>
                      <td className="num px-5 text-right text-body font-semibold text-brand-ink">
                        {formatCount(campaign.fechados)}
                      </td>
                      <td className="num px-5 text-right text-micro font-semibold text-brand-ink whitespace-nowrap">
                        {formatPercent(campaign.fechadosRate)}
                      </td>
                    </tr>

                    {/* Nível 2: Conjunto */}
                    {campaign.adsets.map((adset) => (
                      <Fragment key={adset.key}>
                        <tr className="h-11 border-b border-line-subtle bg-surface-panel/60">
                          <td className="max-w-[380px] py-2 pl-9 pr-5">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="badge shrink-0 border-line-subtle bg-surface-inset text-fg-subtle">
                                Conjunto
                              </span>
                              <span
                                className="truncate text-body font-medium text-fg-muted"
                                title={`${adset.adsetName} (ID: ${adset.adsetId})`}
                              >
                                {adset.adsetName}
                              </span>
                            </div>
                          </td>
                          <td className="num px-5 text-right text-body font-medium text-fg-muted">
                            {formatCount(adset.leads)}
                          </td>
                          <td className="num px-5 text-right text-body font-medium text-fg-muted">
                            {formatCount(adset.conversando)}
                          </td>
                          <td className="num px-5 text-right text-micro text-fg-subtle whitespace-nowrap">
                            {formatPercent(adset.conversandoRate)}
                          </td>
                          <td className="num px-5 text-right text-body font-medium text-fg">
                            {formatCount(adset.fechados)}
                          </td>
                          <td className="num px-5 text-right text-micro text-fg-subtle whitespace-nowrap">
                            {formatPercent(adset.fechadosRate)}
                          </td>
                        </tr>

                        {/* Nível 3: Anúncio */}
                        {adset.ads.map((ad) => {
                          const convPct = Math.min(100, Math.max(0, ad.conversandoRate * 100))
                          return (
                            <tr
                              key={ad.key}
                              className={`h-12 border-b border-line-subtle tr-hover ${
                                ad.isBest ? 'bg-brand-glow/70' : ''
                              }`}
                            >
                              <td
                                className={`max-w-[380px] py-2.5 pl-14 pr-5 ${
                                  ad.isBest ? 'border-l-2 border-l-brand' : ''
                                }`}
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <span
                                    className="truncate text-body text-fg"
                                    title={`${ad.adName} (ID: ${ad.adId})`}
                                  >
                                    {ad.adName}
                                  </span>
                                  {ad.isBest && (
                                    <span className="badge shrink-0 gap-1 border-brand-solid/30 bg-brand-glow text-brand-ink">
                                      <Sparkles size={11} />
                                      Melhor
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="num px-5 text-right text-body text-fg">
                                {formatCount(ad.leads)}
                              </td>
                              <td className="num px-5 text-right text-body text-fg">
                                {formatCount(ad.conversando)}
                              </td>
                              <td className="px-5">
                                <div className="flex items-center justify-end gap-2">
                                  <div className="progress-bar hidden w-16 sm:block">
                                    <div
                                      className="progress-fill"
                                      style={{
                                        width: `${convPct}%`,
                                        background: ad.isBest ? 'var(--brand)' : 'var(--st-info)',
                                      }}
                                    />
                                  </div>
                                  <span
                                    className={`num whitespace-nowrap text-micro ${
                                      ad.isBest ? 'font-semibold text-brand-ink' : 'text-fg-muted'
                                    }`}
                                  >
                                    {formatPercent(ad.conversandoRate)}
                                  </span>
                                </div>
                              </td>
                              <td className="num px-5 text-right text-body text-brand-ink">
                                {formatCount(ad.fechados)}
                              </td>
                              <td className="num px-5 text-right text-micro text-fg-subtle whitespace-nowrap">
                                {formatPercent(ad.fechadosRate)}
                              </td>
                            </tr>
                          )
                        })}
                      </Fragment>
                    ))}
                  </Fragment>
                ))}
                {unidentified && (
                  <tr className="h-12 border-b border-line-subtle">
                    <th scope="row" className="px-5 py-2.5 text-left text-body font-medium text-fg">
                      {UNIDENTIFIED_AD_LABEL}
                    </th>
                    <td className="num px-5 text-right text-body text-fg">{formatCount(unidentified.leads)}</td>
                    <td className="num px-5 text-right text-body text-fg">{formatCount(unidentified.conversando)}</td>
                    <td className="num px-5 text-right text-micro text-fg-muted whitespace-nowrap">{formatPercent(unidentified.conversandoRate)}</td>
                    <td className="num px-5 text-right text-body text-brand-ink">{formatCount(unidentified.fechados)}</td>
                    <td className="num px-5 text-right text-micro text-fg-subtle whitespace-nowrap">{formatPercent(unidentified.fechadosRate)}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
