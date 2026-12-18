import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { asc, eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import {
  AUTOMATION_CART_ENABLED,
  AUTOMATION_IDEMPOTENCY_PREFIX,
  AUTOMATION_JOB_TYPE,
} from '../src/lib/automations/constants'
import { AutomationJobSnapshotSchema } from '../src/lib/automations/job-snapshot'
import {
  TEST_ACTIVATED_AT,
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_PHONE_ALT,
  TEST_STEP_KEYS,
  TEST_T0,
  createAutomationEngineHarness,
  seedBoletoRuleFixture,
} from './automations-engine-harness'

type EnrollModule = typeof import('../src/lib/automations/enroll')
type EnrollOutcome = import('../src/lib/automations/enroll').EnrollOutcome

function expectInscrito(
  outcome: EnrollOutcome,
): Extract<EnrollOutcome, { status: 'inscrito' }> {
  assert.equal(outcome.status, 'inscrito')
  if (outcome.status !== 'inscrito') {
    throw new Error(`Esperado inscrito, recebido ${(outcome as { status: string }).status}`)
  }
  return outcome
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }
const COMPANY_ISABELA = { id: 5331, name: 'Isabela Fanini', slug: 'isabela-fanini' }

const FIXTURE_CPF = '12345678901'
const FIXTURE_BOLETO_URL = 'https://exemplo.com/boleto/999001'
const FIXTURE_PIX_CODE = '00020126580014BR.GOV.BCB.PIX0136exemplo-chave-pix-teste'

describe('Motor de Automações — Inscrição Hotmart (ENR-1 a ENR-24)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let enrollMod: EnrollModule

  before(async () => {
    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: false,
      companyIdsEnv: String(COMPANY_A.id),
    })
    enrollMod = await import('../src/lib/automations/enroll')
  })

  after(async () => {
    assert.equal(
      harness.fetchMock.mock.callCount(),
      0,
      'nenhuma chamada externa de rede é permitida',
    )
    await harness.close()
  })

  beforeEach(async () => {
    // Limpa tabelas entre casos para garantir isolamento determinístico em PGlite.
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

    await harness.db.insert(schema.companies).values([
      COMPANY_A,
      COMPANY_B,
      COMPANY_ISABELA,
    ])
    harness.setCompanyIdsEnv(String(COMPANY_A.id))
    harness.resetQueryCounts()
  })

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
        cpfCnpj: FIXTURE_CPF,
        productId: 'PROD-1',
        productName: 'Curso Exemplo',
        productValue: 49700,
        transactionId: 'HP-TX-DEFAULT',
        boletoUrl: FIXTURE_BOLETO_URL,
        pixCode: FIXTURE_PIX_CODE,
        orderDate: TEST_T0,
        approvedDate: null,
        status: 'pending',
        whatsappConsentStatus: 'unknown',
        ...overrides,
      })
      .returning()
    return lead
  }

  async function insertProduct(companyId: number, externalId: string, name = 'Produto Exemplo') {
    const [product] = await harness.db
      .insert(schema.checkoutProducts)
      .values({
        companyId,
        platform: 'hotmart',
        externalId,
        name,
        variables: {},
      })
      .returning()
    return product
  }

  test('ENR-1: boleto agenda 3 jobs com horários, idempotência e snapshot válidos', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
    })
    const lead = await insertLead({ transactionId: 'HP-ENR-1' })
    const now = new Date(TEST_T0.getTime() + 10_000)

    const outcome = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
    )

    assert.equal(outcome.ruleId, ruleId)
    assert.equal(outcome.jobsAgendados, 3)
    assert.equal(outcome.passosPulados, 0)
    assert.equal(outcome.substituidas, 0)

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 1)
    assert.equal(enrollments[0].id, outcome.enrollmentId)
    assert.equal(enrollments[0].status, 'ativa')
    assert.equal(enrollments[0].ruleVersion, 1)
    assert.equal(enrollments[0].eventKey, 'tx:HP-ENR-1')
    assert.equal(enrollments[0].eventOccurredAt.toISOString(), TEST_T0.toISOString())
    assert.equal(enrollments[0].phone, TEST_PHONE)

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(jobs.length, 3)

    const expectedTimes = [
      new Date(TEST_T0.getTime() + 30 * MINUTE_MS).toISOString(),
      new Date(TEST_T0.getTime() + 1 * DAY_MS).toISOString(),
      new Date(TEST_T0.getTime() + 3 * DAY_MS).toISOString(),
    ]

    for (let i = 0; i < 3; i++) {
      const job = jobs[i]
      assert.equal(job.scheduledFor.toISOString(), expectedTimes[i])
      assert.equal(job.status, 'pending')
      assert.equal(job.jobType, AUTOMATION_JOB_TYPE)
      assert.equal(job.checkBeforeSend, false)
      assert.equal(job.messageId, null)
      assert.equal(job.messageOrder, null)
      assert.equal(job.leadId, lead.id)
      assert.equal(job.automationRuleId, ruleId)
      assert.equal(job.automationStepId, stepIds[i])
      assert.equal(job.automationEnrollmentId, outcome.enrollmentId)
      assert.equal(
        job.idempotencyKey,
        `${AUTOMATION_IDEMPOTENCY_PREFIX}${ruleId}:${outcome.enrollmentId}:${TEST_STEP_KEYS[i]}`,
      )

      const parsedSnapshot = AutomationJobSnapshotSchema.parse(job.messageSnapshot)
      assert.equal(parsedSnapshot.position, i + 1)
      assert.equal(parsedSnapshot.totalSteps, 3)
      assert.equal(parsedSnapshot.stepKey, TEST_STEP_KEYS[i])
      assert.equal(parsedSnapshot.eventOccurredAt, TEST_T0.toISOString())
    }
  })

  test('ENR-2: duplicata sequencial devolve inscrito e depois duplicado sem duplicar linhas', async () => {
    const { ruleId } = await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const lead = await insertLead({ transactionId: 'HP-ENR-2' })
    const now = new Date(TEST_T0.getTime() + 10_000)

    const first = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    const second = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })

    assert.equal(first.status, 'inscrito')
    assert.deepEqual(second, { status: 'duplicado', ruleId })
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 3)
  })

  test('ENR-3: duplicata concorrente (5 chamadas simultâneas) produz exatamente 1 inscrição e 3 jobs', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const lead = await insertLead({ transactionId: 'HP-ENR-3' })
    const now = new Date(TEST_T0.getTime() + 10_000)

    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () =>
        enrollMod.enrollFromHotmartEvent({
          company: COMPANY_A,
          lead,
          trigger: 'boleto_gerado',
          legacySequenceMatched: false,
          now,
        }),
      ),
    )

    assert.equal(outcomes.filter(o => o.status === 'inscrito').length, 1)
    assert.equal(outcomes.filter(o => o.status === 'duplicado').length, 4)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 3)
  })

  test('ENR-4 (fatia 11): sem piso, o primeiro passo de recuperação sai no tempo escolhido (10 min) e compra_aprovada sai na hora', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'boleto_gerado',
      delays: [10, 1440, 4320],
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Boas-vindas compra aprovada',
      triggerEvent: 'compra_aprovada',
      delays: [0, 1440, 4320],
    })

    const now = new Date(TEST_T0.getTime() + 10_000)
    const boletoLead = await insertLead({ transactionId: 'HP-ENR-4-BOL' })
    const approvedLead = await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-ENR-4-APR',
      approvedDate: TEST_T0,
    })

    const boletoRes = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: boletoLead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
    )

    const boletoJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, boletoRes.enrollmentId))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(
      boletoJobs[0].scheduledFor.toISOString(),
      new Date(TEST_T0.getTime() + 10 * MINUTE_MS).toISOString(),
    )

    const approvedRes = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: approvedLead,
        trigger: 'compra_aprovada',
        legacySequenceMatched: false,
        now,
      }),
    )

    const approvedJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, approvedRes.enrollmentId))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(approvedJobs[0].scheduledFor.toISOString(), now.toISOString())
  })

  test('ENR-5: regra restrita a product_ids [P1] casa P1 e ignora P2 e lead sem productId', async () => {
    const p1 = await insertProduct(COMPANY_A.id, 'P1', 'Produto 1')
    await insertProduct(COMPANY_A.id, 'P2', 'Produto 2')
    const { ruleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      productIds: [p1.id],
    })
    const now = new Date(TEST_T0.getTime() + 10_000)

    const leadP1 = await insertLead({ transactionId: 'HP-ENR-5-1', productId: 'P1' })
    const leadP2 = await insertLead({ transactionId: 'HP-ENR-5-2', productId: 'P2' })
    const leadNull = await insertLead({ transactionId: 'HP-ENR-5-3', productId: null })

    const resP1 = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: leadP1,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
    )
    assert.equal(resP1.ruleId, ruleId)

    const resP2 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: leadP2,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.deepEqual(resP2, { status: 'ignorado', reason: 'sem_regra_ativa' })

    const resNull = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: leadNull,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.deepEqual(resNull, { status: 'ignorado', reason: 'sem_regra_ativa' })
  })

  test('ENR-6: regra kiwify não casa Hotmart; regra com platform nula casa', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
    })
    const now = new Date(TEST_T0.getTime() + 10_000)
    const lead1 = await insertLead({ transactionId: 'HP-ENR-6-1' })

    const resKiwify = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead1,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.deepEqual(resKiwify, { status: 'ignorado', reason: 'sem_regra_ativa' })

    const { ruleId: anyPlatformRuleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Regra qualquer plataforma',
      platform: null,
    })
    const lead2 = await insertLead({ transactionId: 'HP-ENR-6-2' })

    const resAny = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: lead2,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
    )
    assert.equal(resAny.ruleId, anyPlatformRuleId)
  })

  test('ENR-7: especificidade ganha do geral; empate bloqueia com regras_empatadas e auditoria', async () => {
    const p1 = await insertProduct(COMPANY_A.id, 'P1', 'Produto 1')
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Regra geral',
      productIds: [],
    })
    const { ruleId: specificRuleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Regra produto P1',
      productIds: [p1.id],
    })
    const now = new Date(TEST_T0.getTime() + 10_000)
    const lead1 = await insertLead({ transactionId: 'HP-ENR-7-1', productId: 'P1' })

    const resSpecific = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: lead1,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
    )
    assert.equal(resSpecific.ruleId, specificRuleId)

    // Limpa inscrições/auditoria e cria segunda regra de mesma especificidade para forçar empate.
    await harness.pg.exec(
      'TRUNCATE message_jobs, automation_enrollments, sac_audit_events RESTART IDENTITY CASCADE',
    )
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Regra produto P1 duplicada',
      productIds: [p1.id],
    })
    const lead2 = await insertLead({ transactionId: 'HP-ENR-7-2', productId: 'P1' })

    const resTie = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead2,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.deepEqual(resTie, { status: 'ignorado', reason: 'regras_empatadas' })
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 0)

    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.equal(audits.length, 1)
    assert.equal((audits[0].payload as Record<string, unknown>).reason, 'regras_empatadas')
  })

  test('ENR-8: estados rascunho/pausada/arquivada e ativa sem activated_at bloqueiam inscrição', async () => {
    const now = new Date(TEST_T0.getTime() + 10_000)
    const cases: Array<{
      status: 'rascunho' | 'pausada' | 'arquivada' | 'ativa'
      activatedAt: Date | null
      expected: 'sem_regra_ativa' | 'regra_sem_ativacao'
    }> = [
      { status: 'rascunho', activatedAt: TEST_ACTIVATED_AT, expected: 'sem_regra_ativa' },
      { status: 'pausada', activatedAt: TEST_ACTIVATED_AT, expected: 'sem_regra_ativa' },
      { status: 'arquivada', activatedAt: TEST_ACTIVATED_AT, expected: 'sem_regra_ativa' },
      { status: 'ativa', activatedAt: null, expected: 'regra_sem_ativacao' },
    ]

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]
      await harness.pg.exec(
        'TRUNCATE message_jobs, automation_enrollments, automation_steps, automation_rules RESTART IDENTITY CASCADE',
      )
      await seedBoletoRuleFixture(harness.pg, {
        companyId: COMPANY_A.id,
        status: c.status,
        activatedAt: c.activatedAt,
      })
      const lead = await insertLead({ transactionId: `HP-ENR-8-${i}` })
      const res = await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      })
      assert.deepEqual(res, { status: 'ignorado', reason: c.expected })
      assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
      assert.equal((await harness.db.select().from(schema.messageJobs)).length, 0)
    }
  })

  test('ENR-9: nada retroativo — anterior bloqueia, igual inscreve, sem data bloqueia, compra_aprovada usa approved_date', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'boleto_gerado',
      activatedAt: TEST_ACTIVATED_AT,
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      name: 'Boas-vindas',
      triggerEvent: 'compra_aprovada',
      activatedAt: TEST_ACTIVATED_AT,
      delays: [0, 1440, 4320],
    })

    const now = new Date(TEST_ACTIVATED_AT.getTime() + 5 * MINUTE_MS)

    // 1s antes da ativação -> bloqueado
    const beforeLead = await insertLead({
      transactionId: 'HP-ENR-9-BEFORE',
      orderDate: new Date(TEST_ACTIVATED_AT.getTime() - 1000),
    })
    assert.deepEqual(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: beforeLead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
      { status: 'ignorado', reason: 'evento_anterior_a_ativacao' },
    )

    // Exatamente igual à ativação -> inscreve
    const exactLead = await insertLead({
      transactionId: 'HP-ENR-9-EXACT',
      orderDate: TEST_ACTIVATED_AT,
    })
    const exactRes = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: exactLead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.equal(exactRes.status, 'inscrito')

    // Sem data -> bloqueado
    const noDateLead = await insertLead({
      transactionId: 'HP-ENR-9-NODATE',
      orderDate: null,
    })
    assert.deepEqual(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: noDateLead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
      { status: 'ignorado', reason: 'evento_sem_data' },
    )

    // compra_aprovada usa approved_date mesmo quando order_date é anterior à ativação
    const approvedWithDate = await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-ENR-9-APR1',
      orderDate: new Date(TEST_ACTIVATED_AT.getTime() - DAY_MS),
      approvedDate: new Date(TEST_ACTIVATED_AT.getTime() + 60_000),
    })
    const apr1 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: approvedWithDate,
      trigger: 'compra_aprovada',
      legacySequenceMatched: false,
      now,
    })
    assert.equal(apr1.status, 'inscrito')

    // compra_aprovada sem approved_date cai para order_date
    const approvedFallback = await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-ENR-9-APR2',
      orderDate: new Date(TEST_ACTIVATED_AT.getTime() + 60_000),
      approvedDate: null,
    })
    const apr2 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: approvedFallback,
      trigger: 'compra_aprovada',
      legacySequenceMatched: false,
      now,
    })
    assert.equal(apr2.status, 'inscrito')
  })

  test('ENR-10: evento atrasado pula passos vencidos há mais de 60 min e descarta quando todos caducaram', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      delays: [30, 1440, 4320],
    })

    // now = T0 + 2d + 1h -> passos 1 (30m) e 2 (1d) caducaram, só passo 3 (3d) é agendado.
    const leadPartial = await insertLead({ transactionId: 'HP-ENR-10-PARTIAL' })
    const nowPartial = new Date(TEST_T0.getTime() + 2 * DAY_MS + 1 * HOUR_MS)
    const partialRes = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: leadPartial,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: nowPartial,
      }),
    )
    assert.equal(partialRes.jobsAgendados, 1)
    assert.equal(partialRes.passosPulados, 2)

    const partialJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, partialRes.enrollmentId))
    assert.equal(partialJobs.length, 1)
    assert.equal(
      partialJobs[0].scheduledFor.toISOString(),
      new Date(TEST_T0.getTime() + 3 * DAY_MS).toISOString(),
    )
    const snap = AutomationJobSnapshotSchema.parse(partialJobs[0].messageSnapshot)
    assert.equal(snap.position, 3)

    // now = T0 + 10d -> todos caducaram: evento_antigo e nenhuma linha criada.
    const leadOld = await insertLead({ transactionId: 'HP-ENR-10-OLD' })
    const nowOld = new Date(TEST_T0.getTime() + 10 * DAY_MS)
    const oldRes = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: leadOld,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: nowOld,
    })
    assert.deepEqual(oldRes, { status: 'ignorado', reason: 'evento_antigo' })
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 1)
  })

  test('ENR-11: isolamento por empresa — regra e produto de B nunca atendem evento de A', async () => {
    const productB = await insertProduct(COMPANY_B.id, 'PROD-SHARED', 'Produto da B')
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_B.id,
      productIds: [],
    })
    // Regra em A apontando para id do produto de B nunca pode casar porque o lookup de produto filtra company_id = A.
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      productIds: [productB.id],
    })

    const leadA = await insertLead({
      companyId: COMPANY_A.id,
      transactionId: 'HP-ENR-11',
      productId: 'PROD-SHARED',
    })
    const res = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: leadA,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })

    assert.deepEqual(res, { status: 'ignorado', reason: 'sem_regra_ativa' })
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
  })

  test('ENR-12: interruptor desligado, id fora da lista ou Isabela sem o id dela devolve motor_desligado com ZERO consultas ao banco', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_ISABELA.id })
    const leadA = await insertLead({ companyId: COMPANY_A.id, transactionId: 'HP-ENR-12-A' })
    const leadIsa = await insertLead({
      companyId: COMPANY_ISABELA.id,
      transactionId: 'HP-ENR-12-ISA',
    })

    const cases: Array<{
      company: { id: number; slug: string }
      lead: typeof leadA
      env: Record<string, string | undefined>
    }> = [
      { company: COMPANY_A, lead: leadA, env: {} },
      { company: COMPANY_A, lead: leadA, env: { AUTOMATION_ENGINE_COMPANY_IDS: '' } },
      { company: COMPANY_A, lead: leadA, env: { AUTOMATION_ENGINE_COMPANY_IDS: '9999' } },
      // Isabela sem o id dela na variável: desligada como qualquer outra empresa (a trava por slug foi removida em 08/12/2026).
      {
        company: COMPANY_ISABELA,
        lead: leadIsa,
        env: { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_A.id) },
      },
      { company: COMPANY_ISABELA, lead: leadIsa, env: {} },
    ]

    for (const c of cases) {
      harness.resetQueryCounts()
      const res = await enrollMod.enrollFromHotmartEvent({
        company: c.company,
        lead: c.lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
        env: c.env,
      })
      assert.deepEqual(res, { status: 'ignorado', reason: 'motor_desligado' })
      assert.equal(harness.getDbCallCount(), 0, 'nenhuma chamada ao proxy de db permitida')
      assert.equal(harness.getQueryCount(), 0, 'nenhuma consulta SQL ao PGlite permitida')
    }
  })

  test('ENR-12b: Isabela com o id na variável é inscrita como qualquer empresa e a empresa A não vaza', async () => {
    const { ruleId: ruleIsa } = await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_ISABELA.id })
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const leadIsa = await insertLead({
      companyId: COMPANY_ISABELA.id,
      transactionId: 'HP-ENR-12B-ISA',
    })
    const leadA = await insertLead({ companyId: COMPANY_A.id, transactionId: 'HP-ENR-12B-A' })
    const now = new Date(TEST_T0.getTime() + 10_000)

    const outcome = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_ISABELA,
        lead: leadIsa,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
        env: { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_ISABELA.id) },
      }),
    )
    assert.equal(outcome.ruleId, ruleIsa)
    assert.equal(outcome.jobsAgendados, 3)

    // Só a Isabela está na lista: a empresa A, com regra ativa, continua desligada e sem nenhuma consulta.
    harness.resetQueryCounts()
    assert.deepEqual(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: leadA,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
        env: { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_ISABELA.id) },
      }),
      { status: 'ignorado', reason: 'motor_desligado' },
    )
    assert.equal(harness.getQueryCount(), 0)

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 1)
    assert.equal(enrollments[0].companyId, COMPANY_ISABELA.id)
  })

  test('ENR-12c: Isabela com o motor ligado não recebe evento retroativo: webhook antigo reenviado (anterior à ativação) é bloqueado e nada é agendado', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_ISABELA.id,
      activatedAt: TEST_ACTIVATED_AT,
    })
    const env = { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_ISABELA.id) }
    const now = new Date(TEST_ACTIVATED_AT.getTime() + 5 * MINUTE_MS)

    // Evento reenviado de antes da ativação (por exemplo, um webhook antigo da Kiwify): bloqueado, nada agendado.
    const oldLead = await insertLead({
      companyId: COMPANY_ISABELA.id,
      transactionId: 'HP-ENR-12C-OLD',
      orderDate: new Date(TEST_ACTIVATED_AT.getTime() - 20 * DAY_MS),
    })
    assert.deepEqual(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_ISABELA,
        lead: oldLead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
        env,
      }),
      { status: 'ignorado', reason: 'evento_anterior_a_ativacao' },
    )
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 0)
  })

  test('ENR-12d: Isabela com o motor ligado e SEM automação ativa não agenda nada, e opt-out (inclusive o pedido por texto dela) bloqueia', async () => {
    const env = { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_ISABELA.id) }
    const now = new Date(TEST_T0.getTime() + 10_000)

    // Sem regra, ou com regra em rascunho/pausada/arquivada: nenhuma inscrição e nenhum job.
    const states: Array<'rascunho' | 'pausada' | 'arquivada' | null> = [null, 'rascunho', 'pausada', 'arquivada']
    for (let i = 0; i < states.length; i++) {
      await harness.pg.exec(
        'TRUNCATE message_jobs, automation_enrollments, automation_steps, automation_rules RESTART IDENTITY CASCADE',
      )
      if (states[i]) {
        await seedBoletoRuleFixture(harness.pg, {
          companyId: COMPANY_ISABELA.id,
          status: states[i]!,
          activatedAt: TEST_ACTIVATED_AT,
        })
      }
      const lead = await insertLead({ companyId: COMPANY_ISABELA.id, transactionId: `HP-ENR-12D-${i}` })
      const res = await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_ISABELA,
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
        env,
      })
      assert.deepEqual(res, { status: 'ignorado', reason: 'sem_regra_ativa' }, String(states[i]))
      assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
      assert.equal((await harness.db.select().from(schema.messageJobs)).length, 0)
    }

    // Opt-out: quem pediu para parar (consentimento opted_out) não entra, mesmo com automação ativa.
    await harness.pg.exec(
      'TRUNCATE message_jobs, automation_enrollments, automation_steps, automation_rules, recovery_leads RESTART IDENTITY CASCADE',
    )
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_ISABELA.id })
    await insertLead({
      companyId: COMPANY_ISABELA.id,
      transactionId: 'HP-ENR-12D-OLD',
      platform: 'sac',
      eventType: 'atendimento',
      phone: TEST_PHONE,
      whatsappConsentStatus: 'opted_out',
    })
    const incoming = await insertLead({
      companyId: COMPANY_ISABELA.id,
      transactionId: 'HP-ENR-12D-NEW',
      phone: TEST_PHONE,
      whatsappConsentStatus: 'unknown',
    })
    assert.deepEqual(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_ISABELA,
        lead: incoming,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
        env,
      }),
      { status: 'ignorado', reason: 'opt_out' },
    )
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 0)
  })

  test('ENR-12e: opt-out por texto da Isabela (stopAutomationEnrollmentsForPhone) agora cancela as inscrições e os envios dela', async () => {
    const env = { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_ISABELA.id) }
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_ISABELA.id })
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const lead = await insertLead({ companyId: COMPANY_ISABELA.id, transactionId: 'HP-ENR-12E' })
    const leadA = await insertLead({ companyId: COMPANY_A.id, transactionId: 'HP-ENR-12E-A' })
    const now = new Date(TEST_T0.getTime() + 10_000)
    expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_ISABELA,
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
        env,
      }),
    )
    expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: leadA,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
        env: { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_A.id) },
      }),
    )

    const res = await enrollMod.stopAutomationEnrollmentsForPhone({
      companyId: COMPANY_ISABELA.id,
      companySlug: COMPANY_ISABELA.slug,
      phone: TEST_PHONE,
      reason: 'opt_out',
      now,
      env,
    })
    assert.equal(res.enrollments, 1)
    assert.equal(res.jobsCancelled, 3)

    // Só a Isabela parou: a inscrição da empresa A (mesmo telefone) segue ativa.
    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    const byCompany = new Map(enrollments.map(e => [e.companyId, e.status]))
    assert.equal(byCompany.get(COMPANY_ISABELA.id), 'interrompida')
    assert.equal(byCompany.get(COMPANY_A.id), 'ativa')
  })

  test('ENR-13: exclusividade com fluxo antigo (legacySequenceMatched true bloqueia com audit; false inscreve)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    await harness.db.insert(schema.recoverySequences).values({
      companyId: COMPANY_A.id,
      eventType: 'boleto',
      name: 'Boleto legado',
      isActive: true,
    })

    const now = new Date(TEST_T0.getTime() + 10_000)
    const lead1 = await insertLead({ transactionId: 'HP-ENR-13-1' })

    const blocked = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead1,
      trigger: 'boleto_gerado',
      legacySequenceMatched: true,
      now,
    })
    assert.deepEqual(blocked, { status: 'ignorado', reason: 'fluxo_antigo_em_uso' })
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)

    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.equal(audits.length, 1)
    assert.equal((audits[0].payload as Record<string, unknown>).reason, 'fluxo_antigo_em_uso')

    const lead2 = await insertLead({ transactionId: 'HP-ENR-13-2' })
    const allowed = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead2,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.equal(allowed.status, 'inscrito')
  })

  test('ENR-14: opt-out por telefone (13/12 dígitos, máscara, revisão), pausa genérica libera e outra empresa não bloqueia', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const now = new Date(TEST_T0.getTime() + 10_000)

    const optOutCases: Array<{
      label: string
      existingLead: Partial<typeof schema.recoveryLeads.$inferInsert>
    }> = [
      {
        label: 'a) outro lead 13 dígitos opted_out',
        existingLead: {
          companyId: COMPANY_A.id,
          phone: TEST_PHONE,
          whatsappConsentStatus: 'opted_out',
        },
      },
      {
        label: 'b) outro lead 12 dígitos (sem o 9) opted_out',
        existingLead: {
          companyId: COMPANY_A.id,
          phone: '551199990001',
          whatsappConsentStatus: 'opted_out',
        },
      },
      {
        label: 'c) outro lead com bot_paused_by optout_whatsapp',
        existingLead: {
          companyId: COMPANY_A.id,
          phone: TEST_PHONE,
          botPaused: true,
          botPausedBy: 'optout_whatsapp',
        },
      },
      {
        label: 'd) outro lead com bot_paused_by revisao_possivel_optout',
        existingLead: {
          companyId: COMPANY_A.id,
          phone: TEST_PHONE,
          botPaused: true,
          botPausedBy: 'revisao_possivel_optout',
        },
      },
      {
        label: 'e) outro lead com telefone mascarado opted_out',
        existingLead: {
          companyId: COMPANY_A.id,
          phone: '+55 (11) 99999-0001',
          whatsappConsentStatus: 'opted_out',
        },
      },
    ]

    for (let i = 0; i < optOutCases.length; i++) {
      const c = optOutCases[i]
      await harness.pg.exec(
        'TRUNCATE message_jobs, automation_enrollments, recovery_leads RESTART IDENTITY CASCADE',
      )
      await insertLead({
        transactionId: `HP-OPT-OLD-${i}`,
        platform: 'sac',
        eventType: 'atendimento',
        ...c.existingLead,
      })
      const incoming = await insertLead({
        transactionId: `HP-OPT-NEW-${i}`,
        phone: TEST_PHONE,
        whatsappConsentStatus: 'unknown',
      })
      const res = await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: incoming,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      })
      assert.deepEqual(res, { status: 'ignorado', reason: 'opt_out' }, c.label)
      assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0, c.label)
    }

    // Contraprova: pausa genérica (auto pausa geral) NÃO bloqueia; opt-out em outra empresa NÃO bloqueia.
    await harness.pg.exec(
      'TRUNCATE message_jobs, automation_enrollments, recovery_leads RESTART IDENTITY CASCADE',
    )
    await insertLead({
      companyId: COMPANY_A.id,
      phone: TEST_PHONE,
      transactionId: 'HP-PAUSE-GEN',
      botPaused: true,
      botPausedBy: 'auto (pausa geral)',
      whatsappConsentStatus: 'unknown',
    })
    await insertLead({
      companyId: COMPANY_B.id,
      phone: TEST_PHONE,
      transactionId: 'HP-OTHER-COMPANY-OPT',
      whatsappConsentStatus: 'opted_out',
    })
    const freshLead = await insertLead({
      companyId: COMPANY_A.id,
      phone: TEST_PHONE,
      transactionId: 'HP-ALLOW-AFTER-CONTRAPROVA',
    })

    const allowed = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: freshLead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.equal(allowed.status, 'inscrito')
  })

  test('ENR-14b: opt-out de número de outro país (11 dígitos, DDI 1) também bloqueia a inscrição', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const now = new Date(TEST_T0.getTime() + 10_000)
    await harness.pg.exec('TRUNCATE message_jobs, automation_enrollments, recovery_leads RESTART IDENTITY CASCADE')
    await insertLead({
      transactionId: 'HP-INT-OLD',
      platform: 'sac',
      eventType: 'atendimento',
      companyId: COMPANY_A.id,
      phone: '15551234567',
      whatsappConsentStatus: 'opted_out',
    })
    const incoming = await insertLead({ transactionId: 'HP-INT-NEW', phone: '15551234567', whatsappConsentStatus: 'unknown' })
    const res = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: incoming,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.deepEqual(res, { status: 'ignorado', reason: 'opt_out' })
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
  })

  test('ENR-15: pedido já pago bloqueia recuperação da mesma transação; outra transação libera', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const now = new Date(TEST_T0.getTime() + 10_000)

    await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-PAID-15',
      orderDate: new Date(TEST_T0.getTime() - DAY_MS),
      approvedDate: new Date(TEST_T0.getTime() - DAY_MS),
    })

    const sameTxLead = await insertLead({ transactionId: 'HP-PAID-15' })
    const blocked = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: sameTxLead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.deepEqual(blocked, { status: 'ignorado', reason: 'pedido_ja_pago' })

    const otherTxLead = await insertLead({ transactionId: 'HP-OPEN-15' })
    const allowed = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: otherTxLead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.equal(allowed.status, 'inscrito')
  })

  test('ENR-16: substituição de recuperação no mesmo produto, sem substituir outro produto nem compra_aprovada', async () => {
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
    const now = new Date(TEST_T0.getTime() + 10_000)

    const lead1 = await insertLead({ transactionId: 'HP-SUB-1', productId: 'P1' })
    const enr1 = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: lead1,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
    )

    // Marca o primeiro job da inscrição 1 como já enviado para comprovar que 'sent' nunca é tocado.
    const jobsEnr1 = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enr1.enrollmentId))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: now })
      .where(eq(schema.messageJobs.id, jobsEnr1[0].id))

    // Segundo boleto do MESMO produto e telefone -> substitui inscrição 1.
    const lead2 = await insertLead({ transactionId: 'HP-SUB-2', productId: 'P1' })
    const enr2 = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: lead2,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(now.getTime() + MINUTE_MS),
      }),
    )
    assert.equal(enr2.substituidas, 1)

    const [updatedEnr1] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enr1.enrollmentId))
    assert.equal(updatedEnr1.status, 'interrompida')
    assert.equal(updatedEnr1.stopReason, 'substituida')

    const jobsEnr1After = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enr1.enrollmentId))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.equal(jobsEnr1After[0].status, 'sent')
    assert.equal(jobsEnr1After[1].status, 'cancelled')
    assert.ok(jobsEnr1After[1].error?.startsWith('[substituida]'))
    assert.equal(jobsEnr1After[2].status, 'cancelled')
    assert.ok(jobsEnr1After[2].error?.startsWith('[substituida]'))

    // Boleto de OUTRO produto (P2) NÃO substitui enr2.
    const leadP2 = await insertLead({ transactionId: 'HP-SUB-3', productId: 'P2' })
    const enrP2 = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: leadP2,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(now.getTime() + 2 * MINUTE_MS),
      }),
    )
    assert.equal(enrP2.substituidas, 0)
    const [enr2StillActive] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enr2.enrollmentId))
    assert.equal(enr2StillActive.status, 'ativa')

    // compra_aprovada nunca substitui inscrição anterior de compra_aprovada.
    const aprLead1 = await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-APR-SUB-1',
      productId: 'P1',
      approvedDate: TEST_T0,
    })
    const aprLead2 = await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-APR-SUB-2',
      productId: 'P1',
      approvedDate: TEST_T0,
    })
    const aprEnr1 = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: aprLead1,
        trigger: 'compra_aprovada',
        legacySequenceMatched: false,
        now,
      }),
    )
    const aprEnr2 = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: aprLead2,
        trigger: 'compra_aprovada',
        legacySequenceMatched: false,
        now: new Date(now.getTime() + MINUTE_MS),
      }),
    )
    assert.equal(aprEnr2.substituidas, 0)
    const [aprEnr1After] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, aprEnr1.enrollmentId))
    assert.equal(aprEnr1After.status, 'ativa')
  })

  test('ENR-17: carrinho abandonado bloqueado por padrão (AUTOMATION_CART_ENABLED === false)', async () => {
    assert.equal(AUTOMATION_CART_ENABLED, false)
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'carrinho_abandonado',
    })
    const lead = await insertLead({
      eventType: 'carrinho_abandonado',
      transactionId: 'HP-CART-17',
    })
    const res = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead,
      trigger: 'carrinho_abandonado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.deepEqual(res, { status: 'ignorado', reason: 'carrinho_bloqueado' })
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
  })

  test('ENR-18: compra_aprovada recorrência 2 não inscreve boas-vindas, mas para recuperação da transação', async () => {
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
    const now = new Date(TEST_T0.getTime() + 10_000)

    const boletoLead = await insertLead({ transactionId: 'HP-REC-18' })
    const enrolled = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: boletoLead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.equal(enrolled.status, 'inscrito')

    const renewalLead = await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-REC-18',
      approvedDate: new Date(now.getTime() + MINUTE_MS),
    })
    await enrollMod.runAutomationEngineForHotmart({
      company: COMPANY_A,
      lead: renewalLead,
      legacySequenceMatched: false,
      hotmart: {
        event: 'PURCHASE_APPROVED',
        status: 'APPROVED',
        recurrenceNumber: 2,
      },
      now: new Date(now.getTime() + MINUTE_MS),
    })

    const enrollments = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .orderBy(asc(schema.automationEnrollments.id))
    assert.equal(enrollments.length, 1, 'nenhuma inscrição de boas-vindas criada na recorrência 2')
    assert.equal(enrollments[0].status, 'interrompida')
    assert.equal(enrollments[0].stopReason, 'pagou')
  })

  test('ENR-19: etapas inativas são ignoradas e regra sem etapas ativas devolve sem_etapas_ativas', async () => {
    const { stepIds } = await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    await harness.db
      .update(schema.automationSteps)
      .set({ isActive: false })
      .where(eq(schema.automationSteps.id, stepIds[1]))

    const now = new Date(TEST_T0.getTime() + 10_000)
    const lead1 = await insertLead({ transactionId: 'HP-ENR-19-1' })
    const res1 = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: lead1,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
    )
    assert.equal(res1.jobsAgendados, 2)

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, res1.enrollmentId))
      .orderBy(asc(schema.messageJobs.scheduledFor))
    assert.deepEqual(
      jobs.map(job => AutomationJobSnapshotSchema.parse(job.messageSnapshot).position),
      [1, 3],
    )

    // Desativa todas as etapas restantes.
    await harness.db.update(schema.automationSteps).set({ isActive: false })
    const lead2 = await insertLead({ transactionId: 'HP-ENR-19-2' })
    const res2 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead2,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })
    assert.deepEqual(res2, { status: 'ignorado', reason: 'sem_etapas_ativas' })
  })

  test('ENR-20: telefone vazio ou com menos de 10 dígitos devolve sem_telefone', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const now = new Date(TEST_T0.getTime() + 10_000)

    const emptyPhoneLead = await insertLead({ transactionId: 'HP-ENR-20-1', phone: '' })
    assert.deepEqual(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: emptyPhoneLead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
      { status: 'ignorado', reason: 'sem_telefone' },
    )

    const shortPhoneLead = await insertLead({ transactionId: 'HP-ENR-20-2', phone: '119999000' })
    assert.deepEqual(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: shortPhoneLead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
      { status: 'ignorado', reason: 'sem_telefone' },
    )
  })

  test('ENR-21: snapshot é imutável após editar automation_steps depois da inscrição', async () => {
    const { stepIds } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: 'template',
    })
    const lead = await insertLead({ transactionId: 'HP-ENR-21' })
    const res = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )

    const beforeJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, res.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
    const beforeSnapshots = beforeJobs.map(j => JSON.stringify(j.messageSnapshot))

    // Altera texto e status do template na tabela automation_steps após o agendamento.
    await harness.db
      .update(schema.automationSteps)
      .set({
        content: 'TEXTO EDITADO DEPOIS',
        templateSnapshot: { status: 'REJECTED', body: 'CORPO ALTERADO' },
      })
      .where(eq(schema.automationSteps.id, stepIds[0]))

    const afterJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, res.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
    const afterSnapshots = afterJobs.map(j => JSON.stringify(j.messageSnapshot))

    assert.deepEqual(afterSnapshots, beforeSnapshots)
  })

  test('ENR-22: auditoria automation_* não contém PII (telefone, nome, e-mail, CPF, boleto_url, pix_code)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const now = new Date(TEST_T0.getTime() + 10_000)

    const leadOk = await insertLead({ transactionId: 'HP-ENR-22-OK' })
    await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: leadOk,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now,
    })

    const leadSkip = await insertLead({ transactionId: 'HP-ENR-22-SKIP' })
    await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: leadSkip,
      trigger: 'boleto_gerado',
      legacySequenceMatched: true,
      now,
    })

    const events = await harness.db.select().from(schema.sacAuditEvents)
    const automationEvents = events.filter(event => event.type.startsWith('automation_'))
    assert.ok(automationEvents.length >= 2)

    const forbidden = [
      TEST_PHONE,
      TEST_PHONE_ALT,
      TEST_LEAD_NAME,
      TEST_LEAD_EMAIL,
      FIXTURE_CPF,
      FIXTURE_BOLETO_URL,
      FIXTURE_PIX_CODE,
    ].map(value => value.toLowerCase())

    for (const event of automationEvents) {
      const serialized = JSON.stringify(event.payload ?? {}).toLowerCase()
      for (const secret of forbidden) {
        assert.equal(
          serialized.includes(secret),
          false,
          `auditoria ${event.type} vazou dado sensível (${secret})`,
        )
      }
    }
  })

  test('ENR-23: evento sem transação deduplica por dia em America/Sao_Paulo e libera no dia seguinte', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'carrinho_abandonado',
    })

    // 2026-12-07 10:00 BRT e 2026-12-07 22:30 BRT (já é 08/12 em UTC, mas ainda 07/12 em Brasília!).
    const sameDay1 = new Date('2026-12-07T13:00:00.000Z')
    const sameDay2 = new Date('2026-12-08T01:30:00.000Z')
    // 2026-12-08 00:30 BRT (dia seguinte em Brasília).
    const nextDay = new Date('2026-12-08T03:30:00.000Z')

    const lead1 = await insertLead({
      eventType: 'carrinho_abandonado',
      transactionId: null,
      productId: 'P-CART',
      orderDate: sameDay1,
    })
    const lead2 = await insertLead({
      eventType: 'carrinho_abandonado',
      transactionId: null,
      productId: 'P-CART',
      orderDate: sameDay2,
    })
    const lead3 = await insertLead({
      eventType: 'carrinho_abandonado',
      transactionId: null,
      productId: 'P-CART',
      orderDate: nextDay,
    })

    const res1 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead1,
      trigger: 'carrinho_abandonado',
      legacySequenceMatched: false,
      now: new Date(sameDay1.getTime() + 10_000),
      cartEnabled: true,
    })
    const res2 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead2,
      trigger: 'carrinho_abandonado',
      legacySequenceMatched: false,
      now: new Date(sameDay2.getTime() + 10_000),
      cartEnabled: true,
    })
    const res3 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead3,
      trigger: 'carrinho_abandonado',
      legacySequenceMatched: false,
      now: new Date(nextDay.getTime() + 10_000),
      cartEnabled: true,
    })

    assert.equal(res1.status, 'inscrito')
    assert.equal(res2.status, 'duplicado')
    assert.equal(res3.status, 'inscrito')
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 2)
  })

  test('ENR-25: carrinho_abandonado sem orderDate (payload real da Hotmart não traz data de pedido) usa o recebimento do webhook em vez de skipar com evento_sem_data', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      triggerEvent: 'carrinho_abandonado',
    })

    const lead = await insertLead({
      eventType: 'carrinho_abandonado',
      transactionId: null,
      productId: 'P-CART',
      orderDate: null,
    })

    const res = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead,
      trigger: 'carrinho_abandonado',
      legacySequenceMatched: false,
      now: new Date(lead.createdAt!.getTime() + 10_000),
      cartEnabled: true,
    })

    assert.equal(res.status, 'inscrito')
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
  })

  test('ENR-24: falha no meio da CTE (erro ao inserir em message_jobs) reverte inscrição e jobs (atomicidade)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id })
    const lead = await insertLead({ transactionId: 'HP-ENR-24-ATOMIC' })

    // Trigger temporário força falha dentro da etapa "ins" da CTE depois que "enr" já executou.
    await harness.pg.exec(`
      CREATE OR REPLACE FUNCTION fail_automation_job_insert() RETURNS trigger AS $$
      BEGIN
        IF NEW.job_type = 'automation_step' THEN
          RAISE EXCEPTION 'falha forçada no meio da CTE';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_fail_automation_job_insert
        BEFORE INSERT ON message_jobs
        FOR EACH ROW
        EXECUTE FUNCTION fail_automation_job_insert();
    `)

    try {
      await assert.rejects(
        () =>
          enrollMod.enrollFromHotmartEvent({
            company: COMPANY_A,
            lead,
            trigger: 'boleto_gerado',
            legacySequenceMatched: false,
            now: new Date(TEST_T0.getTime() + 10_000),
          }),
        /falha forçada no meio da CTE|Failed query/i,
      )

      assert.equal(
        (await harness.db.select().from(schema.automationEnrollments)).length,
        0,
        'inscrição não pode sobreviver se o insert de jobs falhou na mesma CTE',
      )
      assert.equal((await harness.db.select().from(schema.messageJobs)).length, 0)
    } finally {
      await harness.pg.exec(`
        DROP TRIGGER IF EXISTS trg_fail_automation_job_insert ON message_jobs;
        DROP FUNCTION IF EXISTS fail_automation_job_insert();
      `)
    }
  })
})
