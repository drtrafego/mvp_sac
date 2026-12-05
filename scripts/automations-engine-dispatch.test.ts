import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { asc, eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { leadRowToTemplateLead, maskLeadForPreview } from '../src/lib/automations/example-lead'
import { buildJobSnapshot } from '../src/lib/automations/job-snapshot'
import { renderAutomationStep } from '../src/lib/automations/render'
import type { AutomationTrigger, Step } from '../src/lib/automations/schemas'
import { renderMetaTemplate, renderMetaTemplateBody } from '../src/lib/meta-template-utils'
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
  type TypedPg,
} from './automations-engine-harness'

type DispatchModule = typeof import('../src/lib/automations/dispatch')
type EnrollModule = typeof import('../src/lib/automations/enroll')
type AutomationJobDecision = import('../src/lib/automations/dispatch').AutomationJobDecision
type PreviaRouteModule = {
  POST: (req: NextRequest) => Promise<Response>
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }
const COMPANY_DRLUCAS = { id: 5332, name: 'Dr Lucas', slug: 'drlucas' }
const COMPANY_GRAMADO = { id: 5333, name: 'Gramado Plaza', slug: 'gramado-plaza' }

// Segunda 2026-12-07 10:31 Brasília (dentro da grade padrão seg-sex 08h-12h).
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

