'use client'

import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ExternalLink, History, Loader2, Megaphone, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  formatTimelineDate,
  safeMetaMediaUrl,
  type LeadOriginCreativeMedia,
  type LeadOriginDetails,
  type LeadTimelineKind,
} from '@/lib/lead-origin-details'

const LOAD_ERROR = 'Não foi possível carregar a origem do lead.'

/** Confere o formato mínimo que LeadOriginView e o selo do chat leem. */
export function isLeadOriginDetails(value: unknown): value is LeadOriginDetails {
  if (!value || typeof value !== 'object') return false
  const d = value as Record<string, unknown>
  const origin = d.origin as Record<string, unknown> | null | undefined
  if (!origin || typeof origin !== 'object') return false
  if (typeof origin.kind !== 'string' || typeof origin.title !== 'string' || typeof origin.paid !== 'boolean') return false
  if (!Array.isArray(origin.rows) || !Array.isArray(origin.notes) || !Array.isArray(d.timeline)) return false
  if (origin.confirmedAdName !== null && origin.confirmedAdName !== undefined && typeof origin.confirmedAdName !== 'string') return false
  if (origin.creativeMedia !== null && origin.creativeMedia !== undefined) {
    if (typeof origin.creativeMedia !== 'object') return false
    const cm = origin.creativeMedia as Record<string, unknown>
    if (cm.mediaType !== null && cm.mediaType !== 'image' && cm.mediaType !== 'video') return false
    if (typeof cm.thumbnailUrl !== 'string' || !safeMetaMediaUrl(cm.thumbnailUrl)) return false
  }
  const rowsOk = origin.rows.every(r => r && typeof r === 'object' && typeof (r as Record<string, unknown>).label === 'string' && typeof (r as Record<string, unknown>).value === 'string')
  const timelineOk = d.timeline.every(t => {
    if (!t || typeof t !== 'object') return false
    const item = t as Record<string, unknown>
    if (typeof item.title !== 'string' || typeof item.at !== 'string') return false
    if (item.answers !== undefined) {
      if (!Array.isArray(item.answers)) return false
      const answersOk = item.answers.every(
        a => a && typeof a === 'object' && typeof (a as Record<string, unknown>).label === 'string' && typeof (a as Record<string, unknown>).value === 'string',
      )
      if (!answersOk) return false
    }
    return true
  })
  return rowsOk && timelineOk && origin.notes.every(n => typeof n === 'string')
}

/**
 * Busca /api/inbox/[leadId]/origin. Nunca lança: erro de rede ou HTTP vira
 * `error` (falha silenciosa para o selo do chat, mensagem só no painel).
 */
export async function fetchLeadOrigin(leadId: number, fetchImpl: typeof fetch = fetch): Promise<{ details: LeadOriginDetails | null; error: string | null }> {
  try {
    const response = await fetchImpl(`/api/inbox/${leadId}/origin`, { cache: 'no-store' })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) return { details: null, error: typeof data?.error === 'string' ? data.error : LOAD_ERROR }
    // 200 fora do contrato (proxy/CDN devolvendo outro JSON) não pode
    // derrubar o chat: só aceita o formato que a tela usa.
    if (!isLeadOriginDetails(data?.details)) return { details: null, error: LOAD_ERROR }
    return { details: data.details, error: null }
  } catch {
    return { details: null, error: LOAD_ERROR }
  }
}

/**
 * Origem do lead, buscada UMA vez por conversa aberta (ChatWindow chama ao
 * abrir) e de novo só quando refreshKey muda (origem editada e gravada, aba
 * Detalhes aberta, nova mensagem recebida do contato) ou no "Tentar de novo". O mesmo resultado alimenta o selo "Anúncio:" do topo e o
 * bloco da aba Detalhes: um fetch só. Durante a rebusca mantém o resultado
 * anterior do mesmo lead (o selo não pisca e o Histórico aberto não fecha).
 */
