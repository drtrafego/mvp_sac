'use client'

import type { KeyboardEvent } from 'react'
import { AlertCircle, Clock } from 'lucide-react'
import { formatDurationPtBr } from '@/lib/automations/mapping'
import { cn } from '@/lib/utils'

export interface WaitPillProps {
  esperarMinutos: number
  minutosDesdeEvento: number
  stepNumber: number
  /** "Mensagem 2" ou "Verificar compra". Sem isso vale "mensagem <stepNumber>". */
  rotulo?: string
  /** "sai" para mensagem, "confere" para Verificar compra. */
  acao?: 'sai' | 'confere'
  problemas: { erros: number; avisos: number }
  selecionado: boolean
  inativo?: boolean
  onSelect: () => void
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void
  onFocus?: () => void
  tabIndex: number
  refCallback?: (element: HTMLButtonElement | null) => void
}

export function WaitPill({
  esperarMinutos,
  minutosDesdeEvento,
  stepNumber,
  rotulo,
  acao = 'sai',
  problemas,
  selecionado,
  inativo = false,
  onSelect,
  onKeyDown,
  onFocus,
  tabIndex,
  refCallback,
}: WaitPillProps) {
  const waitText =
    esperarMinutos === 0
      ? 'Esperar 0 min (imediato)'
      : `Esperar ${formatDurationPtBr(esperarMinutos)}`

  const cumulativeText =
    minutosDesdeEvento === 0
      ? `${acao} logo depois do evento`
      : `${acao} ${formatDurationPtBr(minutosDesdeEvento)} depois do evento`

  const hasErrors = problemas.erros > 0

  return (
    <div
      className={cn(
        'flex flex-col items-center gap-1',
        inativo && 'opacity-60',
      )}
    >
      <button
        ref={refCallback}
        type="button"
        tabIndex={tabIndex}
        onClick={onSelect}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        aria-pressed={selecionado}
        aria-label={`Espera ${rotulo ? `antes de ${rotulo}` : `da mensagem ${stepNumber}`}: ${waitText}, ${cumulativeText}${hasErrors ? ', com erro para corrigir' : ''}`}
        className={cn(
          'nodrag nopan focus-ring inline-flex items-center gap-1.5 rounded-full border px-3.5 py-2 md:py-1.5 min-h-[44px] md:min-h-[30px] text-micro font-medium transition-all cursor-pointer',
          hasErrors
            ? 'border-rose-500/50 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/15'
            : 'border-amber-500/20 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/15',
          selecionado && 'ring-2 ring-cyan-400/60',
        )}
      >
        {hasErrors ? (
          <AlertCircle size={13} className="shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
        ) : (
          <Clock size={13} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        )}
        <span>{waitText}</span>
        {hasErrors ? (
          <span className="ml-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
            · {problemas.erros} a resolver
          </span>
        ) : null}
      </button>

      <span className="text-[10px] text-fg-subtle text-center leading-tight">
        {cumulativeText}
      </span>
    </div>
  )
}
