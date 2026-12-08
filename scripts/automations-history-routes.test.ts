import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextResponse } from 'next/server'
import {
  AUTOMATION_BLOCK_CODES,
  AUTOMATION_JOB_TYPE,
  type AutomationBlockCode,
  type AutomationStopReason,
} from '../src/lib/automations/constants'
import * as historyCursorLib from '../src/lib/automations/history-cursor'
import {
  HISTORY_BLOCKED_CODES,
  HISTORY_CODE_LABELS,
} from '../src/lib/automations/history-labels'
import type {
  AutomationCountersResponse,
  AutomationHistoryResponse,
  HistoryGrupo,
} from '../src/lib/automations/history-types'
import * as schema from '../src/lib/db/schema'
import {
  createAutomationEngineHarness,
  seedBoletoRuleFixture,
  TEST_ACTIVATED_AT,
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_PHONE_ALT,
  TEST_STEP_KEYS,
  TEST_T0,
  type TypedPg,
} from './automations-engine-harness'

// Libera 'server-only' no runner node:test (mesmo padrão de scripts/automations-activation-routes.test.ts).
const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(
  dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')),
)
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (
  specifier: string,
  options: { namedExports: Record<string, unknown> },
) => void

const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

class MockAuthError extends Error {
  readonly status = 401
  constructor(message = 'Não autenticado') {
    super(message)
    this.name = 'AuthError'
  }
}

class MockForbiddenError extends Error {
  readonly status = 403
  constructor(message = 'Acesso negado: requer administrador da empresa') {
    super(message)
    this.name = 'ForbiddenError'
  }
}

function mockForbiddenResponse(message?: string): NextResponse {
  return NextResponse.json(
    { error: message ?? 'Acesso negado: requer administrador da empresa' },
    { status: 403 },
  )
}

type RoleName = 'membro' | 'admin' | 'platform_admin'

const ROLE_RANK: Record<RoleName, number> = {
  membro: 1,
  admin: 2,
  platform_admin: 3,
}

type MockAccess = {
  company: { id: number; name: string; slug: string }
  user: { id: string; displayName?: string | null; primaryEmail?: string | null }
  role: RoleName
  memberId: number | null
}

const COMPANY_A_ID = 5329
const COMPANY_B_ID = 5330
const COMPANY_ISABELA_ID = 5331
const DAY_MS = 24 * 60 * 60_000
const HOUR_MS = 60 * 60_000

const MARKER_RULE_B = 'REGRA-B-SEGREDO'
const MARKER_LEAD_B = 'Joana Marcadora'
const MARKER_PRODUCT_B = 'Produto Secreto B'

let authHandler: (minimum: string) => Promise<MockAccess>

function asCompany(companyId: number, slug: string, role: RoleName = 'admin') {
  authHandler = async (minimum: string) => {
    const currentRank = ROLE_RANK[role]
    const requiredRank = ROLE_RANK[minimum as RoleName] ?? 99
    if (currentRank < requiredRank) {
      throw new MockForbiddenError()
    }
    return {
      company: { id: companyId, name: `Empresa ${slug}`, slug },
      user: {
        id: `user-${slug}-${role}`,
        displayName: `Operador ${slug}`,
        primaryEmail: `operador-${slug}@exemplo.com`,
      },
      role,
      memberId: role === 'platform_admin' ? null : companyId,
    }
  }
}

mockModule('@/lib/auth', {
  namedExports: {
    AuthError: MockAuthError,
    ForbiddenError: MockForbiddenError,
    forbiddenResponse: mockForbiddenResponse,
    requireCompanyRole: (minimum: string) => authHandler(minimum),
  },
})

function idContext(id: string | number): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id: String(id) }) }
}

function getRequest(pathWithQuery: string): Request {
  return new Request(`http://localhost${pathWithQuery}`, { method: 'GET' })
}

let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
let pg: TypedPg

let historicoRoute: typeof import('../src/app/api/automacoes/[id]/historico/route')
let contadoresRoute: typeof import('../src/app/api/automacoes/contadores/route')
let historyRepo: typeof import('../src/lib/automations/history-repository')
let enrollMod: typeof import('../src/lib/automations/enroll')
let dispatchMod: typeof import('../src/lib/automations/dispatch')

async function resetMutableTables() {
  await pg.exec(`
    DELETE FROM message_jobs;
    DELETE FROM automation_enrollments;
    DELETE FROM automation_steps;
    DELETE FROM automation_rules;
    DELETE FROM sac_audit_events;
    DELETE FROM recovery_leads;
    DELETE FROM whatsapp_messages;
  `)
}

async function getAllTableCounts(): Promise<Record<string, number>> {
  const tables = [
    'automation_rules',
    'automation_steps',
    'automation_enrollments',
    'message_jobs',
    'sac_audit_events',
    'recovery_leads',
    'whatsapp_messages',
  ] as const
  const counts: Record<string, number> = {}
  for (const table of tables) {
    const res = await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM ${table}`)
    counts[table] = Number(res.rows[0]?.total ?? 0)
  }
  return counts
}

interface SeedLeadOptions {
  companyId: number
  phone?: string
  name?: string | null
  email?: string | null
  cpfCnpj?: string | null
  productId?: string | null
  productName?: string | null
  transactionId?: string | null
  boletoUrl?: string | null
  boletoCode?: string | null
  pixCode?: string | null
  checkoutUrl?: string | null
  orderDate?: Date | null
}

async function seedLead(options: SeedLeadOptions): Promise<number> {
  const res = await pg.query<{ id: number }>(
    `
      INSERT INTO recovery_leads (
        company_id, platform, event_type, phone, name, email, cpf_cnpj,
        product_id, product_name, transaction_id, boleto_url, boleto_code,
        pix_code, checkout_url, order_date
      )
      VALUES ($1, 'hotmart', 'boleto', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING id
    `,
    [
      options.companyId,
      options.phone ?? TEST_PHONE,
      options.name === undefined ? TEST_LEAD_NAME : options.name,
      options.email === undefined ? TEST_LEAD_EMAIL : options.email,
      options.cpfCnpj ?? null,
      options.productId ?? 'prod-a-1',
      options.productName === undefined ? 'Curso Completo' : options.productName,
      options.transactionId ?? null,
      options.boletoUrl ?? null,
      options.boletoCode ?? null,
      options.pixCode ?? null,
      options.checkoutUrl ?? null,
      (options.orderDate ?? TEST_T0).toISOString(),
    ],
  )
  return res.rows[0].id
}

interface SeedEnrollmentOptions {
  companyId: number
  ruleId: number
  leadId: number
  phone?: string
  eventKey: string
  eventOccurredAt?: Date
  status?: 'ativa' | 'concluida' | 'interrompida'
  stopReason?: string | null
  stoppedAt?: Date | null
  createdAt?: Date
}

async function seedEnrollment(options: SeedEnrollmentOptions): Promise<number> {
  const res = await pg.query<{ id: number }>(
    `
      INSERT INTO automation_enrollments (
        company_id, rule_id, rule_version, lead_id, platform, trigger_event, phone,
        event_key, event_occurred_at, status, stop_reason, stopped_at, created_at
      )
      VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', $4, $5, $6::timestamptz, $7, $8, $9::timestamptz, $10::timestamptz)
      RETURNING id
    `,
    [
      options.companyId,
      options.ruleId,
      options.leadId,
      options.phone ?? TEST_PHONE,
      options.eventKey,
      (options.eventOccurredAt ?? TEST_T0).toISOString(),
      options.status ?? 'ativa',
      options.stopReason ?? null,
      options.stoppedAt ? options.stoppedAt.toISOString() : null,
      (options.createdAt ?? new Date()).toISOString(),
    ],
  )
  return res.rows[0].id
}

let jobSeq = 0

interface SeedJobOptions {
  leadId: number
  ruleId: number | null
  stepId?: number | null
  enrollmentId?: number | null
  status?: string | null
  deliveryStatus?: string | null
  error?: string | null
  jobType?: string | null
  scheduledFor?: Date | string
  sentAt?: Date | string | null
  createdAt?: Date | string | null
  snapshot?: Record<string, unknown> | null
  externalWamid?: string | null
  idempotencyKey?: string | null
}

async function seedJob(options: SeedJobOptions): Promise<number> {
  jobSeq += 1
  const nowIso = new Date().toISOString()
  const scheduled =
    options.scheduledFor instanceof Date
      ? options.scheduledFor.toISOString()
      : (options.scheduledFor ?? nowIso)
  const sent =
    options.sentAt instanceof Date
      ? options.sentAt.toISOString()
      : (options.sentAt ?? null)
  const created =
    options.createdAt === undefined
      ? nowIso
      : options.createdAt instanceof Date
        ? options.createdAt.toISOString()
        : options.createdAt

  const defaultSnapshot =
    options.snapshot === undefined
      ? {
          v: 1,
          ruleId: options.ruleId ?? 1,
          ruleVersion: 1,
          stepKey: TEST_STEP_KEYS[0],
          stepId: options.stepId ?? 1,
          position: 1,
          totalSteps: 3,
          delayMinutes: 30,
          triggerEvent: 'boleto_gerado',
          eventOccurredAt: TEST_T0.toISOString(),
          messageType: 'template',
          templateName: 'boleto_lembrete_1',
          templateLanguage: 'pt_BR',
          templateVariablesMap: { '1': '{primeiro_nome}' },
          templateSnapshot: { body: 'CORPO_MODELO_SECRETO {{1}}' },
          content: null,
        }
      : options.snapshot

  const res = await pg.query<{ id: number }>(
    `
      INSERT INTO message_jobs (
        lead_id, scheduled_for, sent_at, status, delivery_status, error,
        job_type, idempotency_key, message_snapshot, external_wamid,
        automation_rule_id, automation_step_id, automation_enrollment_id, created_at
      )
      VALUES (
        $1, $2::timestamp, $3::timestamp, $4, $5, $6,
        $7, $8, $9::jsonb, $10,
        $11, $12, $13, $14::timestamp
      )
      RETURNING id
    `,
    [
      options.leadId,
      scheduled,
      sent,
      options.status === undefined ? 'pending' : options.status,
      options.deliveryStatus ?? null,
      options.error ?? null,
      options.jobType === undefined ? AUTOMATION_JOB_TYPE : options.jobType,
      options.idempotencyKey === undefined ? `auto:test:${jobSeq}` : options.idempotencyKey,
      defaultSnapshot ? JSON.stringify(defaultSnapshot) : null,
      options.externalWamid ?? null,
      options.ruleId,
      options.stepId ?? null,
      options.enrollmentId ?? null,
      created,
    ],
  )
  return res.rows[0].id
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return `'${String(value).replace(/'/g, "''")}'`
}

