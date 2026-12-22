import type { AutomationTrigger } from './catalog'

export interface HotmartAutomationEventInput {
  event: string | null | undefined
  status?: string | null
  paymentType?: string | null
  recurrenceNumber?: number | null
}

export interface HotmartAutomationEventResult {
  trigger: AutomationTrigger | null
  stopSignal: 'pagamento' | 'reembolso' | null
  reason: string | null
}

// Mesmos aliases legados do webhook Hotmart para manter compatibilidade com payloads pré-2.0.0.
const HOTMART_LEGACY_ALIASES: Record<string, string> = {
  ABANDONED_CART: 'PURCHASE_OUT_OF_SHOPPING_CART',
  BILLET_PRINTED: 'PURCHASE_BILLET_PRINTED',
  WAITING_PAYMENT: 'PURCHASE_BILLET_PRINTED',
  PURCHASE_WAITING_PAYMENT: 'PURCHASE_BILLET_PRINTED',
}

/**
 * Traduz um evento da Hotmart em gatilho do motor novo e/ou sinal de parada.
 *
 * Propositalmente mais estrito que o mapHotmartEvent legado (C10):
 * - UNDER_ANALISYS não vira cartão recusado (análise não é recusa)
 * - PURCHASE_DELAYED não vira boleto (recorrência atrasada fica sem gatilho)
 * - PURCHASE_CANCELED e PURCHASE_EXPIRED disparam compra_cancelada em vez de cartao_recusado
 * - Renovação de assinatura (recurrenceNumber > 1) mantém o sinal de parada por pagamento, mas não dispara boas-vindas (S14)
 */
export function mapHotmartAutomationEvent(
  input: HotmartAutomationEventInput,
): HotmartAutomationEventResult {
  const rawEvent = input.event?.trim().toUpperCase() ?? ''
  if (!rawEvent) {
    return { trigger: null, stopSignal: null, reason: 'evento_sem_gatilho' }
  }

  const event = HOTMART_LEGACY_ALIASES[rawEvent] ?? rawEvent
  const status = (input.status ?? '').trim().toUpperCase()
  const paymentType = (input.paymentType ?? '').trim().toUpperCase()

  switch (event) {
    case 'PURCHASE_APPROVED':
    case 'PURCHASE_COMPLETE': {
      if (status === '' || status === 'APPROVED' || status === 'COMPLETE' || status === 'COMPLETED') {
        if (Number(input.recurrenceNumber) > 1) {
          return {
            trigger: null,
            stopSignal: 'pagamento',
            reason: 'renovacao_de_assinatura',
          }
        }
        return { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }
      }

      if (
        status === 'NO_FUNDS' ||
        status === 'BLOCKED' ||
        status === 'REFUSED' ||
        status === 'RECUSADO'
      ) {
        return { trigger: 'cartao_recusado', stopSignal: null, reason: null }
      }

      return { trigger: null, stopSignal: null, reason: `status_sem_gatilho:${status}` }
    }

    case 'PURCHASE_BILLET_PRINTED':
      return {
        trigger: paymentType === 'PIX' ? 'pix_gerado' : 'boleto_gerado',
        stopSignal: null,
        reason: null,
      }

    case 'PURCHASE_OUT_OF_SHOPPING_CART':
      return { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }

    case 'PURCHASE_CANCELED':
    case 'PURCHASE_EXPIRED':
      return { trigger: 'compra_cancelada', stopSignal: null, reason: null }

    case 'PURCHASE_REFUNDED':
    case 'PURCHASE_CHARGEBACK':
    case 'PURCHASE_PROTEST':
      return { trigger: null, stopSignal: 'reembolso', reason: null }

    case 'PURCHASE_DELAYED':
      return {
        trigger: null,
        stopSignal: null,
        reason: 'recorrencia_atrasada_sem_gatilho',
      }

    default:
      return { trigger: null, stopSignal: null, reason: 'evento_sem_gatilho' }
  }
}
