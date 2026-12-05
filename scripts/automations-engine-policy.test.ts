import assert from 'node:assert/strict'
import { after, before, describe, mock, test } from 'node:test'
import { DEFAULT_AVAILABILITY_SCHEDULE } from '../src/lib/agenda-schedule'
import { renderMetaTemplateBody } from '../src/lib/meta-template-utils'
import { AUTOMATION_TRIGGERS, isRecoveryTrigger } from '../src/lib/automations/catalog'
import {
  AUTOMATION_BLOCK_CODES,
  RECOVERY_TRIGGERS,
} from '../src/lib/automations/constants'
import {
  isAutomationEngineEnabledFor,
  parseAutomationEngineCompanyIds,
} from '../src/lib/automations/engine-flag'
import {
  leadRowToTemplateLead,
  maskLeadForPreview,
  type RecoveryLeadPreviewSource,
} from '../src/lib/automations/example-lead'
import { mapHotmartAutomationEvent } from '../src/lib/automations/hotmart-triggers'
import {
  AutomationJobSnapshotSchema,
  buildJobSnapshot,
} from '../src/lib/automations/job-snapshot'
import {
  buildEventKey,
  buildSendSchedule,
  getAutomationPhoneVariants,
  evaluateAutomationWindow,
  evaluateContactLimit,
  formatBlockError,
  isEventBeforeActivation,
  parseBlockError,
  pickBestRule,
  planStepSchedule,
} from '../src/lib/automations/policy'
import {
  renderTemplate,
  resolveTemplateParameters,
} from '../src/lib/automations/render'

// Cópia literal do mapHotmartEvent legado de origin/main (7999207)
// em src/app/api/webhooks/hotmart/[slug]/route.ts:156-236.
// Mantida aqui para detectar qualquer divergência não intencional entre legado e motor (POL-1).
const LEGACY_HOTMART_ALIASES: Record<string, string> = {
  ABANDONED_CART: 'PURCHASE_OUT_OF_SHOPPING_CART',
  BILLET_PRINTED: 'PURCHASE_BILLET_PRINTED',
  WAITING_PAYMENT: 'PURCHASE_BILLET_PRINTED',
  PURCHASE_WAITING_PAYMENT: 'PURCHASE_BILLET_PRINTED',
}

function legacyMapHotmartEvent(
  event: string | undefined | null,
  status?: string,
  paymentMethod?: string,
): { type: string | null; reason?: string } {
  if (!event) return { type: null, reason: 'no_event_field' }

  let evt = event.toUpperCase()
  if (LEGACY_HOTMART_ALIASES[evt]) {
    evt = LEGACY_HOTMART_ALIASES[evt]
  }

  const s: string = (status ?? '').toUpperCase()
  const method: string = (paymentMethod ?? '').toUpperCase()

  const res: { type: string | null; reason?: string } = (() => {
    switch (evt) {
      case 'PURCHASE_APPROVED':
        if (s === 'APPROVED' || s === 'COMPLETE' || s === '') return { type: 'compra_aprovada' }
        if (s === 'NO_FUNDS' || s === 'BLOCKED' || s === 'UNDER_ANALISYS') return { type: 'cartao_recusado' }
        return { type: 'compra_aprovada' }

      case 'PURCHASE_COMPLETE':
        if (s === 'REFUSED' || s === 'RECUSADO' || s === 'NO_FUNDS' || s === 'BLOCKED') {
          return { type: 'cartao_recusado' }
        }
        return { type: 'compra_aprovada' }

      case 'PURCHASE_BILLET_PRINTED':
        return { type: 'boleto' }

      case 'PURCHASE_DELAYED':
        if (s === 'WAITING_PAYMENT' || s === 'OVERDUE' || s === 'PRINTED_BILLET') return { type: 'boleto' }
        return { type: 'disputa' }

      case 'PURCHASE_OUT_OF_SHOPPING_CART':
        return { type: 'carrinho_abandonado' }

      case 'PURCHASE_CANCELED':
      case 'PURCHASE_EXPIRED':
        return { type: 'cartao_recusado' }

      case 'PURCHASE_REFUNDED':
      case 'PURCHASE_CHARGEBACK':
      case 'PURCHASE_PROTEST':
        return { type: 'disputa' }

      case 'SUBSCRIPTION_CANCELLATION':
      case 'UPDATE_SUBSCRIPTION_CHARGE_DATE':
      case 'SWITCH_PLAN':
      case 'CLUB_FIRST_ACCESS':
      case 'CLUB_MODULE_COMPLETED':
        return { type: null, reason: `evento_informativo:${evt}` }

      default:
        return { type: null, reason: `evento_desconhecido:${evt}` }
    }
  })()

  if (res.type === 'boleto' && method === 'PIX') return { type: 'pix' }
  return res
}

const T0 = new Date('2026-12-07T13:00:00.000Z') // segunda 10:00 Brasília
const ACTIVATED_AT = new Date('2026-12-07T12:00:00.000Z') // segunda 09:00 Brasília