function interpolateSqlForExplain(sqlText: string, params: unknown[]): string {
  return sqlText.replace(/\$(\d+)/g, (_match, idxRaw: string) => {
    const idx = Number(idxRaw) - 1
    return sqlLiteral(params[idx])
  })
}

before(async () => {
  harness = await createAutomationEngineHarness()
  pg = harness.pg

  historicoRoute = await import('../src/app/api/automacoes/[id]/historico/route')
  contadoresRoute = await import('../src/app/api/automacoes/contadores/route')
  historyRepo = await import('../src/lib/automations/history-repository')
  enrollMod = await import('../src/lib/automations/enroll')
  dispatchMod = await import('../src/lib/automations/dispatch')

  await pg.exec(`
    INSERT INTO companies (id, name, slug)
    VALUES
      (${COMPANY_A_ID}, 'Demo SAC', 'demo-sac'),
      (${COMPANY_B_ID}, 'Empresa B', 'empresa-b'),
      (${COMPANY_ISABELA_ID}, 'Isabela', 'isabela-fanini');
  `)

  await pg.query(
    `
      INSERT INTO settings (company_id, whatsapp_provider)
      VALUES ($1, 'meta'), ($2, 'meta'), ($3, 'meta')
    `,
    [COMPANY_A_ID, COMPANY_B_ID, COMPANY_ISABELA_ID],
  )
})

beforeEach(async () => {
  await resetMutableTables()
  harness.setCompanyIdsEnv(undefined)
  asCompany(COMPANY_A_ID, 'demo-sac', 'admin')
  harness.resetQueryCounts()
})

afterEach(() => {
  harness.setCompanyIdsEnv(undefined)
})

after(async () => {
  assert.equal(harness.fetchMock.mock.callCount(), 0, 'fetch não pode ser chamado nos testes')
  await harness.close()
})

