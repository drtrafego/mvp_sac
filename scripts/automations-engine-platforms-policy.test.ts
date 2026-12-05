import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ENGINE_PLATFORMS,
  LEGACY_EVENT_TYPE_BY_TRIGGER,
  validateActivation,
  type ActivationValidationInput,
} from '../src/lib/automations/activation-validate'
import {
  AUTOMATION_PLATFORMS,
  AUTOMATION_TRIGGERS,
  AUTOMATION_TRIGGERS_CATALOG,
  PLATFORM_VARIABLE_WARNINGS,
  isTriggerAvailableOnPlatform as isTriggerAvailableInCatalog,
  type AutomationPlatform,
} from '../src/lib/automations/catalog'
import { buildExampleLead } from '../src/lib/automations/example-lead'
import {
  PLATFORM_EVENT_TIME_SOURCE,
  PLATFORM_TRIGGER_SUPPORT,
  extractGreennStopContext,
  isTriggerAvailableOnPlatform,
  mapGreennAutomationEvent,
  mapKiwifyAutomationEvent,
  mapPlatformAutomationEvent,
  mapZoutiAutomationEvent,
  type PlatformAutomationEventResult,
} from '../src/lib/automations/platform-events'
import type { FlowSave } from '../src/lib/automations/schemas'
import { FIXTURE_PHONE } from './automations-platform-payloads'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STEP_KEY_1 = '11111111-1111-4111-8111-111111111111'

const NO_TRIGGER: PlatformAutomationEventResult = {
  trigger: null,
  stopSignal: null,
  reason: 'evento_sem_gatilho',
}

// =====================================================================
// Cópias LITERAIS dos mapEventType legados das 3 rotas para PLT-PAR
// =====================================================================

// Origem: src/app/api/webhooks/kiwify/[slug]/route.ts linhas 373-449
function legacyKiwifyIsAbandoned(body: {
  status?: string
  order_status?: string
  webhook_event_type?: string
  checkout_link?: string
}): boolean {
  const st = (body.status ?? body.order_status ?? '').trim().toLowerCase()
  if (st === 'abandoned') return true
  return body.webhook_event_type == null && body.checkout_link != null
}

function legacyKiwifyMapEventType(body: {
  status?: string
  order_status?: string
  webhook_event_type?: string
  payment_method?: string
  checkout_link?: string
}): string | null {
  if (legacyKiwifyIsAbandoned(body)) return 'carrinho_abandonado'
  const evt = (body.webhook_event_type ?? '').trim().toLowerCase().replace(/\s+/g, '_')
  const status = (body.order_status ?? '').trim().toLowerCase()
  const method = (body.payment_method ?? '').trim().toLowerCase()
  switch (evt) {
    case 'billet_created':
      return 'boleto'
    case 'pix_created':
      return 'pix'
    case 'order_approved':
      return 'compra_aprovada'
    case 'order_rejected':
      return 'cartao_recusado'
    case 'order_refunded':
    case 'chargeback':
      return 'disputa'
    case 'subscription_renewed':
      return 'compra_aprovada'
    case 'subscription_late':
      if (method === 'pix') return 'pix'
      if (method === 'boleto') return 'boleto'
      return 'cartao_recusado'
    case 'subscription_canceled':
      return 'disputa'
    default:
      break
  }
  switch (status) {
    case 'paid':
    case 'approved':
      return 'compra_aprovada'
    case 'waiting_payment':
      if (method === 'pix') return 'pix'
      if (method === 'boleto') return 'boleto'
      return 'cartao_recusado'
    case 'refused':
    case 'canceled':
    case 'cancelled':
      return 'cartao_recusado'
    case 'refunded':
    case 'refund_requested':
    case 'pending_refund':
    case 'chargedback':
      return 'disputa'
    default:
      return null
  }
}

// Origem: src/app/api/webhooks/greenn/[slug]/route.ts linhas 123-140
function legacyGreennMapEventType(body: {
  event?: string
  type?: string
  currentStatus?: string
  product?: { method?: string }
  sale?: { method?: string }
}): string | null {
  const { event, type, currentStatus, product, sale } = body
  if (event === 'checkoutAbandoned' || type === 'lead') return 'carrinho_abandonado'
  if (event === 'saleUpdated' || event === 'contractUpdated') {
    if (currentStatus === 'paid' || currentStatus === 'trialing') return 'compra_aprovada'
    if (
      currentStatus === 'refused' ||
      currentStatus === 'pending_payment' ||
      currentStatus === 'unpaid'
    ) {
      return 'cartao_recusado'
    }
    if (currentStatus === 'waiting_payment') {
      const method = (sale?.method ?? product?.method ?? '').toUpperCase()
      return method === 'PIX' ? 'pix' : 'boleto'
    }
  }
  return null
}

