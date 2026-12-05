// Builders sintéticos sem PII para payloads de Kiwify, Greenn e Zouti (fatia 7).
// Não importa nada de src/lib/automations/platform-* para rodar também no main antes das edições (golden G.5).

export const FIXTURE_PHONE = '5511999990001'
export const FIXTURE_PHONE_ALT = '5511999990002'
export const FIXTURE_NAME = 'Maria Silva'
export const FIXTURE_EMAIL = 'maria.silva@example.com'
export const FIXTURE_CPF = '00000000000'

export interface KiwifyPayloadOverrides {
  abandoned?: boolean
  orderId?: string
  orderRef?: string
  webhookEventType?: string | null
  orderStatus?: string | null
  status?: string | null
  paymentMethod?: string | null
  installments?: number
  boletoUrl?: string | null
  boletoBarcode?: string | null
  boletoExpiryDate?: string | null
  pixCode?: string | null
  pixExpiration?: string | null
  createdAt?: string | null
  approvedDate?: string | null
  productId?: string | null
  productName?: string | null
  name?: string | null
  email?: string | null
  phone?: string | null
  amountCents?: number
  checkoutLink?: string | null
}

export function buildKiwifyPayload(
  overrides: KiwifyPayloadOverrides = {},
): Record<string, unknown> {
  if (overrides.abandoned) {
    return {
      id: overrides.orderId ?? 'KW-AB-0001',
      status: overrides.status !== undefined ? overrides.status : 'abandoned',
      name: overrides.name !== undefined ? overrides.name : FIXTURE_NAME,
      email: overrides.email !== undefined ? overrides.email : FIXTURE_EMAIL,
      phone: overrides.phone !== undefined ? overrides.phone : FIXTURE_PHONE,
      cpf: FIXTURE_CPF,
      product_id: overrides.productId !== undefined ? overrides.productId : 'KW-PROD-1',
      product_name: overrides.productName !== undefined ? overrides.productName : 'Curso Exemplo Kiwify',
      checkout_link: overrides.checkoutLink !== undefined ? overrides.checkoutLink : 'curso-exemplo-kw',
      created_at: overrides.createdAt !== undefined ? overrides.createdAt : '2026-12-07T13:00:00.000Z',
    }
  }

  const webhookEventType =
    overrides.webhookEventType !== undefined ? overrides.webhookEventType : 'billet_created'
  const paymentMethod =
    overrides.paymentMethod !== undefined
      ? overrides.paymentMethod
      : webhookEventType === 'pix_created'
        ? 'pix'
        : webhookEventType === 'order_rejected'
          ? 'credit_card'
          : 'boleto'
  const orderStatus =
    overrides.orderStatus !== undefined
      ? overrides.orderStatus
      : webhookEventType === 'order_approved' || webhookEventType === 'subscription_renewed'
        ? 'paid'
        : webhookEventType === 'order_rejected'
          ? 'refused'
          : webhookEventType === 'order_refunded'
            ? 'refunded'
            : webhookEventType === 'chargeback'
              ? 'chargedback'
              : 'waiting_payment'

  const isPix = paymentMethod === 'pix' || webhookEventType === 'pix_created'
  const isBoleto = paymentMethod === 'boleto' || webhookEventType === 'billet_created'

  const payload: Record<string, unknown> = {
    order_id: overrides.orderId ?? 'KW-TX-0001',
    order_ref: overrides.orderRef ?? 'KWREF001',
    order_status: orderStatus,
    payment_method: paymentMethod,
    installments: overrides.installments ?? 1,
    created_at: overrides.createdAt !== undefined ? overrides.createdAt : '2026-12-07 10:00',
    Product: {
      product_id: overrides.productId !== undefined ? overrides.productId : 'KW-PROD-1',
      product_name: overrides.productName !== undefined ? overrides.productName : 'Curso Exemplo Kiwify',
    },
    Customer: {
      full_name: overrides.name !== undefined ? overrides.name : FIXTURE_NAME,
      first_name: 'Maria',
      email: overrides.email !== undefined ? overrides.email : FIXTURE_EMAIL,
      mobile: overrides.phone !== undefined ? overrides.phone : FIXTURE_PHONE,
      CPF: FIXTURE_CPF,
      city: 'São Paulo',
      state: 'SP',
    },
    Commissions: {
      charge_amount: overrides.amountCents ?? 49700,
      my_commission: 42000,
    },
  }

  if (webhookEventType !== null) {
    payload.webhook_event_type = webhookEventType
  }
  if (overrides.status !== undefined && overrides.status !== null) {
    payload.status = overrides.status
  }
  if (overrides.approvedDate !== undefined && overrides.approvedDate !== null) {
    payload.approved_date = overrides.approvedDate
  }
  if (isBoleto) {
    payload.boleto_URL =
      overrides.boletoUrl !== undefined ? overrides.boletoUrl : 'https://exemplo.com/boleto/kw'
    payload.boleto_barcode =
      overrides.boletoBarcode !== undefined
        ? overrides.boletoBarcode
        : '23793381286000000000300000000400184340000049700'
    payload.boleto_expiry_date =
      overrides.boletoExpiryDate !== undefined ? overrides.boletoExpiryDate : '10/12/2026'
  }
  if (isPix) {
    payload.pix_code =
      overrides.pixCode !== undefined
        ? overrides.pixCode
        : '00020126580014BR.GOV.BCB.PIX0136kw-pix-teste'
    payload.pix_expiration =
      overrides.pixExpiration !== undefined ? overrides.pixExpiration : '08/12/2026 23:59'
  }

  return payload
}

