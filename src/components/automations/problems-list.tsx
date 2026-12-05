'use client'

import { AlertCircle, AlertTriangle, ChevronRight } from 'lucide-react'
import { blockLabel } from '@/lib/automations/flow-steps'
import type { Problema } from '@/lib/automations/validate'
import { cn } from '@/lib/utils'
import type { FlowFocusTarget } from './flow-reducer'

export function isWaitProblem(problema: Problema): boolean {
  return (
    problema.campo === 'esperarMinutos' ||
    problema.codigo === 'PRIMEIRA_ESPERA_CURTA' ||
    problema.codigo === 'ESPERA_CURTA'
  )
}

export function getProblemFocusTarget(problema: Problema): FlowFocusTarget {
  if (problema.bloco === 'gatilho') return 'gatilho'
  if (problema.bloco === 'regras') return 'regras'
  if (isWaitProblem(problema)) return `espera:${problema.bloco}`
  return `mensagem:${problema.bloco}`
}

export function getProblemBlockLabel(
  problema: Problema,
  etapas?: readonly { chave: string; tipo?: 'modelo' | 'texto' | 'verificar_compra' }[],
  // Fatia 12: rótulo dos blocos do quadro que não são etapas (Esperar e Pergunta), por chave.
  rotulos?: ReadonlyMap<string, string>,
): string {
  if (problema.bloco === 'gatilho') return 'Gatilho'
  if (problema.bloco === 'regras') return 'Regras de envio'
  const rotuloDoQuadro = rotulos?.get(problema.bloco)
  if (rotuloDoQuadro) return rotuloDoQuadro

  const stepIndex = etapas?.findIndex(step => step.chave === problema.bloco) ?? -1
  const stepLabel =
    stepIndex >= 0 && etapas
      ? blockLabel(
          etapas.map(step => ({ tipo: step.tipo ?? ('texto' as const) })),
          stepIndex,
        )
      : 'Mensagem'
  return isWaitProblem(problema) ? `Espera · ${stepLabel}` : stepLabel
}

export interface ProblemsListProps {
  problemas: readonly Problema[]
  etapas?: readonly { chave: string; tipo?: 'modelo' | 'texto' | 'verificar_compra' }[]
  compact?: boolean
  onSelectBlock?: (target: FlowFocusTarget) => void
  className?: string
  rotulos?: ReadonlyMap<string, string>
}

export function ProblemsList({
  problemas,
  etapas,
  compact = false,
  onSelectBlock,
  className,
  rotulos,
}: ProblemsListProps) {
  if (problemas.length === 0) return null

  const sorted = [...problemas].sort((a, b) => {
    if (a.gravidade === b.gravidade) return 0
    return a.gravidade === 'erro' ? -1 : 1
  })

  return (
    <ul
      aria-label="Pontos a resolver e avisos"
      className={cn('space-y-2', className)}
    >
      {sorted.map((problema, index) => {
        const isError = problema.gravidade === 'erro'
        const target = getProblemFocusTarget(problema)
        const blockLabel = getProblemBlockLabel(problema, etapas, rotulos)
        const itemClass = cn(
          'w-full rounded-xl border text-left transition-colors flex items-start gap-2.5',
          compact ? 'px-3 py-2 text-micro' : 'px-3.5 py-2.5 text-micro',
          isError
            ? 'border-rose-500/30 bg-rose-500/10 text-rose-800 dark:text-rose-200'
            : 'border-amber-500/25 bg-amber-500/10 text-amber-800 dark:text-amber-200',
          onSelectBlock &&
            (isError
              ? 'focus-ring hover:bg-rose-500/15 cursor-pointer'
              : 'focus-ring hover:bg-amber-500/15 cursor-pointer'),
        )

        const content = (
          <>
            {isError ? (
              <AlertCircle
                size={15}
                className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5"
                aria-hidden="true"
              />
            ) : (
              <AlertTriangle
                size={15}
                className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5"
                aria-hidden="true"
              />
            )}
            <div className="min-w-0 flex-1 space-y-0.5">
              {!compact ? (
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-semibold text-fg">{blockLabel}</span>
                  <span
                    className={cn(
                      'text-[10px] uppercase font-bold',
                      isError ? 'text-rose-700 dark:text-rose-300' : 'text-amber-700 dark:text-amber-300',
                    )}
                  >
                    {isError ? 'Erro' : 'Aviso'}
                  </span>
                </div>
              ) : null}
              <p className="leading-relaxed">
                {compact ? (
                  <span className="font-semibold mr-1">
                    {isError ? 'Resolver:' : 'Aviso:'}
                  </span>
                ) : null}
                {problema.mensagem}
              </p>
            </div>
            {onSelectBlock ? (
              <ChevronRight
                size={15}
                className="shrink-0 text-fg-subtle mt-0.5"
                aria-hidden="true"
              />
            ) : null}
          </>
        )

        return (
          <li key={`${problema.bloco}-${problema.codigo}-${problema.campo ?? ''}-${index}`}>
            {onSelectBlock ? (
              <button
                type="button"
                onClick={() => onSelectBlock(target)}
                className={cn(itemClass, 'min-h-11 md:min-h-0')}
              >
                {content}
              </button>
            ) : (
              <div className={itemClass}>{content}</div>
            )}
          </li>
        )
      })}
    </ul>
  )
}
