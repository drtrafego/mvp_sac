'use client'

import { Check, LayoutPanelTop } from 'lucide-react'
import { cn } from '@/lib/utils'
import { HOME_LAYOUT_OPTIONS, type HomeLayout } from '@/lib/dashboard/home-layout'

/**
 * Configurações > Tela inicial. A escolha é manual, por empresa: "Atendimento", "Vendas por checkout" ou "Padrão atual"
 * (nulo, a primeira tela de sempre). Só muda o estado do formulário; quem grava é o botão Salvar Configurações da página.
 * Cada opção é um cartão grande com miniatura (desenho decorativo, só com tokens do tema).
 */
export function HomeLayoutSection({ value, onChange }: { value: HomeLayout | null; onChange: (next: HomeLayout | null) => void }) {
  return (
    <section className="panel space-y-4 p-[var(--space-card)]" aria-labelledby="home-layout-title">
      <div>
        <h2 id="home-layout-title" className="text-h2 text-fg flex items-center gap-2">
          <LayoutPanelTop size={18} className="text-brand-ink" aria-hidden="true" />
          Tela inicial
        </h2>
        <p className="text-body text-fg-muted mt-0.5">
          Escolha o que as pessoas desta empresa veem primeiro ao entrar no SAC. Depois de escolher, toque em Salvar Configurações.
        </p>
      </div>

      <div role="radiogroup" aria-labelledby="home-layout-title" className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {HOME_LAYOUT_OPTIONS.map(option => {
          const selected = option.value === value
          return (
            <label
              key={option.value ?? 'padrao'}
              className={cn(
                'relative flex min-h-11 cursor-pointer flex-col gap-3 rounded-2xl border p-3 transition-colors',
                'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-brand-ink',
                selected ? 'border-brand-solid bg-brand-glow' : 'border-line-subtle bg-surface-inset hover:bg-surface-raised',
              )}
            >
              <input
                type="radio"
                name="home-layout"
                value={option.value ?? ''}
                checked={selected}
                onChange={() => onChange(option.value)}
                className="sr-only"
              />
              <Thumbnail kind={option.value} />
              <span className="flex items-start justify-between gap-2">
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-fg">{option.title}</span>
                  <span className="mt-0.5 block text-micro text-fg-muted">{option.description}</span>
                </span>
                {selected && (
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-solid text-on-accent" aria-hidden="true">
                    <Check size={14} />
                  </span>
                )}
              </span>
            </label>
          )
        })}
      </div>
    </section>
  )
}

/** Miniatura decorativa da tela (3 cartões e 2 linhas), no mesmo desenho do Início; "Padrão atual" mostra o quadro de números. */
function Thumbnail({ kind }: { kind: HomeLayout | null }) {
  const hot = 'rounded-md bg-[var(--studio-pine)]'
  const card = 'rounded-md border border-line-subtle bg-surface-panel'
  const bar = 'h-2 rounded-full bg-line-default'
  return (
    <span className="block rounded-xl border border-line-subtle bg-surface-base p-2" aria-hidden="true">
      {kind === null ? (
        <span className="grid grid-cols-4 gap-1.5">
          {[0, 1, 2, 3].map(i => <span key={i} className={cn(card, 'h-7')} />)}
          <span className={cn(card, 'col-span-2 h-9')} />
          <span className={cn(card, 'col-span-2 h-9')} />
        </span>
      ) : (
        <span className="flex flex-col gap-1.5">
          <span className="block h-2.5 w-2/3 rounded-full bg-fg-faint/60" />
          <span className="grid grid-cols-3 gap-1.5">
            <span className={cn(hot, 'h-8')} />
            <span className={cn(card, 'h-8')} />
            <span className={cn(card, 'h-8')} />
          </span>
          <span className={cn(card, 'flex items-center gap-1.5 p-1.5')}>
            <span className="h-3.5 w-3.5 shrink-0 rounded-full bg-[var(--studio-accent)]" />
            <span className={cn(bar, 'flex-1')} />
            <span className={cn(kind === 'vendas' ? 'w-6 bg-st-atencao/40' : 'w-6 bg-st-negativo/40', 'h-2 rounded-full')} />
          </span>
          <span className={cn(card, 'flex items-center gap-1.5 p-1.5')}>
            <span className="h-3.5 w-3.5 shrink-0 rounded-full bg-[var(--studio-accent)]" />
            <span className={cn(bar, 'w-2/3')} />
          </span>
        </span>
      )}
    </span>
  )
}