export interface GreennPayloadOverrides {
  abandoned?: boolean
  event?: string | null
  type?: string | null
  currentStatus?: string | null
  saleMethod?: string | null
  productMethod?: string | null
  transaction?: string | null
  saleId?: string | number | null
  contractId?: string | number | null
  productId?: string | number | null
  productName?: string | null
  amountReais?: number
  name?: string | null
  email?: string | null
  phone?: string | null
  boletoBarcode?: string | null
  boletoUrl?: string | null
  boletoExpirationDate?: string | null
  pixCode?: string | null
  pixExpirationDate?: string | null
  omitSale?: boolean
}

export function buildGreennPayload(
  overrides: GreennPayloadOverrides = {},
): Record<string, unknown> {
  if (overrides.abandoned) {
    return {
      event: overrides.event !== undefined ? overrides.event : 'checkoutAbandoned',
      type: overrides.type !== undefined ? overrides.type : 'lead',
      product: {
        id: overrides.productId !== undefined ? overrides.productId : 'GR-PROD-1',
        name: overrides.productName !== undefined ? overrides.productName : 'Curso Exemplo Greenn',
        amount: overrides.amountReais ?? 497,
      },
      lead: {
        name: overrides.name !== undefined ? overrides.name : FIXTURE_NAME,
        email: overrides.email !== undefined ? overrides.email : FIXTURE_EMAIL,
        cellphone: overrides.phone !== undefined ? overrides.phone : FIXTURE_PHONE,
        step: 2,
      },
    }
  }

  const saleMethod = overrides.saleMethod !== undefined ? overrides.saleMethod : 'BOLETO'
  const currentStatus =
    overrides.currentStatus !== undefined ? overrides.currentStatus : 'waiting_payment'

  const product: Record<string, unknown> = {
    id: overrides.productId !== undefined ? overrides.productId : 'GR-PROD-1',
    name: overrides.productName !== undefined ? overrides.productName : 'Curso Exemplo Greenn',
    amount: overrides.amountReais ?? 497,
    type: 'TRANSACTION',
  }
  if (overrides.productMethod !== undefined && overrides.productMethod !== null) {
    product.method = overrides.productMethod
  }

  const payload: Record<string, unknown> = {
    event: overrides.event !== undefined ? overrides.event : 'saleUpdated',
    type: overrides.type !== undefined ? overrides.type : 'sale',
    currentStatus,
    product,
    client: {
      name: overrides.name !== undefined ? overrides.name : FIXTURE_NAME,
      email: overrides.email !== undefined ? overrides.email : FIXTURE_EMAIL,
      cellphone: overrides.phone !== undefined ? overrides.phone : FIXTURE_PHONE,
      cpf_cnpj: FIXTURE_CPF,
      city: 'São Paulo',
      state: 'SP',
    },
  }

  if (!overrides.omitSale) {
    const sale: Record<string, unknown> = {
      id: overrides.saleId !== undefined ? overrides.saleId : 'GR-SALE-0001',
      installments: 1,
    }
    if (overrides.transaction !== null) {
      sale.transaction = overrides.transaction ?? 'GR-TX-0001'
    }
    if (saleMethod !== null) {
      sale.method = saleMethod
    }
    if (saleMethod === 'BOLETO') {
      sale.boleto_barcode =
        overrides.boletoBarcode !== undefined
          ? overrides.boletoBarcode
          : '23793381286000000000300000000400184340000049700'
      sale.boleto_url =
        overrides.boletoUrl !== undefined ? overrides.boletoUrl : 'https://exemplo.com/boleto/gr'
      if (overrides.boletoExpirationDate !== null) {
        sale.boleto_expiration_date =
          overrides.boletoExpirationDate ?? '2026-12-10T23:59:00.000Z'
      }
    }
    if (saleMethod === 'PIX') {
      sale.qrcode =
        overrides.pixCode !== undefined
          ? overrides.pixCode
          : '00020126580014BR.GOV.BCB.PIX0136gr-pix-teste'
      if (overrides.pixExpirationDate !== null) {
        sale.pix_expiration_date = overrides.pixExpirationDate ?? '2026-12-08T23:59:00.000Z'
      }
    }
    payload.sale = sale
  }

  if (overrides.contractId !== undefined && overrides.contractId !== null) {
    payload.contract = { id: overrides.contractId }
  }

  return payload
}

