// Regressão byte a byte das 3 rotas legadas (Kiwify, Greenn e Zouti) contra golden (seção G.5).
// Propositalmente SEM imports de platform-events.ts nem platform-engine.ts para rodar no main antes das edições.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { NextRequest } from 'next/server'
import { asc } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import {
  TEST_T0,
  TEST_WEBHOOK_SECRET,
  createAutomationEngineHarness,
  seedBoletoRuleFixture,
} from './automations-engine-harness'
import {
  FIXTURE_PHONE,
  FIXTURE_PHONE_ALT,
  buildGreennPayload,
  buildKiwifyPayload,
  buildZoutiPayload,
} from './automations-platform-payloads'

type KiwifyRouteModule = typeof import('../src/app/api/webhooks/kiwify/[slug]/route')
type GreennRouteModule = typeof import('../src/app/api/webhooks/greenn/[slug]/route')
type ZoutiRouteModule = typeof import('../src/app/api/webhooks/zouti/[slug]/route')

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GOLDEN_PATH = path.join(REPO_ROOT, 'scripts/fixtures/platform-legacy-golden.json')
const TEST_NOW = new Date(TEST_T0.getTime() + 10_000)

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }

type ScenarioKind =
  | 'flag_vazia'
  | 'flag_outra_empresa'
  | 'flag_empresa_sem_regra_com_legado'
  | 'flag_empresa_com_regra_e_legado'

type PlatformKind = 'kiwify' | 'greenn' | 'zouti'

interface ScenarioSnapshot {
  responses: Array<{ label: string; status: number; body: unknown }>
  leads: Array<Record<string, unknown>>
  jobs: Array<Record<string, unknown>>
  audits: Array<Record<string, unknown>>
  sentWhatsApp: Array<Record<string, unknown>>
}

function toOffsetMs(value: Date | null | undefined): number | null {
  if (!value) return null
  return value.getTime() - TEST_T0.getTime()
}

