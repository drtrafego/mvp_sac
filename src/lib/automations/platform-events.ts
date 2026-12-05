import { formatBrazilianPhone } from '@/lib/phone'
import type { AutomationPlatform, AutomationTrigger } from './catalog'
import {
  mapHotmartAutomationEvent,
  type HotmartAutomationEventInput,
  type HotmartAutomationEventResult,
} from './hotmart-triggers'

export type PlatformEventTimeSource = 'payload' | 'recebimento'
export type PlatformAutomationEventResult = HotmartAutomationEventResult

// Fonte do instante de ocorrência do evento por plataforma:
// Hotmart, Kiwify e Zouti trazem data no payload; Greenn não traz e usa createdAt do recebimento (C3).
export const PLATFORM_EVENT_TIME_SOURCE: Record<AutomationPlatform, PlatformEventTimeSource> = {
  hotmart: 'payload',
  kiwify: 'payload',
  zouti: 'payload',
  greenn: 'recebimento',
  api_propria: 'payload',
}

// Gatilhos efetivamente suportados por plataforma no motor de automações.
export const PLATFORM_TRIGGER_SUPPORT: Record<AutomationPlatform, readonly AutomationTrigger[]> = {
  hotmart: [
    'boleto_gerado',
    'pix_gerado',
    'carrinho_abandonado',
    'cartao_recusado',
    'compra_cancelada',
    'compra_aprovada',
  ],
  kiwify: [
    'boleto_gerado',
    'pix_gerado',
    'carrinho_abandonado',
    'cartao_recusado',
    'compra_aprovada',
  ],
  greenn: [
    'boleto_gerado',
    'pix_gerado',
    'carrinho_abandonado',
    'cartao_recusado',
    'compra_aprovada',
  ],
  zouti: [
    'boleto_gerado',
    'pix_gerado',
    'carrinho_abandonado',
    'cartao_recusado',
    'compra_cancelada',
    'compra_aprovada',
  ],
  api_propria: [
    'boleto_gerado',
    'pix_gerado',
    'carrinho_abandonado',
    'cartao_recusado',
    'compra_cancelada',
    'compra_aprovada',
  ],
}

export function isTriggerAvailableOnPlatform(
  trigger: AutomationTrigger,
  platform: AutomationPlatform | null,
): boolean {
  if (platform === null) {
    return Object.values(PLATFORM_TRIGGER_SUPPORT).some(list => list.includes(trigger))
  }
  const supported = PLATFORM_TRIGGER_SUPPORT[platform]
  return Array.isArray(supported) ? supported.includes(trigger) : false
}

export interface KiwifyAutomationEventInput {
  webhookEventType?: string | null
  orderStatus?: string | null
  status?: string | null
  paymentMethod?: string | null
  checkoutLink?: string | null
}

export interface GreennAutomationEventInput {
  event?: string | null
  type?: string | null
  currentStatus?: string | null
  saleMethod?: string | null
  productMethod?: string | null
}

export interface ZoutiAutomationEventInput {
  id?: string | null
  event?: string | null
  type?: string | null
  status?: string | null
  step?: string | null
  paymentMethod?: string | null
}

export interface GreennStopContext {
  transactionId: string | null
  phone: string
  productId: string | null
}

