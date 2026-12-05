'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  buildExampleLead,
  computeSharedProductVariables,
  triggerToRecoveryEventType,
} from '@/lib/automations/example-lead'
import { renderAutomationStep, type RenderResult } from '@/lib/automations/render'
import type { MessageStep, Trigger } from '@/lib/automations/schemas'
import type { TemplateLead } from '@/lib/lead-template-variables'
import type { ClientCheckoutProduct } from './types'

export type PreviewSource = 'auto' | 'ficticio'

export interface PreviewExample {
  origem: 'lead_real' | 'ficticio'
  descricao: string
  campos: TemplateLead
}

interface PreviewApiResponse {
  exemplo: PreviewExample
  variaveisProduto: Record<string, string>
}

interface FetchedPreviewState {
  key: string
  exemplo: PreviewExample | null
  variaveisProduto: Record<string, string> | null
  error: string | null
}

export interface UseAutomationPreviewOptions {
  gatilho: Trigger
  produtosCatalogo?: readonly ClientCheckoutProduct[]
  enabled?: boolean
}

export interface UseAutomationPreviewResult {
  fonte: PreviewSource
  setFonte: (fonte: PreviewSource) => void
  exemplo: PreviewExample
  variaveisProduto: Record<string, string>
  loading: boolean
  error: string | null
  reload: () => void
  render: (etapa: MessageStep, templateBody?: string | null) => RenderResult
}

const PREVIEW_DEBOUNCE_MS = 400
const EMPTY_PRODUCTS: readonly ClientCheckoutProduct[] = []

/**
 * Monta o fallback imediato local da prévia usando o exemplo fictício da plataforma do gatilho.
 */
export function buildLocalPreviewFallback(input: {
  gatilho: Trigger
  produtosCatalogo?: readonly ClientCheckoutProduct[]
  fonte: PreviewSource
  now?: Date
}): {
  exemplo: PreviewExample
  variaveisProduto: Record<string, string>
} {
  const { gatilho, fonte } = input
  const produtosCatalogo = input.produtosCatalogo ?? EMPTY_PRODUCTS
  const byId = new Map(produtosCatalogo.map(product => [product.id, product]))
  const orderedSelected: ClientCheckoutProduct[] = []
  for (const id of gatilho.produtoIds) {
    const found = byId.get(id)
    if (found) orderedSelected.push(found)
  }

  const firstProductName = orderedSelected[0]?.name ?? orderedSelected[0]?.externalId ?? null
  const variaveisProduto = computeSharedProductVariables(orderedSelected)
  const recoveryEvent = triggerToRecoveryEventType(gatilho.evento)

  const descricao =
    fonte === 'ficticio'
      ? 'Dados de exemplo'
      : recoveryEvent === null
        ? 'Dados de exemplo (este evento usa dados fictícios na prévia)'
        : orderedSelected.length > 0
          ? 'Dados de exemplo (buscando último lead deste produto...)'
          : 'Dados de exemplo (buscando último lead deste evento...)'

  return {
    exemplo: {
      origem: 'ficticio',
      descricao,
      campos: buildExampleLead(gatilho.evento, {
        productName: firstProductName,
        now: input.now,
        platform: gatilho.plataforma,
      }),
    },
    variaveisProduto,
  }
}

/**
 * Busca POST /api/automacoes/previa com debounce de 400 ms e AbortController
 * sempre que gatilho, produtos escolhidos ou fonte mudam. Guarda exemplo e
 * variaveisProduto para renderizar localmente a cada tecla via render.ts.
 */
export function useAutomationPreview({
  gatilho,
  produtosCatalogo = EMPTY_PRODUCTS,
  enabled = true,
}: UseAutomationPreviewOptions): UseAutomationPreviewResult {
  const [fonte, setFonte] = useState<PreviewSource>('auto')
  const [reloadTick, setReloadTick] = useState(0)
  const [fetched, setFetched] = useState<FetchedPreviewState | null>(null)
  const [fallbackDate] = useState(() => new Date())

  const productIdsKey = gatilho.produtoIds.join(',')
  const requestKey = `${gatilho.plataforma ?? ''}|${gatilho.evento}|${productIdsKey}|${fonte}|${reloadTick}`

  // Fallback imediato local (usado enquanto carrega a primeira vez ou em falha de rede)
  const localFallback = useMemo<{
    exemplo: PreviewExample
    variaveisProduto: Record<string, string>
  }>(
    () =>
      buildLocalPreviewFallback({
        gatilho: {
          plataforma: gatilho.plataforma,
          evento: gatilho.evento,
          produtoIds: gatilho.produtoIds,
        },
        produtosCatalogo,
        fonte,
        now: fallbackDate,
      }),
    [fallbackDate, fonte, gatilho.evento, gatilho.plataforma, gatilho.produtoIds, produtosCatalogo],
  )

  useEffect(() => {
    if (!enabled) return

    const controller = new AbortController()
    let active = true

    const parsedProductIds = productIdsKey
      ? productIdsKey.split(',').map(id => Number(id)).filter(id => Number.isInteger(id) && id > 0)
      : []

    const triggerPayload: Trigger = {
      plataforma: gatilho.plataforma,
      evento: gatilho.evento,
      produtoIds: parsedProductIds,
    }

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch('/api/automacoes/previa', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ gatilho: triggerPayload, fonte }),
            cache: 'no-store',
            signal: controller.signal,
          })

          const payload = (await response.json().catch(() => ({}))) as Partial<PreviewApiResponse> & {
            error?: string
          }

          if (!active || controller.signal.aborted) return

          if (!response.ok || !payload.exemplo) {
            setFetched({
              key: requestKey,
              exemplo: null,
              variaveisProduto: null,
              error: payload.error || 'Não foi possível carregar os dados da prévia.',
            })
            return
          }

          setFetched({
            key: requestKey,
            exemplo: payload.exemplo,
            variaveisProduto: payload.variaveisProduto ?? {},
            error: null,
          })
        } catch (err) {
          if (!active || (err instanceof DOMException && err.name === 'AbortError')) return
          setFetched({
            key: requestKey,
            exemplo: null,
            variaveisProduto: null,
            error: 'Não foi possível atualizar a prévia agora.',
          })
        }
      })()
    }, PREVIEW_DEBOUNCE_MS)

    return () => {
      active = false
      clearTimeout(timer)
      controller.abort()
    }
  }, [enabled, fonte, gatilho.evento, gatilho.plataforma, productIdsKey, requestKey])

  const isCurrent = fetched?.key === requestKey
  const exemplo = isCurrent && fetched.exemplo ? fetched.exemplo : localFallback.exemplo
  const variaveisProduto =
    isCurrent && fetched.variaveisProduto ? fetched.variaveisProduto : localFallback.variaveisProduto
  const loading = enabled && !isCurrent
  const error = isCurrent ? fetched.error : null

  const reload = useCallback(() => {
    setReloadTick(current => current + 1)
  }, [])

  const render = useCallback(
    (etapa: MessageStep, templateBody?: string | null): RenderResult =>
      renderAutomationStep(etapa, templateBody, exemplo.campos, variaveisProduto),
    [exemplo.campos, variaveisProduto],
  )

  return {
    fonte,
    setFonte,
    exemplo,
    variaveisProduto,
    loading,
    error,
    reload,
    render,
  }
}
