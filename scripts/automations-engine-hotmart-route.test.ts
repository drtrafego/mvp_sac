import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { AUTOMATION_JOB_TYPE } from '../src/lib/automations/constants'
import {
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_T0,
  TEST_WEBHOOK_SECRET,
  createAutomationEngineHarness,
  seedBoletoRuleFixture,
} from './automations-engine-harness'

type HotmartRouteModule = typeof import('../src/app/api/webhooks/hotmart/[slug]/route')

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
const TEST_NOW = new Date(TEST_T0.getTime() + 10_000)

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }

describe('Motor de Automações — Rota Webhook Hotmart (HOT-1 a HOT-14)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let hotmartRoute: HotmartRouteModule
  let previousSacWebhookSecret: string | undefined

  before(async () => {
    // Garante que checkWebhookToken leia RECUPERAVENDAS_WEBHOOK_SECRET do harness.
    previousSacWebhookSecret = process.env.SAC_WEBHOOK_SECRET
    delete process.env.SAC_WEBHOOK_SECRET

    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: true,
      companyIdsEnv: undefined,
    })
    hotmartRoute = await import('../src/app/api/webhooks/hotmart/[slug]/route')
  })

  after(async () => {
    mock.timers.reset()
    assert.equal(
      harness.fetchMock.mock.callCount(),
      0,
      'nenhuma chamada externa de rede é permitida',
    )
    assert.equal(
      harness.sentWhatsAppCalls.length,
      0,
      'sem notificationPhone configurado, nenhum envio real de WhatsApp deve ocorrer',
    )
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

    await harness.db.insert(schema.companies).values([COMPANY_A, COMPANY_B])
    await harness.db.insert(schema.settings).values([
      { companyId: COMPANY_A.id, hotmartEnabled: true, hotmartWebhookToken: null },
      { companyId: COMPANY_B.id, hotmartEnabled: true, hotmartWebhookToken: null },
    ])

    harness.setCompanyIdsEnv(undefined)
    harness.resetSentWhatsAppCalls()
    harness.resetQueryCounts()
    mock.timers.enable({ apis: ['Date'], now: TEST_NOW.getTime() })
  })

  afterEach(() => {
    mock.timers.reset()
  })

  function buildHotmartPayload(overrides: {
    event?: string
    transaction?: string
    status?: string
    paymentType?: string
    productUcode?: string
    productName?: string
    phone?: string
    orderDateMs?: number
    approvedDateMs?: number
    pixCode?: string
    recurrenceNumber?: number | null
  } = {}) {
    return {
      id: `evt-${overrides.transaction ?? 'default'}`,
      event: overrides.event ?? 'PURCHASE_BILLET_PRINTED',
      data: {
        product: {
          id: 1001,
          ucode: overrides.productUcode ?? 'P1',
          name: overrides.productName ?? 'Curso Exemplo',
        },
        buyer: {
          name: TEST_LEAD_NAME,
          email: TEST_LEAD_EMAIL,
          checkout_phone_code: '55',
          checkout_phone: overrides.phone ?? TEST_PHONE,
        },
        purchase: {
          transaction: overrides.transaction ?? 'TX-DEFAULT',
          status: overrides.status,
          order_date: overrides.orderDateMs ?? TEST_T0.getTime(),
          approved_date: overrides.approvedDateMs,
          price: { value: 497, currency_value: 'BRL' },
          recurrence_number: overrides.recurrenceNumber,
          payment: {
            type: overrides.paymentType ?? 'BILLET',
            installments_number: 1,
            billet_url: 'https://exemplo.com/boleto/hotmart',
            billet_barcode: '34191790010104351004791020150008291070026000',
            pix_code: overrides.pixCode,
          },
        },
      },
    }
  }

  async function postHotmart(
    slug: string,
    payload: Record<string, unknown>,
    token = TEST_WEBHOOK_SECRET,
  ) {
    const req = new NextRequest(
      `http://localhost/api/webhooks/hotmart/${slug}?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    return hotmartRoute.POST(req, { params: Promise.resolve({ slug }) })
  }

  async function seedLegacySequence(
    companyId: number,
    eventType: string,
    delays: number[] = [0, 1440],
  ) {
    const [seq] = await harness.db
      .insert(schema.recoverySequences)
      .values({
        companyId,
        eventType,
        name: `Sequência legada ${eventType}`,
        isActive: true,
      })
      .returning()

    const messages = await harness.db
      .insert(schema.sequenceMessages)
      .values(
        delays.map((delayMinutes, index) => ({
          sequenceId: seq.id,
          order: index + 1,
          delayMinutes,
          messageType: 'text',
          content: `Mensagem legada ${index + 1}`,
          isActive: true,
        })),
      )
      .returning()

    return { sequence: seq, messages }
  }

  test('HOT-1: baseline do legado sem motor agenda 2 jobs legados com piso 30 min e colunas do motor nulas', async () => {
    const { messages } = await seedLegacySequence(COMPANY_A.id, 'boleto', [0, 1440])

    const resp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-1' }),
    )
    assert.equal(resp.status, 200)
    assert.deepEqual(await resp.json(), { ok: true })

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .orderBy(asc(schema.messageJobs.messageOrder))
    assert.equal(jobs.length, 2)

    assert.equal(jobs[0].messageOrder, 1)
    assert.equal(jobs[0].messageId, messages[0].id)
    assert.equal(jobs[0].checkBeforeSend, true)
    assert.equal(
      jobs[0].scheduledFor.toISOString(),
      new Date(TEST_NOW.getTime() + 30 * MINUTE_MS).toISOString(),
    )
    assert.equal(jobs[0].jobType, null)
    assert.equal(jobs[0].automationRuleId, null)
    assert.equal(jobs[0].automationStepId, null)
    assert.equal(jobs[0].automationEnrollmentId, null)

    assert.equal(jobs[1].messageOrder, 2)
    assert.equal(jobs[1].messageId, messages[1].id)
    assert.equal(jobs[1].checkBeforeSend, true)
    assert.equal(
      jobs[1].scheduledFor.toISOString(),
      new Date(TEST_NOW.getTime() + 1440 * MINUTE_MS).toISOString(),
    )
    assert.equal(jobs[1].jobType, null)
    assert.equal(jobs[1].automationRuleId, null)
    assert.equal(jobs[1].automationStepId, null)
    assert.equal(jobs[1].automationEnrollmentId, null)

    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
  })

  test('HOT-2: exclusividade — com sequência antiga ativa e motor ligado, saem só os 2 jobs legados e audit fluxo_antigo_em_uso', async () => {
    const { messages } = await seedLegacySequence(COMPANY_A.id, 'boleto', [0, 1440])
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const resp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-2' }),
    )
    assert.equal(resp.status, 200)
    assert.deepEqual(await resp.json(), { ok: true })

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .orderBy(asc(schema.messageJobs.messageOrder))
    assert.equal(jobs.length, 2)
    assert.deepEqual(
      jobs.map(j => ({
        messageOrder: j.messageOrder,
        messageId: j.messageId,
        checkBeforeSend: j.checkBeforeSend,
        scheduledFor: j.scheduledFor.toISOString(),
        jobType: j.jobType,
        automationEnrollmentId: j.automationEnrollmentId,
      })),
      [
        {
          messageOrder: 1,
          messageId: messages[0].id,
          checkBeforeSend: true,
          scheduledFor: new Date(TEST_NOW.getTime() + 30 * MINUTE_MS).toISOString(),
          jobType: null,
          automationEnrollmentId: null,
        },
        {
          messageOrder: 2,
          messageId: messages[1].id,
          checkBeforeSend: true,
          scheduledFor: new Date(TEST_NOW.getTime() + 1440 * MINUTE_MS).toISOString(),
          jobType: null,
          automationEnrollmentId: null,
        },
      ],
    )

    // Regra R5: nunca jobs legados e jobs do motor juntos para o mesmo lead.
    const motorJobs = jobs.filter(j => j.automationEnrollmentId !== null)
    const legacyJobs = jobs.filter(j => j.automationEnrollmentId === null)
    assert.equal(motorJobs.length, 0)
    assert.equal(legacyJobs.length, 2)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)

    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.equal(audits.length, 1)
    assert.equal((audits[0].payload as Record<string, unknown>).reason, 'fluxo_antigo_em_uso')
  })

  test('HOT-3: sem sequência antiga e motor ligado agenda 3 jobs do motor e registra webhook_received processed=true', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const resp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-3' }),
    )
    assert.equal(resp.status, 200)
    assert.deepEqual(await resp.json(), { ok: true })

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 1)
    assert.equal(enrollments[0].status, 'ativa')

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(jobs.length, 3)
    assert.equal(
      jobs.filter(j => j.automationEnrollmentId === null).length,
      0,
      'nenhum job legado deve existir',
    )
    assert.deepEqual(
      jobs.map(j => j.scheduledFor.toISOString()),
      [
        new Date(TEST_T0.getTime() + 30 * MINUTE_MS).toISOString(),
        new Date(TEST_T0.getTime() + 1 * DAY_MS).toISOString(),
        new Date(TEST_T0.getTime() + 3 * DAY_MS).toISOString(),
      ],
    )
    assert.ok(jobs.every(j => j.jobType === AUTOMATION_JOB_TYPE))

    const received = await harness.db.select().from(schema.webhookReceived)
    assert.equal(received.length, 1)
    assert.equal(received[0].processed, true)
  })

  test('HOT-4: compra aprovada da mesma transação cancela pendentes do motor, preserva sent e converte lead', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const boletoResp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-4', productUcode: 'P1' }),
    )
    assert.equal(boletoResp.status, 200)

    const [enr] = await harness.db.select().from(schema.automationEnrollments)
    const jobsBefore = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enr.id))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: TEST_NOW })
      .where(eq(schema.messageJobs.id, jobsBefore[0].id))

    const paidResp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_APPROVED',
        status: 'APPROVED',
        transaction: 'TX-HOT-4',
        productUcode: 'P1',
        approvedDateMs: TEST_NOW.getTime(),
      }),
    )
    assert.equal(paidResp.status, 200)
    assert.deepEqual(await paidResp.json(), { ok: true })

    const [enrAfter] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enr.id))
    assert.equal(enrAfter.status, 'interrompida')
    assert.equal(enrAfter.stopReason, 'pagou')

    const jobsAfter = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enr.id))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(jobsAfter[0].status, 'sent')
    assert.equal(jobsAfter[1].status, 'cancelled')
    assert.ok(jobsAfter[1].error?.startsWith('[pagou]'))
    assert.equal(jobsAfter[2].status, 'cancelled')
    assert.ok(jobsAfter[2].error?.startsWith('[pagou]'))

    const [boletoLead] = await harness.db
      .select()
      .from(schema.recoveryLeads)
      .where(
        and(
          eq(schema.recoveryLeads.transactionId, 'TX-HOT-4'),
          eq(schema.recoveryLeads.eventType, 'boleto'),
        ),
      )
    assert.equal(boletoLead.status, 'converted')
  })

  test('HOT-5: compra aprovada de outro produto mantém jobs do motor de P1 pendentes e cancela jobs legados do telefone', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-5-P1', productUcode: 'P1' }),
    )

    // Outro lead do mesmo telefone com job LEGADO (sem automation_*).
    const [legacyLead] = await harness.db
      .insert(schema.recoveryLeads)
      .values({
        companyId: COMPANY_A.id,
        platform: 'hotmart',
        eventType: 'boleto',
        phone: TEST_PHONE,
        productId: 'P3',
        transactionId: 'TX-HOT-5-LEG',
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

    const paidOther = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_APPROVED',
        status: 'APPROVED',
        transaction: 'TX-HOT-5-P2',
        productUcode: 'P2',
        approvedDateMs: TEST_NOW.getTime(),
      }),
    )
    assert.equal(paidOther.status, 200)

    const motorJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(isNotNull(schema.messageJobs.automationEnrollmentId))
    assert.equal(motorJobs.length, 3)
    assert.ok(motorJobs.every(j => j.status === 'pending'))

    const [legacyJobAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob.id))
    assert.equal(legacyJobAfter.status, 'cancelled')
  })

  test('HOT-6: webhook duplicado de boleto e de compra aprovada é idempotente', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    const boletoPayload = buildHotmartPayload({ transaction: 'TX-HOT-6', productUcode: 'P1' })
    const b1 = await postHotmart(COMPANY_A.slug, boletoPayload)
    const b2 = await postHotmart(COMPANY_A.slug, boletoPayload)
    assert.equal(b1.status, 200)
    assert.deepEqual(await b1.json(), { ok: true })
    assert.equal(b2.status, 200)
    assert.deepEqual(await b2.json(), { ok: true, duplicate: true })

    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 3)

    const paidPayload = buildHotmartPayload({
      event: 'PURCHASE_APPROVED',
      status: 'APPROVED',
      transaction: 'TX-HOT-6',
      productUcode: 'P1',
      approvedDateMs: TEST_NOW.getTime(),
    })
    const p1 = await postHotmart(COMPANY_A.slug, paidPayload)
    assert.equal(p1.status, 200)
    assert.deepEqual(await p1.json(), { ok: true })

    const [enrAfterFirstPay] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrAfterFirstPay.status, 'interrompida')
    const stoppedAtFirst = enrAfterFirstPay.stoppedAt?.toISOString()

    // Reenvio duplicado da compra aprovada: roda runAutomationStopsForHotmart e não altera nada.
    const p2 = await postHotmart(COMPANY_A.slug, paidPayload)
    assert.equal(p2.status, 200)
    assert.deepEqual(await p2.json(), { ok: true, duplicate: true })

    const [enrAfterDupPay] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrAfterDupPay.stoppedAt?.toISOString(), stoppedAtFirst)
  })

  test('HOT-7: PURCHASE_REFUNDED da mesma transação para inscrição e grava lead disputa', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-7', productUcode: 'P1' }),
    )
    const refResp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_REFUNDED',
        status: 'REFUNDED',
        transaction: 'TX-HOT-7',
        productUcode: 'P1',
      }),
    )
    assert.equal(refResp.status, 200)
    assert.deepEqual(await refResp.json(), { ok: true })

    const [enr] = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enr.status, 'interrompida')
    assert.equal(enr.stopReason, 'reembolso')

    const jobs = await harness.db.select().from(schema.messageJobs)
    assert.ok(jobs.every(j => j.status === 'cancelled' && j.error?.startsWith('[reembolso]')))

    const disputeLeads = await harness.db
      .select()
      .from(schema.recoveryLeads)
      .where(
        and(
          eq(schema.recoveryLeads.transactionId, 'TX-HOT-7'),
          eq(schema.recoveryLeads.eventType, 'disputa'),
        ),
      )
    assert.equal(disputeLeads.length, 1)
  })

  test('HOT-8: motor desligado (variável vazia) com regra ativa não consulta tabelas automation_*', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()

    const resp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-8' }),
    )
    assert.equal(resp.status, 200)
    assert.deepEqual(await resp.json(), { ok: true })

    assert.equal(
      harness.getAutomationTableQueryCount(),
      0,
      'nenhuma consulta às tabelas automation_* deve ocorrer quando a variável está vazia',
    )
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 0)
    assert.equal((await harness.db.select().from(schema.recoveryLeads)).length, 1)
  })

  test('HOT-9: falha no db.execute da CTE não derruba o webhook e não vaza PII no console.error', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    await harness.pg.exec(`
      CREATE OR REPLACE FUNCTION fail_automation_enrollment_cte() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'falha simulada na CTE do motor';
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_fail_automation_enrollment_cte
        BEFORE INSERT ON automation_enrollments
        FOR EACH ROW
        EXECUTE FUNCTION fail_automation_enrollment_cte();
    `)

    const errorCalls: unknown[][] = []
    const consoleErrorMock = mock.method(console, 'error', (...args: unknown[]) => {
      errorCalls.push(args)
    })

    try {
      const resp = await postHotmart(
        COMPANY_A.slug,
        buildHotmartPayload({ transaction: 'TX-HOT-9' }),
      )
      assert.equal(resp.status, 200)
      assert.deepEqual(await resp.json(), { ok: true })

      const leads = await harness.db.select().from(schema.recoveryLeads)
      assert.equal(leads.length, 1)
      assert.ok(errorCalls.length >= 1, 'console.error deve registrar a falha do motor')

      const serializedErrors = JSON.stringify(errorCalls).toLowerCase()
      assert.equal(serializedErrors.includes(TEST_PHONE.toLowerCase()), false)
      assert.equal(serializedErrors.includes(TEST_LEAD_NAME.toLowerCase()), false)
      assert.equal(serializedErrors.includes(TEST_LEAD_EMAIL.toLowerCase()), false)
    } finally {
      consoleErrorMock.mock.restore()
      await harness.pg.exec(`
        DROP TRIGGER IF EXISTS trg_fail_automation_enrollment_cte ON automation_enrollments;
        DROP FUNCTION IF EXISTS fail_automation_enrollment_cte();
      `)
    }
  })

  test('HOT-10: hotmartEnabled=false devolve 403 e token errado devolve 401 antes de qualquer motor', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    harness.resetQueryCounts()
    const badTokenResp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-10-401' }),
      'token-errado',
    )
    assert.equal(badTokenResp.status, 401)
    assert.equal(harness.getAutomationTableQueryCount(), 0)

    await harness.db
      .update(schema.settings)
      .set({ hotmartEnabled: false })
      .where(eq(schema.settings.companyId, COMPANY_A.id))

    harness.resetQueryCounts()
    const disabledResp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-10-403' }),
    )
    assert.equal(disabledResp.status, 403)
    assert.equal(harness.getAutomationTableQueryCount(), 0)
  })

  test('HOT-11: Pix sem sequência antiga registra pix_followup_not_scheduled e inscreve no motor; com sequência antiga fica só no legado', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'pix_gerado',
      name: 'Recuperação Pix Hotmart',
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    // Sem sequência Pix antiga ativa -> legado registra pix_followup_not_scheduled E motor inscreve.
    const respNoLegacy = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_BILLET_PRINTED',
        paymentType: 'PIX',
        pixCode: '00020126580014BR.GOV.BCB.PIX0136chave-pix-hot11',
        transaction: 'TX-HOT-11-A',
      }),
    )
    assert.equal(respNoLegacy.status, 200)

    const pixAudits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'pix_followup_not_scheduled'))
    assert.equal(pixAudits.length, 1)

    const enrollmentsA = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollmentsA.length, 1)
    assert.equal(enrollmentsA[0].triggerEvent, 'pix_gerado')

    // Com sequência Pix antiga ativa -> motor se abstém (exclusividade D.3 R3).
    await seedLegacySequence(COMPANY_A.id, 'pix', [60])
    const respWithLegacy = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_BILLET_PRINTED',
        paymentType: 'PIX',
        pixCode: '00020126580014BR.GOV.BCB.PIX0136chave-pix-hot11b',
        transaction: 'TX-HOT-11-B',
      }),
    )
    assert.equal(respWithLegacy.status, 200)

    const enrollmentsAfter = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollmentsAfter.length, 1, 'com sequência Pix antiga ativa, motor não deve inscrever')
    const skipAudits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.ok(
      skipAudits.some(a => (a.payload as Record<string, unknown>).reason === 'fluxo_antigo_em_uso'),
    )
  })

  test('HOT-12: UNDER_ANALISYS e PURCHASE_DELAYED preservam legado e são ignorados pelo motor', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'cartao_recusado',
      name: 'Regra cartão recusado',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'boleto_gerado',
      name: 'Regra boleto',
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    // 1) Sem sequência legada: motor ainda ignora UNDER_ANALISYS e PURCHASE_DELAYED (C10).
    await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_APPROVED',
        status: 'UNDER_ANALISYS',
        transaction: 'TX-HOT-12-UA-NOLEG',
      }),
    )
    await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_DELAYED',
        status: 'WAITING_PAYMENT',
        transaction: 'TX-HOT-12-DEL-NOLEG',
      }),
    )
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 0)

    // 2) Com sequências legadas ativas: legado agenda como antes e motor continua ignorando.
    await seedLegacySequence(COMPANY_A.id, 'cartao_recusado', [0])
    await seedLegacySequence(COMPANY_A.id, 'boleto', [0])

    await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_APPROVED',
        status: 'UNDER_ANALISYS',
        transaction: 'TX-HOT-12-UA-LEG',
      }),
    )
    await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_DELAYED',
        status: 'WAITING_PAYMENT',
        transaction: 'TX-HOT-12-DEL-LEG',
      }),
    )

    const legacyJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(isNull(schema.messageJobs.automationEnrollmentId))
    assert.equal(legacyJobs.length, 2)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
  })

  test('HOT-13: regra ativa na empresa B não inscreve evento recebido na empresa A', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_B.id })
    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_B.id}`)

    const resp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({ transaction: 'TX-HOT-13' }),
    )
    assert.equal(resp.status, 200)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
  })

  test('HOT-14: recordCheckoutProduct popula checkout_products e o motor usa o id do catálogo na escolha da regra', async () => {
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    // Primeiro evento cadastra o produto no catálogo via recordCheckoutProduct.
    const firstResp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_CANCELED',
        transaction: 'TX-HOT-14-SEED',
        productUcode: 'PROD-CAT-14',
        productName: 'Curso Catálogo',
      }),
    )
    assert.equal(firstResp.status, 200)

    const products = await harness.db
      .select()
      .from(schema.checkoutProducts)
      .where(
        and(
          eq(schema.checkoutProducts.companyId, COMPANY_A.id),
          eq(schema.checkoutProducts.platform, 'hotmart'),
          eq(schema.checkoutProducts.externalId, 'PROD-CAT-14'),
        ),
      )
    assert.equal(products.length, 1)
    assert.equal(products[0].name, 'Curso Catálogo')

    // Cria regra geral + regra específica para o id registrado pelo catálogo.
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Regra geral',
      productIds: [],
    })
    const { ruleId: productRuleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Regra produto catálogo',
      productIds: [products[0].id],
    })

    const secondResp = await postHotmart(
      COMPANY_A.slug,
      buildHotmartPayload({
        event: 'PURCHASE_BILLET_PRINTED',
        transaction: 'TX-HOT-14-BOL',
        productUcode: 'PROD-CAT-14',
        productName: 'Curso Catálogo',
      }),
    )
    assert.equal(secondResp.status, 200)

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 1)
    assert.equal(enrollments[0].ruleId, productRuleId)
  })
})
