import Link from 'next/link'
import type { AutomationStatus } from '@/lib/automations/catalog'
import { cn } from '@/lib/utils'

export interface AutomationTabsProps {
  automacaoId: number
  atual: 'fluxo' | 'historico'
  status: AutomationStatus | null
}

export function AutomationTabs({ automacaoId, atual, status }: AutomationTabsProps) {
  if (status === 'rascunho') return null

  const fluxoAtivo = atual === 'fluxo'
  const historicoAtivo = atual === 'historico'

  return (
    <nav aria-label="Seções da automação" className="flex gap-1 border-b border-line-subtle">
      <Link
        href={`/automacoes/${automacaoId}`}
        aria-current={fluxoAtivo ? 'page' : undefined}
        className={cn(
          'focus-ring inline-flex items-center h-11 md:h-9 px-4 text-sm -mb-px border-b-2 transition-colors',
          fluxoAtivo
            ? 'border-brand-solid text-fg font-semibold'
            : 'border-transparent text-fg-muted hover:text-fg font-medium',
        )}
      >
        Fluxo
      </Link>

      <Link
        href={`/automacoes/${automacaoId}/historico`}
        aria-current={historicoAtivo ? 'page' : undefined}
        className={cn(
          'focus-ring inline-flex items-center h-11 md:h-9 px-4 text-sm -mb-px border-b-2 transition-colors',
          historicoAtivo
            ? 'border-brand-solid text-fg font-semibold'
            : 'border-transparent text-fg-muted hover:text-fg font-medium',
        )}
      >
        Histórico
      </Link>
    </nav>
  )
}