// Origem: src/app/api/webhooks/zouti/[slug]/route.ts linhas 216-259
function legacyZoutiMapEventType(body: {
  id?: string
  event?: string
  type?: string
  status?: string
  step?: string
  payment?: { method?: string }
  payment_method?: string
  metadata?: { payment_method?: string }
}): string | null {
  const isAbandoned =
    body.type === 'lead' ||
    body.event === 'checkoutAbandoned' ||
    body.event === 'abandoned_cart' ||
    (typeof body.id === 'string' && body.id.startsWith('ab_')) ||
    (body.step != null && body.status == null)
  if (isAbandoned) return 'carrinho_abandonado'
  const status = (body.status ?? '').toUpperCase()
  const method = (
    body.payment?.method ??
    body.payment_method ??
    body.metadata?.payment_method ??
    ''
  ).toUpperCase()
  if (!status) return null
  switch (status) {
    case 'PAID':
    case 'TRIAL':
      return 'compra_aprovada'
    case 'AWAITING_PAYMENT':
    case 'UNPAID': {
      if (method === 'PIX') return 'pix'
      if (method === 'BOLETO') return 'boleto'
      if (method === 'CREDIT_CARD' || method === 'DEBIT_CARD') return 'cartao_recusado'
      return 'boleto'
    }
    case 'CANCELED':
    case 'CANCELLED':
      if (method === 'CREDIT_CARD' || method === 'DEBIT_CARD') return 'cartao_recusado'
      return 'disputa'
    case 'REFUNDED':
    case 'DISPUTED':
    case 'CHARGEBACK':
      return 'disputa'
    default:
      return null
  }
}

function makeFlow(overrides: Partial<FlowSave> = {}): FlowSave {
  return {
    revisao: 1,
    nome: 'Automação teste',
    gatilho: {
      plataforma: 'kiwify',
      evento: 'boleto_gerado',
      produtoIds: [],
    },
    regras: {
      janela: null,
      pararQuando: { pagamento: true, reembolso: true, resposta: false },
      maxPor24h: 2,
    },
    etapas: [
      {
        chave: STEP_KEY_1,
        esperarMinutos: 30,
        ativo: true,
        tipo: 'texto',
        texto: 'Oi {primeiro_nome}, seu boleto está em aberto.',
      },
    ],
    ...overrides,
  }
}

function makeActivationInput(
  overrides: Partial<ActivationValidationInput> = {},
): ActivationValidationInput {
  return {
    flow: makeFlow(),
    ruleId: 10,
    whatsappProvider: 'uazapi',
    modelosLocaisAprovados: new Set<string>(),
    outrasRegrasAtivas: [],
    produtosDaRegra: [],
    sequenciaAntiga: null,
    motor: 'ligado',
    ...overrides,
  }
}

