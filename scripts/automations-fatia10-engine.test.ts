// Testes de motor em PGlite da Fatia 10 (F10-E1 a F10-E15): D1 conferência de pagamento,
// D2 pausa geral ("Pausar tudo") e reagendamento ao reativar, D3 janela própria e limite só em recuperação.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { asc, eq } from 'drizzle-orm'
import { DEFAULT_AVAILABILITY_SCHEDULE } from '../src/lib/agenda-schedule'
import * as schema from '../src/lib/db/schema'
import { AUTOMATION_JOB_TYPE } from '../src/lib/automations/constants'
import type { AutomationTrigger } from '../src/lib/automations/schemas'
import {
  TEST_CRON_SECRET,
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_PHONE_ALT,
  TEST_T0,
  createAutomationEngineHarness,
  seedBoletoRuleFixture,
  type TypedPg,
} from './automations-engine-harness'

// Libera 'server-only' no runner node:test (mesmo padrão de scripts/automations-api-events-token-routes.test.ts).
const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(
  dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')),
)
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleHandle = { restore(): void }
type MockModuleFn = (
  specifier: string,
  options: { namedExports: Record<string, unknown> },
) => MockModuleHandle

const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
const serverOnlyMock = mockModule(localRequire.resolve('server-only'), { namedExports: {} })

type DispatchModule = typeof import('../src/lib/automations/dispatch')
type EnrollModule = typeof import('../src/lib/automations/enroll')
type PauseModule = typeof import('../src/lib/automations/pause')
type BotPauseModule = typeof import('../src/lib/bot-pause')
type CronRouteModule = typeof import('../src/app/api/cron/route')
type PauseAllRouteModule = typeof import('../src/app/api/v1/companies/[idOrSlug]/pause-all/route')
type AutomationJobDecision = import('../src/lib/automations/dispatch').AutomationJobDecision

interface LoggedActivity {
  companyId: number
  agentName: string
  action: string
  entityType: string
  entityId?: string | null
  details?: Record<string, unknown>
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }

// Segunda 2026-12-07 10:31 Brasília (31 minutos depois de TEST_T0 = 10:00 Brasília).
const DEFAULT_NOW = new Date(TEST_T0.getTime() + 31 * MINUTE_MS)
const FIXTURE_BOLETO_URL = 'https://exemplo/boleto'
const FIXTURE_PIX_CODE = '00020126580014BR.GOV.BCB.PIX0136exemplo-pix'

function expectSend(
  decision: AutomationJobDecision,
): Extract<AutomationJobDecision, { action: 'send' }> {
  assert.equal(
    decision.action,
    'send',
    `esperado send, recebido ${decision.action}${decision.action !== 'send' ? ` (${decision.code}: ${decision.reason})` : ''}`,
  )
  if (decision.action !== 'send') {
    throw new Error(`Esperado send, recebido ${(decision as { action: string }).action}`)
  }
  return decision
}

function expectCancel(
  decision: AutomationJobDecision,
): Extract<AutomationJobDecision, { action: 'cancel' }> {
  assert.equal(decision.action, 'cancel', `esperado cancel, recebido ${decision.action}`)
  if (decision.action !== 'cancel') {
    throw new Error(`Esperado cancel, recebido ${(decision as { action: string }).action}`)
  }
  return decision
}

function expectDefer(
  decision: AutomationJobDecision,
): Extract<AutomationJobDecision, { action: 'defer' }> {
  assert.equal(decision.action, 'defer', `esperado defer, recebido ${decision.action}`)
  if (decision.action !== 'defer') {
    throw new Error(`Esperado defer, recebido ${(decision as { action: string }).action}`)
  }
  return decision
}

