'use client'

import type { KeyboardEvent } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  BadgeCheck,
  Flag,
  Layers,
  MessageSquare,
  ShieldCheck,
  Zap,
} from 'lucide-react'
import { cn } from '@/lib/utils'

export type FlowBlockKind = 'gatilho' | 'regras' | 'modelo' | 'texto' | 'verificar' | 'fim'

const BLOCK_VISUAL: Record<
  FlowBlockKind,
  {
    icon: typeof Zap
    iconBoxClass: string
    kindLabel: string
  }
> = {
  gatilho: {
    icon: Zap,
    iconBoxClass: 'bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/20',
    kindLabel: 'Gatilho',
  },
  regras: {
    icon: ShieldCheck,
    iconBoxClass: 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20',
    kindLabel: 'Regras de envio',
  },
  modelo: {
    icon: Layers,
    iconBoxClass: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20',
    kindLabel: 'Modelo aprovado',
  },
  texto: {
    icon: MessageSquare,
    iconBoxClass: 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border-cyan-500/20',
    kindLabel: 'Texto livre',
  },
  verificar: {
    icon: BadgeCheck,
    iconBoxClass: 'bg-teal-500/10 text-teal-700 dark:text-teal-400 border-teal-500/20',
    kindLabel: 'Verificar compra',
  },
  fim: {
    icon: Flag,
    iconBoxClass: 'bg-surface-inset text-fg-subtle border-line-subtle',
    kindLabel: 'Fim',
  },
}

export interface FlowBlockProps {
  tipo: FlowBlockKind
  titulo: string
  resumo: string
  ariaLabel?: string
  problemas: { erros: number; avisos: number }
  selecionado: boolean
  inativo?: boolean
  onSelect: () => void
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void
  onFocus?: () => void
  tabIndex: number
  refCallback?: (element: HTMLButtonElement | null) => void
}

export function FlowBlock({
  tipo,
  titulo,
  resumo,
  ariaLabel,
  problemas,
  selecionado,
  inativo = false,
  onSelect,
  onKeyDown,
  onFocus,
  tabIndex,
  refCallback,
}: FlowBlockProps) {
  const visual = BLOCK_VISUAL[tipo]
  const Icon = visual.icon
  const hasErrors = problemas.erros > 0
  const hasWarnings = problemas.avisos > 0

  return (
    <button
      ref={refCallback}
      type="button"
      tabIndex={tabIndex}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      aria-label={ariaLabel || `${titulo}: ${resumo}`}
      aria-pressed={selecionado}
      className={cn(
        'nodrag nopan focus-ring group w-full min-h-[44px] rounded-2xl border bg-surface-raised p-4 text-left transition-all cursor-pointer shadow-xs',
        hasErrors
          ? 'border-rose-500/50 hover:border-rose-400/70'
          : 'border-line-subtle hover:border-line-strong',
        selecionado && 'ring-2 ring-cyan-400/60 border-cyan-400/60',
        inativo && 'opacity-60',
      )}
    >
      <div className="flex items-start gap-3">
        <div
          className={cn(
            'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border',
            visual.iconBoxClass,
          )}
          aria-hidden="true"
        >
          <Icon size={18} />
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-start justify-between gap-2">
            <span className="text-body font-semibold text-fg leading-snug truncate">
              {titulo}
            </span>

            <div className="flex flex-wrap items-center justify-end gap-1 shrink-0">
              {inativo ? (
                <span className="inline-flex items-center rounded-full border border-line-subtle bg-surface-inset px-2 py-0.5 text-[10px] font-semibold text-fg-subtle">
                  Desligada
                </span>
              ) : null}

              {hasErrors ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                  <AlertCircle size={11} className="shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
                  <span>{problemas.erros} a resolver</span>
                </span>
              ) : hasWarnings ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                  <AlertTriangle size={11} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  <span>
                    {problemas.avisos === 1 ? '1 aviso' : `${problemas.avisos} avisos`}
                  </span>
                </span>
              ) : null}
            </div>
          </div>

          <p className="text-micro text-fg-muted line-clamp-2 leading-relaxed">{resumo}</p>
        </div>
      </div>
    </button>
  )
}