describe('Política pura multiplataforma (PLT-1 a PLT-8, PLT-PAR, CAT, ACT-7a)', () => {
  test('PLT-1: tabela verdade completa da Kiwify e entradas defensivas', () => {
    const cases: Array<[Record<string, unknown>, PlatformAutomationEventResult]> = [
      [{ webhook_event_type: 'billet_created' }, { trigger: 'boleto_gerado', stopSignal: null, reason: null }],
      [{ webhook_event_type: 'pix_created' }, { trigger: 'pix_gerado', stopSignal: null, reason: null }],
      [{ webhook_event_type: 'order_approved' }, { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }],
      [{ webhook_event_type: 'subscription_renewed' }, { trigger: null, stopSignal: 'pagamento', reason: 'renovacao_de_assinatura' }],
      [{ webhook_event_type: 'subscription renewed' }, { trigger: null, stopSignal: 'pagamento', reason: 'renovacao_de_assinatura' }],
      [{ webhook_event_type: 'order_rejected' }, { trigger: 'cartao_recusado', stopSignal: null, reason: null }],
      [{ webhook_event_type: 'order_refunded' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ webhook_event_type: 'chargeback' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ webhook_event_type: 'subscription_canceled' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ webhook_event_type: 'subscription_late', payment_method: 'pix' }, NO_TRIGGER],
      [{ webhook_event_type: 'subscription_late', payment_method: 'boleto' }, NO_TRIGGER],
      [{ webhook_event_type: 'subscription late', payment_method: 'credit_card' }, NO_TRIGGER],
      [{ status: 'abandoned' }, { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }],
      [{ checkout_link: 'slug-teste' }, { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }],
      // Fallback por order_status só sem webhook_event_type
      [{ order_status: 'paid' }, { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }],
      [{ order_status: 'approved' }, { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }],
      [{ order_status: 'refunded' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ order_status: 'chargedback' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ order_status: 'refused' }, { trigger: 'cartao_recusado', stopSignal: null, reason: null }],
      [{ order_status: 'waiting_payment', payment_method: 'pix' }, NO_TRIGGER],
      [{ order_status: 'waiting_payment', payment_method: 'boleto' }, NO_TRIGGER],
      [{ order_status: 'canceled' }, NO_TRIGGER],
      [{ order_status: 'cancelled' }, NO_TRIGGER],
      [{ order_status: 'unknown' }, NO_TRIGGER],
      // Com webhook_event_type desconhecido ou subscription_late, NÃO faz fallback para order_status
      [{ webhook_event_type: 'subscription_late', order_status: 'paid' }, NO_TRIGGER],
      [{ webhook_event_type: 'evento_desconhecido', order_status: 'paid' }, NO_TRIGGER],
    ]

    for (const [payload, expected] of cases) {
      assert.deepEqual(
        mapPlatformAutomationEvent('kiwify', payload),
        expected,
        `Kiwify falhou para ${JSON.stringify(payload)}`,
      )
    }

    for (const weird of [null, undefined, {}, [], 'texto', 123, { webhook_event_type: 99 }]) {
      assert.deepEqual(mapPlatformAutomationEvent('kiwify', weird), NO_TRIGGER)
    }
  })

  test('PLT-2: tabela verdade completa da Greenn e entradas defensivas', () => {
    const cases: Array<[Record<string, unknown>, PlatformAutomationEventResult]> = [
      [{ event: 'checkoutAbandoned' }, { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }],
      [{ type: 'lead' }, { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }],
      [{ event: 'saleUpdated', currentStatus: 'paid' }, { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }],
      [{ event: 'contractUpdated', currentStatus: 'trialing' }, { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }],
      [{ event: 'saleUpdated', currentStatus: 'refused' }, { trigger: 'cartao_recusado', stopSignal: null, reason: null }],
      [{ event: 'saleUpdated', currentStatus: 'waiting_payment', sale: { method: 'PIX' } }, { trigger: 'pix_gerado', stopSignal: null, reason: null }],
      [{ event: 'saleUpdated', currentStatus: 'waiting_payment', product: { method: 'PIX' } }, { trigger: 'pix_gerado', stopSignal: null, reason: null }],
      [{ event: 'saleUpdated', currentStatus: 'waiting_payment', sale: { method: 'BOLETO' } }, { trigger: 'boleto_gerado', stopSignal: null, reason: null }],
      [{ event: 'saleUpdated', currentStatus: 'waiting_payment', product: { method: 'BOLETO' } }, { trigger: 'boleto_gerado', stopSignal: null, reason: null }],
      [{ event: 'saleUpdated', currentStatus: 'waiting_payment', sale: { method: 'PIX' }, product: { method: 'BOLETO' } }, { trigger: 'pix_gerado', stopSignal: null, reason: null }],
      [{ event: 'saleUpdated', currentStatus: 'waiting_payment' }, NO_TRIGGER],
      [{ event: 'saleUpdated', currentStatus: 'waiting_payment', sale: { method: 'CREDIT_CARD' } }, NO_TRIGGER],
      [{ event: 'saleUpdated', currentStatus: 'pending_payment' }, NO_TRIGGER],
      [{ event: 'saleUpdated', currentStatus: 'unpaid' }, NO_TRIGGER],
      [{ event: 'saleUpdated', currentStatus: 'refunded' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ event: 'saleUpdated', currentStatus: 'chargeback' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ event: 'contractUpdated', currentStatus: 'chargedback' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ event: 'otherEvent', currentStatus: 'paid' }, NO_TRIGGER],
    ]

    for (const [payload, expected] of cases) {
      assert.deepEqual(
        mapPlatformAutomationEvent('greenn', payload),
        expected,
        `Greenn falhou para ${JSON.stringify(payload)}`,
      )
    }

    for (const weird of [null, undefined, {}, [], 'texto', 42, { event: 1, sale: [] }]) {
      assert.deepEqual(mapPlatformAutomationEvent('greenn', weird), NO_TRIGGER)
    }
  })

  test('PLT-3: tabela verdade completa da Zouti e entradas defensivas', () => {
    const cases: Array<[Record<string, unknown>, PlatformAutomationEventResult]> = [
      [{ type: 'lead' }, { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }],
      [{ event: 'checkoutAbandoned' }, { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }],
      [{ event: 'abandoned_cart' }, { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }],
      [{ id: 'ab_12345' }, { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }],
      [{ step: 'customer' }, { trigger: 'carrinho_abandonado', stopSignal: null, reason: null }],
      [{ status: 'PAID' }, { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }],
      [{ status: 'TRIAL' }, { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null }],
      [{ status: 'AWAITING_PAYMENT', payment: { method: 'PIX' } }, { trigger: 'pix_gerado', stopSignal: null, reason: null }],
      [{ status: 'UNPAID', payment_method: 'PIX' }, { trigger: 'pix_gerado', stopSignal: null, reason: null }],
      [{ status: 'AWAITING_PAYMENT', payment: { method: 'BOLETO' } }, { trigger: 'boleto_gerado', stopSignal: null, reason: null }],
      [{ status: 'UNPAID', metadata: { payment_method: 'BOLETO' } }, { trigger: 'boleto_gerado', stopSignal: null, reason: null }],
      [{ status: 'AWAITING_PAYMENT', payment: { method: 'CREDIT_CARD' } }, { trigger: 'cartao_recusado', stopSignal: null, reason: null }],
      [{ status: 'UNPAID', payment: { method: 'DEBIT_CARD' } }, { trigger: 'cartao_recusado', stopSignal: null, reason: null }],
      [{ status: 'AWAITING_PAYMENT' }, NO_TRIGGER],
      [{ status: 'UNPAID' }, NO_TRIGGER],
      [{ status: 'CANCELED' }, { trigger: 'compra_cancelada', stopSignal: null, reason: null }],
      [{ status: 'CANCELLED', payment: { method: 'CREDIT_CARD' } }, { trigger: 'compra_cancelada', stopSignal: null, reason: null }],
      [{ status: 'REFUNDED' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ status: 'DISPUTED' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ status: 'CHARGEBACK' }, { trigger: null, stopSignal: 'reembolso', reason: null }],
      [{ status: 'UNKNOWN' }, NO_TRIGGER],
    ]

    for (const [payload, expected] of cases) {
      assert.deepEqual(
        mapPlatformAutomationEvent('zouti', payload),
        expected,
        `Zouti falhou para ${JSON.stringify(payload)}`,
      )
    }

    for (const weird of [null, undefined, {}, [], 'texto', 0, { status: 99, payment: 'x' }]) {
      assert.deepEqual(mapPlatformAutomationEvent('zouti', weird), NO_TRIGGER)
    }
  })

  test('PLT-PAR: paridade entre mapeadores do motor e cópias literais do legado nas 3 plataformas', () => {
    // 1) Kiwify grid
    const kiwifyEvents = [
      undefined,
      'billet_created',
      'pix_created',
      'order_approved',
      'order_rejected',
      'order_refunded',
      'chargeback',
      'subscription_renewed',
      'subscription_late',
      'subscription_canceled',
      'unknown_evt',
    ]
    const kiwifyStatuses = [
      undefined,
      'paid',
      'approved',
      'waiting_payment',
      'refused',
      'canceled',
      'cancelled',
      'refunded',
      'chargedback',
    ]
    const kiwifyMethods = [undefined, 'pix', 'boleto', 'credit_card']

    for (const evt of kiwifyEvents) {
      for (const orderStatus of kiwifyStatuses) {
        for (const paymentMethod of kiwifyMethods) {
          const payload = {
            webhook_event_type: evt,
            order_status: orderStatus,
            payment_method: paymentMethod,
          }
          const motor = mapPlatformAutomationEvent('kiwify', payload)
          const legacy = legacyKiwifyMapEventType(payload)
          if (motor.trigger !== null) {
            assert.equal(
              legacy,
              LEGACY_EVENT_TYPE_BY_TRIGGER[motor.trigger],
              `Kiwify paridade de gatilho falhou para ${JSON.stringify(payload)}`,
            )
          }
          if (motor.stopSignal === 'pagamento') {
            assert.equal(
              legacy,
              'compra_aprovada',
              `Kiwify paridade de parada pagamento falhou para ${JSON.stringify(payload)}`,
            )
          }
          if (motor.stopSignal === 'reembolso') {
            assert.equal(
              legacy,
              'disputa',
              `Kiwify paridade de parada reembolso falhou para ${JSON.stringify(payload)}`,
            )
          }
        }
      }
    }
    // Exceção de rigor: subscription_late é mapeado pelo legado, mas fica fora no motor (M8)
    assert.equal(
      legacyKiwifyMapEventType({ webhook_event_type: 'subscription_late', payment_method: 'pix' }),
      'pix',
    )
    assert.equal(
      mapPlatformAutomationEvent('kiwify', { webhook_event_type: 'subscription_late', payment_method: 'pix' }).trigger,
      null,
    )

    // 2) Greenn grid
    const greennEvents = [undefined, 'checkoutAbandoned', 'saleUpdated', 'contractUpdated', 'other']
    const greennTypes = [undefined, 'lead', 'sale', 'contract']
    const greennStatuses = [
      undefined,
      'paid',
      'trialing',
      'refused',
      'pending_payment',
      'unpaid',
      'waiting_payment',
      'refunded',
      'chargeback',
      'chargedback',
    ]
    const greennMethods = [undefined, 'PIX', 'BOLETO', 'CREDIT_CARD']

    for (const event of greennEvents) {
      for (const type of greennTypes) {
        for (const currentStatus of greennStatuses) {
          for (const method of greennMethods) {
            const payload = {
              event,
              type,
              currentStatus,
              sale: method ? { method } : undefined,
            }
            const motor = mapPlatformAutomationEvent('greenn', payload)
            const legacy = legacyGreennMapEventType(payload)
            const isGreennRefundException =
              (event === 'saleUpdated' || event === 'contractUpdated') &&
              type !== 'lead' &&
              (currentStatus === 'refunded' ||
                currentStatus === 'chargeback' ||
                currentStatus === 'chargedback')

            if (motor.trigger !== null) {
              assert.equal(
                legacy,
                LEGACY_EVENT_TYPE_BY_TRIGGER[motor.trigger],
                `Greenn paridade de gatilho falhou para ${JSON.stringify(payload)}`,
              )
            }
            if (motor.stopSignal === 'pagamento') {
              assert.equal(legacy, 'compra_aprovada')
            }
            if (motor.stopSignal === 'reembolso' && !isGreennRefundException) {
              assert.equal(legacy, 'disputa')
            }
            if (isGreennRefundException) {
              assert.equal(legacy, null)
              assert.equal(motor.stopSignal, 'reembolso')
            }
          }
        }
      }
    }

    // 3) Zouti grid
    const zoutiStatuses = [
      undefined,
      'PAID',
      'TRIAL',
      'AWAITING_PAYMENT',
      'UNPAID',
      'CANCELED',
      'CANCELLED',
      'REFUNDED',
      'DISPUTED',
      'CHARGEBACK',
    ]
    const zoutiMethods = [undefined, 'PIX', 'BOLETO', 'CREDIT_CARD', 'DEBIT_CARD']

    for (const status of zoutiStatuses) {
      for (const method of zoutiMethods) {
        const payload = {
          status,
          payment: method ? { method } : undefined,
        }
        const motor = mapPlatformAutomationEvent('zouti', payload)
        const legacy = legacyZoutiMapEventType(payload)
        // Exceção declarada: CANCELED/CANCELLED sem cartão vira disputa no legado (linha 249 da rota Zouti)
        // e compra_cancelada no motor (B.1 e ZOU-4).
        const isZoutiNonCardCancelException =
          (status === 'CANCELED' || status === 'CANCELLED') &&
          method !== 'CREDIT_CARD' &&
          method !== 'DEBIT_CARD'

        if (motor.trigger !== null && !isZoutiNonCardCancelException) {
          assert.equal(
            legacy,
            LEGACY_EVENT_TYPE_BY_TRIGGER[motor.trigger],
            `Zouti paridade de gatilho falhou para ${JSON.stringify(payload)}`,
          )
        }
        if (isZoutiNonCardCancelException) {
          assert.equal(legacy, 'disputa')
          assert.equal(motor.trigger, 'compra_cancelada')
        }
        if (motor.stopSignal === 'pagamento') {
          assert.equal(legacy, 'compra_aprovada')
        }
        if (motor.stopSignal === 'reembolso') {
          assert.equal(legacy, 'disputa')
        }
      }
    }
  })

  test('PLT-4: compra_cancelada nunca sai para Kiwify nem para Greenn', () => {
    const kiwifyInputs = [
      { webhookEventType: 'subscription_canceled' },
      { webhookEventType: 'order_canceled' },
      { orderStatus: 'canceled' },
      { orderStatus: 'cancelled' },
      { status: 'canceled' },
    ]
    for (const input of kiwifyInputs) {
      assert.notEqual(mapKiwifyAutomationEvent(input).trigger, 'compra_cancelada')
    }

    const greennInputs = [
      { event: 'saleUpdated', currentStatus: 'canceled' },
      { event: 'saleUpdated', currentStatus: 'cancelled' },
      { event: 'contractUpdated', currentStatus: 'canceled' },
      { event: 'saleUpdated', currentStatus: 'refunded' },
      { event: 'saleUpdated', currentStatus: 'refused' },
    ]
    for (const input of greennInputs) {
      assert.notEqual(mapGreennAutomationEvent(input).trigger, 'compra_cancelada')
    }

    // Zouti sim suporta compra_cancelada
    assert.equal(mapZoutiAutomationEvent({ status: 'CANCELED' }).trigger, 'compra_cancelada')
  })

  test('PLT-5: carrinho abandonado sai do mapeador nas 3 plataformas (bloqueio fica no motor)', () => {
    assert.equal(
      mapPlatformAutomationEvent('kiwify', { status: 'abandoned' }).trigger,
      'carrinho_abandonado',
    )
    assert.equal(
      mapPlatformAutomationEvent('greenn', { event: 'checkoutAbandoned', type: 'lead' }).trigger,
      'carrinho_abandonado',
    )
    assert.equal(
      mapPlatformAutomationEvent('zouti', { id: 'ab_001', type: 'lead' }).trigger,
      'carrinho_abandonado',
    )
  })

  test('PLT-6: perfil PLATFORM_EVENT_TIME_SOURCE, PLATFORM_TRIGGER_SUPPORT e isTriggerAvailableOnPlatform', () => {
    assert.deepEqual(PLATFORM_EVENT_TIME_SOURCE, {
      hotmart: 'payload',
      kiwify: 'payload',
      zouti: 'payload',
      greenn: 'recebimento',
      api_propria: 'payload',
    })

    assert.deepEqual(PLATFORM_TRIGGER_SUPPORT, {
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
    })

    assert.equal(isTriggerAvailableOnPlatform('compra_cancelada', 'hotmart'), true)
    assert.equal(isTriggerAvailableOnPlatform('compra_cancelada', 'zouti'), true)
    assert.equal(isTriggerAvailableOnPlatform('compra_cancelada', 'kiwify'), false)
    assert.equal(isTriggerAvailableOnPlatform('compra_cancelada', 'greenn'), false)
    assert.equal(isTriggerAvailableOnPlatform('compra_cancelada', null), true)

    // Paridade total entre catalog.ts e platform-events.ts para todos os 6 gatilhos x 5 plataformas
    const platformsWithNull: Array<AutomationPlatform | null> = [null, ...AUTOMATION_PLATFORMS]
    for (const trigger of AUTOMATION_TRIGGERS) {
      for (const platform of platformsWithNull) {
        assert.equal(
          isTriggerAvailableOnPlatform(trigger, platform),
          isTriggerAvailableInCatalog(trigger, platform),
          `Divergência catalog x platform-events em (${trigger}, ${String(platform)})`,
        )
      }
    }
  })

  test('PLT-7: extractGreennStopContext segue precedência da rota e converte produto para string', () => {
    const full = extractGreennStopContext({
      product: { id: 98765 },
      sale: { id: 111, transaction: 'GR-TX-PRIMARY' },
      contract: { id: 222 },
      client: { cellphone: '(11) 99999-0001' },
    })
    assert.deepEqual(full, {
      transactionId: 'GR-TX-PRIMARY',
      phone: FIXTURE_PHONE,
      productId: '98765',
    })
    assert.equal(typeof full.productId, 'string')

    const fallbackSaleId = extractGreennStopContext({
      product: { id: 42 },
      sale: { id: 555 },
      contract: { id: 666 },
      lead: { cellphone: '11999990001' },
    })
    assert.deepEqual(fallbackSaleId, {
      transactionId: '555',
      phone: FIXTURE_PHONE,
      productId: '42',
    })

    const fallbackContract = extractGreennStopContext({
      contract: { id: 777 },
      client: { cellphone: FIXTURE_PHONE },
    })
    assert.deepEqual(fallbackContract, {
      transactionId: '777',
      phone: FIXTURE_PHONE,
      productId: null,
    })

    for (const empty of [null, undefined, {}, [], 'x', 10]) {
      assert.deepEqual(extractGreennStopContext(empty), {
        transactionId: null,
        phone: '',
        productId: null,
      })
    }
  })

  test('PLT-8: platform-events.ts é puro (sem db, fetch, Date.now, process.env nem server-only)', () => {
    const source = readFileSync(
      path.join(REPO_ROOT, 'src/lib/automations/platform-events.ts'),
      'utf8',
    )
    assert.equal(source.includes('@/lib/db'), false)
    assert.equal(source.includes('server-only'), false)
    assert.equal(/\bfetch\s*\(/.test(source), false)
    assert.equal(source.includes('Date.now'), false)
    assert.equal(source.includes('process.env'), false)
  })

  test('CAT-1 e CAT-2: catalog.ts estreita compra_cancelada e preenche PLATFORM_VARIABLE_WARNINGS', () => {
    const byValue = new Map(AUTOMATION_TRIGGERS_CATALOG.map(item => [item.valor, item]))
    assert.deepEqual(byValue.get('compra_cancelada')?.plataformas, ['hotmart', 'zouti', 'api_propria'])
    for (const trigger of AUTOMATION_TRIGGERS) {
      if (trigger === 'compra_cancelada') continue
      assert.deepEqual(
        byValue.get(trigger)?.plataformas,
        ['hotmart', 'kiwify', 'greenn', 'zouti', 'api_propria'],
        `Gatilho ${trigger} deve suportar as 5 plataformas`,
      )
    }

    // Hotmart byte a byte igual ao original
    assert.deepEqual(PLATFORM_VARIABLE_WARNINGS.hotmart, {
      '{link_checkout}': 'A Hotmart não manda este dado hoje; a mensagem pode sair sem ele.',
      '{boleto_validade}': 'A Hotmart não manda este dado hoje; a mensagem pode sair sem ele.',
    })
    assert.deepEqual(PLATFORM_VARIABLE_WARNINGS.kiwify, {
      '{link_checkout}':
        'A Kiwify só manda o link de compra no carrinho abandonado; nos outros eventos a mensagem pode sair sem ele.',
    })
    assert.deepEqual(PLATFORM_VARIABLE_WARNINGS.greenn, {
      '{link_checkout}': 'A Greenn não manda este dado hoje; a mensagem pode sair sem ele.',
      '{boleto_validade}': 'A Greenn não manda este dado hoje; a mensagem pode sair sem ele.',
    })
    assert.deepEqual(PLATFORM_VARIABLE_WARNINGS.zouti, {
      '{link_checkout}': 'A Zouti não manda este dado hoje; a mensagem pode sair sem ele.',
      '{boleto_validade}': 'A Zouti não manda este dado hoje; a mensagem pode sair sem ele.',
    })
    assert.deepEqual(PLATFORM_VARIABLE_WARNINGS.qualquer, {
      '{link_checkout}': 'Algumas plataformas não mandam este dado; a mensagem pode sair sem ele.',
      '{boleto_validade}': 'Algumas plataformas não mandam este dado; a mensagem pode sair sem ele.',
    })

    for (const warnings of Object.values(PLATFORM_VARIABLE_WARNINGS)) {
      for (const message of Object.values(warnings)) {
        assert.equal(message?.includes('\u2014'), false, 'sem travessão U+2014')
        assert.equal(message?.includes('\u2013'), false, 'sem meia-risca U+2013')
      }
    }
  })

  test('ACT-7a: ativação libera as 4 plataformas, atualiza aviso de nula e bloqueia compra_cancelada fora de Hotmart/Zouti', () => {
    assert.deepEqual([...ENGINE_PLATFORMS], ['hotmart', 'kiwify', 'greenn', 'zouti', 'api_propria'])

    for (const plataforma of ['hotmart', 'kiwify', 'greenn', 'zouti', 'api_propria'] as const) {
      const problems = validateActivation(
        makeActivationInput({
          flow: makeFlow({
            gatilho: { plataforma, evento: 'boleto_gerado', produtoIds: [] },
          }),
        }),
      )
      assert.equal(
        problems.some(p => p.codigo === 'PLATAFORMA_SEM_MOTOR'),
        false,
        `Plataforma ${plataforma} não deve acusar PLATAFORMA_SEM_MOTOR`,
      )
      assert.equal(
        problems.filter(p => p.gravidade === 'erro').length,
        0,
        `Plataforma ${plataforma} com boleto_gerado deve ativar sem erro`,
      )
    }

    const anyPlat = validateActivation(
      makeActivationInput({
        flow: makeFlow({
          gatilho: { plataforma: null, evento: 'boleto_gerado', produtoIds: [] },
        }),
      }),
    )
    const anyWarn = anyPlat.find(p => p.gravidade === 'aviso' && p.campo === 'plataforma')
    assert.ok(anyWarn, 'plataforma nula deve emitir aviso')
    assert.equal(
      anyWarn.mensagem,
      'Vale para qualquer plataforma: Hotmart, Kiwify, Greenn, Zouti e API própria. Se quiser só uma, escolha no gatilho.',
    )

    // Plataforma fora da lista (defesa): erro sem citar Hotmart fixo
    const unknownPlat = validateActivation(
      makeActivationInput({
        flow: makeFlow({
          gatilho: {
            plataforma: 'eduzz' as unknown as AutomationPlatform,
            evento: 'boleto_gerado',
            produtoIds: [],
          },
        }),
      }),
    )
    const unknownErr = unknownPlat.find(p => p.codigo === 'PLATAFORMA_SEM_MOTOR')
    assert.ok(unknownErr)
    assert.equal(unknownErr.gravidade, 'erro')
    assert.equal(unknownErr.mensagem.includes('Escolha Hotmart'), false)
    assert.equal(
      unknownErr.mensagem,
      'A plataforma eduzz ainda não tem motor de automações ativo.',
    )

    // GATILHO_INDISPONIVEL_NA_PLATAFORMA para compra_cancelada em kiwify e greenn
    for (const [plataforma, rotulo] of [
      ['kiwify', 'Kiwify'],
      ['greenn', 'Greenn'],
    ] as const) {
      const probs = validateActivation(
        makeActivationInput({
          flow: makeFlow({
            gatilho: { plataforma, evento: 'compra_cancelada', produtoIds: [] },
          }),
        }),
      )
      const err = probs.find(p => p.codigo === 'GATILHO_INDISPONIVEL_NA_PLATAFORMA')
      assert.ok(err, `Esperado GATILHO_INDISPONIVEL_NA_PLATAFORMA em ${plataforma}`)
      assert.equal(err.gravidade, 'erro')
      assert.equal(err.bloco, 'gatilho')
      assert.equal(err.campo, 'evento')
      assert.equal(
        err.mensagem,
        `O gatilho Compra cancelada não existe na ${rotulo}. Troque o gatilho ou a plataforma.`,
      )
    }

    // Hotmart, Zouti e null passam com compra_cancelada
    for (const plataforma of ['hotmart', 'zouti', null] as Array<AutomationPlatform | null>) {
      const probs = validateActivation(
        makeActivationInput({
          flow: makeFlow({
            gatilho: { plataforma, evento: 'compra_cancelada', produtoIds: [] },
          }),
        }),
      )
      assert.equal(
        probs.some(p => p.codigo === 'GATILHO_INDISPONIVEL_NA_PLATAFORMA'),
        false,
        `compra_cancelada deve passar em ${String(plataforma)}`,
      )
    }
  })

  test('EX-1 (baseline Pedaço 1): buildExampleLead sem platform mantém contrato atual intacto', () => {
    const fixedNow = new Date('2026-12-07T13:00:00.000Z')
    const lead = buildExampleLead('boleto_gerado', { productName: 'Curso X', now: fixedNow })
    assert.equal(lead.transactionId, 'HP00000000000')
    assert.equal(lead.boletoExpiry, '2026-12-10T13:00:00.000Z')
    assert.equal(lead.checkoutUrl, 'https://exemplo.com/checkout/123')
  })
})