export function useLeadOrigin(leadId: number, refreshKey: string | number = '') {
  const [attempt, setAttempt] = useState(0)
  const requestKey = `${leadId}:${refreshKey}:${attempt}`
  const [result, setResult] = useState<{ key: string; details: LeadOriginDetails | null; error: string | null } | null>(null)

  // setState só roda depois do await (nunca no corpo do effect) e a resposta
  // de um lead anterior é descartada pela flag de cancelamento.
  useEffect(() => {
    let cancelled = false
    const key = `${leadId}:${refreshKey}:${attempt}`
    void fetchLeadOrigin(leadId).then(res => {
      if (!cancelled) setResult({ key, ...res })
    })
    return () => { cancelled = true }
  }, [leadId, refreshKey, attempt])

  const retry = useCallback(() => setAttempt(n => n + 1), [])
  const current = result?.key === requestKey ? result : null
  const stale = !current && result?.key.startsWith(`${leadId}:`) ? result.details : null
  return { details: current?.details ?? stale, loading: !current, error: current?.error ?? null, retry }
}

/** Versão autônoma (busca sozinha). O ChatWindow usa useLeadOrigin + LeadOriginView para não buscar duas vezes. */
export function LeadOrigin({ leadId, refreshKey = '' }: { leadId: number; refreshKey?: string | number }) {
  const origin = useLeadOrigin(leadId, refreshKey)
  return <LeadOriginView details={origin.details} loading={origin.loading} error={origin.error} onRetry={origin.retry} />
}

const KIND_DOT: Record<LeadTimelineKind, string> = {
  entrada: 'bg-brand-solid',
  anuncio: 'bg-amber-500',
  formulario: 'bg-amber-500',
  mensagem: 'bg-sky-500',
  etapa: 'bg-violet-500',
  tag: 'bg-fg-faint',
  bot: 'bg-rose-500',
  atendimento: 'bg-emerald-500',
  conversao: 'bg-emerald-600',
  integracao: 'bg-fg-faint',
  outro: 'bg-fg-faint',
}

export function CreativeMediaPreview({ media }: { media: LeadOriginCreativeMedia }) {
  const safeUrl = safeMetaMediaUrl(media.thumbnailUrl)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  if (!safeUrl) return null
  if (failedUrl === safeUrl) {
    return (
      <p data-testid="lead-creative-media-fallback" className="rounded-lg border border-line-subtle bg-surface-panel px-2.5 py-2 text-[10px] text-fg-muted">
        Miniatura expirada na Meta; use o link do Gerenciador ou do post.
      </p>
    )
  }
  return (
    <div data-testid="lead-creative-media" className="space-y-1">
      <div className="relative overflow-hidden rounded-lg border border-line-subtle bg-surface-panel">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={safeUrl}
          alt={media.mediaType === 'video' ? 'Miniatura do vídeo do anúncio' : 'Imagem do criativo do anúncio'}
          referrerPolicy="no-referrer"
          loading="lazy"
          onError={() => setFailedUrl(safeUrl)}
          className="max-h-44 w-full object-cover"
        />
        {media.mediaType === 'video' && (
          <span className="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-white">
            Vídeo
          </span>
        )}
      </div>
    </div>
  )
}

