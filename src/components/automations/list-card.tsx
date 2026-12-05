'use client'

import Link from 'next/link'
import { AlertTriangle, Clock, Edit2, Eye, MessageSquare, Trash2 } from 'lucide-react'
import { getPlatformLabel, type AutomationStatus } from '@/lib/automations/catalog'
import type { AutomationCounterDto } from '@/lib/automations/history-types'
import { cn } from '@/lib/utils'
import { AutomationCounters, type CountersLoadState } from './automation-counters'
import type { AutomationListItemDto } from './types'

const STATUS_STYLE: Record<
  AutomationStatus,
  { label: string; className: string }
> = {
  rascunho: {
    label: 'Rascunho',
    className: 'bg-surface-inset text-fg-subtle border-line-subtle',
  },
  ativa: {
    label: 'Ativa',
    className: 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-200 border-emerald-500/20',
  },
  pausada: {
    label: 'Pausada',
    className: 'bg-amber-500/10 text-amber-800 dark:text-amber-200 border-amber-500/20',
  },
  arquivada: {
    label: 'Arquivada',
    className: 'bg-surface-inset text-fg-muted border-line-subtle opacity-80',
  },
}

function formatUpdatedAt(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  })
}

function formatProductsSummary(produtos: readonly { id: number; nome: string }[]): string {
  if (produtos.length === 0) return 'Todos os produtos'
  if (produtos.length === 1) return produtos[0].nome
  if (produtos.length === 2) return `${produtos[0].nome} e ${produtos[1].nome}`
  return `${produtos[0].nome}, ${produtos[1].nome} e +${produtos.length - 2}`
}

export interface AutomationListCardProps {
  automacao: AutomationListItemDto
  onArchive: (automacao: AutomationListItemDto) => void
  busy?: boolean
  contadores?: AutomationCounterDto | null
  contadoresEstado?: CountersLoadState
  contadoresDias?: number
}

export function AutomationListCard({
  automacao,
  onArchive,
  busy = false,
  contadores,
  contadoresEstado,
  contadoresDias,
}: AutomationListCardProps) {
  const statusInfo = STATUS_STYLE[automacao.status] ?? STATUS_STYLE.rascunho
  const platformLabel = getPlatformLabel(automacao.plataforma)
  const productsSummary = formatProductsSummary(automacao.produtos)
  const isArchived = automacao.status === 'arquivada'
  const canArchive = automacao.status === 'rascunho'

  const messagesCountLabel =
    automacao.etapas === 0
      ? 'Nenhuma mensagem ainda'
      : automacao.etapas === 1
        ? '1 mensagem'
        : `${automacao.etapas} mensagens`

  return (
    <article
      className={cn(
        'card bg-surface-raised border p-5 rounded-2xl flex flex-col justify-between gap-4 transition-all',
        isArchived ? 'border-line-subtle/50 opacity-85' : 'border-line-subtle',
      )}
    >
      <div className="space-y-3 min-w-0">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  'text-[9px] uppercase font-bold px-2 py-0.5 rounded-full border',
                  statusInfo.className,
                )}
              >
                {statusInfo.label}
              </span>
              <span className="text-[9px] uppercase font-bold px-2 py-0.5 rounded-full bg-violet-500/10 text-violet-700 dark:text-violet-300 border border-violet-500/20">
                {platformLabel}
              </span>
            </div>

            <h3 className="text-h3 text-fg font-bold mt-2 truncate" title={automacao.nome}>
              {automacao.nome}
            </h3>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <Link
              href={`/automacoes/${automacao.id}`}
              aria-label={isArchived ? `Visualizar ${automacao.nome}` : `Editar ${automacao.nome}`}
              title={isArchived ? 'Visualizar automação' : 'Editar automação'}
              className="focus-ring inline-flex items-center justify-center min-h-11 min-w-11 md:min-h-9 md:min-w-9 rounded-xl bg-surface-inset text-fg-muted hover:text-fg hover:bg-surface-base border border-line-subtle transition-colors"
            >
              {isArchived ? <Eye size={15} aria-hidden="true" /> : <Edit2 size={15} aria-hidden="true" />}
            </Link>

            {canArchive && (
              <button
                type="button"
                onClick={() => onArchive(automacao)}
                disabled={busy}
                aria-label={`Arquivar ${automacao.nome}`}
                title="Arquivar automação"
                className="focus-ring inline-flex items-center justify-center min-h-11 min-w-11 md:min-h-9 md:min-w-9 rounded-xl bg-rose-500/10 text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 border border-rose-500/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                <Trash2 size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <p className="text-micro text-fg-muted leading-relaxed">
            <span className="font-semibold text-fg">Quando:</span> {automacao.eventoRotulo} ·{' '}
            {platformLabel} · {productsSummary}
          </p>

          <p className="text-micro text-fg-subtle flex items-center gap-1.5 flex-wrap">
            <MessageSquare size={12} className="shrink-0 text-fg-subtle" aria-hidden="true" />
            <span>{messagesCountLabel}</span>
            {automacao.resumoTempos ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1">
                  <Clock size={11} className="shrink-0" aria-hidden="true" />
                  {automacao.resumoTempos}
                </span>
              </>
            ) : null}
          </p>
        </div>

        {automacao.erros > 0 ? (
          <div className="flex items-center gap-2 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-micro text-rose-700 dark:text-rose-300">
            <AlertTriangle size={14} className="shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
            <span>
              {automacao.erros === 1
                ? '1 ponto a resolver antes de ativar'
                : `${automacao.erros} pontos a resolver antes de ativar`}
            </span>
          </div>
        ) : automacao.avisos > 0 ? (
          <div className="flex items-center gap-2 rounded-xl border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-micro text-amber-700 dark:text-amber-300">
            <AlertTriangle size={14} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <span>
              {automacao.avisos === 1
                ? '1 aviso para revisar'
                : `${automacao.avisos} avisos para revisar`}
            </span>
          </div>
        ) : null}
      </div>

      {contadoresEstado !== undefined ? (
        <AutomationCounters
          estado={contadoresEstado}
          contador={contadores ?? null}
          dias={contadoresDias ?? 7}
          status={automacao.status}
        />
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-3 border-t border-line-subtle text-micro text-fg-subtle">
        <span>Atualizada em {formatUpdatedAt(automacao.atualizadoEm)}</span>
        {contadoresEstado !== undefined && automacao.status !== 'rascunho' ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Link
              href={`/automacoes/${automacao.id}/historico`}
              className="focus-ring inline-flex items-center gap-1 h-11 md:h-auto font-semibold text-fg-muted hover:text-fg transition-colors py-1 px-1.5 rounded-md"
            >
              Ver histórico
            </Link>
            <Link
              href={`/automacoes/${automacao.id}`}
              className="focus-ring inline-flex items-center gap-1 h-11 md:h-auto font-semibold text-fg hover:text-cyan-600 dark:hover:text-cyan-400 transition-colors py-1 px-1.5 -mr-1.5 rounded-md"
            >
              {isArchived ? 'Abrir leitura' : 'Abrir editor'}
            </Link>
          </div>
        ) : (
          <Link
            href={`/automacoes/${automacao.id}`}
            className="focus-ring inline-flex items-center gap-1 font-semibold text-fg hover:text-cyan-600 dark:hover:text-cyan-400 transition-colors py-1 px-1.5 -mr-1.5 rounded-md"
          >
            {isArchived ? 'Abrir leitura' : 'Abrir editor'}
          </Link>
        )}
      </div>
    </article>
  )
}
