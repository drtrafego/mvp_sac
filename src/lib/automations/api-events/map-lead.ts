// Mapeamento puro de um evento validado da API própria para os valores de recovery_leads.
import { formatBrazilianPhone } from '@/lib/phone'
import { hasExplicitWhatsAppConsent } from '@/lib/recovery-sequence-policy'
import type { AutomationTrigger } from '../catalog'
import { API_EVENT_PLATFORM } from './constants'
import type { ApiEventInput, ApiPaymentForma } from './contract'
import type { ApiEventName } from './fields'

export const EVENT_TYPE_BY_API_EVENT: Record<ApiEventName, string> = {
  boleto_gerado: 'boleto',
  pix_gerado: 'pix',
  carrinho_abandonado: 'carrinho_abandonado',
  cartao_recusado: 'cartao_recusado',
  compra_cancelada: 'compra_cancelada',
  compra_aprovada: 'compra_aprovada',
  reembolso: 'disputa',
}

export const PRIORITY_BY_EVENT_TYPE: Record<string, number> = {
  cartao_recusado: 3,
  boleto: 2,
  pix: 2,
  carrinho_abandonado: 1,
  compra_cancelada: 0,
  compra_aprovada: 0,
  disputa: 0,
}

export const PAYMENT_TYPE_BY_FORMA: Record<ApiPaymentForma, string> = {
  boleto: 'boleto',
  pix: 'pix',
  cartao_credito: 'credit_card',
  cartao_debito: 'debit_card',
  outro: 'outro',
}

export function stopSignalFor(evento: ApiEventName): 'pagamento' | 'reembolso' | null {
  if (evento === 'compra_aprovada') return 'pagamento'
  if (evento === 'reembolso') return 'reembolso'
  return null
}

export function triggerFor(evento: ApiEventName): AutomationTrigger | null {
  if (evento === 'reembolso') return null
  return evento
}

export interface ApiLeadInsertValues {
  companyId: number
  platform: typeof API_EVENT_PLATFORM
  eventType: string
  phone: string
  name: string | null
  email: string | null
  cpfCnpj: string | null
  city: string | null
  state: string | null
  productId: string
  productName: string | null
  productValue: number | null
  transactionId: string
  paymentType: string | null
  installments: number | null
  boletoCode: string | null
  boletoUrl: string | null
  boletoExpiry: Date | null
  pixCode: string | null
  pixExpiry: Date | null
  checkoutUrl: string | null
  orderDate: Date
  approvedDate: Date | null
  priority: number
  status: 'completed' | 'pending'
  whatsappConsentStatus: 'opted_in' | 'unknown'
  rawPayload: ApiEventInput
}

export function buildLeadValues(
  input: ApiEventInput,
  ctx: { companyId: number; now: Date },
): ApiLeadInsertValues {
  const eventType = EVENT_TYPE_BY_API_EVENT[input.evento]
  const occurredAt = input.ocorrido_em
    ? new Date(input.ocorrido_em)
    : new Date(ctx.now.getTime())
  const consentGranted = hasExplicitWhatsAppConsent({
    consentimento_whatsapp: input.cliente.consentimento_whatsapp === true,
  })

  return {
    companyId: ctx.companyId,
    platform: API_EVENT_PLATFORM,
    eventType,
    phone: formatBrazilianPhone(input.cliente.telefone),
    name: input.cliente.nome ?? null,
    email: input.cliente.email ?? null,
    cpfCnpj: input.cliente.documento ?? null,
    city: input.cliente.cidade ?? null,
    state: input.cliente.estado ?? null,
    productId: input.produto.id,
    productName: input.produto.nome ?? null,
    productValue: input.valor_centavos ?? null,
    transactionId: input.transacao,
    paymentType: input.pagamento?.forma ? PAYMENT_TYPE_BY_FORMA[input.pagamento.forma] : null,
    installments: input.pagamento?.parcelas ?? null,
    boletoCode: input.pagamento?.boleto_codigo ?? null,
    boletoUrl: input.pagamento?.boleto_url ?? null,
    boletoExpiry: input.pagamento?.boleto_validade
      ? new Date(input.pagamento.boleto_validade)
      : null,
    pixCode: input.pagamento?.pix_codigo ?? null,
    pixExpiry: input.pagamento?.pix_validade ? new Date(input.pagamento.pix_validade) : null,
    checkoutUrl: input.checkout_url ?? null,
    orderDate: occurredAt,
    approvedDate: input.evento === 'compra_aprovada' ? new Date(occurredAt.getTime()) : null,
    priority: PRIORITY_BY_EVENT_TYPE[eventType] ?? 0,
    status: input.evento === 'compra_aprovada' ? 'completed' : 'pending',
    whatsappConsentStatus: consentGranted ? 'opted_in' : 'unknown',
    rawPayload: input,
  }
}
