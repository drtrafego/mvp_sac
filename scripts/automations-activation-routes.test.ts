import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextResponse } from 'next/server'
import { rulesWouldTie } from '../src/lib/automations/activation-validate'
import {
  AUTOMATION_ENGINE_COMPANIES_ENV,
  AUTOMATION_EXCLUDED_COMPANY_SLUGS,
  AUTOMATION_JOB_TYPE,
  AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY,
} from '../src/lib/automations/constants'
import {
  createAutomationEngineHarness,
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_STEP_KEYS,
  type TypedPg,
} from './automations-engine-harness'

// Libera 'server-only' no runner node:test (mesmo padrão de scripts/automations-routes.test.ts).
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

type MockAccess = {
  company: { id: number; name: string; slug: string }
  user: { id: string; displayName?: string | null; primaryEmail?: string | null }
  role: 'admin' | 'membro' | 'platform_admin'
  memberId: number | null
}

let authHandler: (minimum: string) => Promise<MockAccess> = async () => ({
  company: { id: 1, name: 'Empresa A', slug: 'empresa-a' },
  user: { id: 'admin-a', displayName: 'Operador A', primaryEmail: 'operador-a@exemplo.com' },
  role: 'admin',
  memberId: 1,
})

let metaTemplatesHandler: (wabaId: string, accessToken: string) => Promise<unknown> = async () => []
let cancelStopHandler: (input: unknown) => Promise<{
  enrollments: number
  jobsCancelled: number
  enrollmentIds: number[]
}>

mockModule('@/lib/auth', {
  namedExports: {
    AuthError: MockAuthError,
    ForbiddenError: MockForbiddenError,
    forbiddenResponse: mockForbiddenResponse,
    requireCompanyRole: (minimum: string) => authHandler(minimum),
  },
})

mockModule('@/lib/whatsapp/meta', {
  namedExports: {
    listAllMetaTemplates: (wabaId: string, accessToken: string) =>
      metaTemplatesHandler(wabaId, accessToken),
  },
})

function jsonRequest(
  url: string,
  method: string,
  body: unknown,
  contentType = 'application/json',
): Request {
  return new Request(url, {
    method,
    headers: { 'content-type': contentType },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function idContext(id: string | number): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id: String(id) }) }
}

const RULE_SECRET_NAME = 'REGRA-SEGREDO-77'
const PRODUCT_A1_EXT = 'hot-prod-segredo-1'
const PRODUCT_A2_EXT = 'hot-prod-segredo-2'
const ALLOWED_AUDIT_KEYS = new Set([
  'revisao',
  'versao',
  'etapas',
  'plataforma',
  'evento',
  'qtdProdutos',
  'qtdBloqueios',
  'qtdAvisos',
  'motor',
  'statusAnterior',
])

let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
let pg: TypedPg
let realCancelEnrollmentsOnStop: typeof import('../src/lib/automations/enroll').cancelEnrollmentsOnStop

let ativacaoRoute: typeof import('../src/app/api/automacoes/[id]/ativacao/route')
let ativarRoute: typeof import('../src/app/api/automacoes/[id]/ativar/route')
let pausarRoute: typeof import('../src/app/api/automacoes/[id]/pausar/route')
let retomarRoute: typeof import('../src/app/api/automacoes/[id]/retomar/route')
let arquivarRoute: typeof import('../src/app/api/automacoes/[id]/arquivar/route')
let automacoesRoute: typeof import('../src/app/api/automacoes/route')
let automacaoByIdRoute: typeof import('../src/app/api/automacoes/[id]/route')
let catalogoRoute: typeof import('../src/app/api/automacoes/catalogo/route')
let repoActivation: typeof import('../src/lib/automations/repository-activation')

let companyAId = 0
let companyBId = 0
let companyIsabelaId = 0
let productA1Id = 0
let productA2Id = 0

function asCompany(
  companyId: number,
  slug: string,
  role: 'admin' | 'platform_admin' = 'admin',
) {
  authHandler = async () => ({
    company: { id: companyId, name: `Empresa ${slug}`, slug },
    user: {
      id: `user-${slug}`,
      displayName: `Operador ${slug}`,
      primaryEmail: `operador-${slug}@exemplo.com`,
    },
    role,
    memberId: role === 'platform_admin' ? null : companyId,
  })
}

async function resetMutableTables() {
  await pg.exec(`
    DELETE FROM message_jobs;
    DELETE FROM automation_enrollments;
    DELETE FROM automation_steps;
    DELETE FROM automation_rules;
    DELETE FROM sac_audit_events;
    DELETE FROM recovery_sequences;
    DELETE FROM meta_message_templates;
    DELETE FROM recovery_leads;
    DELETE FROM whatsapp_messages;
    DELETE FROM agenda_blocked_dates;
  `)
  await pg.query(
    `UPDATE settings SET whatsapp_provider = 'meta' WHERE company_id IN ($1, $2, $3)`,
    [companyAId, companyBId, companyIsabelaId],
  )
}

async function seedApprovedLocalTemplate(
  companyId: number,
  name = 'boleto_lembrete_1',
  language = 'pt_BR',
  status = 'APPROVED',
) {
  await pg.query(
    `
      INSERT INTO meta_message_templates (company_id, name, language, category, components, status)
      VALUES ($1, $2, $3, 'UTILITY', $4::jsonb, $5)
      ON CONFLICT (company_id, name, language)
      DO UPDATE SET status = EXCLUDED.status, components = EXCLUDED.components
    `,
    [
      companyId,
      name,
      language,
      JSON.stringify([{ type: 'BODY', text: 'Oi {{1}}, seu boleto está em {{2}}' }]),
      status,
    ],
  )
}

interface SeedDraftRuleOptions {
  companyId?: number
  name?: string
  platform?: string | null
  triggerEvent?: string
  productIds?: number[]
  status?: 'rascunho' | 'ativa' | 'pausada' | 'arquivada'
  revision?: number
  activatedAt?: Date | null
  stepMode?: 'template' | 'text'
  snapshotStatus?: string | null
  stepVars?: Record<string, string>
  stepText?: string
  twoSteps?: boolean
}

async function seedRule(options: SeedDraftRuleOptions = {}): Promise<{ ruleId: number; stepIds: number[] }> {
  const companyId = options.companyId ?? companyAId
  const status = options.status ?? 'rascunho'
  const revision = options.revision ?? 1
  const activatedAt =
    options.activatedAt !== undefined
      ? options.activatedAt
      : status === 'ativa'
        ? new Date('2026-12-01T12:00:00.000Z')
        : null

  const ruleRes = await pg.query<{ id: number }>(
    `
      INSERT INTO automation_rules (
        company_id, name, platform, trigger_event, product_ids, status,
        send_window, stop_on, max_per_contact_24h, version, revision, activated_at
      )
      VALUES ($1, $2, $3, $4, $5::jsonb, $6, NULL, $7::jsonb, 2, 1, $8, $9)
      RETURNING id
    `,
    [
      companyId,
      options.name ?? RULE_SECRET_NAME,
      options.platform === undefined ? 'hotmart' : options.platform,
      options.triggerEvent ?? 'boleto_gerado',
      JSON.stringify(options.productIds ?? []),
      status,
      JSON.stringify({ pagamento: true, reembolso: true, resposta: false }),
      revision,
      activatedAt ? activatedAt.toISOString() : null,
    ],
  )
  const ruleId = ruleRes.rows[0].id
  const stepMode = options.stepMode ?? 'template'
  const stepCount = options.twoSteps === false ? 1 : 2
  const stepIds: number[] = []

  for (let i = 0; i < stepCount; i++) {
    const position = i + 1
    const delayMinutes = position === 1 ? 30 : 1470
    const tplName = `boleto_lembrete_${position}`
    const snapshot =
      stepMode === 'template' && options.snapshotStatus !== null
        ? {
            name: tplName,
            language: 'pt_BR',
            category: 'UTILITY',
            status: options.snapshotStatus ?? 'APPROVED',
            body: 'Oi {{1}}, seu boleto está em {{2}}',
            components: [{ type: 'BODY', text: 'Oi {{1}}, seu boleto está em {{2}}' }],
          }
        : null

    const stepRes = await pg.query<{ id: number }>(
      `
        INSERT INTO automation_steps (
          company_id, rule_id, step_key, position, delay_minutes, message_type,
          template_name, template_language, template_variables_map, template_snapshot,
          content, is_active
        )
        VALUES ($1, $2, $3::uuid, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, true)
        RETURNING id
      `,
      [
        companyId,
        ruleId,
        TEST_STEP_KEYS[i],
        position,
        delayMinutes,
        stepMode,
        stepMode === 'template' ? tplName : null,
        stepMode === 'template' ? 'pt_BR' : null,
        JSON.stringify(
          stepMode === 'template'
            ? (options.stepVars ?? { '1': '{primeiro_nome}', '2': '{boleto_url}' })
            : {},
        ),
        snapshot ? JSON.stringify(snapshot) : null,
        stepMode === 'text'
          ? (options.stepText ?? 'Oi {primeiro_nome}, texto secreto da mensagem {boleto_url}')
          : null,
      ],
    )
    stepIds.push(stepRes.rows[0].id)
  }

  return { ruleId, stepIds }
}

async function seedDefaultApprovedTemplates(companyId: number) {
  await seedApprovedLocalTemplate(companyId, 'boleto_lembrete_1', 'pt_BR', 'APPROVED')
  await seedApprovedLocalTemplate(companyId, 'boleto_lembrete_2', 'pt_BR', 'APPROVED')
}

