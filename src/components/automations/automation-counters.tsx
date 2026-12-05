'use client'

import type { AutomationStatus } from '@/lib/automations/catalog'
import type { AutomationCounterDto } from '@/lib/automations/history-types'
import { cn } from '@/lib/utils'
import { GRUPO_ESTILO } from './history-style'

export type CountersLoadState = 'carregando' | 'ok' | 'erro'

export interface AutomationCountersProps {
  estado: CountersLoadState
  contador: AutomationCounterDto | null
  dias: number
  status: AutomationStatus
}

export function AutomationCounters({
  estado,
  contador,
  dias,
  status,
}: AutomationCountersProps) {
  if (status === 'rascunho') return null

  if (estado === 'carregando') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="pt-2.5 border-t border-line-subtle/60 space-y-1.5"
      >
        <span className="sr-only">Carregando números</span>
        <div className="h-3 w-24 rounded bg-surface-inset animate-pulse" aria-hidden="true" />
        <div className="h-4 w-full rounded bg-surface-inset animate-pulse" aria-hidden="true" />
      </div>
    )
  }

  if (estado === 'erro') {
    return (
      <p className="pt-2.5 border-t border-line-subtle/60 text-micro text-fg-muted">
        Números indisponíveis agora.
      </p>
    )
  }

  const agendadas = contador?.agendadas ?? 0
  const enviadas = contador?.enviadas ?? 0
  const canceladas = contador?.canceladas ?? 0
  const canceladasPagou = contador?.canceladasPagou ?? 0
  const bloqueadas = contador?.bloqueadas ?? 0
  const falhas = contador?.falhas ?? 0
  const inscricoesAtivas = contador?.inscricoesAtivas ?? 0

  const totalEnvios = agendadas + enviadas + canceladas + bloqueadas + falhas

  if (totalEnvios === 0) {
    return (
      <div className="pt-2.5 border-t border-line-subtle/60 flex flex-wrap items-center gap-x-2 gap-y-1 text-micro text-fg-muted">
        <span>Sem envios nos últimos {dias} dias.</span>
        {inscricoesAtivas > 0 ? (
          <span className="inline-flex items-center rounded-full border border-line-subtle bg-surface-inset px-2 py-0.5 text-fg font-medium">
            {inscricoesAtivas === 1
              ? '1 inscrição ativa'
              : `${inscricoesAtivas} inscrições ativas`}
          </span>
        ) : null}
      </div>
    )
  }

  return (
    <div className="pt-2.5 border-t border-line-subtle/60 space-y-1.5">
      <p className="text-micro text-fg-subtle">Últimos {dias} dias</p>
      <dl className="flex flex-wrap gap-1.5">
        {agendadas > 0 ? (
          <div
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium',
              GRUPO_ESTILO.agendada.pill,
            )}
          >
            <dt>{GRUPO_ESTILO.agendada.rotulo}</dt>
            <dd className="font-semibold tabular-nums">{agendadas}</dd>
          </div>
        ) : null}

        {enviadas > 0 ? (
          <div
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium',
              GRUPO_ESTILO.enviada.pill,
            )}
          >
            <dt>{GRUPO_ESTILO.enviada.rotulo}</dt>
            <dd className="font-semibold tabular-nums">{enviadas}</dd>
          </div>
        ) : null}

        {canceladas > 0 ? (
          <div
            className={cn(
              'inline-flex flex-wrap items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium',
              GRUPO_ESTILO.cancelada.pill,
            )}
          >
            <dt>{GRUPO_ESTILO.cancelada.rotulo}</dt>
            <dd className="font-semibold tabular-nums">{canceladas}</dd>
            {canceladasPagou > 0 ? (
              <dd className="text-[11px] text-fg-muted">({canceladasPagou} porque pagou)</dd>
            ) : null}
          </div>
        ) : null}

        {bloqueadas > 0 ? (
          <div
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium',
              GRUPO_ESTILO.bloqueada.pill,
            )}
          >
            <dt>{GRUPO_ESTILO.bloqueada.rotulo}</dt>
            <dd className="font-semibold tabular-nums">{bloqueadas}</dd>
          </div>
        ) : null}

        {falhas > 0 ? (
          <div
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium',
              GRUPO_ESTILO.falha.pill,
            )}
          >
            <dt>{GRUPO_ESTILO.falha.rotulo}</dt>
            <dd className="font-semibold tabular-nums">{falhas}</dd>
          </div>
        ) : null}

        {inscricoesAtivas > 0 ? (
          <div className="inline-flex items-center gap-1 rounded-full border border-line-subtle bg-surface-inset px-2 py-0.5 text-micro font-medium text-fg">
            <dt>Inscrições ativas</dt>
            <dd className="font-semibold tabular-nums">{inscricoesAtivas}</dd>
          </div>
        ) : null}
      </dl>
    </div>
  )
}
