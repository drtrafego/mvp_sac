import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { and, asc, eq, isNotNull } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { AUTOMATION_JOB_TYPE } from '../src/lib/automations/constants'
import { AutomationJobSnapshotSchema } from '../src/lib/automations/job-snapshot'
import {
  TEST_PHONE,
  TEST_T0,
  TEST_WEBHOOK_SECRET,
  createAutomationEngineHarness,
  seedBoletoRuleFixture,
} from './automations-engine-harness'
import {
  FIXTURE_EMAIL,
  FIXTURE_NAME,
  FIXTURE_PHONE,
  buildKiwifyPayload,
} from './automations-platform-payloads'

type KiwifyRouteModule = typeof import('../src/app/api/webhooks/kiwify/[slug]/route')
type DispatchModule = typeof import('../src/lib/automations/dispatch')

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
const TEST_NOW = new Date(TEST_T0.getTime() + 10_000)

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_ISABELA = { id: 5331, name: 'Isabela Fanini', slug: 'isabela-fanini' }

describe('Motor de Automações: Rota Webhook Kiwify (KIW-1 a KIW-16)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let kiwifyRoute: KiwifyRouteModule
  let dispatchMod: DispatchModule
  let previousSacWebhookSecret: string | undefined
  let consoleErrorCalls: unknown[][]
  let consoleErrorSpy: { mock: { restore(): void } }

  before(async () => {
    previousSacWebhookSecret = process.env.SAC_WEBHOOK_SECRET
    delete process.env.SAC_WEBHOOK_SECRET

    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: true,
      companyIdsEnv: undefined,
    })
    kiwifyRoute = await import('../src/app/api/webhooks/kiwify/[slug]/route')
    dispatchMod = await import('../src/lib/automations/dispatch')
  })

  after(async () => {
    mock.timers.reset()
    assert.equal(harness.fetchMock.mock.callCount(), 0, 'rede proibida no teste')
    assert.equal(harness.sentWhatsAppCalls.length, 0, 'nenhum envio real permitido')
    if (previousSacWebhookSecret === undefined) {
      delete process.env.SAC_WEBHOOK_SECRET
    } else {
      process.env.SAC_WEBHOOK_SECRET = previousSacWebhookSecret
    }
    await harness.close()
  })

  beforeEach(async () => {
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

    await harness.db.insert(schema.companies).values([COMPANY_A, COMPANY_ISABELA])
    await harness.db.insert(schema.settings).values([
      { companyId: COMPANY_A.id, kiwifyEnabled: true, kiwifyWebhookToken: null },
      { companyId: COMPANY_ISABELA.id, kiwifyEnabled: true, kiwifyWebhookToken: null },
    ])

    harness.setCompanyIdsEnv(undefined)
    harness.resetSentWhatsAppCalls()
    harness.resetQueryCounts()
    mock.timers.enable({ apis: ['Date'], now: TEST_NOW.getTime() })

    consoleErrorCalls = []
    consoleErrorSpy = mock.method(console, 'error', (...args: unknown[]) => {
      consoleErrorCalls.push(args)
    })
  })

  afterEach(() => {
    const serialized = JSON.stringify(consoleErrorCalls)
    assert.equal(serialized.includes(FIXTURE_PHONE), false, 'log não pode conter telefone')
    assert.equal(serialized.includes(FIXTURE_NAME), false, 'log não pode conter nome')
    assert.equal(serialized.includes(FIXTURE_EMAIL), false, 'log não pode conter e-mail')
    assert.equal(serialized.toLowerCase().includes('params'), false, 'log não pode conter params')
    consoleErrorSpy.mock.restore()
    mock.timers.reset()
  })

  async function postKiwify(
    slug: string,
    payload: unknown,
    token = TEST_WEBHOOK_SECRET,
  ) {
    const req = new NextRequest(
      `http://localhost/api/webhooks/kiwify/${slug}?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    return kiwifyRoute.POST(req, { params: Promise.resolve({ slug }) })
  }

  async function seedLegacySequence(companyId: number, eventType: string, delays = [0, 1440]) {
    const [seq] = await harness.db
      .insert(schema.recoverySequences)
      .values({ companyId, eventType, name: `Legado ${eventType}`, isActive: true })
      .returning()
    const messages = await harness.db
      .insert(schema.sequenceMessages)
      .values(
        delays.map((delayMinutes, index) => ({
          sequenceId: seq.id,
          order: index + 1,
          delayMinutes,
          messageType: 'text',
          content: `Legado ${eventType} ${index + 1}`,
          isActive: true,
        })),
      )
      .returning()
    return { seq, messages }
  }

  test('KIW-1: flag vazia preserva legado em todos os eventos com 0 consultas automation_* e sem checkout_products', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'kiwify' })
    await seedLegacySequence(COMPANY_A.id, 'boleto', [0, 1440])
    await seedLegacySequence(COMPANY_A.id, 'cartao_recusado', [0])
    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()

    const events = [
      buildKiwifyPayload({ orderId: 'KW-1-BOL', webhookEventType: 'billet_created' }),
      buildKiwifyPayload({ orderId: 'KW-1-PIX', webhookEventType: 'pix_created' }),
      buildKiwifyPayload({ orderId: 'KW-1-CARD', webhookEventType: 'order_rejected' }),
      buildKiwifyPayload({ orderId: 'KW-1-PAID', webhookEventType: 'order_approved', approvedDate: '2026-12-07 10:00' }),
      buildKiwifyPayload({ orderId: 'KW-1-REF', webhookEventType: 'order_refunded' }),
      buildKiwifyPayload({ orderId: 'KW-1-AB', abandoned: true }),
    ]

    for (const evt of events) {
      const resp = await postKiwify(COMPANY_A.slug, evt)
      assert.equal(resp.status, 200)
      const body = (await resp.json()) as { ok: boolean; results: Array<{ outcome: string }> }
      assert.equal(body.ok, true)
      assert.equal(body.results[0].outcome, 'processed')
    }

    assert.equal(harness.getAutomationTableQueryCount(), 0)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.checkoutProducts)).length, 0)
    assert.equal((await harness.db.select().from(schema.recoveryLeads)).length, 6)
    const jobs = await harness.db.select().from(schema.messageJobs)
    assert.ok(jobs.length >= 3, 'legado deve agendar boleto e cartão recusado')
    assert.ok(jobs.every(j => j.automationEnrollmentId === null))
  })

  test('KIW-2: flag ligada sem regra ativa mantém jobs legados e registra sem_regra_ativa', async () => {
    await seedLegacySequence(COMPANY_A.id, 'cartao_recusado', [0])
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    // Boleto sem sequência legada e sem regra ativa -> motor registra sem_regra_ativa
    const respBoleto = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-2-BOL', webhookEventType: 'billet_created' }),
    )
    assert.equal(respBoleto.status, 200)
    const bodyBoleto = (await respBoleto.json()) as { ok: boolean; results: Array<{ outcome: string }> }
    assert.equal(bodyBoleto.ok, true)
    assert.equal(bodyBoleto.results[0].outcome, 'processed')

    const skipAudits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.equal(skipAudits.length, 1)
    assert.equal((skipAudits[0].payload as Record<string, unknown>).reason, 'sem_regra_ativa')
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)

    // Cartão recusado com sequência legada -> jobs legados preservados
    const respCard = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-2-CARD', webhookEventType: 'order_rejected' }),
    )
    assert.equal(respCard.status, 200)
    const jobs = await harness.db.select().from(schema.messageJobs)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].automationEnrollmentId, null)
  })

  test('KIW-3: flag + regra boleto ativa sem sequência antiga inscreve com platform kiwify, position com lacuna (L9) e sem restrição de horário', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      name: 'Boleto Kiwify',
    })
    // Desativa etapa 2 para testar lacuna de posição [1, 3] (L9)
    await harness.pg.query(
      `UPDATE automation_steps SET is_active = false WHERE rule_id = $1::int AND id = $2::int`,
      [ruleId, stepIds[1]],
    )
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const resp = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-3-BOL', createdAt: '2026-12-07 10:00' }),
    )
    assert.equal(resp.status, 200)
    const body = (await resp.json()) as { ok: boolean; results: Array<{ outcome: string; leadId: number }> }
    assert.equal(body.ok, true)
    assert.equal(body.results[0].outcome, 'processed')

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 1)
    assert.equal(enrollments[0].platform, 'kiwify')
    assert.equal(enrollments[0].status, 'ativa')
    assert.equal(enrollments[0].eventOccurredAt.toISOString(), TEST_T0.toISOString())

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(jobs.length, 2)
    assert.ok(jobs.every(j => j.jobType === AUTOMATION_JOB_TYPE && j.automationEnrollmentId === enrollments[0].id))
    assert.equal(jobs.filter(j => j.automationEnrollmentId === null).length, 0)

    const positions = jobs.map(j => AutomationJobSnapshotSchema.parse(j.messageSnapshot).position)
    assert.deepEqual(positions, [1, 3], 'position no snapshot deve preservar a posição do editor sem renumerar')

    // Fatia 10 (sem restrição de horário): sem janela na regra, o disparo às 22h de Brasília sai normalmente
    const openAllDay = [{ inicio: '00:00', fim: '23:59' }]
    const nightDecision = await dispatchMod.evaluateAutomationJob({
      job: jobs[0],
      company: COMPANY_A,
      whatsappProvider: 'uazapi',
      availabilitySchedule: {
        segunda: openAllDay,
        terca: openAllDay,
        quarta: openAllDay,
        quinta: openAllDay,
        sexta: openAllDay,
        sabado: openAllDay,
        domingo: openAllDay,
        timezone: 'America/Sao_Paulo',
        duracaoSlotMinutos: 30,
      },
      availabilityScheduleManual: true,
      nativeAvailabilitySchedule: null,
      blockedDates: new Set<string>(),
      lastInboundAt: null,
      now: new Date('2026-12-08T01:00:00.000Z'), // 22:00 America/Sao_Paulo
    })
    assert.equal(nightDecision.action, 'send')
  })

  test('KIW-4: exclusividade com sequência antiga ativa do boleto abstém motor com fluxo_antigo_em_uso (M17)', async () => {
    await seedLegacySequence(COMPANY_A.id, 'boleto', [0, 1440])
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const resp = await postKiwify(COMPANY_A.slug, buildKiwifyPayload({ orderId: 'KW-4-EXCL' }))
    assert.equal(resp.status, 200)

    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    const jobs = await harness.db.select().from(schema.messageJobs)
    assert.equal(jobs.length, 2)
    assert.ok(jobs.every(j => j.automationEnrollmentId === null))

    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.equal(audits.length, 1)
    assert.equal((audits[0].payload as Record<string, unknown>).reason, 'fluxo_antigo_em_uso')
  })

  test('KIW-5: pix_created e order_rejected inscrevem pix_gerado e cartao_recusado', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      triggerEvent: 'pix_gerado',
      name: 'Pix Kiwify',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      triggerEvent: 'cartao_recusado',
      name: 'Cartão Kiwify',
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const rPix = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-5-PIX', webhookEventType: 'pix_created' }),
    )
    const rCard = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-5-CARD', webhookEventType: 'order_rejected' }),
    )
    assert.equal(rPix.status, 200)
    assert.equal(rCard.status, 200)

    const enrollments = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .orderBy(asc(schema.automationEnrollments.id))
    assert.deepEqual(
      enrollments.map(e => ({ platform: e.platform, trigger: e.triggerEvent })),
      [
        { platform: 'kiwify', trigger: 'pix_gerado' },
        { platform: 'kiwify', trigger: 'cartao_recusado' },
      ],
    )
  })

  test('KIW-6: order_approved cancela boleto da mesma transação com [pagou] e inscreve compra_aprovada', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Kiwify',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      triggerEvent: 'compra_aprovada',
      name: 'Boas-vindas Kiwify',
      delays: [0, 1440, 4320],
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const rBol = await postKiwify(COMPANY_A.slug, buildKiwifyPayload({ orderId: 'KW-6-TX' }))
    assert.equal(rBol.status, 200)

    const rPaid = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({
        orderId: 'KW-6-TX',
        webhookEventType: 'order_approved',
        approvedDate: '2026-12-07 10:00',
      }),
    )
    assert.equal(rPaid.status, 200)

    const enrollments = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .orderBy(asc(schema.automationEnrollments.id))
    assert.equal(enrollments.length, 2)
    assert.equal(enrollments[0].triggerEvent, 'boleto_gerado')
    assert.equal(enrollments[0].status, 'interrompida')
    assert.equal(enrollments[0].stopReason, 'pagou')
    assert.equal(enrollments[1].triggerEvent, 'compra_aprovada')
    assert.equal(enrollments[1].status, 'ativa')

    const boletoJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollments[0].id))
    assert.equal(boletoJobs.length, 3)
    assert.ok(boletoJobs.every(j => j.status === 'cancelled' && j.error?.startsWith('[pagou]')))
  })

  test('KIW-7: order_approved de outro produto mantém jobs do motor de P1 e cancela só jobs legados (M3)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-7-P1', productId: 'KW-PROD-A' }),
    )

    // Lead legado do mesmo telefone com job legado (automationEnrollmentId nulo)
    const [legacyLead] = await harness.db
      .insert(schema.recoveryLeads)
      .values({
        companyId: COMPANY_A.id,
        platform: 'kiwify',
        eventType: 'boleto',
        phone: TEST_PHONE,
        productId: 'KW-PROD-LEG',
        transactionId: 'KW-7-LEG',
        orderDate: TEST_T0,
        status: 'pending',
      })
      .returning()
    const [legacyJob] = await harness.db
      .insert(schema.messageJobs)
      .values({
        leadId: legacyLead.id,
        scheduledFor: new Date(TEST_NOW.getTime() + 60 * MINUTE_MS),
        status: 'pending',
        messageOrder: 1,
      })
      .returning()

    const rPaidOther = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({
        orderId: 'KW-7-P2',
        productId: 'KW-PROD-B',
        webhookEventType: 'order_approved',
        approvedDate: '2026-12-07 10:00',
      }),
    )
    assert.equal(rPaidOther.status, 200)

    const motorJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(isNotNull(schema.messageJobs.automationEnrollmentId))
    assert.equal(motorJobs.length, 3)
    assert.ok(motorJobs.every(j => j.status === 'pending'), 'jobs do motor de outro produto não podem ser cancelados')

    const [legacyAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob.id))
    assert.equal(legacyAfter.status, 'cancelled')
  })

  test('KIW-8: order_refunded e chargeback aplicam parada reembolso sem nova inscrição', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await postKiwify(COMPANY_A.slug, buildKiwifyPayload({ orderId: 'KW-8-REF' }))
    await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-8-REF', webhookEventType: 'order_refunded' }),
    )

    await postKiwify(COMPANY_A.slug, buildKiwifyPayload({ orderId: 'KW-8-CB', productId: 'KW-PROD-2' }))
    await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-8-CB', productId: 'KW-PROD-2', webhookEventType: 'chargeback' }),
    )

    const enrollments = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .orderBy(asc(schema.automationEnrollments.id))
    assert.equal(enrollments.length, 2)
    assert.ok(enrollments.every(e => e.status === 'interrompida' && e.stopReason === 'reembolso'))
  })

  test('KIW-9: subscription_renewed para por pagamento sem boas-vindas (S2); subscription_late não inscreve', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Kiwify',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      triggerEvent: 'compra_aprovada',
      name: 'Boas-vindas Kiwify',
      delays: [0, 1440, 4320],
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await postKiwify(COMPANY_A.slug, buildKiwifyPayload({ orderId: 'KW-9-SUB' }))
    await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-9-SUB', webhookEventType: 'subscription_renewed' }),
    )
    await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({
        orderId: 'KW-9-LATE',
        webhookEventType: 'subscription_late',
        paymentMethod: 'boleto',
      }),
    )

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 1)
    assert.equal(enrollments[0].triggerEvent, 'boleto_gerado')
    assert.equal(enrollments[0].status, 'interrompida')
    assert.equal(enrollments[0].stopReason, 'pagou')
  })

  test('KIW-10: duplicata de boleto cria 1 inscrição e duplicata de order_approved reaplica parada idempotente', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const boletoPayload = buildKiwifyPayload({ orderId: 'KW-10-DUP' })
    const b1 = await postKiwify(COMPANY_A.slug, boletoPayload)
    const b2 = await postKiwify(COMPANY_A.slug, boletoPayload)
    assert.equal(b1.status, 200)
    assert.equal(b2.status, 200)
    assert.equal(((await b2.json()) as { results: Array<{ outcome: string }> }).results[0].outcome, 'duplicate')
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)

    const paidPayload = buildKiwifyPayload({
      orderId: 'KW-10-DUP',
      webhookEventType: 'order_approved',
      approvedDate: '2026-12-07 10:00',
    })
    await postKiwify(COMPANY_A.slug, paidPayload)
    const [enrAfterFirst] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrAfterFirst.status, 'interrompida')
    const stoppedAt = enrAfterFirst.stoppedAt?.toISOString()

    const p2 = await postKiwify(COMPANY_A.slug, paidPayload)
    assert.equal(p2.status, 200)
    assert.equal(((await p2.json()) as { results: Array<{ outcome: string }> }).results[0].outcome, 'duplicate')

    const [enrAfterDup] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrAfterDup.stoppedAt?.toISOString(), stoppedAt)

    // A parada é reaplicada na duplicata: reabre a inscrição e reenvia o mesmo pagamento.
    await harness.pg.exec(`UPDATE automation_enrollments SET status = 'ativa', stop_reason = NULL, stopped_at = NULL`)
    const p3 = await postKiwify(COMPANY_A.slug, paidPayload)
    assert.equal(p3.status, 200)
    const [enrReapplied] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrReapplied.status, 'interrompida')
  })

  test('KIW-11: lote com 2 eventos processa em ordem e erro no motor do 1º não impede o 2º', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await harness.pg.exec(`
      CREATE OR REPLACE FUNCTION fail_first_kw_batch() RETURNS trigger AS $$
      BEGIN
        IF NEW.transaction_id = 'KW-11-FIRST' THEN
          RAISE EXCEPTION 'falha simulada no 1o item do lote';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_fail_first_kw_batch
        BEFORE INSERT ON automation_enrollments
        FOR EACH ROW
        EXECUTE FUNCTION fail_first_kw_batch();
    `)

    try {
      const resp = await postKiwify(COMPANY_A.slug, [
        buildKiwifyPayload({ orderId: 'KW-11-FIRST', productId: 'KW-P1' }),
        buildKiwifyPayload({ orderId: 'KW-11-SECOND', productId: 'KW-P2' }),
      ])
      assert.equal(resp.status, 200)
      const body = (await resp.json()) as { ok: boolean; results: Array<{ outcome: string }> }
      assert.equal(body.ok, true)
      assert.deepEqual(
        body.results.map(r => r.outcome),
        ['processed', 'processed'],
      )

      assert.equal((await harness.db.select().from(schema.recoveryLeads)).length, 2)
      const enrollments = await harness.db.select().from(schema.automationEnrollments)
      assert.equal(enrollments.length, 1)
      assert.equal(enrollments[0].transactionId, 'KW-11-SECOND')
      assert.ok(consoleErrorCalls.length >= 1)
    } finally {
      await harness.pg.exec(`
        DROP TRIGGER IF EXISTS trg_fail_first_kw_batch ON automation_enrollments;
        DROP FUNCTION IF EXISTS fail_first_kw_batch();
      `)
    }
  })

  test('KIW-12: rota Kiwify da Isabela AGORA entra no motor (sem o guard !isIsabela): boleto com id na lista e regra ativa inscreve igual à empresa A (KIW-3), sem vazar para outra empresa', async () => {
    // 10/12/2026 (dono: "pode fazer"): o `if (!isIsabela)` da rota saiu junto com a entrada de AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY.
    // Antes este teste afirmava 0 consultas e 0 inscrições para a Isabela; agora ela se comporta como qualquer empresa habilitada.
    const { ruleId, stepIds } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_ISABELA.id,
      platform: 'kiwify',
      name: 'Regra Isabela',
    })
    // Regra equivalente na empresa A (mesmo id de plataforma): nada dela pode ser tocado pelo evento da Isabela.
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'kiwify', name: 'Regra A' })
    harness.setCompanyIdsEnv(String(COMPANY_ISABELA.id))
    harness.resetQueryCounts()

    const resp = await postKiwify(
      COMPANY_ISABELA.slug,
      buildKiwifyPayload({ orderId: 'KW-12-ISA', createdAt: '2026-12-07 10:00' }),
    )
    assert.equal(resp.status, 200)
    const body = (await resp.json()) as { ok: boolean; results: Array<{ outcome: string }> }
    assert.equal(body.ok, true)
    assert.equal(body.results[0].outcome, 'processed')

    // O motor foi consultado (antes eram 0 consultas).
    assert.ok(harness.getAutomationTableQueryCount() > 0, 'a rota da Isabela agora consulta o motor')

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 1)
    assert.equal(enrollments[0].companyId, COMPANY_ISABELA.id)
    assert.equal(enrollments[0].ruleId, ruleId)
    assert.equal(enrollments[0].platform, 'kiwify')
    assert.equal(enrollments[0].triggerEvent, 'boleto_gerado')
    assert.equal(enrollments[0].status, 'ativa')
    assert.equal(enrollments[0].transactionId, 'KW-12-ISA')
    assert.equal(enrollments[0].eventOccurredAt.toISOString(), TEST_T0.toISOString())

    // Um job do motor por etapa ativa, todos presos à inscrição da Isabela; nenhum job legado (a Isabela não tem sequência antiga aqui).
    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(jobs.length, stepIds.length)
    assert.ok(jobs.every(j => j.jobType === AUTOMATION_JOB_TYPE && j.automationEnrollmentId === enrollments[0].id))

    // Catálogo de produtos da Kiwify passa a ser populado para a Isabela, só com a empresa dela.
    const products = await harness.db.select().from(schema.checkoutProducts)
    assert.ok(products.length >= 1)
    assert.ok(products.every(p => p.companyId === COMPANY_ISABELA.id && p.platform === 'kiwify'))
  })

  test('KIW-12b: Isabela no motor: order_approved do mesmo pedido interrompe a inscrição com pagou (paradas também rodam na rota da Isabela)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_ISABELA.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_ISABELA.id))

    const boleto = await postKiwify(
      COMPANY_ISABELA.slug,
      buildKiwifyPayload({ orderId: 'KW-12B-ISA', createdAt: '2026-12-07 10:00' }),
    )
    assert.equal(boleto.status, 200)
    const [enrAtiva] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrAtiva.status, 'ativa')

    const paid = await postKiwify(
      COMPANY_ISABELA.slug,
      buildKiwifyPayload({
        orderId: 'KW-12B-ISA',
        webhookEventType: 'order_approved',
        approvedDate: '2026-12-07 10:00',
      }),
    )
    assert.equal(paid.status, 200)
    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 1)
    assert.equal(enrollments[0].companyId, COMPANY_ISABELA.id)
    assert.equal(enrollments[0].status, 'interrompida')
    assert.equal(enrollments[0].stopReason, 'pagou')
  })

  test('KIW-12c: Isabela no motor: sequência antiga ativa do mesmo evento tem prioridade (fluxo_antigo_em_uso) e o motor não cria inscrição nem job duplicado', async () => {
    await seedLegacySequence(COMPANY_ISABELA.id, 'boleto', [0])
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_ISABELA.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_ISABELA.id))

    const resp = await postKiwify(
      COMPANY_ISABELA.slug,
      buildKiwifyPayload({ orderId: 'KW-12C-ISA', createdAt: '2026-12-07 10:00' }),
    )
    assert.equal(resp.status, 200)

    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    const jobs = await harness.db.select().from(schema.messageJobs)
    assert.ok(jobs.every(j => j.jobType !== AUTOMATION_JOB_TYPE && j.automationEnrollmentId === null))
    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.equal(audits.length, 1)
    assert.equal((audits[0].payload as Record<string, unknown>).reason, 'fluxo_antigo_em_uso')
  })

  test('KIW-12d: Isabela com o id FORA da lista continua no legado: 0 consultas automation_*, 0 inscrições e sem catálogo (o deploy não liga nada sozinho)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_ISABELA.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))
    harness.resetQueryCounts()

    const resp = await postKiwify(
      COMPANY_ISABELA.slug,
      buildKiwifyPayload({ orderId: 'KW-12D-ISA', createdAt: '2026-12-07 10:00' }),
    )
    assert.equal(resp.status, 200)
    const body = (await resp.json()) as { ok: boolean; results: Array<{ outcome: string }> }
    assert.equal(body.results[0].outcome, 'processed')

    assert.equal(harness.getAutomationTableQueryCount(), 0)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.checkoutProducts)).length, 0)
  })

  test('KIW-13: carrinho abandonado com flag fica em carrinho_bloqueado sem inscrição', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      triggerEvent: 'carrinho_abandonado',
      name: 'Carrinho Kiwify',
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const resp = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-13-AB', abandoned: true }),
    )
    assert.equal(resp.status, 200)

    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.equal(audits.length, 1)
    assert.equal((audits[0].payload as Record<string, unknown>).reason, 'carrinho_bloqueado')
  })

  test('KIW-14: data ausente gera evento_sem_data; fuso America/Sao_Paulo (-03:00) converte 10:00 para 13:00Z (S5)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const rNoDate = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-14-NODATE', createdAt: null }),
    )
    assert.equal(rNoDate.status, 200)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.equal((audits[0].payload as Record<string, unknown>).reason, 'evento_sem_data')

    const rSp = await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-14-TZ', createdAt: '2026-12-07 10:00' }),
    )
    assert.equal(rSp.status, 200)
    const [enr] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enr.eventOccurredAt.toISOString(), '2026-12-07T13:00:00.000Z')
    const tzJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(tzJobs[0].scheduledFor.toISOString(), new Date(TEST_T0.getTime() + 30 * MINUTE_MS).toISOString())
    assert.equal(tzJobs[1].scheduledFor.toISOString(), new Date(TEST_T0.getTime() + DAY_MS).toISOString())
  })

  test('KIW-15: erro no motor com params não derruba o webhook e loga só resumo seguro (L5)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'kiwify' })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await harness.pg.exec(`
      CREATE OR REPLACE FUNCTION fail_kw_enr_with_params() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'falha simulada kiwify params: [5511999990001, Maria Silva]';
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_fail_kw_enr_with_params
        BEFORE INSERT ON automation_enrollments
        FOR EACH ROW
        EXECUTE FUNCTION fail_kw_enr_with_params();
    `)

    try {
      const resp = await postKiwify(COMPANY_A.slug, buildKiwifyPayload({ orderId: 'KW-15-ERR' }))
      assert.equal(resp.status, 200)
      const body = (await resp.json()) as { ok: boolean; results: Array<{ outcome: string }> }
      assert.equal(body.ok, true)
      assert.equal(body.results[0].outcome, 'processed')
      assert.equal(consoleErrorCalls.length >= 1, true)
      assert.equal((await harness.db.select().from(schema.recoveryLeads)).length, 1)
    } finally {
      await harness.pg.exec(`
        DROP TRIGGER IF EXISTS trg_fail_kw_enr_with_params ON automation_enrollments;
        DROP FUNCTION IF EXISTS fail_kw_enr_with_params();
      `)
    }
  })

  test('KIW-16: catálogo checkout_products só é populado quando a flag está ligada (S6)', async () => {
    // 1) Flag vazia -> sem linha no catálogo
    harness.setCompanyIdsEnv(undefined)
    await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({ orderId: 'KW-16-OFF', productId: 'KW-CAT-OFF' }),
    )
    assert.equal((await harness.db.select().from(schema.checkoutProducts)).length, 0)

    // 2) Flag ligada -> cria produto com platform 'kiwify'
    harness.setCompanyIdsEnv(String(COMPANY_A.id))
    await postKiwify(
      COMPANY_A.slug,
      buildKiwifyPayload({
        orderId: 'KW-16-ON',
        productId: 'KW-CAT-ON',
        productName: 'Curso Catálogo Kiwify',
      }),
    )
    const products = await harness.db
      .select()
      .from(schema.checkoutProducts)
      .where(
        and(
          eq(schema.checkoutProducts.companyId, COMPANY_A.id),
          eq(schema.checkoutProducts.platform, 'kiwify'),
          eq(schema.checkoutProducts.externalId, 'KW-CAT-ON'),
        ),
      )
    assert.equal(products.length, 1)
    assert.equal(products[0].name, 'Curso Catálogo Kiwify')
  })
})
