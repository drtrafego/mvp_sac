'use client'

import { useId } from 'react'
import { RefreshCw } from 'lucide-react'
import {
  HISTORY_PERIODOS,
  HISTORY_PERIODO_ROTULOS,
  HISTORY_SITUACOES,
  type AutomationHistorySummaryDto,
  type HistoryPeriodo,
  type HistorySituacao,
} from '@/lib/automations/history-types'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export const SITUACAO_FILTER_LABELS: Record<HistorySituacao, string> = {
  todas: 'Todas',
  agendada: 'Agendadas',
  enviada: 'Enviadas',
  cancelada: 'Canceladas',
  bloqueada: 'Bloqueadas',
  falha: 'Falhas',
}

export function getSituacaoFilterCount(
  situacao: HistorySituacao,
  resumo: AutomationHistorySummaryDto | null,
): number | null {
  if (!resumo) return null
  switch (situacao) {
    case 'todas':
      return resumo.total
    case 'agendada':
      return resumo.agendadas
    case 'enviada':
      return resumo.enviadas
    case 'cancelada':
      return resumo.canceladas
    case 'bloqueada':
      return resumo.bloqueadas
    case 'falha':
      return resumo.falhas
  }
}

export interface HistoryFiltersProps {
  situacao: HistorySituacao
  periodo: HistoryPeriodo
  resumo: AutomationHistorySummaryDto | null
  desabilitado: boolean
  onSituacao: (situacao: HistorySituacao) => void
  onPeriodo: (periodo: HistoryPeriodo) => void
  onAtualizar: () => void
  atualizando: boolean
}

export function HistoryFilters({
  situacao,
  periodo,
  resumo,
  desabilitado,
  onSituacao,
  onPeriodo,
  onAtualizar,
  atualizando,
}: HistoryFiltersProps) {
  const periodSelectId = useId()

  return (
    <section
      aria-label="Filtros do histórico"
      className="flex flex-col gap-3 rounded-2xl border border-line-subtle bg-surface-raised p-4"
    >
      <div
        role="group"
        aria-label="Filtrar por situação"
        className="flex flex-wrap items-center gap-2"
      >
        {HISTORY_SITUACOES.map(value => {
          const active = situacao === value
          const count = getSituacaoFilterCount(value, resumo)

          return (
            <button
              key={value}
              type="button"
              aria-pressed={active}
              disabled={desabilitado}
              onClick={() => onSituacao(value)}
              className={cn(
                'focus-ring inline-flex items-center justify-center gap-1.5 h-11 md:h-9 px-3 rounded-[var(--r-md)] border text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer',
                active
                  ? 'bg-brand-solid text-on-accent border-brand-solid'
                  : 'bg-surface-raised text-fg-muted hover:text-fg border-line-subtle',
              )}
            >
              <span>{SITUACAO_FILTER_LABELS[value]}</span>
              {count !== null ? (
                <span
                  className={cn(
                    'text-micro tabular-nums',
                    active ? 'text-on-accent/90' : 'text-fg-subtle',
                  )}
                >
                  {count}
                </span>
              ) : null}
            </button>
          )
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-line-subtle/60">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={periodSelectId} className="text-micro font-medium text-fg-muted">
            Período
          </label>
          <select
            id={periodSelectId}
            value={periodo}
            disabled={desabilitado}
            onChange={event => onPeriodo(event.target.value as HistoryPeriodo)}
            className="focus-ring h-11 md:h-9 rounded-[var(--r-md)] border border-line-subtle bg-surface-inset px-3 text-sm text-fg disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {HISTORY_PERIODOS.map(value => (
              <option key={value} value={value}>
                {HISTORY_PERIODO_ROTULOS[value]}
              </option>
            ))}
          </select>
        </div>

        <Button
          type="button"
          variant="outline"
          disabled={desabilitado}
          onClick={onAtualizar}
          className="focus-ring h-11 md:h-9 cursor-pointer"
        >
          <RefreshCw
            size={14}
            className={cn(atualizando ? 'animate-spin' : undefined)}
            aria-hidden="true"
          />
          <span>Atualizar</span>
        </Button>
      </div>
    </section>
  )
}
