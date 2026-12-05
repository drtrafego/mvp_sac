// Testes de motor em PGlite da Fatia 12: fluxo em grafo (só o primeiro bloco nasce na inscrição, o seguinte nasce na decisão, Sim/Não,
// perguntas, idempotência do avanço, reconciliador, motor desligado). Mesmo molde de scripts/automations-fatia11-engine.test.ts.
// Rodar: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/automations-fatia12-engine.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { asc, eq } from 'drizzle-orm'
import { DEFAULT_AVAILABILITY_SCHEDULE } from '../src/lib/agenda-schedule'
import * as schema from '../src/lib/db/schema'
import { AUTOMATION_JOB_TYPE } from '../src/lib/automations/constants'
import { GATILHO_KEY, edgeId, type Graph, type GraphNode, type HandleId } from '../src/lib/automations/flow-graph'
import type { AutomationTrigger } from '../src/lib/automations/schemas'
import {
  TEST_CRON_SECRET,
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_PHONE_ALT,
  TEST_STEP_KEYS,
  TEST_T0,
  createAutomationEngineHarness,
  readMigrationSql,
  seedBoletoRuleFixture,
  type TypedPg,
} from './automations-engine-harness'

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
type HistoryRepoModule = typeof import('../src/lib/automations/history-repository')
type AutomationJobDecision = import('../src/lib/automations/dispatch').AutomationJobDecision
type JobRow = typeof schema.messageJobs.$inferSelect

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

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }

// Segunda 2026-12-07 10:31 Brasília (31 minutos depois de TEST_T0 = 10:00 Brasília).
const DEFAULT_NOW = new Date(TEST_T0.getTime() + 31 * MINUTE_MS)
const NO_PAY_STOP = { pagamento: false, reembolso: true, resposta: false }
const VERIFY_LAYOUT: Array<'message' | 'verify'> = ['verify', 'message', 'message']

function expectAction<K extends AutomationJobDecision['action']>(
  decision: AutomationJobDecision,
  action: K,
): Extract<AutomationJobDecision, { action: K }> {
  assert.equal(
    decision.action,
    action,
    `esperado ${action}, recebido ${decision.action}${'code' in decision ? ` (${decision.code}: ${decision.reason})` : ''}`,
  )
  return decision as Extract<AutomationJobDecision, { action: K }>
}