describe('Fatia 10: motor em PGlite (F10-E1 a F10-E15)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let dispatchMod: DispatchModule
  let enrollMod: EnrollModule
  let pauseMod: PauseModule
  let botPauseMod: BotPauseModule
  let cronRoute: CronRouteModule
  let pauseAllRoute: PauseAllRouteModule
  let extraMocks: MockModuleHandle[] = []
  let authCompany = COMPANY_A
  let wamidSeq = 0
  const activities: LoggedActivity[] = []

  before(async () => {
    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: true,
      companyIdsEnv: String(COMPANY_A.id),
    })

    extraMocks = [
      mockModule('@/lib/agent-auth', {
        namedExports: {
          authenticateAgentRequest: async () => ({
            context: {
              company: authCompany,
              agentName: 'Agente Teste',
              agentId: 'agente-teste',
            },
          }),
          logAgentActivity: async (entry: LoggedActivity) => {
            activities.push(entry)
          },
        },
      }),
      mockModule('@/lib/central-bot-pause', {
        namedExports: {
          propagateCentralBotPause: async () => ({ skipped: true, ok: true }),
        },
      }),
    ]

    dispatchMod = await import('../src/lib/automations/dispatch')
    enrollMod = await import('../src/lib/automations/enroll')
    pauseMod = await import('../src/lib/automations/pause')
    botPauseMod = await import('../src/lib/bot-pause')
    cronRoute = await import('../src/app/api/cron/route')
    pauseAllRoute = await import('../src/app/api/v1/companies/[idOrSlug]/pause-all/route')
  })

  after(async () => {
    mock.timers.reset()
    for (const handle of extraMocks.reverse()) {
      handle.restore()
    }
    serverOnlyMock.restore()
    assert.equal(
      harness.fetchMock.mock.callCount(),
      0,
      'nenhuma chamada externa de rede é permitida em todo o arquivo',
    )
    await harness.close()
  })

  function setClock(date: Date) {
    mock.timers.reset()
    mock.timers.enable({ apis: ['Date'], now: date.getTime() })
  }

  function resetDefaultWhatsAppMock() {
    wamidSeq = 0
    harness.setSendWhatsAppHandler(async () => `wamid.f10.${++wamidSeq}`)
  }

  beforeEach(async () => {
    mock.timers.reset()
    await harness.pg.exec(`
      TRUNCATE
        message_jobs,
        automation_enrollments,
        automation_steps,
        automation_rules,
        company_pause_switches,
        meta_message_templates,
        checkout_products,
        agenda_blocked_dates,
        native_availability_schedules,
        mass_dispatch_phone_cooldowns,
        mass_dispatch_batches,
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
    await harness.db.insert(schema.settings).values([
      {
        companyId: COMPANY_A.id,
        whatsappProvider: 'uazapi',
        metaPhoneNumberId: 'meta-phone-a',
      },
      {
        companyId: COMPANY_B.id,
        whatsappProvider: 'uazapi',
        metaPhoneNumberId: 'meta-phone-b',
      },
    ])

    authCompany = COMPANY_A
    activities.length = 0
    harness.setCompanyIdsEnv(String(COMPANY_A.id))
    harness.resetSentWhatsAppCalls()
    harness.resetQueryCounts()
    resetDefaultWhatsAppMock()
  })

  afterEach(async () => {
    mock.timers.reset()
    resetDefaultWhatsAppMock()
    const stuck = await harness.pg.query<{ id: number }>(
      `SELECT id FROM message_jobs WHERE status = 'processing'`,
    )
    assert.equal(
      stuck.rows.length,
      0,
      `nenhum job pode permanecer em processing após o teste: ${JSON.stringify(stuck.rows)}`,
    )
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
        productId: 'PROD-1',
        productName: 'Curso Exemplo',
        productValue: 49700,
        transactionId: 'HP-F10-DEFAULT',
        paymentType: 'boleto',
        installments: 1,
        boletoUrl: FIXTURE_BOLETO_URL,
        boletoCode: '23793.38128 60000.000003',
        pixCode: FIXTURE_PIX_CODE,
        orderDate: TEST_T0,
        approvedDate: null,
        status: 'pending',
        whatsappConsentStatus: 'unknown',
        createdAt: TEST_T0,
        ...overrides,
      })
      .returning()
    return lead
  }

  async function enrollIntoExistingRule(options: {
    company?: typeof COMPANY_A
    trigger?: AutomationTrigger
    leadOverrides?: Partial<typeof schema.recoveryLeads.$inferInsert>
  } = {}) {
    const company = options.company ?? COMPANY_A
    const lead = await insertLead({ companyId: company.id, ...options.leadOverrides })
    const trigger = options.trigger ?? 'boleto_gerado'
    const outcome = await enrollMod.enrollFromPlatformEvent({
      company,
      platform: 'hotmart',
      lead,
      trigger,
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(outcome.status, 'inscrito', `esperado inscrito, recebido ${JSON.stringify(outcome)}`)
    if (outcome.status !== 'inscrito') throw new Error('falha ao inscrever fixture')

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, outcome.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))

    return { ruleId: outcome.ruleId, lead, enrollmentId: outcome.enrollmentId, jobs }
  }

  async function createEnrolledJobs(options: {
    company?: typeof COMPANY_A
    mode?: 'text' | 'template'
    leadOverrides?: Partial<typeof schema.recoveryLeads.$inferInsert>
    ruleOverrides?: Partial<Parameters<typeof seedBoletoRuleFixture>[1]>
  } = {}) {
    const company = options.company ?? COMPANY_A
    const { ruleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: company.id,
      mode: options.mode ?? 'text',
      ...options.ruleOverrides,
    })
    const trigger = (options.ruleOverrides?.triggerEvent as AutomationTrigger) ?? 'boleto_gerado'
    const enrolled = await enrollIntoExistingRule({
      company,
      trigger,
      leadOverrides: options.leadOverrides,
    })
    return { ...enrolled, ruleId }
  }

  async function evaluateDefault(
    job: typeof schema.messageJobs.$inferSelect,
    overrides: Partial<Parameters<DispatchModule['evaluateAutomationJob']>[0]> = {},
  ) {
    return dispatchMod.evaluateAutomationJob({
      job,
      company: COMPANY_A,
      whatsappProvider: 'uazapi',
      availabilitySchedule: DEFAULT_AVAILABILITY_SCHEDULE,
      availabilityScheduleManual: null,
      nativeAvailabilitySchedule: null,
      blockedDates: new Set<string>(),
      lastInboundAt: null,
      now: DEFAULT_NOW,
      ...overrides,
    })
  }

  async function callCron(method: 'GET' | 'POST' = 'GET') {
    const req = new NextRequest('http://localhost/api/cron', {
      method,
      headers: { Authorization: `Bearer ${TEST_CRON_SECRET}` },
    })
    const res = method === 'GET' ? await cronRoute.GET(req) : await cronRoute.POST(req)
    assert.equal(res.status, 200)
    return (await res.json()) as { processed: number; sent: number; failed: number }
  }

  async function callPauseAll(body: Record<string, unknown>, company = COMPANY_A) {
    authCompany = company
    const req = new NextRequest('http://localhost/api/v1/companies/demo-sac/pause-all', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return pauseAllRoute.POST(req, { params: Promise.resolve({ idOrSlug: company.slug }) })
  }

  async function readJobScheduledUtc(pg: TypedPg, jobId: number): Promise<{ status: string; scheduledUtc: string }> {
    const res = await pg.query<{ status: string; scheduled_utc: string }>(
      `
        SELECT
          status,
          to_char(scheduled_for, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS scheduled_utc
        FROM message_jobs
        WHERE id = $1::int
      `,
      [jobId],
    )
    assert.equal(res.rows.length, 1)
    return { status: res.rows[0].status, scheduledUtc: res.rows[0].scheduled_utc }
  }

  async function setJobScheduledUtc(pg: TypedPg, jobId: number, isoUtc: string): Promise<void> {
    await pg.query(
      `
        UPDATE message_jobs
        SET scheduled_for = ($1::timestamptz AT TIME ZONE 'UTC')
        WHERE id = $2::int
      `,
      [isoUtc, jobId],
    )
  }

  test('F10-E1: D3 regra sem janela envia à noite (22:00 Brasília) e no domingo mesmo com grade padrão da empresa', async () => {
    const { jobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F10-E1' },
      ruleOverrides: { sendWindow: null },
    })

    // Segunda 22:00 Brasília = 2026-12-08T01:00:00.000Z
    expectSend(
      await evaluateDefault(jobs[0], {
        availabilitySchedule: DEFAULT_AVAILABILITY_SCHEDULE,
        now: new Date('2026-12-08T01:00:00.000Z'),
      }),
    )

    // Domingo 10:00 Brasília = 2026-12-06T13:00:00.000Z
    expectSend(
      await evaluateDefault(jobs[0], {
        availabilitySchedule: DEFAULT_AVAILABILITY_SCHEDULE,
        now: new Date('2026-12-06T13:00:00.000Z'),
      }),
    )
  })

  test('F10-E2: D3 regra com janela seg a sex 09:00 às 18:00 adia segunda 22:00 para terça 09:00 sem cancelar', async () => {
    const { jobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F10-E2' },
      ruleOverrides: {
        sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
      },
    })

    const deferred = expectDefer(
      await evaluateDefault(jobs[0], {
        now: new Date('2026-12-08T01:00:00.000Z'), // segunda 22:00 Brasília
      }),
    )
    assert.equal(deferred.code, 'fora_da_janela')
    assert.equal(deferred.retryAt.toISOString(), '2026-12-08T12:00:00.000Z') // terça 09:00 Brasília

    const [jobRow] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, jobs[0].id))
    assert.equal(jobRow.status, 'pending')
  })

  test('F10-E3: D3 janela sem dias abertos e janela inválida no banco cancelam com fora_da_janela', async () => {
    const { jobs, ruleId } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F10-E3' },
    })

    // Janela sem nenhum dia aberto (dias: [])
    await harness.db
      .update(schema.automationRules)
      .set({ sendWindow: { dias: [], inicio: '09:00', fim: '18:00' } })
      .where(eq(schema.automationRules.id, ruleId))
    const emptyDays = expectCancel(await evaluateDefault(jobs[0]))
    assert.equal(emptyDays.code, 'fora_da_janela')

    // Janela inválida no banco (fim antes do início)
    await harness.db
      .update(schema.automationRules)
      .set({ sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '18:00', fim: '09:00' } })
      .where(eq(schema.automationRules.id, ruleId))
    const inverted = expectCancel(await evaluateDefault(jobs[0]))
    assert.equal(inverted.code, 'fora_da_janela')
  })

  test('F10-E4: D3 limite de 24h vale só para recuperação; compra_aprovada envia mesmo com cota cheia', async () => {
    // Envio anterior de recuperação do mesmo telefone há 1 hora
    const previous = await createEnrolledJobs({
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-F10-E4-PREV', productId: 'P-E4-0' },
      ruleOverrides: { triggerEvent: 'pix_gerado', maxPerContact24h: 1 },
    })
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: new Date(DEFAULT_NOW.getTime() - HOUR_MS) })
      .where(eq(schema.messageJobs.id, previous.jobs[0].id))

    // compra_aprovada com maxPerContact24h=1 -> envia na hora
    const approved = await createEnrolledJobs({
      leadOverrides: {
        phone: TEST_PHONE,
        eventType: 'compra_aprovada',
        transactionId: 'HP-F10-E4-APROV',
        productId: 'P-E4-1',
      },
      ruleOverrides: {
        triggerEvent: 'compra_aprovada',
        maxPerContact24h: 1,
        stopOn: { pagamento: false, reembolso: true, resposta: false },
        delays: [0, 60, 120],
      },
    })
    expectSend(await evaluateDefault(approved.jobs[0]))

    // boleto_gerado com maxPerContact24h=1 -> adiado por limite_24h
    const boleto = await createEnrolledJobs({
      leadOverrides: {
        phone: TEST_PHONE,
        transactionId: 'HP-F10-E4-BOL',
        productId: 'P-E4-2',
      },
      ruleOverrides: {
        triggerEvent: 'boleto_gerado',
        maxPerContact24h: 1,
      },
    })
    const deferred = expectDefer(await evaluateDefault(boleto.jobs[0]))
    assert.equal(deferred.code, 'limite_24h')
  })

  test('F10-E5: D3 limite só conta envios anteriores de recuperação (compra_aprovada enviada há 1h não consome cota)', async () => {
    // Envio anterior de compra_aprovada há 1 hora
    const prevApproved = await createEnrolledJobs({
      leadOverrides: {
        phone: TEST_PHONE,
        eventType: 'compra_aprovada',
        transactionId: 'HP-F10-E5-APROV',
        productId: 'P-E5-1',
      },
      ruleOverrides: {
        triggerEvent: 'compra_aprovada',
        maxPerContact24h: 1,
        stopOn: { pagamento: false, reembolso: true, resposta: false },
        delays: [0, 60, 120],
      },
    })
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: new Date(DEFAULT_NOW.getTime() - HOUR_MS) })
      .where(eq(schema.messageJobs.id, prevApproved.jobs[0].id))

    // Alvo: boleto_gerado com maxPerContact24h=1 -> envia porque compra_aprovada não conta
    const target = await createEnrolledJobs({
      leadOverrides: {
        phone: TEST_PHONE,
        transactionId: 'HP-F10-E5-TARGET',
        productId: 'P-E5-2',
      },
      ruleOverrides: {
        triggerEvent: 'boleto_gerado',
        maxPerContact24h: 1,
      },
    })
    expectSend(await evaluateDefault(target.jobs[0]))

    // Contraprova: envio anterior de boleto_gerado há 1 hora -> agora adia com limite_24h
    const prevBoleto = await createEnrolledJobs({
      leadOverrides: {
        phone: TEST_PHONE,
        transactionId: 'HP-F10-E5-PREV-BOL',
        productId: 'P-E5-3',
      },
      ruleOverrides: {
        triggerEvent: 'cartao_recusado',
        maxPerContact24h: 1,
      },
    })
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: new Date(DEFAULT_NOW.getTime() - HOUR_MS) })
      .where(eq(schema.messageJobs.id, prevBoleto.jobs[0].id))

    const deferred = expectDefer(await evaluateDefault(target.jobs[0]))
    assert.equal(deferred.code, 'limite_24h')
  })

  test('F10-E6: D3 borda exclusiva de 24h no portão de limite (24h exatas libera; 23h59 adia para envio + 24h)', async () => {
    const prevRecovery = await createEnrolledJobs({
      leadOverrides: {
        phone: TEST_PHONE,
        transactionId: 'HP-F10-E6-PREV',
        productId: 'P-E6-1',
      },
      ruleOverrides: {
        triggerEvent: 'pix_gerado',
        maxPerContact24h: 1,
      },
    })
    const target = await createEnrolledJobs({
      leadOverrides: {
        phone: TEST_PHONE,
        transactionId: 'HP-F10-E6-TARGET',
        productId: 'P-E6-2',
      },
      ruleOverrides: {
        triggerEvent: 'boleto_gerado',
        maxPerContact24h: 1,
      },
    })

    // Exatamente 24h antes de DEFAULT_NOW -> borda exclusiva, envia
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: new Date(DEFAULT_NOW.getTime() - DAY_MS) })
      .where(eq(schema.messageJobs.id, prevRecovery.jobs[0].id))
    expectSend(await evaluateDefault(target.jobs[0]))

    // 23h 59min antes de DEFAULT_NOW -> adia para sentAt + 24h
    const sent2359Ago = new Date(DEFAULT_NOW.getTime() - (DAY_MS - MINUTE_MS))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: sent2359Ago })
      .where(eq(schema.messageJobs.id, prevRecovery.jobs[0].id))
    const deferred = expectDefer(await evaluateDefault(target.jobs[0]))
    assert.equal(deferred.code, 'limite_24h')
    assert.equal(
      deferred.retryAt.toISOString(),
      new Date(sent2359Ago.getTime() + DAY_MS).toISOString(),
    )
  })

  test('F10-E7: D1 boleto espera 30 min e confere se pagou (sem compra, mesma tx, sem tx com 12 dígitos, outro produto e compra anterior)', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: 'text',
      triggerEvent: 'boleto_gerado',
      delays: [30, 1440, 4320],
    })

    // (a) Sem compra -> envia
    const caseA = await enrollIntoExistingRule({
      leadOverrides: { transactionId: 'HP-F10-E7-A', productId: 'PROD-E7-A' },
    })
    expectSend(await evaluateDefault(caseA.jobs[0]))

    // (b) compra_aprovada da mesma transação criada 20 min depois -> cancela com pagou e fecha inscrição + jobs seguintes
    const caseB = await enrollIntoExistingRule({
      leadOverrides: { transactionId: 'HP-F10-E7-B', productId: 'PROD-E7-B' },
    })
    await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-F10-E7-B',
      productId: 'PROD-E7-B',
      createdAt: new Date(TEST_T0.getTime() + 20 * MINUTE_MS),
    })
    const cancelB = expectCancel(await evaluateDefault(caseB.jobs[0]))
    assert.equal(cancelB.code, 'pagou')
    assert.equal(cancelB.stop, 'pagou')

    const [enrB] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, caseB.enrollmentId))
    assert.equal(enrB.status, 'interrompida')
    assert.equal(enrB.stopReason, 'pagou')

    const jobsB = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, caseB.enrollmentId))
    assert.equal(jobsB.length, 3)
    assert.ok(jobsB.every(j => j.status === 'cancelled'))

    // (c) compra_aprovada SEM transação, mesmo telefone sem o 9 (12 dígitos), mesmo produto e plataforma -> cancela pagou
    const caseC = await enrollIntoExistingRule({
      leadOverrides: { transactionId: 'HP-F10-E7-C', productId: 'PROD-E7-C' },
    })
    await insertLead({
      eventType: 'compra_aprovada',
      platform: 'hotmart',
      phone: '551199990001',
      transactionId: null,
      productId: 'PROD-E7-C',
      createdAt: new Date(TEST_T0.getTime() + 20 * MINUTE_MS),
    })
    const cancelC = expectCancel(await evaluateDefault(caseC.jobs[0]))
    assert.equal(cancelC.code, 'pagou')
    assert.equal(cancelC.stop, 'pagou')

    // (d) compra_aprovada de OUTRO produto do mesmo telefone -> envia (escopo produto)
    const caseD = await enrollIntoExistingRule({
      leadOverrides: { transactionId: 'HP-F10-E7-D', productId: 'PROD-E7-D' },
    })
    await insertLead({
      eventType: 'compra_aprovada',
      platform: 'hotmart',
      phone: TEST_PHONE,
      transactionId: 'HP-F10-E7-D-OUTRO',
      productId: 'PROD-E7-OUTRO',
      createdAt: new Date(TEST_T0.getTime() + 20 * MINUTE_MS),
    })
    expectSend(await evaluateDefault(caseD.jobs[0]))

    // (e) compra_aprovada ANTERIOR ao evento -> envia
    const caseE = await enrollIntoExistingRule({
      leadOverrides: { transactionId: 'HP-F10-E7-E', productId: 'PROD-E7-E' },
    })
    await insertLead({
      eventType: 'compra_aprovada',
      platform: 'hotmart',
      phone: TEST_PHONE,
      transactionId: 'HP-F10-E7-E-ANTIGA',
      productId: 'PROD-E7-E',
      createdAt: new Date(TEST_T0.getTime() - 10 * MINUTE_MS),
    })
    expectSend(await evaluateDefault(caseE.jobs[0]))
  })

  test('F10-E8: D1 stop_on.pagamento falso continua sem cancelar (paridade com DSP-10)', async () => {
    const { jobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F10-E8', productId: 'PROD-E8' },
      ruleOverrides: {
        triggerEvent: 'cartao_recusado',
        stopOn: { pagamento: false, reembolso: true, resposta: false },
      },
    })
    await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-F10-E8',
      productId: 'PROD-E8',
      createdAt: new Date(TEST_T0.getTime() + 20 * MINUTE_MS),
    })
    expectSend(await evaluateDefault(jobs[0]))
  })

  test('F10-E9: D2 inscrição bloqueada pela chave all (pausa_geral), liberada com só whatsapp ou all inativa', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, mode: 'text' })

    // Chave 'all' ativa -> ignorado com pausa_geral, 0 inscrições, 0 jobs e 1 auditoria
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'all',
      active: true,
      by: 'Teste',
      reason: 'pausa geral',
    })
    const leadPaused = await insertLead({ transactionId: 'HP-F10-E9-1' })
    const outPaused = await enrollMod.enrollFromPlatformEvent({
      company: COMPANY_A,
      platform: 'hotmart',
      lead: leadPaused,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.deepEqual(outPaused, { status: 'ignorado', reason: 'pausa_geral' })
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 0)
    assert.equal((await harness.db.select().from(schema.messageJobs)).length, 0)

    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_enroll_skipped'))
    assert.equal(audits.length, 1)
    assert.equal((audits[0].payload as Record<string, unknown>).reason, 'pausa_geral')

    // Só chave 'whatsapp' ativa (all desligada) -> inscreve normalmente
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'all',
      active: false,
      by: 'Teste',
    })
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'whatsapp',
      active: true,
      by: 'Teste',
    })
    const leadChannelOnly = await insertLead({ transactionId: 'HP-F10-E9-2' })
    const outChannel = await enrollMod.enrollFromPlatformEvent({
      company: COMPANY_A,
      platform: 'hotmart',
      lead: leadChannelOnly,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(outChannel.status, 'inscrito')

    // Chave 'all' inativa (e whatsapp inativa) -> inscreve normalmente
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'whatsapp',
      active: false,
      by: 'Teste',
    })
    const leadFree = await insertLead({ transactionId: 'HP-F10-E9-3' })
    const outFree = await enrollMod.enrollFromPlatformEvent({
      company: COMPANY_A,
      platform: 'hotmart',
      lead: leadFree,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(outFree.status, 'inscrito')
  })

  test('F10-E9b: D2 motor desligado retorna motor_desligado com ZERO consultas (nem company_pause_switches)', async () => {
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'all',
      active: true,
      by: 'Teste',
    })
    const lead = await insertLead({ transactionId: 'HP-F10-E9B' })

    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()

    const outcome = await enrollMod.enrollFromPlatformEvent({
      company: COMPANY_A,
      platform: 'hotmart',
      lead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.deepEqual(outcome, { status: 'ignorado', reason: 'motor_desligado' })
    assert.equal(harness.getDbCallCount(), 0)
    assert.equal(harness.getQueryCount(), 0)
    assert.equal(
      harness.getExecutedSql().some(q => q.includes('company_pause_switches')),
      false,
    )
  })

  test('F10-E9c: D2 paradas (pagamento) continuam cancelando inscrição existente durante a pausa geral', async () => {
    const { enrollmentId, lead } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F10-E9C', productId: 'PROD-E9C' },
    })

    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'all',
      active: true,
      by: 'Teste',
    })

    await enrollMod.runAutomationStopsForHotmart({
      company: COMPANY_A,
      hotmart: { event: 'PURCHASE_APPROVED', status: 'APPROVED', paymentType: 'BILLET' },
      phone: lead.phone,
      transactionId: lead.transactionId,
      productId: lead.productId,
      now: DEFAULT_NOW,
    })

    const [enr] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrollmentId))
    assert.equal(enr.status, 'interrompida')
    assert.equal(enr.stopReason, 'pagou')

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
    assert.ok(jobs.every(j => j.status === 'cancelled'))
  })

  test('F10-E10: D2 cron segura job automation_step intacto com pausa geral ativa e envia ao desligar a chave', async () => {
    const { jobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F10-E10' },
    })
    const beforePause = await readJobScheduledUtc(harness.pg, jobs[0].id)

    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'all',
      active: true,
      by: 'Teste',
    })

    setClock(DEFAULT_NOW)
    const pausedRun = await callCron('GET')
    assert.equal(pausedRun.sent, 0)
    assert.equal(harness.sentWhatsAppCalls.length, 0)

    const duringPause = await readJobScheduledUtc(harness.pg, jobs[0].id)
    assert.equal(duringPause.status, 'pending')
    assert.equal(duringPause.scheduledUtc, beforePause.scheduledUtc)

    // Desliga a chave -> próximo disparo do cron envia uma chamada
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'all',
      active: false,
      by: 'Teste',
    })
    const resumedRun = await callCron('GET')
    assert.equal(resumedRun.sent, 1)
    assert.equal(harness.sentWhatsAppCalls.length, 1)

    const afterResume = await readJobScheduledUtc(harness.pg, jobs[0].id)
    assert.equal(afterResume.status, 'sent')
  })

  test('F10-E9c: D2 pausa geral de OUTRA empresa não bloqueia a inscrição desta (isolamento por company_id)', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, mode: 'text' })
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_B.id,
      scope: 'all',
      active: true,
      by: 'Teste',
      reason: 'pausa geral da empresa B',
    })
    try {
      const lead = await insertLead({ transactionId: 'HP-F10-E9C-1' })
      const out = await enrollMod.enrollFromPlatformEvent({
        company: COMPANY_A,
        platform: 'hotmart',
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      })
      assert.equal(out.status, 'inscrito')
      assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
    } finally {
      await botPauseMod.setPauseSwitch({ companyId: COMPANY_B.id, scope: 'all', active: false, by: 'Teste' })
    }
  })

  test('F10-E10c: D2 pausa geral de OUTRA empresa não segura o job desta no cron (isolamento por company_id)', async () => {
    const { jobs } = await createEnrolledJobs({ leadOverrides: { transactionId: 'HP-F10-E10C' } })
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_B.id,
      scope: 'all',
      active: true,
      by: 'Teste',
    })
    try {
      setClock(DEFAULT_NOW)
      const run = await callCron('GET')
      assert.equal(run.sent, 1)
      assert.equal(harness.sentWhatsAppCalls.length, 1)
      assert.equal((await readJobScheduledUtc(harness.pg, jobs[0].id)).status, 'sent')
    } finally {
      await botPauseMod.setPauseSwitch({ companyId: COMPANY_B.id, scope: 'all', active: false, by: 'Teste' })
    }
  })

  test('F10-E10b: D2 legado intacto no cron com pausa geral ativa (sequência antiga sai; automation_step fica pendente)', async () => {
    // 1. Job do motor (deve ficar pendente)
    const { jobs: autoJobs } = await createEnrolledJobs({
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-F10-E10B-AUTO' },
    })

    // 2. Job de sequência antiga (job_type nulo, como no legado CRN-3; deve sair normalmente)
    const [seq] = await harness.db
      .insert(schema.recoverySequences)
      .values({ companyId: COMPANY_A.id, eventType: 'boleto', name: 'Seq Legada', isActive: true })
      .returning()
    const [seqMsg] = await harness.db
      .insert(schema.sequenceMessages)
      .values({
        sequenceId: seq.id,
        order: 1,
        delayMinutes: 0,
        messageType: 'text',
        content: 'Lembrete legado para {primeiro_nome}',
        isActive: true,
      })
      .returning()
    const legacyLead = await insertLead({
      phone: TEST_PHONE_ALT,
      transactionId: 'HP-F10-E10B-LEG',
      createdAt: new Date(TEST_T0.getTime() - MINUTE_MS),
    })
    const [legacyJob] = await harness.db
      .insert(schema.messageJobs)
      .values({
        leadId: legacyLead.id,
        messageId: seqMsg.id,
        messageOrder: 1,
        scheduledFor: new Date(DEFAULT_NOW.getTime() - 2 * MINUTE_MS),
        status: 'pending',
        checkBeforeSend: true,
      })
      .returning()

    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'all',
      active: true,
      by: 'Teste',
    })

    setClock(DEFAULT_NOW)
    const run = await callCron('GET')
    assert.equal(run.sent, 1)
    assert.equal(harness.sentWhatsAppCalls.length, 1)
    assert.equal(harness.sentWhatsAppCalls[0].phone, TEST_PHONE_ALT)

    const [legacyAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob.id))
    assert.equal(legacyAfter.status, 'sent')

    const [autoAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, autoJobs[0].id))
    assert.equal(autoAfter.status, 'pending')
  })

  test('F10-E11: D2 pausa do bot (lead.bot_paused e chave whatsapp) não pausa automação no despacho nem no cron', async () => {
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'whatsapp',
      active: true,
      by: 'Teste',
    })
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: 'text',
      triggerEvent: 'boleto_gerado',
    })

    // Lead pausado por humano
    const humanPaused = await enrollIntoExistingRule({
      leadOverrides: {
        phone: TEST_PHONE,
        transactionId: 'HP-F10-E11-HUM',
        botPaused: true,
        botPausedBy: 'humano',
      },
    })
    expectSend(await evaluateDefault(humanPaused.jobs[0]))

    // Lead pausado pela marcação automática de pausa geral do bot
    const autoPaused = await enrollIntoExistingRule({
      leadOverrides: {
        phone: TEST_PHONE_ALT,
        transactionId: 'HP-F10-E11-AUTO',
        botPaused: true,
        botPausedBy: 'auto (pausa geral ativa)',
      },
    })
    expectSend(await evaluateDefault(autoPaused.jobs[0]))

    // Cron com chave 'whatsapp' ativa (e 'all' inativa) envia os jobs de automação normalmente (mata M11)
    setClock(DEFAULT_NOW)
    const run = await callCron('GET')
    assert.equal(run.sent, 2)
    assert.equal(harness.sentWhatsAppCalls.length, 2)
  })

  test('F10-E12: D2 respreadOverdueAutomationJobsAfterUnpause espalha só atrasados >60 min da empresa, em ordem e idempotente', async () => {
    const now = new Date('2026-12-07T13:00:00.000Z')
    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_B.id}`)

    const enrA = await createEnrolledJobs({
      company: COMPANY_A,
      leadOverrides: { transactionId: 'HP-F10-E12-A' },
    })
    const enrB = await createEnrolledJobs({
      company: COMPANY_B,
      leadOverrides: { transactionId: 'HP-F10-E12-B' },
      ruleOverrides: { companyId: COMPANY_B.id },
    })

    // Remove os 3 jobs automáticos iniciais de enrA e enrB para montar exatamente os 7 cenários A..G
    await harness.db.delete(schema.messageJobs)

    const insertJob = async (values: typeof schema.messageJobs.$inferInsert, scheduledUtc: string) => {
      const [row] = await harness.db.insert(schema.messageJobs).values(values).returning()
      await setJobScheduledUtc(harness.pg, row.id, scheduledUtc)
      return row
    }

    // A: 12:45Z (atraso 15 min, dentro da tolerância de 60 min -> intacto)
    const jobA = await insertJob(
      {
        leadId: enrA.lead.id,
        scheduledFor: now,
        status: 'pending',
        jobType: AUTOMATION_JOB_TYPE,
        automationRuleId: enrA.ruleId,
        automationEnrollmentId: enrA.enrollmentId,
      },
      '2026-12-07T12:45:00.000Z',
    )
    // B: 09:00Z (atraso 4h -> 3o na fila: 13:04Z)
    const jobB = await insertJob(
      {
        leadId: enrA.lead.id,
        scheduledFor: now,
        status: 'pending',
        jobType: AUTOMATION_JOB_TYPE,
        automationRuleId: enrA.ruleId,
        automationEnrollmentId: enrA.enrollmentId,
      },
      '2026-12-07T09:00:00.000Z',
    )
    // C: 05:00Z (atraso 8h -> 2o na fila: 13:02Z)
    const jobC = await insertJob(
      {
        leadId: enrA.lead.id,
        scheduledFor: now,
        status: 'pending',
        jobType: AUTOMATION_JOB_TYPE,
        automationRuleId: enrA.ruleId,
        automationEnrollmentId: enrA.enrollmentId,
      },
      '2026-12-07T05:00:00.000Z',
    )
    // D: 2026-12-06T10:00Z (mais atrasado -> 1o na fila: 13:00Z)
    const jobD = await insertJob(
      {
        leadId: enrA.lead.id,
        scheduledFor: now,
        status: 'pending',
        jobType: AUTOMATION_JOB_TYPE,
        automationRuleId: enrA.ruleId,
        automationEnrollmentId: enrA.enrollmentId,
      },
      '2026-12-06T10:00:00.000Z',
    )
    // E: futuro 15:00Z (intacto)
    const jobE = await insertJob(
      {
        leadId: enrA.lead.id,
        scheduledFor: now,
        status: 'pending',
        jobType: AUTOMATION_JOB_TYPE,
        automationRuleId: enrA.ruleId,
        automationEnrollmentId: enrA.enrollmentId,
      },
      '2026-12-07T15:00:00.000Z',
    )
    // F: legado vencido há 3h (outro job_type, mesmo com vínculo à inscrição da empresa -> trava M12)
    const jobF = await insertJob(
      {
        leadId: enrA.lead.id,
        scheduledFor: now,
        status: 'pending',
        jobType: 'pix_followup_60m',
        automationEnrollmentId: enrA.enrollmentId,
      },
      '2026-12-07T10:00:00.000Z',
    )
    // G: automation_step vencido há 3h de OUTRA empresa (trava M13)
    const jobG = await insertJob(
      {
        leadId: enrB.lead.id,
        scheduledFor: now,
        status: 'pending',
        jobType: AUTOMATION_JOB_TYPE,
        automationRuleId: enrB.ruleId,
        automationEnrollmentId: enrB.enrollmentId,
      },
      '2026-12-07T10:00:00.000Z',
    )

    const first = await pauseMod.respreadOverdueAutomationJobsAfterUnpause({
      companyId: COMPANY_A.id,
      now,
    })
    assert.equal(first.rescheduled, 3)

    const stateA = await readJobScheduledUtc(harness.pg, jobA.id)
    const stateB = await readJobScheduledUtc(harness.pg, jobB.id)
    const stateC = await readJobScheduledUtc(harness.pg, jobC.id)
    const stateD = await readJobScheduledUtc(harness.pg, jobD.id)
    const stateE = await readJobScheduledUtc(harness.pg, jobE.id)
    const stateF = await readJobScheduledUtc(harness.pg, jobF.id)
    const stateG = await readJobScheduledUtc(harness.pg, jobG.id)

    assert.equal(stateD.scheduledUtc, '2026-12-07T13:00:00.000Z')
    assert.equal(stateC.scheduledUtc, '2026-12-07T13:02:00.000Z')
    assert.equal(stateB.scheduledUtc, '2026-12-07T13:04:00.000Z')
    assert.equal(stateA.scheduledUtc, '2026-12-07T12:45:00.000Z')
    assert.equal(stateE.scheduledUtc, '2026-12-07T15:00:00.000Z')
    assert.equal(stateF.scheduledUtc, '2026-12-07T10:00:00.000Z')
    assert.equal(stateG.scheduledUtc, '2026-12-07T10:00:00.000Z')

    for (const s of [stateA, stateB, stateC, stateD, stateE, stateF, stateG]) {
      assert.equal(s.status, 'pending')
    }

    // Segunda chamada é idempotente (0 reagendados)
    const second = await pauseMod.respreadOverdueAutomationJobsAfterUnpause({
      companyId: COMPANY_A.id,
      now,
    })
    assert.equal(second.rescheduled, 0)
  })

  test('F10-E13: D2 POST pause-all unpause reagenda job atrasado; pause não mexe em job nenhum', async () => {
    const { jobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F10-E13' },
    })
    await setJobScheduledUtc(harness.pg, jobs[0].id, '2026-12-07T09:00:00.000Z')

    setClock(TEST_T0) // 2026-12-07T13:00:00.000Z

    const pauseRes = await callPauseAll({ action: 'pause', confirm: true, reason: 'teste' })
    assert.equal(pauseRes.status, 200)
    const pauseJson = (await pauseRes.json()) as { ok: boolean; switchActive: boolean }
    assert.equal(pauseJson.ok, true)
    assert.equal(pauseJson.switchActive, true)
    assert.equal(
      (await readJobScheduledUtc(harness.pg, jobs[0].id)).scheduledUtc,
      '2026-12-07T09:00:00.000Z',
    )

    const unpauseRes = await callPauseAll({ action: 'unpause' })
    assert.equal(unpauseRes.status, 200)
    const unpauseJson = (await unpauseRes.json()) as { ok: boolean; switchActive: boolean }
    assert.equal(unpauseJson.ok, true)
    assert.equal(unpauseJson.switchActive, false)

    assert.equal(
      (await readJobScheduledUtc(harness.pg, jobs[0].id)).scheduledUtc,
      '2026-12-07T13:00:00.000Z',
    )
    const unpauseActivity = activities.find(a => a.action === 'unpause_all')
    assert.equal(unpauseActivity?.details?.automationsRespread, 1)
  })

  test('F10-E14: D2 falha no reagendamento não derruba o Reativar tudo e desliga a chave', async () => {
    const { jobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F10-E14' },
    })
    await setJobScheduledUtc(harness.pg, jobs[0].id, '2026-12-07T09:00:00.000Z')
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'all',
      active: true,
      by: 'Teste',
    })

    setClock(TEST_T0)

    const originalQuery = harness.pg.query
    let faultTriggered = false
    ;(harness.pg as unknown as { query: TypedPg['query'] }).query = (async (
      sqlText: string,
      params?: unknown[],
    ) => {
      if (String(sqlText).includes('WITH overdue AS')) {
        faultTriggered = true
        throw new Error('falha simulada no reagendamento')
      }
      return originalQuery(sqlText, params)
    }) as TypedPg['query']

    try {
      const res = await callPauseAll({ action: 'unpause' })
      assert.equal(res.status, 200)
      const json = (await res.json()) as { ok: boolean; switchActive: boolean }
      assert.equal(json.ok, true)
      assert.equal(json.switchActive, false)
    } finally {
      ;(harness.pg as unknown as { query: TypedPg['query'] }).query = originalQuery
    }

    assert.equal(faultTriggered, true, 'a falha simulada no reagendamento precisa ter sido acionada')
    assert.equal(await pauseMod.isAutomationPausedForCompany(COMPANY_A.id), false)
    const unpauseActivity = activities.find(a => a.action === 'unpause_all')
    assert.equal(unpauseActivity?.details?.automationsRespread, 0)
  })

  test('F10-E15: D3 pontas do portão 1 (motor desligado cancela motor_desligado sem consulta de pausa)', async () => {
    const { jobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F10-E15' },
    })
    await botPauseMod.setPauseSwitch({
      companyId: COMPANY_A.id,
      scope: 'all',
      active: true,
      by: 'Teste',
    })

    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()

    const decision = expectCancel(await evaluateDefault(jobs[0]))
    assert.equal(decision.code, 'motor_desligado')
    assert.equal(harness.getDbCallCount(), 0)
    assert.equal(harness.getQueryCount(), 0)
    assert.equal(
      harness.getExecutedSql().some(q => q.includes('company_pause_switches')),
      false,
    )
  })
})
