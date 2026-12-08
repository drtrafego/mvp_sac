// Testes de integração PGlite da rota pública /api/webhooks/eventos/[slug] (API-R1 a API-R22).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import {
  AUTOMATION_EXCLUDED_COMPANY_SLUGS,
  AUTOMATION_JOB_TYPE,
} from '../src/lib/automations/constants'
import {
  generateApiEventToken,
  type GeneratedApiEventToken,
} from '../src/lib/automations/api-events/token'
import * as schema from '../src/lib/db/schema'
import {
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_PHONE_ALT,
  TEST_T0,
  createAutomationEngineHarness,
  readMigrationSql,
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
mock.module(localRequire.resolve('server-only'), { namedExports: {} })

type PublicEventsRouteModule = typeof import('../src/app/api/webhooks/eventos/[slug]/route')

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
const TEST_NOW = new Date(TEST_T0.getTime() + 10_000)

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }
const COMPANY_ISABELA = { id: 5331, name: 'Isabela Fanini', slug: 'isabela-fanini' }

function makeBoletoPayload(overrides: {
  transacao?: string
  ocorridoEm?: string | null
  telefone?: string
  consentimento?: boolean | null
  produtoId?: string
  produtoNome?: string
  valorCentavos?: number
  email?: string
} = {}): Record<string, unknown> {
  const cliente: Record<string, unknown> = {
    nome: TEST_LEAD_NAME,
    telefone: overrides.telefone ?? '+55 (11) 99999-0001',
    email: overrides.email ?? TEST_LEAD_EMAIL,
  }
  if (overrides.consentimento !== null) {
    cliente.consentimento_whatsapp = overrides.consentimento ?? true
  }

  const body: Record<string, unknown> = {
    evento: 'boleto_gerado',
    transacao: overrides.transacao ?? 'PED-1001',
    cliente,
    produto: {
      id: overrides.produtoId ?? 'curso-exemplo',
      nome: overrides.produtoNome ?? 'Curso Exemplo',
    },
    valor_centavos: overrides.valorCentavos ?? 49700,
    pagamento: {
      forma: 'boleto',
      parcelas: 1,
      boleto_url: 'https://exemplo.com/boleto/1001',
      boleto_codigo: '34191.79001 01043.510047 91020.150008 2 91070026000',
    },
  }

  if (overrides.ocorridoEm !== null) {
    body.ocorrido_em = overrides.ocorridoEm ?? '2026-12-07T10:00:00-03:00'
  }

  return body
}

