import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest, NextResponse } from 'next/server'
import { asc, eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { AUTOMATION_JOB_TYPE } from '../src/lib/automations/constants'
import {
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_PHONE_ALT,
  TEST_T0,
  createAutomationEngineHarness,
  readMigrationSql,
  seedBoletoRuleFixture,
} from './automations-engine-harness'

type EnrollModule = typeof import('../src/lib/automations/enroll')
type WhatsAppRouteModule = typeof import('../src/app/api/webhooks/whatsapp/route')

const MINUTE_MS = 60_000
const COMPANY_A = { id: 77, name: 'Empresa A', slug: 'site-pronto' }
const COMPANY_B = { id: 88, name: 'Empresa B', slug: 'outra' }
const META_SECRET = 'segredo-local-stp10'
const META_PHONE_NUMBER_ID = 'meta-local-stp10'

describe('Motor de Automações — Paradas e Opt-out (STP-1 a STP-11)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let enrollMod: EnrollModule
  let whatsappRoute: WhatsAppRouteModule
  let nextServerMock: { restore(): void }
  let aiReplyMock: { restore(): void }
  let scheduledReplies = 0
  let eventCounter = 0

  before(async () => {
    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: true,
      companyIdsEnv: String(COMPANY_A.id),
    })

    // Mesmos mocks de scripts/whatsapp-opt-out-database.test.ts para rodar a rota real do WhatsApp.
    nextServerMock = mock.module('next/server', {
      namedExports: {
        NextRequest,
        NextResponse,
        after: () => {
          scheduledReplies += 1
        },
      },
    })
    aiReplyMock = mock.module('@/lib/ai-reply', {
      namedExports: {
        generateAndSendAiReply: async () => {
          throw new Error('IA real proibida')
        },
      },
    })

    enrollMod = await import('../src/lib/automations/enroll')
    whatsappRoute = await import('../src/app/api/webhooks/whatsapp/route')
  })

  after(async () => {
    assert.equal(
      harness.fetchMock.mock.callCount(),
      0,
      'nenhuma chamada externa de rede é permitida',
    )
    assert.equal(
      harness.sentWhatsAppCalls.length,
      0,
      'nenhum envio real de WhatsApp deve ocorrer nos testes de parada',
    )
    aiReplyMock.restore()
    nextServerMock.restore()
    await harness.close()
  })

  beforeEach(async () => {
    scheduledReplies = 0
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
        lead_tags,
        recovery_leads,
        settings,
        companies
      RESTART IDENTITY CASCADE
    `)

    await harness.db.insert(schema.companies).values([COMPANY_A, COMPANY_B])
    await harness.db.insert(schema.settings).values({
      companyId: COMPANY_A.id,
      metaPhoneNumberId: META_PHONE_NUMBER_ID,
      metaAppSecret: META_SECRET,
    })
    harness.setCompanyIdsEnv(String(COMPANY_A.id))
    harness.resetQueryCounts()
  })

  function buildMetaWhatsAppRequest(content: string, id = `wamid.stp10.${++eventCounter}`) {
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: META_PHONE_NUMBER_ID },
                messages: [{ from: TEST_PHONE, id, type: 'text', text: { body: content } }],
              },
            },
          ],
        },
      ],
    })
    return new NextRequest('http://localhost/api/webhooks/whatsapp', {
      method: 'POST',
      body,
      headers: {
        'x-hub-signature-256': `sha256=${createHmac('sha256', META_SECRET).update(body).digest('hex')}`,
      },
    })
  }

  async function insertLead(
    overrides: Partial<typeof schema.recoveryLeads.$inferInsert> = {},
  ): Promise<typeof schema.recoveryLeads.$inferSelect> {
    const [lead] = await harness.db
      .insert(schema.recoveryLeads)
      .values({
        companyId: COMPANY_A.id,
        platform: 'hotmart',
        eventType: 'boleto',
        phone: TEST_PHONE,
        name: TEST_LEAD_NAME,
        email: TEST_LEAD_EMAIL,
        productId: 'P1',
        productName: 'Produto 1',
        productValue: 49700,
        transactionId: `TX-${++eventCounter}`,
        orderDate: TEST_T0,
        status: 'pending',
        whatsappConsentStatus: 'unknown',
        ...overrides,
      })
      .returning()
    return lead
  }

  async function enrollBoleto(args: {
    company?: { id: number; slug: string }
    transactionId: string
    productId: string | null
    phone?: string
    trigger?: 'boleto_gerado' | 'compra_aprovada'
  }) {
    const company = args.company ?? COMPANY_A
    const trigger = args.trigger ?? 'boleto_gerado'
    const lead = await insertLead({
      companyId: company.id,
      eventType: trigger === 'compra_aprovada' ? 'compra_aprovada' : 'boleto',
      transactionId: args.transactionId,
      productId: args.productId,
      phone: args.phone ?? TEST_PHONE,
      orderDate: TEST_T0,
      approvedDate: trigger === 'compra_aprovada' ? TEST_T0 : null,
    })
    const res = await enrollMod.enrollFromHotmartEvent({
      company,
      lead,
      trigger,
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
      env: { AUTOMATION_ENGINE_COMPANY_IDS: String(company.id) },
    })
    assert.equal(res.status, 'inscrito')
    if (res.status !== 'inscrito') {
      throw new Error(`Esperado inscrito, recebido ${(res as { status: string }).status}`)
    }
    return { lead, enrollmentId: res.enrollmentId, ruleId: res.ruleId }
  }

  test('STP-1: pagamento cancela apenas pendentes/processing daquela inscrição, preserva sent, B e legado', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const a = await enrollBoleto({ transactionId: 'TX-A', productId: 'P1' })
    const b = await enrollBoleto({ transactionId: 'TX-B', productId: 'P2' })

    const jobsA = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, a.enrollmentId))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(jobsA.length, 3)

    // Deixa A com 1 sent, 1 pending e 1 processing.
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: TEST_T0 })
      .where(eq(schema.messageJobs.id, jobsA[0].id))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'processing', processingStartedAt: TEST_T0 })
      .where(eq(schema.messageJobs.id, jobsA[2].id))

    // Job legado pendente no mesmo lead A (colunas automation_* nulas).
    const [legacyJob] = await harness.db
      .insert(schema.messageJobs)
      .values({
        leadId: a.lead.id,
        scheduledFor: new Date(TEST_T0.getTime() + 60 * MINUTE_MS),
        status: 'pending',
        messageOrder: 1,
      })
      .returning()

    const stopRes = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-A',
        phone: TEST_PHONE,
        productExternalId: 'P1',
      },
      now: new Date(TEST_T0.getTime() + 5 * MINUTE_MS),
    })

    assert.deepEqual(stopRes, {
      enrollments: 1,
      jobsCancelled: 2,
      enrollmentIds: [a.enrollmentId],
    })

    const [enrAAfter] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, a.enrollmentId))
    assert.equal(enrAAfter.status, 'interrompida')
    assert.equal(enrAAfter.stopReason, 'pagou')
    assert.ok(enrAAfter.stoppedAt instanceof Date)

    const jobsAAfter = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, a.enrollmentId))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(jobsAAfter[0].status, 'sent')
    assert.equal(jobsAAfter[1].status, 'cancelled')
    assert.ok(jobsAAfter[1].error?.startsWith('[pagou] '))
    assert.equal(jobsAAfter[2].status, 'cancelled')
    assert.ok(jobsAAfter[2].error?.startsWith('[pagou] '))
    assert.equal(jobsAAfter[2].processingStartedAt, null)

    const [enrBAfter] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, b.enrollmentId))
    assert.equal(enrBAfter.status, 'ativa')
    const jobsBAfter = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, b.enrollmentId))
    assert.deepEqual(
      jobsBAfter.map(j => j.status),
      ['pending', 'pending', 'pending'],
    )

    const [legacyAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob.id))
    assert.equal(legacyAfter.status, 'pending')
  })

  test('STP-2: escopo de produto (S1) para mesmo produto sem afetar outro; escopo telefone para ambos', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const a = await enrollBoleto({ transactionId: 'TX-2A', productId: 'P1' })
    const b = await enrollBoleto({ transactionId: 'TX-2B', productId: 'P2' })

    // Outra transação, mesmo telefone, produto P1 -> para A e deixa B ativa.
    const resP1 = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-OUTRA-P1',
        phone: TEST_PHONE,
        productExternalId: 'P1',
      },
    })
    assert.deepEqual(resP1.enrollmentIds, [a.enrollmentId])
    assert.equal(
      (
        await harness.db
          .select()
          .from(schema.automationEnrollments)
          .where(eq(schema.automationEnrollments.id, b.enrollmentId))
      )[0].status,
      'ativa',
    )

    // Nova inscrição A2 em P1; compra de P2 não para A2 (só para B).
    const a2 = await enrollBoleto({ transactionId: 'TX-2A2', productId: 'P1' })
    const resP2 = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-OUTRA-P2',
        phone: TEST_PHONE,
        productExternalId: 'P2',
      },
    })
    assert.deepEqual(resP2.enrollmentIds, [b.enrollmentId])
    assert.equal(
      (
        await harness.db
          .select()
          .from(schema.automationEnrollments)
          .where(eq(schema.automationEnrollments.id, a2.enrollmentId))
      )[0].status,
      'ativa',
    )

    // Com AUTOMATION_STOP_SCOPE injetado como 'telefone', pagamento de P3 para tanto A2 (P1) quanto B2 (P2).
    const b2 = await enrollBoleto({ transactionId: 'TX-2B2', productId: 'P2' })
    const resPhoneScope = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-OUTRA-P3',
        phone: TEST_PHONE,
        productExternalId: 'P3',
      },
      stopScope: 'telefone',
    })
    assert.equal(resPhoneScope.enrollments, 2)
    assert.deepEqual(resPhoneScope.enrollmentIds, [a2.enrollmentId, b2.enrollmentId])
  })

  test('STP-3: pagamento não para compra_aprovada; reembolso para compra_aprovada', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'compra_aprovada',
      delays: [0, 1440, 4320],
    })
    const welcome = await enrollBoleto({
      transactionId: 'TX-WELCOME-3',
      productId: 'P1',
      trigger: 'compra_aprovada',
    })

    const payRes = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-WELCOME-3',
        phone: TEST_PHONE,
        productExternalId: 'P1',
      },
    })
    assert.equal(payRes.enrollments, 0)

    const refRes = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'reembolso',
      match: {
        kind: 'reembolso',
        platform: 'hotmart',
        transactionId: 'TX-WELCOME-3',
        phone: TEST_PHONE,
        productExternalId: 'P1',
      },
    })
    assert.equal(refRes.enrollments, 1)
    assert.equal(refRes.jobsCancelled, 3)
    const [afterWelcome] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, welcome.enrollmentId))
    assert.equal(afterWelcome.status, 'interrompida')
    assert.equal(afterWelcome.stopReason, 'reembolso')
  })

  test('STP-4: stop_on.pagamento=false e stop_on.reembolso=false respeitados; opt-out sempre para', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      stopOn: { pagamento: false, reembolso: false, resposta: false },
    })
    const enr = await enrollBoleto({ transactionId: 'TX-FLAGS-4', productId: 'P1' })

    const payRes = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-FLAGS-4',
        phone: TEST_PHONE,
        productExternalId: 'P1',
      },
    })
    assert.equal(payRes.enrollments, 0)

    const refRes = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'reembolso',
      match: {
        kind: 'reembolso',
        platform: 'hotmart',
        transactionId: 'TX-FLAGS-4',
        phone: TEST_PHONE,
        productExternalId: 'P1',
      },
    })
    assert.equal(refRes.enrollments, 0)

    // Opt-out ignora todas as flags da regra.
    const optOutRes = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'opt_out',
      match: { kind: 'telefone', phone: TEST_PHONE },
    })
    assert.deepEqual(optOutRes, {
      enrollments: 1,
      jobsCancelled: 3,
      enrollmentIds: [enr.enrollmentId],
    })
  })

  test('STP-5: PURCHASE_REFUNDED, PURCHASE_CHARGEBACK e PURCHASE_PROTEST param só a transação correspondente', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'boleto_gerado',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Boas-vindas',
      triggerEvent: 'compra_aprovada',
      delays: [0, 1440, 4320],
    })

    const events = ['PURCHASE_REFUNDED', 'PURCHASE_CHARGEBACK', 'PURCHASE_PROTEST'] as const
    for (let i = 0; i < events.length; i++) {
      const txTarget = `TX-REF-${i}`
      const txOther = `TX-KEEP-${i}`
      const enrRecovery = await enrollBoleto({
        transactionId: txTarget,
        productId: 'P1',
        trigger: 'boleto_gerado',
      })
      const enrWelcome = await enrollBoleto({
        transactionId: txTarget,
        productId: 'P1',
        trigger: 'compra_aprovada',
      })
      const enrOtherTx = await enrollBoleto({
        transactionId: txOther,
        productId: 'P2',
        trigger: 'compra_aprovada',
      })

      const disputeLead = await insertLead({
        eventType: 'disputa',
        transactionId: txTarget,
        productId: 'P1',
      })

      await enrollMod.runAutomationEngineForHotmart({
        company: COMPANY_A,
        lead: disputeLead,
        legacySequenceMatched: false,
        hotmart: { event: events[i] },
      })

      const rows = await harness.db
        .select()
        .from(schema.automationEnrollments)
        .orderBy(asc(schema.automationEnrollments.id))
      const byId = new Map(rows.map(r => [r.id, r]))
      assert.equal(byId.get(enrRecovery.enrollmentId)?.status, 'interrompida', events[i])
      assert.equal(byId.get(enrRecovery.enrollmentId)?.stopReason, 'reembolso', events[i])
      assert.equal(byId.get(enrWelcome.enrollmentId)?.status, 'interrompida', events[i])
      assert.equal(byId.get(enrWelcome.enrollmentId)?.stopReason, 'reembolso', events[i])
      assert.equal(byId.get(enrOtherTx.enrollmentId)?.status, 'ativa', `${events[i]} outra tx`)
    }
  })

  test('STP-6: opt-out por telefone casa 12 e 13 dígitos, preserva outro telefone/empresa e suporta opt_out_revisao', async () => {
    const { ruleId: ruleA } = await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_B.id })

    // 1) Inscrição em 13 dígitos parada por chamada em 12 dígitos.
    const enr13 = await enrollBoleto({
      transactionId: 'TX-6-13',
      productId: 'P1',
      phone: '5511999990001',
    })
    const enrOtherPhone = await enrollBoleto({
      transactionId: 'TX-6-ALT',
      productId: 'P1',
      phone: TEST_PHONE_ALT,
    })
    const enrOtherCompany = await enrollBoleto({
      company: COMPANY_B,
      transactionId: 'TX-6-B',
      productId: 'P1',
      phone: '5511999990001',
    })

    const res12 = await enrollMod.stopAutomationEnrollmentsForPhone({
      companyId: COMPANY_A.id,
      companySlug: COMPANY_A.slug,
      phone: '551199990001',
      reason: 'opt_out',
    })
    assert.deepEqual(res12, {
      enrollments: 1,
      jobsCancelled: 3,
      enrollmentIds: [enr13.enrollmentId],
    })

    const jobs13 = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enr13.enrollmentId))
    for (const job of jobs13) {
      assert.equal(job.status, 'cancelled')
      assert.ok(job.error?.startsWith('[opt_out] '))
    }

    // Outro telefone e outra empresa continuam ativos.
    const [otherPhoneRow] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrOtherPhone.enrollmentId))
    const [otherCompanyRow] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrOtherCompany.enrollmentId))
    assert.equal(otherPhoneRow.status, 'ativa')
    assert.equal(otherCompanyRow.status, 'ativa')

    // 2) Inscrição gravada com 12 dígitos diretamente no banco é parada por chamada em 13 dígitos (opt_out_revisao).
    const lead12 = await insertLead({
      transactionId: 'TX-6-12',
      phone: '551199990001',
    })
    const enr12Insert = await harness.pg.query<{ id: number }>(
      `
        INSERT INTO automation_enrollments
          (company_id, rule_id, rule_version, lead_id, platform, trigger_event, phone,
           transaction_id, product_external_id, event_key, event_occurred_at, status)
        VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', '551199990001', 'TX-6-12', 'P1', 'tx:TX-6-12', $4, 'ativa')
        RETURNING id
      `,
      [COMPANY_A.id, ruleA, lead12.id, TEST_T0.toISOString()],
    )
    const enr12Id = enr12Insert.rows[0].id
    await harness.db.insert(schema.messageJobs).values({
      leadId: lead12.id,
      scheduledFor: new Date(TEST_T0.getTime() + 30 * MINUTE_MS),
      status: 'pending',
      jobType: AUTOMATION_JOB_TYPE,
      automationRuleId: ruleA,
      automationEnrollmentId: enr12Id,
    })

    const resRev = await enrollMod.stopAutomationEnrollmentsForPhone({
      companyId: COMPANY_A.id,
      companySlug: COMPANY_A.slug,
      phone: '5511999990001',
      reason: 'opt_out_revisao',
    })
    assert.deepEqual(resRev, {
      enrollments: 1,
      jobsCancelled: 1,
      enrollmentIds: [enr12Id],
    })

    const [enr12After] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enr12Id))
    assert.equal(enr12After.status, 'interrompida')
    assert.equal(enr12After.stopReason, 'opt_out_revisao')
  })

  test('STP-7: idempotência — segunda parada devolve zeros e preserva stopped_at original', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const enr = await enrollBoleto({ transactionId: 'TX-IDEM-7', productId: 'P1' })

    const firstTime = new Date(TEST_T0.getTime() + 5 * MINUTE_MS)
    const secondTime = new Date(TEST_T0.getTime() + 15 * MINUTE_MS)

    const first = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-IDEM-7',
        phone: TEST_PHONE,
        productExternalId: 'P1',
      },
      now: firstTime,
    })
    assert.equal(first.enrollments, 1)

    const second = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-IDEM-7',
        phone: TEST_PHONE,
        productExternalId: 'P1',
      },
      now: secondTime,
    })
    assert.deepEqual(second, { enrollments: 0, jobsCancelled: 0, enrollmentIds: [] })

    const [row] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enr.enrollmentId))
    assert.equal(row.stoppedAt?.toISOString(), firstTime.toISOString())
  })

  test('STP-8: kind regra cancela todas as inscrições daquela regra sem tocar outra regra', async () => {
    const { ruleId: rule1 } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'boleto_gerado',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Boas-vindas',
      triggerEvent: 'compra_aprovada',
      delays: [0, 1440, 4320],
    })

    const e1 = await enrollBoleto({
      transactionId: 'TX-R1-A',
      productId: 'P1',
      phone: TEST_PHONE,
      trigger: 'boleto_gerado',
    })
    const e2 = await enrollBoleto({
      transactionId: 'TX-R1-B',
      productId: 'P1',
      phone: TEST_PHONE_ALT,
      trigger: 'boleto_gerado',
    })
    const eOtherRule = await enrollBoleto({
      transactionId: 'TX-R2-A',
      productId: 'P1',
      phone: TEST_PHONE,
      trigger: 'compra_aprovada',
    })

    const stopRes = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'regra_inativa',
      match: { kind: 'regra', ruleId: rule1 },
    })

    assert.equal(stopRes.enrollments, 2)
    assert.equal(stopRes.jobsCancelled, 6)
    assert.deepEqual(stopRes.enrollmentIds, [e1.enrollmentId, e2.enrollmentId])

    const [otherRuleRow] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, eOtherRule.enrollmentId))
    assert.equal(otherRuleRow.status, 'ativa')
  })

  test('STP-9: finalizeEnrollmentIfDone cobre concluida, cancelado_fora_do_motor, pending e já interrompida', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })

    // 1) Ainda existe pending -> devolve null e continua ativa.
    const ePending = await enrollBoleto({ transactionId: 'TX-FIN-1', productId: 'P1' })
    assert.equal(await enrollMod.finalizeEnrollmentIfDone(ePending.enrollmentId, TEST_T0), null)
    const [rowPending] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, ePending.enrollmentId))
    assert.equal(rowPending.status, 'ativa')

    // 2) Todos sent -> concluida com stop_reason nulo.
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: TEST_T0 })
      .where(eq(schema.messageJobs.automationEnrollmentId, ePending.enrollmentId))
    assert.equal(
      await enrollMod.finalizeEnrollmentIfDone(ePending.enrollmentId, TEST_T0),
      'concluida',
    )
    const [rowConcluida] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, ePending.enrollmentId))
    assert.equal(rowConcluida.status, 'concluida')
    assert.equal(rowConcluida.stopReason, null)

    // 3) Último job cancelled por webhook legado (error nulo) -> interrompida/cancelado_fora_do_motor.
    const eLegacyCancel = await enrollBoleto({
      transactionId: 'TX-FIN-2',
      productId: 'P2',
    })
    const jobsLegacyCancel = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, eLegacyCancel.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: TEST_T0 })
      .where(eq(schema.messageJobs.id, jobsLegacyCancel[0].id))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: TEST_T0 })
      .where(eq(schema.messageJobs.id, jobsLegacyCancel[1].id))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'cancelled', error: null })
      .where(eq(schema.messageJobs.id, jobsLegacyCancel[2].id))

    assert.equal(
      await enrollMod.finalizeEnrollmentIfDone(eLegacyCancel.enrollmentId, TEST_T0),
      'interrompida',
    )
    const [rowFora] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, eLegacyCancel.enrollmentId))
    assert.equal(rowFora.status, 'interrompida')
    assert.equal(rowFora.stopReason, 'cancelado_fora_do_motor')

    // 4) Inscrição já interrompida não muda.
    const stoppedBefore = rowFora.stoppedAt?.toISOString()
    assert.equal(
      await enrollMod.finalizeEnrollmentIfDone(
        eLegacyCancel.enrollmentId,
        new Date(TEST_T0.getTime() + 10 * MINUTE_MS),
      ),
      null,
    )
    const [rowUnchanged] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, eLegacyCancel.enrollmentId))
    assert.equal(rowUnchanged.stoppedAt?.toISOString(), stoppedBefore)
  })

  test('STP-11: parada na empresa A nunca altera inscrição, job ou regra da empresa B', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_B.id })

    const enrA = await enrollBoleto({
      company: COMPANY_A,
      transactionId: 'TX-SHARED-11',
      productId: 'P1',
      phone: TEST_PHONE,
    })
    const enrB = await enrollBoleto({
      company: COMPANY_B,
      transactionId: 'TX-SHARED-11',
      productId: 'P1',
      phone: TEST_PHONE,
    })

    const resPay = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-SHARED-11',
        phone: TEST_PHONE,
        productExternalId: 'P1',
      },
    })
    assert.deepEqual(resPay.enrollmentIds, [enrA.enrollmentId])

    // Tenta também parada por telefone e por regra da empresa A usando o ruleId de B.
    await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'opt_out',
      match: { kind: 'telefone', phone: TEST_PHONE },
    })
    await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      reason: 'regra_inativa',
      match: { kind: 'regra', ruleId: enrB.ruleId },
    })

    const [rowB] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrB.enrollmentId))
    assert.equal(rowB.status, 'ativa')

    const jobsB = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrB.enrollmentId))
    assert.deepEqual(
      jobsB.map(j => j.status),
      ['pending', 'pending', 'pending'],
    )
  })

  test('STP-10: rota WhatsApp (parar e possível opt-out) preserva efeitos legados, para o motor e zera consultas quando desligado', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_B.id })

    // Subcaso 1: possível opt-out com motor LIGADO — reaproveita asserções do teste legado whatsapp-opt-out-database.test.ts.
    const consentAt = new Date('2026-01-01T00:00:00Z')
    const legacyLeads = await harness.db
      .insert(schema.recoveryLeads)
      .values(
        [
          { companyId: COMPANY_A.id, phone: TEST_PHONE, platform: 'import_planilha' },
          { companyId: COMPANY_A.id, phone: TEST_PHONE, platform: 'kiwify' },
          { companyId: COMPANY_B.id, phone: TEST_PHONE, platform: 'import_planilha' },
          { companyId: COMPANY_A.id, phone: '5511888880001', platform: 'import_planilha' },
        ].map(lead => ({
          ...lead,
          channel: 'whatsapp',
          eventType: 'atendimento',
          status: 'pending',
          botPaused: false,
          botControlVersion: 7,
          whatsappConsentStatus: 'opted_in',
          whatsappConsentAt: consentAt,
        })),
      )
      .returning()

    for (const lead of legacyLeads) {
      for (const status of ['pending', 'processing', 'sent', 'cancelled', 'failed']) {
        await harness.db.insert(schema.messageJobs).values({
          leadId: lead.id,
          status,
          scheduledFor: new Date(),
          messageOrder: 1,
        })
      }
    }

    const motorA = await enrollBoleto({
      company: COMPANY_A,
      transactionId: 'TX-WA-REV-A',
      productId: 'P1',
    })
    const motorB = await enrollBoleto({
      company: COMPANY_B,
      transactionId: 'TX-WA-REV-B',
      productId: 'P1',
    })
    const motorAJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, motorA.enrollmentId))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: TEST_T0 })
      .where(eq(schema.messageJobs.id, motorAJobs[0].id))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'processing', processingStartedAt: TEST_T0 })
      .where(eq(schema.messageJobs.id, motorAJobs[2].id))

    const revEvent = 'wamid.stp10.review.1'
    const revResp = await whatsappRoute.POST(
      buildMetaWhatsAppRequest('por favor não quero mais receber mensagens de vocês', revEvent),
    )
    assert.equal(revResp.status, 200)
    assert.deepEqual(await revResp.json(), { ok: true, optOutReview: true })
    assert.equal(scheduledReplies, 0)

    // Confere asserções legadas exatamente nos 4 leads de controle.
    for (const [index, originalLead] of legacyLeads.entries()) {
      const affected = index < 2
      const [leadAfter] = await harness.db
        .select()
        .from(schema.recoveryLeads)
        .where(eq(schema.recoveryLeads.id, originalLead.id))
      assert.equal(leadAfter.whatsappConsentStatus, 'opted_in')
      assert.equal(leadAfter.whatsappConsentAt?.toISOString(), consentAt.toISOString())
      assert.equal(leadAfter.botPaused, affected)
      assert.equal(leadAfter.botControlVersion, affected ? 8 : 7)
      assert.equal(leadAfter.botPausedBy, affected ? 'revisao_possivel_optout' : null)
      const jobs = await harness.db
        .select()
        .from(schema.messageJobs)
        .where(eq(schema.messageJobs.leadId, originalLead.id))
        .orderBy(asc(schema.messageJobs.id))
      assert.deepEqual(
        jobs.map(job => job.status),
        [affected ? 'cancelled' : 'pending', 'processing', 'sent', 'cancelled', 'failed'],
      )
    }

    // Confere efeito do motor: inscrição A interrompida por opt_out_revisao, jobs pending+processing cancelados, B ativa.
    const [motorAAfter] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, motorA.enrollmentId))
    assert.equal(motorAAfter.status, 'interrompida')
    assert.equal(motorAAfter.stopReason, 'opt_out_revisao')
    const motorAJobsAfter = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, motorA.enrollmentId))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.deepEqual(
      motorAJobsAfter.map(j => j.status),
      ['sent', 'cancelled', 'cancelled'],
    )
    const [motorBAfter] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, motorB.enrollmentId))
    assert.equal(motorBAfter.status, 'ativa')

    // Reentrega duplicada devolve duplicate: true.
    const revDup = await whatsappRoute.POST(
      buildMetaWhatsAppRequest('por favor não quero mais receber mensagens de vocês', revEvent),
    )
    assert.deepEqual(await revDup.json(), { ok: true, duplicate: true })

    // Subcaso 2: opt-out confirmado ("parar") com motor LIGADO em estado limpo.
    await harness.pg.exec(`
      TRUNCATE
        message_jobs,
        automation_enrollments,
        sac_audit_events,
        whatsapp_messages,
        lead_tags,
        recovery_leads
      RESTART IDENTITY CASCADE
    `)

    const optOutLegacyLeads = await harness.db
      .insert(schema.recoveryLeads)
      .values([
        {
          companyId: COMPANY_A.id,
          phone: TEST_PHONE,
          platform: 'import_planilha',
          channel: 'whatsapp',
          eventType: 'atendimento',
          status: 'pending',
          botPaused: false,
          whatsappConsentStatus: 'opted_in',
        },
        {
          companyId: COMPANY_B.id,
          phone: TEST_PHONE,
          platform: 'import_planilha',
          channel: 'whatsapp',
          eventType: 'atendimento',
          status: 'pending',
          botPaused: false,
          whatsappConsentStatus: 'opted_in',
        },
      ])
      .returning()

    for (const lead of optOutLegacyLeads) {
      for (const status of ['pending', 'processing', 'sent', 'cancelled', 'failed']) {
        await harness.db.insert(schema.messageJobs).values({
          leadId: lead.id,
          status,
          scheduledFor: new Date(),
          messageOrder: 1,
        })
      }
    }

    const motorA2 = await enrollBoleto({
      company: COMPANY_A,
      transactionId: 'TX-WA-STOP-A2',
      productId: 'P2',
    })
    const motorB2 = await enrollBoleto({
      company: COMPANY_B,
      transactionId: 'TX-WA-STOP-B2',
      productId: 'P2',
    })
    const stopResp = await whatsappRoute.POST(
      buildMetaWhatsAppRequest('parar', 'wamid.stp10.parar.1'),
    )
    assert.equal(stopResp.status, 200)
    assert.deepEqual(await stopResp.json(), { ok: true, optedOut: true })

    const [lead0OptOut] = await harness.db
      .select()
      .from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.id, optOutLegacyLeads[0].id))
    assert.equal(lead0OptOut.whatsappConsentStatus, 'opted_out')
    assert.equal(lead0OptOut.botPaused, true)
    assert.equal(lead0OptOut.botPausedBy, 'optout_whatsapp')

    const legacyA2Jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.leadId, optOutLegacyLeads[0].id))
      .orderBy(asc(schema.messageJobs.id))
    assert.deepEqual(
      legacyA2Jobs.map(job => job.status),
      ['cancelled', 'cancelled', 'sent', 'cancelled', 'failed'],
    )

    const tags = await harness.db
      .select()
      .from(schema.leadTags)
      .where(eq(schema.leadTags.leadId, optOutLegacyLeads[0].id))
    assert.ok(tags.some(t => t.tag === 'não receber mais'))

    const optOutAudits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'whatsapp_opted_out'))
    assert.equal(optOutAudits.length, 1)

    const [motorA2After] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, motorA2.enrollmentId))
    assert.equal(motorA2After.status, 'interrompida')
    assert.equal(motorA2After.stopReason, 'opt_out')
    const motorA2Jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, motorA2.enrollmentId))
    assert.deepEqual(
      motorA2Jobs.map(j => j.status),
      ['cancelled', 'cancelled', 'cancelled'],
    )

    // Empresa B segue intocada.
    const [motorBStillActive] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, motorB2.enrollmentId))
    assert.equal(motorBStillActive.status, 'ativa')

    // Subcaso 3: motor DESLIGADO sem tabelas automation_* no banco -> zero consultas às tabelas do motor e nenhum erro.
    harness.setCompanyIdsEnv(undefined)
    await harness.pg.exec(`
      DROP TABLE IF EXISTS automation_enrollments, automation_steps, automation_rules CASCADE;
    `)
    try {
      harness.resetQueryCounts()
      const offReview = await whatsappRoute.POST(
        buildMetaWhatsAppRequest(
          'por favor não quero mais receber mensagens de vocês',
          'wamid.stp10.off.review',
        ),
      )
      assert.equal(offReview.status, 200)
      assert.deepEqual(await offReview.json(), { ok: true, optOutReview: true })

      const offStop = await whatsappRoute.POST(
        buildMetaWhatsAppRequest('parar', 'wamid.stp10.off.parar'),
      )
      assert.equal(offStop.status, 200)
      assert.deepEqual(await offStop.json(), { ok: true, optedOut: true })

      assert.equal(
        harness.getAutomationTableQueryCount(),
        0,
        'com o motor desligado nenhuma tabela automation_* pode ser consultada',
      )
    } finally {
      // Recria tabelas do motor para manter o banco do harness consistente no encerramento.
      await harness.pg.exec(readMigrationSql('0051_automation_rules.sql'))
      await harness.pg.exec(readMigrationSql('0052_automation_enrollments.sql'))
    }
  })
})
