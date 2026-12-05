import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { and, asc, eq, isNotNull } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { AUTOMATION_JOB_TYPE } from '../src/lib/automations/constants'
import { extractGreennStopContext } from '../src/lib/automations/platform-events'
import {
  TEST_PHONE,
  TEST_WEBHOOK_SECRET,
  createAutomationEngineHarness,
  seedBoletoRuleFixture,
} from './automations-engine-harness'
import {
  FIXTURE_EMAIL,
  FIXTURE_NAME,
  FIXTURE_PHONE,
  buildGreennPayload,
} from './automations-platform-payloads'

type GreennRouteModule = typeof import('../src/app/api/webhooks/greenn/[slug]/route')

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }

describe('Motor de Automações: Rota Webhook Greenn (GRN-1 a GRN-7 e GRN-PAR)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let greennRoute: GreennRouteModule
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
    greennRoute = await import('../src/app/api/webhooks/greenn/[slug]/route')
  })

  after(async () => {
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

    await harness.db.insert(schema.companies).values([COMPANY_A])
    await harness.db.insert(schema.settings).values([
      { companyId: COMPANY_A.id, greennEnabled: true, greennWebhookToken: null },
    ])

    harness.setCompanyIdsEnv(undefined)
    harness.resetSentWhatsAppCalls()
    harness.resetQueryCounts()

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
  })

  // Greenn usa created_at do banco (relógio real do PGlite) como eventAt (C3),
  // portanto activatedAt e validades de teste são relativas ao relógio atual.
  function recentActivatedAt() {
    return new Date(Date.now() - 60 * MINUTE_MS)
  }

  function futureExpiryIso() {
    return new Date(Date.now() + 3 * DAY_MS).toISOString()
  }

  async function postGreenn(
    slug: string,
    payload: unknown,
    token = TEST_WEBHOOK_SECRET,
  ) {
    const req = new NextRequest(
      `http://localhost/api/webhooks/greenn/${slug}?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    return greennRoute.POST(req, { params: Promise.resolve({ slug }) })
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

  test('GRN-1: flag vazia preserva legado em paid, PIX, refused e checkoutAbandoned com 0 consultas automation_* (M15)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      activatedAt: recentActivatedAt(),
    })
    await seedLegacySequence(COMPANY_A.id, 'cartao_recusado', [0])
    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()

    const events = [
      buildGreennPayload({
        transaction: 'GR-1-PIX',
        currentStatus: 'waiting_payment',
        saleMethod: 'PIX',
        pixExpirationDate: futureExpiryIso(),
      }),
      buildGreennPayload({
        transaction: 'GR-1-REF',
        currentStatus: 'refused',
        saleMethod: 'CREDIT_CARD',
      }),
      buildGreennPayload({
        transaction: 'GR-1-PAID',
        currentStatus: 'paid',
        saleMethod: 'PIX',
      }),
      buildGreennPayload({ abandoned: true }),
    ]

    for (const evt of events) {
      const resp = await postGreenn(COMPANY_A.slug, evt)
      assert.equal(resp.status, 200)
      assert.deepEqual(await resp.json(), { ok: true })
    }

    assert.equal(harness.getAutomationTableQueryCount(), 0)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.checkoutProducts)).length, 0)
    assert.equal((await harness.db.select().from(schema.recoveryLeads)).length, 4)
    const jobs = await harness.db.select().from(schema.messageJobs)
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].automationEnrollmentId, null)
  })

  test('GRN-2: flag + regra pix_gerado inscreve usando lead.createdAt como eventAt (C3, M11)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      triggerEvent: 'pix_gerado',
      name: 'Pix Greenn',
      activatedAt: recentActivatedAt(),
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const resp = await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-2-PIX',
        currentStatus: 'waiting_payment',
        saleMethod: 'PIX',
        pixExpirationDate: futureExpiryIso(),
      }),
    )
    assert.equal(resp.status, 200)
    assert.deepEqual(await resp.json(), { ok: true })

    const [lead] = await harness.db.select().from(schema.recoveryLeads)
    assert.equal(lead.orderDate, null)
    assert.equal(lead.approvedDate, null)
    assert.ok(lead.createdAt)

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 1)
    assert.equal(enrollments[0].platform, 'greenn')
    assert.equal(enrollments[0].triggerEvent, 'pix_gerado')
    assert.equal(enrollments[0].eventOccurredAt.toISOString(), lead.createdAt.toISOString())

    const jobs = await harness.db.select().from(schema.messageJobs)
    assert.equal(jobs.length, 3)
    assert.ok(jobs.every(j => j.jobType === AUTOMATION_JOB_TYPE))
  })

  test('GRN-3: waiting_payment BOLETO inscreve; sem método, pending_payment e unpaid ficam fora do motor (S10, M9)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Greenn',
      activatedAt: recentActivatedAt(),
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      triggerEvent: 'cartao_recusado',
      name: 'Cartão Greenn',
      activatedAt: recentActivatedAt(),
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    // 1) waiting_payment com BOLETO -> inscreve boleto_gerado
    const rBol = await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-3-BOL',
        currentStatus: 'waiting_payment',
        saleMethod: 'BOLETO',
        boletoExpirationDate: futureExpiryIso(),
      }),
    )
    assert.equal(rBol.status, 200)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)

    // 2) pending_payment e unpaid -> motor NÃO inscreve cartao_recusado (M9)
    await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-3-PEND',
        currentStatus: 'pending_payment',
        saleMethod: 'CREDIT_CARD',
      }),
    )
    await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-3-UNPAID',
        currentStatus: 'unpaid',
        saleMethod: 'CREDIT_CARD',
      }),
    )
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)

    // 3) waiting_payment SEM método -> legado agenda boleto (com sequência ativa) e motor NÃO inscreve
    await seedLegacySequence(COMPANY_A.id, 'boleto', [0])
    await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-3-NOMETHOD',
        currentStatus: 'waiting_payment',
        saleMethod: null,
        productMethod: null,
      }),
    )
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
    const allJobs = await harness.db.select().from(schema.messageJobs)
    const legacyJobs = allJobs.filter(j => j.automationEnrollmentId === null)
    assert.equal(legacyJobs.length, 1)
    assert.equal(legacyJobs[0].status, 'pending')
    assert.equal(legacyJobs[0].jobType, null)
  })

  test('GRN-4: paid cancela mesma transação; paid de outro produto mantém jobs do motor e cancela só legado (M4)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Greenn',
      activatedAt: recentActivatedAt(),
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    // Boleto produto A
    await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-4-A',
        productId: 'GR-PROD-A',
        currentStatus: 'waiting_payment',
        saleMethod: 'BOLETO',
        boletoExpirationDate: futureExpiryIso(),
      }),
    )
    // Boleto produto B
    await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-4-B',
        productId: 'GR-PROD-B',
        currentStatus: 'waiting_payment',
        saleMethod: 'BOLETO',
        boletoExpirationDate: futureExpiryIso(),
      }),
    )

    // Lead legado + job legado no mesmo telefone
    const [legacyLead] = await harness.db
      .insert(schema.recoveryLeads)
      .values({
        companyId: COMPANY_A.id,
        platform: 'greenn',
        eventType: 'boleto',
        phone: TEST_PHONE,
        productId: 'GR-PROD-LEG',
        transactionId: 'GR-4-LEG',
        status: 'pending',
      })
      .returning()
    const [legacyJob] = await harness.db
      .insert(schema.messageJobs)
      .values({
        leadId: legacyLead.id,
        scheduledFor: new Date(Date.now() + 60 * MINUTE_MS),
        status: 'pending',
        messageOrder: 1,
      })
      .returning()

    // Pagamento do produto A cancela inscrição A e job legado, mas NÃO cancela inscrição B
    const rPaidA = await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-4-A',
        productId: 'GR-PROD-A',
        currentStatus: 'paid',
        saleMethod: 'BOLETO',
      }),
    )
    assert.equal(rPaidA.status, 200)
    assert.deepEqual(await rPaidA.json(), { ok: true })

    const enrollments = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .orderBy(asc(schema.automationEnrollments.id))
    assert.equal(enrollments.length, 2)
    assert.equal(enrollments[0].status, 'interrompida')
    assert.equal(enrollments[0].stopReason, 'pagou')
    assert.equal(enrollments[1].status, 'ativa')

    const jobsB = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(
        and(
          eq(schema.messageJobs.automationEnrollmentId, enrollments[1].id),
          isNotNull(schema.messageJobs.automationEnrollmentId),
        ),
      )
    assert.equal(jobsB.length, 3)
    assert.ok(jobsB.every(j => j.status === 'pending'), 'jobs do motor de outro produto devem continuar pendentes')

    const [legacyJobAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob.id))
    assert.equal(legacyJobAfter.status, 'cancelled')
  })

  test('GRN-5: reembolso antecipado (refunded e chargeback) responde skipped=true, não cria lead/job e para inscrição (M12)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Greenn',
      activatedAt: recentActivatedAt(),
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-5-REF',
        productId: 'GR-P5-1',
        currentStatus: 'waiting_payment',
        saleMethod: 'BOLETO',
        boletoExpirationDate: futureExpiryIso(),
      }),
    )
    await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-5-CB',
        productId: 'GR-P5-2',
        currentStatus: 'waiting_payment',
        saleMethod: 'BOLETO',
        boletoExpirationDate: futureExpiryIso(),
      }),
    )
    const leadsBefore = (await harness.db.select().from(schema.recoveryLeads)).length
    const jobsBefore = (await harness.db.select().from(schema.messageJobs)).length

    // 1) refunded -> resposta exata { ok: true, skipped: true } e para a transação GR-5-REF
    const rRef = await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-5-REF',
        productId: 'GR-P5-1',
        currentStatus: 'refunded',
      }),
    )
    assert.equal(rRef.status, 200)
    assert.deepEqual(await rRef.json(), { ok: true, skipped: true })

    // 2) chargeback -> resposta exata { ok: true, skipped: true } e para a transação GR-5-CB
    const rCb = await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-5-CB',
        productId: 'GR-P5-2',
        currentStatus: 'chargeback',
      }),
    )
    assert.equal(rCb.status, 200)
    assert.deepEqual(await rCb.json(), { ok: true, skipped: true })

    assert.equal((await harness.db.select().from(schema.recoveryLeads)).length, leadsBefore)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, jobsBefore)

    const enrollments = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .orderBy(asc(schema.automationEnrollments.id))
    assert.equal(enrollments.length, 2)
    assert.ok(enrollments.every(e => e.status === 'interrompida' && e.stopReason === 'reembolso'))

    const allJobs = await harness.db.select().from(schema.messageJobs)
    assert.ok(allJobs.every(j => j.status === 'cancelled' && j.error?.startsWith('[reembolso]')))

    // 3) Com flag vazia: reembolso antecipado faz 0 consultas automation_* e não altera inscrição ativa
    await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-5-OFF',
        productId: 'GR-P5-3',
        currentStatus: 'waiting_payment',
        saleMethod: 'BOLETO',
        boletoExpirationDate: futureExpiryIso(),
      }),
    )
    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()

    const rOff = await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-5-OFF',
        productId: 'GR-P5-3',
        currentStatus: 'refunded',
      }),
    )
    assert.equal(rOff.status, 200)
    assert.deepEqual(await rOff.json(), { ok: true, skipped: true })
    assert.equal(harness.getAutomationTableQueryCount(), 0)

    const [enrOff] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.transactionId, 'GR-5-OFF'))
    assert.equal(enrOff.status, 'ativa')
  })

  test('GRN-PAR: extractGreennStopContext casa exatamente com a lead gravada pela rota real (M25)', async () => {
    const payloads = [
      buildGreennPayload({
        transaction: 'GR-PAR-TX1',
        saleId: 1001,
        productId: 88421,
        phone: '(11) 99999-0001',
        currentStatus: 'paid',
      }),
      buildGreennPayload({
        transaction: null,
        saleId: 2002,
        productId: 99123,
        phone: '11999990001',
        currentStatus: 'paid',
      }),
      buildGreennPayload({
        omitSale: true,
        contractId: 3003,
        productId: 'GR-STR-PROD',
        phone: FIXTURE_PHONE,
        event: 'contractUpdated',
        currentStatus: 'paid',
      }),
    ]

    for (const payload of payloads) {
      const resp = await postGreenn(COMPANY_A.slug, payload)
      assert.equal(resp.status, 200)
      const leads = await harness.db
        .select()
        .from(schema.recoveryLeads)
        .orderBy(asc(schema.recoveryLeads.id))
      const savedLead = leads[leads.length - 1]
      const extracted = extractGreennStopContext(payload)

      assert.deepEqual(extracted, {
        transactionId: savedLead.transactionId,
        phone: savedLead.phone,
        productId: savedLead.productId,
      })
      if (extracted.productId !== null) {
        assert.equal(typeof extracted.productId, 'string')
      }
    }
  })

  test('GRN-6: duplicata de transação cria 1 inscrição e duplicata de paid reaplica parada idempotente', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      activatedAt: recentActivatedAt(),
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const boletoPayload = buildGreennPayload({
      transaction: 'GR-6-DUP',
      currentStatus: 'waiting_payment',
      saleMethod: 'BOLETO',
      boletoExpirationDate: futureExpiryIso(),
    })
    const b1 = await postGreenn(COMPANY_A.slug, boletoPayload)
    const b2 = await postGreenn(COMPANY_A.slug, boletoPayload)
    assert.equal(b1.status, 200)
    assert.deepEqual(await b1.json(), { ok: true })
    assert.equal(b2.status, 200)
    assert.deepEqual(await b2.json(), { ok: true, duplicate: true })
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)

    const paidPayload = buildGreennPayload({
      transaction: 'GR-6-DUP',
      currentStatus: 'paid',
      saleMethod: 'BOLETO',
    })
    await postGreenn(COMPANY_A.slug, paidPayload)
    const [enr1] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enr1.status, 'interrompida')
    const stoppedAt = enr1.stoppedAt?.toISOString()

    const p2 = await postGreenn(COMPANY_A.slug, paidPayload)
    assert.equal(p2.status, 200)
    assert.deepEqual(await p2.json(), { ok: true, duplicate: true })
    const [enr2] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enr2.stoppedAt?.toISOString(), stoppedAt)

    // A parada é reaplicada na duplicata: reabre a inscrição e reenvia o mesmo pagamento.
    await harness.pg.exec(`UPDATE automation_enrollments SET status = 'ativa', stop_reason = NULL, stopped_at = NULL`)
    const p3 = await postGreenn(COMPANY_A.slug, paidPayload)
    assert.equal(p3.status, 200)
    const [enr3] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enr3.status, 'interrompida')
  })

  test('GRN-7: exclusividade (M17), carrinho bloqueado e erro do motor sem derrubar webhook nem vazar params', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Greenn',
      activatedAt: recentActivatedAt(),
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      triggerEvent: 'carrinho_abandonado',
      name: 'Carrinho Greenn',
      activatedAt: recentActivatedAt(),
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    // 1) Exclusividade com sequência antiga ativa
    await seedLegacySequence(COMPANY_A.id, 'boleto', [0, 1440])
    const rExcl = await postGreenn(
      COMPANY_A.slug,
      buildGreennPayload({
        transaction: 'GR-7-EXCL',
        currentStatus: 'waiting_payment',
        saleMethod: 'BOLETO',
        boletoExpirationDate: futureExpiryIso(),
      }),
    )
    assert.equal(rExcl.status, 200)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    const exclAudits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.ok(
      exclAudits.some(a => (a.payload as Record<string, unknown>).reason === 'fluxo_antigo_em_uso'),
    )

    // 2) Carrinho abandonado bloqueado
    const rCart = await postGreenn(COMPANY_A.slug, buildGreennPayload({ abandoned: true }))
    assert.equal(rCart.status, 200)
    const cartAudits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.ok(
      cartAudits.some(a => (a.payload as Record<string, unknown>).reason === 'carrinho_bloqueado'),
    )

    // 3) Erro no motor não derruba o webhook nem vaza params/PII
    await harness.pg.exec(`DELETE FROM recovery_sequences`)
    await harness.pg.exec(`
      CREATE OR REPLACE FUNCTION fail_gr_enr_with_params() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'falha simulada greenn params: [5511999990001, Maria Silva]';
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_fail_gr_enr_with_params
        BEFORE INSERT ON automation_enrollments
        FOR EACH ROW
        EXECUTE FUNCTION fail_gr_enr_with_params();
    `)
    try {
      const rErr = await postGreenn(
        COMPANY_A.slug,
        buildGreennPayload({
          transaction: 'GR-7-ERR',
          currentStatus: 'waiting_payment',
          saleMethod: 'BOLETO',
          boletoExpirationDate: futureExpiryIso(),
        }),
      )
      assert.equal(rErr.status, 200)
      assert.deepEqual(await rErr.json(), { ok: true })
      assert.ok(consoleErrorCalls.length >= 1)
    } finally {
      await harness.pg.exec(`
        DROP TRIGGER IF EXISTS trg_fail_gr_enr_with_params ON automation_enrollments;
        DROP FUNCTION IF EXISTS fail_gr_enr_with_params();
      `)
    }
  })
})
