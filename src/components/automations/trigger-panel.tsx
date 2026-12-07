'use client'

import { useId, useMemo, useState } from 'react'
import Link from 'next/link'
import { ExternalLink, Search } from 'lucide-react'
import {
  AUTOMATION_PLATFORMS_CATALOG,
  AUTOMATION_TRIGGERS_CATALOG,
  getPlatformLabel,
  getTriggerCatalogItem,
  isTriggerAvailableOnPlatform,
  type AutomationPlatform,
  type AutomationTrigger,
} from '@/lib/automations/catalog'
import type { Trigger } from '@/lib/automations/schemas'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { ClientCheckoutProduct } from './types'

const ANY_PLATFORM_VALUE = '__qualquer__'

const PLATFORM_ITEMS: Record<string, string> = {
  [ANY_PLATFORM_VALUE]: 'Qualquer plataforma',
  ...Object.fromEntries(AUTOMATION_PLATFORMS_CATALOG.map(item => [item.valor, item.rotulo])),
}

export interface TriggerSelectOption {
  valor: AutomationTrigger
  rotulo: string
  label: string
  disponivel: boolean
  disabled: boolean
}

export const TRIGGER_NAME_PLACEHOLDER = 'Ex.: Boleto gerado - Curso X'

export function getTriggerSelectOptions(
  plataforma: AutomationPlatform | null,
): TriggerSelectOption[] {
  const platformLabel = plataforma ? getPlatformLabel(plataforma) : null
  return AUTOMATION_TRIGGERS_CATALOG.map(item => {
    const disponivel = isTriggerAvailableOnPlatform(item.valor, plataforma)
    const label =
      disponivel || !platformLabel
        ? item.rotulo
        : `${item.rotulo} (não disponível na ${platformLabel})`
    return {
      valor: item.valor,
      rotulo: item.rotulo,
      label,
      disponivel,
      disabled: !disponivel,
    }
  })
}

export function getUnavailableTriggerWarning(
  evento: AutomationTrigger,
  plataforma: AutomationPlatform | null,
): string | null {
  if (plataforma === null || isTriggerAvailableOnPlatform(evento, plataforma)) {
    return null
  }
  const triggerLabel = getTriggerCatalogItem(evento).rotulo
  const platformLabel = getPlatformLabel(plataforma)
  return `${triggerLabel} não chega pela ${platformLabel}; não dá para ativar assim.`
}

export function getProductSearchPlaceholder(plataforma: AutomationPlatform | null): string {
  if (plataforma === null) {
    return 'Escolha a plataforma primeiro ou busque por nome ou código...'
  }
  return `Buscar produto da ${getPlatformLabel(plataforma)} por nome ou código...`
}

function formatLastSeenShort(iso: string | null): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
}

export interface TriggerPanelProps {
  nome: string
  gatilho: Trigger
  produtosCatalogo: readonly ClientCheckoutProduct[]
  somenteLeitura: boolean
  onRename: (nome: string) => void
  onChangeTrigger: (parcial: Partial<Trigger>) => void
  onNavigateInternal: (href: string) => void
}

