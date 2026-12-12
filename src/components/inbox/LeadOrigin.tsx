'use client'

import { useEffect, useState } from 'react'
import { ChevronDown, ExternalLink, History, Loader2, Megaphone, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import { formatTimelineDate, type LeadOriginDetails, type LeadTimelineKind } from '@/lib/lead-origin-details'

/**
 * Bloco "ORIGEM DO LEAD" e "Histórico" da aba Detalhes (12/12/2026). Mesmo
 * padrão do LeadTags: busca os próprios dados em /api/inbox/[leadId]/origin
 * quando a aba abre, para não pesar o carregamento da conversa.
 */
export function LeadOrigin({ leadId, refreshKey = '' }: { leadId: number; refreshKey?: string | number }) {
  const [attempt, setAttempt] = useState(0)
  const requestKey = `${leadId}:${refreshKey}:${attempt}`
  const [result, setResult] = useState<{ key: string; details: LeadOriginDetails | null; error: string | null } | null>(null)

  // setState só roda depois do await (nunca no corpo do effect) e a resposta
  // de uma aba/lead anterior é descartada pela flag de cancelamento.
  useEffect(() => {
    let cancelled = false
    const key = `${leadId}:${refreshKey}:${attempt}`
    fetch(`/api/inbox/${leadId}/origin`, { cache: 'no-store' })
      .then(async response => {
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : 'Não foi possível carregar a origem do lead.')
        if (!cancelled) setResult({ key, details: data.details ?? null, error: null })
      })
      .catch(err => {
        if (!cancelled) setResult({ key, details: null, error: err instanceof Error ? err.message : 'Não foi possível carregar a origem do lead.' })
      })
    return () => { cancelled = true }
  }, [leadId, refreshKey, attempt])

  const current = result?.key === requestKey ? result : null
  // Durante a rebusca (origem editada) mantém o que já estava na tela, do
  // mesmo lead, em vez de desmontar o bloco e fechar o Histórico aberto.
  const stale = !current && result?.key.startsWith(`${leadId}:`) ? result.details : null
  return (
    <LeadOriginView
      details={current?.details ?? stale}
      loading={!current}
      error={current?.error ?? null}
      onRetry={() => setAttempt(n => n + 1)}
    />
  )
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
