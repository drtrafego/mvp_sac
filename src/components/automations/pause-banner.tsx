'use client'

import { Pause } from 'lucide-react'
import { cn } from '@/lib/utils'

export type PauseBannerVariant = 'editor' | 'dialog' | 'lista'

export interface PauseBannerProps {
  variant: PauseBannerVariant
  className?: string
}

const PAUSE_MESSAGES: Record<PauseBannerVariant, string> = {
  editor:
    'O "Pausar tudo" está ligado nesta empresa. As automações não inscrevem pessoas novas e não enviam nada até você reativar tudo. Ao reativar tudo, as mensagens que ficaram atrasadas pela pausa são descartadas e não saem.',
  dialog:
    'O "Pausar tudo" está ligado nesta empresa. Você pode ativar, mas nada será enviado até reativar tudo.',
  lista:
    'O "Pausar tudo" está ligado nesta empresa. Nenhuma automação inscreve pessoas novas nem envia mensagens até você reativar tudo.',
}

/** O que a tela guarda a partir da resposta da API: só `true` explícito liga o aviso (ausente ou falso = sem aviso). */
export function readPausaGeralFromMotor(motor: { pausaGeral?: boolean } | null | undefined): boolean {
  return motor?.pausaGeral === true
}

/** Lista: aviso só com a pausa ligada E ao menos uma automação ativa. */
export function shouldShowListPauseBanner(pausaGeral: boolean, statuses: readonly string[]): boolean {
  return pausaGeral && statuses.some(status => status === 'ativa')
}

/** Editor: aviso só em automação ativa ou pausada (rascunho ainda não envia nada) com a pausa ligada. */
export function shouldShowEditorPauseBanner(pausaGeral: boolean, status: string): boolean {
  return pausaGeral && (status === 'ativa' || status === 'pausada')
}

export function getPauseBannerMessage(variant: PauseBannerVariant): string {
  return PAUSE_MESSAGES[variant]
}

export function PauseBanner({ variant, className }: PauseBannerProps) {
  return (
    <div
      role="status"
      className={cn(
        'flex items-start gap-2.5 rounded-2xl border border-amber-500/25 bg-amber-500/10 p-4 text-micro text-amber-800 dark:text-amber-200',
        className,
      )}
    >
      <Pause
        size={16}
        className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5"
        aria-hidden="true"
      />
      <span>{getPauseBannerMessage(variant)}</span>
    </div>
  )
}