const NO_TRIGGER: PlatformAutomationEventResult = {
  trigger: null,
  stopSignal: null,
  reason: 'evento_sem_gatilho',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asScalarString(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return null
}

export function extractKiwifyAutomationInput(payload: unknown): KiwifyAutomationEventInput {
  if (!isRecord(payload)) {
    return {
      webhookEventType: null,
      orderStatus: null,
      status: null,
      paymentMethod: null,
      checkoutLink: null,
    }
  }
  return {
    webhookEventType: asString(payload.webhook_event_type),
    orderStatus: asString(payload.order_status),
    status: asString(payload.status),
    paymentMethod: asString(payload.payment_method),
    checkoutLink: asString(payload.checkout_link),
  }
}

export function extractGreennAutomationInput(payload: unknown): GreennAutomationEventInput {
  if (!isRecord(payload)) {
    return {
      event: null,
      type: null,
      currentStatus: null,
      saleMethod: null,
      productMethod: null,
    }
  }
  const sale = isRecord(payload.sale) ? payload.sale : null
  const product = isRecord(payload.product) ? payload.product : null
  return {
    event: asString(payload.event),
    type: asString(payload.type),
    currentStatus: asString(payload.currentStatus),
    saleMethod: sale ? asString(sale.method) : null,
    productMethod: product ? asString(product.method) : null,
  }
}

export function extractZoutiAutomationInput(payload: unknown): ZoutiAutomationEventInput {
  if (!isRecord(payload)) {
    return {
      id: null,
      event: null,
      type: null,
      status: null,
      step: null,
      paymentMethod: null,
    }
  }
  const payment = isRecord(payload.payment) ? payload.payment : null
  const metadata = isRecord(payload.metadata) ? payload.metadata : null
  return {
    id: asString(payload.id),
    event: asString(payload.event),
    type: asString(payload.type),
    status: asString(payload.status),
    step: payload.step != null ? asScalarString(payload.step) : null,
    paymentMethod:
      (payment ? asString(payment.method) : null) ??
      asString(payload.payment_method) ??
      (metadata ? asString(metadata.payment_method) : null),
  }
}

/**
 * Extrai transação, telefone formatado e produto do payload da Greenn com a mesma
 * regra da rota de webhook, para aplicar paradas no ramo antecipado de reembolso (C4).
 */
export function extractGreennStopContext(payload: unknown): GreennStopContext {
  if (!isRecord(payload)) {
    return { transactionId: null, phone: '', productId: null }
  }
  const sale = isRecord(payload.sale) ? payload.sale : null
  const contract = isRecord(payload.contract) ? payload.contract : null
  const product = isRecord(payload.product) ? payload.product : null
  const client = isRecord(payload.client) ? payload.client : null
  const lead = isRecord(payload.lead) ? payload.lead : null
  const clientData = client ?? lead

  const rawCellphone = clientData ? asString(clientData.cellphone) ?? '' : ''
  const phone = formatBrazilianPhone(rawCellphone)
  const transactionId =
    (sale ? asString(sale.transaction) : null) ??
    (sale ? asScalarString(sale.id) : null) ??
    (contract ? asScalarString(contract.id) : null)
  const productId = product ? asScalarString(product.id) : null

  return { transactionId, phone, productId }
}

/**
 * Traduz um evento da Kiwify em gatilho do motor novo e/ou sinal de parada.
 * Mais estrito que o mapEventType legado:
 * - subscription_late fica sem gatilho;
 * - subscription_renewed aplica apenas parada 'pagamento' (sem boas-vindas, S2);
 * - subscription_canceled aplica parada 'reembolso' (S3);
 * - fallback por order_status só roda quando não há webhook_event_type.
 */
export function mapKiwifyAutomationEvent(
  input: KiwifyAutomationEventInput,
): PlatformAutomationEventResult {
  const rawEvent = (input.webhookEventType ?? '').trim().toLowerCase().replace(/\s+/g, '_')
  const abandonedStatus = (input.status ?? input.orderStatus ?? '').trim().toLowerCase()
  const isAbandoned =
    abandonedStatus === 'abandoned' ||
    (input.webhookEventType == null && input.checkoutLink != null)

  if (isAbandoned) {
    return { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }
  }

  if (rawEvent) {
    switch (rawEvent) {
      case 'billet_created':
        return { trigger: 'boleto_gerado', stopSignal: null, reason: null }
      case 'pix_created':
        return { trigger: 'pix_gerado', stopSignal: null, reason: null }
      case 'order_approved':
        return { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }
      case 'subscription_renewed':
        return { trigger: null, stopSignal: 'pagamento', reason: 'renovacao_de_assinatura' }
      case 'order_rejected':
        return { trigger: 'cartao_recusado', stopSignal: null, reason: null }
      case 'order_refunded':
      case 'chargeback':
      case 'subscription_canceled':
        return { trigger: null, stopSignal: 'reembolso', reason: null }
      case 'subscription_late':
        return NO_TRIGGER
      default:
        return NO_TRIGGER
    }
  }

  const orderStatus = (input.orderStatus ?? '').trim().toLowerCase()
  switch (orderStatus) {
    case 'paid':
    case 'approved':
      return { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }
    case 'refunded':
    case 'chargedback':
      return { trigger: null, stopSignal: 'reembolso', reason: null }
    case 'refused':
      return { trigger: 'cartao_recusado', stopSignal: null, reason: null }
    default:
      return NO_TRIGGER
  }
}

/**
 * Traduz um evento da Greenn em gatilho do motor novo e/ou sinal de parada.
 * Mais estrito que o legado:
 * - waiting_payment sem método explícito PIX ou BOLETO fica sem gatilho (S10);
 * - pending_payment e unpaid ficam sem gatilho (S10);
 * - refunded, chargeback e chargedback geram parada 'reembolso' (S4).
 */
export function mapGreennAutomationEvent(
  input: GreennAutomationEventInput,
): PlatformAutomationEventResult {
  const event = (input.event ?? '').trim()
  const type = (input.type ?? '').trim()

  if (event === 'checkoutAbandoned' || type === 'lead') {
    return { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }
  }

  if (event !== 'saleUpdated' && event !== 'contractUpdated') {
    return NO_TRIGGER
  }

  const currentStatus = (input.currentStatus ?? '').trim().toLowerCase()
  if (currentStatus === 'paid' || currentStatus === 'trialing') {
    return { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }
  }
  if (currentStatus === 'refused') {
    return { trigger: 'cartao_recusado', stopSignal: null, reason: null }
  }
  if (currentStatus === 'waiting_payment') {
    const method = (input.saleMethod ?? input.productMethod ?? '').trim().toUpperCase()
    if (method === 'PIX') {
      return { trigger: 'pix_gerado', stopSignal: null, reason: null }
    }
    if (method === 'BOLETO' || method === 'BILLET') {
      return { trigger: 'boleto_gerado', stopSignal: null, reason: null }
    }
    return NO_TRIGGER
  }
  if (
    currentStatus === 'refunded' ||
    currentStatus === 'chargeback' ||
    currentStatus === 'chargedback'
  ) {
    return { trigger: null, stopSignal: 'reembolso', reason: null }
  }

  return NO_TRIGGER
}

/**
 * Traduz um evento da Zouti em gatilho do motor novo e/ou sinal de parada.
 * Mais estrito que o legado:
 * - AWAITING_PAYMENT e UNPAID sem método explícito ficam sem gatilho (S10);
 * - CANCELED e CANCELLED disparam compra_cancelada (S9);
 * - REFUNDED, DISPUTED e CHARGEBACK aplicam parada 'reembolso'.
 */
export function mapZoutiAutomationEvent(
  input: ZoutiAutomationEventInput,
): PlatformAutomationEventResult {
  const isAbandoned =
    input.type === 'lead' ||
    input.event === 'checkoutAbandoned' ||
    input.event === 'abandoned_cart' ||
    (typeof input.id === 'string' && input.id.startsWith('ab_')) ||
    (input.step != null && input.status == null)

  if (isAbandoned) {
    return { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }
  }

  const status = (input.status ?? '').trim().toUpperCase()
  const method = (input.paymentMethod ?? '').trim().toUpperCase()

  if (!status) {
    return NO_TRIGGER
  }

  switch (status) {
    case 'PAID':
    case 'TRIAL':
      return { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }

    case 'AWAITING_PAYMENT':
    case 'UNPAID': {
      if (method === 'PIX') {
        return { trigger: 'pix_gerado', stopSignal: null, reason: null }
      }
      if (method === 'BOLETO') {
        return { trigger: 'boleto_gerado', stopSignal: null, reason: null }
      }
      if (method === 'CREDIT_CARD' || method === 'DEBIT_CARD') {
        return { trigger: 'cartao_recusado', stopSignal: null, reason: null }
      }
      return NO_TRIGGER
    }

    case 'CANCELED':
    case 'CANCELLED':
      return { trigger: 'compra_cancelada', stopSignal: null, reason: null }

    case 'REFUNDED':
    case 'DISPUTED':
    case 'CHARGEBACK':
      return { trigger: null, stopSignal: 'reembolso', reason: null }

    default:
      return NO_TRIGGER
  }
}

function extractHotmartAutomationInput(payload: unknown): HotmartAutomationEventInput {
  if (!isRecord(payload)) {
    return { event: null, status: null, paymentType: null, recurrenceNumber: null }
  }
  const data = isRecord(payload.data) ? payload.data : null
  const purchase = data && isRecord(data.purchase) ? data.purchase : null
  const payment = purchase && isRecord(purchase.payment) ? purchase.payment : null
  return {
    event: asString(payload.event),
    status: purchase ? asString(purchase.status) : null,
    paymentType: payment ? asString(payment.type) : null,
    recurrenceNumber: purchase ? asNumber(purchase.recurrence_number) : null,
  }
}

function mapApiPropriaAutomationEvent(payload: unknown): PlatformAutomationEventResult {
  if (!isRecord(payload)) return NO_TRIGGER
  const evento = asString(payload.evento)
  switch (evento) {
    case 'boleto_gerado':
    case 'pix_gerado':
    case 'carrinho_abandonado':
    case 'cartao_recusado':
    case 'compra_cancelada':
      return { trigger: evento, stopSignal: null, reason: null }
    case 'compra_aprovada':
      return { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }
    case 'reembolso':
      return { trigger: null, stopSignal: 'reembolso', reason: null }
    default:
      return NO_TRIGGER
  }
}

export function mapPlatformAutomationEvent(
  platform: AutomationPlatform,
  payload: unknown,
): PlatformAutomationEventResult {
  switch (platform) {
    case 'hotmart':
      return mapHotmartAutomationEvent(extractHotmartAutomationInput(payload))
    case 'kiwify':
      return mapKiwifyAutomationEvent(extractKiwifyAutomationInput(payload))
    case 'greenn':
      return mapGreennAutomationEvent(extractGreennAutomationInput(payload))
    case 'zouti':
      return mapZoutiAutomationEvent(extractZoutiAutomationInput(payload))
    case 'api_propria':
      return mapApiPropriaAutomationEvent(payload)
    default:
      return NO_TRIGGER
  }
}
