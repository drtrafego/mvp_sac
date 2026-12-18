import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { and, asc, eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import {
  AUTOMATION_IDEMPOTENCY_PREFIX,
  AUTOMATION_JOB_TYPE,
  STALE_EVENT_GRACE_MINUTES,
} from '../src/lib/automations/constants'
import {
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_STEP_KEYS,
  TEST_T0,
  createAutomationEngineHarness,
  seedBoletoRuleFixture,
} from './automations-engine-harness'
import {
  buildGreennPayload,
  buildKiwifyPayload,
  buildZoutiPayload,
} from './automations-platform-payloads'

type EnrollModule = typeof import('../src/lib/automations/enroll')
type PlatformEngineModule = typeof import('../src/lib/automations/platform-engine')
type DispatchModule = typeof import('../src/lib/automations/dispatch')
type EnrollOutcome = import('../src/lib/automations/enroll').EnrollOutcome

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }
const COMPANY_ISABELA = { id: 5331, name: 'Isabela Fanini', slug: 'isabela-fanini' }

function expectInscrito(
  outcome: EnrollOutcome,
): Extract<EnrollOutcome, { status: 'inscrito' }> {
  assert.equal(outcome.status, 'inscrito')
  if (outcome.status !== 'inscrito') {
    throw new Error(`Esperado inscrito, recebido ${(outcome as { status: string }).status}`)
  }
  return outcome
}