describe('HR: rotas e banco do histórico e contadores', () => {
  test('HR-1 papéis (membro, admin, platform_admin, 401, 403), Cache-Control no-store e zero escrita', async () => {
    const { ruleId } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const beforeCounts = await getAllTableCounts()

    for (const role of ['membro', 'admin', 'platform_admin'] as const) {
      asCompany(COMPANY_A_ID, 'demo-sac', role)

      const resHist = await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico`),
        idContext(ruleId),
      )
      assert.equal(resHist.status, 200, `Papel ${role} deve ler histórico`)
      assert.equal(resHist.headers.get('cache-control'), 'no-store')
      const bodyHist = (await resHist.json()) as AutomationHistoryResponse
      assert.equal(bodyHist.automacao.id, ruleId)

      const resCnt = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
      assert.equal(resCnt.status, 200, `Papel ${role} deve ler contadores`)
      assert.equal(resCnt.headers.get('cache-control'), 'no-store')
      const bodyCnt = (await resCnt.json()) as AutomationCountersResponse
      assert.equal(bodyCnt.contadores.length, 1)
    }

    // Sem autenticação -> 401
    authHandler = async () => {
      throw new MockAuthError()
    }
    const res401Hist = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico`),
      idContext(ruleId),
    )
    assert.equal(res401Hist.status, 401)
    assert.equal(res401Hist.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await res401Hist.json(), { error: 'Não autenticado.' })

    const res401Cnt = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
    assert.equal(res401Cnt.status, 401)
    assert.equal(res401Cnt.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await res401Cnt.json(), { error: 'Não autenticado.' })

    // Sem vínculo ativo -> 403
    authHandler = async () => {
      throw new MockForbiddenError('Seu vínculo com esta empresa não está ativo.')
    }
    const res403Hist = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico`),
      idContext(ruleId),
    )
    assert.equal(res403Hist.status, 403)
    assert.equal(res403Hist.headers.get('cache-control'), 'no-store')

    const res403Cnt = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
    assert.equal(res403Cnt.status, 403)
    assert.equal(res403Cnt.headers.get('cache-control'), 'no-store')

    const afterCounts = await getAllTableCounts()
    assert.deepEqual(afterCounts, beforeCounts)
  })

  test('HR-2 isolamento entre empresas em 4 camadas, defesa em profundidade e cursor entre regras', async () => {
    const { ruleId: ruleA1, stepIds: stepsA1 } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A_ID,
      name: 'Regra A Um',
    })
    const { ruleId: ruleA2 } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A_ID,
      name: 'Regra A Dois',
    })
    const { ruleId: ruleB, stepIds: stepsB } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_B_ID,
      name: MARKER_RULE_B,
    })

    const leadA = await seedLead({ companyId: COMPANY_A_ID, phone: TEST_PHONE, name: TEST_LEAD_NAME })
    const enrA = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId: ruleA1,
      leadId: leadA,
      phone: TEST_PHONE,
      eventKey: 'tx:a-1',
    })
    await seedJob({ leadId: leadA, ruleId: ruleA1, stepId: stepsA1[0], enrollmentId: enrA })
    await seedJob({ leadId: leadA, ruleId: ruleA1, stepId: stepsA1[1], enrollmentId: enrA })

    const leadB = await seedLead({
      companyId: COMPANY_B_ID,
      phone: TEST_PHONE_ALT,
      name: MARKER_LEAD_B,
      productName: MARKER_PRODUCT_B,
    })
    const enrB = await seedEnrollment({
      companyId: COMPANY_B_ID,
      ruleId: ruleB,
      leadId: leadB,
      phone: TEST_PHONE_ALT,
      eventKey: 'tx:b-1',
    })
    await seedJob({ leadId: leadB, ruleId: ruleB, stepId: stepsB[0], enrollmentId: enrB })

    // (a) admin B pede histórico da regra A -> 404 idêntico ao id inexistente
    asCompany(COMPANY_B_ID, 'empresa-b', 'admin')
    const resOther = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleA1}/historico`),
      idContext(ruleA1),
    )
    const resMissing = await historicoRoute.GET(
      getRequest('/api/automacoes/9999999/historico'),
      idContext(9999999),
    )
    assert.equal(resOther.status, 404)
    assert.equal(resMissing.status, 404)
    const bodyOther = await resOther.json()
    const bodyMissing = await resMissing.json()
    assert.deepEqual(bodyOther, bodyMissing)
    assert.equal(JSON.stringify(bodyOther).includes('Regra A'), false)

    // (b) admin A lê regra A1 sem nenhum marcador da B
    asCompany(COMPANY_A_ID, 'demo-sac', 'admin')
    const resA = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleA1}/historico?limite=1`),
      idContext(ruleA1),
    )
    assert.equal(resA.status, 200)
    const bodyA = (await resA.json()) as AutomationHistoryResponse
    const rawA = JSON.stringify(bodyA)
    assert.equal(bodyA.itens.length, 1)
    assert.ok(bodyA.proximoCursor)
    assert.equal(rawA.includes(MARKER_RULE_B), false)
    assert.equal(rawA.includes('Joana'), false)
    assert.equal(rawA.includes(TEST_PHONE_ALT), false)
    assert.equal(rawA.includes(MARKER_PRODUCT_B), false)

    // (c) contadores da A e da B isolados
    const resCntA = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
    const bodyCntA = (await resCntA.json()) as AutomationCountersResponse
    assert.deepEqual(
      bodyCntA.contadores.map(c => c.automacaoId).sort((x, y) => x - y),
      [ruleA1, ruleA2].sort((x, y) => x - y),
    )

    asCompany(COMPANY_B_ID, 'empresa-b', 'admin')
    const resCntB = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
    const bodyCntB = (await resCntB.json()) as AutomationCountersResponse
    assert.deepEqual(
      bodyCntB.contadores.map(c => c.automacaoId),
      [ruleB],
    )

    // (d) defesa em profundidade: job na regra A apontando para inscrição e lead da empresa B
    const corruptedJobId = await seedJob({
      leadId: leadB,
      ruleId: ruleA1,
      stepId: stepsA1[0],
      enrollmentId: enrB,
    })

    asCompany(COMPANY_A_ID, 'demo-sac', 'admin')
    const resCorrupted = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleA1}/historico?periodo=tudo`),
      idContext(ruleA1),
    )
    assert.equal(resCorrupted.status, 200)
    const bodyCorrupted = (await resCorrupted.json()) as AutomationHistoryResponse
    const corruptedItem = bodyCorrupted.itens.find(item => item.id === corruptedJobId)
    assert.ok(corruptedItem, 'Envio da regra A deve aparecer sem dados da B')
    assert.deepEqual(corruptedItem.contato, { nome: null, telefone: null })
    assert.equal(corruptedItem.produto, null)
    assert.equal(corruptedItem.inscricaoId, null)
    const rawCorrupted = JSON.stringify(bodyCorrupted)
    assert.equal(rawCorrupted.includes('Joana'), false)
    assert.equal(rawCorrupted.includes(MARKER_PRODUCT_B), false)
    assert.equal(rawCorrupted.includes('0002'), false)

    // (e) cursor da A1 na A2 -> 400 CURSOR_INVALIDO; cursor da A1 por admin B na A1 -> 404
    const cursorA1 = bodyA.proximoCursor!
    const resWrongRule = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleA2}/historico?limite=1&cursor=${encodeURIComponent(cursorA1)}`),
      idContext(ruleA2),
    )
    assert.equal(resWrongRule.status, 400)
    assert.equal((await resWrongRule.json()).codigo, 'CURSOR_INVALIDO')

    asCompany(COMPANY_B_ID, 'empresa-b', 'admin')
    const resCursorOtherTenant = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleA1}/historico?limite=1&cursor=${encodeURIComponent(cursorA1)}`),
      idContext(ruleA1),
    )
    assert.equal(resCursorOtherTenant.status, 404)
  })

  test('HR-3 partição completa de situação, soma exata do resumo e filtro por cada grupo', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({ companyId: COMPANY_A_ID })
    const enrId = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId,
      leadId,
      eventKey: 'tx:particao',
    })

    const expectedGrupoByJobId = new Map<number, HistoryGrupo>()

    const directCases: Array<{
      status: string | null
      deliveryStatus: string | null
      error: string | null
      expected: HistoryGrupo
    }> = [
      { status: 'pending', deliveryStatus: null, error: null, expected: 'agendada' },
      { status: 'pending', deliveryStatus: null, error: '[aguardando_passo_anterior] espera', expected: 'agendada' },
      { status: 'pending', deliveryStatus: null, error: 'Cooldown ativo no provedor', expected: 'agendada' },
      { status: 'processing', deliveryStatus: null, error: null, expected: 'agendada' },
      { status: 'xyz', deliveryStatus: null, error: null, expected: 'agendada' },
      { status: null, deliveryStatus: null, error: null, expected: 'agendada' },
      { status: 'sent', deliveryStatus: null, error: null, expected: 'enviada' },
      { status: 'sent', deliveryStatus: 'delivered', error: null, expected: 'enviada' },
      { status: 'sent', deliveryStatus: 'read', error: null, expected: 'enviada' },
      { status: 'sent', deliveryStatus: 'failed', error: null, expected: 'falha' },
      { status: 'sent_unconfirmed', deliveryStatus: 'accepted_unconfirmed', error: 'Falha pós-envio: timeout', expected: 'enviada' },
      { status: 'sent_unconfirmed', deliveryStatus: 'failed', error: null, expected: 'falha' },
      { status: 'failed', deliveryStatus: null, error: `erro do provedor ${TEST_PHONE}`, expected: 'falha' },
      { status: 'cancelled', deliveryStatus: null, error: null, expected: 'cancelada' },
      { status: 'cancelled', deliveryStatus: null, error: 'sem colchete', expected: 'cancelada' },
      { status: 'cancelled', deliveryStatus: null, error: '[foo] desconhecido', expected: 'cancelada' },
    ]

    for (const item of directCases) {
      const id = await seedJob({
        leadId,
        ruleId,
        stepId: stepIds[0],
        enrollmentId: enrId,
        status: item.status,
        deliveryStatus: item.deliveryStatus,
        error: item.error,
      })
      expectedGrupoByJobId.set(id, item.expected)
    }

    // Todos os 23 códigos cancelados pelo escritor real applyAutomationDecision
    for (const code of AUTOMATION_BLOCK_CODES) {
      const id = await seedJob({
        leadId,
        ruleId,
        stepId: stepIds[0],
        enrollmentId: enrId,
        status: 'processing',
      })
      await dispatchMod.applyAutomationDecision(
        { id, leadId, automationEnrollmentId: enrId, automationRuleId: ruleId },
        { action: 'cancel', code, reason: `motivo interno ${code}` },
        TEST_T0,
        COMPANY_A_ID,
      )
      expectedGrupoByJobId.set(
        id,
        HISTORY_BLOCKED_CODES.includes(code) ? 'bloqueada' : 'cancelada',
      )
    }

    const resAll = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo&limite=50`),
      idContext(ruleId),
    )
    assert.equal(resAll.status, 200)
    const bodyAll = (await resAll.json()) as AutomationHistoryResponse
    assert.equal(bodyAll.itens.length, expectedGrupoByJobId.size)
    assert.ok(bodyAll.resumo)
    assert.equal(
      bodyAll.resumo.agendadas +
        bodyAll.resumo.enviadas +
        bodyAll.resumo.canceladas +
        bodyAll.resumo.bloqueadas +
        bodyAll.resumo.falhas,
      bodyAll.resumo.total,
    )
    assert.equal(bodyAll.resumo.total, expectedGrupoByJobId.size)

    for (const item of bodyAll.itens) {
      assert.equal(
        item.grupo,
        expectedGrupoByJobId.get(item.id),
        `Grupo divergente para job ${item.id} (codigo=${item.codigo})`,
      )
    }

    for (const grupo of ['agendada', 'enviada', 'cancelada', 'bloqueada', 'falha'] as const) {
      const resGroup = await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo&situacao=${grupo}&limite=50`),
        idContext(ruleId),
      )
      assert.equal(resGroup.status, 200)
      const bodyGroup = (await resGroup.json()) as AutomationHistoryResponse
      const expectedIds = [...expectedGrupoByJobId.entries()]
        .filter(([, g]) => g === grupo)
        .map(([id]) => id)
        .sort((a, b) => a - b)
      const gotIds = bodyGroup.itens.map(i => i.id).sort((a, b) => a - b)
      assert.deepEqual(gotIds, expectedIds, `Filtro situacao=${grupo} divergiu`)
    }
  })

  test('HR-4 contrato real com escritor da fatia 4 (8 stopReasons, 23 bloqueios, 3 adiamentos e etapa 2 desligada)', async () => {
    harness.setCompanyIdsEnv(String(COMPANY_A_ID))
    const { ruleId } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A_ID,
      activatedAt: TEST_ACTIVATED_AT,
    })

    const stopReasons: AutomationStopReason[] = [
      'pagou',
      'reembolso',
      'opt_out',
      'opt_out_revisao',
      'respondeu',
      'substituida',
      'regra_inativa',
      'cancelado_fora_do_motor',
    ]

    for (let idx = 0; idx < stopReasons.length; idx++) {
      const reason = stopReasons[idx]
      const leadId = await seedLead({
        companyId: COMPANY_A_ID,
        transactionId: `TX-STOP-${idx}`,
        orderDate: TEST_T0,
      })
      const [leadRow] = await harness.rawDb
        .select()
        .from(schema.recoveryLeads)
        .where(eq(schema.recoveryLeads.id, leadId))

      const enrolled = await enrollMod.enrollFromHotmartEvent({
        company: { id: COMPANY_A_ID, slug: 'demo-sac' },
        lead: leadRow,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: TEST_T0,
      })
      assert.equal(enrolled.status, 'inscrito')

      await enrollMod.cancelEnrollmentsOnStop({
        companyId: COMPANY_A_ID,
        companySlug: 'demo-sac',
        reason,
        match: { kind: 'inscricao', enrollmentId: enrolled.enrollmentId },
        now: TEST_T0,
      })

      const res = await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo&limite=50`),
        idContext(ruleId),
      )
      assert.equal(res.status, 200)
      const body = (await res.json()) as AutomationHistoryResponse
      const raw = JSON.stringify(body)
      assert.equal(raw.includes('a pessoa já pagou'), false)
      assert.equal(raw.includes('inscrição cancelada fora do motor'), false)

      const enrItems = body.itens.filter(i => i.inscricaoId === enrolled.enrollmentId)
      assert.equal(enrItems.length, 3)

      const expectedCode: AutomationBlockCode =
        reason === 'cancelado_fora_do_motor' || reason === 'descartada_pela_pausa' ? 'inscricao_encerrada' : reason
      const expectedEntry = HISTORY_CODE_LABELS[expectedCode].cancelada

      for (const item of enrItems) {
        assert.equal(item.codigo, expectedCode)
        assert.equal(item.grupo, expectedEntry.grupo)
        assert.equal(item.situacao, expectedEntry.situacao)
      }
    }

    // 3 códigos de adiamento via applyAutomationDecision (defer)
    const deferCodes: AutomationBlockCode[] = [
      'aguardando_passo_anterior',
      'fora_da_janela',
      'limite_24h',
    ]
    const deferLeadId = await seedLead({ companyId: COMPANY_A_ID, transactionId: 'TX-DEFER' })
    const deferEnrId = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId,
      leadId: deferLeadId,
      eventKey: 'tx:defer',
    })
    const deferJobByCode = new Map<AutomationBlockCode, number>()

    for (const code of deferCodes) {
      const jobId = await seedJob({
        leadId: deferLeadId,
        ruleId,
        enrollmentId: deferEnrId,
        status: 'processing',
      })
      await dispatchMod.applyAutomationDecision(
        { id: jobId, leadId: deferLeadId, automationEnrollmentId: deferEnrId, automationRuleId: ruleId },
        {
          action: 'defer',
          code,
          reason: `texto interno secreto defer ${code}`,
          retryAt: new Date(TEST_T0.getTime() + HOUR_MS),
        },
        TEST_T0,
        COMPANY_A_ID,
      )
      deferJobByCode.set(code, jobId)
    }

    const resDefer = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo&situacao=agendada&limite=50`),
      idContext(ruleId),
    )
    const bodyDefer = (await resDefer.json()) as AutomationHistoryResponse
    assert.equal(JSON.stringify(bodyDefer).includes('texto interno secreto'), false)
    for (const code of deferCodes) {
      const found = bodyDefer.itens.find(i => i.id === deferJobByCode.get(code))
      assert.ok(found)
      assert.equal(found.grupo, 'agendada')
      assert.equal(found.codigo, code)
      assert.equal(found.situacao, HISTORY_CODE_LABELS[code].adiada?.situacao)
    }

    // Regra com etapa 2 desligada: terceira mensagem guarda position 3 (não 2)
    await pg.query(`UPDATE automation_rules SET status = 'pausada' WHERE id = $1`, [ruleId])
    const { ruleId: ruleGap, stepIds: gapSteps } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A_ID,
      name: 'Regra com etapa 2 desligada',
      activatedAt: TEST_ACTIVATED_AT,
    })
    await pg.query(`UPDATE automation_steps SET is_active = false WHERE id = $1`, [gapSteps[1]])

    const gapLeadId = await seedLead({
      companyId: COMPANY_A_ID,
      transactionId: 'TX-GAP-1',
      orderDate: TEST_T0,
    })
    const [gapLeadRow] = await harness.rawDb
      .select()
      .from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.id, gapLeadId))

    const gapEnrolled = await enrollMod.enrollFromHotmartEvent({
      company: { id: COMPANY_A_ID, slug: 'demo-sac' },
      lead: gapLeadRow,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: TEST_T0,
    })
    assert.equal(gapEnrolled.status, 'inscrito')
    assert.equal(gapEnrolled.jobsAgendados, 2)

    const resGap = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleGap}/historico?periodo=tudo`),
      idContext(ruleGap),
    )
    const bodyGap = (await resGap.json()) as AutomationHistoryResponse
    assert.deepEqual(
      bodyGap.itens.map(i => i.mensagem.ordem),
      [1, 3],
    )
  })

  test('HR-5 paginação estável: empates, microssegundos, 600 linhas, limite=1, inserções concorrentes e ordem de inscrição', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A_ID,
      activatedAt: TEST_ACTIVATED_AT,
    })
    const leadId = await seedLead({ companyId: COMPANY_A_ID })
    const enrId = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId,
      leadId,
      eventKey: 'tx:pag-1',
    })

    // (a) 25 envios em grupos de 3 com mesmo created_at, limite=4
    const baseMs = Date.now() - 2 * HOUR_MS
    for (let i = 0; i < 25; i++) {
      const groupTs = new Date(baseMs + Math.floor(i / 3) * 1000)
      await seedJob({
        leadId,
        ruleId,
        stepId: stepIds[i % 3],
        enrollmentId: enrId,
        createdAt: groupTs,
      })
    }

    const refOrderA = (
      await pg.query<{ id: number }>(
        `SELECT id FROM message_jobs WHERE automation_rule_id = $1 ORDER BY created_at DESC, id ASC`,
        [ruleId],
      )
    ).rows.map(r => Number(r.id))

    const collectedA: number[] = []
    let cursorA: string | null = null
    let firstConsultadoEm: string | null = null
    let pagesA = 0
    while (true) {
      const q = cursorA
        ? `/api/automacoes/${ruleId}/historico?periodo=tudo&limite=4&cursor=${encodeURIComponent(cursorA)}`
        : `/api/automacoes/${ruleId}/historico?periodo=tudo&limite=4`
      const res = await historicoRoute.GET(getRequest(q), idContext(ruleId))
      assert.equal(res.status, 200)
      const body = (await res.json()) as AutomationHistoryResponse
      pagesA += 1
      if (firstConsultadoEm === null) {
        firstConsultadoEm = body.consultadoEm
        assert.ok(body.resumo !== null)
      } else {
        assert.equal(body.consultadoEm, firstConsultadoEm)
        assert.equal(body.resumo, null)
      }
      collectedA.push(...body.itens.map(i => i.id))
      if (!body.temMais) {
        assert.equal(body.proximoCursor, null)
        break
      }
      assert.ok(body.proximoCursor)
      cursorA = body.proximoCursor
      assert.ok(pagesA <= 20, 'Laço de paginação não convergiu')
    }
    assert.deepEqual(collectedA, refOrderA)

    // (b) MICROSSEGUNDOS no mesmo milissegundo (.123111 .. .123666), limite=2
    await pg.exec('DELETE FROM message_jobs;')
    const microIds: number[] = []
    for (const us of ['123111', '123222', '123333', '123444', '123555', '123666']) {
      const id = await seedJob({
        leadId,
        ruleId,
        stepId: stepIds[0],
        enrollmentId: enrId,
        createdAt: `2026-12-07 13:00:00.${us}`,
      })
      microIds.push(id)
    }

    const collectedMicro: number[] = []
    let cursorMicro: string | null = null
    let pagesMicro = 0
    while (true) {
      const q = cursorMicro
        ? `/api/automacoes/${ruleId}/historico?periodo=tudo&limite=2&cursor=${encodeURIComponent(cursorMicro)}`
        : `/api/automacoes/${ruleId}/historico?periodo=tudo&limite=2`
      const res = await historicoRoute.GET(getRequest(q), idContext(ruleId))
      const body = (await res.json()) as AutomationHistoryResponse
      pagesMicro += 1
      collectedMicro.push(...body.itens.map(i => i.id))
      if (!body.temMais) break
      cursorMicro = body.proximoCursor
    }
    assert.equal(pagesMicro, 3)
    assert.deepEqual(collectedMicro, [...microIds].reverse())

    // (c) Volume: 600 envios (3 por instante) com generate_series, limite=50 -> 12 páginas
    await pg.exec('DELETE FROM message_jobs;')
    await pg.query(
      `
        INSERT INTO message_jobs (
          lead_id, scheduled_for, status, job_type, idempotency_key,
          automation_rule_id, automation_step_id, automation_enrollment_id, created_at
        )
        SELECT
          $1,
          '2026-12-07 14:00:00'::timestamp,
          'pending',
          $2,
          'auto:bulk:' || g::text,
          $3,
          $4,
          $5,
          '2026-12-01 10:00:00'::timestamp + ((g - 1) / 3) * interval '1 second'
        FROM generate_series(1, 600) AS g
      `,
      [leadId, AUTOMATION_JOB_TYPE, ruleId, stepIds[0], enrId],
    )

    const refOrderC = (
      await pg.query<{ id: number }>(
        `SELECT id FROM message_jobs WHERE automation_rule_id = $1 ORDER BY created_at DESC, id ASC`,
        [ruleId],
      )
    ).rows.map(r => Number(r.id))

    const collectedC: number[] = []
    let cursorC: string | null = null
    let pagesC = 0
    while (true) {
      const q = cursorC
        ? `/api/automacoes/${ruleId}/historico?periodo=tudo&limite=50&cursor=${encodeURIComponent(cursorC)}`
        : `/api/automacoes/${ruleId}/historico?periodo=tudo&limite=50`
      const res = await historicoRoute.GET(getRequest(q), idContext(ruleId))
      const body = (await res.json()) as AutomationHistoryResponse
      pagesC += 1
      collectedC.push(...body.itens.map(i => i.id))
      if (!body.temMais) break
      cursorC = body.proximoCursor
    }
    assert.equal(pagesC, 12)
    assert.equal(new Set(collectedC).size, 600)
    assert.deepEqual(collectedC, refOrderC)

    // (d) limite=1 em 7 envios -> 7 páginas
    await pg.exec('DELETE FROM message_jobs;')
    for (let i = 0; i < 7; i++) {
      await seedJob({
        leadId,
        ruleId,
        stepId: stepIds[0],
        enrollmentId: enrId,
        createdAt: new Date(baseMs + i * 1000),
      })
    }
    let pagesD = 0
    let cursorD: string | null = null
    const idsD: number[] = []
    while (true) {
      const q = cursorD
        ? `/api/automacoes/${ruleId}/historico?periodo=tudo&limite=1&cursor=${encodeURIComponent(cursorD)}`
        : `/api/automacoes/${ruleId}/historico?periodo=tudo&limite=1`
      const res = await historicoRoute.GET(getRequest(q), idContext(ruleId))
      const body = (await res.json()) as AutomationHistoryResponse
      pagesD += 1
      idsD.push(...body.itens.map(i => i.id))
      if (!body.temMais) break
      cursorD = body.proximoCursor
    }
    assert.equal(pagesD, 7)
    assert.equal(new Set(idsD).size, 7)

    // (e) linhas novas inseridas entre página 1 e página 2 não interferem; (f) mudança pending -> sent não duplica nem some
    const page1Res = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo&limite=3`),
      idContext(ruleId),
    )
    const page1 = (await page1Res.json()) as AutomationHistoryResponse
    assert.equal(page1.itens.length, 3)
    const newerJobId = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      createdAt: new Date(baseMs + 60_000),
    })
    // Muda status de uma linha da página 2 de pending para sent
    await pg.query(
      `UPDATE message_jobs SET status = 'sent', sent_at = NOW() WHERE id = $1`,
      [idsD[4]],
    )
    const page2Res = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo&limite=10&cursor=${encodeURIComponent(page1.proximoCursor!)}`),
      idContext(ruleId),
    )
    const page2 = (await page2Res.json()) as AutomationHistoryResponse
    const combinedEF = [...page1.itens.map(i => i.id), ...page2.itens.map(i => i.id)]
    assert.deepEqual(combinedEF, idsD)
    assert.equal(combinedEF.includes(newerJobId), false)

    // (g) envios da mesma inscrição via enrollFromHotmartEvent saem em ordem Mensagem 1, 2, 3
    await pg.exec('DELETE FROM message_jobs; DELETE FROM automation_enrollments;')
    harness.setCompanyIdsEnv(String(COMPANY_A_ID))
    const enrLeadId = await seedLead({
      companyId: COMPANY_A_ID,
      transactionId: 'TX-ORDEM-123',
      orderDate: TEST_T0,
    })
    const [enrLeadRow] = await harness.rawDb
      .select()
      .from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.id, enrLeadId))
    const enrolled = await enrollMod.enrollFromHotmartEvent({
      company: { id: COMPANY_A_ID, slug: 'demo-sac' },
      lead: enrLeadRow,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: TEST_T0,
    })
    assert.equal(enrolled.status, 'inscrito')

    const resOrder = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo`),
      idContext(ruleId),
    )
    const bodyOrder = (await resOrder.json()) as AutomationHistoryResponse
    assert.deepEqual(
      bodyOrder.itens.map(i => i.mensagem.ordem),
      [1, 2, 3],
    )
  })

  test('HR-6 filtros de período, borda inclusiva, janela congelada, cursor incompatível e filtros combinados', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({ companyId: COMPANY_A_ID })
    const enrId = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId,
      leadId,
      eventKey: 'tx:win-1',
    })

    const nowMs = TEST_T0.getTime()
    const id23h = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'sent',
      createdAt: new Date(nowMs - 23 * HOUR_MS),
    })
    const id25h = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'pending',
      createdAt: new Date(nowMs - 25 * HOUR_MS),
    })
    const id6d = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'sent',
      createdAt: new Date(nowMs - 6 * DAY_MS),
    })
    // Borda exata de 7 dias (deve ser inclusiva: >=)
    const id7dExact = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'pending',
      createdAt: new Date(nowMs - 7 * DAY_MS),
    })
    const id8d = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'pending',
      createdAt: new Date(nowMs - 8 * DAY_MS),
    })
    const id29d = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'sent',
      createdAt: new Date(nowMs - 29 * DAY_MS),
    })
    const id31d = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'pending',
      createdAt: new Date(nowMs - 31 * DAY_MS),
    })
    const id89d = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'pending',
      createdAt: new Date(nowMs - 89 * DAY_MS),
    })
    const id91d = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'pending',
      createdAt: new Date(nowMs - 91 * DAY_MS),
    })

    // (a) períodos e borda inclusiva com now fixo TEST_T0
    const res1d = await historyRepo.getAutomationHistory({
      companyId: COMPANY_A_ID,
      companySlug: 'demo-sac',
      ruleId,
      situacao: 'todas',
      periodo: '1d',
      limite: 50,
      cursor: null,
      now: TEST_T0,
    })
    assert.deepEqual(res1d.itens.map(i => i.id), [id23h])

    const res7d = await historyRepo.getAutomationHistory({
      companyId: COMPANY_A_ID,
      companySlug: 'demo-sac',
      ruleId,
      situacao: 'todas',
      periodo: '7d',
      limite: 50,
      cursor: null,
      now: TEST_T0,
    })
    assert.deepEqual(res7d.itens.map(i => i.id), [id23h, id25h, id6d, id7dExact])
    assert.equal(res7d.consultadoEm, TEST_T0.toISOString())

    const res30d = await historyRepo.getAutomationHistory({
      companyId: COMPANY_A_ID,
      companySlug: 'demo-sac',
      ruleId,
      situacao: 'todas',
      periodo: '30d',
      limite: 50,
      cursor: null,
      now: TEST_T0,
    })
    assert.deepEqual(res30d.itens.map(i => i.id), [id23h, id25h, id6d, id7dExact, id8d, id29d])

    const res90d = await historyRepo.getAutomationHistory({
      companyId: COMPANY_A_ID,
      companySlug: 'demo-sac',
      ruleId,
      situacao: 'todas',
      periodo: '90d',
      limite: 50,
      cursor: null,
      now: TEST_T0,
    })
    assert.deepEqual(res90d.itens.map(i => i.id), [id23h, id25h, id6d, id7dExact, id8d, id29d, id31d, id89d])

    const resTudo = await historyRepo.getAutomationHistory({
      companyId: COMPANY_A_ID,
      companySlug: 'demo-sac',
      ruleId,
      situacao: 'todas',
      periodo: 'tudo',
      limite: 50,
      cursor: null,
      now: TEST_T0,
    })
    assert.equal(resTudo.itens.length, 9)
    assert.equal(resTudo.itens[8].id, id91d)

    // (b) janela CONGELADA: página 1 em T0 (limite=2), página 2 com relógio T0 + 3 dias
    const page1Frozen = await historyRepo.getAutomationHistory({
      companyId: COMPANY_A_ID,
      companySlug: 'demo-sac',
      ruleId,
      situacao: 'todas',
      periodo: '7d',
      limite: 2,
      cursor: null,
      now: TEST_T0,
    })
    assert.deepEqual(page1Frozen.itens.map(i => i.id), [id23h, id25h])
    assert.ok(page1Frozen.proximoCursor)

    const page2Frozen = await historyRepo.getAutomationHistory({
      companyId: COMPANY_A_ID,
      companySlug: 'demo-sac',
      ruleId,
      situacao: 'todas',
      periodo: '7d',
      limite: 10,
      cursor: page1Frozen.proximoCursor,
      now: new Date(nowMs + 3 * DAY_MS),
    })
    // Se não congelasse em cursor.r, id6d e id7dExact sumiriam (teriam 9d e 10d > 7d).
    assert.deepEqual(page2Frozen.itens.map(i => i.id), [id6d, id7dExact])
    assert.equal(page2Frozen.consultadoEm, TEST_T0.toISOString())

    // (c) cursor de outra situação, outro período e cursor adulterado -> 400 CURSOR_INVALIDO
    const cursorValid = page1Frozen.proximoCursor!
    const wrongSit = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?situacao=enviada&periodo=7d&cursor=${encodeURIComponent(cursorValid)}`),
      idContext(ruleId),
    )
    assert.equal(wrongSit.status, 400)
    assert.equal((await wrongSit.json()).codigo, 'CURSOR_INVALIDO')

    const wrongPer = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?situacao=todas&periodo=30d&cursor=${encodeURIComponent(cursorValid)}`),
      idContext(ruleId),
    )
    assert.equal(wrongPer.status, 400)
    assert.equal((await wrongPer.json()).codigo, 'CURSOR_INVALIDO')

    const lastChar = cursorValid[cursorValid.length - 1]
    const tampered = cursorValid.slice(0, -1) + (lastChar === 'A' ? 'B' : 'A')
    const resTampered = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?situacao=todas&periodo=7d&cursor=${encodeURIComponent(tampered)}`),
      idContext(ruleId),
    )
    assert.equal(resTampered.status, 400)
    assert.equal((await resTampered.json()).codigo, 'CURSOR_INVALIDO')

    // (d) situacao + periodo combinados
    const resComb = await historyRepo.getAutomationHistory({
      companyId: COMPANY_A_ID,
      companySlug: 'demo-sac',
      ruleId,
      situacao: 'enviada',
      periodo: '7d',
      limite: 50,
      cursor: null,
      now: TEST_T0,
    })
    assert.deepEqual(resComb.itens.map(i => i.id), [id23h, id6d])
  })

  test('HR-7 contadores batem com histórico e SQL independente, excluem rascunho e contam inscrições ativas sem janela', async () => {
    const { ruleId: ruleAtiva, stepIds: stepsAtiva } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A_ID,
      name: 'Ativa',
      status: 'ativa',
    })
    const { ruleId: rulePausada } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A_ID,
      name: 'Pausada vazia',
      status: 'pausada',
    })
    const { ruleId: ruleArquivada, stepIds: stepsArq } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A_ID,
      name: 'Arquivada',
      status: 'arquivada',
    })
    const { ruleId: ruleRascunho } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A_ID,
      name: 'Rascunho fora',
      status: 'rascunho',
      activatedAt: null,
    })

    const leadId = await seedLead({ companyId: COMPANY_A_ID })
    const nowMs = Date.now()

    // Inscrição ativa antiga (40 dias) deve contar mesmo em periodo=7d
    const enrOldActive = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId: ruleAtiva,
      leadId,
      eventKey: 'tx:old-active',
      status: 'ativa',
      createdAt: new Date(nowMs - 40 * DAY_MS),
    })
    const enrStopped = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId: ruleAtiva,
      leadId,
      eventKey: 'tx:stopped',
      status: 'interrompida',
      stopReason: 'pagou',
      stoppedAt: new Date(nowMs - HOUR_MS),
    })

    // Regra ativa: 1 agendada (2h), 2 enviadas (2h, 3d), 2 canceladas pagou (1d), 1 cancelada reembolso (2d),
    // 1 bloqueada opt_out (1d), 1 falha (2h), 1 fora de 7d (20d, dentro de 30d)
    await seedJob({ leadId, ruleId: ruleAtiva, stepId: stepsAtiva[0], enrollmentId: enrOldActive, status: 'pending', createdAt: new Date(nowMs - 2 * HOUR_MS) })
    await seedJob({ leadId, ruleId: ruleAtiva, stepId: stepsAtiva[0], enrollmentId: enrOldActive, status: 'sent', createdAt: new Date(nowMs - 2 * HOUR_MS) })
    await seedJob({ leadId, ruleId: ruleAtiva, stepId: stepsAtiva[1], enrollmentId: enrOldActive, status: 'sent', deliveryStatus: 'read', createdAt: new Date(nowMs - 3 * DAY_MS) })
    await seedJob({ leadId, ruleId: ruleAtiva, stepId: stepsAtiva[0], enrollmentId: enrStopped, status: 'cancelled', error: '[pagou] ok', createdAt: new Date(nowMs - DAY_MS) })
    await seedJob({ leadId, ruleId: ruleAtiva, stepId: stepsAtiva[1], enrollmentId: enrStopped, status: 'cancelled', error: '[pagou] ok', createdAt: new Date(nowMs - DAY_MS) })
    await seedJob({ leadId, ruleId: ruleAtiva, stepId: stepsAtiva[2], enrollmentId: enrStopped, status: 'cancelled', error: '[reembolso] ok', createdAt: new Date(nowMs - 2 * DAY_MS) })
    await seedJob({ leadId, ruleId: ruleAtiva, stepId: stepsAtiva[0], enrollmentId: enrStopped, status: 'cancelled', error: '[opt_out] ok', createdAt: new Date(nowMs - DAY_MS) })
    await seedJob({ leadId, ruleId: ruleAtiva, stepId: stepsAtiva[0], enrollmentId: enrOldActive, status: 'failed', error: 'erro', createdAt: new Date(nowMs - 2 * HOUR_MS) })
    await seedJob({ leadId, ruleId: ruleAtiva, stepId: stepsAtiva[0], enrollmentId: enrOldActive, status: 'sent', createdAt: new Date(nowMs - 20 * DAY_MS) })

    // Regra arquivada: 1 enviada há 3h
    await seedJob({ leadId, ruleId: ruleArquivada, stepId: stepsArq[0], status: 'sent', createdAt: new Date(nowMs - 3 * HOUR_MS) })

    const res7d = await contadoresRoute.GET(getRequest('/api/automacoes/contadores?periodo=7d'))
    assert.equal(res7d.status, 200)
    const body7d = (await res7d.json()) as AutomationCountersResponse
    assert.equal(body7d.janela.periodo, '7d')
    assert.equal(body7d.janela.dias, 7)
    assert.equal(
      new Date(body7d.janela.ate).getTime() - new Date(body7d.janela.desde).getTime(),
      7 * DAY_MS,
    )

    // (a) 3 regras, rascunho de fora
    const idsReturned = body7d.contadores.map(c => c.automacaoId)
    assert.equal(idsReturned.includes(ruleRascunho), false)
    assert.deepEqual(
      [...idsReturned].sort((a, b) => a - b),
      [ruleAtiva, rulePausada, ruleArquivada].sort((a, b) => a - b),
    )

    const cntAtiva = body7d.contadores.find(c => c.automacaoId === ruleAtiva)!
    assert.deepEqual(cntAtiva, {
      automacaoId: ruleAtiva,
      agendadas: 1,
      enviadas: 2,
      canceladas: 3,
      canceladasPagou: 2,
      bloqueadas: 1,
      falhas: 1,
      inscricoesAtivas: 1,
    })
    assert.ok(cntAtiva.canceladasPagou <= cntAtiva.canceladas)

    // (f) regra pausada sem envios -> zeros
    const cntPausada = body7d.contadores.find(c => c.automacaoId === rulePausada)!
    assert.deepEqual(cntPausada, {
      automacaoId: rulePausada,
      agendadas: 0,
      enviadas: 0,
      canceladas: 0,
      canceladasPagou: 0,
      bloqueadas: 0,
      falhas: 0,
      inscricoesAtivas: 0,
    })

    // Confere contra SQL independente no pg para as 3 regras na janela de 7d
    const independentCounts = await pg.query<{
      rule_id: number
      total_jobs: number
      pagou_jobs: number
      active_enr: number
    }>(
      `
        SELECT
          r.id AS rule_id,
          (
            SELECT count(*)::int FROM message_jobs j
            WHERE j.automation_rule_id = r.id
              AND j.job_type = $2
              AND j.created_at IS NOT NULL
              AND j.created_at >= $3::timestamp
          ) AS total_jobs,
          (
            SELECT count(*)::int FROM message_jobs j
            WHERE j.automation_rule_id = r.id
              AND j.job_type = $2
              AND j.status = 'cancelled'
              AND j.error LIKE '[pagou]%'
              AND j.created_at IS NOT NULL
              AND j.created_at >= $3::timestamp
          ) AS pagou_jobs,
          (
            SELECT count(*)::int FROM automation_enrollments e
            WHERE e.company_id = $1 AND e.rule_id = r.id AND e.status = 'ativa'
          ) AS active_enr
        FROM automation_rules r
        WHERE r.company_id = $1 AND r.status <> 'rascunho'
        ORDER BY r.id
      `,
      [COMPANY_A_ID, AUTOMATION_JOB_TYPE, body7d.janela.desde],
    )
    for (const expectedRow of independentCounts.rows) {
      const got = body7d.contadores.find(c => c.automacaoId === Number(expectedRow.rule_id))!
      assert.equal(
        got.agendadas + got.enviadas + got.canceladas + got.bloqueadas + got.falhas,
        Number(expectedRow.total_jobs),
      )
      assert.equal(got.canceladasPagou, Number(expectedRow.pagou_jobs))
      assert.equal(got.inscricoesAtivas, Number(expectedRow.active_enr))
    }

    // Confere contra histórico completo da regra ativa para 7d (inclusive por situação)
    const histAtiva = (await (
      await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleAtiva}/historico?periodo=7d&limite=50`),
        idContext(ruleAtiva),
      )
    ).json()) as AutomationHistoryResponse
    assert.equal(histAtiva.itens.length, 8)
    assert.equal(histAtiva.resumo?.agendadas, cntAtiva.agendadas)
    assert.equal(histAtiva.resumo?.enviadas, cntAtiva.enviadas)
    assert.equal(histAtiva.resumo?.canceladas, cntAtiva.canceladas)
    assert.equal(histAtiva.resumo?.canceladasPagou, cntAtiva.canceladasPagou)
    assert.equal(histAtiva.resumo?.bloqueadas, cntAtiva.bloqueadas)
    assert.equal(histAtiva.resumo?.falhas, cntAtiva.falhas)
    assert.equal(histAtiva.resumo?.inscricoesAtivas, cntAtiva.inscricoesAtivas)
    for (const [sit, expected] of [
      ['agendada', cntAtiva.agendadas],
      ['enviada', cntAtiva.enviadas],
      ['cancelada', cntAtiva.canceladas],
      ['bloqueada', cntAtiva.bloqueadas],
      ['falha', cntAtiva.falhas],
    ] as const) {
      const sitBody = (await (
        await historicoRoute.GET(
          getRequest(`/api/automacoes/${ruleAtiva}/historico?periodo=7d&situacao=${sit}&limite=50`),
          idContext(ruleAtiva),
        )
      ).json()) as AutomationHistoryResponse
      assert.equal(sitBody.itens.length, expected, `Contagem da situação ${sit} divergiu`)
    }

    // (e) 30d inclui o envio de 20 dias atrás; 1d exclui os de 1d..3d
    const body30d = (await (
      await contadoresRoute.GET(getRequest('/api/automacoes/contadores?periodo=30d'))
    ).json()) as AutomationCountersResponse
    assert.equal(body30d.contadores.find(c => c.automacaoId === ruleAtiva)?.enviadas, 3)

    const body1d = (await (
      await contadoresRoute.GET(getRequest('/api/automacoes/contadores?periodo=1d'))
    ).json()) as AutomationCountersResponse
    assert.equal(body1d.contadores.find(c => c.automacaoId === ruleAtiva)?.enviadas, 1)

    // (g) periodo=tudo na rota de contadores -> 400
    const resTudo = await contadoresRoute.GET(getRequest('/api/automacoes/contadores?periodo=tudo'))
    assert.equal(resTudo.status, 400)
  })

  test('HR-8 privacidade: resposta mascarada sem PII e SQL sem colunas sensíveis', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({
      companyId: COMPANY_A_ID,
      phone: TEST_PHONE,
      name: 'Maria Silva Souza',
      email: 'maria.silva@exemplo.com',
      cpfCnpj: '123.456.789-00',
      productId: 'EXT-PROD-9988',
      productName: 'Curso Privacidade',
      transactionId: 'HP-TX-SECRETO-77',
      boletoUrl: 'https://pag.exemplo.com/boleto/token-secreto-boleto',
      boletoCode: '23793.38128.60000.000003',
      pixCode: '00020126580014br.gov.bcb.pix.segredo',
      checkoutUrl: 'https://checkout.exemplo.com/secreto',
    })
    const enrId = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId,
      leadId,
      phone: TEST_PHONE,
      eventKey: 'tx:priv',
    })
    await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'failed',
      error: `Meta rejeitou ${TEST_PHONE} maria.silva@exemplo.com token=abc123`,
      externalWamid: 'wamid.SECRETO.999',
      snapshot: {
        v: 1,
        ruleId,
        ruleVersion: 1,
        stepKey: TEST_STEP_KEYS[0],
        stepId: stepIds[0],
        position: 1,
        totalSteps: 1,
        delayMinutes: 30,
        triggerEvent: 'boleto_gerado',
        eventOccurredAt: TEST_T0.toISOString(),
        messageType: 'text',
        templateName: null,
        templateLanguage: null,
        templateVariablesMap: { '1': 'VALOR_SECRETO_VAR' },
        templateSnapshot: null,
        content: 'TEXTO_SECRETO_DA_MENSAGEM_LIVRE',
      },
    })

    harness.resetQueryCounts()
    const resHist = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo`),
      idContext(ruleId),
    )
    const resCnt = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
    assert.equal(resHist.status, 200)
    assert.equal(resCnt.status, 200)

    const bodyHist = (await resHist.json()) as AutomationHistoryResponse
    const bodyCnt = (await resCnt.json()) as AutomationCountersResponse
    const combinedJson = JSON.stringify({ bodyHist, bodyCnt })

    // Máscaras presentes
    assert.ok(combinedJson.includes('(11) 9****-0001'))
    assert.ok(combinedJson.includes('Maria S.'))

    // Dados sensíveis ausentes
    const forbiddenInResponse = [
      '5511999990001',
      '11999990001',
      '999990001',
      'maria.silva',
      '@exemplo.com',
      '123.456.789-00',
      'token-secreto-boleto',
      '23793.38128',
      'br.gov.bcb.pix.segredo',
      'checkout.exemplo.com',
      'HP-TX-SECRETO-77',
      'EXT-PROD-9988',
      'Souza',
      'token=abc123',
      'Meta rejeitou',
      'wamid',
      'TEXTO_SECRETO_DA_MENSAGEM_LIVRE',
      'VALOR_SECRETO_VAR',
      'lead_id',
      'leadId',
      'AUTOMATION_ENGINE_COMPANY_IDS',
    ]
    for (const secret of forbiddenInResponse) {
      assert.equal(
        combinedJson.includes(secret),
        false,
        `Dado sensível vazou na resposta: ${secret}`,
      )
    }

    // SQL executado nunca seleciona colunas sensíveis
    const allSql = harness.getExecutedSql().join('\n')
    const forbiddenInSql = [
      'email',
      'cpf_cnpj',
      'boleto_',
      'pix_code',
      'pix_',
      'checkout_url',
      'transaction_id',
      'product_id',
      'external_wamid',
      ' content',
      'template_snapshot',
    ]
    for (const token of forbiddenInSql) {
      assert.equal(
        allSql.includes(token),
        false,
        `Coluna ou token proibido no SQL executado: ${token}`,
      )
    }
    assert.doesNotMatch(
      allSql,
      /(?:^|[\s,])j\.error\s*(?:,|\bAS\b|\bFROM\b)/i,
      'Coluna j.error bruta não pode ser selecionada no SQL executado',
    )
  })

  test('HR-9 validação de query, chave repetida, cursor inválido e id inválido sem alterar banco', async () => {
    const { ruleId } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const beforeCounts = await getAllTableCounts()

    const badQueries = [
      `/api/automacoes/${ruleId}/historico?limite=0`,
      `/api/automacoes/${ruleId}/historico?limite=51`,
      `/api/automacoes/${ruleId}/historico?limite=abc`,
      `/api/automacoes/${ruleId}/historico?limite=1.5`,
      `/api/automacoes/${ruleId}/historico?limite=`,
      `/api/automacoes/${ruleId}/historico?situacao=foo`,
      `/api/automacoes/${ruleId}/historico?periodo=2d`,
      `/api/automacoes/${ruleId}/historico?x=1`,
      `/api/automacoes/${ruleId}/historico?situacao=todas&situacao=enviada`,
    ]
    for (const url of badQueries) {
      const res = await historicoRoute.GET(getRequest(url), idContext(ruleId))
      assert.equal(res.status, 400, `Esperado 400 para ${url}`)
    }

    const resBadCursor = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?cursor=lixoInvalido123`),
      idContext(ruleId),
    )
    assert.equal(resBadCursor.status, 400)
    assert.equal((await resBadCursor.json()).codigo, 'CURSOR_INVALIDO')

    for (const badId of ['abc', '0', '-1', '99999999999']) {
      const res = await historicoRoute.GET(
        getRequest(`/api/automacoes/${badId}/historico`),
        idContext(badId),
      )
      assert.equal(res.status, 404, `Esperado 404 para id=${badId}`)
      assert.equal((await res.json()).codigo, 'NAO_ENCONTRADA')
    }

    const resBadCnt = await contadoresRoute.GET(
      getRequest('/api/automacoes/contadores?periodo=7d&periodo=30d'),
    )
    assert.equal(resBadCnt.status, 400)

    assert.deepEqual(await getAllTableCounts(), beforeCounts)
  })

  test('HR-10 sem N+1: contadores = 1 consulta (3 ou 30 regras); histórico p1 = 3, p2 = 2 (limite 5 ou 50)', async () => {
    const leadId = await seedLead({ companyId: COMPANY_A_ID })
    const ruleIds: number[] = []
    for (let i = 0; i < 3; i++) {
      const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, {
        companyId: COMPANY_A_ID,
        name: `Regra N1 ${i}`,
      })
      ruleIds.push(ruleId)
      const enrId = await seedEnrollment({
        companyId: COMPANY_A_ID,
        ruleId,
        leadId,
        eventKey: `tx:n1:${i}`,
      })
      const countForRule = i === 0 ? 60 : 5
      await pg.query(
        `
          INSERT INTO message_jobs (
            lead_id, scheduled_for, status, job_type, idempotency_key,
            automation_rule_id, automation_step_id, automation_enrollment_id, created_at
          )
          SELECT
            $1,
            NOW() + interval '1 hour',
            'pending',
            $2,
            'auto:n1:' || $3::text || ':' || g::text,
            $3::int,
            $4::int,
            $5::int,
            NOW() - (g * interval '1 second')
          FROM generate_series(1, $6::int) AS g
        `,
        [leadId, AUTOMATION_JOB_TYPE, ruleId, stepIds[0], enrId, countForRule],
      )
    }

    harness.resetQueryCounts()
    const resCnt3 = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
    assert.equal(resCnt3.status, 200)
    assert.equal(harness.getQueryCount(), 1)

    // Acrescenta mais 27 regras (total 30)
    for (let i = 3; i < 30; i++) {
      await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID, name: `Regra N1 ${i}` })
    }
    harness.resetQueryCounts()
    const resCnt30 = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
    assert.equal(resCnt30.status, 200)
    assert.equal(((await resCnt30.json()) as AutomationCountersResponse).contadores.length, 30)
    assert.equal(harness.getQueryCount(), 1)

    // Histórico página 1 e página 2 com limite=5 e limite=50 (60 envios -> ambos têm p1 e p2)
    const targetRuleId = ruleIds[0]
    for (const lim of [5, 50]) {
      harness.resetQueryCounts()
      const p1Res = await historicoRoute.GET(
        getRequest(`/api/automacoes/${targetRuleId}/historico?periodo=tudo&limite=${lim}`),
        idContext(targetRuleId),
      )
      assert.equal(p1Res.status, 200)
      assert.equal(harness.getQueryCount(), 3, `Página 1 com limite=${lim} deve fazer 3 consultas`)
      const p1 = (await p1Res.json()) as AutomationHistoryResponse
      assert.equal(p1.itens.length, lim)
      assert.ok(p1.proximoCursor)

      harness.resetQueryCounts()
      const p2Res = await historicoRoute.GET(
        getRequest(`/api/automacoes/${targetRuleId}/historico?periodo=tudo&limite=${lim}&cursor=${encodeURIComponent(p1.proximoCursor)}`),
        idContext(targetRuleId),
      )
      assert.equal(p2Res.status, 200)
      assert.equal(harness.getQueryCount(), 2, `Página 2 com limite=${lim} deve fazer 2 consultas`)
    }
  })

  test('HR-11 EXPLAIN prova o uso do índice parcial message_jobs_automation_rule_created_idx', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({ companyId: COMPANY_A_ID })
    const enrId = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId,
      leadId,
      eventKey: 'tx:explain',
    })
    for (let i = 0; i < 10; i++) {
      await seedJob({ leadId, ruleId, stepId: stepIds[0], enrollmentId: enrId })
    }
    await pg.exec('ANALYZE message_jobs;')

    const dialect = new PgDialect()
    const compiled = dialect.sqlToQuery(
      historyRepo.buildHistoryQuery({
        companyId: COMPANY_A_ID,
        ruleId,
        situacao: 'todas',
        desde: new Date(TEST_T0.getTime() - 7 * DAY_MS),
        cursor: null,
        limite: 25,
      }),
    )

    await pg.exec('SET enable_seqscan = off;')
    try {
      let planRows: Array<{ 'QUERY PLAN': string }>
      try {
        planRows = (
          await pg.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${compiled.sql}`, compiled.params)
        ).rows
      } catch {
        const interpolated = interpolateSqlForExplain(compiled.sql, compiled.params)
        planRows = (await pg.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${interpolated}`)).rows
      }

      const planText = planRows.map(r => r['QUERY PLAN']).join('\n')
      assert.ok(
        planText.includes('message_jobs_automation_rule_created_idx'),
        `Plano esperado com índice parcial message_jobs_automation_rule_created_idx, obtido:\n${planText}`,
      )
      // O índice precisa ser usado como condição de busca da regra (não só aparecer no plano).
      assert.ok(
        planText.includes(`Index Cond: ((automation_rule_id = ${ruleId})`),
        `Plano sem Index Cond pela regra, obtido:\n${planText}`,
      )
    } finally {
      await pg.exec('SET enable_seqscan = on;')
    }
  })

  test('HR-12 somente leitura: nenhuma consulta executada pelas rotas faz escrita', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({ companyId: COMPANY_A_ID })
    await seedJob({ leadId, ruleId, stepId: stepIds[0] })

    harness.resetQueryCounts()
    const resHist = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico`),
      idContext(ruleId),
    )
    const resCnt = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
    assert.equal(resHist.status, 200)
    assert.equal(resCnt.status, 200)

    const writeStart = /^\s*(INSERT|UPDATE|DELETE|TRUNCATE|CREATE)\b/i
    for (const sqlText of harness.getExecutedSql()) {
      assert.doesNotMatch(sqlText, writeStart, `SQL de escrita executado: ${sqlText}`)
    }
    assert.equal(harness.fetchMock.mock.callCount(), 0)
  })

  test('HR-13 erro de banco devolve 500 genérico e não vaza parâmetros nem SQL no console.error', async () => {
    const { ruleId } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })

    const dbExecMock = mock.method(harness.rawDb, 'execute', async () => {
      throw new Error(`select * from message_jobs params: ${TEST_PHONE}, Maria`)
    })
    const consoleErrMock = mock.method(console, 'error', () => undefined)

    try {
      const resHist = await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico`),
        idContext(ruleId),
      )
      assert.equal(resHist.status, 500)
      assert.equal(resHist.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await resHist.json(), {
        error: 'Não foi possível concluir. Tente de novo.',
      })

      const resCnt = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
      assert.equal(resCnt.status, 500)
      assert.equal(resCnt.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await resCnt.json(), {
        error: 'Não foi possível concluir. Tente de novo.',
      })

      assert.ok(consoleErrMock.mock.callCount() >= 2)
      const loggedText = consoleErrMock.mock.calls
        .map(call => call.arguments.map(arg => String(arg)).join(' '))
        .join('\n')

      for (const secret of [TEST_PHONE, 'Maria', 'params', 'select']) {
        assert.equal(
          loggedText.includes(secret),
          false,
          `Informação sensível vazou no console.error: ${secret}`,
        )
      }
    } finally {
      dbExecMock.mock.restore()
      consoleErrMock.mock.restore()
    }
  })

  test('HR-14 estados da regra (rascunho, ativa, pausada, arquivada) e motor.estado sem vazar env', async () => {
    const statuses = ['rascunho', 'ativa', 'pausada', 'arquivada'] as const
    const leadId = await seedLead({ companyId: COMPANY_A_ID })

    for (const status of statuses) {
      const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, {
        companyId: COMPANY_A_ID,
        name: `Regra ${status}`,
        status,
        activatedAt: status === 'rascunho' ? null : TEST_ACTIVATED_AT,
      })
      if (status !== 'rascunho') {
        await seedJob({ leadId, ruleId, stepId: stepIds[0], status: 'sent' })
      }

      harness.setCompanyIdsEnv(`${COMPANY_A_ID},${COMPANY_B_ID}`)
      const resOn = await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo`),
        idContext(ruleId),
      )
      assert.equal(resOn.status, 200)
      const bodyOn = (await resOn.json()) as AutomationHistoryResponse
      assert.equal(bodyOn.automacao.status, status)
      assert.equal(bodyOn.motor.estado, 'ligado')
      assert.equal(bodyOn.itens.length, status === 'rascunho' ? 0 : 1)
      const rawOn = JSON.stringify(bodyOn)
      assert.equal(rawOn.includes(`${COMPANY_A_ID},${COMPANY_B_ID}`), false)
      assert.equal(rawOn.includes('AUTOMATION_ENGINE_COMPANY_IDS'), false)

      harness.setCompanyIdsEnv(undefined)
      const resOff = await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo`),
        idContext(ruleId),
      )
      const bodyOff = (await resOff.json()) as AutomationHistoryResponse
      assert.equal(bodyOff.motor.estado, 'desligado')
    }

    // Isabela (isabela-fanini): 'ligado' com o id na env e 'desligado' sem o id. Nunca 'excluida' (dono, 08/12/2026).
    const { ruleId: ruleIsabela } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_ISABELA_ID,
      name: 'Regra Isabela',
    })
    harness.setCompanyIdsEnv(`${COMPANY_A_ID},${COMPANY_ISABELA_ID}`)
    asCompany(COMPANY_ISABELA_ID, 'isabela-fanini', 'admin')
    const resIso = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleIsabela}/historico`),
      idContext(ruleIsabela),
    )
    assert.equal(resIso.status, 200)
    const bodyIso = (await resIso.json()) as AutomationHistoryResponse
    assert.equal(bodyIso.motor.estado, 'ligado')

    harness.setCompanyIdsEnv(String(COMPANY_A_ID))
    const resIsoOff = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleIsabela}/historico`),
      idContext(ruleIsabela),
    )
    assert.equal(resIsoOff.status, 200)
    assert.equal(((await resIsoOff.json()) as AutomationHistoryResponse).motor.estado, 'desligado')
  })

  test('HR-15 somente envios do motor (job_type automation_step) aparecem e contam', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({ companyId: COMPANY_A_ID })

    const motorJobId = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      jobType: AUTOMATION_JOB_TYPE,
    })
    // Legado (job_type null e rule null)
    await seedJob({ leadId, ruleId: null, jobType: null })
    // Inconsistente (job_type 'followup' com automation_rule_id da regra)
    await seedJob({ leadId, ruleId, jobType: 'followup' })
    // Disparo em massa com automation_rule_id da regra
    await seedJob({ leadId, ruleId, jobType: 'mass_dispatch' })

    const bodyHist = (await (
      await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo`),
        idContext(ruleId),
      )
    ).json()) as AutomationHistoryResponse
    assert.deepEqual(bodyHist.itens.map(i => i.id), [motorJobId])
    assert.equal(bodyHist.resumo?.total, 1)

    const bodyCnt = (await (
      await contadoresRoute.GET(getRequest('/api/automacoes/contadores?periodo=7d'))
    ).json()) as AutomationCountersResponse
    assert.equal(bodyCnt.contadores[0].agendadas, 1)
  })

  test('HR-16 envio com created_at NULL fica fora do histórico e dos contadores sem erro', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({ companyId: COMPANY_A_ID })

    const validId = await seedJob({ leadId, ruleId, stepId: stepIds[0] })
    await seedJob({ leadId, ruleId, stepId: stepIds[0], createdAt: null })

    const resHist = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo`),
      idContext(ruleId),
    )
    assert.equal(resHist.status, 200)
    const bodyHist = (await resHist.json()) as AutomationHistoryResponse
    assert.deepEqual(bodyHist.itens.map(i => i.id), [validId])
    assert.equal(bodyHist.resumo?.total, 1)

    const resCnt = await contadoresRoute.GET(getRequest('/api/automacoes/contadores'))
    assert.equal(resCnt.status, 200)
    const bodyCnt = (await resCnt.json()) as AutomationCountersResponse
    assert.equal(bodyCnt.contadores[0].agendadas, 1)
  })

  test('HR-17 regra ativa sem envios devolve vazio com resumo zerado, e página seguinte traz resumo null', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })

    const resEmpty = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico`),
      idContext(ruleId),
    )
    assert.equal(resEmpty.status, 200)
    const bodyEmpty = (await resEmpty.json()) as AutomationHistoryResponse
    assert.deepEqual(bodyEmpty.itens, [])
    assert.equal(bodyEmpty.temMais, false)
    assert.equal(bodyEmpty.proximoCursor, null)
    assert.deepEqual(bodyEmpty.resumo, {
      agendadas: 0,
      enviadas: 0,
      canceladas: 0,
      canceladasPagou: 0,
      bloqueadas: 0,
      falhas: 0,
      total: 0,
      inscricoesAtivas: 0,
    })

    // Com 2 envios e limite=1: p1 tem resumo, p2 tem resumo null
    const leadId = await seedLead({ companyId: COMPANY_A_ID })
    await seedJob({ leadId, ruleId, stepId: stepIds[0] })
    await seedJob({ leadId, ruleId, stepId: stepIds[1] })

    const p1 = (await (
      await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico?limite=1`),
        idContext(ruleId),
      )
    ).json()) as AutomationHistoryResponse
    assert.ok(p1.resumo !== null)
    assert.equal(p1.temMais, true)
    assert.ok(p1.proximoCursor)

    const p2 = (await (
      await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico?limite=1&cursor=${encodeURIComponent(p1.proximoCursor!)}`),
        idContext(ruleId),
      )
    ).json()) as AutomationHistoryResponse
    assert.equal(p2.resumo, null)
    assert.equal(p2.temMais, false)
    assert.equal(p2.proximoCursor, null)
  })

  test('HR-18 envio com automation_enrollment_id NULL usa telefone do lead e responde 200', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({
      companyId: COMPANY_A_ID,
      phone: TEST_PHONE,
      name: TEST_LEAD_NAME,
    })
    const enrId = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId,
      leadId,
      eventKey: 'tx:del-enr',
    })
    await seedJob({ leadId, ruleId, stepId: stepIds[0], enrollmentId: enrId })

    // Apaga a inscrição: ON DELETE SET NULL zera automation_enrollment_id no job
    await pg.query(`DELETE FROM automation_enrollments WHERE id = $1`, [enrId])

    const res = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo`),
      idContext(ruleId),
    )
    assert.equal(res.status, 200)
    const body = (await res.json()) as AutomationHistoryResponse
    assert.equal(body.itens.length, 1)
    assert.equal(body.itens[0].inscricaoId, null)
    assert.equal(body.itens[0].contato.nome, 'Maria S.')
    assert.equal(body.itens[0].contato.telefone, '(11) 9****-0001')
  })

  test('HR-19 datas saem em ISO UTC com Z e milissegundos batendo com os valores gravados', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({ companyId: COMPANY_A_ID })
    const enrId = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId,
      leadId,
      eventKey: 'tx:datas',
      eventOccurredAt: new Date('2026-12-07T13:00:00.000Z'),
      status: 'interrompida',
      stopReason: 'pagou',
      stoppedAt: new Date('2026-12-07T15:45:00.000Z'),
    })

    const sentId = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      enrollmentId: enrId,
      status: 'sent',
      scheduledFor: '2026-12-07 13:30:00',
      sentAt: '2026-12-07 13:31:15',
    })
    const cancelId = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[1],
      enrollmentId: enrId,
      status: 'cancelled',
      error: '[pagou] ok',
      scheduledFor: '2026-12-08 13:30:00',
    })

    const body = (await (
      await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo`),
        idContext(ruleId),
      )
    ).json()) as AutomationHistoryResponse

    const sentItem = body.itens.find(i => i.id === sentId)!
    assert.equal(sentItem.eventoEm, '2026-12-07T13:00:00.000Z')
    assert.equal(sentItem.agendadaPara, '2026-12-07T13:30:00.000Z')
    assert.equal(sentItem.enviadaEm, '2026-12-07T13:31:15.000Z')
    assert.equal(sentItem.canceladaEm, null)

    const cancelItem = body.itens.find(i => i.id === cancelId)!
    assert.equal(cancelItem.eventoEm, '2026-12-07T13:00:00.000Z')
    assert.equal(cancelItem.agendadaPara, '2026-12-08T13:30:00.000Z')
    assert.equal(cancelItem.enviadaEm, null)
    assert.equal(cancelItem.canceladaEm, '2026-12-07T15:45:00.000Z')
  })

  test('HR-20 tipo de envio: modelo traz nome do modelo; texto não traz modelo nem corpo', async () => {
    const { ruleId, stepIds } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadId = await seedLead({ companyId: COMPANY_A_ID })

    const tplJobId = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[0],
      snapshot: {
        v: 1,
        ruleId,
        ruleVersion: 1,
        stepKey: TEST_STEP_KEYS[0],
        stepId: stepIds[0],
        position: 1,
        totalSteps: 2,
        delayMinutes: 30,
        triggerEvent: 'boleto_gerado',
        eventOccurredAt: TEST_T0.toISOString(),
        messageType: 'template',
        templateName: 'boleto_lembrete_1',
        templateLanguage: 'pt_BR',
        templateVariablesMap: { '1': '{primeiro_nome}' },
        templateSnapshot: { body: 'CORPO_OCULTO_MODELO' },
        content: null,
      },
    })

    const txtJobId = await seedJob({
      leadId,
      ruleId,
      stepId: stepIds[1],
      snapshot: {
        v: 1,
        ruleId,
        ruleVersion: 1,
        stepKey: TEST_STEP_KEYS[1],
        stepId: stepIds[1],
        position: 2,
        totalSteps: 2,
        delayMinutes: 60,
        triggerEvent: 'boleto_gerado',
        eventOccurredAt: TEST_T0.toISOString(),
        messageType: 'text',
        templateName: 'NAO_MOSTRAR_EM_TEXTO',
        templateLanguage: null,
        templateVariablesMap: {},
        templateSnapshot: null,
        content: 'CONTEUDO_OCULTO_TEXTO',
      },
    })

    const body = (await (
      await historicoRoute.GET(
        getRequest(`/api/automacoes/${ruleId}/historico?periodo=tudo`),
        idContext(ruleId),
      )
    ).json()) as AutomationHistoryResponse

    const tplItem = body.itens.find(i => i.id === tplJobId)!
    assert.deepEqual(tplItem.mensagem, {
      ordem: 1,
      tipo: 'modelo',
      modelo: 'boleto_lembrete_1',
    })

    const txtItem = body.itens.find(i => i.id === txtJobId)!
    assert.deepEqual(txtItem.mensagem, {
      ordem: 2,
      tipo: 'texto',
      modelo: null,
    })

    const raw = JSON.stringify(body)
    assert.equal(raw.includes('CORPO_OCULTO_MODELO'), false)
    assert.equal(raw.includes('CONTEUDO_OCULTO_TEXTO'), false)
    assert.equal(raw.includes('NAO_MOSTRAR_EM_TEXTO'), false)
  })

  test('HR-21 job de uma regra apontando para inscrição de outra regra da mesma empresa não expõe o contato da outra', async () => {
    const { ruleId: ruleX, stepIds: stepsX } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const { ruleId: ruleY } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    const leadY = await seedLead({ companyId: COMPANY_A_ID, phone: TEST_PHONE_ALT, name: 'Joana Cruzada' })
    const enrY = await seedEnrollment({
      companyId: COMPANY_A_ID,
      ruleId: ruleY,
      leadId: leadY,
      phone: TEST_PHONE_ALT,
      eventKey: 'tx:cruzada',
    })
    const leadX = await seedLead({ companyId: COMPANY_A_ID })
    await seedJob({ leadId: leadX, ruleId: ruleX, stepId: stepsX[0], enrollmentId: enrY })

    asCompany(COMPANY_A_ID, 'demo-sac', 'admin')
    const res = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleX}/historico`),
      idContext(ruleX),
    )
    assert.equal(res.status, 200)
    const raw = JSON.stringify(await res.json())
    assert.equal(raw.includes('Joana'), false)
    assert.equal(raw.includes(TEST_PHONE_ALT), false)
    assert.equal(raw.includes(TEST_PHONE_ALT.slice(-4)), false)
  })

  test('HR-22 cursor com data de referência absurda é recusado como CURSOR_INVALIDO, nunca 500', async () => {
    const { ruleId } = await seedBoletoRuleFixture(pg, { companyId: COMPANY_A_ID })
    asCompany(COMPANY_A_ID, 'demo-sac', 'admin')
    const first = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?limite=1`),
      idContext(ruleId),
    )
    assert.equal(first.status, 200)
    const valid = historyCursorLib.encodeHistoryCursor({
      c: '2026-12-01T10:00:00.000000',
      i: 1,
      f: `${ruleId}|todas|7d`,
      r: new Date().toISOString(),
    })
    assert.ok(historyCursorLib.decodeHistoryCursor(valid))
    const absurd = historyCursorLib.encodeHistoryCursor({
      c: '2026-12-01T10:00:00.000000',
      i: 1,
      f: `${ruleId}|todas|7d`,
      r: '0000-01-01T00:00:00Z',
    })
    assert.equal(historyCursorLib.decodeHistoryCursor(absurd), null)
    const res = await historicoRoute.GET(
      getRequest(`/api/automacoes/${ruleId}/historico?cursor=${absurd}`),
      idContext(ruleId),
    )
    assert.equal(res.status, 400)
  })
})
