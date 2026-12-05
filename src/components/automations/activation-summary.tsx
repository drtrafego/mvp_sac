'use client'

import type { SummaryLine } from '@/lib/automations/simulation'

export interface ActivationSummaryProps {
  linhas: readonly SummaryLine[]
}

export function ActivationSummary({ linhas }: ActivationSummaryProps) {
  if (linhas.length === 0) return null

  return (
    <dl className="space-y-3 text-body">
      {linhas.map(linha => (
        <div key={linha.id} className="space-y-0.5">
          <dt className="text-micro font-semibold text-fg">{linha.titulo}</dt>
          <dd className="text-body text-fg-muted leading-relaxed">{linha.texto}</dd>
        </div>
      ))}
    </dl>
  )
}