describe('Rota pública /api/webhooks/eventos/[slug] (API-R1 a API-R22)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let pg: TypedPg
  let routeMod: PublicEventsRouteModule

  let tokenA: GeneratedApiEventToken
  let tokenB: GeneratedApiEventToken
  let tokenRevokedA: GeneratedApiEventToken
  let tokenIsabela: GeneratedApiEventToken

  before(async () => {
    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: false,
      companyIdsEnv: undefined,
    })
    pg = harness.pg
    await pg.exec(readMigrationSql('0053_automation_event_tokens.sql'))
    routeMod = await import('../src/app/api/webhooks/eventos/[slug]/route')
  })

  after(async () => {
    mock.timers.reset()
    assert.equal(
      harness.fetchMock.mock.callCount(),
      0,
      'nenhuma chamada externa de rede é permitida',
    )
    await harness.close()
  })

  beforeEach(async () => {
    await pg.exec(`
      TRUNCATE
        automation_event_tokens,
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

    await harness.db.insert(schema.companies).values([COMPANY_A, COMPANY_B, COMPANY_ISABELA])
    await harness.db.insert(schema.settings).values([
      { companyId: COMPANY_A.id, whatsappProvider: 'uazapi' },
      { companyId: COMPANY_B.id, whatsappProvider: 'uazapi' },
      { companyId: COMPANY_ISABELA.id, whatsappProvider: 'uazapi' },
    ])

    tokenA = generateApiEventToken()
    tokenB = generateApiEventToken()
    tokenRevokedA = generateApiEventToken()
    tokenIsabela = generateApiEventToken()

    await pg.query(
      `
        INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status)
        VALUES ($1::int, $2::text, $3::text, $4::text)
      `,
      [COMPANY_A.id, tokenA.hash, tokenA.prefix, 'ativo'],
    )
    await pg.query(
      `
        INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status)
        VALUES ($1::int, $2::text, $3::text, $4::text)
      `,
      [COMPANY_A.id, tokenRevokedA.hash, tokenRevokedA.prefix, 'revogado'],
    )
    await pg.query(
      `
        INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status)
        VALUES ($1::int, $2::text, $3::text, $4::text)
      `,
      [COMPANY_B.id, tokenB.hash, tokenB.prefix, 'ativo'],
    )
    await pg.query(
      `
        INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status)
        VALUES ($1::int, $2::text, $3::text, $4::text)
      `,
      [COMPANY_ISABELA.id, tokenIsabela.hash, tokenIsabela.prefix, 'ativo'],
    )

    harness.setCompanyIdsEnv('5329,5330,5331')
    harness.resetQueryCounts()
    mock.timers.enable({ apis: ['Date'], now: TEST_NOW.getTime() })
  })

  afterEach(() => {
    mock.timers.reset()
  })

  async function postEvento(
    slug: string,
    body: unknown,
    options: {
      token?: string | null
      contentType?: string | null
      raw?: string
      extraHeaders?: Record<string, string>
    } = {},
  ) {
    const headers: Record<string, string> = { ...(options.extraHeaders ?? {}) }
    if (options.token !== null) {
      const tk = options.token ?? tokenA.token
      headers.authorization = `Bearer ${tk}`
    }
    if (options.contentType !== null) {
      headers['content-type'] = options.contentType ?? 'application/json'
    }

    const req = new NextRequest(`http://localhost/api/webhooks/eventos/${slug}`, {
      method: 'POST',
      headers,
      body: options.raw !== undefined ? options.raw : JSON.stringify(body),
    })

    return routeMod.POST(req, { params: Promise.resolve({ slug }) })
  }

  test('API-R1: 401 idêntico nos 5 casos de falha sem gravar nada nem consumir rate_count', async () => {
    const fakeToken = generateApiEventToken()
    const payload = makeBoletoPayload()

    const responses = await Promise.all([
      postEvento(COMPANY_A.slug, payload, { token: null }),
      postEvento(COMPANY_A.slug, payload, { token: fakeToken.token }),
      postEvento(COMPANY_A.slug, payload, { token: tokenRevokedA.token }),
      postEvento(COMPANY_A.slug, payload, { token: tokenB.token }),
      postEvento('slug-que-nao-existe', payload, { token: tokenA.token }),
    ])

    const snapshots: Array<{ status: number; body: string; headers: Array<[string, string]> }> = []
    for (const res of responses) {
      const json = await res.json()
      const headerEntries = Array.from(res.headers.entries()).sort((a, b) =>
        a[0].localeCompare(b[0]),
      )
      snapshots.push({
        status: res.status,
        body: JSON.stringify(json),
        headers: headerEntries,
      })
    }

    for (const snap of snapshots) {
      assert.equal(snap.status, 401)
      assert.equal(snap.body, snapshots[0].body)
      assert.deepEqual(snap.headers, snapshots[0].headers)
    }

    const counts = await pg.query<{
      leads: number
      webhooks: number
      enrollments: number
      jobs: number
    }>(`
      SELECT
        (SELECT count(*)::int FROM recovery_leads) AS leads,
        (SELECT count(*)::int FROM webhook_received) AS webhooks,
        (SELECT count(*)::int FROM automation_enrollments) AS enrollments,
        (SELECT count(*)::int FROM message_jobs) AS jobs
    `)
    assert.deepEqual(counts.rows[0], { leads: 0, webhooks: 0, enrollments: 0, jobs: 0 })

    const rateCounts = await pg.query<{ token_hash: string; rate_count: number }>(
      `SELECT token_hash, rate_count FROM automation_event_tokens ORDER BY id`,
    )
    for (const row of rateCounts.rows) {
      assert.equal(row.rate_count, 0, 'nenhuma chamada 401 pode incrementar rate_count')
    }
  })

  test('API-R2: caminho feliz boleto_gerado cria lead, produto no catálogo, inscrição e 3 envios >= 30 min', async () => {
    const { ruleId } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const res = await postEvento(COMPANY_A.slug, makeBoletoPayload())
    assert.equal(res.status, 200)
    const body = await res.json()

    assert.equal(body.ok, true)
    assert.equal(body.duplicado, false)
    assert.equal(body.evento, 'boleto_gerado')
    assert.equal(body.transacao, 'PED-1001')
    assert.deepEqual(body.automacao, {
      status: 'inscrito',
      automacao_id: ruleId,
      envios_agendados: 3,
    })
    assert.deepEqual(body.paradas, { inscricoes_encerradas: 0, envios_cancelados: 0 })

    const leads = await pg.query<{
      id: number
      platform: string
      event_type: string
      phone: string
      product_value: number
      transaction_id: string
      whatsapp_consent_status: string
    }>(
      `SELECT id, platform, event_type, phone, product_value, transaction_id, whatsapp_consent_status FROM recovery_leads WHERE company_id = $1::int`,
      [COMPANY_A.id],
    )
    assert.equal(leads.rows.length, 1)
    assert.equal(leads.rows[0].id, body.lead_id)
    assert.equal(leads.rows[0].platform, 'api_propria')
    assert.equal(leads.rows[0].event_type, 'boleto')
    assert.equal(leads.rows[0].phone, TEST_PHONE)
    assert.equal(leads.rows[0].product_value, 49700)
    assert.equal(leads.rows[0].transaction_id, 'PED-1001')
    assert.equal(leads.rows[0].whatsapp_consent_status, 'opted_in')

    const enrollments = await pg.query<{
      platform: string
      trigger_event: string
      event_key: string
      status: string
    }>(
      `SELECT platform, trigger_event, event_key, status FROM automation_enrollments WHERE company_id = $1::int`,
      [COMPANY_A.id],
    )
    assert.equal(enrollments.rows.length, 1)
    assert.deepEqual(enrollments.rows[0], {
      platform: 'api_propria',
      trigger_event: 'boleto_gerado',
      event_key: 'tx:PED-1001',
      status: 'ativa',
    })

    const jobs = await pg.query<{
      job_type: string
      status: string
      scheduled_for: Date
    }>(
      `SELECT job_type, status, scheduled_for FROM message_jobs ORDER BY scheduled_for ASC`,
    )
    assert.equal(jobs.rows.length, 3)
    for (const job of jobs.rows) {
      assert.equal(job.job_type, AUTOMATION_JOB_TYPE)
      assert.equal(job.status, 'pending')
    }
    assert.ok(new Date(jobs.rows[0].scheduled_for).getTime() >= TEST_T0.getTime() + 30 * MINUTE_MS)

    const products = await pg.query<{ platform: string; external_id: string }>(
      `SELECT platform, external_id FROM checkout_products WHERE company_id = $1::int`,
      [COMPANY_A.id],
    )
    assert.equal(products.rows.length, 1)
    assert.deepEqual(products.rows[0], {
      platform: 'api_propria',
      external_id: 'curso-exemplo',
    })
  })

  test('API-R2b: com etapa 2 desligada agenda 2 envios e snapshot do segundo traz position 3 e totalSteps 2', async () => {
    const { ruleId } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    await pg.query(
      `UPDATE automation_steps SET is_active = false WHERE rule_id = $1::int AND position = 2`,
      [ruleId],
    )

    const res = await postEvento(COMPANY_A.slug, makeBoletoPayload())
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.automacao.envios_agendados, 2)

    const jobs = await pg.query<{
      message_snapshot: { position: number; totalSteps: number }
    }>(`SELECT message_snapshot FROM message_jobs ORDER BY scheduled_for ASC`)

    assert.equal(jobs.rows.length, 2)
    assert.equal(jobs.rows[0].message_snapshot.position, 1)
    assert.equal(jobs.rows[0].message_snapshot.totalSteps, 2)
    assert.equal(jobs.rows[1].message_snapshot.position, 3)
    assert.equal(jobs.rows[1].message_snapshot.totalSteps, 2)
  })

  test('API-R3: idempotência reenvia o mesmo corpo com duplicado true e sem duplicar lead/inscrição/jobs', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const payload = makeBoletoPayload()
    const first = await postEvento(COMPANY_A.slug, payload)
    const second = await postEvento(COMPANY_A.slug, payload)

    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    const firstBody = await first.json()
    const secondBody = await second.json()

    assert.equal(firstBody.duplicado, false)
    assert.equal(secondBody.duplicado, true)
    assert.equal(secondBody.lead_id, firstBody.lead_id)
    assert.equal(secondBody.automacao.status, 'duplicado')

    const counts = await pg.query<{ leads: number; enrollments: number; jobs: number }>(`
      SELECT
        (SELECT count(*)::int FROM recovery_leads) AS leads,
        (SELECT count(*)::int FROM automation_enrollments) AS enrollments,
        (SELECT count(*)::int FROM message_jobs) AS jobs
    `)
    assert.deepEqual(counts.rows[0], { leads: 1, enrollments: 1, jobs: 3 })

    const webhooks = await pg.query<{ processed: boolean; skip_reason: string | null }>(
      `SELECT processed, skip_reason FROM webhook_received ORDER BY id ASC`,
    )
    assert.equal(webhooks.rows.length, 2)
    assert.deepEqual(webhooks.rows[0], { processed: true, skip_reason: null })
    assert.deepEqual(webhooks.rows[1], { processed: false, skip_reason: 'duplicate_transaction' })
  })

  test('API-R4: cinco chamadas iguais em Promise.all produzem exatamente uma nova e 1 lead/inscrição/3 envios', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const payload = makeBoletoPayload({ transacao: 'PED-CONC-1' })
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => postEvento(COMPANY_A.slug, payload)),
    )
    const bodies = await Promise.all(responses.map(res => res.json()))

    for (const res of responses) {
      assert.equal(res.status, 200)
    }
    const freshCount = bodies.filter(b => b.duplicado === false).length
    assert.equal(freshCount, 1)

    const counts = await pg.query<{ leads: number; enrollments: number; jobs: number }>(`
      SELECT
        (SELECT count(*)::int FROM recovery_leads) AS leads,
        (SELECT count(*)::int FROM automation_enrollments) AS enrollments,
        (SELECT count(*)::int FROM message_jobs) AS jobs
    `)
    assert.deepEqual(counts.rows[0], { leads: 1, enrollments: 1, jobs: 3 })
  })

  test('API-R5: cura de falha do motor após gravar lead, sem vazar PII nem params no 500 ou console.error', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const payload = makeBoletoPayload({ transacao: 'PED-CURA-1' })
    const loggedArgs: string[] = []
    const errorSpy = mock.method(console, 'error', (...args: unknown[]) => {
      loggedArgs.push(args.map(item => (typeof item === 'string' ? item : JSON.stringify(item))).join(' '))
    })

    await pg.exec(`ALTER TABLE automation_steps RENAME TO automation_steps_tmp_r5`)
    try {
      const failRes = await postEvento(COMPANY_A.slug, payload)
      assert.equal(failRes.status, 500)
      const failBody = await failRes.json()
      assert.equal(failBody.codigo, 'ERRO_INTERNO')

      const combinedLeakSurface = `${JSON.stringify(failBody)} ${loggedArgs.join(' ')}`
      assert.equal(combinedLeakSurface.includes(TEST_PHONE), false)
      assert.equal(combinedLeakSurface.includes('Maria'), false)
      assert.equal(combinedLeakSurface.includes('maria.silva'), false)
      assert.equal(combinedLeakSurface.toLowerCase().includes('params'), false)

      const midCounts = await pg.query<{ leads: number; enrollments: number }>(`
        SELECT
          (SELECT count(*)::int FROM recovery_leads) AS leads,
          (SELECT count(*)::int FROM automation_enrollments) AS enrollments
      `)
      assert.deepEqual(midCounts.rows[0], { leads: 1, enrollments: 0 })
    } finally {
      await pg.exec(`ALTER TABLE automation_steps_tmp_r5 RENAME TO automation_steps`)
      errorSpy.mock.restore()
    }

    const retryRes = await postEvento(COMPANY_A.slug, payload)
    assert.equal(retryRes.status, 200)
    const retryBody = await retryRes.json()
    assert.equal(retryBody.duplicado, true)
    assert.equal(retryBody.automacao.status, 'inscrito')
    assert.equal(retryBody.automacao.envios_agendados, 3)

    const finalCounts = await pg.query<{ leads: number; enrollments: number; jobs: number }>(`
      SELECT
        (SELECT count(*)::int FROM recovery_leads) AS leads,
        (SELECT count(*)::int FROM automation_enrollments) AS enrollments,
        (SELECT count(*)::int FROM message_jobs) AS jobs
    `)
    assert.deepEqual(finalCounts.rows[0], { leads: 1, enrollments: 1, jobs: 3 })
  })

  test('API-R6: corpo inválido (400, 415, 413 com e sem leitura do stream, 422 sem valor) não grava nada', async () => {
    const badJsonRes = await postEvento(COMPANY_A.slug, null, { raw: '{quebrado' })
    assert.equal(badJsonRes.status, 400)
    assert.equal((await badJsonRes.json()).codigo, 'JSON_INVALIDO')

    const badTypeRes = await postEvento(COMPANY_A.slug, makeBoletoPayload(), {
      contentType: 'text/plain',
    })
    assert.equal(badTypeRes.status, 415)
    assert.equal((await badTypeRes.json()).codigo, 'TIPO_CONTEUDO_INVALIDO')

    const hugeRaw = JSON.stringify({ dados: 'a'.repeat(65540) })
    const tooBigRes = await postEvento(COMPANY_A.slug, null, { raw: hugeRaw })
    assert.equal(tooBigRes.status, 413)
    assert.equal((await tooBigRes.json()).codigo, 'CORPO_GRANDE')

    let streamReadAttempted = false
    const poisonStream = new ReadableStream({
      pull() {
        streamReadAttempted = true
        throw new Error('Corpo não pode ser lido quando content-length excede 64 KB')
      },
    }, { highWaterMark: 0 })
    const streamReq = new NextRequest(
      `http://localhost/api/webhooks/eventos/${COMPANY_A.slug}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tokenA.token}`,
          'content-type': 'application/json',
          'content-length': '70000',
        },
        body: poisonStream,
        duplex: 'half',
      } as ConstructorParameters<typeof NextRequest>[1],
    )
    const declaredBigRes = await routeMod.POST(streamReq, {
      params: Promise.resolve({ slug: COMPANY_A.slug }),
    })
    assert.equal(declaredBigRes.status, 413)
    assert.equal(streamReadAttempted, false)

    const unknownFieldPayload = {
      ...makeBoletoPayload(),
      campo_nao_permitido: 'VALOR-SECRETO-422',
    }
    const invalidRes = await postEvento(COMPANY_A.slug, unknownFieldPayload)
    assert.equal(invalidRes.status, 422)
    const invalidBody = await invalidRes.json()
    assert.equal(invalidBody.codigo, 'DADOS_INVALIDOS')
    assert.ok(
      invalidBody.campos.some(
        (c: { caminho: string }) => c.caminho === 'campo_nao_permitido',
      ),
    )
    assert.equal(JSON.stringify(invalidBody).includes('VALOR-SECRETO-422'), false)

    const counts = await pg.query<{ leads: number; webhooks: number; enrollments: number; jobs: number }>(`
      SELECT
        (SELECT count(*)::int FROM recovery_leads) AS leads,
        (SELECT count(*)::int FROM webhook_received) AS webhooks,
        (SELECT count(*)::int FROM automation_enrollments) AS enrollments,
        (SELECT count(*)::int FROM message_jobs) AS jobs
    `)
    assert.deepEqual(counts.rows[0], { leads: 0, webhooks: 0, enrollments: 0, jobs: 0 })
  })

  test('API-R7: compra_aprovada converte lead, interrompe boleto da mesma transação e de transação distinta (mesmo telefone/produto) e preserva job sent', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    // 1. Primeiro boleto (transação PED-R7-1)
    const boletoRes = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-R7-1' }))
    assert.equal(boletoRes.status, 200)
    const boletoBody = await boletoRes.json()

    // Marca o primeiro envio como já enviado (sent) para provar preservação.
    const jobsBefore = await pg.query<{ id: number }>(
      `SELECT id FROM message_jobs ORDER BY scheduled_for ASC`,
    )
    assert.equal(jobsBefore.rows.length, 3)
    await pg.query(`UPDATE message_jobs SET status = 'sent' WHERE id = $1::int`, [jobsBefore.rows[0].id])

    // 2. Segundo boleto com transação DIFERENTE e mesmo telefone/produto (mata mutação M11: platform errada na parada).
    const boleto2Res = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({
        transacao: 'PED-R7-OUTRA',
        telefone: TEST_PHONE_ALT,
      }),
    )
    assert.equal(boleto2Res.status, 200)

    // Compra aprovada da transação PED-R7-1 (mesma transação)
    const approved1 = await postEvento(COMPANY_A.slug, {
      evento: 'compra_aprovada',
      transacao: 'PED-R7-1',
      ocorrido_em: '2026-12-07T10:05:00-03:00',
      cliente: {
        nome: TEST_LEAD_NAME,
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' },
      valor_centavos: 49700,
      pagamento: { forma: 'boleto', parcelas: 1 },
    })
    assert.equal(approved1.status, 200)
    const approved1Body = await approved1.json()
    assert.deepEqual(approved1Body.paradas, { inscricoes_encerradas: 1, envios_cancelados: 2 })

    const boletoLeadAfter = await pg.query<{ status: string }>(
      `SELECT status FROM recovery_leads WHERE id = $1::int`,
      [boletoBody.lead_id],
    )
    assert.equal(boletoLeadAfter.rows[0].status, 'converted')

    const approvedLead = await pg.query<{ status: string; approved_date: Date | null }>(
      `SELECT status, approved_date FROM recovery_leads WHERE id = $1::int`,
      [approved1Body.lead_id],
    )
    assert.equal(approvedLead.rows[0].status, 'completed')
    assert.ok(approvedLead.rows[0].approved_date !== null)

    const enrollment1 = await pg.query<{ status: string; stop_reason: string | null }>(
      `SELECT status, stop_reason FROM automation_enrollments WHERE transaction_id = 'PED-R7-1'`,
    )
    assert.deepEqual(enrollment1.rows[0], { status: 'interrompida', stop_reason: 'pagou' })

    const jobStates1 = await pg.query<{ id: number; status: string; error: string | null }>(
      `SELECT id, status, error FROM message_jobs WHERE id = ANY($1::int[]) ORDER BY scheduled_for ASC`,
      [jobsBefore.rows.map(r => r.id)],
    )
    assert.equal(jobStates1.rows[0].status, 'sent')
    assert.equal(jobStates1.rows[1].status, 'cancelled')
    assert.ok(jobStates1.rows[1].error?.startsWith('[pagou]'))
    assert.equal(jobStates1.rows[2].status, 'cancelled')
    assert.ok(jobStates1.rows[2].error?.startsWith('[pagou]'))

    // Compra aprovada com transação NOVA mas mesmo telefone (TEST_PHONE_ALT) e mesmo produto (mata M11).
    const approvedByPhone = await postEvento(COMPANY_A.slug, {
      evento: 'compra_aprovada',
      transacao: 'PED-R7-NOVA-TX',
      ocorrido_em: '2026-12-07T10:04:00-03:00',
      cliente: {
        nome: TEST_LEAD_NAME,
        telefone: TEST_PHONE_ALT,
        consentimento_whatsapp: true,
      },
      produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' },
      valor_centavos: 49700,
      pagamento: { forma: 'pix', parcelas: 1 },
    })
    assert.equal(approvedByPhone.status, 200)
    const approvedByPhoneBody = await approvedByPhone.json()
    assert.deepEqual(approvedByPhoneBody.paradas, {
      inscricoes_encerradas: 1,
      envios_cancelados: 3,
    })
  })

  test('API-R8: reembolso grava disputa, interrompe inscrições e aceita corpo mínimo sem nome/valor/produto.nome', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-R8' }))

    const res = await postEvento(COMPANY_A.slug, {
      evento: 'reembolso',
      transacao: 'PED-R8',
      cliente: { telefone: '+55 (11) 99999-0001' },
      produto: { id: 'curso-exemplo' },
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.automacao, { status: 'nao_aplicavel' })
    assert.deepEqual(body.paradas, { inscricoes_encerradas: 1, envios_cancelados: 3 })

    const refundLead = await pg.query<{ event_type: string }>(
      `SELECT event_type FROM recovery_leads WHERE id = $1::int`,
      [body.lead_id],
    )
    assert.equal(refundLead.rows[0].event_type, 'disputa')

    const enrollment = await pg.query<{ status: string; stop_reason: string | null }>(
      `SELECT status, stop_reason FROM automation_enrollments WHERE transaction_id = 'PED-R8'`,
    )
    assert.deepEqual(enrollment.rows[0], { status: 'interrompida', stop_reason: 'reembolso' })
  })

  test('API-R9: compra_aprovada antes do boleto_gerado bloqueia recuperação com pedido_ja_pago', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const approved = await postEvento(COMPANY_A.slug, {
      evento: 'compra_aprovada',
      transacao: 'PED-9',
      ocorrido_em: '2026-12-07T10:00:00-03:00',
      cliente: {
        nome: TEST_LEAD_NAME,
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' },
      valor_centavos: 49700,
      pagamento: { forma: 'boleto', parcelas: 1 },
    })
    assert.equal(approved.status, 200)

    const boleto = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-9' }))
    assert.equal(boleto.status, 200)
    const boletoBody = await boleto.json()
    assert.deepEqual(boletoBody.automacao, { status: 'ignorado', motivo: 'pedido_ja_pago' })

    const enrollments = await pg.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM automation_enrollments`,
    )
    assert.equal(enrollments.rows[0].total, 0)

    const leads = await pg.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM recovery_leads WHERE transaction_id = 'PED-9'`,
    )
    assert.equal(leads.rows[0].total, 2)
  })

  test('API-R10: flag vazia grava lead, devolve motor_desligado e faz ZERO consultas em automation_*', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    harness.setCompanyIdsEnv(undefined)
    harness.resetQueryCounts()

    const res = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-OFF-1' }))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.automacao, { status: 'ignorado', motivo: 'motor_desligado' })
    assert.deepEqual(body.paradas, { inscricoes_encerradas: 0, envios_cancelados: 0 })
    assert.equal(harness.getAutomationTableQueryCount(), 0)

    const leads = await pg.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM recovery_leads WHERE transaction_id = 'PED-OFF-1'`,
    )
    assert.equal(leads.rows[0].total, 1)
  })

  test('API-R11: Isabela (isabela-fanini) com o id na env recebe 200, é inscrita e nada vaza para a empresa A', async () => {
    // Dono, 08/12/2026: "isabela vai fazer parte da automações sim". Antes: 403 EMPRESA_FORA_DO_MOTOR.
    const { ruleId } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_ISABELA.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const res = await postEvento(COMPANY_ISABELA.slug, makeBoletoPayload(), {
      token: tokenIsabela.token,
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.notEqual(body.codigo, 'EMPRESA_FORA_DO_MOTOR')
    assert.deepEqual(body.automacao, {
      status: 'inscrito',
      automacao_id: ruleId,
      envios_agendados: 3,
    })

    const counts = await pg.query<{ company_id: number; leads: number; enrollments: number; jobs: number }>(`
      SELECT c.id AS company_id,
        (SELECT count(*)::int FROM recovery_leads WHERE company_id = c.id) AS leads,
        (SELECT count(*)::int FROM automation_enrollments WHERE company_id = c.id) AS enrollments,
        (SELECT count(*)::int FROM message_jobs j JOIN recovery_leads l ON l.id = j.lead_id WHERE l.company_id = c.id) AS jobs
      FROM companies c ORDER BY c.id
    `)
    const byCompany = new Map(counts.rows.map(row => [row.company_id, row]))
    assert.deepEqual(
      { leads: byCompany.get(COMPANY_ISABELA.id)?.leads, enrollments: byCompany.get(COMPANY_ISABELA.id)?.enrollments, jobs: byCompany.get(COMPANY_ISABELA.id)?.jobs },
      { leads: 1, enrollments: 1, jobs: 3 },
    )
    for (const other of [COMPANY_A.id, COMPANY_B.id]) {
      assert.deepEqual(
        { leads: byCompany.get(other)?.leads, enrollments: byCompany.get(other)?.enrollments, jobs: byCompany.get(other)?.jobs },
        { leads: 0, enrollments: 0, jobs: 0 },
      )
    }
  })

  test('API-R11b: Isabela sem o id na env grava o lead e devolve motor_desligado com ZERO consultas em automation_*', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_ISABELA.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })
    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_B.id}`)
    harness.resetQueryCounts()

    const res = await postEvento(COMPANY_ISABELA.slug, makeBoletoPayload({ transacao: 'PED-ISA-OFF' }), {
      token: tokenIsabela.token,
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.automacao, { status: 'ignorado', motivo: 'motor_desligado' })
    assert.equal(harness.getAutomationTableQueryCount(), 0)

    const counts = await pg.query<{ enrollments: number; jobs: number }>(`
      SELECT
        (SELECT count(*)::int FROM automation_enrollments) AS enrollments,
        (SELECT count(*)::int FROM message_jobs) AS jobs
    `)
    assert.deepEqual(counts.rows[0], { enrollments: 0, jobs: 0 })
  })

  test('API-R11c: mecanismo excluida com a lista vazia no código: slug na lista recebe 403 EMPRESA_FORA_DO_MOTOR sem gravar nada; as outras seguem', async () => {
    const list = AUTOMATION_EXCLUDED_COMPANY_SLUGS as string[]
    assert.equal(list.length, 0)
    list.push(COMPANY_B.slug)
    try {
      const res = await postEvento(COMPANY_B.slug, makeBoletoPayload(), { token: tokenB.token })
      assert.equal(res.status, 403)
      assert.equal((await res.json()).codigo, 'EMPRESA_FORA_DO_MOTOR')
      const counts = await pg.query<{ leads: number; webhooks: number; enrollments: number; jobs: number }>(`
        SELECT
          (SELECT count(*)::int FROM recovery_leads) AS leads,
          (SELECT count(*)::int FROM webhook_received) AS webhooks,
          (SELECT count(*)::int FROM automation_enrollments) AS enrollments,
          (SELECT count(*)::int FROM message_jobs) AS jobs
      `)
      assert.deepEqual(counts.rows[0], { leads: 0, webhooks: 0, enrollments: 0, jobs: 0 })

      // Empresa fora da lista (Isabela, A) segue funcionando.
      const resA = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-EXC-A' }))
      assert.equal(resA.status, 200)
      const resI = await postEvento(COMPANY_ISABELA.slug, makeBoletoPayload({ transacao: 'PED-EXC-I' }), {
        token: tokenIsabela.token,
      })
      assert.equal(resI.status, 200)
    } finally {
      list.splice(0)
    }
    assert.equal(list.length, 0)
  })

  test('API-R12: isolamento entre empresas A e B inclusive com mesma transação PED-1001', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const resB = await postEvento(COMPANY_B.slug, makeBoletoPayload({ transacao: 'PED-1001' }), {
      token: tokenB.token,
    })
    assert.equal(resB.status, 200)
    const bodyB = await resB.json()
    assert.deepEqual(bodyB.automacao, { status: 'ignorado', motivo: 'sem_regra_ativa' })

    const resA = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-1001' }), {
      token: tokenA.token,
    })
    assert.equal(resA.status, 200)
    const bodyA = await resA.json()
    assert.equal(bodyA.duplicado, false)
    assert.equal(bodyA.automacao.status, 'inscrito')

    const leadsByCompany = await pg.query<{ company_id: number; total: number }>(
      `SELECT company_id, count(*)::int AS total FROM recovery_leads GROUP BY company_id ORDER BY company_id`,
    )
    assert.deepEqual(leadsByCompany.rows, [
      { company_id: COMPANY_A.id, total: 1 },
      { company_id: COMPANY_B.id, total: 1 },
    ])

    const enrollmentsB = await pg.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM automation_enrollments WHERE company_id = $1::int`,
      [COMPANY_B.id],
    )
    assert.equal(enrollmentsB.rows[0].total, 0)
  })

  test('API-R13: opt-out prévio do telefone vence consentimento true', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    await harness.db.insert(schema.recoveryLeads).values({
      companyId: COMPANY_A.id,
      platform: 'hotmart',
      eventType: 'boleto',
      phone: TEST_PHONE,
      whatsappConsentStatus: 'opted_out',
    })

    const res = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-OPTOUT' }))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.automacao, { status: 'ignorado', motivo: 'opt_out' })

    const enrollments = await pg.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM automation_enrollments`,
    )
    assert.equal(enrollments.rows[0].total, 0)
  })

  test('API-R14: consentimento obrigatório por padrão (audit sem PII), liberação via exige_consentimento=false e paradas sem consentimento', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const withoutField = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-CONS-1', consentimento: null }),
    )
    assert.equal(withoutField.status, 200)
    assert.deepEqual((await withoutField.json()).automacao, {
      status: 'ignorado',
      motivo: 'sem_consentimento',
    })

    const audits = await pg.query<{
      type: string
      payload: Record<string, unknown>
    }>(
      `SELECT type, payload FROM sac_audit_events WHERE company_id = $1::int AND type = 'automation_enroll_skipped'`,
      [COMPANY_A.id],
    )
    assert.equal(audits.rows.length, 1)
    assert.deepEqual(audits.rows[0].payload, {
      reason: 'sem_consentimento',
      trigger: 'boleto_gerado',
      source: 'api_propria',
    })
    const auditJson = JSON.stringify(audits.rows[0].payload)
    assert.equal(auditJson.includes(TEST_PHONE), false)
    assert.equal(auditJson.includes('Maria'), false)

    const falseField = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-CONS-2', consentimento: false }),
    )
    assert.equal(falseField.status, 200)
    assert.deepEqual((await falseField.json()).automacao, {
      status: 'ignorado',
      motivo: 'sem_consentimento',
    })

    // Libera exigência de consentimento na chave da empresa
    await pg.query(
      `UPDATE automation_event_tokens SET exige_consentimento = false WHERE company_id = $1::int AND status = 'ativo'`,
      [COMPANY_A.id],
    )

    const liberated = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-CONS-3', consentimento: null }),
    )
    assert.equal(liberated.status, 200)
    assert.equal((await liberated.json()).automacao.status, 'inscrito')

    // Volta a exigir consentimento e confirma que parada (compra_aprovada) NÃO depende de consentimento
    await pg.query(
      `UPDATE automation_event_tokens SET exige_consentimento = true WHERE company_id = $1::int AND status = 'ativo'`,
      [COMPANY_A.id],
    )

    const stopWithoutConsent = await postEvento(COMPANY_A.slug, {
      evento: 'compra_aprovada',
      transacao: 'PED-CONS-3',
      ocorrido_em: '2026-12-07T10:05:00-03:00',
      cliente: {
        nome: TEST_LEAD_NAME,
        telefone: '+55 (11) 99999-0001',
      },
      produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' },
      valor_centavos: 49700,
      pagamento: { forma: 'boleto', parcelas: 1 },
    })
    assert.equal(stopWithoutConsent.status, 200)
    const stopBody = await stopWithoutConsent.json()
    assert.deepEqual(stopBody.paradas, { inscricoes_encerradas: 1, envios_cancelados: 3 })
  })

  test('API-R15: limite de 120 chamadas por minuto devolve 429 Retry-After 60 e reinicia após janela', async () => {
    await pg.query(
      `UPDATE automation_event_tokens SET rate_count = 119, rate_window_start = now() WHERE company_id = $1::int AND status = 'ativo'`,
      [COMPANY_A.id],
    )

    const call120 = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-RL-120' }))
    assert.equal(call120.status, 200)

    const call121 = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-RL-121' }))
    assert.equal(call121.status, 429)
    assert.equal(call121.headers.get('retry-after'), '60')
    assert.equal((await call121.json()).codigo, 'LIMITE_EXCEDIDO')

    const leads121 = await pg.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM recovery_leads WHERE transaction_id = 'PED-RL-121'`,
    )
    assert.equal(leads121.rows[0].total, 0)

    await pg.query(
      `UPDATE automation_event_tokens SET rate_window_start = now() - interval '2 minutes' WHERE company_id = $1::int AND status = 'ativo'`,
      [COMPANY_A.id],
    )

    const afterWindow = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-RL-RESET' }),
    )
    assert.equal(afterWindow.status, 200)

    const rateAfter = await pg.query<{ rate_count: number }>(
      `SELECT rate_count FROM automation_event_tokens WHERE company_id = $1::int AND status = 'ativo'`,
      [COMPANY_A.id],
    )
    assert.equal(rateAfter.rows[0].rate_count, 1)

    // Chamada com chave inválida não altera rate_count
    const invalidCall = await postEvento(COMPANY_A.slug, makeBoletoPayload(), {
      token: generateApiEventToken().token,
    })
    assert.equal(invalidCall.status, 401)
    const rateUnchanged = await pg.query<{ rate_count: number }>(
      `SELECT rate_count FROM automation_event_tokens WHERE company_id = $1::int AND status = 'ativo'`,
      [COMPANY_A.id],
    )
    assert.equal(rateUnchanged.rows[0].rate_count, 1)
  })

  test('API-R16: segredo e hash nunca aparecem em logs, leads, webhook_received ou auditoria; headers só content-type e user-agent', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const capturedLogs: string[] = []
    const capture = (...args: unknown[]) => {
      capturedLogs.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    }
    const logMethod = 'log' as const
    const infoMethod = 'info' as const
    const warnMethod = 'warn' as const
    const errorMethod = 'error' as const
    const spies = [
      mock.method(console, logMethod, capture),
      mock.method(console, infoMethod, capture),
      mock.method(console, warnMethod, capture),
      mock.method(console, errorMethod, capture),
    ]

    try {
      // 200
      const okRes = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-SEC-1' }), {
        extraHeaders: {
          'user-agent': 'ClienteTeste/1.0',
          'x-custom-secret': 'NAO-GRAVAR-HEADER',
        },
      })
      assert.equal(okRes.status, 200)

      // 401
      const unauthRes = await postEvento(COMPANY_A.slug, makeBoletoPayload(), {
        token: generateApiEventToken().token,
      })
      assert.equal(unauthRes.status, 401)

      // 422
      const badRes = await postEvento(COMPANY_A.slug, {
        ...makeBoletoPayload(),
        extra_x: 'v',
      })
      assert.equal(badRes.status, 422)

      // 500 controlado
      await pg.exec(`ALTER TABLE automation_steps RENAME TO automation_steps_tmp_r16`)
      try {
        const errRes = await postEvento(
          COMPANY_A.slug,
          makeBoletoPayload({ transacao: 'PED-SEC-500' }),
        )
        assert.equal(errRes.status, 500)
      } finally {
        await pg.exec(`ALTER TABLE automation_steps_tmp_r16 RENAME TO automation_steps`)
      }
    } finally {
      for (const spy of spies) spy.mock.restore()
    }

    const allLogs = capturedLogs.join('\n')
    assert.equal(allLogs.includes(tokenA.token), false)
    assert.equal(allLogs.includes(tokenA.hash), false)

    const leadRows = await pg.query(`SELECT * FROM recovery_leads`)
    const webhookRows = await pg.query<{ headers: Record<string, string> }>(
      `SELECT * FROM webhook_received`,
    )
    const auditRows = await pg.query(`SELECT * FROM sac_audit_events`)
    const tokenRows = await pg.query(`SELECT * FROM automation_event_tokens`)

    for (const dump of [
      JSON.stringify(leadRows.rows),
      JSON.stringify(webhookRows.rows),
      JSON.stringify(auditRows.rows),
      JSON.stringify(tokenRows.rows),
    ]) {
      assert.equal(dump.includes(tokenA.token), false, 'a chave em texto puro nunca pode ir ao banco')
    }

    for (const dumpWithoutTokens of [
      JSON.stringify(leadRows.rows),
      JSON.stringify(webhookRows.rows),
      JSON.stringify(auditRows.rows),
    ]) {
      assert.equal(dumpWithoutTokens.includes(tokenA.hash), false)
    }

    assert.ok(webhookRows.rows.length >= 1)
    for (const row of webhookRows.rows) {
      const keys = Object.keys(row.headers ?? {}).sort()
      for (const key of keys) {
        assert.ok(key === 'content-type' || key === 'user-agent', `header não permitido gravado: ${key}`)
      }
      assert.equal('authorization' in (row.headers ?? {}), false)
      assert.equal('x-custom-secret' in (row.headers ?? {}), false)
    }
  })

  test('API-R17: pickBestRule descarta hotmart, aceita null, acusa empate e prioriza produto específico', async () => {
    // Regra Hotmart não recebe API própria
    const { ruleId: hotmartRuleId } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'hotmart',
      triggerEvent: 'boleto_gerado',
    })
    const resHotmart = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-R17-1' }),
    )
    assert.deepEqual((await resHotmart.json()).automacao, {
      status: 'ignorado',
      motivo: 'sem_regra_ativa',
    })

    // Regra com plataforma null recebe
    const { ruleId: nullRuleId } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: null,
      triggerEvent: 'boleto_gerado',
    })
    const resNull = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-R17-2' }))
    const bodyNull = await resNull.json()
    assert.equal(bodyNull.automacao.status, 'inscrito')
    assert.equal(bodyNull.automacao.automacao_id, nullRuleId)
    assert.notEqual(bodyNull.automacao.automacao_id, hotmartRuleId)

    // Empate entre duas regras api_propria sem produto
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
      name: 'API Geral 1',
    })
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
      name: 'API Geral 2',
    })
    const resTie = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-R17-3' }))
    assert.deepEqual((await resTie.json()).automacao, {
      status: 'ignorado',
      motivo: 'regras_empatadas',
    })

    // Produto específico vence regra geral e não recebe produto diferente
    const productInsert = await pg.query<{ id: number }>(
      `
        INSERT INTO checkout_products (company_id, platform, external_id, name)
        VALUES ($1::int, $2::text, $3::text, $4::text)
        RETURNING id
      `,
      [COMPANY_A.id, 'api_propria', 'prod-vip', 'Curso VIP'],
    )
    const prodVipRowId = productInsert.rows[0].id

    const { ruleId: specificRuleId } = await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
      productIds: [prodVipRowId],
      name: 'API VIP',
    })

    const resVip = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-R17-4', produtoId: 'prod-vip', produtoNome: 'Curso VIP' }),
    )
    const bodyVip = await resVip.json()
    assert.equal(bodyVip.automacao.status, 'inscrito')
    assert.equal(bodyVip.automacao.automacao_id, specificRuleId)

    // Produto diferente não cai na regra específica VIP (cai no empate das 2 gerais)
    const resOther = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-R17-5', produtoId: 'prod-outro', produtoNome: 'Outro' }),
    )
    assert.equal((await resOther.json()).automacao.status, 'ignorado')
  })

  test('API-R18: ocorrido_em ausente usa agora, 3 dias atrás vira evento_antigo, anterior à ativação bloqueia e compra_aprovada grava approved_date', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
      activatedAt: new Date(TEST_T0.getTime() - 10 * DAY_MS),
    })

    // Sem ocorrido_em -> usa TEST_NOW
    const noDateRes = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-D-NOW', ocorridoEm: null }),
    )
    assert.equal(noDateRes.status, 200)
    const noDateBody = await noDateRes.json()
    const noDateLead = await pg.query<{ order_date: Date }>(
      `SELECT order_date FROM recovery_leads WHERE id = $1::int`,
      [noDateBody.lead_id],
    )
    assert.equal(new Date(noDateLead.rows[0].order_date).toISOString(), TEST_NOW.toISOString())

    // 3 dias atrás (todas etapas atrasadas além da janela -> evento_antigo)
    const oldIso = new Date(TEST_NOW.getTime() - 4 * DAY_MS).toISOString()
    const oldRes = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-D-OLD', ocorridoEm: oldIso }),
    )
    assert.equal(oldRes.status, 200)
    assert.deepEqual((await oldRes.json()).automacao, {
      status: 'ignorado',
      motivo: 'evento_antigo',
    })

    // Anterior à ativação da regra
    const preActIso = new Date(TEST_T0.getTime() - 15 * DAY_MS).toISOString()
    const preActRes = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-D-PRE', ocorridoEm: preActIso }),
    )
    assert.equal(preActRes.status, 200)
    assert.deepEqual((await preActRes.json()).automacao, {
      status: 'ignorado',
      motivo: 'evento_anterior_a_ativacao',
    })

    // compra_aprovada grava approved_date
    const approvedIso = '2026-12-07T10:00:00-03:00'
    const approvedRes = await postEvento(COMPANY_A.slug, {
      evento: 'compra_aprovada',
      transacao: 'PED-D-APR',
      ocorrido_em: approvedIso,
      cliente: {
        nome: TEST_LEAD_NAME,
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' },
      valor_centavos: 49700,
      pagamento: { forma: 'pix', parcelas: 1 },
    })
    assert.equal(approvedRes.status, 200)
    const approvedBody = await approvedRes.json()
    const approvedLead = await pg.query<{ approved_date: Date | null }>(
      `SELECT approved_date FROM recovery_leads WHERE id = $1::int`,
      [approvedBody.lead_id],
    )
    assert.equal(
      new Date(approvedLead.rows[0].approved_date!).toISOString(),
      new Date(approvedIso).toISOString(),
    )
  })

  test('API-R19: telefones brasileiros convergem para 5511999990001 e internacional +1 415 555 0100 vira 14155550100', async () => {
    const r1 = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-TEL-1', telefone: '+55 (11) 99999-0001' }),
    )
    const r2 = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-TEL-2', telefone: '11999990001' }),
    )
    const r3 = await postEvento(
      COMPANY_A.slug,
      makeBoletoPayload({ transacao: 'PED-TEL-3', telefone: '+1 415 555 0100' }),
    )
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(r3.status, 200)

    const phones = await pg.query<{ transaction_id: string; phone: string }>(
      `SELECT transaction_id, phone FROM recovery_leads ORDER BY transaction_id ASC`,
    )
    assert.deepEqual(phones.rows, [
      { transaction_id: 'PED-TEL-1', phone: '5511999990001' },
      { transaction_id: 'PED-TEL-2', phone: '5511999990001' },
      { transaction_id: 'PED-TEL-3', phone: '14155550100' },
    ])
  })

  test('API-R20: mesma transação com eventos diferentes cria 2 leads e 2 inscrições em regras distintas', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
      name: 'Regra Boleto API',
    })
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'pix_gerado',
      name: 'Regra Pix API',
    })

    const rBoleto = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-DUPLO' }))
    const rPix = await postEvento(COMPANY_A.slug, {
      evento: 'pix_gerado',
      transacao: 'PED-DUPLO',
      ocorrido_em: '2026-12-07T10:00:00-03:00',
      cliente: {
        nome: TEST_LEAD_NAME,
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' },
      valor_centavos: 49700,
      pagamento: {
        forma: 'pix',
        pix_codigo: '00020126580014br.gov.bcb.pix0136exemplo1001',
      },
    })

    assert.equal(rBoleto.status, 200)
    assert.equal(rPix.status, 200)
    assert.equal((await rBoleto.json()).automacao.status, 'inscrito')
    assert.equal((await rPix.json()).automacao.status, 'inscrito')

    const leads = await pg.query<{ event_type: string }>(
      `SELECT event_type FROM recovery_leads WHERE transaction_id = 'PED-DUPLO' ORDER BY event_type`,
    )
    assert.deepEqual(leads.rows, [{ event_type: 'boleto' }, { event_type: 'pix' }])

    const enrollments = await pg.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM automation_enrollments WHERE transaction_id = 'PED-DUPLO'`,
    )
    assert.equal(enrollments.rows[0].total, 2)
  })

  test('API-R21: toda resposta (200, 401, 413, 422, 429, 500) devolve Cache-Control no-store e JSON', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const r200 = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-HDR-1' }))
    const r401 = await postEvento(COMPANY_A.slug, makeBoletoPayload(), { token: null })
    const r413 = await postEvento(COMPANY_A.slug, null, { raw: JSON.stringify({ x: 'a'.repeat(65540) }) })
    const r422 = await postEvento(COMPANY_A.slug, { ...makeBoletoPayload(), extra: 1 })

    await pg.query(
      `UPDATE automation_event_tokens SET rate_count = 120, rate_window_start = now() WHERE company_id = $1::int AND status = 'ativo'`,
      [COMPANY_A.id],
    )
    const r429 = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-HDR-429' }))

    await pg.query(
      `UPDATE automation_event_tokens SET rate_count = 0, rate_window_start = now() WHERE company_id = $1::int AND status = 'ativo'`,
      [COMPANY_A.id],
    )
    await pg.exec(`ALTER TABLE automation_steps RENAME TO automation_steps_tmp_r21`)
    let r500: Response
    try {
      r500 = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-HDR-500' }))
    } finally {
      await pg.exec(`ALTER TABLE automation_steps_tmp_r21 RENAME TO automation_steps`)
    }

    const expected: Array<[Response, number]> = [
      [r200, 200],
      [r401, 401],
      [r413, 413],
      [r422, 422],
      [r429, 429],
      [r500, 500],
    ]
    for (const [res, status] of expected) {
      assert.equal(res.status, status)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.ok(res.headers.get('content-type')?.includes('application/json'))
    }
  })

  test('API-R22: corpo 200 respeita lista fechada de chaves e nunca devolve PII, chave ou URL do boleto', async () => {
    await seedBoletoRuleFixture(pg, {
      companyId: COMPANY_A.id,
      platform: 'api_propria',
      triggerEvent: 'boleto_gerado',
    })

    const res = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-FECHADA' }))
    assert.equal(res.status, 200)
    const body = await res.json()

    assert.deepEqual(Object.keys(body).sort(), [
      'automacao',
      'duplicado',
      'evento',
      'lead_id',
      'ok',
      'paradas',
      'transacao',
    ])
    assert.deepEqual(Object.keys(body.paradas).sort(), [
      'envios_cancelados',
      'inscricoes_encerradas',
    ])
    const allowedAutoKeys = new Set(['status', 'automacao_id', 'envios_agendados', 'motivo'])
    for (const key of Object.keys(body.automacao)) {
      assert.ok(allowedAutoKeys.has(key), `chave inesperada em automacao: ${key}`)
    }

    const serialized = JSON.stringify(body)
    assert.equal(serialized.includes(TEST_PHONE), false)
    assert.equal(serialized.includes(TEST_LEAD_NAME), false)
    assert.equal(serialized.includes(TEST_LEAD_EMAIL), false)
    assert.equal(serialized.includes(tokenA.token), false)
    assert.equal(serialized.includes('https://exemplo.com/boleto/1001'), false)
  })
  test('API-R23: chave válida na querystring, sem cabeçalho Authorization, devolve 401', async () => {
    const req = new NextRequest(`http://localhost/api/webhooks/eventos/${COMPANY_A.slug}?token=${tokenA.token}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(makeBoletoPayload()),
    })
    const res = await routeMod.POST(req, { params: Promise.resolve({ slug: COMPANY_A.slug }) })
    assert.equal(res.status, 401)
    const bad = await postEvento(COMPANY_A.slug, makeBoletoPayload(), { token: 'Basic abc' as unknown as string })
    assert.equal(bad.status, 401)
  })

  test('API-R24: falha na conversão em compra_aprovada responde 500 e o reenvio cura o lead de recuperação', async () => {
    const boleto = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-Q2-1' }))
    assert.equal(boleto.status, 200)
    const boletoBody = await boleto.json()
    await pg.exec(`CREATE FUNCTION qa_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'qa boom'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER qa_t BEFORE UPDATE ON recovery_leads FOR EACH ROW EXECUTE FUNCTION qa_fail();`)
    const approved = {
      evento: 'compra_aprovada', transacao: 'PED-Q2-1', ocorrido_em: '2026-12-07T10:05:00-03:00',
      cliente: { nome: TEST_LEAD_NAME, telefone: '+55 (11) 99999-0001', consentimento_whatsapp: true },
      produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' }, valor_centavos: 49700, pagamento: { forma: 'boleto', parcelas: 1 },
    }
    const errorSpy = mock.method(console, 'error', () => {})
    let r1
    try { r1 = await postEvento(COMPANY_A.slug, approved) } finally { errorSpy.mock.restore() }
    assert.equal(r1.status, 500)
    await pg.exec(`DROP TRIGGER qa_t ON recovery_leads; DROP FUNCTION qa_fail();`)
    const r2 = await postEvento(COMPANY_A.slug, approved)
    assert.equal(r2.status, 200)
    const b2 = await r2.json()
    assert.equal(b2.duplicado, true)
    const st = await pg.query<{ status: string }>(`SELECT status FROM recovery_leads WHERE id = $1::int`, [boletoBody.lead_id])
    assert.equal(st.rows[0].status, 'converted', 'DEFEITO: reenvio nao cura a conversao do lead de recuperacao')
  })

  test('API-R25: empresa fora da lista do motor devolve motor_desligado sem consultar tabelas automation_*', async () => {
    await seedBoletoRuleFixture(pg, { companyId: COMPANY_A.id, platform: 'api_propria', triggerEvent: 'boleto_gerado' })
    harness.setCompanyIdsEnv('5330')
    harness.resetQueryCounts()
    const res = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-Q3' }))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.automacao, { status: 'ignorado', motivo: 'motor_desligado' })
    assert.equal(harness.getAutomationTableQueryCount(), 0)
    harness.setCompanyIdsEnv('*')
    const r2 = await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-Q3b' }))
    assert.deepEqual((await r2.json()).automacao, { status: 'ignorado', motivo: 'motor_desligado' })
  })

  test('API-R26: replay da empresa B com a mesma transação de A devolve o lead de B', async () => {
    const a = await (await postEvento(COMPANY_A.slug, makeBoletoPayload({ transacao: 'PED-X' }))).json()
    const b = await (await postEvento(COMPANY_B.slug, makeBoletoPayload({ transacao: 'PED-X' }), { token: tokenB.token })).json()
    const b2 = await (await postEvento(COMPANY_B.slug, makeBoletoPayload({ transacao: 'PED-X' }), { token: tokenB.token })).json()
    assert.equal(b2.duplicado, true)
    assert.equal(b2.lead_id, b.lead_id, 'replay de B devolveu lead de outra empresa')
    assert.notEqual(a.lead_id, b.lead_id)
  })

  test('API-R27: compra_aprovada da empresa A não converte lead de boleto da empresa B', async () => {
    const b = await (await postEvento(COMPANY_B.slug, makeBoletoPayload({ transacao: 'PED-Y' }), { token: tokenB.token })).json()
    const res = await postEvento(COMPANY_A.slug, {
      evento: 'compra_aprovada', transacao: 'PED-Y', ocorrido_em: '2026-12-07T10:05:00-03:00',
      cliente: { nome: TEST_LEAD_NAME, telefone: '+55 (11) 99999-0001', consentimento_whatsapp: true },
      produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' }, valor_centavos: 49700, pagamento: { forma: 'boleto', parcelas: 1 },
    })
    assert.equal(res.status, 200)
    const st = await pg.query<{ status: string }>(`SELECT status FROM recovery_leads WHERE id = $1::int`, [b.lead_id])
    assert.equal(st.rows[0].status, 'pending', 'lead de B foi convertido por evento de A')
  })
  test('API-R28: compra_aprovada não converte lead de recuperação de outra plataforma da mesma empresa', async () => {
    await pg.query(
      `INSERT INTO recovery_leads (company_id, platform, event_type, transaction_id, phone, product_id, name, status)
       VALUES ($1::int, 'hotmart', 'boleto', 'PED-HOT-1', $2::text, 'curso-exemplo', $3::text, 'pending')`,
      [COMPANY_A.id, '5511999990001', TEST_LEAD_NAME],
    )
    const res = await postEvento(COMPANY_A.slug, {
      evento: 'compra_aprovada',
      transacao: 'PED-API-R28',
      ocorrido_em: '2026-12-07T10:00:00-03:00',
      cliente: { nome: TEST_LEAD_NAME, telefone: '+55 (11) 99999-0001', consentimento_whatsapp: true },
      produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' },
      valor_centavos: 49700,
      pagamento: { forma: 'boleto', parcelas: 1 },
    })
    assert.equal(res.status, 200)
    const hot = await pg.query<{ status: string }>(
      `SELECT status FROM recovery_leads WHERE transaction_id = 'PED-HOT-1'`,
    )
    assert.equal(hot.rows[0].status, 'pending')
  })
})
