// Testes de motor em PGlite da Fatia 11 (11A): Verificar compra no despacho, fim do espaçamento escondido, nada para trás
// (ativação por empresa; "Reativar tudo" NÃO descarta nada da automação, ordem do dono em 10/12/2026), histórico sem verificação. Mesmo molde de scripts/automations-fatia10-engine.test.ts.
// Rodar: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/automations-fatia11-engine.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { asc, eq } from 'drizzle-orm'
import { DEFAULT_AVAILABILITY_SCHEDULE } from '../src/lib/agenda-schedule'
import * as schema from '../src/lib/db/schema'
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

describe('Fatia 11 (11A): motor em PGlite (F11-E1 a F11-E16)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let dispatchMod: DispatchModule
  let enrollMod: EnrollModule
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

  test('F11-E1: a inscrição cria um job para cada bloco, inclusive Verificar compra, com snapshot verify e total de blocos', async () => {
    const { jobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F11-E1' },
      ruleOverrides: { layout: VERIFY_LAYOUT, delays: [30, 30, 1440], stopOn: NO_PAY_STOP },
    })
    assert.equal(jobs.length, 3)
    const snaps = jobs.map(j => j.messageSnapshot as Record<string, unknown>)
    assert.deepEqual(snaps.map(s => s.messageType), ['verify', 'text', 'text'])
    assert.deepEqual(snaps.map(s => s.position), [1, 2, 3])
    assert.ok(snaps.every(s => s.totalSteps === 3))
    assert.equal(snaps[0].content, null)
    assert.equal(snaps[0].templateName, null)
    const utc = await Promise.all(jobs.map(j => readJob(j.id)))
    assert.equal(utc[0]?.scheduled_utc, new Date(TEST_T0.getTime() + 30 * MINUTE_MS).toISOString())
    assert.equal(utc[1]?.scheduled_utc, new Date(TEST_T0.getTime() + 30 * MINUTE_MS).toISOString())
    assert.equal(utc[2]?.scheduled_utc, new Date(TEST_T0.getTime() + 1440 * MINUTE_MS).toISOString())
  })

  test('F11-E2: quem NÃO comprou segue: a verificação vira checked, a inscrição continua ativa e a mensagem liberada sai', async () => {
    const { jobs, enrollmentId } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F11-E2', productId: 'PROD-E2' },
      ruleOverrides: { layout: VERIFY_LAYOUT, delays: [30, 30, 1440], stopOn: NO_PAY_STOP },
    })

    // Antes da verificação terminar, a mensagem espera (só ordem)
    const waiting = expectAction(await evaluateDefault(jobs[1]), 'defer')
    assert.equal(waiting.code, 'aguardando_passo_anterior')

    const verified = expectAction(await evaluateDefault(jobs[0]), 'verified')
    assert.equal(verified.enrollmentId, enrollmentId)

    await markProcessing(jobs[0].id)
    await dispatchMod.applyAutomationDecision(
      { id: jobs[0].id, leadId: jobs[0].leadId, automationEnrollmentId: jobs[0].automationEnrollmentId, automationRuleId: jobs[0].automationRuleId },
      verified,
      DEFAULT_NOW,
      COMPANY_A.id,
    )
    const verifyRow = await readJob(jobs[0].id)
    assert.equal(verifyRow?.status, 'checked')
    assert.equal(verifyRow?.error, null)
    assert.equal((await readEnrollment(enrollmentId)).status, 'ativa')

    const send = expectAction(await evaluateDefault(jobs[1]), 'send')
    assert.equal(send.lead.phone.endsWith('99990001'), true)
  })

  test('F11-E3: quem COMPROU é encerrado pela verificação com motivo pagou, mesmo com "Parar quando pagar" desligado; outro produto segue', async () => {
    const paid = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F11-E3-A', productId: 'PROD-E3-A' },
      ruleOverrides: { layout: ['verify', 'message'], delays: [30, 30], stopOn: NO_PAY_STOP },
    })
    await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-F11-E3-A',
      productId: 'PROD-E3-A',
      createdAt: new Date(TEST_T0.getTime() + 20 * MINUTE_MS),
    })
    const cancel = expectAction(await evaluateDefault(paid.jobs[0]), 'cancel')
    assert.equal(cancel.code, 'pagou')
    assert.equal(cancel.stop, 'pagou')
    const enr = await readEnrollment(paid.enrollmentId)
    assert.equal(enr.status, 'interrompida')
    assert.equal(enr.stopReason, 'pagou')
    const rows = await harness.db.select().from(schema.messageJobs).where(eq(schema.messageJobs.automationEnrollmentId, paid.enrollmentId))
    assert.ok(rows.every(r => r.status === 'cancelled'))

    // compra de OUTRO produto do mesmo telefone não encerra
    const other = await enrollIntoExistingRule({
      leadOverrides: { transactionId: 'HP-F11-E3-B', productId: 'PROD-E3-B', phone: TEST_PHONE_ALT },
    })
    await insertLead({
      eventType: 'compra_aprovada',
      phone: TEST_PHONE_ALT,
      transactionId: 'HP-F11-E3-B-OUTRO',
      productId: 'PROD-E3-OUTRO',
      createdAt: new Date(TEST_T0.getTime() + 20 * MINUTE_MS),
    })
    expectAction(await evaluateDefault(other.jobs[0]), 'verified')
  })

  test('F11-E4: com "Parar quando a pessoa pagar" desligado, o aviso de compra da Hotmart NÃO cancela nada escondido; só a verificação decide', async () => {
    const { enrollmentId, lead } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F11-E4', productId: 'PROD-E4' },
      ruleOverrides: { layout: ['verify', 'message'], delays: [30, 30], stopOn: NO_PAY_STOP },
    })
    await enrollMod.runAutomationStopsForHotmart({
      company: COMPANY_A,
      hotmart: { event: 'PURCHASE_APPROVED', status: 'APPROVED', paymentType: 'BILLET' },
      phone: lead.phone,
      transactionId: lead.transactionId,
      productId: lead.productId,
      now: DEFAULT_NOW,
    })
    assert.equal((await readEnrollment(enrollmentId)).status, 'ativa')
    const rows = await harness.db.select().from(schema.messageJobs).where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
    assert.ok(rows.every(r => r.status === 'pending'))
  })

  test('F11-E5: a verificação respeita a janela da automação, mas não conta no limite de 24 horas nem espera espaçamento', async () => {
    // Envio anterior de recuperação do mesmo telefone há 1 hora, com limite 1
    const previous = await createEnrolledJobs({
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-F11-E5-PREV', productId: 'P-E5-0' },
      ruleOverrides: { triggerEvent: 'pix_gerado', maxPerContact24h: 1 },
    })
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: new Date(DEFAULT_NOW.getTime() - HOUR_MS) })
      .where(eq(schema.messageJobs.id, previous.jobs[0].id))

    const flow = await createEnrolledJobs({
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-F11-E5', productId: 'P-E5-1' },
      ruleOverrides: {
        triggerEvent: 'boleto_gerado',
        layout: ['verify', 'message'],
        delays: [30, 30],
        maxPerContact24h: 1,
        stopOn: NO_PAY_STOP,
        sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
      },
    })

    // Fora da janela (segunda 22:00 Brasília): adia para terça 09:00, igual a uma mensagem
    const outside = expectAction(await evaluateDefault(flow.jobs[0], { now: new Date('2026-12-08T01:00:00.000Z') }), 'defer')
    assert.equal(outside.code, 'fora_da_janela')
    assert.equal(outside.retryAt.toISOString(), '2026-12-08T12:00:00.000Z')

    // Dentro da janela, com a cota cheia: a verificação passa (não manda nada) e a mensagem seguinte é que adia por limite
    expectAction(await evaluateDefault(flow.jobs[0]), 'verified')
    await harness.db.update(schema.messageJobs).set({ status: 'checked' }).where(eq(schema.messageJobs.id, flow.jobs[0].id))
    const limited = expectAction(await evaluateDefault(flow.jobs[1]), 'defer')
    assert.equal(limited.code, 'limite_24h')
  })

  test('F11-E6: em compra_aprovada a verificação passa direto (não há o que conferir)', async () => {
    const approved = await createEnrolledJobs({
      leadOverrides: { eventType: 'compra_aprovada', transactionId: 'HP-F11-E6', productId: 'P-E6' },
      ruleOverrides: {
        triggerEvent: 'compra_aprovada',
        layout: ['verify', 'message'],
        delays: [0, 0],
        stopOn: NO_PAY_STOP,
      },
    })
    await insertLead({
      eventType: 'compra_aprovada',
      transactionId: 'HP-F11-E6-POSTERIOR',
      productId: 'P-E6',
      createdAt: new Date(TEST_T0.getTime() + 5 * MINUTE_MS),
    })
    expectAction(await evaluateDefault(approved.jobs[0]), 'verified')
  })

  test('F11-E7: pelo cron, a verificação vira checked, a mensagem sai uma vez e a inscrição conclui', async () => {
    const { jobs, enrollmentId } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F11-E7', productId: 'PROD-E7' },
      ruleOverrides: { layout: ['verify', 'message'], delays: [30, 30], stopOn: NO_PAY_STOP },
    })
    // Um UPDATE move a linha da verificação para o fim da tabela: sem desempate por id o banco devolveria a mensagem primeiro.
    await harness.db.update(schema.messageJobs).set({ error: null }).where(eq(schema.messageJobs.id, jobs[0].id))
    setClock(DEFAULT_NOW)
    // Na MESMA rodada: a verificação e a mensagem vencem juntas e a mensagem sai sem espera escondida de 5 minutos.
    const sent = (await callCron()).sent
    assert.equal(sent, 1)
    assert.equal(harness.sentWhatsAppCalls.length, 1)
    assert.equal((await readJob(jobs[0].id))?.status, 'checked')
    assert.equal((await readJob(jobs[1].id))?.status, 'sent')
    assert.equal((await readEnrollment(enrollmentId)).status, 'concluida')
  })

  test('F11-E8: evento que chega atrasado nunca perde a verificação: ela roda agora e a mensagem futura continua protegida', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: 'text',
      layout: VERIFY_LAYOUT,
      delays: [30, 30, 1440],
      stopOn: NO_PAY_STOP,
    })
    const late = new Date(TEST_T0.getTime() + 100 * MINUTE_MS)
    const { jobs } = await enrollIntoExistingRule({
      now: late,
      leadOverrides: { transactionId: 'HP-F11-E8', productId: 'PROD-E8' },
    })
    // Passos 1 (verificação) e 2 (mensagem) venceram há mais de 60 minutos; o 3 está no futuro
    assert.equal(jobs.length, 2)
    const snaps = jobs.map(j => j.messageSnapshot as Record<string, unknown>)
    assert.deepEqual(snaps.map(s => s.messageType), ['verify', 'text'])
    assert.deepEqual(snaps.map(s => s.position), [1, 3])
    assert.equal((await readJob(jobs[0].id))?.scheduled_utc, late.toISOString())
  })

  test('F11-E9: Reativar tudo NÃO descarta nada da automação: envio atrasado, verificação atrasada e inscrição sem futuro ficam como estavam', async () => {
    const now = new Date('2026-12-07T13:00:00.000Z')
    const enrA = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F11-E9-A', productId: 'PROD-E9A' },
      ruleOverrides: { layout: ['verify', 'message'], delays: [30, 30], stopOn: NO_PAY_STOP },
    })
    const enrC = await enrollIntoExistingRule({ leadOverrides: { transactionId: 'HP-F11-E9-C', phone: TEST_PHONE_ALT, productId: 'PROD-E9C' } })
    const atrasos: Array<[number, string]> = [
      [enrA.jobs[0].id, '2026-12-07T09:00:00.000Z'], // verificação atrasada 4 h
      [enrA.jobs[1].id, '2026-12-06T10:00:00.000Z'], // mensagem atrasada desde ontem
      [enrC.jobs[0].id, '2026-12-07T09:00:00.000Z'],
      [enrC.jobs[1].id, '2026-12-07T09:30:00.000Z'], // inscrição C ficaria sem nenhum envio futuro
    ]
    for (const [id, utc] of atrasos) await setJobScheduledUtc(id, utc)
    setClock(now)

    assert.equal((await callPauseAll({ action: 'pause', confirm: true, reason: 'teste' })).status, 200)
    assert.equal((await callPauseAll({ action: 'unpause' })).status, 200)

    for (const [id, utc] of atrasos) {
      const job = await readJob(id)
      assert.notEqual(job, null, `job ${id} não pode ser apagado ao reativar tudo`)
      assert.equal(job?.status, 'pending')
      assert.equal(job?.scheduled_utc, utc, 'o horário do job não pode ser mexido')
    }
    assert.equal((await readEnrollment(enrA.enrollmentId)).status, 'ativa')
    const enrolmentC = await readEnrollment(enrC.enrollmentId)
    assert.equal(enrolmentC.status, 'ativa')
    assert.equal(enrolmentC.stopReason, null)
  })

  test('F11-E10: POST pause-all unpause só desliga a chave e solta o bot, sem registrar contagem de automação; pause não mexe em job nenhum', async () => {
    const { jobs } = await createEnrolledJobs({ leadOverrides: { transactionId: 'HP-F11-E10' } })
    await setJobScheduledUtc(jobs[0].id, '2026-12-07T09:00:00.000Z')
    setClock(TEST_T0) // 2026-12-07T13:00:00.000Z

    const pauseRes = await callPauseAll({ action: 'pause', confirm: true, reason: 'teste' })
    assert.equal(pauseRes.status, 200)
    assert.notEqual(await readJob(jobs[0].id), null)

    const unpauseRes = await callPauseAll({ action: 'unpause' })
    assert.equal(unpauseRes.status, 200)
    const json = (await unpauseRes.json()) as { ok: boolean; switchActive: boolean }
    assert.equal(json.switchActive, false)
    assert.notEqual(await readJob(jobs[0].id), null, 'o job de automação atrasado não é apagado')
    const activity = activities.find(a => a.action === 'unpause_all')
    assert.ok(activity)
    assert.equal(activity?.details?.automationsDescartadas, undefined)
    assert.equal(activity?.details?.automationsEncerradas, undefined)
    assert.equal(activity?.details?.automationsRespread, undefined)
  })

  test('F11-E11: o Pausar tudo e o Reativar tudo não fazem nenhuma consulta nas tabelas de automação (com o motor ligado ou desligado)', async () => {
    await createEnrolledJobs({ leadOverrides: { transactionId: 'HP-F11-E11' } })
    setClock(TEST_T0)
    const touchesAutomation = () =>
      harness.getExecutedSql().some(q => /message_jobs|automation_enrollments|automation_rules|automation_steps/.test(q))

    harness.resetQueryCounts()
    assert.equal((await callPauseAll({ action: 'pause', confirm: true, reason: 'teste' })).status, 200)
    assert.equal((await callPauseAll({ action: 'unpause' })).status, 200)
    assert.equal(touchesAutomation(), false, 'com o motor ligado a rota pause-all não pode tocar a automação')

    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()
    assert.equal((await callPauseAll({ action: 'pause', confirm: true, reason: 'teste' })).status, 200)
    assert.equal((await callPauseAll({ action: 'unpause' })).status, 200)
    assert.equal(touchesAutomation(), false, 'com o motor desligado também não')
  })

  test('F11-E12: venda que acontece durante o Pausar tudo ENTRA normalmente (a chave é só do bot) e recebe a mensagem pela fila', async () => {
    await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, mode: 'text' })
    await botPauseMod.setPauseSwitch({ companyId: COMPANY_A.id, scope: 'all', active: true, by: 'Teste' })
    const during = await insertLead({ transactionId: 'HP-F11-E12-DURANTE' })
    const out = await enrollMod.enrollFromPlatformEvent({
      company: COMPANY_A,
      platform: 'hotmart',
      lead: during,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(out.status, 'inscrito')
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)

    setClock(DEFAULT_NOW)
    const run = await callCron()
    assert.equal(run.sent, 1, 'com a chave do bot ligada a fila de automação continua enviando')
    assert.equal(harness.sentWhatsAppCalls.length, 1)

    // Reativar tudo depois não muda nada para quem já entrou
    assert.equal((await callPauseAll({ action: 'unpause' })).status, 200)
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
  })

  test('F11-E13: nada para trás: evento anterior à ativação (ou à retomada) nunca inscreve; evento posterior inscreve', async () => {
    const { ruleId } = await seedBoletoRuleFixture(harness.pg, { companyId: COMPANY_A.id, mode: 'text' })
    const enroll = async (leadOverrides: Partial<typeof schema.recoveryLeads.$inferInsert>, now: Date) => {
      const lead = await insertLead(leadOverrides)
      return enrollMod.enrollFromPlatformEvent({
        company: COMPANY_A,
        platform: 'hotmart',
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now,
      })
    }
    // Ativada às 12:00Z. Evento às 11:59Z (antes): ignorado
    const anterior = await enroll({ transactionId: 'HP-F11-E13-1', orderDate: new Date('2026-12-07T11:59:00.000Z') }, new Date('2026-12-07T12:05:00.000Z'))
    assert.equal(anterior.status, 'ignorado')
    assert.equal((anterior as { reason: string }).reason, 'evento_anterior_a_ativacao')

    // Pausou e retomou: activated_at renovado para 13:20Z. O boleto de 13:00Z (antes da retomada) continua fora, mesmo reentregue
    await harness.pg.query(`UPDATE automation_rules SET activated_at = $1::timestamptz WHERE id = $2::int`, ['2026-12-07T13:20:00.000Z', ruleId])
    const reentregue = await enroll({ transactionId: 'HP-F11-E13-2', orderDate: TEST_T0 }, new Date('2026-12-07T13:25:00.000Z'))
    assert.equal((reentregue as { reason: string }).reason, 'evento_anterior_a_ativacao')

    // Evento depois da retomada: entra
    const posterior = await enroll({ transactionId: 'HP-F11-E13-3', orderDate: new Date('2026-12-07T13:22:00.000Z') }, new Date('2026-12-07T13:25:00.000Z'))
    assert.equal(posterior.status, 'inscrito')

    // Regra pausada ou arquivada: nada entra
    await harness.db.update(schema.automationRules).set({ status: 'pausada' }).where(eq(schema.automationRules.id, ruleId))
    const pausada = await enroll({ transactionId: 'HP-F11-E13-4', orderDate: new Date('2026-12-07T13:23:00.000Z') }, new Date('2026-12-07T13:25:00.000Z'))
    assert.equal(pausada.status, 'ignorado')
    assert.equal((await harness.db.select().from(schema.automationEnrollments)).length, 1)
  })

  test('F11-E14: inscrição que já existia e é de antes da nova ativação é cancelada no despacho e nada sai', async () => {
    const { jobs, ruleId } = await createEnrolledJobs({ leadOverrides: { transactionId: 'HP-F11-E14' } })
    expectAction(await evaluateDefault(jobs[0]), 'send')
    // A regra foi retomada depois do evento (activated_at renovado): o passado não envia mais
    await harness.pg.query(`UPDATE automation_rules SET activated_at = $1::timestamptz WHERE id = $2::int`, [new Date(TEST_T0.getTime() + 20 * MINUTE_MS).toISOString(), ruleId])
    const cancel = expectAction(await evaluateDefault(jobs[0]), 'cancel')
    assert.equal(cancel.code, 'regra_inativa')
    assert.ok(cancel.reason.includes('anterior à ativação'))
  })

  test('F11-E15: o histórico e os contadores não mostram a verificação: ela não é mensagem agendada, enviada nem cancelada', async () => {
    const { jobs, ruleId } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F11-E15' },
      ruleOverrides: { layout: ['verify', 'message'], delays: [30, 30], stopOn: NO_PAY_STOP },
    })
    const rowsOf = (result: unknown): Array<Record<string, unknown>> => {
      if (Array.isArray(result)) return result as Array<Record<string, unknown>>
      const maybe = (result as { rows?: Array<Record<string, unknown>> }).rows
      return maybe ?? []
    }
    const listRows = async () =>
      rowsOf(
        await harness.db.execute(
          historyRepo.buildHistoryQuery({ companyId: COMPANY_A.id, ruleId, situacao: 'todas', desde: null, cursor: null, limite: 50 }),
        ),
      )
    const counters = async () =>
      rowsOf(await harness.db.execute(historyRepo.buildCountersQuery({ companyId: COMPANY_A.id, ruleId, desde: null })))[0]

    let rows = await listRows()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].message_type, 'text')
    assert.equal(Number((await counters())?.agendadas ?? 0), 1)

    await harness.db.update(schema.messageJobs).set({ status: 'checked' }).where(eq(schema.messageJobs.id, jobs[0].id))
    rows = await listRows()
    assert.equal(rows.length, 1)
    assert.equal(Number((await counters())?.agendadas ?? 0), 1)
    assert.equal(Number((await counters())?.enviadas ?? 0), 0)
  })

  test('F11-E17: verificação que FALHOU nunca libera a mensagem seguinte: a cobrança não sai para quem pode ter pago', async () => {
    const flow = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F11-E17', productId: 'P-E17' },
      ruleOverrides: { triggerEvent: 'boleto_gerado', layout: ['verify', 'message'], delays: [30, 30], stopOn: NO_PAY_STOP },
    })
    await harness.db.update(schema.messageJobs).set({ status: 'failed', error: 'erro de banco simulado' }).where(eq(schema.messageJobs.id, flow.jobs[0].id))
    const decision = expectAction(await evaluateDefault(flow.jobs[1]), 'cancel')
    assert.equal(decision.code, 'verificacao_falhou')
    // Verificação cancelada sozinha também não libera: só 'checked' libera
    await harness.db.update(schema.messageJobs).set({ status: 'cancelled', error: '[fora_da_janela] teste' }).where(eq(schema.messageJobs.id, flow.jobs[0].id))
    assert.equal(expectAction(await evaluateDefault(flow.jobs[1]), 'cancel').code, 'verificacao_falhou')
    // Verificação que deu certo continua liberando
    await harness.db.update(schema.messageJobs).set({ status: 'checked', error: null }).where(eq(schema.messageJobs.id, flow.jobs[0].id))
    expectAction(await evaluateDefault(flow.jobs[1]), 'send')
  })

  test('F11-E17b: em compra_aprovada a verificação passa direto: falha dela não bloqueia a mensagem de boas-vindas', async () => {
    const flow = await createEnrolledJobs({
      leadOverrides: { eventType: 'compra_aprovada', transactionId: 'HP-F11-E17B', productId: 'P-E17B' },
      ruleOverrides: { triggerEvent: 'compra_aprovada', layout: ['verify', 'message'], delays: [30, 30], stopOn: NO_PAY_STOP },
    })
    await harness.db.update(schema.messageJobs).set({ status: 'failed', error: 'erro simulado' }).where(eq(schema.messageJobs.id, flow.jobs[0].id))
    expectAction(await evaluateDefault(flow.jobs[1]), 'send')
  })

  test('F11-E16: com o motor desligado a inscrição e o despacho continuam com ZERO consultas, também com Verificar compra no fluxo', async () => {
    const { jobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-F11-E16' },
      ruleOverrides: { layout: ['verify', 'message'], delays: [30, 30] },
    })
    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()
    const decision = expectAction(await evaluateDefault(jobs[0]), 'cancel')
    assert.equal(decision.code, 'motor_desligado')
    assert.equal(harness.getDbCallCount(), 0)
    assert.equal(harness.getQueryCount(), 0)
    const lead = await insertLead({ transactionId: 'HP-F11-E16-B' })
    harness.resetQueryCounts()
    const out = await enrollMod.enrollFromPlatformEvent({
      company: COMPANY_A,
      platform: 'hotmart',
      lead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.deepEqual(out, { status: 'ignorado', reason: 'motor_desligado' })
    assert.equal(harness.getDbCallCount(), 0)
    assert.equal(harness.getQueryCount(), 0)
  })
})