describe('Motor de Automações — Avaliação de Envio (DSP-1 a DSP-16)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let dispatchMod: DispatchModule
  let enrollMod: EnrollModule
  let previaRoute: PreviaRouteModule
  let extraMocks: Array<{ restore(): void }> = []
  let authCompany = COMPANY_A

  before(async () => {
    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: false,
      companyIdsEnv: `${COMPANY_A.id},${COMPANY_DRLUCAS.id},${COMPANY_GRAMADO.id}`,
    })

    // Mocks locais de auth e Meta necessários exclusivamente para exercitar POST /api/automacoes/previa no DSP-15.
    class MockAuthError extends Error {
      readonly status = 401
      constructor(message = 'Não autenticado') {
        super(message)
        this.name = 'AuthError'
      }
    }
    class MockForbiddenError extends Error {
      readonly status = 403
      constructor(message = 'Sem permissão') {
        super(message)
        this.name = 'ForbiddenError'
      }
    }

    extraMocks = [
      mock.module('@/lib/auth', {
        namedExports: {
          AuthError: MockAuthError,
          ForbiddenError: MockForbiddenError,
          forbiddenResponse: (message = 'Sem permissão') =>
            new Response(JSON.stringify({ error: message }), { status: 403 }),
          requireCompanyRole: async () => ({
            company: authCompany,
            user: {
              id: 'user-teste-dsp',
              primaryEmail: 'admin@exemplo.com',
              displayName: 'Admin Teste',
              isAdmin: true,
              primaryEmailVerified: true,
            },
            role: 'admin',
            memberId: null,
          }),
        },
      }),
      mock.module('@/lib/whatsapp/meta', {
        namedExports: {
          listAllMetaTemplates: async () => [],
        },
      }),
    ]

    dispatchMod = await import('../src/lib/automations/dispatch')
    enrollMod = await import('../src/lib/automations/enroll')
    previaRoute = (await import('../src/app/api/automacoes/previa/route')) as PreviaRouteModule
  })

  after(async () => {
    assert.equal(
      harness.fetchMock.mock.callCount(),
      0,
      'nenhuma chamada externa de rede é permitida',
    )
    for (const handle of extraMocks.reverse()) {
      handle.restore()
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
        meta_message_templates,
        checkout_products,
        agenda_blocked_dates,
        native_availability_schedules,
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
      COMPANY_DRLUCAS,
      COMPANY_GRAMADO,
    ])
    authCompany = COMPANY_A
    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_DRLUCAS.id},${COMPANY_GRAMADO.id}`)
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
        productId: 'PROD-1',
        productName: 'Curso Exemplo',
        productValue: 49700,
        transactionId: 'HP-DSP-DEFAULT',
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

  async function insertTemplate(
    overrides: Partial<typeof schema.metaMessageTemplates.$inferInsert> = {},
  ) {
    const [row] = await harness.db
      .insert(schema.metaMessageTemplates)
      .values({
        companyId: COMPANY_A.id,
        name: 'boleto_lembrete_1',
        language: 'pt_BR',
        category: 'UTILITY',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Oi {{1}}, seu boleto está aqui: {{2}}' }],
        ...overrides,
      })
      .returning()
    return row
  }

  async function createEnrolledJobs(options: {
    company?: typeof COMPANY_A
    mode?: 'text' | 'template'
    leadOverrides?: Partial<typeof schema.recoveryLeads.$inferInsert>
    ruleOverrides?: Parameters<typeof seedBoletoRuleFixture>[1]
  } = {}) {
    const company = options.company ?? COMPANY_A
    const { ruleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: company.id,
      mode: options.mode ?? 'text',
      ...options.ruleOverrides,
    })
    const lead = await insertLead({ companyId: company.id, ...options.leadOverrides })
    const outcome = await enrollMod.enrollFromHotmartEvent({
      company,
      lead,
      trigger: (options.ruleOverrides?.triggerEvent as AutomationTrigger) ?? 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(outcome.status, 'inscrito')
    if (outcome.status !== 'inscrito') throw new Error('falha ao inscrever fixture')

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, outcome.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))

    return { ruleId, lead, enrollmentId: outcome.enrollmentId, jobs }
  }

  async function evaluateDefault(
    job: typeof schema.messageJobs.$inferSelect,
    overrides: Partial<Parameters<DispatchModule['evaluateAutomationJob']>[0]> = {},
  ) {
    return dispatchMod.evaluateAutomationJob({
      job,
      company: COMPANY_A,
      whatsappProvider: 'uazapi',
      availabilitySchedule: null,
      availabilityScheduleManual: null,
      nativeAvailabilitySchedule: null,
      blockedDates: new Set<string>(),
      lastInboundAt: null,
      now: DEFAULT_NOW,
      ...overrides,
    })
  }

  test('DSP-1: caminho feliz UazAPI texto livre renderiza primeiro_nome, valor em centavos e boleto_url', async () => {
    const { jobs, enrollmentId, ruleId } = await createEnrolledJobs({ mode: 'text' })

    const decision = expectSend(await evaluateDefault(jobs[0]))
    const formatted497 = (49700 / 100).toLocaleString('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    })
    assert.equal(formatted497.replace(/\u00A0/g, ' '), 'R$ 497,00')

    const expectedContent = `Oi, Maria! Seu boleto de ${formatted497} está em aberto: ${FIXTURE_BOLETO_URL}`
    assert.equal(decision.messageType, 'text')
    assert.equal(decision.message.type, 'text')
    assert.equal(decision.message.content, expectedContent)
    assert.equal(decision.historyContent, expectedContent)
    assert.equal(decision.enrollmentId, enrollmentId)
    assert.equal(decision.ruleId, ruleId)
  })

  test('DSP-2: modelo Meta posicional APPROVED devolve values, names undefined e historyContent completo', async () => {
    const components = [
      { type: 'HEADER', format: 'TEXT', text: 'Aviso importante' },
      { type: 'BODY', text: '{{1}} {{2}}' },
      { type: 'FOOTER', text: 'Equipe SAC' },
    ]
    await insertTemplate({
      name: 'boleto_posicional',
      language: 'pt_BR',
      status: 'APPROVED',
      components,
    })

    const { jobs, ruleId } = await createEnrolledJobs({ mode: 'template' })
    const customSnapshot = buildJobSnapshot({
      rule: { id: ruleId, version: 1, triggerEvent: 'boleto_gerado' },
      step: {
        id: jobs[0].automationStepId ?? 1,
        stepKey: TEST_STEP_KEYS[0],
        position: 1,
        delayMinutes: 30,
        messageType: 'template',
        templateName: 'boleto_posicional',
        templateLanguage: 'pt_BR',
        templateVariablesMap: { '1': '{primeiro_nome}', '2': '{boleto_url}' },
        templateSnapshot: {
          name: 'boleto_posicional',
          language: 'pt_BR',
          status: 'APPROVED',
          body: '{{1}} {{2}}',
          components,
        },
        content: null,
      },
      totalSteps: 3,
      eventOccurredAt: TEST_T0,
    })

    const [updatedJob] = await harness.db
      .update(schema.messageJobs)
      .set({ messageSnapshot: customSnapshot })
      .where(eq(schema.messageJobs.id, jobs[0].id))
      .returning()

    const decision = expectSend(
      await evaluateDefault(updatedJob, { whatsappProvider: 'meta' }),
    )
    assert.equal(decision.messageType, 'template')
    assert.equal(decision.message.type, 'template')
    assert.equal(decision.message.templateName, 'boleto_posicional')
    assert.equal(decision.message.templateLanguage, 'pt_BR')
    assert.deepEqual(decision.message.templateVariableValues, ['Maria', FIXTURE_BOLETO_URL])
    assert.equal(decision.message.templateVariableNames, undefined)

    const expectedHistory = renderMetaTemplate(
      components,
      ['Maria', FIXTURE_BOLETO_URL],
      undefined,
    ).content
    assert.equal(decision.historyContent, expectedHistory)
  })

  test('DSP-3: modelo nomeado lê checkout_products.variables na hora do envio', async () => {
    const [product] = await harness.db
      .insert(schema.checkoutProducts)
      .values({
        companyId: COMPANY_A.id,
        platform: 'hotmart',
        externalId: 'PROD-TURMA',
        name: 'Curso Turma',
        variables: { nome_turma: 'T5' },
      })
      .returning()

    const components = [{ type: 'BODY', text: 'Bem-vinda à {{nome_curso}}' }]
    await insertTemplate({
      name: 'modelo_nomeado',
      language: 'pt_BR',
      status: 'APPROVED',
      components,
    })

    const { jobs, ruleId } = await createEnrolledJobs({
      mode: 'template',
      leadOverrides: { productId: product.externalId },
    })
    const snapshot = buildJobSnapshot({
      rule: { id: ruleId, version: 1, triggerEvent: 'boleto_gerado' },
      step: {
        id: jobs[0].automationStepId ?? 1,
        stepKey: TEST_STEP_KEYS[0],
        position: 1,
        delayMinutes: 30,
        messageType: 'template',
        templateName: 'modelo_nomeado',
        templateLanguage: 'pt_BR',
        templateVariablesMap: { nome_curso: '{produto.nome_turma}' },
        templateSnapshot: {
          name: 'modelo_nomeado',
          language: 'pt_BR',
          status: 'APPROVED',
          body: 'Bem-vinda à {{nome_curso}}',
          components,
        },
        content: null,
      },
      totalSteps: 3,
      eventOccurredAt: TEST_T0,
    })
    const [job] = await harness.db
      .update(schema.messageJobs)
      .set({ messageSnapshot: snapshot })
      .where(eq(schema.messageJobs.id, jobs[0].id))
      .returning()

    const firstDecision = expectSend(
      await evaluateDefault(job, { whatsappProvider: 'meta' }),
    )
    assert.deepEqual(firstDecision.message.templateVariableNames, ['nome_curso'])
    assert.deepEqual(firstDecision.message.templateVariableValues, ['T5'])
    assert.equal(firstDecision.historyContent, 'Bem-vinda à T5')

    // Atualiza a variável no banco e reavalia: o envio deve refletir o valor novo imediatamente.
    await harness.db
      .update(schema.checkoutProducts)
      .set({ variables: { nome_turma: 'T6' } })
      .where(eq(schema.checkoutProducts.id, product.id))

    const secondDecision = expectSend(
      await evaluateDefault(job, { whatsappProvider: 'meta' }),
    )
    assert.deepEqual(secondDecision.message.templateVariableNames, ['nome_curso'])
    assert.deepEqual(secondDecision.message.templateVariableValues, ['T6'])
    assert.equal(secondDecision.historyContent, 'Bem-vinda à T6')
  })

  test('DSP-4: modelo ausente, PENDING, REJECTED ou idioma diferente cancela com modelo_nao_aprovado', async () => {
    const { jobs } = await createEnrolledJobs({ mode: 'template' })

    // 1. Ausente
    const missing = expectCancel(
      await evaluateDefault(jobs[0], { whatsappProvider: 'meta' }),
    )
    assert.equal(missing.code, 'modelo_nao_aprovado')

    // 2. PENDING
    await insertTemplate({ name: 'boleto_lembrete_1', language: 'pt_BR', status: 'PENDING' })
    const pending = expectCancel(
      await evaluateDefault(jobs[0], { whatsappProvider: 'meta' }),
    )
    assert.equal(pending.code, 'modelo_nao_aprovado')

    // 3. REJECTED
    await harness.db
      .update(schema.metaMessageTemplates)
      .set({ status: 'REJECTED' })
      .where(eq(schema.metaMessageTemplates.name, 'boleto_lembrete_1'))
    const rejected = expectCancel(
      await evaluateDefault(jobs[0], { whatsappProvider: 'meta' }),
    )
    assert.equal(rejected.code, 'modelo_nao_aprovado')

    // 4. Idioma diferente (APPROVED só em en_US, snapshot pede pt_BR)
    await harness.db
      .delete(schema.metaMessageTemplates)
      .where(eq(schema.metaMessageTemplates.name, 'boleto_lembrete_1'))
    await insertTemplate({ name: 'boleto_lembrete_1', language: 'en_US', status: 'APPROVED' })
    const wrongLang = expectCancel(
      await evaluateDefault(jobs[0], { whatsappProvider: 'meta' }),
    )
    assert.equal(wrongLang.code, 'modelo_nao_aprovado')
  })

  test('DSP-5: compatibilidade de provedor (uazapi+modelo, null=meta, provedor desconhecido)', async () => {
    await insertTemplate({ name: 'boleto_lembrete_1', language: 'pt_BR', status: 'APPROVED' })
    const { jobs: templateJobs } = await createEnrolledJobs({ mode: 'template' })

    // uazapi + template -> provedor_sem_modelo
    const uazTemplate = expectCancel(
      await evaluateDefault(templateJobs[0], { whatsappProvider: 'uazapi' }),
    )
    assert.equal(uazTemplate.code, 'provedor_sem_modelo')

    // null vale 'meta' -> template APPROVED envia
    const nullAsMeta = expectSend(
      await evaluateDefault(templateJobs[0], { whatsappProvider: null }),
    )
    assert.equal(nullAsMeta.messageType, 'template')

    // provedor desconhecido -> provedor_desconhecido
    const unknownProvider = expectCancel(
      await evaluateDefault(templateJobs[0], { whatsappProvider: 'x' }),
    )
    assert.equal(unknownProvider.code, 'provedor_desconhecido')
  })

  test('DSP-6: Meta + texto respeita a janela de 24h a partir de lastInboundAt', async () => {
    const { jobs } = await createEnrolledJobs({ mode: 'text' })

    // Sem inbound -> cancela janela_24h_meta
    const noInbound = expectCancel(
      await evaluateDefault(jobs[0], { whatsappProvider: 'meta', lastInboundAt: null }),
    )
    assert.equal(noInbound.code, 'janela_24h_meta')

    // Inbound há 2 horas -> envia
    const withinWindow = expectSend(
      await evaluateDefault(jobs[0], {
        whatsappProvider: 'meta',
        lastInboundAt: new Date(DEFAULT_NOW.getTime() - 2 * HOUR_MS),
      }),
    )
    assert.equal(withinWindow.messageType, 'text')

    // Inbound há 25 horas -> cancela janela_24h_meta
    const expiredWindow = expectCancel(
      await evaluateDefault(jobs[0], {
        whatsappProvider: 'meta',
        lastInboundAt: new Date(DEFAULT_NOW.getTime() - 25 * HOUR_MS),
      }),
    )
    assert.equal(expiredWindow.code, 'janela_24h_meta')
  })

  test('DSP-7: variável sem valor, modelo sem valor, token desconhecido e texto vazio/gigante', async () => {
    // 1. Texto com boleto_url nulo -> cancelavel com nome da variável e SEM PII
    const { jobs: textJobs, ruleId: textRuleId } = await createEnrolledJobs({
      mode: 'text',
      leadOverrides: { boletoUrl: null, transactionId: 'HP-DSP-7A' },
    })
    const missingBoleto = expectCancel(await evaluateDefault(textJobs[0]))
    assert.equal(missingBoleto.code, 'variavel_sem_valor')
    assert.ok(missingBoleto.reason.includes('{boleto_url}'))
    assert.ok(!missingBoleto.reason.includes(TEST_PHONE))
    assert.ok(!missingBoleto.reason.includes('Maria'))
    assert.ok(!missingBoleto.reason.includes('http'))

    // 2. Modelo com um parâmetro sem valor -> variavel_sem_valor sem PII
    await insertTemplate({ name: 'boleto_lembrete_1', language: 'pt_BR', status: 'APPROVED' })
    const { jobs: tplJobs } = await createEnrolledJobs({
      mode: 'template',
      leadOverrides: { boletoUrl: null, transactionId: 'HP-DSP-7B' },
      ruleOverrides: { companyId: COMPANY_A.id, triggerEvent: 'pix_gerado' },
    })
    const missingTpl = expectCancel(
      await evaluateDefault(tplJobs[0], { whatsappProvider: 'meta' }),
    )
    assert.equal(missingTpl.code, 'variavel_sem_valor')
    assert.ok(missingTpl.reason.includes('{{2}}') || missingTpl.reason.includes('{boleto_url}'))
    assert.ok(!missingTpl.reason.includes(TEST_PHONE))
    assert.ok(!missingTpl.reason.includes('Maria'))

    // 3. Token desconhecido '{xyz}' no texto -> variavel_sem_valor
    const unknownTokenSnap = buildJobSnapshot({
      rule: { id: textRuleId, version: 1, triggerEvent: 'boleto_gerado' },
      step: {
        id: textJobs[0].automationStepId ?? 1,
        stepKey: TEST_STEP_KEYS[0],
        position: 1,
        delayMinutes: 30,
        messageType: 'text',
        templateName: null,
        templateLanguage: null,
        templateVariablesMap: {},
        templateSnapshot: null,
        content: 'Oi {primeiro_nome}, teste {xyz}',
      },
      totalSteps: 3,
      eventOccurredAt: TEST_T0,
    })
    const [unknownJob] = await harness.db
      .update(schema.messageJobs)
      .set({ messageSnapshot: unknownTokenSnap })
      .where(eq(schema.messageJobs.id, textJobs[0].id))
      .returning()
    const unknownDecision = expectCancel(await evaluateDefault(unknownJob))
    assert.equal(unknownDecision.code, 'variavel_sem_valor')
    assert.ok(unknownDecision.reason.includes('{xyz}'))
    assert.ok(!unknownDecision.reason.includes('Maria'))

    // 4. Texto composto só por espaços -> texto_vazio
    const blankSnapshot = { ...unknownTokenSnap, content: '    \n  ' }
    const [blankJob] = await harness.db
      .update(schema.messageJobs)
      .set({ messageSnapshot: blankSnapshot })
      .where(eq(schema.messageJobs.id, textJobs[0].id))
      .returning()
    const blankDecision = expectCancel(await evaluateDefault(blankJob))
    assert.equal(blankDecision.code, 'texto_vazio')

    // 5. Texto que ultrapassa 4096 caracteres após expandir variáveis -> texto_vazio
    const longLeadUrl = 'https://exemplo.com/' + 'a'.repeat(200)
    await harness.db
      .update(schema.recoveryLeads)
      .set({ boletoUrl: longLeadUrl })
      .where(eq(schema.recoveryLeads.id, textJobs[0].leadId!))
    const oversizedSnapshot = buildJobSnapshot({
      rule: { id: textRuleId, version: 1, triggerEvent: 'boleto_gerado' },
      step: {
        id: textJobs[0].automationStepId ?? 1,
        stepKey: TEST_STEP_KEYS[0],
        position: 1,
        delayMinutes: 30,
        messageType: 'text',
        templateName: null,
        templateLanguage: null,
        templateVariablesMap: {},
        templateSnapshot: null,
        content: `${'x'.repeat(4000)} {boleto_url}`,
      },
      totalSteps: 3,
      eventOccurredAt: TEST_T0,
    })
    const [oversizedJob] = await harness.db
      .update(schema.messageJobs)
      .set({ messageSnapshot: oversizedSnapshot })
      .where(eq(schema.messageJobs.id, textJobs[0].id))
      .returning()
    const oversizedDecision = expectCancel(await evaluateDefault(oversizedJob))
    assert.equal(oversizedDecision.code, 'texto_vazio')
  })

  test('DSP-8: regra inativa/sem ativação, inscrição encerrada, empresa divergente, snapshot inválido e lead apagado por CASCADE', async () => {
    const { jobs, ruleId, enrollmentId, lead } = await createEnrolledJobs({ mode: 'text' })

    // Regra 'rascunho', 'pausada', 'arquivada' e 'ativa' sem activated_at
    for (const status of ['rascunho', 'pausada', 'arquivada'] as const) {
      await harness.db
        .update(schema.automationRules)
        .set({ status })
        .where(eq(schema.automationRules.id, ruleId))
      const res = expectCancel(await evaluateDefault(jobs[0]))
      assert.equal(res.code, 'regra_inativa')
    }
    await harness.db
      .update(schema.automationRules)
      .set({ status: 'ativa', activatedAt: null })
      .where(eq(schema.automationRules.id, ruleId))
    assert.equal(expectCancel(await evaluateDefault(jobs[0])).code, 'regra_inativa')

    // Restaura regra ativa
    await harness.db
      .update(schema.automationRules)
      .set({ status: 'ativa', activatedAt: TEST_ACTIVATED_AT })
      .where(eq(schema.automationRules.id, ruleId))

    // Inscrição interrompida -> inscricao_encerrada com stop_reason
    await harness.db
      .update(schema.automationEnrollments)
      .set({ status: 'interrompida', stopReason: 'pagou', stoppedAt: DEFAULT_NOW })
      .where(eq(schema.automationEnrollments.id, enrollmentId))
    const closed = expectCancel(await evaluateDefault(jobs[0]))
    assert.equal(closed.code, 'inscricao_encerrada')
    assert.ok(closed.reason.includes('pagou'))

    // Restaura inscrição ativa
    await harness.db
      .update(schema.automationEnrollments)
      .set({ status: 'ativa', stopReason: null, stoppedAt: null })
      .where(eq(schema.automationEnrollments.id, enrollmentId))

    // Inscrição de outra empresa -> empresa_divergente
    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_B.id}`)
    const wrongCompany = expectCancel(
      await evaluateDefault(jobs[0], { company: COMPANY_B }),
    )
    assert.equal(wrongCompany.code, 'empresa_divergente')

    // Snapshot inválido (campo extra / uuid inválido) -> snapshot_invalido
    const badSnapJob = {
      ...jobs[0],
      messageSnapshot: { ...(jobs[0].messageSnapshot as Record<string, unknown>), campoExtra: true },
    }
    assert.equal(expectCancel(await evaluateDefault(badSnapJob)).code, 'snapshot_invalido')

    // Lead apagado -> job some por ON DELETE CASCADE
    await harness.db.delete(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, lead.id))
    const remainingJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, jobs[0].id))
    assert.equal(remainingJobs.length, 0)
  })

  test('DSP-9: opt-out de outro lead do mesmo telefone em 12 dígitos fecha a inscrição e cancela todos os pendentes', async () => {
    const { jobs, enrollmentId } = await createEnrolledJobs({ mode: 'text' })

    // Outro lead do mesmo telefone sem o 9 (12 dígitos) marcado com opt-out
    await insertLead({
      phone: '551199990001',
      transactionId: 'HP-DSP-9-OPTOUT',
      whatsappConsentStatus: 'opted_out',
    })

    const decision = expectCancel(await evaluateDefault(jobs[0]))
    assert.equal(decision.code, 'opt_out')
    assert.equal(decision.stop, 'opt_out')

    const [enr] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrollmentId))
    assert.equal(enr.status, 'interrompida')
    assert.equal(enr.stopReason, 'opt_out')

    const enrJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
    assert.equal(enrJobs.length, 3)
    for (const j of enrJobs) {
      assert.equal(j.status, 'cancelled')
      assert.ok(j.error?.startsWith('[opt_out]'))
    }
  })

  test('DSP-10: releitura de pagou (transação/produto/S1/flag), reembolso e respondeu', async () => {
    // (a) Pagou pela mesma transação -> cancel stop 'pagou'
    {
      const { jobs, enrollmentId } = await createEnrolledJobs({
        leadOverrides: { transactionId: 'HP-DSP-10A', productId: 'P1' },
      })
      await insertLead({
        eventType: 'compra_aprovada',
        transactionId: 'HP-DSP-10A',
        productId: 'P1',
        createdAt: new Date(TEST_T0.getTime() + 5 * MINUTE_MS),
      })
      const res = expectCancel(await evaluateDefault(jobs[0]))
      assert.equal(res.code, 'pagou')
      assert.equal(res.stop, 'pagou')
      const [enr] = await harness.db
        .select()
        .from(schema.automationEnrollments)
        .where(eq(schema.automationEnrollments.id, enrollmentId))
      assert.equal(enr.status, 'interrompida')
      assert.equal(enr.stopReason, 'pagou')
    }

    // (b) Compra aprovada de OUTRO produto do mesmo telefone NÃO cancela (S1)
    {
      // A compra aprovada do caso (a) é do MESMO produto e telefone: limpa para não contaminar este caso.
      await harness.pg.exec('TRUNCATE message_jobs, automation_enrollments, recovery_leads RESTART IDENTITY CASCADE')
      const { jobs, ruleId } = await createEnrolledJobs({
        leadOverrides: { transactionId: 'HP-DSP-10B', productId: 'P1' },
        ruleOverrides: { companyId: COMPANY_A.id, triggerEvent: 'pix_gerado' },
      })
      await insertLead({
        eventType: 'compra_aprovada',
        transactionId: 'HP-DSP-10B-OUTRO',
        productId: 'P2',
        createdAt: new Date(TEST_T0.getTime() + 5 * MINUTE_MS),
      })
      expectSend(await evaluateDefault(jobs[0]))

      // Agora compra aprovada do MESMO produto P1 (outra transação, criada depois do evento) -> cancela
      await insertLead({
        eventType: 'compra_aprovada',
        transactionId: 'HP-DSP-10B-MESMO',
        productId: 'P1',
        createdAt: new Date(TEST_T0.getTime() + 6 * MINUTE_MS),
      })
      const paidSameProduct = expectCancel(await evaluateDefault(jobs[0]))
      assert.equal(paidSameProduct.code, 'pagou')
      assert.equal(paidSameProduct.stop, 'pagou')

      // Contraprova: com stop_on.pagamento = false não cancela
      await harness.db
        .update(schema.automationRules)
        .set({ stopOn: { pagamento: false, reembolso: true, resposta: false } })
        .where(eq(schema.automationRules.id, ruleId))
      const { jobs: jobsFlagOff } = await createEnrolledJobs({
        leadOverrides: { transactionId: 'HP-DSP-10C', productId: 'P1' },
        ruleOverrides: {
          companyId: COMPANY_A.id,
          triggerEvent: 'cartao_recusado',
          stopOn: { pagamento: false, reembolso: true, resposta: false },
        },
      })
      await insertLead({
        eventType: 'compra_aprovada',
        transactionId: 'HP-DSP-10C',
        productId: 'P1',
        createdAt: new Date(TEST_T0.getTime() + 5 * MINUTE_MS),
      })
      expectSend(await evaluateDefault(jobsFlagOff[0]))
    }

    // (c) Reembolso (lead 'disputa' da mesma transação) -> cancel stop 'reembolso'
    {
      const { jobs } = await createEnrolledJobs({
        leadOverrides: { transactionId: 'HP-DSP-10D', productId: 'P3' },
        ruleOverrides: { companyId: COMPANY_A.id, triggerEvent: 'compra_aprovada' },
      })
      await insertLead({
        eventType: 'disputa',
        transactionId: 'HP-DSP-10D',
        productId: 'P3',
        createdAt: new Date(TEST_T0.getTime() + 5 * MINUTE_MS),
      })
      const refund = expectCancel(await evaluateDefault(jobs[0]))
      assert.equal(refund.code, 'reembolso')
      assert.equal(refund.stop, 'reembolso')
    }

    // (d) Respondeu (stop_on.resposta = true e inbound depois do evento) -> cancel stop 'respondeu'
    {
      const { jobs } = await createEnrolledJobs({
        leadOverrides: { transactionId: 'HP-DSP-10E', productId: 'P4' },
        ruleOverrides: {
          companyId: COMPANY_A.id,
          triggerEvent: 'compra_cancelada',
          stopOn: { pagamento: true, reembolso: true, resposta: true },
        },
      })
      // Inbound ANTERIOR ao evento não para
      await harness.db.insert(schema.whatsappMessages).values({
        companyId: COMPANY_A.id,
        phone: TEST_PHONE,
        direction: 'inbound',
        content: 'oi anterior',
        createdAt: new Date(TEST_T0.getTime() - 10 * MINUTE_MS),
      })
      expectSend(await evaluateDefault(jobs[0]))

      // Inbound POSTERIOR ao evento (mesmo em 12 dígitos) para
      await harness.db.insert(schema.whatsappMessages).values({
        companyId: COMPANY_A.id,
        phone: '551199990001',
        direction: 'inbound',
        content: 'tenho dúvida',
        createdAt: new Date(TEST_T0.getTime() + 5 * MINUTE_MS),
      })
      const replied = expectCancel(await evaluateDefault(jobs[0]))
      assert.equal(replied.code, 'respondeu')
      assert.equal(replied.stop, 'respondeu')
    }
  })

  test('DSP-11: ordem dos passos e espaçamento de 5 min (inclusive pulando passo 2 desligado)', async () => {
    const { jobs } = await createEnrolledJobs({ mode: 'text' })
    const step1 = jobs[0]
    const step2 = jobs[1]
    const step3 = jobs[2]

    // Passo 2 com passo 1 ainda 'pending' -> adia 5 min
    const waitingPending = expectDefer(await evaluateDefault(step2))
    assert.equal(waitingPending.code, 'aguardando_passo_anterior')
    assert.equal(
      waitingPending.retryAt.toISOString(),
      new Date(DEFAULT_NOW.getTime() + 5 * MINUTE_MS).toISOString(),
    )

    // Passo 1 'sent' há 2 min -> adia até sent_at + 5 min
    const sent2mAgo = new Date(DEFAULT_NOW.getTime() - 2 * MINUTE_MS)
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: sent2mAgo })
      .where(eq(schema.messageJobs.id, step1.id))
    const waitingSpacing = expectDefer(await evaluateDefault(step2))
    assert.equal(waitingSpacing.code, 'aguardando_passo_anterior')
    assert.equal(
      waitingSpacing.retryAt.toISOString(),
      new Date(sent2mAgo.getTime() + 5 * MINUTE_MS).toISOString(),
    )

    // Passo 1 'sent' há 10 min -> passo 2 liberado ('send')
    const sent10mAgo = new Date(DEFAULT_NOW.getTime() - 10 * MINUTE_MS)
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: sent10mAgo })
      .where(eq(schema.messageJobs.id, step1.id))
    expectSend(await evaluateDefault(step2))

    // Passo 2 'cancelled' e passo 1 'failed' -> passo 3 (position 3) liberado ('send')
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'failed', error: 'erro provedor' })
      .where(eq(schema.messageJobs.id, step1.id))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'cancelled', error: '[variavel_sem_valor] faltando' })
      .where(eq(schema.messageJobs.id, step2.id))
    expectSend(await evaluateDefault(step3))
  })

  test('DSP-12: limite 24h conta só envios do motor do mesmo telefone e empresa (ignora legado e outras empresas)', async () => {
    // Inscrição alvo (max = 2)
    const { jobs: targetJobs } = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-DSP-12-TARGET', productId: 'P1' },
      ruleOverrides: { companyId: COMPANY_A.id, maxPerContact24h: 2 },
    })

    // 1) Envios que NÃO podem contar: outro telefone, outra empresa e job legado do mesmo telefone
    const legacyLead = await insertLead({
      phone: TEST_PHONE,
      transactionId: 'HP-DSP-12-LEGADO',
      productId: 'P9',
    })
    await harness.db.insert(schema.messageJobs).values([
      {
        leadId: legacyLead.id,
        scheduledFor: new Date(DEFAULT_NOW.getTime() - HOUR_MS),
        sentAt: new Date(DEFAULT_NOW.getTime() - HOUR_MS),
        status: 'sent',
        automationEnrollmentId: null,
      },
      {
        leadId: legacyLead.id,
        scheduledFor: new Date(DEFAULT_NOW.getTime() - 2 * HOUR_MS),
        sentAt: new Date(DEFAULT_NOW.getTime() - 2 * HOUR_MS),
        status: 'sent',
        automationEnrollmentId: null,
      },
    ])

    const otherPhoneEnr = await createEnrolledJobs({
      leadOverrides: { phone: TEST_PHONE_ALT, transactionId: 'HP-DSP-12-OTHER-PHONE', productId: 'P2' },
      ruleOverrides: { companyId: COMPANY_A.id, triggerEvent: 'pix_gerado' },
    })
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: new Date(DEFAULT_NOW.getTime() - HOUR_MS) })
      .where(eq(schema.messageJobs.id, otherPhoneEnr.jobs[0].id))

    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_B.id}`)
    const otherCompanyEnr = await createEnrolledJobs({
      company: COMPANY_B,
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-DSP-12-OTHER-CO', productId: 'P1' },
      ruleOverrides: { companyId: COMPANY_B.id },
    })
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: new Date(DEFAULT_NOW.getTime() - HOUR_MS) })
      .where(eq(schema.messageJobs.id, otherCompanyEnr.jobs[0].id))

    // Ainda dentro do limite -> envia
    expectSend(await evaluateDefault(targetJobs[0]))

    // 2) Agora adiciona 2 envios reais do motor para o mesmo telefone em inscrições diferentes (T-1h e T-2h)
    const sent1hAgo = new Date(DEFAULT_NOW.getTime() - HOUR_MS)
    const sent2hAgo = new Date(DEFAULT_NOW.getTime() - 2 * HOUR_MS)

    const enrA = await createEnrolledJobs({
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-DSP-12-A', productId: 'P3' },
      ruleOverrides: { companyId: COMPANY_A.id, triggerEvent: 'cartao_recusado' },
    })
    const enrB = await createEnrolledJobs({
      leadOverrides: { phone: '551199990001', transactionId: 'HP-DSP-12-B', productId: 'P4' },
      ruleOverrides: { companyId: COMPANY_A.id, triggerEvent: 'compra_cancelada' },
    })
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: sent1hAgo })
      .where(eq(schema.messageJobs.id, enrA.jobs[0].id))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'sent', sentAt: sent2hAgo })
      .where(eq(schema.messageJobs.id, enrB.jobs[0].id))

    const limited = expectDefer(await evaluateDefault(targetJobs[0]))
    assert.equal(limited.code, 'limite_24h')
    assert.equal(
      limited.retryAt.toISOString(),
      new Date(sent2hAgo.getTime() + DAY_MS).toISOString(),
    )

    // 3) Borda exata: envio feito 24h antes do now já saiu da janela (exclusivo), o de 1h atrás ainda conta.
    await harness.db
      .update(schema.messageJobs)
      .set({ sentAt: new Date(DEFAULT_NOW.getTime() - DAY_MS) })
      .where(eq(schema.messageJobs.id, enrB.jobs[0].id))
    await harness.db
      .update(schema.messageJobs)
      .set({ sentAt: sent1hAgo })
      .where(eq(schema.messageJobs.id, enrA.jobs[0].id))
    expectSend(await evaluateDefault(targetJobs[0]))
  })

  test('DSP-13: horário da empresa, piso 08h-21h, bloqueios, send_window, agenda nativa e janela vazia cancela (R2)', async () => {
    const { jobs, ruleId } = await createEnrolledJobs({ mode: 'text' })

    // Domingo 10:00 Brasília com grade padrão -> adia para segunda 08:00 Brasília
    const sunday10 = new Date('2026-12-06T13:00:00.000Z')
    const monday08 = '2026-12-07T11:00:00.000Z'
    const sunRes = expectDefer(await evaluateDefault(jobs[0], { now: sunday10 }))
    assert.equal(sunRes.code, 'fora_da_janela')
    assert.equal(sunRes.retryAt.toISOString(), monday08)

    // Sábado 10:00 Brasília -> adia para segunda 08:00 Brasília
    const saturday10 = new Date('2026-12-05T13:00:00.000Z')
    const satRes = expectDefer(await evaluateDefault(jobs[0], { now: saturday10 }))
    assert.equal(satRes.code, 'fora_da_janela')
    assert.equal(satRes.retryAt.toISOString(), monday08)

    // Segunda 10:00 Brasília -> envia
    expectSend(await evaluateDefault(jobs[0], { now: TEST_T0 }))

    // Segunda 22:00 Brasília com grade 00:00-23:59 -> piso S3 adia para terça 08:00 Brasília
    const fullSchedule = {
      segunda: [{ inicio: '00:00', fim: '23:59' }],
      terca: [{ inicio: '00:00', fim: '23:59' }],
      quarta: [{ inicio: '00:00', fim: '23:59' }],
      quinta: [{ inicio: '00:00', fim: '23:59' }],
      sexta: [{ inicio: '00:00', fim: '23:59' }],
      sabado: [{ inicio: '00:00', fim: '23:59' }],
      domingo: [{ inicio: '00:00', fim: '23:59' }],
      timezone: 'America/Sao_Paulo',
      duracaoSlotMinutos: 30,
    }
    const monday22 = new Date('2026-12-08T01:00:00.000Z')
    const tuesday08 = '2026-12-08T11:00:00.000Z'
    const lateRes = expectDefer(
      await evaluateDefault(jobs[0], { now: monday22, availabilitySchedule: fullSchedule }),
    )
    assert.equal(lateRes.code, 'fora_da_janela')
    assert.equal(lateRes.retryAt.toISOString(), tuesday08)

    // Data em agenda_blocked_dates (2026-12-07) -> adia para 2026-12-08 08:00 Brasília
    const blockedRes = expectDefer(
      await evaluateDefault(jobs[0], {
        now: TEST_T0,
        blockedDates: new Set<string>(['2026-12-07']),
      }),
    )
    assert.equal(blockedRes.code, 'fora_da_janela')
    assert.equal(blockedRes.retryAt.toISOString(), tuesday08)

    // send_window da regra (seg-sex 09:00-12:00) vence grade da empresa (08:00-12:00) às 08:30
    await harness.db
      .update(schema.automationRules)
      .set({ sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '12:00' } })
      .where(eq(schema.automationRules.id, ruleId))
    const monday0830 = new Date('2026-12-07T11:30:00.000Z')
    const monday0900 = '2026-12-07T12:00:00.000Z'
    const winRes = expectDefer(await evaluateDefault(jobs[0], { now: monday0830 }))
    assert.equal(winRes.code, 'fora_da_janela')
    assert.equal(winRes.retryAt.toISOString(), monday0900)

    // Janela sem NENHUMA faixa válida (ex.: 22:00-23:00 recortada pelo piso 08h-21h -> todos os dias nulos)
    // NUNCA adia para sempre: deve CANCELAR com fora_da_janela (risco R2).
    await harness.db
      .update(schema.automationRules)
      .set({ sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '22:00', fim: '23:00' } })
      .where(eq(schema.automationRules.id, ruleId))
    const emptyWindow = expectCancel(await evaluateDefault(jobs[0], { now: TEST_T0 }))
    assert.equal(emptyWindow.code, 'fora_da_janela')

    // Dr. Lucas e Gramado usam grade nativa via resolveCompanyDispatchSchedule igual ao legado
    const nativeOnly = {
      segunda: [{ inicio: '14:00', fim: '18:00' }],
      terca: [{ inicio: '14:00', fim: '18:00' }],
      quarta: null,
      quinta: null,
      sexta: null,
      sabado: null,
      domingo: null,
      timezone: 'America/Sao_Paulo',
      duracaoSlotMinutos: 30,
    }
    const storedDifferent = {
      segunda: [{ inicio: '08:00', fim: '12:00' }],
      terca: null,
      quarta: null,
      quinta: null,
      sexta: null,
      sabado: null,
      domingo: null,
      timezone: 'America/Sao_Paulo',
      duracaoSlotMinutos: 30,
    }

    const { jobs: gramadoJobs } = await createEnrolledJobs({
      company: COMPANY_GRAMADO,
      leadOverrides: { transactionId: 'HP-GRAMADO-1' },
      ruleOverrides: { companyId: COMPANY_GRAMADO.id },
    })
    // Gramado ignora manualOverride=true (sem write-through Hermes) e usa grade nativa (14:00-18:00): às 10:00 adia para 14:00
    const gramadoRes = expectDefer(
      await evaluateDefault(gramadoJobs[0], {
        company: COMPANY_GRAMADO,
        availabilitySchedule: storedDifferent,
        availabilityScheduleManual: true,
        nativeAvailabilitySchedule: nativeOnly,
        now: TEST_T0,
      }),
    )
    assert.equal(gramadoRes.code, 'fora_da_janela')
    assert.equal(gramadoRes.retryAt.toISOString(), '2026-12-07T17:00:00.000Z')

    const { jobs: drLucasJobs } = await createEnrolledJobs({
      company: COMPANY_DRLUCAS,
      leadOverrides: { transactionId: 'HP-DRLUCAS-1' },
      ruleOverrides: { companyId: COMPANY_DRLUCAS.id },
    })
    // Dr. Lucas sem manualOverride usa grade nativa (14:00-18:00) -> adia às 10:00; com manualOverride=true usa stored (08:00-12:00) -> envia às 10:00
    const drLucasNative = expectDefer(
      await evaluateDefault(drLucasJobs[0], {
        company: COMPANY_DRLUCAS,
        availabilitySchedule: storedDifferent,
        availabilityScheduleManual: false,
        nativeAvailabilitySchedule: nativeOnly,
        now: TEST_T0,
      }),
    )
    assert.equal(drLucasNative.code, 'fora_da_janela')
    assert.equal(drLucasNative.retryAt.toISOString(), '2026-12-07T17:00:00.000Z')

    expectSend(
      await evaluateDefault(drLucasJobs[0], {
        company: COMPANY_DRLUCAS,
        availabilitySchedule: storedDifferent,
        availabilityScheduleManual: true,
        nativeAvailabilitySchedule: nativeOnly,
        now: TEST_T0,
      }),
    )
  })

  test('DSP-14: variável AUTOMATION_ENGINE_COMPANY_IDS vazia cancela com motor_desligado e ZERO consultas', async () => {
    const { jobs } = await createEnrolledJobs({ mode: 'text' })

    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()

    const decision = expectCancel(await evaluateDefault(jobs[0]))
    assert.equal(decision.code, 'motor_desligado')
    assert.equal(harness.getDbCallCount(), 0)
    assert.equal(harness.getQueryCount(), 0)
  })

  test('DSP-15: PRÉVIA = ENVIO para 5 leads (boleto, pix, cartão, aprovada, cancelada), texto, modelo e POST /api/automacoes/previa', async () => {
    const [product] = await harness.db
      .insert(schema.checkoutProducts)
      .values({
        companyId: COMPANY_A.id,
        platform: 'hotmart',
        externalId: 'PROD-PREVIA',
        name: 'Mentoria Completa',
        variables: { link_grupo: 'https://chat.exemplo/turma5' },
      })
      .returning()

    const produtoVars = { link_grupo: 'https://chat.exemplo/turma5' }

    const scenarios: Array<{
      trigger: AutomationTrigger
      eventType: string
      textContent: string
      templateName: string
      templateBody: string
      templateVars: Record<string, string>
      leadOverrides: Partial<typeof schema.recoveryLeads.$inferInsert>
      previaUsesRealLead: boolean
    }> = [
      {
        trigger: 'boleto_gerado',
        eventType: 'boleto',
        textContent:
          'Oi {nome}, seu boleto de {valor} para {produto} está aqui: {boleto_url} — grupo {produto.link_grupo}',
        templateName: 'tpl_previa_boleto',
        templateBody: 'Oi {{1}}, boleto de {{2}} em {{3}}',
        templateVars: { '1': '{primeiro_nome}', '2': '{valor}', '3': '{boleto_url}' },
        leadOverrides: {
          transactionId: 'HP-PREV-BOL',
          boletoUrl: 'https://exemplo.com/boleto/987654?token=segredo',
        },
        previaUsesRealLead: true,
      },
      {
        trigger: 'pix_gerado',
        eventType: 'pix',
        textContent:
          'Oi {nome}, seu Pix de {valor} para {produto}: {pix_codigo} ({produto.link_grupo})',
        templateName: 'tpl_previa_pix',
        templateBody: 'Olá {{1}}, código Pix {{2}}',
        templateVars: { '1': '{primeiro_nome}', '2': '{pix_codigo}' },
        leadOverrides: {
          transactionId: 'HP-PREV-PIX',
          paymentType: 'pix',
          pixCode: '00020126580014BR.GOV.BCB.PIX0136chave-real-pix',
        },
        previaUsesRealLead: true,
      },
      {
        trigger: 'cartao_recusado',
        eventType: 'cartao_recusado',
        textContent:
          'Oi {nome}, o cartão na transação {transacao} de {produto} ({valor}) foi recusado. Suporte: {produto.link_grupo}',
        templateName: 'tpl_previa_cartao',
        templateBody: 'Oi {{1}}, pedido {{2}} de {{3}}',
        templateVars: { '1': '{primeiro_nome}', '2': '{transacao}', '3': '{produto}' },
        leadOverrides: {
          transactionId: 'HP-PREV-CARD',
          paymentType: 'credit_card',
        },
        previaUsesRealLead: true,
      },
      {
        trigger: 'compra_aprovada',
        eventType: 'compra_aprovada',
        textContent:
          'Parabéns {nome}! Sua compra {transacao} de {produto} ({valor}) foi aprovada. Acesse: {produto.link_grupo}',
        templateName: 'tpl_previa_aprovada',
        templateBody: 'Parabéns {{1}}! Acesse {{2}}',
        templateVars: { '1': '{primeiro_nome}', '2': '{produto.link_grupo}' },
        leadOverrides: {
          transactionId: 'HP-PREV-APROV',
          approvedDate: TEST_T0,
          paymentType: 'credit_card',
        },
        previaUsesRealLead: true,
      },
      {
        trigger: 'compra_cancelada',
        eventType: 'cartao_recusado',
        textContent:
          'Oi {nome}, sua compra {transacao} de {produto} ({valor}) foi cancelada. Dúvidas: {produto.link_grupo}',
        templateName: 'tpl_previa_cancelada',
        templateBody: 'Oi {{1}}, pedido {{2}} cancelado',
        templateVars: { '1': '{primeiro_nome}', '2': '{transacao}' },
        leadOverrides: {
          transactionId: 'HP-PREV-CANC',
          paymentType: 'credit_card',
        },
        previaUsesRealLead: false,
      },
    ]

    for (const sc of scenarios) {
      await insertTemplate({
        name: sc.templateName,
        language: 'pt_BR',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: sc.templateBody }],
      })

      // 1. Etapa de texto
      const { jobs: textJobs, lead, ruleId: textRuleId } = await createEnrolledJobs({
        mode: 'text',
        leadOverrides: {
          eventType: sc.eventType,
          productId: product.externalId,
          productName: product.name,
          ...sc.leadOverrides,
        },
        ruleOverrides: {
          companyId: COMPANY_A.id,
          triggerEvent: sc.trigger,
          stopOn: { pagamento: false, reembolso: false, resposta: false },
          maxPerContact24h: 5,
        },
      })

      const textSnap = buildJobSnapshot({
        rule: { id: textRuleId, version: 1, triggerEvent: sc.trigger },
        step: {
          id: textJobs[0].automationStepId ?? 1,
          stepKey: TEST_STEP_KEYS[0],
          position: 1,
          delayMinutes: 30,
          messageType: 'text',
          templateName: null,
          templateLanguage: null,
          templateVariablesMap: {},
          templateSnapshot: null,
          content: sc.textContent,
        },
        totalSteps: 3,
        eventOccurredAt: TEST_T0,
      })
      const [textJob] = await harness.db
        .update(schema.messageJobs)
        .set({ messageSnapshot: textSnap })
        .where(eq(schema.messageJobs.id, textJobs[0].id))
        .returning()

      const sendTextDecision = expectSend(await evaluateDefault(textJob))
      const etapaTexto: Step = {
        chave: TEST_STEP_KEYS[0],
        esperarMinutos: 30,
        ativo: true,
        tipo: 'texto',
        texto: sc.textContent,
      }
      const previewUnmasked = renderAutomationStep(
        etapaTexto,
        null,
        leadRowToTemplateLead(lead),
        produtoVars,
      )
      assert.equal(sendTextDecision.message.content, previewUnmasked.texto)

      // 2. Etapa de modelo Meta
      const tplSnap = buildJobSnapshot({
        rule: { id: textRuleId, version: 1, triggerEvent: sc.trigger },
        step: {
          id: textJobs[1].automationStepId ?? 2,
          stepKey: TEST_STEP_KEYS[1],
          position: 1,
          delayMinutes: 30,
          messageType: 'template',
          templateName: sc.templateName,
          templateLanguage: 'pt_BR',
          templateVariablesMap: sc.templateVars,
          templateSnapshot: {
            name: sc.templateName,
            language: 'pt_BR',
            status: 'APPROVED',
            body: sc.templateBody,
            components: [{ type: 'BODY', text: sc.templateBody }],
          },
          content: null,
        },
        totalSteps: 3,
        eventOccurredAt: TEST_T0,
      })
      const [tplJob] = await harness.db
        .update(schema.messageJobs)
        .set({ messageSnapshot: tplSnap })
        .where(eq(schema.messageJobs.id, textJobs[1].id))
        .returning()
      // Marca passo 1 como cancelled para o passo 2 (com position 1) ser avaliado livremente
      await harness.db
        .update(schema.messageJobs)
        .set({ status: 'cancelled' })
        .where(eq(schema.messageJobs.id, textJobs[0].id))

      const sendTplDecision = expectSend(
        await evaluateDefault(tplJob, { whatsappProvider: 'meta' }),
      )
      const etapaModelo: Step = {
        chave: TEST_STEP_KEYS[1],
        esperarMinutos: 30,
        ativo: true,
        tipo: 'modelo',
        modelo: {
          nome: sc.templateName,
          idioma: 'pt_BR',
          variaveis: sc.templateVars,
        },
      }
      const previewTemplateUnmasked = renderAutomationStep(
        etapaModelo,
        sc.templateBody,
        leadRowToTemplateLead(lead),
        produtoVars,
      )
      const filledBody = renderMetaTemplateBody(
        sc.templateBody,
        sendTplDecision.message.templateVariableValues,
        sendTplDecision.message.templateVariableNames,
      )
      assert.equal(filledBody, previewTemplateUnmasked.texto)
      assert.equal(sendTplDecision.historyContent, previewTemplateUnmasked.texto)

      // 3. Rota POST /api/automacoes/previa com o mesmo lead mascarado
      const req = new NextRequest('http://localhost/api/automacoes/previa', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          gatilho: {
            plataforma: 'hotmart',
            evento: sc.trigger,
            produtoIds: [product.id],
          },
          fonte: 'auto',
          etapa: etapaTexto,
        }),
      })
      const res = await previaRoute.POST(req)
      assert.equal(res.status, 200)
      const body = (await res.json()) as {
        exemplo: { origem: string; campos: Record<string, string | null> }
        variaveisProduto: Record<string, string>
        renderizado?: { texto: string }
      }
      assert.ok(body.renderizado)

      if (sc.previaUsesRealLead) {
        assert.equal(body.exemplo.origem, 'lead_real')
        const expectedMaskedPreview = renderAutomationStep(
          etapaTexto,
          null,
          maskLeadForPreview(lead),
          produtoVars,
        ).texto
        assert.equal(body.renderizado.texto, expectedMaskedPreview)
        // Partes não mascaradas (valor, produto, link do grupo) permanecem idênticas ao envio
        assert.ok(body.renderizado.texto.includes(product.name!))
        assert.ok(body.renderizado.texto.includes(produtoVars.link_grupo))
        assert.ok(!body.renderizado.texto.includes(TEST_LEAD_NAME))
      } else {
        // compra_cancelada usa sempre lead fictício na prévia (contrato example-lead.ts)
        assert.equal(body.exemplo.origem, 'ficticio')
        const expectedFicticio = renderAutomationStep(
          etapaTexto,
          null,
          body.exemplo.campos,
          body.variaveisProduto,
        ).texto
        assert.equal(body.renderizado.texto, expectedFicticio)
      }
    }
  })

  test('DSP-16: nenhuma decisão send ou defer escreve em recovery_leads, message_jobs de outras inscrições ou sequence_messages', async () => {
    const [seq] = await harness.db
      .insert(schema.recoverySequences)
      .values({ companyId: COMPANY_A.id, eventType: 'boleto', name: 'Seq Legada', isActive: true })
      .returning()
    await harness.db.insert(schema.sequenceMessages).values({
      sequenceId: seq.id,
      order: 1,
      delayMinutes: 30,
      messageType: 'text',
      content: 'Mensagem legada intacta',
      isActive: true,
    })

    const enr1 = await createEnrolledJobs({
      leadOverrides: { transactionId: 'HP-DSP-16-1', productId: 'P1' },
    })
    const enr2 = await createEnrolledJobs({
      leadOverrides: { phone: TEST_PHONE_ALT, transactionId: 'HP-DSP-16-2', productId: 'P2' },
      ruleOverrides: { companyId: COMPANY_A.id, triggerEvent: 'pix_gerado' },
    })

    const snapshotTables = async (pg: TypedPg) => ({
      leads: (await pg.query('SELECT * FROM recovery_leads ORDER BY id')).rows,
      otherJobs: (
        await pg.query(
          'SELECT * FROM message_jobs WHERE automation_enrollment_id IS DISTINCT FROM $1 ORDER BY id',
          [enr1.enrollmentId],
        )
      ).rows,
      seqMsgs: (await pg.query('SELECT * FROM sequence_messages ORDER BY id')).rows,
    })

    const beforeState = await snapshotTables(harness.pg)

    // Caso 'send'
    expectSend(await evaluateDefault(enr1.jobs[0]))
    assert.deepEqual(await snapshotTables(harness.pg), beforeState)

    // Caso 'defer' (fora da janela no domingo)
    expectDefer(
      await evaluateDefault(enr1.jobs[0], { now: new Date('2026-12-06T13:00:00.000Z') }),
    )
    assert.deepEqual(await snapshotTables(harness.pg), beforeState)

    // Confirma que a outra inscrição também não sofreu alteração
    const [enr2Row] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enr2.enrollmentId))
    assert.equal(enr2Row.status, 'ativa')
  })
})