describe('Regressão byte a byte das 3 rotas legadas (G.5 golden)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let kiwifyRoute: KiwifyRouteModule
  let greennRoute: GreennRouteModule
  let zoutiRoute: ZoutiRouteModule
  let previousSacWebhookSecret: string | undefined

  before(async () => {
    previousSacWebhookSecret = process.env.SAC_WEBHOOK_SECRET
    delete process.env.SAC_WEBHOOK_SECRET

    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: true,
      companyIdsEnv: undefined,
    })
    kiwifyRoute = await import('../src/app/api/webhooks/kiwify/[slug]/route')
    greennRoute = await import('../src/app/api/webhooks/greenn/[slug]/route')
    zoutiRoute = await import('../src/app/api/webhooks/zouti/[slug]/route')
  })

  after(async () => {
    mock.timers.reset()
    assert.equal(harness.fetchMock.mock.callCount(), 0, 'rede proibida no teste')
    if (previousSacWebhookSecret === undefined) {
      delete process.env.SAC_WEBHOOK_SECRET
    } else {
      process.env.SAC_WEBHOOK_SECRET = previousSacWebhookSecret
    }
    await harness.close()
  })

  async function resetDatabase() {
    await harness.pg.exec(`
      TRUNCATE
        message_jobs,
        automation_enrollments,
        automation_steps,
        automation_rules,
        checkout_products,
        sequence_messages,
        recovery_sequences,
        sac_audit_events,
        whatsapp_messages,
        webhook_received,
        company_pause_switches,
        lead_tags,
        meta_message_templates,
        recovery_leads,
        settings,
        companies
      RESTART IDENTITY CASCADE
    `)

    await harness.db.insert(schema.companies).values([COMPANY_A, COMPANY_B])
    await harness.db.insert(schema.settings).values([
      {
        companyId: COMPANY_A.id,
        kiwifyEnabled: true,
        kiwifyWebhookToken: null,
        greennEnabled: true,
        greennWebhookToken: null,
        zoutiEnabled: true,
        zoutiWebhookToken: null,
      },
      {
        companyId: COMPANY_B.id,
        kiwifyEnabled: true,
        kiwifyWebhookToken: null,
        greennEnabled: true,
        greennWebhookToken: null,
        zoutiEnabled: true,
        zoutiWebhookToken: null,
      },
    ])
    harness.resetSentWhatsAppCalls()
    harness.resetQueryCounts()
  }

  async function seedLegacySequences(companyId: number) {
    const specs: Array<{ eventType: string; delays: number[] }> = [
      { eventType: 'boleto', delays: [0, 1440] },
      { eventType: 'cartao_recusado', delays: [0] },
      { eventType: 'pix', delays: [60] },
      { eventType: 'compra_aprovada', delays: [0] },
    ]
    for (const spec of specs) {
      const [seq] = await harness.db
        .insert(schema.recoverySequences)
        .values({
          companyId,
          eventType: spec.eventType,
          name: `Legado ${spec.eventType}`,
          isActive: true,
        })
        .returning()
      await harness.db.insert(schema.sequenceMessages).values(
        spec.delays.map((delayMinutes, idx) => ({
          sequenceId: seq.id,
          order: idx + 1,
          delayMinutes,
          messageType: 'text',
          content: `Legado ${spec.eventType} ${idx + 1}`,
          isActive: true,
        })),
      )
    }
  }

  async function seedActiveRules(companyId: number, platform: PlatformKind) {
    for (const triggerEvent of [
      'boleto_gerado',
      'pix_gerado',
      'cartao_recusado',
      'compra_aprovada',
    ] as const) {
      await seedBoletoRuleFixture(harness.pg, {
        companyId,
        platform,
        triggerEvent,
        name: `Regra ${platform} ${triggerEvent}`,
      })
    }
  }

  async function postEvent(platform: PlatformKind, payload: unknown) {
    const req = new NextRequest(
      `http://localhost/api/webhooks/${platform}/${COMPANY_A.slug}?token=${encodeURIComponent(TEST_WEBHOOK_SECRET)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    const ctx = { params: Promise.resolve({ slug: COMPANY_A.slug }) }
    if (platform === 'kiwify') return kiwifyRoute.POST(req, ctx)
    if (platform === 'greenn') return greennRoute.POST(req, ctx)
    return zoutiRoute.POST(req, ctx)
  }

  function buildScenarioEvents(platform: PlatformKind): Array<{ label: string; payload: unknown }> {
    if (platform === 'kiwify') {
      return [
        { label: 'boleto', payload: buildKiwifyPayload({ orderId: 'KW-GOLD-BOL', phone: FIXTURE_PHONE }) },
        { label: 'pix', payload: buildKiwifyPayload({ orderId: 'KW-GOLD-PIX', webhookEventType: 'pix_created', phone: FIXTURE_PHONE }) },
        { label: 'cartao_recusado', payload: buildKiwifyPayload({ orderId: 'KW-GOLD-CARD', webhookEventType: 'order_rejected', phone: FIXTURE_PHONE_ALT }) },
        { label: 'compra_aprovada', payload: buildKiwifyPayload({ orderId: 'KW-GOLD-BOL', webhookEventType: 'order_approved', approvedDate: '2026-12-07 10:00', phone: FIXTURE_PHONE }) },
        { label: 'reembolso', payload: buildKiwifyPayload({ orderId: 'KW-GOLD-REF', webhookEventType: 'order_refunded', phone: FIXTURE_PHONE_ALT }) },
        { label: 'carrinho', payload: buildKiwifyPayload({ orderId: 'KW-GOLD-AB', abandoned: true, phone: FIXTURE_PHONE_ALT }) },
      ]
    }
    if (platform === 'greenn') {
      return [
        { label: 'boleto', payload: buildGreennPayload({ transaction: 'GR-GOLD-BOL', currentStatus: 'waiting_payment', saleMethod: 'BOLETO', phone: FIXTURE_PHONE }) },
        { label: 'pix', payload: buildGreennPayload({ transaction: 'GR-GOLD-PIX', currentStatus: 'waiting_payment', saleMethod: 'PIX', phone: FIXTURE_PHONE }) },
        { label: 'cartao_recusado', payload: buildGreennPayload({ transaction: 'GR-GOLD-CARD', currentStatus: 'refused', saleMethod: 'CREDIT_CARD', phone: FIXTURE_PHONE_ALT }) },
        { label: 'compra_aprovada', payload: buildGreennPayload({ transaction: 'GR-GOLD-BOL', currentStatus: 'paid', saleMethod: 'BOLETO', phone: FIXTURE_PHONE }) },
        { label: 'reembolso', payload: buildGreennPayload({ transaction: 'GR-GOLD-REF', currentStatus: 'refunded', phone: FIXTURE_PHONE_ALT }) },
        { label: 'carrinho', payload: buildGreennPayload({ abandoned: true, phone: FIXTURE_PHONE_ALT }) },
      ]
    }
    return [
      { label: 'boleto', payload: buildZoutiPayload({ id: 'ZT-GOLD-BOL', status: 'AWAITING_PAYMENT', paymentMethod: 'BOLETO', phone: FIXTURE_PHONE }) },
      { label: 'pix', payload: buildZoutiPayload({ id: 'ZT-GOLD-PIX', status: 'AWAITING_PAYMENT', paymentMethod: 'PIX', phone: FIXTURE_PHONE }) },
      { label: 'cartao_recusado', payload: buildZoutiPayload({ id: 'ZT-GOLD-CARD', status: 'AWAITING_PAYMENT', paymentMethod: 'CREDIT_CARD', phone: FIXTURE_PHONE_ALT }) },
      { label: 'compra_aprovada', payload: buildZoutiPayload({ id: 'ZT-GOLD-BOL', status: 'PAID', paymentMethod: 'BOLETO', updatedAt: TEST_NOW.toISOString(), phone: FIXTURE_PHONE }) },
      { label: 'reembolso', payload: buildZoutiPayload({ id: 'ZT-GOLD-REF', status: 'REFUNDED', phone: FIXTURE_PHONE_ALT }) },
      { label: 'carrinho', payload: buildZoutiPayload({ id: 'ab_ZT-GOLD', abandoned: true, phone: FIXTURE_PHONE_ALT }) },
    ]
  }

  async function runScenario(
    platform: PlatformKind,
    scenario: ScenarioKind,
  ): Promise<ScenarioSnapshot> {
    mock.timers.reset()
    mock.timers.enable({ apis: ['Date'], now: TEST_NOW.getTime() })
    try {
      await resetDatabase()
      await seedLegacySequences(COMPANY_A.id)

      if (scenario === 'flag_vazia') {
        harness.setCompanyIdsEnv(undefined)
      } else if (scenario === 'flag_outra_empresa') {
        harness.setCompanyIdsEnv(String(COMPANY_B.id))
      } else if (scenario === 'flag_empresa_sem_regra_com_legado') {
        harness.setCompanyIdsEnv(String(COMPANY_A.id))
      } else {
        await seedActiveRules(COMPANY_A.id, platform)
        harness.setCompanyIdsEnv(String(COMPANY_A.id))
      }

      harness.resetQueryCounts()
      const responses: Array<{ label: string; status: number; body: unknown }> = []
      for (const item of buildScenarioEvents(platform)) {
        const resp = await postEvent(platform, item.payload)
        responses.push({
          label: item.label,
          status: resp.status,
          body: await resp.json(),
        })
      }

      if (scenario === 'flag_vazia' || scenario === 'flag_outra_empresa') {
        assert.equal(
          harness.getAutomationTableQueryCount(),
          0,
          `${platform}/${scenario}: nenhuma consulta automation_* permitida`,
        )
      }

      const rawLeads = await harness.db
        .select()
        .from(schema.recoveryLeads)
        .orderBy(asc(schema.recoveryLeads.id))
      const leads = rawLeads.map(l => ({
        companyId: l.companyId,
        platform: l.platform,
        eventType: l.eventType,
        phone: l.phone,
        name: l.name,
        email: l.email,
        productId: l.productId,
        productName: l.productName,
        productValue: l.productValue,
        priority: l.priority,
        transactionId: l.transactionId,
        paymentType: l.paymentType,
        installments: l.installments,
        boletoCode: l.boletoCode,
        boletoUrl: l.boletoUrl,
        boletoExpiryOffsetMs: toOffsetMs(l.boletoExpiry),
        pixCode: l.pixCode,
        pixExpiryOffsetMs: toOffsetMs(l.pixExpiry),
        checkoutUrl: l.checkoutUrl,
        orderDateOffsetMs: toOffsetMs(l.orderDate),
        approvedDateOffsetMs: toOffsetMs(l.approvedDate),
        status: l.status,
        convertedFrom: l.convertedFrom,
        whatsappConsentStatus: l.whatsappConsentStatus,
      }))

      const rawJobs = await harness.db
        .select()
        .from(schema.messageJobs)
        .orderBy(asc(schema.messageJobs.id))
      const jobs = rawJobs.map(j => ({
        status: j.status,
        checkBeforeSend: j.checkBeforeSend,
        messageOrder: j.messageOrder,
        jobType: j.jobType,
        idempotencyKey: j.idempotencyKey,
        error: j.error,
        upsellContent: j.upsellContent,
        automationRuleId: j.automationRuleId,
        automationStepId: j.automationStepId,
        automationEnrollmentId: j.automationEnrollmentId,
        scheduledForOffsetMs: toOffsetMs(j.scheduledFor),
      }))

      const rawAudits = await harness.db
        .select()
        .from(schema.sacAuditEvents)
        .orderBy(asc(schema.sacAuditEvents.id))
      const audits = rawAudits
        .filter(a => !a.type.startsWith('automation_'))
        .map(a => ({
          companyId: a.companyId,
          type: a.type,
          actorType: a.actorType,
          actorId: a.actorId,
          actorName: a.actorName,
          referenceType: a.referenceType,
          payload: a.payload,
        }))

      const sentWhatsApp = harness.sentWhatsAppCalls.map(call => ({
        phone: call.phone,
        message: call.message,
        companyId: call.companyId,
      }))

      return { responses, leads, jobs, audits, sentWhatsApp }
    } finally {
      mock.timers.reset()
    }
  }

  test('LEG-GOLDEN: snapshot normalizado dos 12 cenários (3 rotas x 4 estados) bate byte a byte com o golden do main', async () => {
    const platforms: PlatformKind[] = ['kiwify', 'greenn', 'zouti']
    const scenarios: ScenarioKind[] = [
      'flag_vazia',
      'flag_outra_empresa',
      'flag_empresa_sem_regra_com_legado',
      'flag_empresa_com_regra_e_legado',
    ]

    const actual: Record<string, ScenarioSnapshot> = {}
    for (const platform of platforms) {
      for (const scenario of scenarios) {
        actual[`${platform}:${scenario}`] = await runScenario(platform, scenario)
      }
    }

    assert.equal(Object.keys(actual).length, 12)

    if (process.env.GOLDEN_WRITE === '1') {
      mkdirSync(path.dirname(GOLDEN_PATH), { recursive: true })
      writeFileSync(GOLDEN_PATH, `${JSON.stringify(actual, null, 2)}\n`, 'utf8')
      assert.ok(existsSync(GOLDEN_PATH))
      return
    }

    assert.ok(
      existsSync(GOLDEN_PATH),
      `Arquivo golden ausente em ${GOLDEN_PATH}. Gere primeiro no main (antes de aplicar EDICOES-1) rodando com GOLDEN_WRITE=1.`,
    )
    const expected = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Record<string, ScenarioSnapshot>
    assert.deepEqual(actual, expected)
  })
})
