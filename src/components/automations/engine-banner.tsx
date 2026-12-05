'use client'

import { AlertTriangle } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { EngineState } from './types'

export type EngineBannerVariant = 'editor' | 'dialog' | 'lista'

export interface EngineBannerProps {
  estado: EngineState | null
  variant: EngineBannerVariant
  className?: string
}

const DISABLED_MESSAGES: Record<EngineBannerVariant, string> = {
  editor:
    'Regra ativa, mas o motor está desligado para esta empresa. Nada é enviado até ele ser ligado.',
  dialog:
    'O motor está desligado para esta empresa. Você pode ativar, mas nada será enviado até ele ser ligado.',
  lista:
    'Há automações ativas, mas o motor está desligado para esta empresa. Nada é enviado até ele ser ligado.',
}

const EXCLUDED_MESSAGE =
  'Esta empresa está fora do motor de automações. Nenhuma regra envia mensagens aqui.'

export function getEngineBannerMessage(
  estado: EngineState | null,
  variant: EngineBannerVariant,
): string | null {
  if (estado === null || estado === 'ligado') return null
  if (estado === 'excluida') return EXCLUDED_MESSAGE
  return DISABLED_MESSAGES[variant]
}

export function EngineBanner({ estado, variant, className }: EngineBannerProps) {
  const message = getEngineBannerMessage(estado, variant)
  if (!message) return null

  return (
    <div
      role="status"
      className={cn(
        'flex items-start gap-2.5 rounded-2xl border border-amber-500/25 bg-amber-500/10 p-4 text-micro text-amber-800 dark:text-amber-200',
        className,
      )}
    >
      <AlertTriangle
        size={16}
        className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5"
        aria-hidden="true"
      />
      <span>{message}</span>
    </div>
  )
}