describe('Políticas puras do motor das Automações de venda (POL-1 a POL-14)', () => {
  let fetchMock: ReturnType<typeof mock.method>

  before(() => {
    fetchMock = mock.method(globalThis, 'fetch', async () => {
      throw new Error('Rede proibida no teste')
    })
  })

  after(() => {
    assert.equal(fetchMock.mock.callCount(), 0, 'nenhuma chamada externa de rede é permitida')
    fetchMock.mock.restore()
  })

  test('POL-1: tabela de verdade completa do mapHotmartAutomationEvent em paralelo com o legado', () => {
    const cases: Array<{
      label: string
      event: string | null | undefined
      status?: string | null
      paymentType?: string | null
      recurrenceNumber?: number | null
      expectedLegacy: string | null
      expectedTrigger: string | null
      expectedStop: 'pagamento' | 'reembolso' | null
      expectedReason?: string | null
    }> = [
      {
        label: 'PURCHASE_APPROVED APPROVED',
        event: 'PURCHASE_APPROVED',
        status: 'APPROVED',
        expectedLegacy: 'compra_aprovada',
        expectedTrigger: 'compra_aprovada',
        expectedStop: 'pagamento',
        expectedReason: null,
      },
      {
        label: 'PURCHASE_APPROVED vazio',
        event: 'PURCHASE_APPROVED',
        status: '',
        expectedLegacy: 'compra_aprovada',
        expectedTrigger: 'compra_aprovada',
        expectedStop: 'pagamento',
        expectedReason: null,
      },
      {
        label: 'PURCHASE_APPROVED NO_FUNDS',
        event: 'PURCHASE_APPROVED',
        status: 'NO_FUNDS',
        expectedLegacy: 'cartao_recusado',
        expectedTrigger: 'cartao_recusado',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_APPROVED BLOCKED',
        event: 'PURCHASE_APPROVED',
        status: 'BLOCKED',
        expectedLegacy: 'cartao_recusado',
        expectedTrigger: 'cartao_recusado',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_APPROVED UNDER_ANALISYS (diferença deliberada C10)',
        event: 'PURCHASE_APPROVED',
        status: 'UNDER_ANALISYS',
        expectedLegacy: 'cartao_recusado',
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'status_sem_gatilho:UNDER_ANALISYS',
      },
      {
        label: 'PURCHASE_APPROVED WAITING_PAYMENT',
        event: 'PURCHASE_APPROVED',
        status: 'WAITING_PAYMENT',
        expectedLegacy: 'compra_aprovada',
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'status_sem_gatilho:WAITING_PAYMENT',
      },
      {
        label: 'PURCHASE_COMPLETE COMPLETE',
        event: 'PURCHASE_COMPLETE',
        status: 'COMPLETE',
        expectedLegacy: 'compra_aprovada',
        expectedTrigger: 'compra_aprovada',
        expectedStop: 'pagamento',
        expectedReason: null,
      },
      {
        label: 'PURCHASE_COMPLETE REFUSED',
        event: 'PURCHASE_COMPLETE',
        status: 'REFUSED',
        expectedLegacy: 'cartao_recusado',
        expectedTrigger: 'cartao_recusado',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_COMPLETE RECUSADO',
        event: 'PURCHASE_COMPLETE',
        status: 'RECUSADO',
        expectedLegacy: 'cartao_recusado',
        expectedTrigger: 'cartao_recusado',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_BILLET_PRINTED pagamento vazio',
        event: 'PURCHASE_BILLET_PRINTED',
        paymentType: '',
        expectedLegacy: 'boleto',
        expectedTrigger: 'boleto_gerado',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_BILLET_PRINTED BILLET',
        event: 'PURCHASE_BILLET_PRINTED',
        paymentType: 'BILLET',
        expectedLegacy: 'boleto',
        expectedTrigger: 'boleto_gerado',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_BILLET_PRINTED PIX',
        event: 'PURCHASE_BILLET_PRINTED',
        paymentType: 'PIX',
        expectedLegacy: 'pix',
        expectedTrigger: 'pix_gerado',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_DELAYED WAITING_PAYMENT (diferença deliberada C10)',
        event: 'PURCHASE_DELAYED',
        status: 'WAITING_PAYMENT',
        expectedLegacy: 'boleto',
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'recorrencia_atrasada_sem_gatilho',
      },
      {
        label: 'PURCHASE_DELAYED OVERDUE',
        event: 'PURCHASE_DELAYED',
        status: 'OVERDUE',
        expectedLegacy: 'boleto',
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'recorrencia_atrasada_sem_gatilho',
      },
      {
        label: 'PURCHASE_DELAYED outro status',
        event: 'PURCHASE_DELAYED',
        status: 'STARTED',
        expectedLegacy: 'disputa',
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'recorrencia_atrasada_sem_gatilho',
      },
      {
        label: 'PURCHASE_OUT_OF_SHOPPING_CART',
        event: 'PURCHASE_OUT_OF_SHOPPING_CART',
        expectedLegacy: 'carrinho_abandonado',
        expectedTrigger: 'carrinho_abandonado',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_CANCELED',
        event: 'PURCHASE_CANCELED',
        expectedLegacy: 'cartao_recusado',
        expectedTrigger: 'compra_cancelada',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_EXPIRED',
        event: 'PURCHASE_EXPIRED',
        expectedLegacy: 'cartao_recusado',
        expectedTrigger: 'compra_cancelada',
        expectedStop: null,
        expectedReason: null,
      },
      {
        label: 'PURCHASE_REFUNDED',
        event: 'PURCHASE_REFUNDED',
        expectedLegacy: 'disputa',
        expectedTrigger: null,
        expectedStop: 'reembolso',
        expectedReason: null,
      },
      {
        label: 'PURCHASE_CHARGEBACK',
        event: 'PURCHASE_CHARGEBACK',
        expectedLegacy: 'disputa',
        expectedTrigger: null,
        expectedStop: 'reembolso',
        expectedReason: null,
      },
      {
        label: 'PURCHASE_PROTEST',
        event: 'PURCHASE_PROTEST',
        expectedLegacy: 'disputa',
        expectedTrigger: null,
        expectedStop: 'reembolso',
        expectedReason: null,
      },
      {
        label: 'SUBSCRIPTION_CANCELLATION',
        event: 'SUBSCRIPTION_CANCELLATION',
        expectedLegacy: null,
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'evento_sem_gatilho',
      },
      {
        label: 'SWITCH_PLAN',
        event: 'SWITCH_PLAN',
        expectedLegacy: null,
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'evento_sem_gatilho',
      },
      {
        label: 'UPDATE_SUBSCRIPTION_CHARGE_DATE',
        event: 'UPDATE_SUBSCRIPTION_CHARGE_DATE',
        expectedLegacy: null,
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'evento_sem_gatilho',
      },
      {
        label: 'CLUB_FIRST_ACCESS',
        event: 'CLUB_FIRST_ACCESS',
        expectedLegacy: null,
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'evento_sem_gatilho',
      },
      {
        label: 'CLUB_MODULE_COMPLETED',
        event: 'CLUB_MODULE_COMPLETED',
        expectedLegacy: null,
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'evento_sem_gatilho',
      },
      {
        label: 'PURCHASE_APPROVED APPROVED recorrência 2 (S14)',
        event: 'PURCHASE_APPROVED',
        status: 'APPROVED',
        recurrenceNumber: 2,
        expectedLegacy: 'compra_aprovada',
        expectedTrigger: null,
        expectedStop: 'pagamento',
        expectedReason: 'renovacao_de_assinatura',
      },
      {
        label: 'evento undefined',
        event: undefined,
        expectedLegacy: null,
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'evento_sem_gatilho',
      },
      {
        label: 'evento null',
        event: null,
        expectedLegacy: null,
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'evento_sem_gatilho',
      },
      {
        label: 'evento vazio',
        event: '',
        expectedLegacy: null,
        expectedTrigger: null,
        expectedStop: null,
        expectedReason: 'evento_sem_gatilho',
      },
    ]

    for (const c of cases) {
      const legacy = legacyMapHotmartEvent(c.event, c.status ?? undefined, c.paymentType ?? undefined)
      assert.equal(legacy.type, c.expectedLegacy, `legado divergiu em ${c.label}`)

      const actual = mapHotmartAutomationEvent({
        event: c.event,
        status: c.status,
        paymentType: c.paymentType,
        recurrenceNumber: c.recurrenceNumber,
      })
      assert.equal(actual.trigger, c.expectedTrigger, `trigger divergiu em ${c.label}`)
      assert.equal(actual.stopSignal, c.expectedStop, `stopSignal divergiu em ${c.label}`)
      if (c.expectedReason !== undefined) {
        assert.equal(actual.reason, c.expectedReason, `reason divergiu em ${c.label}`)
      }
    }
  })

  test('POL-2: aliases legados, variação de caixa e status/paymentType nulos', () => {
    assert.deepEqual(
      mapHotmartAutomationEvent({ event: 'abandoned_cart', status: null, paymentType: null }),
      { trigger: 'carrinho_abandonado', stopSignal: null, reason: null },
    )
    assert.equal(legacyMapHotmartEvent('abandoned_cart').type, 'carrinho_abandonado')

    for (const alias of ['BILLET_PRINTED', 'waiting_payment', 'Purchase_Waiting_Payment']) {
      assert.deepEqual(
        mapHotmartAutomationEvent({ event: alias, status: null, paymentType: null }),
        { trigger: 'boleto_gerado', stopSignal: null, reason: null },
      )
      assert.deepEqual(
        mapHotmartAutomationEvent({ event: alias, status: null, paymentType: 'pix' }),
        { trigger: 'pix_gerado', stopSignal: null, reason: null },
      )
      assert.equal(legacyMapHotmartEvent(alias).type, 'boleto')
      assert.equal(legacyMapHotmartEvent(alias, undefined, 'pix').type, 'pix')
    }

    assert.deepEqual(
      mapHotmartAutomationEvent({ event: 'purchase_approved', status: 'no_funds' }),
      { trigger: 'cartao_recusado', stopSignal: null, reason: null },
    )
    assert.deepEqual(
      mapHotmartAutomationEvent({ event: 'purchase_complete', status: 'complete' }),
      { trigger: 'compra_aprovada', stopSignal: 'pagamento', reason: null },
    )
  })

  test('POL-3: pickBestRule respeita especificidade, empates, produto nulo e plataforma diferente', () => {
    const general = { id: 1, platform: null, productIds: [] as number[] }
    const platformOnly = { id: 2, platform: 'hotmart', productIds: [] as number[] }
    const productOnly = { id: 3, platform: null, productIds: [10] }
    const platformAndProduct = { id: 4, platform: 'hotmart', productIds: [10] }
    const otherPlatform = { id: 5, platform: 'kiwify', productIds: [10] }

    // (a) regra geral + regra do produto -> ganha a do produto
    assert.deepEqual(
      pickBestRule([general, productOnly], { platform: 'hotmart', productRowId: 10 }),
      { kind: 'one', rule: productOnly },
    )

    // (b) regra da plataforma + regra geral -> ganha a da plataforma
    assert.deepEqual(
      pickBestRule([general, platformOnly], { platform: 'hotmart', productRowId: 10 }),
      { kind: 'one', rule: platformOnly },
    )

    // (c) plataforma+produto > produto > plataforma > geral
    assert.deepEqual(
      pickBestRule([general, platformOnly, productOnly, platformAndProduct], {
        platform: 'hotmart',
        productRowId: 10,
      }),
      { kind: 'one', rule: platformAndProduct },
    )
    assert.deepEqual(
      pickBestRule([general, platformOnly, productOnly], {
        platform: 'hotmart',
        productRowId: 10,
      }),
      { kind: 'one', rule: productOnly },
    )

    // (d) empate no topo -> 'tie'
    const platformAndProductB = { id: 6, platform: 'hotmart', productIds: [10, 20] }
    assert.deepEqual(
      pickBestRule([platformAndProduct, platformAndProductB, general], {
        platform: 'hotmart',
        productRowId: 10,
      }),
      { kind: 'tie', ruleIds: [4, 6] },
    )

    // (e) produto do evento sem id no catálogo -> só casam regras com lista vazia
    assert.deepEqual(
      pickBestRule([general, platformOnly, productOnly, platformAndProduct], {
        platform: 'hotmart',
        productRowId: null,
      }),
      { kind: 'one', rule: platformOnly },
    )
    assert.deepEqual(
      pickBestRule([productOnly, platformAndProduct], {
        platform: 'hotmart',
        productRowId: null,
      }),
      { kind: 'none' },
    )

    // (f) regra de outra plataforma nunca casa
    assert.deepEqual(
      pickBestRule([otherPlatform], { platform: 'hotmart', productRowId: 10 }),
      { kind: 'none' },
    )
  })

  test('POL-4: planStepSchedule calcula atrasos, piso de 30 min, passos inativos e corte de 60 min', () => {
    const steps = [
      { id: 11, stepKey: '11111111-1111-4111-8111-111111111111', position: 1, delayMinutes: 30, isActive: true },
      { id: 12, stepKey: '22222222-2222-4222-8222-222222222222', position: 2, delayMinutes: 1440, isActive: true },
      { id: 13, stepKey: '33333333-3333-4333-8333-333333333333', position: 3, delayMinutes: 4320, isActive: true },
    ]

    const now10s = new Date(T0.getTime() + 10_000)
    const normal = planStepSchedule({ steps, eventAt: T0, now: now10s, recovery: true })
    assert.deepEqual(
      normal.map(step => step.scheduledFor?.toISOString()),
      [
        new Date(T0.getTime() + 30 * 60_000).toISOString(),
        new Date(T0.getTime() + 1440 * 60_000).toISOString(),
        new Date(T0.getTime() + 4320 * 60_000).toISOString(),
      ],
    )
    assert.deepEqual(normal.map(step => step.skipped), [null, null, null])

    // Primeiro passo com delay 10 em recuperação vira 30 min.
    const shortRecovery = planStepSchedule({
      steps: [{ ...steps[0], delayMinutes: 10 }],
      eventAt: T0,
      now: now10s,
      recovery: true,
    })
    assert.equal(shortRecovery[0].effectiveDelayMinutes, 30)
    assert.equal(
      shortRecovery[0].scheduledFor?.toISOString(),
      new Date(T0.getTime() + 30 * 60_000).toISOString(),
    )

    // Em compra_aprovada (não recuperação) com delay 0 -> scheduledFor = now.
    const welcome = planStepSchedule({
      steps: [{ ...steps[0], delayMinutes: 0 }],
      eventAt: T0,
      now: now10s,
      recovery: false,
    })
    assert.equal(welcome[0].effectiveDelayMinutes, 0)
    assert.equal(welcome[0].scheduledFor?.toISOString(), now10s.toISOString())

    // Passo inativo é ignorado preservando positions originais dos demais.
    const withInactive = planStepSchedule({
      steps: [
        steps[2],
        { ...steps[1], isActive: false },
        steps[0],
      ],
      eventAt: T0,
      now: now10s,
      recovery: true,
    })
    assert.deepEqual(withInactive.map(step => step.position), [1, 3])

    // now = T0 + 2d + 1h -> passos 1 e 2 ficam 'evento_antigo', passo 3 é agendado.
    const nowLate = new Date(T0.getTime() + (2 * 24 + 1) * 60 * 60_000)
    const partialLate = planStepSchedule({ steps, eventAt: T0, now: nowLate, recovery: true })
    assert.deepEqual(
      partialLate.map(step => ({ skipped: step.skipped, hasDate: step.scheduledFor !== null })),
      [
        { skipped: 'evento_antigo', hasDate: false },
        { skipped: 'evento_antigo', hasDate: false },
        { skipped: null, hasDate: true },
      ],
    )
    assert.equal(
      partialLate[2].scheduledFor?.toISOString(),
      new Date(T0.getTime() + 4320 * 60_000).toISOString(),
    )

    // now = T0 + 10d -> todos os passos pulados.
    const nowVeryLate = new Date(T0.getTime() + 10 * 24 * 60 * 60_000)
    const allLate = planStepSchedule({ steps, eventAt: T0, now: nowVeryLate, recovery: true })
    assert.deepEqual(allLate.map(step => step.skipped), [
      'evento_antigo',
      'evento_antigo',
      'evento_antigo',
    ])
  })

  test('POL-5: isEventBeforeActivation aplica falha fechada sem data/ativação e libera >= ativação', () => {
    assert.equal(isEventBeforeActivation(null, ACTIVATED_AT), 'sem_data')
    assert.equal(isEventBeforeActivation(T0, null), 'sem_ativacao')
    assert.equal(
      isEventBeforeActivation(new Date(ACTIVATED_AT.getTime() - 1000), ACTIVATED_AT),
      'anterior',
    )
    assert.equal(isEventBeforeActivation(new Date(ACTIVATED_AT.getTime()), ACTIVATED_AT), null)
    assert.equal(
      isEventBeforeActivation(new Date(ACTIVATED_AT.getTime() + 1000), ACTIVATED_AT),
      null,
    )
  })

  test('POL-6: buildSendSchedule e evaluateAutomationWindow respeitam grade, piso 08h-21h, dias bloqueados e domingo', () => {
    const defaultCompanySchedule = DEFAULT_AVAILABILITY_SCHEDULE

    // Grade padrão da empresa (seg-sex 08-12h): domingo 10:00 Brasília -> segunda 08:00 Brasília (11:00Z).
    const companyOnly = buildSendSchedule({
      sendWindow: null,
      companySchedule: defaultCompanySchedule,
    })
    const sundayRes = evaluateAutomationWindow({
      schedule: companyOnly,
      blockedDates: new Set(),
      now: new Date('2026-12-06T13:00:00.000Z'), // domingo 10:00 Brasília
    })
    assert.equal(sundayRes.allowed, false)
    if (!sundayRes.allowed) {
      assert.equal(sundayRes.retryAt.toISOString(), '2026-12-07T11:00:00.000Z')
    }

    // Janela da regra dias [1..5] 09:00-12:00 às 08:30 Brasília -> retryAt 09:00 Brasília (12:00Z).
    const ruleWindowSchedule = buildSendSchedule({
      sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '12:00' },
      companySchedule: defaultCompanySchedule,
    })
    const beforeNine = evaluateAutomationWindow({
      schedule: ruleWindowSchedule,
      blockedDates: new Set(),
      now: new Date('2026-12-07T11:30:00.000Z'), // segunda 08:30 Brasília
    })
    assert.equal(beforeNine.allowed, false)
    if (!beforeNine.allowed) {
      assert.equal(beforeNine.retryAt.toISOString(), '2026-12-07T12:00:00.000Z')
    }

    // Janela 00:00-23:59 todos os dias às 22:00 Brasília -> piso 08h-21h adia para 08:00 do dia seguinte.
    const wideSchedule = buildSendSchedule({
      sendWindow: { dias: [0, 1, 2, 3, 4, 5, 6], inicio: '00:00', fim: '23:59' },
      companySchedule: defaultCompanySchedule,
    })
    const lateNight = evaluateAutomationWindow({
      schedule: wideSchedule,
      blockedDates: new Set(),
      now: new Date('2026-12-08T01:00:00.000Z'), // segunda 22:00 Brasília
    })
    assert.equal(lateNight.allowed, false)
    if (!lateNight.allowed) {
      assert.equal(lateNight.retryAt.toISOString(), '2026-12-08T11:00:00.000Z') // terça 08:00 Brasília
    }

    // Janela 07:00-09:00 é recortada para 08:00-09:00.
    const earlySchedule = buildSendSchedule({
      sendWindow: { dias: [1], inicio: '07:00', fim: '09:00' },
      companySchedule: defaultCompanySchedule,
    })
    const at0730 = evaluateAutomationWindow({
      schedule: earlySchedule,
      blockedDates: new Set(),
      now: new Date('2026-12-07T10:30:00.000Z'), // segunda 07:30 Brasília
    })
    assert.equal(at0730.allowed, false)
    if (!at0730.allowed) {
      assert.equal(at0730.retryAt.toISOString(), '2026-12-07T11:00:00.000Z') // segunda 08:00 Brasília
    }
    const at0830 = evaluateAutomationWindow({
      schedule: earlySchedule,
      blockedDates: new Set(),
      now: new Date('2026-12-07T11:30:00.000Z'), // segunda 08:30 Brasília
    })
    assert.deepEqual(at0830, { allowed: true })

    // Dia em agenda_blocked_dates é pulado.
    const blockedMonday = evaluateAutomationWindow({
      schedule: companyOnly,
      blockedDates: new Set(['2026-12-07']),
      now: T0, // segunda 10:00 Brasília
    })
    assert.equal(blockedMonday.allowed, false)
    if (!blockedMonday.allowed) {
      assert.equal(blockedMonday.retryAt.toISOString(), '2026-12-08T11:00:00.000Z') // terça 08:00 Brasília
    }

    // sendWindow com dias [0] (domingo) funciona.
    const sundayOnly = buildSendSchedule({
      sendWindow: { dias: [0], inicio: '09:00', fim: '12:00' },
      companySchedule: defaultCompanySchedule,
    })
    assert.deepEqual(
      evaluateAutomationWindow({
        schedule: sundayOnly,
        blockedDates: new Set(),
        now: new Date('2026-12-06T13:00:00.000Z'), // domingo 10:00 Brasília
      }),
      { allowed: true },
    )
  })

  test('POL-7: evaluateContactLimit libera abaixo do teto, ignora >24h e calcula retryAt exato', () => {
    const hourMs = 60 * 60_000
    const dayMs = 24 * hourMs

    assert.deepEqual(
      evaluateContactLimit({ sentAtDesc: [], max: 2, now: T0 }),
      { allowed: true },
    )

    const tMinus1h = new Date(T0.getTime() - 1 * hourMs)
    const tMinus2h = new Date(T0.getTime() - 2 * hourMs)
    const blocked = evaluateContactLimit({
      sentAtDesc: [tMinus1h, tMinus2h],
      max: 2,
      now: T0,
    })
    assert.equal(blocked.allowed, false)
    if (!blocked.allowed) {
      assert.equal(blocked.retryAt.toISOString(), new Date(tMinus2h.getTime() + dayMs).toISOString())
    }

    // Envios de 25h atrás não entram na janela de 24h.
    const tMinus25h = new Date(T0.getTime() - 25 * hourMs)
    const tMinus26h = new Date(T0.getTime() - 26 * hourMs)
    assert.deepEqual(
      evaluateContactLimit({ sentAtDesc: [tMinus25h, tMinus26h], max: 2, now: T0 }),
      { allowed: true },
    )

    // Limite max = 5.
    const fourSends = [1, 2, 3, 4].map(h => new Date(T0.getTime() - h * hourMs))
    assert.deepEqual(
      evaluateContactLimit({ sentAtDesc: fourSends, max: 5, now: T0 }),
      { allowed: true },
    )
    const fiveSends = [1, 2, 3, 4, 5].map(h => new Date(T0.getTime() - h * hourMs))
    const blockedFive = evaluateContactLimit({ sentAtDesc: fiveSends, max: 5, now: T0 })
    assert.equal(blockedFive.allowed, false)
    if (!blockedFive.allowed) {
      assert.equal(
        blockedFive.retryAt.toISOString(),
        new Date(fiveSends[4].getTime() + dayMs).toISOString(),
      )
    }
  })

  test('POL-8: buildEventKey usa tx:<id> ou dia em America/Sao_Paulo mesmo cruzando meia-noite local', () => {
    assert.equal(
      buildEventKey({ transactionId: 'HP123', productExternalId: 'P1', eventAt: T0 }),
      'tx:HP123',
    )

    const morningBr = new Date('2026-12-07T12:00:00.000Z') // 09:00 BRT de 2026-12-07
    const eveningBr = new Date('2026-12-07T22:00:00.000Z') // 19:00 BRT de 2026-12-07
    const nextDayBr = new Date('2026-12-08T12:00:00.000Z') // 09:00 BRT de 2026-12-08
    assert.equal(
      buildEventKey({ transactionId: null, productExternalId: 'P1', eventAt: morningBr }),
      buildEventKey({ transactionId: null, productExternalId: 'P1', eventAt: eveningBr }),
    )
    assert.notEqual(
      buildEventKey({ transactionId: null, productExternalId: 'P1', eventAt: morningBr }),
      buildEventKey({ transactionId: null, productExternalId: 'P1', eventAt: nextDayBr }),
    )

    // Ambas as datas estão no dia 2026-12-07 em UTC, mas caem em dias diferentes em Brasília.
    const br2330 = new Date('2026-12-07T02:30:00.000Z') // 2026-12-06 23:30 Brasília
    const br0030 = new Date('2026-12-07T03:30:00.000Z') // 2026-12-07 00:30 Brasília
    const keyBeforeMidnight = buildEventKey({
      transactionId: null,
      productExternalId: 'P1',
      eventAt: br2330,
    })
    const keyAfterMidnight = buildEventKey({
      transactionId: null,
      productExternalId: 'P1',
      eventAt: br0030,
    })
    assert.equal(keyBeforeMidnight, 'nt:P1:2026-12-06')
    assert.equal(keyAfterMidnight, 'nt:P1:2026-12-07')
    assert.notEqual(keyBeforeMidnight, keyAfterMidnight)
  })

  test('POL-9: formatBlockError e parseBlockError fazem ida e volta e rejeitam formatos/códigos inválidos', () => {
    for (const code of AUTOMATION_BLOCK_CODES) {
      const formatted = formatBlockError(code, 'motivo de teste')
      assert.equal(formatted, `[${code}] motivo de teste`)
      assert.deepEqual(parseBlockError(formatted), { code, message: 'motivo de teste' })
    }

    assert.equal(parseBlockError(null), null)
    assert.equal(parseBlockError(undefined), null)
    assert.equal(parseBlockError(''), null)
    assert.equal(parseBlockError('Adiado sem prefixo estruturado'), null)
    assert.equal(parseBlockError('[codigo_que_nao_existe] erro'), null)
    assert.equal(parseBlockError('[PAGOU] maiusculas invalidas'), null)
  })

  test('POL-10: isAutomationEngineEnabledFor aplica falha fechada e exclusão fixa de isabela-fanini', () => {
    assert.equal(isAutomationEngineEnabledFor(5329, 'demo-sac', {}), false)
    assert.equal(
      isAutomationEngineEnabledFor(5329, 'demo-sac', { AUTOMATION_ENGINE_COMPANY_IDS: '' }),
      false,
    )
    assert.equal(
      isAutomationEngineEnabledFor(5329, 'demo-sac', { AUTOMATION_ENGINE_COMPANY_IDS: '5329' }),
      true,
    )
    assert.equal(
      isAutomationEngineEnabledFor(12, 'outra', { AUTOMATION_ENGINE_COMPANY_IDS: '5329' }),
      false,
    )
    assert.equal(
      isAutomationEngineEnabledFor(12, 'outra', { AUTOMATION_ENGINE_COMPANY_IDS: '5329, 12' }),
      true,
    )

    // Item inválido invalida a lista inteira (falha fechada).
    assert.equal(parseAutomationEngineCompanyIds('5329,abc'), null)
    assert.equal(
      isAutomationEngineEnabledFor(5329, 'demo-sac', { AUTOMATION_ENGINE_COMPANY_IDS: '5329,abc' }),
      false,
    )

    // Curinga "*" nunca é aceito.
    assert.equal(parseAutomationEngineCompanyIds('*'), null)
    assert.equal(
      isAutomationEngineEnabledFor(5329, 'demo-sac', { AUTOMATION_ENGINE_COMPANY_IDS: '*' }),
      false,
    )

    // Slug isabela-fanini é sempre bloqueado em código, mesmo constando na lista.
    assert.equal(
      isAutomationEngineEnabledFor(5329, 'isabela-fanini', {
        AUTOMATION_ENGINE_COMPANY_IDS: '5329',
      }),
      false,
    )
  })

  test('POL-11: RECOVERY_TRIGGERS bate exatamente com isRecoveryTrigger() do catálogo para os 6 gatilhos', () => {
    assert.equal(AUTOMATION_TRIGGERS.length, 6)
    const recoverySet = new Set<string>(RECOVERY_TRIGGERS)
    for (const trigger of AUTOMATION_TRIGGERS) {
      assert.equal(
        recoverySet.has(trigger),
        isRecoveryTrigger(trigger),
        `divergência para o gatilho ${trigger}`,
      )
    }
  })

  test('POL-12: leadRowToTemplateLead tem exatamente as mesmas chaves de maskLeadForPreview sem mascarar', () => {
    const source: RecoveryLeadPreviewSource = {
      name: 'Maria Silva',
      email: 'maria.silva@exemplo.com',
      phone: '5511999990001',
      cpfCnpj: '123.456.789-00',
      city: 'São Paulo',
      state: 'SP',
      productName: 'Curso Exemplo',
      productValue: 49700,
      transactionId: 'HP123456789',
      paymentType: 'boleto',
      installments: 1,
      boletoCode: '23793.38128 60000.000003 00000.000400 1 84340000049700',
      boletoUrl: 'https://exemplo.com/boleto/123',
      boletoExpiry: new Date('2026-12-10T12:00:00.000Z'),
      pixCode: '00020126580014br.gov.bcb.pix0136exemplo',
      pixExpiry: new Date('2026-12-08T12:00:00.000Z'),
      checkoutUrl: 'https://exemplo.com/checkout/123',
      affiliateCode: 'AFIL01',
    }

    const masked = maskLeadForPreview(source)
    const raw = leadRowToTemplateLead(source)

    assert.deepEqual(Object.keys(raw), Object.keys(masked))
    assert.equal(Object.keys(raw).length, 18)
    assert.equal(raw.name, 'Maria Silva')
    assert.equal(raw.phone, '5511999990001')
    assert.equal(raw.email, 'maria.silva@exemplo.com')
    assert.equal(raw.cpfCnpj, '123.456.789-00')
    assert.equal(raw.productValue, '49700')
    assert.equal(raw.transactionId, 'HP123456789')
    assert.equal(raw.boletoUrl, 'https://exemplo.com/boleto/123')
  })

  test('POL-13: resolveTemplateParameters cobre posicional, nomeado, produto, fixo, faltando e paridade com renderTemplate', () => {
    const lead = leadRowToTemplateLead({
      name: 'Maria Silva',
      phone: '5511999990001',
      productName: 'Curso Exemplo',
      productValue: 49700,
      boletoUrl: 'https://exemplo.com/boleto/123',
    })
    const produtoVars = { link_grupo: 'https://exemplo.com/grupo-t5', nome_turma: 'Turma 5' }

    // Posicional {{1}} {{2}} {{3}} com variável do lead, de produto e valor fixo.
    const posBody = 'Oi {{1}}, acesse {{2}} ou fale com {{3}}.'
    const posMap = {
      '1': '{primeiro_nome}',
      '2': '{produto.link_grupo}',
      '3': 'Equipe Suporte',
    }
    const posParams = resolveTemplateParameters(posBody, posMap, lead, produtoVars)
    assert.deepEqual(posParams, {
      chaves: ['1', '2', '3'],
      valores: ['Maria', 'https://exemplo.com/grupo-t5', 'Equipe Suporte'],
      nomes: undefined,
      faltando: [],
    })
    assert.equal(
      renderMetaTemplateBody(posBody, posParams.valores, posParams.nomes),
      renderTemplate(posBody, posMap, lead, produtoVars).texto,
    )

    // Nomeado {{nome_curso}} + {{turma}}.
    const namedBody = 'Bem-vinda ao {{nome_curso}} da {{turma}}.'
    const namedMap = {
      nome_curso: '{produto}',
      turma: '{produto.nome_turma}',
    }
    const namedParams = resolveTemplateParameters(namedBody, namedMap, lead, produtoVars)
    assert.deepEqual(namedParams, {
      chaves: ['nome_curso', 'turma'],
      valores: ['Curso Exemplo', 'Turma 5'],
      nomes: ['nome_curso', 'turma'],
      faltando: [],
    })
    assert.equal(
      renderMetaTemplateBody(namedBody, namedParams.valores, namedParams.nomes),
      renderTemplate(namedBody, namedMap, lead, produtoVars).texto,
    )

    // Variável sem valor entra em faltando no formato '{{chave}}'.
    const missingParams = resolveTemplateParameters(
      'Oi {{1}}, pague o Pix {{2}} e entre em {{3}}',
      { '1': '{primeiro_nome}', '2': '{pix_codigo}', '3': '{produto.inexistente}' },
      lead,
      produtoVars,
    )
    assert.deepEqual(missingParams.faltando, ['{{2}}', '{{3}}'])
  })

  test('POL-14: AutomationJobSnapshotSchema valida buildJobSnapshot e recusa campo extra, UUID inválido e messageType inválido', () => {
    const valid = buildJobSnapshot({
      rule: { id: 10, version: 2, triggerEvent: 'boleto_gerado' },
      step: {
        id: 55,
        stepKey: '11111111-1111-4111-8111-111111111111',
        position: 1,
        delayMinutes: 30,
        messageType: 'text',
        templateName: null,
        templateLanguage: null,
        templateVariablesMap: null,
        templateSnapshot: null,
        content: 'Oi {primeiro_nome}!',
      },
      totalSteps: 3,
      eventOccurredAt: T0,
    })

    const parsed = AutomationJobSnapshotSchema.safeParse(valid)
    assert.equal(parsed.success, true)

    // Campo extra é recusado (.strict()).
    assert.equal(
      AutomationJobSnapshotSchema.safeParse({ ...valid, extra: 'nao-permitido' }).success,
      false,
    )

    // UUID inválido é recusado.
    assert.equal(
      AutomationJobSnapshotSchema.safeParse({ ...valid, stepKey: 'nao-e-uuid' }).success,
      false,
    )

    // messageType inválido é recusado.
    assert.equal(
      AutomationJobSnapshotSchema.safeParse({ ...valid, messageType: 'audio' }).success,
      false,
    )
  })
  test('POL-15: robustez pedida pelo qa (slug nulo, snapshot inválido, token sobrando, telefone sem 55, piso em Brasília)', () => {
    // D1: sem slug conhecido o motor nunca liga, nem com o id na lista; slug isolado em maiúsculas também fica bloqueado.
    const env = { AUTOMATION_ENGINE_COMPANY_IDS: '7' }
    assert.equal(isAutomationEngineEnabledFor(7, null, env), false)
    assert.equal(isAutomationEngineEnabledFor(7, undefined, env), false)
    assert.equal(isAutomationEngineEnabledFor(7, '  ', env), false)
    assert.equal(isAutomationEngineEnabledFor(7, 'ISABELA-FANINI', env), false)
    assert.equal(isAutomationEngineEnabledFor(7, 'demo-sac', env), true)
    assert.equal(isAutomationEngineEnabledFor(7, 'demo-sac', { AUTOMATION_ENGINE_COMPANY_IDS: '0' }), false)

    // D2: snapshot incoerente nunca parece válido.
    const base = {
      v: 1, ruleId: 1, ruleVersion: 1, stepKey: '11111111-1111-4111-8111-111111111111', stepId: 1,
      position: 1, totalSteps: 2, delayMinutes: 30, triggerEvent: 'boleto_gerado',
      eventOccurredAt: '2026-12-05T12:00:00.000Z', messageType: 'template',
      templateName: 'aviso_boleto', templateLanguage: 'pt_BR', templateVariablesMap: {},
      templateSnapshot: { name: 'aviso_boleto' }, content: null,
    }
    const parse = (patch: Record<string, unknown>) => AutomationJobSnapshotSchema.safeParse({ ...base, ...patch }).success
    const triggerOk = (AUTOMATION_TRIGGERS as readonly string[]).includes(base.triggerEvent)
    assert.equal(triggerOk, true)
    assert.equal(parse({}), true)
    assert.equal(parse({ templateName: null }), false)
    assert.equal(parse({ templateLanguage: '' }), false)
    assert.equal(parse({ templateSnapshot: null }), false)
    assert.equal(parse({ position: 3 }), true, 'etapa 3 com a 2 desligada é válida')
    assert.equal(parse({ position: 9 }), false)
    assert.equal(parse({ messageType: 'text', templateName: null, templateLanguage: null, templateSnapshot: null, content: null }), false)
    assert.equal(parse({ messageType: 'text', templateName: null, templateLanguage: null, templateSnapshot: null, content: '   ' }), false)

    // D3: token digitado errado ({boleto_urll}) vira "faltando", nunca texto para o cliente.
    const lead = leadRowToTemplateLead({ name: 'Maria Silva', phone: '5511999990001' } as RecoveryLeadPreviewSource)
    const erro = resolveTemplateParameters('Link: {{2}}', { '2': '{boleto_urll}' }, lead)
    assert.deepEqual(erro.faltando, ['{{2}}'])

    // R3: telefone nacional sem 55 e vazio.
    assert.deepEqual(getAutomationPhoneVariants(''), [])
    const nacional = getAutomationPhoneVariants('(11) 99999-0001')
    for (const forma of ['5511999990001', '551199990001', '11999990001']) assert.ok(nacional.includes(forma), forma)
    assert.ok(getAutomationPhoneVariants('5511999990001').includes('551199990001'))
    // QA pedaço 2 (D1): número de outro país de 11 dígitos mantém a grafia original.
    assert.ok(getAutomationPhoneVariants('15551234567').includes('15551234567'))
    assert.ok(getAutomationPhoneVariants('15551234567').includes('5515551234567'))

    // R1: empresa em UTC com grade 05-23h: às 06:00 de Brasília (09:00Z) o piso de Brasília ainda barra... e às 12:00Z (09:00 em Brasília) libera.
    const utcSchedule = { ...DEFAULT_AVAILABILITY_SCHEDULE, timezone: 'UTC' } as typeof DEFAULT_AVAILABILITY_SCHEDULE
    for (const key of ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado', 'domingo'] as const) {
      ;(utcSchedule as unknown as Record<string, unknown>)[key] = [{ inicio: '00:00', fim: '23:59' }]
    }
    const cedo = evaluateAutomationWindow({ schedule: utcSchedule, blockedDates: new Set(), now: new Date('2026-12-07T09:00:00Z') })
    assert.equal(cedo.allowed, false, '06:00 em Brasília fica fora do piso mesmo com a grade da empresa em UTC')
    const manha = evaluateAutomationWindow({ schedule: utcSchedule, blockedDates: new Set(), now: new Date('2026-12-07T12:00:00Z') })
    assert.equal(manha.allowed, true)
  })
})