export function TriggerPanel({
  nome,
  gatilho,
  produtosCatalogo,
  somenteLeitura,
  onRename,
  onChangeTrigger,
  onNavigateInternal,
}: TriggerPanelProps) {
  const nameId = useId()
  const nameErrorId = useId()
  const platformId = useId()
  const eventId = useId()
  const eventDescId = useId()
  const eventWarningId = useId()
  const allProductsId = useId()
  const searchId = useId()

  const [searchTerm, setSearchTerm] = useState('')

  const selectedTrigger = getTriggerCatalogItem(gatilho.evento)
  const nameIsEmpty = !nome.trim()
  const triggerOptions = useMemo(
    () => getTriggerSelectOptions(gatilho.plataforma),
    [gatilho.plataforma],
  )
  const triggerItems = useMemo<Record<string, string>>(
    () => Object.fromEntries(triggerOptions.map(option => [option.valor, option.label])),
    [triggerOptions],
  )
  const unavailableTriggerWarning = getUnavailableTriggerWarning(
    gatilho.evento,
    gatilho.plataforma,
  )

  // Produtos de outra plataforma não aparecem quando uma plataforma específica está escolhida
  const platformProducts = useMemo(() => {
    if (gatilho.plataforma === null) return produtosCatalogo
    return produtosCatalogo.filter(product => product.platform === gatilho.plataforma)
  }, [gatilho.plataforma, produtosCatalogo])

  const showSearch = platformProducts.length > 8

  const visibleProducts = useMemo(() => {
    const query = searchTerm.trim().toLowerCase()
    if (!query) return platformProducts
    return platformProducts.filter(product => {
      const name = (product.name ?? '').toLowerCase()
      const code = product.externalId.toLowerCase()
      return name.includes(query) || code.includes(query)
    })
  }, [platformProducts, searchTerm])

  const allProductsSelected = gatilho.produtoIds.length === 0
  const selectedIdsSet = useMemo(() => new Set(gatilho.produtoIds), [gatilho.produtoIds])

  function handleToggleAllProducts(checked: boolean) {
    if (somenteLeitura) return
    if (checked) {
      onChangeTrigger({ produtoIds: [] })
    } else if (platformProducts.length > 0) {
      onChangeTrigger({ produtoIds: [platformProducts[0].id] })
    }
  }

  function handleToggleProduct(productId: number, checked: boolean) {
    if (somenteLeitura) return
    const next = new Set(gatilho.produtoIds)
    if (checked) {
      next.add(productId)
    } else {
      next.delete(productId)
    }
    onChangeTrigger({ produtoIds: Array.from(next) })
  }

  return (
    <div className="space-y-5">
      {/* Nome da automação */}
      <div className="space-y-1.5">
        <Label htmlFor={nameId}>Nome da automação</Label>
        <Input
          id={nameId}
          value={nome}
          onChange={e => onRename(e.target.value)}
          maxLength={120}
          disabled={somenteLeitura}
          placeholder={TRIGGER_NAME_PLACEHOLDER}
          aria-invalid={nameIsEmpty}
          aria-describedby={nameIsEmpty ? nameErrorId : undefined}
          className="bg-surface-inset border-line-subtle h-11 md:h-9"
        />
        {nameIsEmpty ? (
          <p id={nameErrorId} role="alert" className="text-micro text-rose-800 dark:text-rose-200">
            Digite um nome para poder salvar o rascunho.
          </p>
        ) : null}
      </div>

      {/* Plataforma */}
      <div className="space-y-1.5">
        <Label htmlFor={platformId}>Plataforma</Label>
        <Select
          value={gatilho.plataforma ?? ANY_PLATFORM_VALUE}
          onValueChange={value => {
            if (typeof value !== 'string') return
            const nextPlatform: AutomationPlatform | null =
              value === ANY_PLATFORM_VALUE ? null : (value as AutomationPlatform)
            setSearchTerm('')
            onChangeTrigger({ plataforma: nextPlatform })
          }}
          items={PLATFORM_ITEMS}
          disabled={somenteLeitura}
        >
          <SelectTrigger
            id={platformId}
            className="w-full bg-surface-inset border-line-subtle h-11 md:h-9"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-surface-overlay border-line-subtle">
            {Object.entries(PLATFORM_ITEMS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Evento */}
      <div className="space-y-1.5">
        <Label htmlFor={eventId}>Evento que inicia o fluxo</Label>
        <Select
          value={gatilho.evento}
          onValueChange={value => {
            if (typeof value !== 'string') return
            const nextEvent = value as AutomationTrigger
            if (!isTriggerAvailableOnPlatform(nextEvent, gatilho.plataforma)) return
            onChangeTrigger({ evento: nextEvent })
          }}
          items={triggerItems}
          disabled={somenteLeitura}
        >
          <SelectTrigger
            id={eventId}
            aria-describedby={
              unavailableTriggerWarning ? `${eventDescId} ${eventWarningId}` : eventDescId
            }
            className="w-full bg-surface-inset border-line-subtle h-11 md:h-9"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-surface-overlay border-line-subtle">
            {triggerOptions.map(option => (
              <SelectItem key={option.valor} value={option.valor} disabled={option.disabled}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p id={eventDescId} className="text-micro text-fg-subtle leading-relaxed">
          {selectedTrigger.descricao}
        </p>
        {unavailableTriggerWarning ? (
          <p
            id={eventWarningId}
            role="status"
            className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-micro text-amber-800 dark:text-amber-200 leading-relaxed"
          >
            {unavailableTriggerWarning}
          </p>
        ) : null}
      </div>

      {/* Produtos */}
      <fieldset className="space-y-3 pt-2 border-t border-line-subtle">
        <legend className="text-label uppercase text-fg-subtle font-semibold">
          Produtos abrangidos
        </legend>

        <label
          htmlFor={allProductsId}
          className="flex items-center gap-2.5 min-h-11 md:min-h-9 px-3 py-2 rounded-xl border border-line-subtle bg-surface-inset cursor-pointer"
        >
          <input
            id={allProductsId}
            type="checkbox"
            checked={allProductsSelected}
            disabled={somenteLeitura}
            onChange={e => handleToggleAllProducts(e.target.checked)}
            className="h-4 w-4 rounded border-line-default text-brand-solid focus:ring-brand-solid cursor-pointer disabled:cursor-not-allowed"
          />
          <span className="text-body font-medium text-fg">Todos os produtos</span>
        </label>

        {platformProducts.length === 0 ? (
          <div className="rounded-xl border border-line-subtle bg-surface-inset/70 p-3.5 space-y-2">
            <p className="text-micro text-fg-muted leading-relaxed">
              Nenhum produto ainda. Ele aparece sozinho na primeira venda, ou você pode cadastrar agora na lista de produtos.
            </p>
            <Link
              href="/automacoes/produtos"
              onClick={event => {
                event.preventDefault()
                onNavigateInternal('/automacoes/produtos')
              }}
              className="focus-ring inline-flex items-center gap-1.5 text-micro font-semibold text-cyan-600 dark:text-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 rounded-md py-1"
            >
              <span>Produtos e variáveis</span>
              <ExternalLink size={12} aria-hidden="true" />
            </Link>
          </div>
        ) : (
          <div className="space-y-2.5">
            {showSearch ? (
              <div className="relative">
                <Label htmlFor={searchId} className="sr-only">
                  Buscar produto
                </Label>
                <Search
                  size={14}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-subtle"
                  aria-hidden="true"
                />
                <Input
                  id={searchId}
                  value={searchTerm}
                  onChange={e => setSearchTerm(e.target.value)}
                  placeholder={getProductSearchPlaceholder(gatilho.plataforma)}
                  className="bg-surface-inset border-line-subtle pl-9 h-11 md:h-9"
                />
              </div>
            ) : null}

            <div className="max-h-60 overflow-y-auto scroll-thin space-y-1.5 pr-1">
              {visibleProducts.length === 0 ? (
                <p className="text-micro text-fg-subtle py-2 px-1">
                  Nenhum produto encontrado para &ldquo;{searchTerm}&rdquo;.
                </p>
              ) : (
                visibleProducts.map(product => {
                  const checked = selectedIdsSet.has(product.id)
                  const lastSeen = formatLastSeenShort(product.lastSeenAt)
                  return (
                    <label
                      key={product.id}
                      className="flex items-start gap-2.5 min-h-11 md:min-h-0 rounded-xl border border-line-subtle bg-surface-inset/60 hover:bg-surface-inset px-3 py-2.5 cursor-pointer transition-colors"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={somenteLeitura}
                        onChange={e => handleToggleProduct(product.id, e.target.checked)}
                        className="mt-0.5 h-4 w-4 rounded border-line-default text-brand-solid focus:ring-brand-solid cursor-pointer disabled:cursor-not-allowed shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-body font-medium text-fg truncate">
                          {product.name || product.externalId}
                        </p>
                        <p className="text-[11px] text-fg-subtle truncate">
                          Código: {product.externalId}
                          {gatilho.plataforma === null
                            ? ` · ${getPlatformLabel(product.platform)}`
                            : ''}
                          {lastSeen ? ` · último evento ${lastSeen}` : ''}
                        </p>
                      </div>
                    </label>
                  )
                })
              )}
            </div>

            <div className="flex items-center justify-between pt-1">
              <p className="text-[11px] text-fg-subtle">
                {allProductsSelected
                  ? 'Qualquer produto desta plataforma entra no fluxo.'
                  : gatilho.produtoIds.length === 1
                    ? '1 produto escolhido'
                    : `${gatilho.produtoIds.length} produtos escolhidos`}
              </p>
              <Link
                href="/automacoes/produtos"
                onClick={event => {
                  event.preventDefault()
                  onNavigateInternal('/automacoes/produtos')
                }}
                className="focus-ring inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-600 dark:text-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 rounded-md py-1"
              >
                <span>Produtos e variáveis</span>
                <ExternalLink size={11} aria-hidden="true" />
              </Link>
            </div>
          </div>
        )}
      </fieldset>
    </div>
  )
}