describe('Fatia 12: motor do grafo em PGlite (F12-E1 a F12-E12)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let dispatchMod: DispatchModule
  let enrollMod: EnrollModule
  let pauseMod: PauseModule
  let botPauseMod: BotPauseModule
  let cronRoute: CronRouteModule
  let pauseAllRoute: PauseAllRouteModule
  let historyRepo: HistoryRepoModule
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
            context: { company: authCompany, agentName: 'Agente Teste', agentId: 'agente-teste' },
          }),
          logAgentActivity: async (entry: LoggedActivity) => {
            activities.push(entry)
          },
        },
      }),
      mockModule('@/lib/central-bot-pause', {
        namedExports: { propagateCentralBotPause: async () => ({ skipped: true, ok: true }) },
      }),
    ]

    dispatchMod = await import('../src/lib/automations/dispatch')
    enrollMod = await import('../src/lib/automations/enroll')
    pauseMod = await import('../src/lib/automations/pause')
    botPauseMod = await import('../src/lib/bot-pause')
    cronRoute = await import('../src/app/api/cron/route')
    pauseAllRoute = await import('../src/app/api/v1/companies/[idOrSlug]/pause-all/route')
    historyRepo = await import('../src/lib/automations/history-repository')
  })

  after(async () => {
    mock.timers.reset()
    for (const handle of extraMocks.reverse()) handle.restore()
    serverOnlyMock.restore()
    assert.equal(harness.fetchMock.mock.callCount(), 0, 'nenhuma chamada externa de rede é permitida em todo o arquivo')
    await harness.close()
  })

  function setClock(date: Date) {
    mock.timers.reset()
    mock.timers.enable({ apis: ['Date'], now: date.getTime() })
  }

  function resetDefaultWhatsAppMock() {
    wamidSeq = 0
    harness.setSendWhatsAppHandler(async () => `wamid.f11.${++wamidSeq}`)
  }

  beforeEach(async () => {
    mock.timers.reset()
    await harness.pg.exec(`
      TRUNCATE
        message_jobs, automation_enrollments, automation_steps, automation_rules, company_pause_switches,
        meta_message_templates, checkout_products, agenda_blocked_dates, native_availability_schedules,
        mass_dispatch_phone_cooldowns, mass_dispatch_batches, sequence_messages, recovery_sequences,
        sac_audit_events, whatsapp_messages, lead_tags, recovery_leads, settings, companies
      RESTART IDENTITY CASCADE
    `)
    await harness.db.insert(schema.companies).values([COMPANY_A, COMPANY_B])
    await harness.db.insert(schema.settings).values([
      { companyId: COMPANY_A.id, whatsappProvider: 'uazapi', metaPhoneNumberId: 'meta-phone-a' },
      { companyId: COMPANY_B.id, whatsappProvider: 'uazapi', metaPhoneNumberId: 'meta-phone-b' },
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
    const stuck = await harness.pg.query<{ id: number }>(`SELECT id FROM message_jobs WHERE status = 'processing'`)
    assert.equal(stuck.rows.length, 0, `nenhum job pode permanecer em processing após o teste: ${JSON.stringify(stuck.rows)}`)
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
        transactionId: 'HP-F11-DEFAULT',
        paymentType: 'boleto',
        installments: 1,
        boletoUrl: 'https://exemplo/boleto',
        boletoCode: '23793.38128 60000.000003',
        pixCode: '00020126580014BR.GOV.BCB.PIX0136exemplo-pix',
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
    now?: Date
    leadOverrides?: Partial<typeof schema.recoveryLeads.$inferInsert>
  } = {}) {
    const company = options.company ?? COMPANY_A
    const lead = await insertLead({ companyId: company.id, ...options.leadOverrides })
    const outcome = await enrollMod.enrollFromPlatformEvent({
      company,
      platform: 'hotmart',
      lead,
      trigger: options.trigger ?? 'boleto_gerado',
      legacySequenceMatched: false,
      now: options.now ?? new Date(TEST_T0.getTime() + 10_000),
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
    leadOverrides?: Partial<typeof schema.recoveryLeads.$inferInsert>
    ruleOverrides?: Partial<Parameters<typeof seedBoletoRuleFixture>[1]>
  } = {}) {
    const company = options.company ?? COMPANY_A
    const { ruleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: company.id,
      mode: 'text',
      ...options.ruleOverrides,
    })
    const trigger = (options.ruleOverrides?.triggerEvent as AutomationTrigger) ?? 'boleto_gerado'
    const enrolled = await enrollIntoExistingRule({ company, trigger, leadOverrides: options.leadOverrides })
    return { ...enrolled, ruleId }
  }

  async function evaluateDefault(job: JobRow, overrides: Partial<Parameters<DispatchModule['evaluateAutomationJob']>[0]> = {}) {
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

  async function callCron() {
    const req = new NextRequest('http://localhost/api/cron', {
      method: 'GET',
      headers: { Authorization: `Bearer ${TEST_CRON_SECRET}` },
    })
    const res = await cronRoute.GET(req)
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

  async function readJob(jobId: number) {
    const res = await harness.pg.query<{ status: string; error: string | null; scheduled_utc: string }>(
      `SELECT status, error, to_char(scheduled_for, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS scheduled_utc FROM message_jobs WHERE id = $1::int`,
      [jobId],
    )
    return res.rows[0] ?? null
  }

  async function setJobScheduledUtc(jobId: number, isoUtc: string) {
    await harness.pg.query(
      `UPDATE message_jobs SET scheduled_for = ($1::timestamptz AT TIME ZONE 'UTC') WHERE id = $2::int`,
      [isoUtc, jobId],
    )
  }

  async function readEnrollment(id: number) {
    const [row] = await harness.db.select().from(schema.automationEnrollments).where(eq(schema.automationEnrollments.id, id))
    return row
  }

  async function markProcessing(jobId: number) {
    await harness.db.update(schema.messageJobs).set({ status: 'processing' }).where(eq(schema.messageJobs.id, jobId))
  }


  const K = TEST_STEP_KEYS
  const W1 = '66666666-6666-4666-8666-666666666666'
  const W2 = '77777777-7777-4777-8777-777777777777'
  const Q1 = '88888888-8888-4888-8888-888888888888'
  const liga = (de: string, saida: HandleId, para: string) => ({ id: edgeId(de, saida), de, saida, para })
  const bloco = (chave: string, tipo: GraphNode['tipo'], extra: Partial<GraphNode> = {}): GraphNode => ({ chave, tipo, x: 0, y: 0, ...extra })

  /** Boleto do Gastão: espera 30 min, verifica compra; Não: mensagem 1, espera 1 dia, mensagem 2. Sim: encerra. */
  function boletoGraph(): Graph {
    return {
      v: 2,
      nos: [
        bloco(GATILHO_KEY, 'gatilho'),
        bloco(W1, 'espera', { minutos: 30, unidade: 'min' }),
        bloco(K[0], 'verificar_compra'),
        bloco(K[1], 'mensagem'),
        bloco(W2, 'espera', { minutos: 1440, unidade: 'd' }),
        bloco(K[2], 'mensagem'),
      ],
      arestas: [
        liga(GATILHO_KEY, 'saida', W1),
        liga(W1, 'saida', K[0]),
        liga(K[0], 'nao', K[1]),
        liga(K[1], 'saida', W2),
        liga(W2, 'saida', K[2]),
      ],
    }
  }

  async function seedGraphRule(grafo: Graph = boletoGraph(), layout: Array<'message' | 'verify'> = ['verify', 'message', 'message']) {
    const { ruleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: 'text',
      layout,
      delays: [30, 30, 1470],
      stopOn: NO_PAY_STOP,
    })
    await harness.pg.query(`UPDATE automation_rules SET flow_schema_version = 2, flow_graph = $1::jsonb WHERE id = $2::int`, [
      JSON.stringify(grafo),
      ruleId,
    ])
    return ruleId
  }

  async function jobsOf(enrollmentId: number) {
    return harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
  }

  async function inscrever(overrides: Partial<typeof schema.recoveryLeads.$inferInsert> = {}) {
    const lead = await insertLead(overrides)
    const outcome = await enrollMod.enrollFromPlatformEvent({
      company: COMPANY_A,
      platform: 'hotmart',
      lead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(outcome.status, 'inscrito', JSON.stringify(outcome))
    if (outcome.status !== 'inscrito') throw new Error('inscrição falhou')
    return { lead, enrollmentId: outcome.enrollmentId, ruleId: outcome.ruleId, jobs: await jobsOf(outcome.enrollmentId) }
  }

  async function decidirEAplicar(job: JobRow, now = DEFAULT_NOW) {
    const decision = await evaluateDefault(job, { now })
    await markProcessing(job.id)
    await dispatchMod.applyAutomationDecision(
      { id: job.id, leadId: job.leadId, automationEnrollmentId: job.automationEnrollmentId, automationRuleId: job.automationRuleId },
      decision as Exclude<AutomationJobDecision, { action: 'send' }>,
      now,
      COMPANY_A.id,
    )
    return decision
  }

  test('F12-E1: na inscrição só o primeiro bloco vira envio (a verificação, 30 min depois do evento); o resto nasce na decisão', async () => {
    await seedGraphRule()
    const { jobs } = await inscrever({ transactionId: 'HP-F12-E1', productId: 'P-E1' })
    assert.equal(jobs.length, 1)
    const snap = jobs[0].messageSnapshot as Record<string, unknown>
    assert.equal(snap.messageType, 'verify')
    assert.equal(snap.graph, true)
    assert.equal((await readJob(jobs[0].id))?.scheduled_utc, new Date(TEST_T0.getTime() + 30 * MINUTE_MS).toISOString())
    const [linha] = (await harness.pg.query<{ k: string | null }>(`SELECT automation_node_key AS k FROM message_jobs WHERE id = $1::int`, [jobs[0].id])).rows
    assert.equal(linha.k, K[0])
  })

  test('F12-E2: quem NÃO comprou segue pela saída Não: a verificação vira checked e a mensagem 1 nasce na hora da decisão', async () => {
    await seedGraphRule()
    const { jobs, enrollmentId } = await inscrever({ transactionId: 'HP-F12-E2', productId: 'P-E2' })
    const decisao = await decidirEAplicar(jobs[0])
    assert.equal(decisao.action, 'decided')
    const todos = await jobsOf(enrollmentId)
    assert.equal(todos.length, 2)
    assert.equal((await readJob(todos[0].id))?.status, 'checked')
    assert.equal(todos[1].status, 'pending')
    assert.equal((await readJob(todos[1].id))?.scheduled_utc, DEFAULT_NOW.toISOString(), 'sem espera entre a verificação e a mensagem: nasce agora, nunca no passado')
    assert.equal((await readEnrollment(enrollmentId)).status, 'ativa')
    const branch = await harness.pg.query<{ b: string | null }>(`SELECT automation_branch AS b FROM message_jobs WHERE id = $1::int`, [todos[0].id])
    assert.equal(branch.rows[0].b, 'nao')
  })

  test('F12-E3: quem JÁ COMPROU segue pela saída Sim (vazia): nada é cancelado, nada novo nasce e a inscrição conclui', async () => {
    await seedGraphRule()
    const { jobs, enrollmentId } = await inscrever({ transactionId: 'HP-F12-E3', productId: 'P-E3' })
    await insertLead({ eventType: 'compra_aprovada', transactionId: 'HP-F12-E3', productId: 'P-E3', createdAt: new Date(TEST_T0.getTime() + 20 * MINUTE_MS) })
    const decisao = await decidirEAplicar(jobs[0])
    assert.equal(decisao.action, 'decided')
    assert.equal((decisao as { ramo: string }).ramo, 'sim')
    const todos = await jobsOf(enrollmentId)
    assert.equal(todos.length, 1)
    assert.equal(todos[0].status, 'checked')
    assert.equal((await readEnrollment(enrollmentId)).status, 'concluida')
  })

  test('F12-E4: o avanço é idempotente: repetir o mesmo avanço (cron, reentrada) nunca duplica o bloco seguinte', async () => {
    await seedGraphRule()
    const { jobs, enrollmentId, ruleId, lead } = await inscrever({ transactionId: 'HP-F12-E4', productId: 'P-E4' })
    await decidirEAplicar(jobs[0])
    const { advanceGraphAfterDecision } = await import('../src/lib/automations/graph-engine')
    for (let i = 0; i < 3; i++) {
      const repetido = await advanceGraphAfterDecision({
        companyId: COMPANY_A.id,
        enrollmentId,
        ruleId,
        leadId: lead.id,
        jobId: jobs[0].id,
        nodeKey: K[0],
        ramo: 'nao',
        modo: 'retomada',
        now: new Date(DEFAULT_NOW.getTime() + i * MINUTE_MS),
      })
      assert.equal(repetido.criados, 0)
    }
    assert.equal((await jobsOf(enrollmentId)).length, 2)
    // o índice único existe de verdade (a garantia não depende só do código)
    const indice = await harness.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'message_jobs_automation_node_unique'`)
    assert.equal(indice.rows[0].n, 1)
  })

  test('F12-E5: depois da mensagem 1 enviada o avanço cria a mensagem 2 com a espera contada A PARTIR DA DECISÃO; no fim a inscrição conclui', async () => {
    await seedGraphRule()
    const { jobs, enrollmentId, ruleId, lead } = await inscrever({ transactionId: 'HP-F12-E5', productId: 'P-E5' })
    await decidirEAplicar(jobs[0])
    const [, msg1] = await jobsOf(enrollmentId)
    const enviadoEm = new Date(DEFAULT_NOW.getTime() + 2 * HOUR_MS)
    await harness.db.update(schema.messageJobs).set({ status: 'sent', sentAt: enviadoEm }).where(eq(schema.messageJobs.id, msg1.id))
    const { advanceGraphAfterDecision } = await import('../src/lib/automations/graph-engine')
    const passo = await advanceGraphAfterDecision({
      companyId: COMPANY_A.id, enrollmentId, ruleId, leadId: lead.id, jobId: msg1.id, nodeKey: K[1], ramo: 'saida', modo: 'envio', now: enviadoEm,
    })
    assert.equal(passo.criados, 1)
    const [, , msg2] = await jobsOf(enrollmentId)
    assert.equal((await readJob(msg2.id))?.scheduled_utc, new Date(enviadoEm.getTime() + 1440 * MINUTE_MS).toISOString())
    await harness.db.update(schema.messageJobs).set({ status: 'sent', sentAt: enviadoEm }).where(eq(schema.messageJobs.id, msg2.id))
    const fim = await advanceGraphAfterDecision({
      companyId: COMPANY_A.id, enrollmentId, ruleId, leadId: lead.id, jobId: msg2.id, nodeKey: K[2], ramo: 'saida', modo: 'envio', now: enviadoEm,
    })
    assert.equal(fim.encerradas, 1)
    assert.equal((await readEnrollment(enrollmentId)).status, 'concluida')
  })

  test('F12-E6: reconciliador: processo que morreu depois de enviar é refeito UMA vez, depois do intervalo de segurança; dentro dele nada muda', async () => {
    await seedGraphRule()
    const { jobs, enrollmentId } = await inscrever({ transactionId: 'HP-F12-E6', productId: 'P-E6' })
    await decidirEAplicar(jobs[0])
    const [, msg1] = await jobsOf(enrollmentId)
    const enviadoEm = new Date(DEFAULT_NOW.getTime() + HOUR_MS)
    await harness.db.update(schema.messageJobs).set({ status: 'sent', sentAt: enviadoEm }).where(eq(schema.messageJobs.id, msg1.id))
    const { reconcileGraphEnrollments } = await import('../src/lib/automations/graph-engine')
    const env = { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_A.id) }
    const cedo = await reconcileGraphEnrollments({ now: new Date(enviadoEm.getTime() + MINUTE_MS), env, finalize: enrollMod.finalizeEnrollmentIfDone })
    assert.equal(cedo.examinadas, 0, 'dentro dos 3 minutos o cron vivo ainda pode estar avançando')
    const tarde = await reconcileGraphEnrollments({ now: new Date(enviadoEm.getTime() + 5 * MINUTE_MS), env, finalize: enrollMod.finalizeEnrollmentIfDone })
    assert.equal(tarde.avancadas, 1)
    assert.equal((await jobsOf(enrollmentId)).length, 3)
    const denovo = await reconcileGraphEnrollments({ now: new Date(enviadoEm.getTime() + 6 * MINUTE_MS), env, finalize: enrollMod.finalizeEnrollmentIfDone })
    assert.equal(denovo.examinadas, 0)
    assert.equal((await jobsOf(enrollmentId)).length, 3)
  })

  test('F12-E7: mensagem que falhou ou foi cancelada encerra o caminho: o reconciliador fecha a inscrição e não cria nada', async () => {
    await seedGraphRule()
    const { jobs, enrollmentId } = await inscrever({ transactionId: 'HP-F12-E7', productId: 'P-E7' })
    await decidirEAplicar(jobs[0])
    const [, msg1] = await jobsOf(enrollmentId)
    await harness.db.update(schema.messageJobs).set({ status: 'failed', error: 'falha_teste' }).where(eq(schema.messageJobs.id, msg1.id))
    const { reconcileGraphEnrollments } = await import('../src/lib/automations/graph-engine')
    await reconcileGraphEnrollments({
      now: new Date(DEFAULT_NOW.getTime() + 2 * HOUR_MS),
      env: { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_A.id) },
      finalize: enrollMod.finalizeEnrollmentIfDone,
    })
    assert.equal((await jobsOf(enrollmentId)).length, 2)
    assert.notEqual((await readEnrollment(enrollmentId)).status, 'ativa')
  })

  test('F12-E8: pergunta "respondeu?": com mensagem recebida depois do evento segue o Sim; sem ela, o Não; nada é enviado nem conta no limite', async () => {
    const grafo: Graph = {
      v: 2,
      nos: [bloco(GATILHO_KEY, 'gatilho'), bloco(K[0], 'mensagem'), bloco(W1, 'espera', { minutos: 10, unidade: 'min' }), bloco(Q1, 'condicao', { condicao: { tipo: 'respondeu', tag: null } }), bloco(K[1], 'mensagem'), bloco(K[2], 'mensagem')],
      arestas: [liga(GATILHO_KEY, 'saida', K[0]), liga(K[0], 'saida', W1), liga(W1, 'saida', Q1), liga(Q1, 'sim', K[1]), liga(Q1, 'nao', K[2])],
    }
    const ruleId = await seedGraphRule(grafo, ['message', 'message', 'message'])
    await harness.pg.query(
      `INSERT INTO automation_steps (company_id, rule_id, step_key, position, delay_minutes, message_type, template_variables_map, content, is_active)
       VALUES ($1, $2, $3::uuid, 4, 10, 'condition', '{}'::jsonb, $4, true)`,
      [COMPANY_A.id, ruleId, Q1, JSON.stringify({ tipo: 'respondeu', tag: null })],
    )
    const { advanceGraphAfterDecision } = await import('../src/lib/automations/graph-engine')
    const casos: Array<{ transactionId: string; phone: string; respondeu: boolean }> = [
      { transactionId: 'HP-F12-E8-A', phone: TEST_PHONE, respondeu: true },
      { transactionId: 'HP-F12-E8-B', phone: TEST_PHONE_ALT, respondeu: false },
    ]
    for (const caso of casos) {
      const { jobs, enrollmentId, lead } = await inscrever({ transactionId: caso.transactionId, productId: `P-${caso.transactionId}`, phone: caso.phone })
      const enviadoEm = new Date(TEST_T0.getTime() + 40 * MINUTE_MS)
      await harness.db.update(schema.messageJobs).set({ status: 'sent', sentAt: enviadoEm }).where(eq(schema.messageJobs.id, jobs[0].id))
      const passo = await advanceGraphAfterDecision({ companyId: COMPANY_A.id, enrollmentId, ruleId, leadId: lead.id, jobId: jobs[0].id, nodeKey: K[0], ramo: 'saida', modo: 'envio', now: enviadoEm })
      assert.equal(passo.proximo, Q1)
      if (caso.respondeu) {
        await harness.db.insert(schema.whatsappMessages).values({ companyId: COMPANY_A.id, leadId: lead.id, phone: caso.phone, direction: 'inbound', content: 'oi', createdAt: new Date(enviadoEm.getTime() + MINUTE_MS) })
      }
      const [, pergunta] = await jobsOf(enrollmentId)
      const snap = pergunta.messageSnapshot as Record<string, unknown>
      assert.equal(snap.messageType, 'condition')
      const quando = new Date(enviadoEm.getTime() + 11 * MINUTE_MS)
      const decisao = await decidirEAplicar(pergunta, quando)
      assert.equal(decisao.action, 'decided')
      assert.equal((decisao as { ramo: string }).ramo, caso.respondeu ? 'sim' : 'nao')
      const todos = await jobsOf(enrollmentId)
      assert.equal(todos.length, 3)
      assert.equal(((todos[2].messageSnapshot as Record<string, unknown>).stepKey), caso.respondeu ? K[1] : K[2])
    }
    assert.equal(harness.sentWhatsAppCalls.length, 0, 'decidir uma pergunta nunca envia nada')
  })

  test('F12-E9: pergunta "tem a tag?" compara sem diferenciar maiúscula e minúscula e só olha a pessoa da inscrição', async () => {
    const { evaluateGraphCondition } = await import('../src/lib/automations/graph-engine')
    const dono = await insertLead({ transactionId: 'HP-F12-E9-A' })
    const outro = await insertLead({ transactionId: 'HP-F12-E9-B', phone: TEST_PHONE_ALT, email: 'outra.pessoa@exemplo.com' })
    await harness.db.insert(schema.leadTags).values({ leadId: dono.id, tag: 'cliente' })
    const base = { companyId: COMPANY_A.id, eventIso: TEST_T0.toISOString() }
    const daPessoa = { ...base, phoneVariants: [TEST_PHONE] }
    assert.equal(await evaluateGraphCondition({ ...daPessoa, leadId: dono.id, condicao: { tipo: 'tem_tag', tag: '  Cliente ' } }), 'sim')
    assert.equal(await evaluateGraphCondition({ ...base, phoneVariants: [TEST_PHONE_ALT], leadId: outro.id, condicao: { tipo: 'tem_tag', tag: 'cliente' } }), 'nao')
    assert.equal(await evaluateGraphCondition({ ...daPessoa, leadId: dono.id, condicao: { tipo: 'tem_tag', tag: '' } }), 'nao')
  })

  test('F12-E13: "tem a tag?" olha o GRUPO DA PESSOA (mesmo telefone ou e-mail, mesma empresa), sem acento e sem maiúscula, e nunca outra empresa', async () => {
    const { evaluateGraphCondition } = await import('../src/lib/automations/graph-engine')
    const inscrito = await insertLead({ transactionId: 'HP-F12-E13-A' })
    // outro cadastro da MESMA pessoa: mesmo telefone escrito com máscara, e-mail diferente. A tag mora nele.
    const mesmoTelefone = await insertLead({ transactionId: 'HP-F12-E13-B', phone: '+55 (11) 99999-0001', email: 'telefone.igual@exemplo.com' })
    // outro cadastro da mesma pessoa pelo e-mail (telefone diferente)
    const mesmoEmail = await insertLead({ transactionId: 'HP-F12-E13-C', phone: '5511988887777', email: 'MARIA.SILVA@exemplo.com' })
    // OUTRA pessoa da mesma empresa
    const estranho = await insertLead({ transactionId: 'HP-F12-E13-D', phone: '5511977776666', email: 'estranho@exemplo.com' })
    // mesma pessoa (mesmo telefone e e-mail) em OUTRA empresa
    const outraEmpresa = await insertLead({ companyId: COMPANY_B.id, transactionId: 'HP-F12-E13-E', phone: TEST_PHONE, email: TEST_LEAD_EMAIL })
    await harness.db.insert(schema.leadTags).values([
      { leadId: mesmoTelefone.id, tag: 'promoção' },
      { leadId: mesmoEmail.id, tag: 'lista vip' },
      { leadId: estranho.id, tag: 'so do estranho' },
      { leadId: outraEmpresa.id, tag: 'so da empresa b' },
    ])
    const quer = (tag: string) =>
      evaluateGraphCondition({
        companyId: COMPANY_A.id,
        leadId: inscrito.id,
        phoneVariants: [TEST_PHONE],
        eventIso: TEST_T0.toISOString(),
        condicao: { tipo: 'tem_tag', tag },
      })
    assert.equal(await quer('promoção'), 'sim', 'a tag está em OUTRO lead do mesmo telefone')
    assert.equal(await quer('Promocao'), 'sim', 'sem acento e sem maiúscula valem igual (mesma dobra do opt-out)')
    assert.equal(await quer('  PROMOÇÃO. '), 'sim', 'espaço e pontuação no fim não contam')
    assert.equal(await quer('Lista  VIP'), 'sim', 'espaço repetido vira um; a tag está em outro lead do mesmo e-mail')
    assert.equal(await quer('so do estranho'), 'nao', 'tag de outra pessoa da mesma empresa não vale')
    assert.equal(await quer('so da empresa b'), 'nao', 'tag de OUTRA EMPRESA nunca vale, mesmo com o mesmo telefone e e-mail')
    assert.equal(await quer('nao existe'), 'nao')
  })

  test('F12-E14: opt-out no grupo da pessoa (outro cadastro com o mesmo telefone) cancela o bloco de mensagem do grafo ANTES de enviar', async () => {
    const grafo: Graph = {
      v: 2,
      nos: [bloco(GATILHO_KEY, 'gatilho'), bloco(K[0], 'mensagem'), bloco(K[1], 'mensagem')],
      arestas: [liga(GATILHO_KEY, 'saida', K[0]), liga(K[0], 'saida', K[1])],
    }
    const ruleId = await seedGraphRule(grafo, ['message', 'message', 'message'])
    const { jobs, enrollmentId, lead } = await inscrever({ transactionId: 'HP-F12-E14', productId: 'P-E14' })
    const enviadoEm = new Date(TEST_T0.getTime() + 40 * MINUTE_MS)
    await harness.db.update(schema.messageJobs).set({ status: 'sent', sentAt: enviadoEm }).where(eq(schema.messageJobs.id, jobs[0].id))
    const { advanceGraphAfterDecision } = await import('../src/lib/automations/graph-engine')
    const passo = await advanceGraphAfterDecision({ companyId: COMPANY_A.id, enrollmentId, ruleId, leadId: lead.id, jobId: jobs[0].id, nodeKey: K[0], ramo: 'saida', modo: 'envio', now: enviadoEm })
    assert.equal(passo.criados, 1)
    const [, segunda] = await jobsOf(enrollmentId)
    // controle: sem opt-out a trava de opt-out não age
    const antes = await evaluateDefault(segunda, { now: new Date(enviadoEm.getTime() + 2 * HOUR_MS) })
    assert.notEqual((antes as { code?: string }).code, 'opt_out')
    // a pessoa pede para parar por OUTRO cadastro (mesmo telefone, e-mail diferente): o grupo todo para
    await insertLead({ transactionId: 'HP-F12-E14-GRUPO', email: 'grupo.optout@exemplo.com', whatsappConsentStatus: 'opted_out' })
    const depois = await evaluateDefault(segunda, { now: new Date(enviadoEm.getTime() + 2 * HOUR_MS) })
    assert.equal(depois.action, 'cancel')
    assert.equal((depois as { code?: string }).code, 'opt_out')
    assert.equal(harness.sentWhatsAppCalls.length, 0)
  })

  test('F12-E15: "Respondeu?" ignora a mensagem recebida de OUTRA empresa com o mesmo telefone e só conta a da empresa da inscrição', async () => {
    const { evaluateGraphCondition } = await import('../src/lib/automations/graph-engine')
    const inscrito = await insertLead({ transactionId: 'HP-F12-E15-A' })
    const leadB = await insertLead({ companyId: COMPANY_B.id, transactionId: 'HP-F12-E15-B', email: 'empresa.b@exemplo.com' })
    const depoisDoEvento = new Date(TEST_T0.getTime() + 5 * MINUTE_MS)
    await harness.db.insert(schema.whatsappMessages).values({ companyId: COMPANY_B.id, leadId: leadB.id, phone: TEST_PHONE, direction: 'inbound', content: 'oi', createdAt: depoisDoEvento })
    const pergunta = () =>
      evaluateGraphCondition({ companyId: COMPANY_A.id, leadId: inscrito.id, phoneVariants: [TEST_PHONE], eventIso: TEST_T0.toISOString(), condicao: { tipo: 'respondeu', tag: null } })
    assert.equal(await pergunta(), 'nao', 'a resposta da outra empresa não é resposta desta pessoa nesta empresa')
    await harness.db.insert(schema.whatsappMessages).values({ companyId: COMPANY_A.id, leadId: inscrito.id, phone: TEST_PHONE, direction: 'inbound', content: 'oi', createdAt: depoisDoEvento })
    assert.equal(await pergunta(), 'sim')
  })

  test('F12-E16: o avanço NÃO cria o bloco seguinte quando a inscrição ou a regra não estão ativas (interrompida, pausada, arquivada)', async () => {
    const grafo: Graph = {
      v: 2,
      nos: [bloco(GATILHO_KEY, 'gatilho'), bloco(K[0], 'mensagem'), bloco(K[1], 'mensagem')],
      arestas: [liga(GATILHO_KEY, 'saida', K[0]), liga(K[0], 'saida', K[1])],
    }
    const ruleId = await seedGraphRule(grafo, ['message', 'message', 'message'])
    const casos = ['HP-F12-E16-A', 'HP-F12-E16-B', 'HP-F12-E16-C', 'HP-F12-E16-D']
    const inscritos: Array<Awaited<ReturnType<typeof inscrever>>> = []
    for (const transactionId of casos) inscritos.push(await inscrever({ transactionId, productId: `P-${transactionId}`, email: `${transactionId.toLowerCase()}@exemplo.com`, phone: `55119${transactionId.charCodeAt(transactionId.length - 1)}0001` }))
    const { advanceGraphAfterDecision } = await import('../src/lib/automations/graph-engine')
    const enviadoEm = new Date(TEST_T0.getTime() + 40 * MINUTE_MS)
    const avancar = async (item: (typeof inscritos)[number]) => {
      await harness.db.update(schema.messageJobs).set({ status: 'sent', sentAt: enviadoEm }).where(eq(schema.messageJobs.id, item.jobs[0].id))
      return advanceGraphAfterDecision({ companyId: COMPANY_A.id, enrollmentId: item.enrollmentId, ruleId, leadId: item.lead.id, jobId: item.jobs[0].id, nodeKey: K[0], ramo: 'saida', modo: 'envio', now: enviadoEm })
    }
    // controle: inscrição e regra ativas criam o seguinte
    assert.equal((await avancar(inscritos[3])).criados, 1)
    // inscrição interrompida
    await harness.db.update(schema.automationEnrollments).set({ status: 'interrompida', stopReason: 'opt_out' }).where(eq(schema.automationEnrollments.id, inscritos[0].enrollmentId))
    assert.equal((await avancar(inscritos[0])).criados, 0)
    assert.equal((await jobsOf(inscritos[0].enrollmentId)).length, 1)
    // regra pausada
    await harness.pg.query(`UPDATE automation_rules SET status = 'pausada' WHERE id = $1::int`, [ruleId])
    assert.equal((await avancar(inscritos[1])).criados, 0)
    assert.equal((await jobsOf(inscritos[1].enrollmentId)).length, 1)
    // regra arquivada
    await harness.pg.query(`UPDATE automation_rules SET status = 'arquivada' WHERE id = $1::int`, [ruleId])
    assert.equal((await avancar(inscritos[2])).criados, 0)
    assert.equal((await jobsOf(inscritos[2].enrollmentId)).length, 1)
  })

  test('F12-E17: decidir a pergunta exige o job em processing: fora dele nada é decidido, e dois avanços ao mesmo tempo decidem UMA vez só', async () => {
    const grafo: Graph = {
      v: 2,
      nos: [bloco(GATILHO_KEY, 'gatilho'), bloco(K[0], 'mensagem'), bloco(W1, 'espera', { minutos: 10, unidade: 'min' }), bloco(Q1, 'condicao', { condicao: { tipo: 'respondeu', tag: null } }), bloco(K[1], 'mensagem'), bloco(K[2], 'mensagem')],
      arestas: [liga(GATILHO_KEY, 'saida', K[0]), liga(K[0], 'saida', W1), liga(W1, 'saida', Q1), liga(Q1, 'sim', K[1]), liga(Q1, 'nao', K[2])],
    }
    const ruleId = await seedGraphRule(grafo, ['message', 'message', 'message'])
    await harness.pg.query(
      `INSERT INTO automation_steps (company_id, rule_id, step_key, position, delay_minutes, message_type, template_variables_map, content, is_active)
       VALUES ($1, $2, $3::uuid, 4, 10, 'condition', '{}'::jsonb, $4, true)`,
      [COMPANY_A.id, ruleId, Q1, JSON.stringify({ tipo: 'respondeu', tag: null })],
    )
    const { advanceGraphAfterDecision } = await import('../src/lib/automations/graph-engine')
    const { jobs, enrollmentId, lead } = await inscrever({ transactionId: 'HP-F12-E17', productId: 'P-E17' })
    const enviadoEm = new Date(TEST_T0.getTime() + 40 * MINUTE_MS)
    await harness.db.update(schema.messageJobs).set({ status: 'sent', sentAt: enviadoEm }).where(eq(schema.messageJobs.id, jobs[0].id))
    await advanceGraphAfterDecision({ companyId: COMPANY_A.id, enrollmentId, ruleId, leadId: lead.id, jobId: jobs[0].id, nodeKey: K[0], ramo: 'saida', modo: 'envio', now: enviadoEm })
    const [, pergunta] = await jobsOf(enrollmentId)
    const quando = new Date(enviadoEm.getTime() + 11 * MINUTE_MS)
    const decidir = () =>
      advanceGraphAfterDecision({ companyId: COMPANY_A.id, enrollmentId, ruleId, leadId: lead.id, jobId: pergunta.id, nodeKey: Q1, ramo: 'nao', modo: 'condicao', now: quando })
    // pending (ninguém assumiu o job): não decide e não cria nada
    const solto = await decidir()
    assert.deepEqual([solto.decididos, solto.criados], [0, 0])
    assert.equal((await readJob(pergunta.id))?.status, 'pending')
    assert.equal((await jobsOf(enrollmentId)).length, 2)
    // dois avanços ao mesmo tempo sobre o job em processing: um decide, o outro não
    await markProcessing(pergunta.id)
    const [a, b] = await Promise.all([decidir(), decidir()])
    assert.equal(a.decididos + b.decididos, 1, 'a pergunta é decidida uma vez só')
    assert.equal(a.criados + b.criados, 1, 'e o bloco seguinte nasce uma vez só')
    assert.equal((await jobsOf(enrollmentId)).length, 3)
    assert.equal((await readJob(pergunta.id))?.status, 'checked')
    // depois de decidida, outra tentativa não decide de novo
    const tarde = await decidir()
    assert.deepEqual([tarde.decididos, tarde.criados], [0, 0])
  })

  test('F12-E10: motor desligado: o reconciliador sai na primeira linha, sem uma consulta ao banco', async () => {
    await seedGraphRule()
    const { reconcileGraphEnrollments } = await import('../src/lib/automations/graph-engine')
    harness.resetQueryCounts()
    const vazio = await reconcileGraphEnrollments({ env: { AUTOMATION_ENGINE_COMPANY_IDS: '' }, finalize: enrollMod.finalizeEnrollmentIfDone })
    assert.deepEqual(vazio, { examinadas: 0, avancadas: 0, encerradas: 0 })
    const semVariavel = await reconcileGraphEnrollments({ env: {}, finalize: enrollMod.finalizeEnrollmentIfDone })
    assert.deepEqual(semVariavel, { examinadas: 0, avancadas: 0, encerradas: 0 })
    assert.equal(harness.getDbCallCount(), 0)
    assert.equal(harness.getQueryCount(), 0)
  })

  test('F12-E11: histórico por bloco e por pessoa: contadores por estado, caminho com o ramo, outra empresa vê zero e nada de dado pessoal', async () => {
    const { getEnrollmentPath, getGraphNodeCounters } = await import('../src/lib/automations/graph-history')
    const ruleId = await seedGraphRule()
    const { jobs, enrollmentId } = await inscrever({ transactionId: 'HP-F12-E11', productId: 'P-E11' })
    await decidirEAplicar(jobs[0])
    const contadores = await getGraphNodeCounters(COMPANY_A.id, ruleId)
    const daVerificacao = contadores.find(item => item.chave === K[0])
    const daMensagem = contadores.find(item => item.chave === K[1])
    assert.equal(daVerificacao?.respondidos, 1)
    assert.equal(daMensagem?.pendentes, 1)
    const caminho = await getEnrollmentPath(COMPANY_A.id, ruleId, enrollmentId)
    assert.deepEqual(caminho.map(passo => [passo.chave, passo.estado, passo.ramo]), [[K[0], 'respondido', 'nao'], [K[1], 'pendente', null]])
    assert.deepEqual(await getGraphNodeCounters(COMPANY_B.id, ruleId), [], 'outra empresa não vê os números')
    assert.deepEqual(await getEnrollmentPath(COMPANY_B.id, ruleId, enrollmentId), [])
    const texto = JSON.stringify({ contadores, caminho })
    assert.equal(texto.includes(TEST_PHONE), false)
    assert.equal(texto.includes(TEST_LEAD_NAME), false)
    assert.equal(texto.includes(TEST_LEAD_EMAIL), false)
  })

  test('F12-E12: "Reativar tudo": o bloco atrasado de um fluxo em grafo é descartado, a inscrição fecha como descartada pela pausa e NADA volta a nascer', async () => {
    await seedGraphRule()
    const { jobs, enrollmentId } = await inscrever({ transactionId: 'HP-F12-E12', productId: 'P-E12' })
    await setJobScheduledUtc(jobs[0].id, '2026-12-07T09:00:00.000Z')
    setClock(TEST_T0)
    assert.equal((await callPauseAll({ action: 'pause', confirm: true, reason: 'teste' })).status, 200)
    assert.equal((await callPauseAll({ action: 'unpause' })).status, 200)
    assert.equal(await readJob(jobs[0].id), null)
    const inscricao = await readEnrollment(enrollmentId)
    assert.equal(inscricao.status, 'interrompida')
    assert.equal(inscricao.stopReason, 'descartada_pela_pausa')
    assert.equal((await jobsOf(enrollmentId)).length, 0)
    const { reconcileGraphEnrollments } = await import('../src/lib/automations/graph-engine')
    const depois = await reconcileGraphEnrollments({ now: new Date(TEST_T0.getTime() + HOUR_MS), env: { AUTOMATION_ENGINE_COMPANY_IDS: String(COMPANY_A.id) }, finalize: enrollMod.finalizeEnrollmentIfDone })
    assert.equal(depois.examinadas, 0)
    assert.equal((await jobsOf(enrollmentId)).length, 0, 'nada para trás: o que foi descartado nunca é recriado')
  })
  test('F12-E18: regra de tipo das etapas: UM nome só (automation_steps_type_check_v2) aceitando condition; o SQL da fatia 11 não mexe, e a 0055 repetida ou sobre a regra antiga converge', async () => {
    const regras = () =>
      harness.pg.query<{ conname: string; def: string }>(
        `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'automation_steps'::regclass AND contype = 'c' AND conname LIKE 'automation_steps_type_check%' ORDER BY conname`,
      )
    const inicio = (await regras()).rows
    assert.deepEqual(inicio.map(r => r.conname), ['automation_steps_type_check_v2'], 'nunca duas regras de tipo, nada de _v3')
    assert.ok(inicio[0].def.includes("'condition'") && inicio[0].def.includes("'verify'"))
    // o SQL da fatia 11 (0054), que testa só pelo nome, não faz nada diante da regra nova
    await harness.pg.exec(readMigrationSql('0054_automation_verify_step.sql'))
    assert.deepEqual((await regras()).rows, inicio)
    // a 0055 repetida é inofensiva
    const secao2 = readMigrationSql('0055_automation_graph.sql').split('-- 3. message_jobs')[0]
    await harness.pg.exec(secao2)
    assert.deepEqual((await regras()).rows, inicio)
    // banco que ainda tem a regra da fatia 11 (sem condition): a 0055 troca a definição, mantendo o nome
    await harness.pg.exec(`ALTER TABLE automation_steps DROP CONSTRAINT automation_steps_type_check_v2; ALTER TABLE automation_steps ADD CONSTRAINT automation_steps_type_check_v2 CHECK (message_type IN ('template','text','verify'));`)
    assert.equal((await regras()).rows[0].def.includes("'condition'"), false)
    await harness.pg.exec(secao2)
    assert.deepEqual((await regras()).rows, inicio)
  })
})