export function LeadOriginView({
  details,
  loading = false,
  error = null,
  onRetry,
}: {
  details: LeadOriginDetails | null
  loading?: boolean
  error?: string | null
  onRetry?: () => void
}) {
  return (
    <div className="space-y-4" data-testid="lead-origin">
      <div className="space-y-2">
        <h4 className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-fg-subtle">
          <Megaphone size={13} /> Origem do lead
          {loading && details && (
            <span data-testid="lead-origin-refreshing" className="ml-1 inline-flex items-center gap-1 font-normal normal-case tracking-normal text-fg-faint">
              <Loader2 size={11} className="animate-spin" /> atualizando...
            </span>
          )}
        </h4>
        {loading && !details && (
          <div className="flex items-center gap-2 rounded-xl border border-line-subtle bg-surface-inset p-3 text-micro text-fg-muted">
            <Loader2 size={12} className="animate-spin" /> Carregando origem...
          </div>
        )}
        {error && (
          <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-fg space-y-1">
            <p>{error}</p>
            {onRetry && (
              <button type="button" onClick={onRetry} className="inline-flex items-center gap-1 text-brand-ink underline">
                <RefreshCw size={11} /> Tentar de novo
              </button>
            )}
          </div>
        )}
        {details && (
          <div className="rounded-xl border border-line-subtle bg-surface-inset p-3 space-y-2 text-micro">
            <div className="flex items-start justify-between gap-2">
              <span className={cn('font-semibold', details.origin.kind === 'unconfirmed_ad' ? 'text-amber-700 dark:text-amber-300' : 'text-fg')} data-testid="lead-origin-title">{details.origin.title}</span>
              {details.origin.paid && (
                <span className="shrink-0 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-bold text-amber-600 dark:text-amber-400">Pago</span>
              )}
            </div>
            {details.origin.creativeMedia && <CreativeMediaPreview media={details.origin.creativeMedia} />}
            {details.origin.rows.map(row => (
              <div key={row.key} data-row={row.key}>
                <span className="text-fg-faint block uppercase text-[9px]">{row.label}:</span>
                {row.href ? (
                  <a href={row.href} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex max-w-full items-center gap-1 break-all text-brand-ink hover:underline">
                    <span>{row.value}</span>
                    <ExternalLink size={10} className="shrink-0" />
                  </a>
                ) : (
                  <span className="text-fg font-semibold break-words">{row.value}</span>
                )}
                {row.hint && <span className="block text-[10px] text-fg-faint">{row.hint}</span>}
              </div>
            ))}
            {details.origin.notes.map(note => (
              <p key={note} className="text-[10px] text-fg-muted">{note}</p>
            ))}
          </div>
        )}
      </div>

      {details && (
        // Recolhido por padrão: o histórico não empurra Tags, Consultas e CRM & Venda.
        <details className="group space-y-2" data-testid="lead-history">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-fg-subtle">
            <History size={13} /> Histórico
            <span className="font-normal normal-case tracking-normal text-fg-faint">({details.timeline.length}{details.timelineTruncated ? '+' : ''} {details.timeline.length === 1 ? 'evento' : 'eventos'})</span>
            <ChevronDown size={13} className="ml-auto transition-transform group-open:rotate-180" />
          </summary>
          {details.timeline.length === 0 ? (
            <p className="rounded-xl border border-line-subtle bg-surface-inset p-3 text-micro text-fg-muted">Nenhum evento registrado para este lead.</p>
          ) : (
            <ol className="rounded-xl border border-line-subtle bg-surface-inset p-3 space-y-2.5" data-testid="lead-timeline">
              {details.timeline.map(item => (
                <li key={item.key} className="flex gap-2 text-micro" data-kind={item.kind}>
                  <span className={cn('mt-1 h-2 w-2 shrink-0 rounded-full', KIND_DOT[item.kind] ?? 'bg-fg-faint')} aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-fg font-semibold break-words">{item.title}</p>
                    {item.detail && <p className="text-fg-muted break-words">{item.detail}</p>}
                    {item.answers && item.answers.length > 0 && (
                      <dl className="mt-1.5 space-y-1 rounded-lg border border-line-subtle bg-surface-panel px-2.5 py-2" data-testid="lead-form-answers">
                        {item.answers.map((answer, idx) => (
                          <div key={`${answer.label}-${idx}`} className="text-[11px] leading-snug">
                            <dt className="text-[10px] font-semibold uppercase tracking-wide text-fg-faint break-words">{answer.label}</dt>
                            <dd className="text-fg break-words">{answer.value}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    <p className="text-[10px] text-fg-faint">{formatTimelineDate(item.at)}</p>
                  </div>
                </li>
              ))}
              {details.timelineTruncated && <li className="text-[10px] text-fg-faint" data-testid="lead-timeline-truncated">Há mais eventos antigos que não aparecem aqui; mostrando os mais recentes.</li>}
            </ol>
          )}
        </details>
      )}
    </div>
  )
}
