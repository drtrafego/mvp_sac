'use client'

import type * as React from 'react'
import { useMemo } from 'react'
import Link from 'next/link'
import { ExternalLink } from 'lucide-react'
import {
  LEAD_VARIABLES_CATALOG,
  getPlatformVariableWarning,
  getTriggerLabel,
  getVariableAvailability,
  type LeadVariableGroup,
} from '@/lib/automations/catalog'
import type { Trigger } from '@/lib/automations/schemas'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { ClientCheckoutProduct } from './types'

type ChipButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  'aria-description'?: string
}

const LEAD_GROUPS: ReadonlyArray<{ id: LeadVariableGroup; titulo: string }> = [
  { id: 'contato', titulo: 'Da pessoa' },
  { id: 'compra', titulo: 'Da compra' },
  { id: 'pagamento', titulo: 'Do pagamento' },
]

interface ProductChipItem {
  key: string
  token: string
  missingIn: string[]
}

export interface VariablePickerProps {
  gatilho: Trigger
  produtosCatalogo: readonly ClientCheckoutProduct[]
  disabled?: boolean
  onInsert: (token: string) => void
  onNavigateInternal?: (href: string) => void
}

export function VariablePicker({
  gatilho,
  produtosCatalogo,
  disabled = false,
  onInsert,
  onNavigateInternal,
}: VariablePickerProps) {
  const triggerLabel = getTriggerLabel(gatilho.evento)

  const selectedProducts = useMemo(() => {
    if (gatilho.produtoIds.length === 0) return []
    const byId = new Map(produtosCatalogo.map(product => [product.id, product]))
    const list: ClientCheckoutProduct[] = []
    for (const id of gatilho.produtoIds) {
      const found = byId.get(id)
      if (found) list.push(found)
    }
    return list
  }, [gatilho.produtoIds, produtosCatalogo])

  const productChips = useMemo<ProductChipItem[]>(() => {
    if (selectedProducts.length === 0) return []
    const keySet = new Set<string>()
    for (const product of selectedProducts) {
      for (const [key, value] of Object.entries(product.variables ?? {})) {
        if (typeof value === 'string' && value.trim()) {
          keySet.add(key)
        }
      }
    }

    return Array.from(keySet)
      .sort()
      .map(key => {
        const missingIn = selectedProducts
          .filter(product => {
            const val = product.variables?.[key]
            return typeof val !== 'string' || !val.trim()
          })
          .map(product => product.name || product.externalId)

        return {
          key,
          token: `{produto.${key}}`,
          missingIn,
        }
      })
  }, [selectedProducts])

  return (
    <TooltipProvider delay={150}>
      <div className="space-y-3 rounded-xl border border-line-subtle bg-surface-inset/50 p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-label uppercase text-fg-subtle font-semibold">
            Inserir variável no texto
          </span>
          <span className="inline-flex items-center gap-1.5 text-[11px] text-fg-subtle">
            <span
              className="inline-block h-1.5 w-1.5 rounded-full bg-amber-400"
              aria-hidden="true"
            />
            <span>Pode faltar em alguns pedidos</span>
          </span>
        </div>

        <div className="space-y-3">
          {LEAD_GROUPS.map(group => {
            const items = LEAD_VARIABLES_CATALOG.filter(item => item.grupo === group.id)

            return (
              <div key={group.id} className="space-y-1.5">
                <p className="text-[11px] font-semibold text-fg-muted">{group.titulo}</p>
                <div className="flex flex-wrap gap-1.5">
                  {items.map(item => {
                    const availability = getVariableAvailability(gatilho.evento, item.token)
                    const platformWarning = getPlatformVariableWarning(
                      gatilho.plataforma,
                      item.token,
                    )
                    const isUnavailable = availability === 'indisponivel'
                    const mayBeMissing =
                      !isUnavailable &&
                      (availability === 'pode_faltar' || Boolean(platformWarning))

                    const reasonText = isUnavailable
                      ? `Indisponível no evento "${triggerLabel}".`
                      : platformWarning
                        ? platformWarning
                        : availability === 'pode_faltar'
                          ? 'Esta informação pode vir vazia em alguns pedidos.'
                          : null

                    const chipBlocked = isUnavailable || disabled
                    const buttonProps: ChipButtonProps = {
                      type: 'button',
                      'aria-label': `Inserir ${item.rotulo}`,
                      'aria-disabled': chipBlocked ? true : undefined,
                      ...(reasonText ? { 'aria-description': reasonText } : {}),
                      title: reasonText ?? item.token,
                      onClick: () => {
                        if (chipBlocked) return
                        onInsert(item.token)
                      },
                      className: cn(
                        'focus-ring inline-flex items-center gap-1.5 min-h-11 md:min-h-8 px-2.5 py-1 rounded-full border text-micro font-medium transition-colors',
                        chipBlocked
                          ? 'border-line-subtle bg-surface-inset/50 text-fg-subtle opacity-55 cursor-not-allowed'
                          : 'border-line-subtle bg-surface-raised text-fg hover:border-cyan-500/40 hover:bg-cyan-500/10 hover:text-cyan-800 dark:hover:text-cyan-200 cursor-pointer',
                      ),
                    }

                    const tooltipBody = reasonText
                      ? `${item.token} — ${reasonText}`
                      : `Insere ${item.token}`

                    return (
                      <Tooltip key={item.token}>
                        <TooltipTrigger render={<button {...buttonProps} />}>
                          {mayBeMissing ? (
                            <span
                              className="inline-block h-1.5 w-1.5 rounded-full bg-amber-400 shrink-0"
                              aria-hidden="true"
                            />
                          ) : null}
                          <span>{item.rotulo}</span>
                        </TooltipTrigger>
                        <TooltipContent side="top" className="max-w-[260px] text-center">
                          {tooltipBody}
                        </TooltipContent>
                      </Tooltip>
                    )
                  })}
                </div>
              </div>
            )
          })}

          {/* Grupo Do produto */}
          <div className="space-y-1.5 pt-2 border-t border-line-subtle">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] font-semibold text-fg-muted">Do produto</p>
              <Link
                href="/automacoes/produtos"
                onClick={event => {
                  if (onNavigateInternal) {
                    event.preventDefault()
                    onNavigateInternal('/automacoes/produtos')
                  }
                }}
                className="focus-ring inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-600 dark:text-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 rounded-md py-0.5"
              >
                <span>Produtos e variáveis</span>
                <ExternalLink size={11} aria-hidden="true" />
              </Link>
            </div>

            {gatilho.produtoIds.length === 0 ? (
              <p className="text-[11px] text-fg-subtle leading-relaxed">
                Escolha produtos específicos no bloco Gatilho para liberar variáveis do produto
                (como link do grupo ou nome da turma).
              </p>
            ) : productChips.length === 0 ? (
              <p className="text-[11px] text-fg-subtle leading-relaxed">
                Nenhuma variável cadastrada nos produtos escolhidos ainda. Cadastre em{' '}
                <span className="font-medium text-fg-muted">Produtos e variáveis</span> para usar
                aqui.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {productChips.map(chip => {
                  const hasMissingProducts = chip.missingIn.length > 0
                  const description = hasMissingProducts
                    ? `Sem valor em: ${chip.missingIn.join(', ')}.`
                    : `Variável cadastrada no produto (${chip.token}).`

                  const buttonProps: ChipButtonProps = {
                    type: 'button',
                    'aria-label': `Inserir variável do produto ${chip.key}`,
                    'aria-disabled': disabled ? true : undefined,
                    'aria-description': description,
                    title: `${chip.token} — ${description}`,
                    onClick: () => {
                      if (disabled) return
                      onInsert(chip.token)
                    },
                    className: cn(
                      'focus-ring inline-flex items-center gap-1.5 min-h-11 md:min-h-8 px-2.5 py-1 rounded-full border text-micro font-medium transition-colors',
                      disabled
                        ? 'border-line-subtle bg-surface-inset/50 text-fg-subtle opacity-55 cursor-not-allowed'
                        : 'border-violet-500/25 bg-violet-500/10 text-violet-800 dark:text-violet-200 hover:border-violet-400/50 hover:bg-violet-500/20 cursor-pointer',
                    ),
                  }

                  return (
                    <Tooltip key={chip.token}>
                      <TooltipTrigger render={<button {...buttonProps} />}>
                        {hasMissingProducts ? (
                          <span
                            className="inline-block h-1.5 w-1.5 rounded-full bg-amber-400 shrink-0"
                            aria-hidden="true"
                          />
                        ) : null}
                        <span>{chip.key}</span>
                      </TooltipTrigger>
                      <TooltipContent side="top" className="max-w-[260px] text-center">
                        {chip.token} — {description}
                      </TooltipContent>
                    </Tooltip>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
}
