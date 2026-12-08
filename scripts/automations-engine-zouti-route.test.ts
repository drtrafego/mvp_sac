import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { and, asc, eq, isNotNull } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { AUTOMATION_JOB_TYPE } from '../src/lib/automations/constants'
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
  buildZoutiPayload,
} from './automations-platform-payloads'

type ZoutiRouteModule = typeof import('../src/app/api/webhooks/zouti/[slug]/route')

const MINUTE_MS = 60_000
const TEST_NOW = new Date(TEST_T0.getTime() + 10_000)

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_ISABELA = { id: 5331, name: 'Isabela Fanini', slug: 'isabela-fanini' }

describe('Motor de Automações: Rota Webhook Zouti (ZOU-1 a ZOU-5)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let zoutiRoute: ZoutiRouteModule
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
    zoutiRoute = await import('../src/app/api/webhooks/zouti/[slug]/route')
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
        recovery_leads,
        settings,
        companies
      RESTART IDENTITY CASCADE
    `)

    await harness.db.insert(schema.companies).values([COMPANY_A, COMPANY_ISABELA])
    await harness.db.insert(schema.settings).values([
      { companyId: COMPANY_A.id, zoutiEnabled: true, zoutiWebhookToken: null },
      { companyId: COMPANY_ISABELA.id, zoutiEnabled: true, zoutiWebhookToken: null },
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

  async function postZouti(
    slug: string,
    payload: unknown,
    token = TEST_WEBHOOK_SECRET,
  ) {
    const req = new NextRequest(
      `http://localhost/api/webhooks/zouti/${slug}?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    return zoutiRoute.POST(req, { params: Promise.resolve({ slug }) })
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

  test('ZOU-1: flag vazia preserva legado nas 6 variantes de status com 0 consultas automation_* e sem checkout_products (M15)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, platform: 'zouti' })
    await seedLegacySequence(COMPANY_A.id, 'boleto', [0, 1440])
    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()

    const events = [
      buildZoutiPayload({ id: 'ZT-1-BOL', status: 'AWAITING_PAYMENT', paymentMethod: 'BOLETO' }),
      buildZoutiPayload({ id: 'ZT-1-PIX', status: 'AWAITING_PAYMENT', paymentMethod: 'PIX' }),
      buildZoutiPayload({ id: 'ZT-1-CARD', status: 'AWAITING_PAYMENT', paymentMethod: 'CREDIT_CARD' }),
      buildZoutiPayload({ id: 'ZT-1-CANC', status: 'CANCELED', paymentMethod: 'BOLETO' }),
      buildZoutiPayload({ id: 'ZT-1-REF', status: 'REFUNDED', paymentMethod: 'CREDIT_CARD' }),
      buildZoutiPayload({ id: 'ZT-1-PAID', status: 'PAID', paymentMethod: 'CREDIT_CARD' }),
    ]

    for (const evt of events) {
      const resp = await postZouti(COMPANY_A.slug, evt)
      assert.equal(resp.status, 200)
      assert.deepEqual(await resp.json(), { ok: true })
    }

    assert.equal(harness.getAutomationTableQueryCount(), 0)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.checkoutProducts)).length, 0)
    assert.equal((await harness.db.select().from(schema.recoveryLeads)).length, 6)
    const jobs = await harness.db.select().from(schema.messageJobs)
    assert.equal(jobs.length, 2)
    assert.ok(jobs.every(j => j.automationEnrollmentId === null))
  })

  test('ZOU-2: AWAITING_PAYMENT com PIX, BOLETO e cartão inscreve; sem método fica fora do motor (S10, M10)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      triggerEvent: 'pix_gerado',
      name: 'Pix Zouti',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Zouti',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      triggerEvent: 'cartao_recusado',
      name: 'Cartão Zouti',
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({ id: 'ZT-2-PIX', status: 'AWAITING_PAYMENT', paymentMethod: 'PIX' }),
    )
    await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({ id: 'ZT-2-BOL', status: 'AWAITING_PAYMENT', paymentMethod: 'BOLETO' }),
    )
    await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({ id: 'ZT-2-CARD', status: 'AWAITING_PAYMENT', paymentMethod: 'CREDIT_CARD' }),
    )

    // Sem método -> motor NÃO inscreve (M10); com sequência legada ativa, legado agenda boleto
    await seedLegacySequence(COMPANY_A.id, 'boleto', [0])
    const rNoMethod = await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({ id: 'ZT-2-NOMETHOD', status: 'AWAITING_PAYMENT', paymentMethod: null }),
    )
    assert.equal(rNoMethod.status, 200)

    const enrollments = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .orderBy(asc(schema.automationEnrollments.id))
    assert.deepEqual(
      enrollments.map(e => ({ platform: e.platform, trigger: e.triggerEvent, tx: e.transactionId })),
      [
        { platform: 'zouti', trigger: 'pix_gerado', tx: 'ZT-2-PIX' },
        { platform: 'zouti', trigger: 'boleto_gerado', tx: 'ZT-2-BOL' },
        { platform: 'zouti', trigger: 'cartao_recusado', tx: 'ZT-2-CARD' },
      ],
    )

    const allJobs = await harness.db.select().from(schema.messageJobs)
    assert.equal(allJobs.filter(j => j.automationEnrollmentId === null).length, 1, 'legado agenda boleto sem método')
    assert.equal(allJobs.filter(j => j.jobType === AUTOMATION_JOB_TYPE).length, 9)
  })

  test('ZOU-3: dois PAID (ord_ e pmt_) fazem merge sem duplicar inscrição, reaplicam parada no merge e respeitam isNull (M5, M13, M14)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Zouti',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      triggerEvent: 'compra_aprovada',
      name: 'Boas-vindas Zouti',
      delays: [0, 1440, 4320],
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    // 1) Boleto do produto A (vai ser pago) e boleto do produto B (NÃO pode ser cancelado por isNull, M5)
    await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({
        id: 'ord_ZT3A',
        productId: 'ZT-PROD-A',
        status: 'AWAITING_PAYMENT',
        paymentMethod: 'BOLETO',
      }),
    )
    await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({
        id: 'ord_ZT3B',
        productId: 'ZT-PROD-B',
        status: 'AWAITING_PAYMENT',
        paymentMethod: 'BOLETO',
      }),
    )

    // Lead legado + job legado no mesmo telefone
    const [legacyLead] = await harness.db
      .insert(schema.recoveryLeads)
      .values({
        companyId: COMPANY_A.id,
        platform: 'zouti',
        eventType: 'boleto',
        phone: TEST_PHONE,
        productId: 'ZT-PROD-LEG',
        transactionId: 'ord_ZT3LEG',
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

    // 2) Primeiro PAID (ord_ZT3A, wasInserted = true): para boleto A, inscreve compra_aprovada, preserva boleto B
    const p1 = await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({
        id: 'ord_ZT3A',
        productId: 'ZT-PROD-A',
        status: 'PAID',
        paymentMethod: 'BOLETO',
        updatedAt: TEST_NOW.toISOString(),
      }),
    )
    assert.equal(p1.status, 200)
    assert.deepEqual(await p1.json(), { ok: true })

    // 3) Segundo PAID (pmt_ZT3A com order_id = ord_ZT3A, wasInserted = false, merge): NÃO inscreve de novo (M14)
    const p2 = await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({
        id: 'pmt_ZT3A',
        orderId: 'ord_ZT3A',
        productId: 'ZT-PROD-A',
        status: 'PAID',
        paymentMethod: 'BOLETO',
        updatedAt: TEST_NOW.toISOString(),
      }),
    )
    assert.equal(p2.status, 200)
    assert.deepEqual(await p2.json(), { ok: true, duplicate: true })

    const enrollments = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .orderBy(asc(schema.automationEnrollments.id))
    const paidEnrollments = enrollments.filter(e => e.triggerEvent === 'compra_aprovada')
    assert.equal(paidEnrollments.length, 1, 'merge de PAID não pode criar segunda inscrição de compra_aprovada')

    const boletoA = enrollments.find(e => e.transactionId === 'ord_ZT3A' && e.triggerEvent === 'boleto_gerado')!
    const boletoB = enrollments.find(e => e.transactionId === 'ord_ZT3B' && e.triggerEvent === 'boleto_gerado')!
    assert.equal(boletoA.status, 'interrompida')
    assert.equal(boletoA.stopReason, 'pagou')
    assert.equal(boletoB.status, 'ativa')

    const jobsB = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(
        and(
          eq(schema.messageJobs.automationEnrollmentId, boletoB.id),
          isNotNull(schema.messageJobs.automationEnrollmentId),
        ),
      )
    assert.equal(jobsB.length, 3)
    assert.ok(jobsB.every(j => j.status === 'pending'), 'cancelamento legado não pode tocar jobs do motor de outro produto (M5)')

    const [legacyAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob.id))
    assert.equal(legacyAfter.status, 'cancelled')

    // 4) Prova M13: parada efetivamente executada no ramo de merge (wasInserted = false)
    // Insere lead PAID prévio (ex.: recebido antes da flag), depois boleto inscrito e 2º PAID em merge
    await harness.db.insert(schema.recoveryLeads).values({
      companyId: COMPANY_A.id,
      platform: 'zouti',
      eventType: 'compra_aprovada',
      phone: TEST_PHONE,
      productId: 'ZT-PROD-M13',
      transactionId: 'ord_M13',
      orderDate: TEST_T0,
      status: 'completed',
    })
    const [enrM13] = await harness.db
      .insert(schema.automationEnrollments)
      .values({
        companyId: COMPANY_A.id,
        ruleId: boletoA.ruleId,
        ruleVersion: 1,
        leadId: boletoA.leadId,
        platform: 'zouti',
        triggerEvent: 'boleto_gerado',
        phone: TEST_PHONE,
        transactionId: 'ord_M13',
        productExternalId: 'ZT-PROD-M13',
        eventKey: 'tx:ord_M13',
        eventOccurredAt: TEST_T0,
        status: 'ativa',
      })
      .returning()

    const mergePaid = await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({
        id: 'pmt_M13',
        orderId: 'ord_M13',
        productId: 'ZT-PROD-M13',
        status: 'PAID',
        paymentMethod: 'PIX',
        updatedAt: TEST_NOW.toISOString(),
      }),
    )
    assert.equal(mergePaid.status, 200)
    assert.deepEqual(await mergePaid.json(), { ok: true, duplicate: true })

    const [enrM13After] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrM13.id))
    assert.equal(enrM13After.status, 'interrompida', 'ramo de merge da Zouti deve aplicar paradas (M13)')
    assert.equal(enrM13After.stopReason, 'pagou')
  })

  test('ZOU-4: CANCELED com e sem cartão inscreve compra_cancelada (S9); REFUNDED/DISPUTED/CHARGEBACK param por reembolso', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      triggerEvent: 'compra_cancelada',
      name: 'Cancelada Zouti',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Zouti',
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    // CANCELED sem cartão -> compra_cancelada (legado grava disputa)
    await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({
        id: 'ZT-4-CANC-BOL',
        productId: 'ZT-P4-1',
        status: 'CANCELED',
        paymentMethod: 'BOLETO',
      }),
    )
    // CANCELED com cartão -> compra_cancelada também (legado grava cartao_recusado)
    await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({
        id: 'ZT-4-CANC-CARD',
        productId: 'ZT-P4-2',
        status: 'CANCELED',
        paymentMethod: 'CREDIT_CARD',
      }),
    )

    const cancelLeads = await harness.db
      .select()
      .from(schema.recoveryLeads)
      .orderBy(asc(schema.recoveryLeads.id))
    assert.deepEqual(
      cancelLeads.map(l => ({ tx: l.transactionId, eventType: l.eventType })),
      [
        { tx: 'ZT-4-CANC-BOL', eventType: 'disputa' },
        { tx: 'ZT-4-CANC-CARD', eventType: 'cartao_recusado' },
      ],
    )

    const cancelEnrollments = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .orderBy(asc(schema.automationEnrollments.id))
    assert.equal(cancelEnrollments.length, 2)
    assert.ok(cancelEnrollments.every(e => e.triggerEvent === 'compra_cancelada'))

    // REFUNDED, DISPUTED e CHARGEBACK -> parada reembolso, sem nova inscrição
    for (const [idx, status] of (['REFUNDED', 'DISPUTED', 'CHARGEBACK'] as const).entries()) {
      const tx = `ZT-4-STOP-${idx}`
      const prod = `ZT-P4-S${idx}`
      await postZouti(
        COMPANY_A.slug,
        buildZoutiPayload({ id: tx, productId: prod, status: 'AWAITING_PAYMENT', paymentMethod: 'BOLETO' }),
      )
      await postZouti(
        COMPANY_A.slug,
        buildZoutiPayload({ id: tx, productId: prod, status }),
      )
      const [stopped] = await harness.db
        .select()
        .from(schema.automationEnrollments)
        .where(eq(schema.automationEnrollments.transactionId, tx))
      assert.equal(stopped.status, 'interrompida')
      assert.equal(stopped.stopReason, 'reembolso')
    }
  })

  test('ZOU-5: exclusividade (M17), carrinho bloqueado, Isabela inscrita como as demais, catálogo sob flag e erro seguro do motor', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Zouti',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      triggerEvent: 'carrinho_abandonado',
      name: 'Carrinho Zouti',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_ISABELA.id,
      platform: 'zouti',
      triggerEvent: 'boleto_gerado',
      name: 'Regra Isabela Zouti',
    })
    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_ISABELA.id}`)

    // 1) Exclusividade com sequência antiga ativa (M17)
    await seedLegacySequence(COMPANY_A.id, 'boleto', [0, 1440])
    const rExcl = await postZouti(
      COMPANY_A.slug,
      buildZoutiPayload({ id: 'ZT-5-EXCL', productId: 'ZT-CAT-5', productName: 'Curso Catálogo Zouti' }),
    )
    assert.equal(rExcl.status, 200)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.ok(audits.some(a => (a.payload as Record<string, unknown>).reason === 'fluxo_antigo_em_uso'))

    // Produto foi registrado no catálogo sob a flag
    const products = await harness.db
      .select()
      .from(schema.checkoutProducts)
      .where(
        and(
          eq(schema.checkoutProducts.companyId, COMPANY_A.id),
          eq(schema.checkoutProducts.platform, 'zouti'),
          eq(schema.checkoutProducts.externalId, 'ZT-CAT-5'),
        ),
      )
    assert.equal(products.length, 1)
    assert.equal(products[0].name, 'Curso Catálogo Zouti')

    // 2) Carrinho abandonado bloqueado
    const rCart = await postZouti(COMPANY_A.slug, buildZoutiPayload({ abandoned: true }))
    assert.equal(rCart.status, 200)
    const cartAudits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.ok(cartAudits.some(a => (a.payload as Record<string, unknown>).reason === 'carrinho_bloqueado'))

    // 3) Isabela (id na lista): inscrita como qualquer empresa na Zouti (dono, 08/12/2026); a empresa A não é afetada
    const rIsa = await postZouti(COMPANY_ISABELA.slug, buildZoutiPayload({ id: 'ZT-5-ISA' }))
    assert.equal(rIsa.status, 200)
    const isaEnrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(isaEnrollments.length, 1)
    assert.equal(isaEnrollments[0].companyId, COMPANY_ISABELA.id)
    // Sem o id dela na lista: desligada, nenhuma consulta em automation_*.
    harness.setCompanyIdsEnv(String(COMPANY_A.id))
    harness.resetQueryCounts()
    const rIsaOff = await postZouti(COMPANY_ISABELA.slug, buildZoutiPayload({ id: 'ZT-5-ISA-OFF' }))
    assert.equal(rIsaOff.status, 200)
    assert.equal(harness.getAutomationTableQueryCount(), 0)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
    // Limpa para o passo 4 e devolve a lista original.
    await harness.pg.exec(`DELETE FROM message_jobs; DELETE FROM automation_enrollments;`)
    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_ISABELA.id}`)

    // 4) Erro no motor não derruba o webhook nem vaza params/PII
    await harness.pg.exec(`DELETE FROM recovery_sequences`)
    await harness.pg.exec(`
      CREATE OR REPLACE FUNCTION fail_zt_enr_with_params() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'falha simulada zouti params: [5511999990001, Maria Silva]';
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_fail_zt_enr_with_params
        BEFORE INSERT ON automation_enrollments
        FOR EACH ROW
        EXECUTE FUNCTION fail_zt_enr_with_params();
    `)
    try {
      const rErr = await postZouti(COMPANY_A.slug, buildZoutiPayload({ id: 'ZT-5-ERR' }))
      assert.equal(rErr.status, 200)
      assert.deepEqual(await rErr.json(), { ok: true })
      assert.ok(consoleErrorCalls.length >= 1)
    } finally {
      await harness.pg.exec(`
        DROP TRIGGER IF EXISTS trg_fail_zt_enr_with_params ON automation_enrollments;
        DROP FUNCTION IF EXISTS fail_zt_enr_with_params();
      `)
    }
  })
})