describe('Motor multiplataforma: inscrição, paradas e orquestrador (PEN-1 a PEN-15)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let enrollMod: EnrollModule
  let platformEngineMod: PlatformEngineModule
  let dispatchMod: DispatchModule

  before(async () => {
    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: false,
      companyIdsEnv: String(COMPANY_A.id),
    })
    enrollMod = await import('../src/lib/automations/enroll')
    platformEngineMod = await import('../src/lib/automations/platform-engine')
    dispatchMod = await import('../src/lib/automations/dispatch')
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
        platform: 'kiwify',
        eventType: 'boleto',
        phone: TEST_PHONE,
        name: TEST_LEAD_NAME,
        email: TEST_LEAD_EMAIL,
        productId: 'PROD-1',
        productName: 'Curso Exemplo',
        productValue: 49700,
        transactionId: 'KW-PEN-DEFAULT',
        boletoUrl: 'https://exemplo.com/boleto/pen',
        pixCode: '00020126580014BR.GOV.BCB.PIX0136pen-teste',
        orderDate: TEST_T0,
        approvedDate: null,
        status: 'pending',
        ...overrides,
      })
      .returning()
    return lead
  }

  async function insertProduct(
    companyId: number,
    platform: 'hotmart' | 'kiwify' | 'greenn' | 'zouti',
    externalId: string,
    name: string,
  ) {
    const [row] = await harness.db
      .insert(schema.checkoutProducts)
      .values({ companyId, platform, externalId, name })
      .returning()
    return row
  }

  test('PEN-1: enrollFromHotmartEvent (wrapper) equivale a enrollFromPlatformEvent com hotmart', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'hotmart',
      name: 'Regra Hotmart',
    })

    const leadA = await insertLead({ platform: 'hotmart', transactionId: 'HP-PEN-1A' })
    const resWrapper = expectInscrito(
      await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead: leadA,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )

    const leadB = await insertLead({ platform: 'hotmart', transactionId: 'HP-PEN-1B' })
    const resPlatform = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'hotmart',
        company: COMPANY_A,
        lead: leadB,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )

    assert.equal(resWrapper.ruleId, resPlatform.ruleId)
    assert.equal(resWrapper.jobsAgendados, resPlatform.jobsAgendados)
    assert.equal(resWrapper.passosPulados, resPlatform.passosPulados)

    const [enrA] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, resWrapper.enrollmentId))
    const [enrB] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, resPlatform.enrollmentId))
    assert.equal(enrA.platform, 'hotmart')
    assert.equal(enrB.platform, 'hotmart')
    assert.equal(enrA.triggerEvent, enrB.triggerEvent)
  })

  test('PEN-2: regra por plataforma isola plataformas e regra com plataforma nula casa todas', async () => {
    const { ruleId: hotmartRuleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'hotmart',
      name: 'Só Hotmart',
    })
    const { ruleId: kiwifyRuleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      name: 'Só Kiwify',
    })

    // Kiwify casa a regra kiwify (nunca a hotmart, mesmo com hotmart presente: M20)
    const leadKw = await insertLead({ platform: 'kiwify', transactionId: 'KW-PEN-2' })
    const outKw = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'kiwify',
        company: COMPANY_A,
        lead: leadKw,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )
    assert.equal(outKw.ruleId, kiwifyRuleId)
    assert.notEqual(outKw.ruleId, hotmartRuleId)

    // Greenn NÃO casa regra kiwify nem hotmart
    const leadGrNoMatch = await insertLead({
      platform: 'greenn',
      transactionId: 'GR-PEN-2A',
      orderDate: null,
      createdAt: TEST_T0,
    })
    const outGrNone = await enrollMod.enrollFromPlatformEvent({
      platform: 'greenn',
      company: COMPANY_A,
      lead: leadGrNoMatch,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.deepEqual(outGrNone, { status: 'ignorado', reason: 'sem_regra_ativa' })

    // Regra com plataforma nula casa Greenn e Zouti, mas em Kiwify a específica vence
    const { ruleId: nullRuleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: null,
      name: 'Qualquer plataforma',
    })

    const leadGr = await insertLead({
      platform: 'greenn',
      transactionId: 'GR-PEN-2B',
      orderDate: null,
      createdAt: TEST_T0,
    })
    const outGr = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'greenn',
        company: COMPANY_A,
        lead: leadGr,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )
    assert.equal(outGr.ruleId, nullRuleId)

    const leadKw2 = await insertLead({ platform: 'kiwify', transactionId: 'KW-PEN-2B' })
    const outKw2 = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'kiwify',
        company: COMPANY_A,
        lead: leadKw2,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )
    assert.equal(outKw2.ruleId, kiwifyRuleId, 'regra específica de Kiwify deve vencer regra nula')
  })

  test('PEN-3: produto do catálogo é escopado por plataforma no filtro da regra (M21)', async () => {
    const prodHotmart = await insertProduct(COMPANY_A.id, 'hotmart', 'PROD-SHARED', 'Produto Hotmart')
    const prodKiwify = await insertProduct(COMPANY_A.id, 'kiwify', 'PROD-SHARED', 'Produto Kiwify')

    // Regra apontando só para o id do produto da Hotmart NÃO casa lead Kiwify com mesmo external_id
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      name: 'Regra Kiwify com id Hotmart errado',
      productIds: [prodHotmart.id],
    })

    const leadKw1 = await insertLead({
      platform: 'kiwify',
      productId: 'PROD-SHARED',
      transactionId: 'KW-PEN-3A',
    })
    const skipRes = await enrollMod.enrollFromPlatformEvent({
      platform: 'kiwify',
      company: COMPANY_A,
      lead: leadKw1,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.deepEqual(skipRes, { status: 'ignorado', reason: 'sem_regra_ativa' })

    // Regra apontando para o id do produto da Kiwify casa normalmente
    const { ruleId: kwProdRuleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      name: 'Regra Kiwify com produto certo',
      productIds: [prodKiwify.id],
    })
    const leadKw2 = await insertLead({
      platform: 'kiwify',
      productId: 'PROD-SHARED',
      transactionId: 'KW-PEN-3B',
    })
    const okRes = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'kiwify',
        company: COMPANY_A,
        lead: leadKw2,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )
    assert.equal(okRes.ruleId, kwProdRuleId)
  })

  test('PEN-4: automation_enrollments.platform grava a plataforma e idempotency_key mantém formato auto:', async () => {
    for (const platform of ['kiwify', 'greenn', 'zouti'] as const) {
      const { ruleId } = await seedBoletoRuleFixture(harness.pg, {
        companyId: COMPANY_A.id,
        platform,
        name: `Regra ${platform}`,
      })
      const lead = await insertLead({
        platform,
        transactionId: `TX-PEN-4-${platform}`,
        orderDate: platform === 'greenn' ? null : TEST_T0,
        createdAt: TEST_T0,
      })
      const res = expectInscrito(
        await enrollMod.enrollFromPlatformEvent({
          platform,
          company: COMPANY_A,
          lead,
          trigger: 'boleto_gerado',
          legacySequenceMatched: false,
          now: new Date(TEST_T0.getTime() + 10_000),
        }),
      )

      const [enr] = await harness.db
        .select()
        .from(schema.automationEnrollments)
        .where(eq(schema.automationEnrollments.id, res.enrollmentId))
      assert.equal(enr.platform, platform)

      const jobs = await harness.db
        .select()
        .from(schema.messageJobs)
        .where(eq(schema.messageJobs.automationEnrollmentId, res.enrollmentId))
        .orderBy(asc(schema.messageJobs.scheduledFor))
      assert.equal(jobs.length, 3)
      for (let i = 0; i < 3; i++) {
        assert.equal(jobs[i].jobType, AUTOMATION_JOB_TYPE)
        assert.equal(
          jobs[i].idempotencyKey,
          `${AUTOMATION_IDEMPOTENCY_PREFIX}${ruleId}:${res.enrollmentId}:${TEST_STEP_KEYS[i]}`,
        )
      }
    }
  })

  test('PEN-5: Greenn usa createdAt como eventAt; Hotmart, Kiwify e Zouti sem data falham fechado (M11)', async () => {
    for (const platform of ['hotmart', 'kiwify', 'greenn', 'zouti'] as const) {
      await seedBoletoRuleFixture(harness.pg, {
        companyId: COMPANY_A.id,
        platform,
        name: `Regra ${platform}`,
      })
    }

    const greennCreatedAt = new Date(TEST_T0.getTime() + 5 * MINUTE_MS)
    const greennLead = await insertLead({
      platform: 'greenn',
      transactionId: 'GR-PEN-5',
      orderDate: null,
      approvedDate: null,
      createdAt: greennCreatedAt,
    })
    const greennRes = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'greenn',
        company: COMPANY_A,
        lead: greennLead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(greennCreatedAt.getTime() + 10_000),
      }),
    )
    const [greennEnr] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, greennRes.enrollmentId))
    assert.equal(greennEnr.eventOccurredAt.toISOString(), greennCreatedAt.toISOString())

    // Hotmart, Kiwify e Zouti sem orderDate/approvedDate -> evento_sem_data
    for (const platform of ['hotmart', 'kiwify', 'zouti'] as const) {
      const leadNoDate = await insertLead({
        platform,
        transactionId: `NODATE-PEN-5-${platform}`,
        orderDate: null,
        approvedDate: null,
        createdAt: greennCreatedAt,
      })
      const skip = await enrollMod.enrollFromPlatformEvent({
        platform,
        company: COMPANY_A,
        lead: leadNoDate,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(greennCreatedAt.getTime() + 10_000),
      })
      assert.deepEqual(skip, { status: 'ignorado', reason: 'evento_sem_data' })
    }
  })

  test('PEN-6: Greenn com createdAt velho cai em evento_antigo respeitando a borda de 60 min', async () => {
    // Regra de 1 etapa ativa (atraso 30 min) para testar a borda exata de STALE_EVENT_GRACE_MINUTES
    const { ruleId, stepIds } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      name: 'Regra Greenn 1 passo',
      delays: [30, 1440, 4320],
    })
    await harness.pg.query(
      `UPDATE automation_steps SET is_active = false WHERE rule_id = $1::int AND id <> $2::int`,
      [ruleId, stepIds[0]],
    )

    // Exatamente na borda: due = createdAt + 30 min = now - 60 min (não é antigo: inscreve)
    const createdAtBoundary = new Date(TEST_T0.getTime())
    const nowExactBoundary = new Date(
      createdAtBoundary.getTime() + (30 + STALE_EVENT_GRACE_MINUTES) * MINUTE_MS,
    )
    const leadBoundary = await insertLead({
      platform: 'greenn',
      transactionId: 'GR-PEN-6-BORDER',
      orderDate: null,
      createdAt: createdAtBoundary,
    })
    const okBoundary = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'greenn',
        company: COMPANY_A,
        lead: leadBoundary,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: nowExactBoundary,
      }),
    )
    assert.equal(okBoundary.jobsAgendados, 1)

    // 1 ms além da borda: due < now - 60 min -> evento_antigo
    const leadStale = await insertLead({
      platform: 'greenn',
      transactionId: 'GR-PEN-6-STALE',
      orderDate: null,
      createdAt: createdAtBoundary,
    })
    const staleRes = await enrollMod.enrollFromPlatformEvent({
      platform: 'greenn',
      company: COMPANY_A,
      lead: leadStale,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(nowExactBoundary.getTime() + 1),
    })
    assert.deepEqual(staleRes, { status: 'ignorado', reason: 'evento_antigo' })
  })

  test('PEN-7: cobranca_vencida bloqueia boleto ou Pix já vencido e libera validade futura (T6)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      triggerEvent: 'boleto_gerado',
      name: 'Boleto Kiwify',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      triggerEvent: 'pix_gerado',
      name: 'Pix Kiwify',
    })

    const now = new Date(TEST_T0.getTime() + 10 * MINUTE_MS)

    // Boleto vencido (exatamente igual a now e anterior a now)
    const leadExpiredBoleto = await insertLead({
      platform: 'kiwify',
      transactionId: 'KW-PEN-7-EXP-B',
      boletoExpiry: now,
    })
    assert.deepEqual(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'kiwify',
        company: COMPANY_A,
        lead: leadExpiredBoleto,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
      { status: 'ignorado', reason: 'cobranca_vencida' },
    )

    // Boleto com validade futura inscreve
    const leadValidBoleto = await insertLead({
      platform: 'kiwify',
      transactionId: 'KW-PEN-7-OK-B',
      boletoExpiry: new Date(now.getTime() + DAY_MS),
    })
    expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'kiwify',
        company: COMPANY_A,
        lead: leadValidBoleto,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      }),
    )

    // Pix vencido bloqueia
    const leadExpiredPix = await insertLead({
      platform: 'kiwify',
      eventType: 'pix',
      transactionId: 'KW-PEN-7-EXP-P',
      pixExpiry: new Date(now.getTime() - MINUTE_MS),
    })
    assert.deepEqual(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'kiwify',
        company: COMPANY_A,
        lead: leadExpiredPix,
        trigger: 'pix_gerado',
        legacySequenceMatched: false,
        now,
      }),
      { status: 'ignorado', reason: 'cobranca_vencida' },
    )

    // Pix com validade futura inscreve
    const leadValidPix = await insertLead({
      platform: 'kiwify',
      eventType: 'pix',
      transactionId: 'KW-PEN-7-OK-P',
      pixExpiry: new Date(now.getTime() + HOUR_MS),
    })
    expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'kiwify',
        company: COMPANY_A,
        lead: leadValidPix,
        trigger: 'pix_gerado',
        legacySequenceMatched: false,
        now,
      }),
    )
  })

  test('PEN-8: parada cruzada de pagamento e reembolso respeita plataforma na transação (M1 e M2)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'hotmart',
      name: 'Regra Hotmart',
    })

    // (a) Pagamento (M1)
    const leadPay = await insertLead({
      platform: 'hotmart',
      transactionId: 'TX-SHARED-X1',
      productId: 'PROD-X1',
    })
    const enrPay = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'hotmart',
        company: COMPANY_A,
        lead: leadPay,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )

    const crossPayStop = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      companySlug: COMPANY_A.slug,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'kiwify',
        transactionId: 'TX-SHARED-X1',
        phone: TEST_PHONE,
        productExternalId: 'PROD-X1',
      },
      now: new Date(TEST_T0.getTime() + 5 * MINUTE_MS),
    })
    assert.equal(crossPayStop.enrollments, 0, 'pagamento Kiwify não pode cancelar inscrição Hotmart')

    const samePayStop = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      companySlug: COMPANY_A.slug,
      reason: 'pagou',
      match: {
        kind: 'pagamento',
        platform: 'hotmart',
        transactionId: 'TX-SHARED-X1',
        phone: TEST_PHONE,
        productExternalId: 'PROD-X1',
      },
      now: new Date(TEST_T0.getTime() + 6 * MINUTE_MS),
    })
    assert.equal(samePayStop.enrollments, 1)
    assert.deepEqual(samePayStop.enrollmentIds, [enrPay.enrollmentId])

    // (b) Reembolso (M2)
    const leadRef = await insertLead({
      platform: 'hotmart',
      transactionId: 'TX-SHARED-R1',
      productId: 'PROD-R1',
    })
    const enrRef = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'hotmart',
        company: COMPANY_A,
        lead: leadRef,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )

    const crossRefStop = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      companySlug: COMPANY_A.slug,
      reason: 'reembolso',
      match: {
        kind: 'reembolso',
        platform: 'kiwify',
        transactionId: 'TX-SHARED-R1',
        phone: TEST_PHONE,
        productExternalId: 'PROD-R1',
      },
      now: new Date(TEST_T0.getTime() + 7 * MINUTE_MS),
    })
    assert.equal(crossRefStop.enrollments, 0, 'reembolso Kiwify não pode cancelar inscrição Hotmart')

    const sameRefStop = await enrollMod.cancelEnrollmentsOnStop({
      companyId: COMPANY_A.id,
      companySlug: COMPANY_A.slug,
      reason: 'reembolso',
      match: {
        kind: 'reembolso',
        platform: 'hotmart',
        transactionId: 'TX-SHARED-R1',
        phone: TEST_PHONE,
        productExternalId: 'PROD-R1',
      },
      now: new Date(TEST_T0.getTime() + 8 * MINUTE_MS),
    })
    assert.equal(sameRefStop.enrollments, 1)
    assert.deepEqual(sameRefStop.enrollmentIds, [enrRef.enrollmentId])
  })

  test('PEN-9 e PEN-10: exclusividade com fluxo antigo e bloqueio de carrinho nas 3 plataformas', async () => {
    for (const platform of ['kiwify', 'greenn', 'zouti'] as const) {
      await seedBoletoRuleFixture(harness.pg, {
        companyId: COMPANY_A.id,
        platform,
        triggerEvent: 'boleto_gerado',
        name: `Boleto ${platform}`,
      })
      await seedBoletoRuleFixture(harness.pg, {
        companyId: COMPANY_A.id,
        platform,
        triggerEvent: 'carrinho_abandonado',
        name: `Carrinho ${platform}`,
      })

      const lead = await insertLead({
        platform,
        transactionId: `TX-PEN-9-${platform}`,
        orderDate: platform === 'greenn' ? null : TEST_T0,
        createdAt: TEST_T0,
      })

      assert.deepEqual(
        await enrollMod.enrollFromPlatformEvent({
          platform,
          company: COMPANY_A,
          lead,
          trigger: 'boleto_gerado',
          legacySequenceMatched: true,
          now: new Date(TEST_T0.getTime() + 10_000),
        }),
        { status: 'ignorado', reason: 'fluxo_antigo_em_uso' },
      )

      assert.deepEqual(
        await enrollMod.enrollFromPlatformEvent({
          platform,
          company: COMPANY_A,
          lead,
          trigger: 'carrinho_abandonado',
          legacySequenceMatched: false,
          now: new Date(TEST_T0.getTime() + 10_000),
        }),
        { status: 'ignorado', reason: 'carrinho_bloqueado' },
      )
    }

    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
  })

  test('PEN-10b: carrinho_abandonado sem orderDate inscreve com sucesso nas 3 plataformas usando createdAt (mesmo achado real do incidente Hotmart, ENR-25)', async () => {
    for (const platform of ['kiwify', 'greenn', 'zouti'] as const) {
      await seedBoletoRuleFixture(harness.pg, {
        companyId: COMPANY_A.id,
        platform,
        triggerEvent: 'carrinho_abandonado',
        name: `Carrinho ${platform}`,
      })

      const lead = await insertLead({
        platform,
        transactionId: `TX-PEN-10B-${platform}`,
        orderDate: null,
        createdAt: TEST_T0,
      })

      expectInscrito(
        await enrollMod.enrollFromPlatformEvent({
          platform,
          company: COMPANY_A,
          lead,
          trigger: 'carrinho_abandonado',
          legacySequenceMatched: false,
          now: new Date(TEST_T0.getTime() + 10_000),
          cartEnabled: true,
        }),
      )
    }

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 3)
    assert.ok(enrollments.every(e => e.companyId === COMPANY_A.id))
  })

  test('PEN-11: Isabela com o id na variável é inscrita nas 3 plataformas, como qualquer empresa (dono, 08/12/2026)', async () => {
    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_ISABELA.id}`)

    for (const platform of ['kiwify', 'greenn', 'zouti'] as const) {
      const { ruleId } = await seedBoletoRuleFixture(harness.pg, {
        companyId: COMPANY_ISABELA.id,
        platform,
        name: `Regra Isabela ${platform}`,
      })
      const lead = await insertLead({
        companyId: COMPANY_ISABELA.id,
        platform,
        transactionId: `TX-ISA-${platform}`,
        orderDate: platform === 'greenn' ? null : TEST_T0,
        createdAt: TEST_T0,
      })

      const res = expectInscrito(
        await enrollMod.enrollFromPlatformEvent({
          platform,
          company: COMPANY_ISABELA,
          lead,
          trigger: 'boleto_gerado',
          legacySequenceMatched: false,
          now: new Date(TEST_T0.getTime() + 10_000),
        }),
      )
      assert.equal(res.ruleId, ruleId)
      assert.equal(res.jobsAgendados, 3)
    }

    const enrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(enrollments.length, 3)
    assert.ok(enrollments.every(e => e.companyId === COMPANY_ISABELA.id))
  })

  test('PEN-11b: Isabela sem o id na variável fica desligada nas 3 plataformas, com ZERO consultas', async () => {
    harness.setCompanyIdsEnv(String(COMPANY_A.id))

    for (const platform of ['kiwify', 'greenn', 'zouti'] as const) {
      await seedBoletoRuleFixture(harness.pg, {
        companyId: COMPANY_ISABELA.id,
        platform,
        name: `Regra Isabela ${platform}`,
      })
      const lead = await insertLead({
        companyId: COMPANY_ISABELA.id,
        platform,
        transactionId: `TX-ISA-OFF-${platform}`,
        orderDate: platform === 'greenn' ? null : TEST_T0,
        createdAt: TEST_T0,
      })

      harness.resetQueryCounts()
      const res = await enrollMod.enrollFromPlatformEvent({
        platform,
        company: COMPANY_ISABELA,
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      })
      assert.deepEqual(res, { status: 'ignorado', reason: 'motor_desligado' })
      assert.equal(harness.getAutomationTableQueryCount(), 0)
      assert.equal(harness.getQueryCount(), 0)
    }

    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
  })

  test('PEN-12: runAutomationEngineForPlatform faz 0 consultas com flag vazia, outra empresa ou payload sem gatilho/parada (M6 e M15)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'kiwify',
      name: 'Boleto Kiwify',
    })
    const lead = await insertLead({ platform: 'kiwify', transactionId: 'KW-PEN-12' })

    // 1) Flag vazia -> 0 consultas em QUALQUER tabela
    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()
    const retOff = await platformEngineMod.runAutomationEngineForPlatform({
      platform: 'kiwify',
      company: COMPANY_A,
      leadId: lead.id,
      legacySequenceMatched: false,
      payload: buildKiwifyPayload({ orderId: 'KW-PEN-12' }),
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(retOff, undefined)
    assert.equal(harness.getQueryCount(), 0)
    assert.equal(harness.getDbCallCount(), 0)

    // 2) Flag para outra empresa -> 0 consultas
    harness.setCompanyIdsEnv(String(COMPANY_B.id))
    harness.resetQueryCounts()
    await platformEngineMod.runAutomationEngineForPlatform({
      platform: 'kiwify',
      company: COMPANY_A,
      leadId: lead.id,
      legacySequenceMatched: false,
      payload: buildKiwifyPayload({ orderId: 'KW-PEN-12' }),
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(harness.getQueryCount(), 0)

    // 3) Flag ligada para a empresa, mas payload sem gatilho nem parada -> 0 consultas (sai antes da lead)
    harness.setCompanyIdsEnv(String(COMPANY_A.id))
    harness.resetQueryCounts()
    await platformEngineMod.runAutomationEngineForPlatform({
      platform: 'kiwify',
      company: COMPANY_A,
      leadId: lead.id,
      legacySequenceMatched: false,
      payload: buildKiwifyPayload({ webhookEventType: 'subscription_late', orderId: 'KW-PEN-12' }),
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(harness.getQueryCount(), 0)
    assert.equal((await harness.db.select().from(schema.checkoutProducts)).length, 0)
  })

  test('PEN-13: erro de banco no platform-engine nunca lança nem expõe params ou PII no log (M16)', async () => {
    const lead = await insertLead({ platform: 'kiwify', transactionId: 'KW-PEN-13' })
    const errorCalls: unknown[][] = []
    const consoleMock = mock.method(console, 'error', (...args: unknown[]) => {
      errorCalls.push(args)
    })
    const selectMock = mock.method(harness.rawDb, 'select', () => {
      throw new Error(
        `Falha de consulta no banco params: [${TEST_PHONE}, ${TEST_LEAD_NAME}, ${TEST_LEAD_EMAIL}]`,
      )
    })

    try {
      await platformEngineMod.runAutomationEngineForPlatform({
        platform: 'kiwify',
        company: COMPANY_A,
        leadId: lead.id,
        legacySequenceMatched: false,
        payload: buildKiwifyPayload({ orderId: 'KW-PEN-13' }),
        now: new Date(TEST_T0.getTime() + 10_000),
      })

      assert.equal(errorCalls.length, 1)
      const serialized = JSON.stringify(errorCalls)
      assert.equal(serialized.toLowerCase().includes('params'), false)
      assert.equal(serialized.includes(TEST_PHONE), false)
      assert.equal(serialized.includes(TEST_LEAD_NAME), false)
      assert.equal(serialized.includes(TEST_LEAD_EMAIL), false)
      assert.equal(serialized.includes('Falha de consulta no banco'), true)
    } finally {
      selectMock.mock.restore()
      consoleMock.mock.restore()
    }
  })

  test('PEN-14: recordCheckoutProduct popula checkout_products sob a flag e falha no catálogo não impede inscrição', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'greenn',
      name: 'Boleto Greenn',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      platform: 'zouti',
      name: 'Boleto Zouti',
    })

    // 1) Sucesso: cria linha em checkout_products com platform 'greenn'
    const leadGr = await insertLead({
      platform: 'greenn',
      productId: 'GR-CAT-14',
      productName: 'Curso Catálogo Greenn',
      transactionId: 'GR-PEN-14',
      orderDate: null,
      createdAt: TEST_T0,
    })
    await platformEngineMod.runAutomationEngineForPlatform({
      platform: 'greenn',
      company: COMPANY_A,
      leadId: leadGr.id,
      legacySequenceMatched: false,
      payload: buildGreennPayload({ transaction: 'GR-PEN-14', productId: 'GR-CAT-14' }),
      now: new Date(TEST_T0.getTime() + 10_000),
    })

    const products = await harness.db
      .select()
      .from(schema.checkoutProducts)
      .where(
        and(
          eq(schema.checkoutProducts.companyId, COMPANY_A.id),
          eq(schema.checkoutProducts.platform, 'greenn'),
          eq(schema.checkoutProducts.externalId, 'GR-CAT-14'),
        ),
      )
    assert.equal(products.length, 1)
    assert.equal(products[0].name, 'Curso Catálogo Greenn')

    // 2) Falha em checkout_products (trigger simulada) NÃO impede a inscrição
    await harness.pg.exec(`
      CREATE OR REPLACE FUNCTION fail_checkout_products_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'falha simulada no catálogo';
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_fail_checkout_products_insert
        BEFORE INSERT ON checkout_products
        FOR EACH ROW
        EXECUTE FUNCTION fail_checkout_products_insert();
    `)
    const consoleMock = mock.method(console, 'error', () => undefined)
    try {
      const leadZt = await insertLead({
        platform: 'zouti',
        productId: 'ZT-CAT-14-FAIL',
        productName: 'Curso Zouti Falha Catálogo',
        transactionId: 'ZT-PEN-14',
        orderDate: TEST_T0,
      })
      await platformEngineMod.runAutomationEngineForPlatform({
        platform: 'zouti',
        company: COMPANY_A,
        leadId: leadZt.id,
        legacySequenceMatched: false,
        payload: buildZoutiPayload({ id: 'ZT-PEN-14', productId: 'ZT-CAT-14-FAIL' }),
        now: new Date(TEST_T0.getTime() + 10_000),
      })

      const ztEnrollments = await harness.db
        .select()
        .from(schema.automationEnrollments)
        .where(eq(schema.automationEnrollments.platform, 'zouti'))
      assert.equal(ztEnrollments.length, 1)
      assert.equal(ztEnrollments[0].status, 'ativa')
    } finally {
      consoleMock.mock.restore()
      await harness.pg.exec(`
        DROP TRIGGER IF EXISTS trg_fail_checkout_products_insert ON checkout_products;
        DROP FUNCTION IF EXISTS fail_checkout_products_insert();
      `)
    }
  })

  test('PEN-15: regressão de paradas transversais (D.3 respondeu e D.4 opt-out nas 3 plataformas)', async () => {
    const enrollmentIds: number[] = []
    for (const platform of ['kiwify', 'greenn', 'zouti'] as const) {
      await seedBoletoRuleFixture(harness.pg, {
        companyId: COMPANY_A.id,
        platform,
        name: `Regra ${platform}`,
        stopOn: { pagamento: true, reembolso: true, resposta: true },
      })
      const lead = await insertLead({
        platform,
        transactionId: `TX-PEN-15-${platform}`,
        orderDate: platform === 'greenn' ? null : TEST_T0,
        createdAt: TEST_T0,
      })
      const enrolled = expectInscrito(
        await enrollMod.enrollFromPlatformEvent({
          platform,
          company: COMPANY_A,
          lead,
          trigger: 'boleto_gerado',
          legacySequenceMatched: false,
          now: new Date(TEST_T0.getTime() + 10_000),
        }),
      )
      enrollmentIds.push(enrolled.enrollmentId)
    }

    // D.3: inbound após o evento faz dispatch cancelar inscrição Kiwify com 'respondeu'
    await harness.db.insert(schema.whatsappMessages).values({
      companyId: COMPANY_A.id,
      phone: TEST_PHONE,
      direction: 'inbound',
      content: 'Já vou pagar hoje',
      createdAt: new Date(TEST_T0.getTime() + 15 * MINUTE_MS),
    })

    const [kiwifyJob] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentIds[0]))
      .orderBy(asc(schema.messageJobs.scheduledFor))
      .limit(1)

    const decision = await dispatchMod.evaluateAutomationJob({
      job: kiwifyJob,
      company: COMPANY_A,
      whatsappProvider: 'uazapi',
      availabilitySchedule: null,
      availabilityScheduleManual: false,
      nativeAvailabilitySchedule: null,
      blockedDates: new Set<string>(),
      lastInboundAt: new Date(TEST_T0.getTime() + 15 * MINUTE_MS),
      now: new Date(TEST_T0.getTime() + 35 * MINUTE_MS),
    })
    assert.equal(decision.action, 'cancel')
    if (decision.action === 'cancel') {
      assert.equal(decision.code, 'respondeu')
      assert.equal(decision.stop, 'respondeu')
    }
    const [kiwifyEnrAfterReply] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrollmentIds[0]))
    assert.equal(kiwifyEnrAfterReply.status, 'interrompida')
    assert.equal(kiwifyEnrAfterReply.stopReason, 'respondeu')

    // Nova inscrição ativa na Kiwify para provar que D.4 (opt-out) cancela as 3 plataformas juntas
    const leadKwOptOut = await insertLead({
      platform: 'kiwify',
      transactionId: 'TX-PEN-15-kiwify-optout',
      orderDate: TEST_T0,
    })
    const enrKwOptOut = expectInscrito(
      await enrollMod.enrollFromPlatformEvent({
        platform: 'kiwify',
        company: COMPANY_A,
        lead: leadKwOptOut,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      }),
    )

    // D.4: opt-out por telefone cancela todas as inscrições ativas das 3 plataformas (Kiwify, Greenn e Zouti)
    const optOutRes = await enrollMod.stopAutomationEnrollmentsForPhone({
      companyId: COMPANY_A.id,
      companySlug: COMPANY_A.slug,
      phone: TEST_PHONE,
      reason: 'opt_out',
      now: new Date(TEST_T0.getTime() + 40 * MINUTE_MS),
    })
    assert.equal(optOutRes.enrollments, 3)

    const optOutEnrIds = new Set([enrollmentIds[1], enrollmentIds[2], enrKwOptOut.enrollmentId])
    const allEnrollments = await harness.db.select().from(schema.automationEnrollments)
    assert.equal(allEnrollments.length, 4)
    for (const enr of allEnrollments) {
      if (optOutEnrIds.has(enr.id)) {
        assert.equal(enr.status, 'interrompida')
        assert.equal(enr.stopReason, 'opt_out')
      }
    }
  })
})