async function seedLeadAndEnrollmentWithJobs(companyId: number, ruleId: number, stepId: number) {
  const leadRes = await pg.query<{ id: number }>(
    `
      INSERT INTO recovery_leads (company_id, platform, event_type, phone, name, email, product_id, product_name)
      VALUES ($1, 'hotmart', 'boleto', $2, $3, $4, $5, 'Curso Alpha')
      RETURNING id
    `,
    [companyId, TEST_PHONE, TEST_LEAD_NAME, TEST_LEAD_EMAIL, PRODUCT_A1_EXT],
  )
  const leadId = leadRes.rows[0].id

  const enrRes = await pg.query<{ id: number }>(
    `
      INSERT INTO automation_enrollments (
        company_id, rule_id, rule_version, lead_id, platform, trigger_event, phone,
        transaction_id, product_external_id, event_key, event_occurred_at, status
      )
      VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', $4, 'TX-1', $5, 'tx:TX-1', NOW(), 'ativa')
      RETURNING id
    `,
    [companyId, ruleId, leadId, TEST_PHONE, PRODUCT_A1_EXT],
  )
  const enrollmentId = enrRes.rows[0].id

  const pendingJob1 = (
    await pg.query<{ id: number }>(
      `
        INSERT INTO message_jobs (
          lead_id, scheduled_for, status, job_type, idempotency_key,
          automation_rule_id, automation_step_id, automation_enrollment_id
        )
        VALUES ($1, NOW() + interval '1 hour', 'pending', $2, $3, $4, $5, $6)
        RETURNING id
      `,
      [leadId, AUTOMATION_JOB_TYPE, `auto:${ruleId}:${enrollmentId}:p1`, ruleId, stepId, enrollmentId],
    )
  ).rows[0].id

  const pendingJob2 = (
    await pg.query<{ id: number }>(
      `
        INSERT INTO message_jobs (
          lead_id, scheduled_for, status, job_type, idempotency_key,
          automation_rule_id, automation_step_id, automation_enrollment_id
        )
        VALUES ($1, NOW() + interval '2 hour', 'pending', $2, $3, $4, $5, $6)
        RETURNING id
      `,
      [leadId, AUTOMATION_JOB_TYPE, `auto:${ruleId}:${enrollmentId}:p2`, ruleId, stepId, enrollmentId],
    )
  ).rows[0].id

  const sentJob = (
    await pg.query<{ id: number }>(
      `
        INSERT INTO message_jobs (
          lead_id, scheduled_for, status, sent_at, job_type, idempotency_key,
          automation_rule_id, automation_step_id, automation_enrollment_id
        )
        VALUES ($1, NOW() - interval '1 hour', 'sent', NOW() - interval '1 hour', $2, $3, $4, $5, $6)
        RETURNING id
      `,
      [leadId, AUTOMATION_JOB_TYPE, `auto:${ruleId}:${enrollmentId}:s1`, ruleId, stepId, enrollmentId],
    )
  ).rows[0].id

  return { leadId, enrollmentId, pendingJob1, pendingJob2, sentJob }
}

before(async () => {
  harness = await createAutomationEngineHarness()
  pg = harness.pg

  const realEnrollMod = await import('../src/lib/automations/enroll')
  realCancelEnrollmentsOnStop = realEnrollMod.cancelEnrollmentsOnStop
  cancelStopHandler = input => realCancelEnrollmentsOnStop(input as Parameters<typeof realCancelEnrollmentsOnStop>[0])

  mockModule('@/lib/automations/enroll', {
    namedExports: {
      ...realEnrollMod,
      cancelEnrollmentsOnStop: (input: unknown) => cancelStopHandler(input),
    },
  })

  ativacaoRoute = await import('../src/app/api/automacoes/[id]/ativacao/route')
  ativarRoute = await import('../src/app/api/automacoes/[id]/ativar/route')
  pausarRoute = await import('../src/app/api/automacoes/[id]/pausar/route')
  retomarRoute = await import('../src/app/api/automacoes/[id]/retomar/route')
  arquivarRoute = await import('../src/app/api/automacoes/[id]/arquivar/route')
  automacoesRoute = await import('../src/app/api/automacoes/route')
  automacaoByIdRoute = await import('../src/app/api/automacoes/[id]/route')
  catalogoRoute = await import('../src/app/api/automacoes/catalogo/route')
  repoActivation = await import('../src/lib/automations/repository-activation')

  await pg.exec(`
    INSERT INTO companies (name, slug)
    VALUES ('Empresa A', 'empresa-a'), ('Empresa B', 'empresa-b'), ('Isabela', 'isabela-fanini');
  `)
  const companiesRows = await pg.query<{ id: number; slug: string }>(
    `SELECT id, slug FROM companies ORDER BY id ASC`,
  )
  companyAId = companiesRows.rows.find(c => c.slug === 'empresa-a')!.id
  companyBId = companiesRows.rows.find(c => c.slug === 'empresa-b')!.id
  companyIsabelaId = companiesRows.rows.find(c => c.slug === 'isabela-fanini')!.id

  await pg.query(
    `
      INSERT INTO settings (company_id, whatsapp_provider, meta_waba_id, meta_access_token)
      VALUES
        ($1, 'meta', 'waba-a', 'TOKEN_A_SEGREDO'),
        ($2, 'meta', 'waba-b', 'TOKEN_B_SEGREDO'),
        ($3, 'meta', 'waba-i', 'TOKEN_I_SEGREDO')
    `,
    [companyAId, companyBId, companyIsabelaId],
  )

  await pg.query(
    `
      INSERT INTO checkout_products (company_id, platform, external_id, name, variables)
      VALUES
        ($1, 'hotmart', $3, 'Curso Alpha', '{"link_grupo":"https://exemplo.com/alpha"}'::jsonb),
        ($1, 'hotmart', $4, 'Curso Beta', '{"link_grupo":"https://exemplo.com/beta"}'::jsonb),
        ($2, 'hotmart', 'hot-prod-b1', 'Curso B', '{}'::jsonb)
    `,
    [companyAId, companyBId, PRODUCT_A1_EXT, PRODUCT_A2_EXT],
  )
  const prodRows = await pg.query<{ id: number; external_id: string }>(
    `SELECT id, external_id FROM checkout_products`,
  )
  productA1Id = prodRows.rows.find(p => p.external_id === PRODUCT_A1_EXT)!.id
  productA2Id = prodRows.rows.find(p => p.external_id === PRODUCT_A2_EXT)!.id
})

after(async () => {
  await harness.close()
})

beforeEach(async () => {
  await resetMutableTables()
  asCompany(companyAId, 'empresa-a')
  harness.setCompanyIdsEnv(String(companyAId))
  cancelStopHandler = input => realCancelEnrollmentsOnStop(input as Parameters<typeof realCancelEnrollmentsOnStop>[0])
  metaTemplatesHandler = async () => []
})

afterEach(() => {
  harness.setCompanyIdsEnv(undefined)
})