export interface ZoutiPayloadOverrides {
  abandoned?: boolean
  id?: string | null
  orderId?: string | null
  event?: string | null
  type?: string | null
  status?: string | null
  step?: string | null
  paymentMethod?: string | null
  installments?: number
  productId?: string | null
  productName?: string | null
  amountCents?: number | null
  name?: string | null
  email?: string | null
  phone?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  boletoUrl?: string | null
  boletoBarcode?: string | null
  pixCode?: string | null
  expirationDate?: string | null
  omitCustomer?: boolean
  omitItems?: boolean
}

export function buildZoutiPayload(
  overrides: ZoutiPayloadOverrides = {},
): Record<string, unknown> {
  if (overrides.abandoned) {
    return {
      id: overrides.id !== undefined ? overrides.id : 'ab_ZT0001',
      type: overrides.type !== undefined ? overrides.type : 'lead',
      event: overrides.event !== undefined ? overrides.event : 'abandoned_cart',
      step: overrides.step !== undefined ? overrides.step : 'customer',
      created_at: overrides.createdAt !== undefined ? overrides.createdAt : '2026-12-07T13:00:00.000Z',
      items: [
        {
          product_id: overrides.productId !== undefined ? overrides.productId : 'ZT-PROD-1',
          name: overrides.productName !== undefined ? overrides.productName : 'Curso Exemplo Zouti',
          amount: overrides.amountCents ?? 49700,
          quantity: 1,
        },
      ],
      lead: {
        name: overrides.name !== undefined ? overrides.name : FIXTURE_NAME,
        email: overrides.email !== undefined ? overrides.email : FIXTURE_EMAIL,
        phone: overrides.phone !== undefined ? overrides.phone : FIXTURE_PHONE,
      },
    }
  }

  const paymentMethod = overrides.paymentMethod !== undefined ? overrides.paymentMethod : 'BOLETO'
  const status = overrides.status !== undefined ? overrides.status : 'AWAITING_PAYMENT'

  const payment: Record<string, unknown> = {
    installments: overrides.installments ?? 1,
  }
  if (paymentMethod !== null) {
    payment.method = paymentMethod
  }
  if (paymentMethod === 'BOLETO') {
    payment.boleto_barcode =
      overrides.boletoBarcode !== undefined
        ? overrides.boletoBarcode
        : '23793381286000000000300000000400184340000049700'
    payment.boleto_url =
      overrides.boletoUrl !== undefined ? overrides.boletoUrl : 'https://exemplo.com/boleto/zt'
    if (overrides.expirationDate !== null) {
      payment.expiration_date = overrides.expirationDate ?? '2026-12-10T23:59:00.000Z'
    }
  }
  if (paymentMethod === 'PIX') {
    payment.pix_code =
      overrides.pixCode !== undefined
        ? overrides.pixCode
        : '00020126580014BR.GOV.BCB.PIX0136zt-pix-teste'
    if (overrides.expirationDate !== null) {
      payment.expiration_date = overrides.expirationDate ?? '2026-12-08T23:59:00.000Z'
    }
  }

  const payload: Record<string, unknown> = {
    id: overrides.id !== undefined ? overrides.id : 'ZT-ORD-0001',
    status,
    created_at: overrides.createdAt !== undefined ? overrides.createdAt : '2026-12-07T13:00:00.000Z',
    payment,
  }

  if (overrides.orderId !== undefined && overrides.orderId !== null) {
    payload.order_id = overrides.orderId
  }
  if (overrides.event !== undefined && overrides.event !== null) {
    payload.event = overrides.event
  }
  if (overrides.type !== undefined && overrides.type !== null) {
    payload.type = overrides.type
  }
  if (overrides.step !== undefined && overrides.step !== null) {
    payload.step = overrides.step
  }
  if (overrides.updatedAt !== undefined && overrides.updatedAt !== null) {
    payload.updated_at = overrides.updatedAt
  }
  if (overrides.amountCents !== null) {
    payload.amount_total = overrides.amountCents ?? 49700
  }
  if (!overrides.omitItems) {
    payload.items = [
      {
        product_id: overrides.productId !== undefined ? overrides.productId : 'ZT-PROD-1',
        name: overrides.productName !== undefined ? overrides.productName : 'Curso Exemplo Zouti',
        amount: overrides.amountCents ?? 49700,
        quantity: 1,
      },
    ]
  }
  if (!overrides.omitCustomer) {
    payload.customer = {
      name: overrides.name !== undefined ? overrides.name : FIXTURE_NAME,
      email: overrides.email !== undefined ? overrides.email : FIXTURE_EMAIL,
      phone: overrides.phone !== undefined ? overrides.phone : FIXTURE_PHONE,
      document: FIXTURE_CPF,
      city: 'São Paulo',
      state: 'SP',
    }
  }

  return payload
}
