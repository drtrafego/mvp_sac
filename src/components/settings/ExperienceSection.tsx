'use client'

import { Columns3 } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Experience } from '@/lib/dashboard/experience'

/**
 * Configurações > SaaS CRM (nome definido pelo Gastão em 18/12/2026; era "Modo CRM").
 * Visão alternativa mais simples (Quadro + Lista), parecida com o CRM antigo,
 * pra empresas já acostumadas àquele layout.
 * Alternável: desligar volta pro SAC completo de sempre, sem perder dado.
 * Só muda o estado do formulário; quem grava é o botão Salvar Configurações.
 */
export function ExperienceSection({ value, onChange }: { value: Experience | null; onChange: (next: Experience | null) => void }) {
  const enabled = value === 'crm'
  return (
    <section className="panel space-y-4 p-[var(--space-card)]" aria-labelledby="experience-title">
      <div>
        <h2 id="experience-title" className="text-h2 text-fg flex items-center gap-2">
          <Columns3 size={18} className="text-brand-ink" aria-hidden="true" />
          SaaS CRM
        </h2>
        <p className="text-body text-fg-muted mt-0.5">
          Visão mais simples e limpa (só Quadro e Lista de leads), parecida com o CRM antigo. Pode ligar e desligar quando quiser; nenhum dado é perdido ou duplicado.
        </p>
      </div>

      <label className={cn(
        'flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-2xl border p-3 transition-colors',
        'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-brand-ink',
        enabled ? 'border-brand-solid bg-brand-glow' : 'border-line-subtle bg-surface-inset hover:bg-surface-raised',
      )}>
        <span className="min-w-0">
          <span className="block text-sm font-semibold text-fg">Ativar o SaaS CRM pra esta empresa</span>
          <span className="mt-0.5 block text-micro text-fg-muted">Desligado: SAC completo, como é hoje.</span>
        </span>
        <input
          type="checkbox"
          checked={enabled}
          onChange={event => onChange(event.target.checked ? 'crm' : null)}
          className="sr-only"
        />
        <span
          aria-hidden="true"
          className={cn(
            'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors',
            enabled ? 'bg-brand-solid' : 'bg-line-default',
          )}
        >
          <span className={cn('inline-block h-4.5 w-4.5 transform rounded-full bg-white transition-transform', enabled ? 'translate-x-6' : 'translate-x-1')} />
        </span>
      </label>
    </section>
  )
}