describe('ACT-R: rotas e persistência da ativação segura (PGlite)', () => {
  test('ACT-R1: ativar regra válida grava status ativa, activated_at, activated_by, revision+1 e auditoria', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    const { ruleId } = await seedRule()
    const beforeMs = Date.now()

    const res = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(ruleId),
    )
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')

    const body = await res.json()
    assert.equal(body.automacao.status, 'ativa')
    assert.equal(body.automacao.revisao, 2)
    assert.equal(body.somenteLeitura, true)
    assert.deepEqual(body.motor, { estado: 'ligado' })

    const dbRule = (
      await pg.query<{
        status: string
        activated_at: string | Date | null
        activated_by: string | null
        paused_at: string | Date | null
        revision: number
      }>(
        `SELECT status, activated_at, activated_by, paused_at, revision FROM automation_rules WHERE id = $1`,
        [ruleId],
      )
    ).rows[0]
    assert.equal(dbRule.status, 'ativa')
    assert.ok(dbRule.activated_at !== null)
    const activatedMs = new Date(dbRule.activated_at as string | Date).getTime()
    assert.ok(Math.abs(activatedMs - beforeMs) <= 5_000)
    assert.equal(dbRule.activated_by, 'user-empresa-a')
    assert.equal(dbRule.paused_at, null)
    assert.equal(dbRule.revision, 2)

    const audit = await pg.query<{ type: string; reference_id: string }>(
      `SELECT type, reference_id FROM sac_audit_events WHERE company_id = $1 AND type = 'automation_activated'`,
      [companyAId],
    )
    assert.equal(audit.rows.length, 1)
    assert.equal(audit.rows[0].reference_id, String(ruleId))
  })

  test('ACT-R2: ativar regra inválida (texto na Meta) devolve 422 ATIVACAO_BLOQUEADA sem alterar banco', async () => {
    const { ruleId } = await seedRule({ stepMode: 'text' })

    const res = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(ruleId),
    )
    assert.equal(res.status, 422)
    const body = await res.json()
    assert.equal(body.codigo, 'ATIVACAO_BLOQUEADA')
    assert.ok(body.bloqueios.some((b: { codigo: string }) => b.codigo === 'TEXTO_NA_API_OFICIAL'))

    const dbRule = (
      await pg.query<{ status: string; revision: number }>(
        `SELECT status, revision FROM automation_rules WHERE id = $1`,
        [ruleId],
      )
    ).rows[0]
    assert.deepEqual(dbRule, { status: 'rascunho', revision: 1 })

    const auditCount = (
      await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM sac_audit_events`)
    ).rows[0].total
    assert.equal(auditCount, 0)
  })

  test('ACT-R3: conferência de modelo (REJECTED, sem linha local, PENDING, APPROVED e snapshot nulo)', async () => {
    // (a) snapshot REJECTED -> 422 MODELO_NAO_APROVADO
    await seedDefaultApprovedTemplates(companyAId)
    const rRejected = await seedRule({ snapshotStatus: 'REJECTED', twoSteps: false })
    const resA = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rRejected.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rRejected.ruleId),
    )
    assert.equal(resA.status, 422)
    assert.ok((await resA.json()).bloqueios.some((b: { codigo: string }) => b.codigo === 'MODELO_NAO_APROVADO'))

    // (b) snapshot APPROVED sem linha local -> 422 MODELO_NAO_SINCRONIZADO
    await pg.exec(`DELETE FROM meta_message_templates;`)
    const rNoLocal = await seedRule({ twoSteps: false })
    const resB = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rNoLocal.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rNoLocal.ruleId),
    )
    assert.equal(resB.status, 422)
    assert.ok((await resB.json()).bloqueios.some((b: { codigo: string }) => b.codigo === 'MODELO_NAO_SINCRONIZADO'))

    // (c) linha local PENDING -> 422 MODELO_NAO_SINCRONIZADO
    await seedApprovedLocalTemplate(companyAId, 'boleto_lembrete_1', 'pt_BR', 'PENDING')
    const resC = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rNoLocal.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rNoLocal.ruleId),
    )
    assert.equal(resC.status, 422)
    assert.ok((await resC.json()).bloqueios.some((b: { codigo: string }) => b.codigo === 'MODELO_NAO_SINCRONIZADO'))

    // (d) linha local APPROVED -> 200
    await seedApprovedLocalTemplate(companyAId, 'boleto_lembrete_1', 'pt_BR', 'APPROVED')
    const resD = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rNoLocal.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rNoLocal.ruleId),
    )
    assert.equal(resD.status, 200)

    // (e) snapshot ausente (null) -> 422 MODELO_NAO_CONFERIDO como erro
    const rNullSnap = await seedRule({
      snapshotStatus: null,
      productIds: [productA1Id],
      twoSteps: false,
    })
    const resE = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rNullSnap.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rNullSnap.ruleId),
    )
    assert.equal(resE.status, 422)
    const bodyE = await resE.json()
    assert.ok(
      bodyE.bloqueios.some(
        (b: { codigo: string; gravidade: string }) =>
          b.codigo === 'MODELO_NAO_CONFERIDO' && b.gravidade === 'erro',
      ),
    )
  })

  test('ACT-R4: conflito com regra ativa de mesmo formato bloqueia, formato diferente e outra empresa passam', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    await seedDefaultApprovedTemplates(companyBId)

    await seedRule({ status: 'ativa', name: 'Regra X Ativa', productIds: [] })
    const rSameShape = await seedRule({ status: 'rascunho', name: 'Regra Y', productIds: [] })

    const resConflict = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rSameShape.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rSameShape.ruleId),
    )
    assert.equal(resConflict.status, 422)
    assert.ok(
      (await resConflict.json()).bloqueios.some(
        (b: { codigo: string }) => b.codigo === 'CONFLITO_REGRA_ATIVA',
      ),
    )
    const yRow = (
      await pg.query<{ status: string }>(`SELECT status FROM automation_rules WHERE id = $1`, [
        rSameShape.ruleId,
      ])
    ).rows[0]
    assert.equal(yRow.status, 'rascunho')

    // Formato diferente (com produto específico) -> 200
    const rWithProd = await seedRule({
      status: 'rascunho',
      name: 'Regra Produto',
      productIds: [productA1Id],
    })
    const resDiff = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rWithProd.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rWithProd.ruleId),
    )
    assert.equal(resDiff.status, 200)

    // Outra empresa com mesmo formato da Regra X -> 200 (isolamento)
    asCompany(companyBId, 'empresa-b')
    const rOtherCompany = await seedRule({
      companyId: companyBId,
      status: 'rascunho',
      name: 'Regra Empresa B',
      productIds: [],
    })
    const resOther = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rOtherCompany.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rOtherCompany.ruleId),
    )
    assert.equal(resOther.status, 200)
  })

  test('ACT-R4b: guarda NOT EXISTS em SQL impede corrida e classifyTransitionFailure devolve 409 CONFLITO_ATIVACAO', async () => {
    const x = await seedRule({ status: 'ativa', name: 'Regra X', productIds: [] })
    const y = await seedRule({ status: 'rascunho', name: 'Regra Y', productIds: [] })

    const updated = await repoActivation.executeActivationUpdate({
      companyId: companyAId,
      ruleId: y.ruleId,
      revisao: 1,
      actor: { id: 'user-empresa-a', displayName: 'Operador A' },
      payload: { versao: 1, etapas: 2, plataforma: 'hotmart', evento: 'boleto_gerado', qtdProdutos: 0, qtdBloqueios: 0, qtdAvisos: 0, motor: 'ligado' },
    })
    assert.equal(updated.length, 0)

    await assert.rejects(
      () =>
        repoActivation.classifyTransitionFailure({
          companyId: companyAId,
          ruleId: y.ruleId,
          expectedRevision: 1,
          validStatuses: ['rascunho'],
          transition: 'ativar',
        }),
      (err: unknown) => {
        const ae = err as { codigo?: string; status?: number }
        assert.equal(ae.codigo, 'CONFLITO_ATIVACAO')
        assert.equal(ae.status, 409)
        return true
      },
    )

    const yStatus = (
      await pg.query<{ status: string }>(`SELECT status FROM automation_rules WHERE id = $1`, [
        y.ruleId,
      ])
    ).rows[0].status
    assert.equal(yStatus, 'rascunho')
    const yAudit = (
      await pg.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM sac_audit_events WHERE reference_id = $1`,
        [String(y.ruleId)],
      )
    ).rows[0].total
    assert.equal(yAudit, 0)

    // Sem X ativa, o mesmo UPDATE atômico passa
    await pg.query(`UPDATE automation_rules SET status = 'pausada' WHERE id = $1`, [x.ruleId])
    const updatedAfter = await repoActivation.executeActivationUpdate({
      companyId: companyAId,
      ruleId: y.ruleId,
      revisao: 1,
      actor: { id: 'user-empresa-a', displayName: 'Operador A' },
      payload: { versao: 1, etapas: 2, plataforma: 'hotmart', evento: 'boleto_gerado', qtdProdutos: 0, qtdBloqueios: 0, qtdAvisos: 0, motor: 'ligado' },
    })
    assert.equal(updatedAfter.length, 1)
  })

  test('ACT-R5: revisão velha (409 REVISAO), clique duplo, pausar com revisão velha e PUT pós-ativação', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    const { ruleId } = await seedRule({ revision: 2 })

    // (a) ativar com revisão antiga via rota -> 409 REVISAO
    const resStale = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(ruleId),
    )
    assert.equal(resStale.status, 409)
    assert.equal((await resStale.json()).codigo, 'REVISAO')

    // Também valida a guarda SQL direta de revisão (M1)
    const staleSql = await repoActivation.executeActivationUpdate({
      companyId: companyAId,
      ruleId,
      revisao: 1,
      actor: { id: 'user-empresa-a', displayName: 'Operador A' },
      payload: { versao: 1, etapas: 2, plataforma: 'hotmart', evento: 'boleto_gerado', qtdProdutos: 0, qtdBloqueios: 0, qtdAvisos: 0, motor: 'ligado' },
    })
    assert.equal(staleSql.length, 0)

    const stillDraft = (
      await pg.query<{ status: string; revision: number }>(
        `SELECT status, revision FROM automation_rules WHERE id = $1`,
        [ruleId],
      )
    ).rows[0]
    assert.deepEqual(stillDraft, { status: 'rascunho', revision: 2 })

    // (b) clique duplo: 2 POSTs seguidos com mesmo corpo -> 1o 200, 2o 409 TRANSICAO_INVALIDA, 1 auditoria;
    //     e corrida contra salvamento concorrente (revisão subiu enquanto continuava rascunho) bloqueada no SQL (M1)
    const rRaceRev = await seedRule({ status: 'rascunho', revision: 3, productIds: [productA2Id] })
    const raceRevSql = await repoActivation.executeActivationUpdate({
      companyId: companyAId,
      ruleId: rRaceRev.ruleId,
      revisao: 2,
      actor: { id: 'user-empresa-a', displayName: 'Operador A' },
      payload: { versao: 1, etapas: 2, plataforma: 'hotmart', evento: 'boleto_gerado', qtdProdutos: 1, qtdBloqueios: 0, qtdAvisos: 0, motor: 'ligado' },
    })
    assert.equal(raceRevSql.length, 0)

    const first = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', {
        revisao: 2,
        confirmacao: true,
      }),
      idContext(ruleId),
    )
    const second = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', {
        revisao: 2,
        confirmacao: true,
      }),
      idContext(ruleId),
    )
    assert.equal(first.status, 200)
    assert.equal(second.status, 409)
    assert.equal((await second.json()).codigo, 'TRANSICAO_INVALIDA')

    const auditCount = (
      await pg.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM sac_audit_events WHERE type = 'automation_activated' AND reference_id = $1`,
        [String(ruleId)],
      )
    ).rows[0].total
    assert.equal(auditCount, 1)

    // (c) pausar com revisão velha -> 409 REVISAO
    const resPauseStale = await pausarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/pausar`, 'POST', { revisao: 2 }),
      idContext(ruleId),
    )
    assert.equal(resPauseStale.status, 409)
    assert.equal((await resPauseStale.json()).codigo, 'REVISAO')

    // (d) PUT depois de ativar com a revisão antiga -> 409 NAO_EDITAVEL e conteúdo intacto
    const resPut = await automacaoByIdRoute.PUT(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}`, 'PUT', {
        revisao: 2,
        nome: 'Nome Hackeado',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        regras: {
          janela: null,
          pararQuando: { pagamento: true, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
        etapas: [],
      }),
      idContext(ruleId),
    )
    assert.equal(resPut.status, 409)
    assert.equal((await resPut.json()).codigo, 'NAO_EDITAVEL')
    const afterPut = (
      await pg.query<{ name: string; status: string }>(
        `SELECT name, status FROM automation_rules WHERE id = $1`,
        [ruleId],
      )
    ).rows[0]
    assert.deepEqual(afterPut, { name: RULE_SECRET_NAME, status: 'ativa' })
  })

  test('ACT-R6: confirmação obrigatória (400), Content-Type (415) e JSON quebrado (400 JSON_INVALIDO)', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    const { ruleId } = await seedRule()

    for (const payload of [{ revisao: 1 }, { revisao: 1, confirmacao: false }, {}]) {
      const res = await ativarRoute.POST(
        jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', payload),
        idContext(ruleId),
      )
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.ok(JSON.stringify(body).includes('confirmacao'))
    }

    const res415 = await ativarRoute.POST(
      jsonRequest(
        `http://localhost/api/automacoes/${ruleId}/ativar`,
        'POST',
        '{"revisao":1,"confirmacao":true}',
        'text/plain',
      ),
      idContext(ruleId),
    )
    assert.equal(res415.status, 415)

    const resBadJson = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', '{quebrado'),
      idContext(ruleId),
    )
    assert.equal(resBadJson.status, 400)
    assert.equal((await resBadJson.json()).codigo, 'JSON_INVALIDO')

    const status = (
      await pg.query<{ status: string }>(`SELECT status FROM automation_rules WHERE id = $1`, [
        ruleId,
      ])
    ).rows[0].status
    assert.equal(status, 'rascunho')
  })

  test('ACT-R7: papel membro -> 403, sem sessão -> 401 nas 5 rotas; platform_admin -> 200 na prévia', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    const { ruleId } = await seedRule()

    const callAllFive = () =>
      Promise.all([
        ativacaoRoute.GET(
          new Request(`http://localhost/api/automacoes/${ruleId}/ativacao`),
          idContext(ruleId),
        ),
        ativarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', {
            revisao: 1,
            confirmacao: true,
          }),
          idContext(ruleId),
        ),
        pausarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${ruleId}/pausar`, 'POST', { revisao: 1 }),
          idContext(ruleId),
        ),
        retomarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${ruleId}/retomar`, 'POST', { revisao: 1 }),
          idContext(ruleId),
        ),
        arquivarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${ruleId}/arquivar`, 'POST', {}),
          idContext(ruleId),
        ),
      ])

    authHandler = async minimum => {
      assert.equal(minimum, 'admin')
      throw new MockForbiddenError()
    }
    for (const res of await callAllFive()) {
      assert.equal(res.status, 403)
    }

    authHandler = async () => {
      throw new MockAuthError()
    }
    for (const res of await callAllFive()) {
      assert.equal(res.status, 401)
    }

    const auditCount = (
      await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM sac_audit_events`)
    ).rows[0].total
    assert.equal(auditCount, 0)

    asCompany(companyAId, 'empresa-a', 'platform_admin')
    const previewRes = await ativacaoRoute.GET(
      new Request(`http://localhost/api/automacoes/${ruleId}/ativacao`),
      idContext(ruleId),
    )
    assert.equal(previewRes.status, 200)
  })

  test('ACT-R8: regra de outra empresa responde 404 NAO_ENCONTRADA idêntico a inexistente nas 5 rotas', async () => {
    const { ruleId: foreignId } = await seedRule({ companyId: companyBId, name: 'Regra B' })
    const missingId = 999999
    asCompany(companyAId, 'empresa-a')

    const pairs: Array<[Promise<Response>, Promise<Response>]> = [
      [
        ativacaoRoute.GET(new Request(`http://localhost/api/automacoes/${foreignId}/ativacao`), idContext(foreignId)),
        ativacaoRoute.GET(new Request(`http://localhost/api/automacoes/${missingId}/ativacao`), idContext(missingId)),
      ],
      [
        ativarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${foreignId}/ativar`, 'POST', { revisao: 1, confirmacao: true }),
          idContext(foreignId),
        ),
        ativarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${missingId}/ativar`, 'POST', { revisao: 1, confirmacao: true }),
          idContext(missingId),
        ),
      ],
      [
        pausarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${foreignId}/pausar`, 'POST', { revisao: 1 }),
          idContext(foreignId),
        ),
        pausarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${missingId}/pausar`, 'POST', { revisao: 1 }),
          idContext(missingId),
        ),
      ],
      [
        retomarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${foreignId}/retomar`, 'POST', { revisao: 1 }),
          idContext(foreignId),
        ),
        retomarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${missingId}/retomar`, 'POST', { revisao: 1 }),
          idContext(missingId),
        ),
      ],
      [
        arquivarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${foreignId}/arquivar`, 'POST', {}),
          idContext(foreignId),
        ),
        arquivarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${missingId}/arquivar`, 'POST', {}),
          idContext(missingId),
        ),
      ],
    ]

    for (const [pForeign, pMissing] of pairs) {
      const [resForeign, resMissing] = await Promise.all([pForeign, pMissing])
      assert.equal(resForeign.status, 404)
      assert.equal(resMissing.status, 404)
      const bodyForeign = await resForeign.json()
      const bodyMissing = await resMissing.json()
      assert.equal(bodyForeign.codigo, 'NAO_ENCONTRADA')
      assert.deepEqual(bodyForeign, bodyMissing)
    }

    // Guarda SQL direta de company_id no UPDATE (M2)
    const crossUpdate = await repoActivation.executeActivationUpdate({
      companyId: companyAId,
      ruleId: foreignId,
      revisao: 1,
      actor: { id: 'user-empresa-a', displayName: 'Operador A' },
      payload: { versao: 1, etapas: 2, plataforma: 'hotmart', evento: 'boleto_gerado', qtdProdutos: 0, qtdBloqueios: 0, qtdAvisos: 0, motor: 'ligado' },
    })
    assert.equal(crossUpdate.length, 0)

    const bRule = (
      await pg.query<{ status: string; revision: number }>(
        `SELECT status, revision FROM automation_rules WHERE id = $1`,
        [foreignId],
      )
    ).rows[0]
    assert.deepEqual(bRule, { status: 'rascunho', revision: 1 })
  })

  test('ACT-R9: pausar interrompe inscrições, cancela só pendentes da regra, preserva sent/outra regra/legado', async () => {
    const { ruleId, stepIds } = await seedRule({ status: 'ativa', revision: 2 })
    const otherRule = await seedRule({
      status: 'ativa',
      productIds: [productA1Id],
      name: 'Outra Regra',
    })

    const { leadId, enrollmentId, pendingJob1, pendingJob2, sentJob } =
      await seedLeadAndEnrollmentWithJobs(companyAId, ruleId, stepIds[0])

    // Job pendente de outra regra
    const otherEnrId = (
      await pg.query<{ id: number }>(
        `
          INSERT INTO automation_enrollments (
            company_id, rule_id, rule_version, lead_id, platform, trigger_event, phone,
            transaction_id, product_external_id, event_key, event_occurred_at, status
          )
          VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', $4, 'TX-2', $5, 'tx:TX-2', NOW(), 'ativa')
          RETURNING id
        `,
        [companyAId, otherRule.ruleId, leadId, TEST_PHONE, PRODUCT_A1_EXT],
      )
    ).rows[0].id
    const otherRuleJob = (
      await pg.query<{ id: number }>(
        `
          INSERT INTO message_jobs (
            lead_id, scheduled_for, status, job_type, idempotency_key,
            automation_rule_id, automation_step_id, automation_enrollment_id
          )
          VALUES ($1, NOW() + interval '1 hour', 'pending', $2, 'auto:other:1', $3, $4, $5)
          RETURNING id
        `,
        [leadId, AUTOMATION_JOB_TYPE, otherRule.ruleId, otherRule.stepIds[0], otherEnrId],
      )
    ).rows[0].id

    // Job legado (automation_rule_id nulo)
    const legacyJob = (
      await pg.query<{ id: number }>(
        `
          INSERT INTO message_jobs (lead_id, scheduled_for, status, job_type)
          VALUES ($1, NOW() + interval '1 hour', 'pending', 'pix_followup_60m')
          RETURNING id
        `,
        [leadId],
      )
    ).rows[0].id

    const res = await pausarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/pausar`, 'POST', { revisao: 2 }),
      idContext(ruleId),
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.automacao.status, 'pausada')
    assert.equal(body.jobsCancelados, 2)

    const ruleRow = (
      await pg.query<{
        status: string
        paused_at: string | Date | null
        paused_by: string | null
        revision: number
      }>(`SELECT status, paused_at, paused_by, revision FROM automation_rules WHERE id = $1`, [
        ruleId,
      ])
    ).rows[0]
    assert.equal(ruleRow.status, 'pausada')
    assert.ok(ruleRow.paused_at !== null)
    assert.equal(ruleRow.paused_by, 'user-empresa-a')
    assert.equal(ruleRow.revision, 3)

    const enrRow = (
      await pg.query<{ status: string; stop_reason: string | null }>(
        `SELECT status, stop_reason FROM automation_enrollments WHERE id = $1`,
        [enrollmentId],
      )
    ).rows[0]
    assert.deepEqual(enrRow, { status: 'interrompida', stop_reason: 'regra_inativa' })

    const jobsMap = new Map(
      (
        await pg.query<{ id: number; status: string }>(
          `SELECT id, status FROM message_jobs WHERE id = ANY($1::int[])`,
          [[pendingJob1, pendingJob2, sentJob, otherRuleJob, legacyJob]],
        )
      ).rows.map(r => [r.id, r.status]),
    )
    assert.equal(jobsMap.get(pendingJob1), 'cancelled')
    assert.equal(jobsMap.get(pendingJob2), 'cancelled')
    assert.equal(jobsMap.get(sentJob), 'sent')
    assert.equal(jobsMap.get(otherRuleJob), 'pending')
    assert.equal(jobsMap.get(legacyJob), 'pending')

    const auditCount = (
      await pg.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM sac_audit_events WHERE type = 'automation_paused' AND reference_id = $1`,
        [String(ruleId)],
      )
    ).rows[0].total
    assert.equal(auditCount, 1)

    // Pausar rascunho, pausada ou arquivada -> 409 TRANSICAO_INVALIDA
    for (const invalidStatus of ['rascunho', 'pausada', 'arquivada'] as const) {
      const r = await seedRule({ status: invalidStatus, productIds: [productA2Id] })
      const resInvalid = await pausarRoute.POST(
        jsonRequest(`http://localhost/api/automacoes/${r.ruleId}/pausar`, 'POST', { revisao: 1 }),
        idContext(r.ruleId),
      )
      assert.equal(resInvalid.status, 409)
      assert.equal((await resInvalid.json()).codigo, 'TRANSICAO_INVALIDA')
    }
  })

  test('ACT-R9b: falha na limpeza ao pausar mantém 200, grava pausada e devolve limpezaPendente sem erro técnico', async () => {
    const { ruleId } = await seedRule({ status: 'ativa', revision: 2 })
    cancelStopHandler = async () => {
      throw new Error('erro de conexão params: telefone=5511999990001')
    }

    const res = await pausarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/pausar`, 'POST', { revisao: 2 }),
      idContext(ruleId),
    )
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.limpezaPendente, true)
    assert.equal(body.automacao.status, 'pausada')
    const serialized = JSON.stringify(body)
    assert.equal(serialized.includes('params:'), false)
    assert.equal(serialized.includes('erro de conexão'), false)

    const status = (
      await pg.query<{ status: string }>(`SELECT status FROM automation_rules WHERE id = $1`, [
        ruleId,
      ])
    ).rows[0].status
    assert.equal(status, 'pausada')
  })

  test('ACT-R9c: pausar, arquivar e retomar limpam pendentes mesmo com o motor desligado para a empresa', async () => {
    harness.setCompanyIdsEnv(undefined)

    const paused = await seedRule({ status: 'ativa', revision: 2 })
    const pausedJobs = await seedLeadAndEnrollmentWithJobs(companyAId, paused.ruleId, paused.stepIds[0])
    const resPause = await pausarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${paused.ruleId}/pausar`, 'POST', { revisao: 2 }),
      idContext(paused.ruleId),
    )
    assert.equal(resPause.status, 200)
    const pauseBody = await resPause.json()
    assert.equal(pauseBody.jobsCancelados, 2)
    assert.equal(pauseBody.limpezaPendente, undefined)

    const archived = await seedRule({ status: 'ativa', revision: 2, productIds: [productA2Id], name: 'Para Arquivar' })
    const archivedJobs = await seedLeadAndEnrollmentWithJobs(companyAId, archived.ruleId, archived.stepIds[0])
    const resArchive = await arquivarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${archived.ruleId}/arquivar`, 'POST', { revisao: 2 }),
      idContext(archived.ruleId),
    )
    assert.equal(resArchive.status, 200)
    assert.equal((await resArchive.json()).jobsCancelados, 2)

    const jobs = await pg.query<{ id: number; status: string }>(
      `SELECT id, status FROM message_jobs WHERE id = ANY($1::int[])`,
      [[pausedJobs.pendingJob1, pausedJobs.pendingJob2, archivedJobs.pendingJob1, archivedJobs.pendingJob2]],
    )
    assert.equal(jobs.rows.length, 4)
    assert.ok(jobs.rows.every(r => r.status === 'cancelled'))
  })

  test('ACT-R10: retomar zera activated_at, valida conflito/modelo e limpa pendentes antes do UPDATE', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    const firstActivatedAt = new Date('2026-12-01T10:00:00.000Z')
    const { ruleId, stepIds } = await seedRule({
      status: 'pausada',
      revision: 3,
      activatedAt: firstActivatedAt,
    })

    // (d) job pendente esquecido na regra pausada deve ser cancelado ao retomar
    const { pendingJob1 } = await seedLeadAndEnrollmentWithJobs(companyAId, ruleId, stepIds[0])

    // (e) limpeza falhando no retomar -> 502 LIMPEZA_FALHOU e regra continua pausada
    cancelStopHandler = async () => {
      throw new Error('falha simulada params: segredo')
    }
    const res502 = await retomarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/retomar`, 'POST', { revisao: 3 }),
      idContext(ruleId),
    )
    assert.equal(res502.status, 502)
    assert.equal((await res502.json()).codigo, 'LIMPEZA_FALHOU')
    assert.equal(
      (await pg.query<{ status: string }>(`SELECT status FROM automation_rules WHERE id = $1`, [ruleId])).rows[0].status,
      'pausada',
    )

    // Restaura limpeza real
    cancelStopHandler = input => realCancelEnrollmentsOnStop(input as Parameters<typeof realCancelEnrollmentsOnStop>[0])

    // (f) modelo deixou de estar APPROVED na tabela local -> 422
    await seedApprovedLocalTemplate(companyAId, 'boleto_lembrete_1', 'pt_BR', 'PENDING')
    const resModel = await retomarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/retomar`, 'POST', { revisao: 3 }),
      idContext(ruleId),
    )
    assert.equal(resModel.status, 422)
    await seedApprovedLocalTemplate(companyAId, 'boleto_lembrete_1', 'pt_BR', 'APPROVED')

    // (c) outra regra de mesmo formato ativada durante a pausa -> 422 CONFLITO_REGRA_ATIVA
    const rival = await seedRule({ status: 'ativa', name: 'Rival Ativa' })
    const resConflict = await retomarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/retomar`, 'POST', { revisao: 3 }),
      idContext(ruleId),
    )
    assert.equal(resConflict.status, 422)
    assert.ok(
      (await resConflict.json()).bloqueios.some(
        (b: { codigo: string }) => b.codigo === 'CONFLITO_REGRA_ATIVA',
      ),
    )
    await pg.query(`UPDATE automation_rules SET status = 'arquivada' WHERE id = $1`, [rival.ruleId])

    // (a) retomar válido: status ativa, activated_at > anterior, paused_at/paused_by nulos, revision+1, job limpo
    const resOk = await retomarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/retomar`, 'POST', { revisao: 3 }),
      idContext(ruleId),
    )
    assert.equal(resOk.status, 200)
    const row = (
      await pg.query<{
        status: string
        activated_at: string | Date
        paused_at: string | Date | null
        paused_by: string | null
        revision: number
      }>(
        `SELECT status, activated_at, paused_at, paused_by, revision FROM automation_rules WHERE id = $1`,
        [ruleId],
      )
    ).rows[0]
    assert.equal(row.status, 'ativa')
    assert.ok(new Date(row.activated_at).getTime() > firstActivatedAt.getTime())
    assert.equal(row.paused_at, null)
    assert.equal(row.paused_by, null)
    assert.equal(row.revision, 4)

    const jobAfter = (
      await pg.query<{ status: string }>(`SELECT status FROM message_jobs WHERE id = $1`, [
        pendingJob1,
      ])
    ).rows[0].status
    assert.equal(jobAfter, 'cancelled')

    const resumedAudit = (
      await pg.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM sac_audit_events WHERE type = 'automation_resumed' AND reference_id = $1`,
        [String(ruleId)],
      )
    ).rows[0].total
    assert.equal(resumedAudit, 1)

    // (b) retomar ativa ou rascunho -> 409 TRANSICAO_INVALIDA
    const resResumeActive = await retomarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/retomar`, 'POST', { revisao: 4 }),
      idContext(ruleId),
    )
    assert.equal(resResumeActive.status, 409)
    assert.equal((await resResumeActive.json()).codigo, 'TRANSICAO_INVALIDA')

    const draft = await seedRule({ status: 'rascunho', productIds: [productA1Id] })
    const resResumeDraft = await retomarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${draft.ruleId}/retomar`, 'POST', { revisao: 1 }),
      idContext(draft.ruleId),
    )
    assert.equal(resResumeDraft.status, 409)
    assert.equal((await resResumeDraft.json()).codigo, 'TRANSICAO_INVALIDA')
  })

  test('ACT-R11: arquivar aceita rascunho, ativa (cancela pendentes) e pausada; arquivada devolve 409 NAO_EDITAVEL', async () => {
    // Rascunho sem revisao no corpo -> 200
    const rDraft = await seedRule({ status: 'rascunho' })
    const resDraft = await arquivarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rDraft.ruleId}/arquivar`, 'POST', {}),
      idContext(rDraft.ruleId),
    )
    assert.equal(resDraft.status, 200)
    assert.equal((await resDraft.json()).automacao.status, 'arquivada')

    // Segunda vez (já arquivada) -> 409 NAO_EDITAVEL com mensagem nova
    const resAgain = await arquivarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rDraft.ruleId}/arquivar`, 'POST', {}),
      idContext(rDraft.ruleId),
    )
    assert.equal(resAgain.status, 409)
    const bodyAgain = await resAgain.json()
    assert.equal(bodyAgain.codigo, 'NAO_EDITAVEL')
    assert.equal(bodyAgain.error, 'Esta automação já está arquivada.')

    // Ativa com jobs pendentes -> 200, jobs cancelados, auditoria statusAnterior 'ativa'
    const rActive = await seedRule({ status: 'ativa', revision: 2 })
    const { pendingJob1 } = await seedLeadAndEnrollmentWithJobs(
      companyAId,
      rActive.ruleId,
      rActive.stepIds[0],
    )
    // Revisão velha -> 409 REVISAO
    const resStale = await arquivarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rActive.ruleId}/arquivar`, 'POST', {
        revisao: 1,
      }),
      idContext(rActive.ruleId),
    )
    assert.equal(resStale.status, 409)
    assert.equal((await resStale.json()).codigo, 'REVISAO')

    const resActive = await arquivarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rActive.ruleId}/arquivar`, 'POST', {
        revisao: 2,
      }),
      idContext(rActive.ruleId),
    )
    assert.equal(resActive.status, 200)
    assert.equal((await resActive.json()).jobsCancelados, 2)
    assert.equal(
      (await pg.query<{ status: string }>(`SELECT status FROM message_jobs WHERE id = $1`, [pendingJob1])).rows[0].status,
      'cancelled',
    )
    const activeAudit = (
      await pg.query<{ payload: { statusAnterior?: string } }>(
        `SELECT payload FROM sac_audit_events WHERE type = 'automation_archived' AND reference_id = $1`,
        [String(rActive.ruleId)],
      )
    ).rows[0]
    assert.equal(activeAudit.payload.statusAnterior, 'ativa')

    // Pausada -> 200
    const rPaused = await seedRule({ status: 'pausada', revision: 3 })
    const resPaused = await arquivarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rPaused.ruleId}/arquivar`, 'POST', {
        revisao: 3,
      }),
      idContext(rPaused.ruleId),
    )
    assert.equal(resPaused.status, 200)
  })

  test('ACT-R12: auditoria de todas as transições sem PII e apenas com chaves permitidas', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    harness.setCompanyIdsEnv(`${companyAId},98765`)
    const { ruleId } = await seedRule({
      name: RULE_SECRET_NAME,
      productIds: [productA1Id],
    })

    // Ativar -> Pausar -> Retomar -> Arquivar
    assert.equal(
      (
        await ativarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', {
            revisao: 1,
            confirmacao: true,
          }),
          idContext(ruleId),
        )
      ).status,
      200,
    )
    assert.equal(
      (
        await pausarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${ruleId}/pausar`, 'POST', { revisao: 2 }),
          idContext(ruleId),
        )
      ).status,
      200,
    )
    assert.equal(
      (
        await retomarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${ruleId}/retomar`, 'POST', { revisao: 3 }),
          idContext(ruleId),
        )
      ).status,
      200,
    )
    assert.equal(
      (
        await arquivarRoute.POST(
          jsonRequest(`http://localhost/api/automacoes/${ruleId}/arquivar`, 'POST', { revisao: 4 }),
          idContext(ruleId),
        )
      ).status,
      200,
    )

    const auditRows = (
      await pg.query<{
        type: string
        lead_id: number | null
        actor_type: string
        reference_type: string
        reference_id: string
        payload: Record<string, unknown>
      }>(
        `SELECT type, lead_id, actor_type, reference_type, reference_id, payload FROM sac_audit_events WHERE company_id = $1 ORDER BY id ASC`,
        [companyAId],
      )
    ).rows

    assert.deepEqual(
      auditRows.map(r => r.type),
      ['automation_activated', 'automation_paused', 'automation_resumed', 'automation_archived'],
    )

    for (const row of auditRows) {
      assert.equal(row.lead_id, null)
      assert.equal(row.actor_type, 'human')
      assert.equal(row.reference_type, 'automation_rule')
      assert.equal(row.reference_id, String(ruleId))
      for (const key of Object.keys(row.payload)) {
        assert.ok(ALLOWED_AUDIT_KEYS.has(key), `Chave não permitida na auditoria: ${key}`)
      }
      const serialized = JSON.stringify(row.payload)
      assert.equal(serialized.includes(RULE_SECRET_NAME), false)
      assert.equal(serialized.includes(TEST_LEAD_NAME), false)
      assert.equal(serialized.includes(TEST_LEAD_EMAIL), false)
      assert.equal(serialized.includes(TEST_PHONE), false)
      assert.equal(serialized.includes(PRODUCT_A1_EXT), false)
      assert.equal(serialized.includes('texto secreto'), false)
      assert.equal(serialized.includes('Oi {{1}}'), false)
      assert.equal(serialized.includes('98765'), false)
    }
  })

  test('ACT-R13: GET /ativacao é somente leitura, retorna 200 mesmo inválida e preenche acao por status', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    const { ruleId } = await seedRule()

    const beforeRule = (
      await pg.query(`SELECT status, revision, updated_at FROM automation_rules WHERE id = $1`, [
        ruleId,
      ])
    ).rows[0]

    const resValid = await ativacaoRoute.GET(
      new Request(`http://localhost/api/automacoes/${ruleId}/ativacao`),
      idContext(ruleId),
    )
    assert.equal(resValid.status, 200)
    const validBody = await resValid.json()
    assert.equal(validBody.podeAtivar, true)
    assert.deepEqual(validBody.bloqueios, [])
    assert.equal(validBody.acao, 'ativar')
    assert.equal(validBody.revisao, 1)
    assert.equal(validBody.simulacao.cenarios.length, 2)
    assert.ok(validBody.resumo.some((l: { id: string }) => l.id === 'quando'))
    assert.ok(validBody.resumo.some((l: { id: string }) => l.id === 'motor'))

    // Regra inválida ainda devolve 200 com podeAtivar false
    const invalid = await seedRule({ stepMode: 'text' })
    const resInvalid = await ativacaoRoute.GET(
      new Request(`http://localhost/api/automacoes/${invalid.ruleId}/ativacao`),
      idContext(invalid.ruleId),
    )
    assert.equal(resInvalid.status, 200)
    const invalidBody = await resInvalid.json()
    assert.equal(invalidBody.podeAtivar, false)
    assert.ok(invalidBody.bloqueios.length > 0)

    // Nada foi escrito no banco
    const afterRule = (
      await pg.query(`SELECT status, revision, updated_at FROM automation_rules WHERE id = $1`, [
        ruleId,
      ])
    ).rows[0]
    assert.deepEqual(afterRule, beforeRule)
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM sac_audit_events`)).rows[0].total,
      0,
    )
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM automation_enrollments`)).rows[0].total,
      0,
    )
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM message_jobs`)).rows[0].total,
      0,
    )

    // acao por status: pausada -> retomar, ativa/arquivada -> null
    const paused = await seedRule({ status: 'pausada' })
    assert.equal(
      (await (await ativacaoRoute.GET(new Request('http://localhost/x'), idContext(paused.ruleId))).json()).acao,
      'retomar',
    )
    const active = await seedRule({ status: 'ativa', productIds: [productA1Id] })
    assert.equal(
      (await (await ativacaoRoute.GET(new Request('http://localhost/x'), idContext(active.ruleId))).json()).acao,
      null,
    )
    const archived = await seedRule({ status: 'arquivada' })
    assert.equal(
      (await (await ativacaoRoute.GET(new Request('http://localhost/x'), idContext(archived.ruleId))).json()).acao,
      null,
    )
  })

  test('ACT-R14: motor desligado/ligado, Isabela ativa normalmente com o id na env, zero jobs criados e sem vazamento da env', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    await seedDefaultApprovedTemplates(companyIsabelaId)

    // (a) motor desligado: ativa com 200 e motor { estado: 'desligado' }
    harness.setCompanyIdsEnv(undefined)
    const rOff = await seedRule({ productIds: [productA1Id] })
    const resOff = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rOff.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rOff.ruleId),
    )
    assert.equal(resOff.status, 200)
    assert.deepEqual((await resOff.json()).motor, { estado: 'desligado' })

    // (b) motor ligado: ativa com 200 e motor { estado: 'ligado' }
    harness.setCompanyIdsEnv(String(companyAId))
    const rOn = await seedRule({ productIds: [productA2Id] })
    const resOn = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rOn.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rOn.ruleId),
    )
    assert.equal(resOn.status, 200)
    assert.deepEqual((await resOn.json()).motor, { estado: 'ligado' })

    // (c) isabela-fanini com o id na env -> ativa normalmente (200, motor ligado), sem 422 EMPRESA_FORA_DO_MOTOR
    // (dono, 08/12/2026: "isabela vai fazer parte da automações sim")
    harness.setCompanyIdsEnv(`${companyAId},${companyIsabelaId}`)
    asCompany(companyIsabelaId, 'isabela-fanini')
    const rIsa = await seedRule({ companyId: companyIsabelaId })
    const resIsa = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rIsa.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rIsa.ruleId),
    )
    assert.equal(resIsa.status, 200)
    const bodyIsa = await resIsa.json()
    assert.deepEqual(bodyIsa.motor, { estado: 'ligado' })
    assert.equal(bodyIsa.automacao.status, 'ativa')
    assert.equal(
      (await pg.query<{ status: string }>(`SELECT status FROM automation_rules WHERE id = $1`, [rIsa.ruleId])).rows[0].status,
      'ativa',
    )

    // (d) zero jobs e zero enrollments criados pelas ativações
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM message_jobs`)).rows[0].total,
      0,
    )
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM automation_enrollments`)).rows[0].total,
      0,
    )

    // (e) sem vazamento da string da env nem do nome da variável
    asCompany(companyAId, 'empresa-a')
    harness.setCompanyIdsEnv(`7,12345,${companyAId}`)
    const rLeak = await seedRule()
    const resLeakPrev = await ativacaoRoute.GET(
      new Request(`http://localhost/api/automacoes/${rLeak.ruleId}/ativacao`),
      idContext(rLeak.ruleId),
    )
    const resLeakAct = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rLeak.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rLeak.ruleId),
    )
    const resLeakCat = await catalogoRoute.GET()
    const resLeakList = await automacoesRoute.GET(new Request('http://localhost/api/automacoes'))
    const responses = [resLeakPrev, resLeakAct, resLeakCat, resLeakList]
    for (const res of responses) {
      const text = await res.text()
      assert.equal(text.includes('7,12345'), false)
      assert.equal(text.includes('12345'), false)
      assert.equal(text.includes(AUTOMATION_ENGINE_COMPANIES_ENV), false)
    }
  })

  test('ACT-R14b: Isabela sem o id na env ativa com motor desligado; com só o id dela, a outra empresa continua desligada', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    await seedDefaultApprovedTemplates(companyIsabelaId)

    // (a) env sem o id da Isabela: ativa (200) mas o motor fica desligado para ela. Nunca 422 EMPRESA_FORA_DO_MOTOR.
    harness.setCompanyIdsEnv(String(companyAId))
    asCompany(companyIsabelaId, 'isabela-fanini')
    const rIsaOff = await seedRule({ companyId: companyIsabelaId })
    const resIsaOff = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rIsaOff.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rIsaOff.ruleId),
    )
    assert.equal(resIsaOff.status, 200)
    assert.deepEqual((await resIsaOff.json()).motor, { estado: 'desligado' })
    const prevIsa = await (
      await ativacaoRoute.GET(
        new Request(`http://localhost/api/automacoes/${rIsaOff.ruleId}/ativacao`),
        idContext(rIsaOff.ruleId),
      )
    ).json()
    assert.equal(
      JSON.stringify(prevIsa).includes('EMPRESA_FORA_DO_MOTOR'),
      false,
    )

    // (b) env só com o id da Isabela: a empresa A segue desligada (nada vaza de uma empresa para a outra).
    harness.setCompanyIdsEnv(String(companyIsabelaId))
    asCompany(companyAId, 'empresa-a')
    const rA = await seedRule({ productIds: [productA1Id] })
    const resA = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rA.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rA.ruleId),
    )
    assert.equal(resA.status, 200)
    assert.deepEqual((await resA.json()).motor, { estado: 'desligado' })

    // (c) ativar não cria inscrição nem job (nada para trás), nem para a Isabela.
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM message_jobs`)).rows[0].total,
      0,
    )
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM automation_enrollments`)).rows[0].total,
      0,
    )
  })

  test('ACT-R16: Isabela + kiwify ativa sem bloqueio nem aviso (mapa do código vazio); o mecanismo continua: empresa com kiwify presa recebe 422, hotmart ativa, qualquer ativa com aviso, outra empresa + kiwify como antes', async () => {
    const MSG =
      'A Kiwify desta empresa segue no fluxo antigo; use Hotmart, Greenn, Zouti ou a API de eventos.'
    await seedDefaultApprovedTemplates(companyAId)
    await seedDefaultApprovedTemplates(companyBId)
    await seedDefaultApprovedTemplates(companyIsabelaId)
    harness.setCompanyIdsEnv(`${companyAId},${companyBId},${companyIsabelaId}`)
    const ativar = (ruleId: number) =>
      ativarRoute.POST(
        jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', {
          revisao: 1,
          confirmacao: true,
        }),
        idContext(ruleId),
      )
    const statusOf = async (ruleId: number) =>
      (await pg.query<{ status: string }>(`SELECT status FROM automation_rules WHERE id = $1`, [ruleId])).rows[0].status
    const previa = async (ruleId: number) =>
      (
        await ativacaoRoute.GET(
          new Request(`http://localhost/api/automacoes/${ruleId}/ativacao`),
          idContext(ruleId),
        )
      ).json()

    // (0) Hoje nenhuma empresa tem plataforma presa ao fluxo antigo (dono, 10/12/2026: a Kiwify da Isabela entra no motor).
    assert.deepEqual(AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY, {})

    // (1) Isabela + kiwify: a prévia não tem bloqueio nem aviso nem linha de fluxo antigo, e a ativação passa (200).
    asCompany(companyIsabelaId, 'isabela-fanini')
    const rIsaKiwify = await seedRule({ companyId: companyIsabelaId, platform: 'kiwify' })
    const prevIsaKiwify = await previa(rIsaKiwify.ruleId)
    assert.equal(prevIsaKiwify.podeAtivar, true)
    assert.equal(JSON.stringify(prevIsaKiwify).includes('PLATAFORMA_NO_FLUXO_ANTIGO'), false)
    assert.equal(prevIsaKiwify.resumo.some((l: { id: string }) => l.id === 'fluxo_antigo'), false)
    const resIsaKiwify = await ativar(rIsaKiwify.ruleId)
    assert.equal(resIsaKiwify.status, 200)
    const bodyIsaKiwify = await resIsaKiwify.json()
    assert.equal(bodyIsaKiwify.automacao.status, 'ativa')
    assert.equal(JSON.stringify(bodyIsaKiwify).includes('PLATAFORMA_NO_FLUXO_ANTIGO'), false)
    assert.equal(await statusOf(rIsaKiwify.ruleId), 'ativa')

    // (1b) Isabela + hotmart e Isabela + qualquer plataforma: também sem código novo (nem aviso), e ativam.
    const rIsaHotmart = await seedRule({ companyId: companyIsabelaId, platform: 'hotmart' })
    const resIsaHotmart = await ativar(rIsaHotmart.ruleId)
    assert.equal(resIsaHotmart.status, 200)
    assert.equal(JSON.stringify(await resIsaHotmart.json()).includes('PLATAFORMA_NO_FLUXO_ANTIGO'), false)
    const rIsaQualquer = await seedRule({ companyId: companyIsabelaId, platform: null })
    const prevIsaQualquer = await previa(rIsaQualquer.ruleId)
    assert.equal(prevIsaQualquer.podeAtivar, true)
    assert.equal(JSON.stringify(prevIsaQualquer).includes('PLATAFORMA_NO_FLUXO_ANTIGO'), false)
    assert.equal(prevIsaQualquer.resumo.some((l: { id: string }) => l.id === 'fluxo_antigo'), false)
    const resIsaQualquer = await ativar(rIsaQualquer.ruleId)
    assert.equal(resIsaQualquer.status, 200)
    assert.equal((await resIsaQualquer.json()).automacao.status, 'ativa')

    // O mecanismo segue testado: injeta a plataforma presa numa empresa do banco de teste (empresa-b, mesmo padrão do ACT-R17)
    // e remove no finally. A rota lê getPlatformsOnLegacyFlow(slug da sessão), então a injeção vale para a rota real.
    const blockedMap = AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY as Record<string, readonly string[]>
    assert.equal(Object.prototype.hasOwnProperty.call(blockedMap, 'empresa-b'), false)
    blockedMap['empresa-b'] = ['kiwify']
    try {
      // (2) Empresa presa + kiwify: a prévia mostra o motivo e a ativação é recusada com 422, sem ativar nada.
      asCompany(companyBId, 'empresa-b')
      const rKiwify = await seedRule({ companyId: companyBId, platform: 'kiwify' })
      const prev = await previa(rKiwify.ruleId)
      assert.equal(prev.podeAtivar, false)
      const bloqueio = prev.bloqueios.find((b: { codigo: string }) => b.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO')
      assert.ok(bloqueio)
      assert.equal(bloqueio.mensagem, MSG)
      assert.ok(prev.resumo.some((l: { id: string }) => l.id === 'fluxo_antigo'))
      const resKiwify = await ativar(rKiwify.ruleId)
      assert.equal(resKiwify.status, 422)
      const bodyKiwify = await resKiwify.json()
      assert.ok(
        bodyKiwify.bloqueios.some(
          (b: { codigo: string; mensagem: string }) => b.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO' && b.mensagem === MSG,
        ),
      )
      assert.equal(await statusOf(rKiwify.ruleId), 'rascunho')

      // (3) Empresa presa + hotmart: ativa normal, sem o código novo.
      const rHotmart = await seedRule({ companyId: companyBId, platform: 'hotmart' })
      const resHotmart = await ativar(rHotmart.ruleId)
      assert.equal(resHotmart.status, 200)
      const bodyHotmart = await resHotmart.json()
      assert.equal(bodyHotmart.automacao.status, 'ativa')
      assert.equal(JSON.stringify(bodyHotmart).includes('PLATAFORMA_NO_FLUXO_ANTIGO'), false)

      // (4) Empresa presa + qualquer plataforma: ativa, e a prévia traz o AVISO (não impede) e a linha do resumo.
      const rQualquer = await seedRule({ companyId: companyBId, platform: null })
      const prevQ = await previa(rQualquer.ruleId)
      assert.equal(prevQ.podeAtivar, true)
      const aviso = prevQ.avisos.find((a: { codigo: string }) => a.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO')
      assert.ok(aviso)
      assert.equal(aviso.gravidade, 'aviso')
      assert.match(aviso.mensagem, /Kiwify desta empresa segue no fluxo antigo e não dispara por esta automação/)
      assert.ok(prevQ.resumo.some((l: { id: string }) => l.id === 'fluxo_antigo'))
      const resQualquer = await ativar(rQualquer.ruleId)
      assert.equal(resQualquer.status, 200)
      assert.equal((await resQualquer.json()).automacao.status, 'ativa')

      // (5) Outra empresa (A) + kiwify, com o mecanismo em uso pela B: ativa como antes, sem código novo nem linha nova no resumo.
      asCompany(companyAId, 'empresa-a')
      const rA = await seedRule({ companyId: companyAId, platform: 'kiwify' })
      const prevA = await previa(rA.ruleId)
      assert.equal(JSON.stringify(prevA).includes('PLATAFORMA_NO_FLUXO_ANTIGO'), false)
      assert.equal(prevA.resumo.some((l: { id: string }) => l.id === 'fluxo_antigo'), false)
      const resA = await ativar(rA.ruleId)
      assert.equal(resA.status, 200)
      assert.equal((await resA.json()).automacao.status, 'ativa')

      // (5b) A Isabela, com o mecanismo em uso pela B, também segue sem bloqueio.
      asCompany(companyIsabelaId, 'isabela-fanini')
      const rIsaDepois = await seedRule({ companyId: companyIsabelaId, platform: 'kiwify' })
      assert.equal(JSON.stringify(await previa(rIsaDepois.ruleId)).includes('PLATAFORMA_NO_FLUXO_ANTIGO'), false)
    } finally {
      delete blockedMap['empresa-b']
    }
    assert.deepEqual(AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY, {})

    // (6) Nada para trás: nenhuma ativação criou inscrição nem job.
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM message_jobs`)).rows[0].total,
      0,
    )
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM automation_enrollments`)).rows[0].total,
      0,
    )
  })

  test('ACT-R17: mecanismo excluida com a lista vazia no código: slug na lista recebe 422 EMPRESA_FORA_DO_MOTOR; empresa fora da lista segue ligada', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    await seedDefaultApprovedTemplates(companyBId)
    harness.setCompanyIdsEnv(`${companyAId},${companyBId}`)
    const list = AUTOMATION_EXCLUDED_COMPANY_SLUGS as string[]
    assert.equal(list.length, 0)
    list.push('empresa-b')
    try {
      asCompany(companyBId, 'empresa-b')
      const rB = await seedRule({ companyId: companyBId })
      const resB = await ativarRoute.POST(
        jsonRequest(`http://localhost/api/automacoes/${rB.ruleId}/ativar`, 'POST', { revisao: 1, confirmacao: true }),
        idContext(rB.ruleId),
      )
      assert.equal(resB.status, 422)
      assert.ok(
        (await resB.json()).bloqueios.some((b: { codigo: string }) => b.codigo === 'EMPRESA_FORA_DO_MOTOR'),
      )
      assert.equal(
        (await pg.query<{ status: string }>(`SELECT status FROM automation_rules WHERE id = $1`, [rB.ruleId])).rows[0].status,
        'rascunho',
      )

      asCompany(companyAId, 'empresa-a')
      const rA = await seedRule({ companyId: companyAId })
      const resA = await ativarRoute.POST(
        jsonRequest(`http://localhost/api/automacoes/${rA.ruleId}/ativar`, 'POST', { revisao: 1, confirmacao: true }),
        idContext(rA.ruleId),
      )
      assert.equal(resA.status, 200)
      assert.deepEqual((await resA.json()).motor, { estado: 'ligado' })
    } finally {
      list.splice(0)
    }
    assert.equal(list.length, 0)
  })

  test('ACT-R15: exclusividade com fluxo antigo (sem filtro, filtro parcial, outro produto, desligado, compra_cancelada e outra empresa)', async () => {
    await seedDefaultApprovedTemplates(companyAId)

    // Sequência ativa boleto sem filtro -> 422 FLUXO_ANTIGO_ATIVO
    await pg.query(
      `INSERT INTO recovery_sequences (company_id, event_type, is_active, name, product_filter) VALUES ($1, 'boleto', true, 'Boleto legado', NULL)`,
      [companyAId],
    )
    const r1 = await seedRule()
    const res1 = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${r1.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(r1.ruleId),
    )
    assert.equal(res1.status, 422)
    assert.ok((await res1.json()).bloqueios.some((b: { codigo: string }) => b.codigo === 'FLUXO_ANTIGO_ATIVO'))

    // Filtro de OUTRO produto + regra com 2 produtos -> 200 e sem FLUXO_ANTIGO_PARCIAL
    await pg.query(
      `UPDATE recovery_sequences SET product_filter = 'Produto Inexistente' WHERE company_id = $1 AND event_type = 'boleto'`,
      [companyAId],
    )
    const r2 = await seedRule({ productIds: [productA1Id, productA2Id] })
    const prev2 = await (
      await ativacaoRoute.GET(
        new Request(`http://localhost/api/automacoes/${r2.ruleId}/ativacao`),
        idContext(r2.ruleId),
      )
    ).json()
    assert.equal(prev2.podeAtivar, true)
    assert.equal(
      prev2.avisos.some((a: { codigo: string }) => a.codigo === 'FLUXO_ANTIGO_PARCIAL'),
      false,
    )

    // Filtro de 1 dos 2 produtos -> 200 + aviso FLUXO_ANTIGO_PARCIAL
    await pg.query(
      `UPDATE recovery_sequences SET product_filter = 'Curso Alpha' WHERE company_id = $1 AND event_type = 'boleto'`,
      [companyAId],
    )
    const prev3 = await (
      await ativacaoRoute.GET(
        new Request(`http://localhost/api/automacoes/${r2.ruleId}/ativacao`),
        idContext(r2.ruleId),
      )
    ).json()
    assert.equal(prev3.podeAtivar, true)
    assert.ok(prev3.avisos.some((a: { codigo: string }) => a.codigo === 'FLUXO_ANTIGO_PARCIAL'))
    const res3 = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${r2.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(r2.ruleId),
    )
    assert.equal(res3.status, 200)

    // Sequência inativa -> sem problema
    await pg.query(
      `UPDATE recovery_sequences SET is_active = false, product_filter = NULL WHERE company_id = $1 AND event_type = 'boleto'`,
      [companyAId],
    )
    const res4 = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${r1.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(r1.ruleId),
    )
    assert.equal(res4.status, 200)

    // compra_cancelada + sequência 'cartao_recusado' ativa sem filtro -> 422 FLUXO_ANTIGO_ATIVO
    await pg.query(
      `INSERT INTO recovery_sequences (company_id, event_type, is_active, name, product_filter) VALUES ($1, 'cartao_recusado', true, 'Cartão legado', NULL)`,
      [companyAId],
    )
    const rCancel = await seedRule({
      triggerEvent: 'compra_cancelada',
      stepVars: { '1': '{primeiro_nome}', '2': '{produto}' },
    })
    const resCancel = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rCancel.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rCancel.ruleId),
    )
    assert.equal(resCancel.status, 422)
    assert.ok((await resCancel.json()).bloqueios.some((b: { codigo: string }) => b.codigo === 'FLUXO_ANTIGO_ATIVO'))

    // Sequência ativa de OUTRA empresa não afeta A
    await pg.query(`DELETE FROM recovery_sequences WHERE company_id = $1`, [companyAId])
    await pg.query(
      `INSERT INTO recovery_sequences (company_id, event_type, is_active, name, product_filter) VALUES ($1, 'cartao_recusado', true, 'Legado B', NULL)`,
      [companyBId],
    )
    const resCancelOk = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${rCancel.ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(rCancel.ruleId),
    )
    assert.equal(resCancelOk.status, 200)
  })

  test('ACT-R16: paridade SQL x TypeScript da guarda de conflito em executeActivationUpdate', async () => {
    const platforms: Array<string | null> = [null, 'hotmart', 'kiwify']
    const productSets: number[][] = [
      [],
      [productA1Id],
      [productA1Id, productA2Id],
      [productA2Id, 9999],
      [9999],
    ]

    let count = 0
    for (const platA of platforms) {
      for (const prodA of productSets) {
        for (const platB of platforms) {
          for (const prodB of productSets) {
            count += 1
            await pg.exec(`DELETE FROM automation_rules;`)

            await seedRule({
              status: 'ativa',
              platform: platA,
              productIds: prodA,
              twoSteps: false,
            })
            const b = await seedRule({
              status: 'rascunho',
              platform: platB,
              productIds: prodB,
              twoSteps: false,
            })

            const updated = await repoActivation.executeActivationUpdate({
              companyId: companyAId,
              ruleId: b.ruleId,
              revisao: 1,
              actor: { id: 'user-empresa-a', displayName: 'Operador A' },
              payload: { versao: 1, etapas: 1, plataforma: platB, evento: 'boleto_gerado', qtdProdutos: prodB.length, qtdBloqueios: 0, qtdAvisos: 0, motor: 'ligado' },
            })

            const expectedCanActivate = !rulesWouldTie(
              { plataforma: platA, produtoIds: prodA },
              { plataforma: platB, produtoIds: prodB },
            )
            assert.equal(
              updated.length > 0,
              expectedCanActivate,
              `Paridade SQL x TS falhou para A=(${String(platA)}, ${JSON.stringify(prodA)}) x B=(${String(platB)}, ${JSON.stringify(prodB)})`,
            )
          }
        }
      }
    }

    assert.equal(count, 225)
  })

  test('ACT-R17: nenhum efeito externo (0 fetch, 0 jobs criados, 0 whatsapp_messages)', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    const { ruleId } = await seedRule()

    await ativacaoRoute.GET(new Request(`http://localhost/api/automacoes/${ruleId}/ativacao`), idContext(ruleId))
    await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', { revisao: 1, confirmacao: true }),
      idContext(ruleId),
    )
    await pausarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/pausar`, 'POST', { revisao: 2 }),
      idContext(ruleId),
    )
    await retomarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/retomar`, 'POST', { revisao: 3 }),
      idContext(ruleId),
    )
    await arquivarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/arquivar`, 'POST', { revisao: 4 }),
      idContext(ruleId),
    )

    assert.equal(harness.fetchMock.mock.callCount(), 0)
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM message_jobs`)).rows[0].total,
      0,
    )
    assert.equal(
      (await pg.query<{ total: number }>(`SELECT count(*)::int AS total FROM whatsapp_messages`)).rows[0].total,
      0,
    )
  })

  test('ACT-R18: PUT em regra ativa e em regra pausada continua bloqueado com 409 NAO_EDITAVEL', async () => {
    for (const status of ['ativa', 'pausada'] as const) {
      const { ruleId } = await seedRule({ status, productIds: [productA1Id] })
      const res = await automacaoByIdRoute.PUT(
        jsonRequest(`http://localhost/api/automacoes/${ruleId}`, 'PUT', {
          revisao: 1,
          nome: 'Tentativa',
          gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productA1Id] },
          regras: {
            janela: null,
            pararQuando: { pagamento: true, reembolso: true, resposta: false },
            maxPor24h: 2,
          },
          etapas: [],
        }),
        idContext(ruleId),
      )
      assert.equal(res.status, 409)
      assert.equal((await res.json()).codigo, 'NAO_EDITAVEL')
    }
  })

  test('ACT-R19: GET /api/automacoes e GET /api/automacoes/catalogo ganham apenas a chave motor', async () => {
    harness.setCompanyIdsEnv(String(companyAId))
    const listRes = await automacoesRoute.GET(new Request('http://localhost/api/automacoes'))
    assert.equal(listRes.status, 200)
    const listBody = await listRes.json()
    assert.deepEqual(Object.keys(listBody).sort(), ['automacoes', 'fluxosAntigos', 'motor'])
    // Fatia 10: com o motor ligado a listagem também informa se o Pausar tudo da empresa está ativo.
    assert.deepEqual(listBody.motor, { estado: 'ligado', pausaGeral: false })

    harness.setCompanyIdsEnv(undefined)
    const catRes = await catalogoRoute.GET()
    assert.equal(catRes.status, 200)
    const catBody = await catRes.json()
    assert.deepEqual(
      Object.keys(catBody).sort(),
      [
        'avisosPlataforma',
        'disponibilidade',
        'gatilhos',
        'metaConfigurada',
        'motor',
        'plataformas',
        'produtos',
        'variaveisLead',
        'whatsappProvider',
      ],
    )
    assert.deepEqual(catBody.motor, { estado: 'desligado' })
  })

  test('ACT-R19b: pausaGeral só vem com o motor ligado, mostra a pausa ativa e leitura que falha não derruba a rota', async () => {
    await harness.pg.query(
      `INSERT INTO company_pause_switches (company_id, scope, active) VALUES ($1::int, 'all', true)`,
      [companyAId],
    )
    try {
      // Motor ligado e Pausar tudo ativo: a listagem informa.
      harness.setCompanyIdsEnv(String(companyAId))
      const listOn = await automacoesRoute.GET(new Request('http://localhost/api/automacoes'))
      assert.equal(listOn.status, 200)
      assert.deepEqual((await listOn.json()).motor, { estado: 'ligado', pausaGeral: true })
      // O catálogo alimenta o aviso do editor e do diálogo: mesma regra da listagem.
      const catOn = await catalogoRoute.GET()
      assert.equal(catOn.status, 200)
      assert.deepEqual((await catOn.json()).motor, { estado: 'ligado', pausaGeral: true })

      // Motor desligado: nem a chave aparece, mesmo com a pausa ativa (a rota nem consulta a tabela).
      harness.setCompanyIdsEnv(undefined)
      const listOff = await automacoesRoute.GET(new Request('http://localhost/api/automacoes'))
      assert.deepEqual((await listOff.json()).motor, { estado: 'desligado' })
      const catOff = await catalogoRoute.GET()
      assert.deepEqual((await catOff.json()).motor, { estado: 'desligado' })

      // Leitura que falha (tabela indisponível): a rota segue 200 e só deixa de trazer a chave.
      harness.setCompanyIdsEnv(String(companyAId))
      await harness.pg.query('ALTER TABLE company_pause_switches RENAME TO company_pause_switches_off')
      try {
        const listFail = await automacoesRoute.GET(new Request('http://localhost/api/automacoes'))
        assert.equal(listFail.status, 200)
        assert.deepEqual((await listFail.json()).motor, { estado: 'ligado' })
        const catFail = await catalogoRoute.GET()
        assert.equal(catFail.status, 200)
        assert.deepEqual((await catFail.json()).motor, { estado: 'ligado' })
      } finally {
        await harness.pg.query('ALTER TABLE company_pause_switches_off RENAME TO company_pause_switches')
      }
    } finally {
      await harness.pg.query('DELETE FROM company_pause_switches WHERE company_id = $1::int', [companyAId])
    }
  })

  test('ACT-R20: GET /api/automacoes/[id] pós-ativação devolve revisao+1, status ativa e somenteLeitura true', async () => {
    await seedDefaultApprovedTemplates(companyAId)
    const { ruleId } = await seedRule({ revision: 1 })
    const resAct = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${ruleId}/ativar`, 'POST', {
        revisao: 1,
        confirmacao: true,
      }),
      idContext(ruleId),
    )
    assert.equal(resAct.status, 200)

    const resGet = await automacaoByIdRoute.GET(
      new Request(`http://localhost/api/automacoes/${ruleId}`),
      idContext(ruleId),
    )
    assert.equal(resGet.status, 200)
    const detail = await resGet.json()
    assert.equal(detail.automacao.revisao, 2)
    assert.equal(detail.automacao.status, 'ativa')
    assert.equal(detail.somenteLeitura, true)
  })

  test('ACT-R21: ordem de checagem (400 só para empresa dona; regra alheia sempre 404 independente da revisão)', async () => {
    const own = await seedRule({ companyId: companyAId })
    const foreign = await seedRule({ companyId: companyBId })

    asCompany(companyAId, 'empresa-a')

    // Regra da própria empresa com revisao errada e confirmacao ausente -> 400
    const resOwnBad = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${own.ruleId}/ativar`, 'POST', {
        revisao: 999,
      }),
      idContext(own.ruleId),
    )
    assert.equal(resOwnBad.status, 400)

    // Regra de outra empresa com revisao errada e confirmacao ausente -> 404 (não 400)
    const resForeignMissingConfirm = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${foreign.ruleId}/ativar`, 'POST', {
        revisao: 999,
      }),
      idContext(foreign.ruleId),
    )
    assert.equal(resForeignMissingConfirm.status, 404)
    assert.equal((await resForeignMissingConfirm.json()).codigo, 'NAO_ENCONTRADA')

    // Regra de outra empresa com corpo válido e revisao errada -> 404 (não 409)
    const resForeignValidBody = await ativarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${foreign.ruleId}/ativar`, 'POST', {
        revisao: 999,
        confirmacao: true,
      }),
      idContext(foreign.ruleId),
    )
    assert.equal(resForeignValidBody.status, 404)
    assert.equal((await resForeignValidBody.json()).codigo, 'NAO_ENCONTRADA')
  })
})
