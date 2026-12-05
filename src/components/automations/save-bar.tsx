'use client'

import { useId } from 'react'
import { AlertCircle, AlertTriangle, Archive, Loader2, Pause, Play, Save } from 'lucide-react'
import type { AutomationStatus } from '@/lib/automations/catalog'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

const DIRTY_ACTIVATE_MESSAGE = 'Salve o rascunho antes de ativar.'

export const STATUS_LABELS: Record<AutomationStatus, { label: string; className: string }> = {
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
    className: 'bg-surface-inset text-fg-muted border-line-subtle',
  },
}

export interface SaveBarProps {
  status: AutomationStatus
  sujo: boolean
  salvando: boolean
  somenteLeitura: boolean
  errosCount: number
  avisosCount: number
  onSave: () => void
  onOpenProblems: () => void
  onActivate?: () => void
  onPause?: () => void
  onResume?: () => void
  onArchive?: () => void
  lifecycleBusy?: boolean
  sujoImpedeAtivar?: boolean
  variant?: 'header' | 'mobile-sticky'
}

export function SaveBar({
  status,
  sujo,
  salvando,
  somenteLeitura,
  errosCount,
  avisosCount,
  onSave,
  onOpenProblems,
  onActivate,
  onPause,
  onResume,
  onArchive,
  lifecycleBusy = false,
  sujoImpedeAtivar,
  variant = 'header',
}: SaveBarProps) {
  const dirtyHintId = useId()
  const statusInfo = STATUS_LABELS[status] ?? STATUS_LABELS.rascunho
  const totalProblems = errosCount + avisosCount
  const isMobileSticky = variant === 'mobile-sticky'
  const dirtyBlocksActivate = Boolean(sujoImpedeAtivar ?? sujo)

  const problemsButtonLabel =
    errosCount > 0
      ? errosCount === 1
        ? '1 ponto a resolver'
        : `${errosCount} pontos a resolver`
      : avisosCount === 1
        ? '1 aviso'
        : `${avisosCount} avisos`

  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-2',
        isMobileSticky &&
          'lg:hidden sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 -mx-4 px-4 pt-3 pb-3 border-t border-line-subtle bg-surface-panel/95 backdrop-blur-sm justify-between shadow-lg',
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {!isMobileSticky ? (
          <span
            className={cn(
              'text-[10px] uppercase font-bold px-2.5 py-1 rounded-full border',
              statusInfo.className,
            )}
          >
            {statusInfo.label}
          </span>
        ) : null}

        {!somenteLeitura && sujo && !salvando ? (
          <span className="text-micro font-medium text-amber-700 dark:text-amber-300">
            Alterações não salvas
          </span>
        ) : null}

        {totalProblems > 0 ? (
          <button
            type="button"
            onClick={onOpenProblems}
            className={cn(
              'focus-ring inline-flex items-center gap-1.5 min-h-11 md:min-h-9 px-3 rounded-[var(--r-md)] border text-micro font-semibold transition-colors cursor-pointer',
              errosCount > 0
                ? 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/15'
                : 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:bg-amber-500/15',
            )}
          >
            {errosCount > 0 ? (
              <AlertCircle size={14} className="shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
            ) : (
              <AlertTriangle size={14} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            )}
            <span>{problemsButtonLabel}</span>
          </button>
        ) : null}
      </div>

      <div className="flex items-center gap-2 ml-auto">
        {status === 'rascunho' ? (
          <>
            {!somenteLeitura ? (
              <Button
                type="button"
                onClick={onSave}
                disabled={salvando || lifecycleBusy || !sujo}
                className="focus-ring h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
              >
                {salvando ? (
                  <>
                    <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                    <span>Salvando...</span>
                  </>
                ) : (
                  <>
                    <Save size={15} aria-hidden="true" />
                    <span>Salvar rascunho</span>
                  </>
                )}
              </Button>
            ) : null}

            <div className="relative group">
              <button
                type="button"
                disabled={salvando || lifecycleBusy}
                aria-disabled={dirtyBlocksActivate ? 'true' : undefined}
                aria-describedby={dirtyBlocksActivate ? dirtyHintId : undefined}
                title={dirtyBlocksActivate ? DIRTY_ACTIVATE_MESSAGE : undefined}
                onClick={() => {
                  if (dirtyBlocksActivate || salvando || lifecycleBusy) return
                  onActivate?.()
                }}
                className={cn(
                  'focus-ring inline-flex items-center justify-center gap-1.5 h-11 md:h-9 px-3.5 rounded-[var(--r-md)] border text-sm font-medium transition-colors disabled:pointer-events-none disabled:opacity-50',
                  dirtyBlocksActivate
                    ? 'border-line-subtle bg-surface-inset text-fg-subtle opacity-65 cursor-not-allowed'
                    : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200 hover:bg-emerald-500/15 cursor-pointer',
                )}
              >
                <Play size={14} aria-hidden="true" />
                <span>Ativar</span>
              </button>

              {dirtyBlocksActivate ? (
                <div
                  id={dirtyHintId}
                  role="tooltip"
                  className={cn(
                    'pointer-events-none absolute right-0 z-50 w-64 rounded-xl border border-line-default bg-surface-overlay p-3 text-micro text-fg shadow-lg opacity-0 invisible transition-opacity duration-150 group-hover:opacity-100 group-hover:visible group-focus-within:opacity-100 group-focus-within:visible',
                    isMobileSticky ? 'bottom-full mb-2' : 'top-full mt-2',
                  )}
                >
                  {DIRTY_ACTIVATE_MESSAGE}
                </div>
              ) : null}
            </div>
          </>
        ) : null}

        {status === 'ativa' ? (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={lifecycleBusy}
              onClick={() => onPause?.()}
              className="focus-ring h-11 md:h-9 border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200 hover:bg-amber-500/15 cursor-pointer"
            >
              <Pause size={14} aria-hidden="true" />
              <span>Pausar</span>
            </Button>

            <Button
              type="button"
              variant="outline"
              disabled={lifecycleBusy}
              onClick={() => onArchive?.()}
              className="focus-ring h-11 md:h-9 border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/15 cursor-pointer"
            >
              <Archive size={14} aria-hidden="true" />
              <span>Arquivar</span>
            </Button>
          </>
        ) : null}

        {status === 'pausada' ? (
          <>
            <Button
              type="button"
              disabled={lifecycleBusy}
              onClick={() => onResume?.()}
              className="focus-ring h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
            >
              <Play size={14} aria-hidden="true" />
              <span>Retomar</span>
            </Button>

            <Button
              type="button"
              variant="outline"
              disabled={lifecycleBusy}
              onClick={() => onArchive?.()}
              className="focus-ring h-11 md:h-9 border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/15 cursor-pointer"
            >
              <Archive size={14} aria-hidden="true" />
              <span>Arquivar</span>
            </Button>
          </>
        ) : null}
      </div>
    </div>
  )
}
