// Testes de integração PGlite das rotas de administração da chave /api/automacoes/api-eventos (API-T1 a API-T10).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest, NextResponse } from 'next/server'
import { hashApiEventToken } from '../src/lib/automations/api-events/token'
import { AUTOMATION_EXCLUDED_COMPANY_SLUGS } from '../src/lib/automations/constants'
import * as schema from '../src/lib/db/schema'
import {
  TEST_LEAD_NAME,
  createAutomationEngineHarness,
  readMigrationSql,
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

type MockAccess = {
  company: { id: number; name: string; slug: string }
  user: { id: string; displayName?: string | null; primaryEmail?: string | null }
  role: 'admin' | 'membro' | 'platform_admin'
  memberId: number | null
}

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }
const COMPANY_ISABELA = { id: 5331, name: 'Isabela Fanini', slug: 'isabela-fanini' }

let authHandler: (minimum: string) => Promise<MockAccess> = async () => ({
  company: COMPANY_A,
  user: { id: 'admin-a', displayName: 'Operador A', primaryEmail: 'admin-a@exemplo.com' },
  role: 'admin',
  memberId: 1,
})

mockModule('@/lib/auth', {
  namedExports: {
    AuthError: MockAuthError,
    ForbiddenError: MockForbiddenError,
    forbiddenResponse: mockForbiddenResponse,
    requireCompanyRole: (minimum: string) => authHandler(minimum),
  },
})

type AdminTokenRouteModule = typeof import('../src/app/api/automacoes/api-eventos/route')
type RepositoryModule = typeof import('../src/lib/automations/api-events/repository')
type PublicEventsRouteModule = typeof import('../src/app/api/webhooks/eventos/[slug]/route')

describe('Rotas de administração da chave /api/automacoes/api-eventos (API-T1 a API-T10)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let pg: TypedPg
  let adminRoute: AdminTokenRouteModule
  let publicRoute: PublicEventsRouteModule
  let isUniqueViolation: RepositoryModule['isUniqueViolation']

  before(async () => {
    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: false,
      companyIdsEnv: '5329,5330,5331',
    })
    pg = harness.pg
    await pg.exec(readMigrationSql('0053_automation_event_tokens.sql'))
    adminRoute = await import('../src/app/api/automacoes/api-eventos/route')
    publicRoute = await import('../src/app/api/webhooks/eventos/[slug]/route')
    // Import dinâmico: o repository carrega '@/lib/db' e só pode entrar depois do mock do harness.
    isUniqueViolation = (await import('../src/lib/automations/api-events/repository')).isUniqueViolation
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

    harness.setCompanyIdsEnv('5329,5330,5331')
    authHandler = async () => ({
      company: COMPANY_A,
      user: { id: 'admin-a', displayName: 'Operador A', primaryEmail: 'admin-a@exemplo.com' },
      role: 'admin',
      memberId: 1,
    })
  })

  async function callPublicRoute(slug: string, token: string, transacao = 'PED-T-1') {
    const req = new NextRequest(`http://localhost/api/webhooks/eventos/${slug}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        evento: 'carrinho_abandonado',
        transacao,
        cliente: {
          nome: TEST_LEAD_NAME,
          telefone: '+55 (11) 99999-0001',
          consentimento_whatsapp: true,
        },
        produto: { id: 'curso-exemplo', nome: 'Curso Exemplo' },
        valor_centavos: 49700,
      }),
    })
    return publicRoute.POST(req, { params: Promise.resolve({ slug }) })
  }

  test('API-T1: GET sem chave devolve existe false; sem login 401; membro 403; admin 200', async () => {
    authHandler = async () => {
      throw new MockAuthError()
    }
    const r401 = await adminRoute.GET()
    assert.equal(r401.status, 401)
    assert.equal(r401.headers.get('cache-control'), 'no-store')

    authHandler = async () => {
      throw new MockForbiddenError()
    }
    const r403 = await adminRoute.GET()
    assert.equal(r403.status, 403)

    authHandler = async () => ({
      company: COMPANY_A,
      user: { id: 'admin-a', displayName: 'Operador A', primaryEmail: 'admin-a@exemplo.com' },
      role: 'admin',
      memberId: 1,
    })
    const r200 = await adminRoute.GET()
    assert.equal(r200.status, 200)
    assert.equal(r200.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await r200.json(), {
      existe: false,
      prefixo: null,
      criadaEm: null,
      ultimoUsoEm: null,
      exigeConsentimento: null,
      motor: 'ligado',
    })
  })

  test('API-T2: POST cria chave de 49 chars, grava só hash e registra auditoria só com prefixo', async () => {
    const res = await adminRoute.POST()
    assert.equal(res.status, 201)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const body = await res.json()

    assert.equal(typeof body.token, 'string')
    assert.equal(body.token.length, 49)
    assert.equal(body.prefixo, body.token.slice(0, 12))
    assert.ok(typeof body.criadaEm === 'string')

    const rows = await pg.query<{
      token_hash: string
      token_prefix: string
      status: string
    }>(
      `SELECT token_hash, token_prefix, status FROM automation_event_tokens WHERE company_id = $1::int`,
      [COMPANY_A.id],
    )
    assert.equal(rows.rows.length, 1)
    assert.equal(rows.rows[0].status, 'ativo')
    assert.equal(rows.rows[0].token_hash, hashApiEventToken(body.token))
    assert.equal(rows.rows[0].token_prefix, body.prefixo)
    assert.equal(JSON.stringify(rows.rows).includes(body.token), false)

    const audits = await pg.query<{
      type: string
      actor_type: string
      reference_type: string
      payload: Record<string, unknown>
    }>(
      `SELECT type, actor_type, reference_type, payload FROM sac_audit_events WHERE company_id = $1::int`,
      [COMPANY_A.id],
    )
    assert.equal(audits.rows.length, 1)
    assert.equal(audits.rows[0].type, 'automation_api_token_created')
    assert.equal(audits.rows[0].actor_type, 'human')
    assert.equal(audits.rows[0].reference_type, 'automation_event_token')
    assert.deepEqual(audits.rows[0].payload, { prefixo: body.prefixo })
  })

  test('API-T3: POST de rotação revoga a anterior na hora (401 na antiga, 200 na nova)', async () => {
    const first = await (await adminRoute.POST()).json()
    const second = await (await adminRoute.POST()).json()

    assert.notEqual(first.token, second.token)

    const rows = await pg.query<{ status: string; revoked_at: Date | null }>(
      `SELECT status, revoked_at FROM automation_event_tokens WHERE company_id = $1::int ORDER BY id ASC`,
      [COMPANY_A.id],
    )
    assert.equal(rows.rows.length, 2)
    assert.equal(rows.rows[0].status, 'revogado')
    assert.ok(rows.rows[0].revoked_at !== null)
    assert.equal(rows.rows[1].status, 'ativo')
    assert.equal(rows.rows[1].revoked_at, null)

    const oldCall = await callPublicRoute(COMPANY_A.slug, first.token, 'PED-T3-OLD')
    assert.equal(oldCall.status, 401)

    const newCall = await callPublicRoute(COMPANY_A.slug, second.token, 'PED-T3-NEW')
    assert.equal(newCall.status, 200)
  })

  test('API-T3b: rotação é atômica: falha ao inserir a chave nova mantém a antiga válida', async () => {
    const first = await (await adminRoute.POST()).json()

    await pg.exec(`
      CREATE OR REPLACE FUNCTION fail_token_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'falha simulada ao inserir a chave nova';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_token_insert BEFORE INSERT ON automation_event_tokens
        FOR EACH ROW EXECUTE FUNCTION fail_token_insert();
    `)
    const errorSpy = mock.method(console, 'error', () => {})
    try {
      const failed = await adminRoute.POST()
      assert.equal(failed.status, 500)
    } finally {
      errorSpy.mock.restore()
      await pg.exec(`DROP TRIGGER IF EXISTS trg_fail_token_insert ON automation_event_tokens`)
    }

    const rows = await pg.query<{ status: string }>(
      `SELECT status FROM automation_event_tokens WHERE company_id = $1::int ORDER BY id ASC`,
      [COMPANY_A.id],
    )
    assert.deepEqual(rows.rows, [{ status: 'ativo' }])
    const stillWorks = await callPublicRoute(COMPANY_A.slug, first.token, 'PED-T3B')
    assert.equal(stillWorks.status, 200)
  })

  test('API-T3c: rotação da empresa A nunca revoga a chave ativa da empresa B', async () => {
    const keyA = await (await adminRoute.POST()).json()
    authHandler = async () => ({
      company: COMPANY_B,
      user: { id: 'admin-b', displayName: 'Operador B', primaryEmail: 'admin-b@exemplo.com' },
      role: 'admin',
      memberId: 2,
    })
    const keyB = await (await adminRoute.POST()).json()
    authHandler = async () => ({
      company: COMPANY_A,
      user: { id: 'admin-a', displayName: 'Operador A', primaryEmail: 'admin-a@exemplo.com' },
      role: 'admin',
      memberId: 1,
    })
    const rotatedA = await (await adminRoute.POST()).json()

    assert.equal((await callPublicRoute(COMPANY_A.slug, keyA.token, 'PED-T3C-1')).status, 401)
    assert.equal((await callPublicRoute(COMPANY_A.slug, rotatedA.token, 'PED-T3C-2')).status, 200)
    assert.equal((await callPublicRoute(COMPANY_B.slug, keyB.token, 'PED-T3C-3')).status, 200)
  })

  test('API-T3d: ramo db.batch (produção neon-http): UPDATE antes do INSERT, results[1] traz a linha criada', async () => {
    const { db } = (await import('@/lib/db')) as unknown as { db: Record<string, unknown> }
    const seen: string[] = []
    let calls = 0
    db.batch = async (statements: Array<{ toSQL(): { sql: string } } & PromiseLike<unknown>>) => {
      calls += 1
      assert.equal(statements.length, 2)
      seen.push(...statements.map(statement => statement.toSQL().sql))
      const results: unknown[] = []
      for (const statement of statements) results.push(await statement)
      return results
    }
    try {
      const repo = await import('../src/lib/automations/api-events/repository')
      const first = await repo.rotateApiEventToken({
        companyId: COMPANY_A.id,
        hash: 'a'.repeat(64),
        prefix: 'sacev_AAAA',
        createdBy: 'admin-a',
      })
      const second = await repo.rotateApiEventToken({
        companyId: COMPANY_A.id,
        hash: 'b'.repeat(64),
        prefix: 'sacev_BBBB',
        createdBy: 'admin-a',
      })
      await repo.rotateApiEventToken({
        companyId: COMPANY_B.id,
        hash: 'c'.repeat(64),
        prefix: 'sacev_CCCC',
        createdBy: 'admin-b',
      })

      assert.equal(calls, 3)
      assert.match(seen[0], /^update "automation_event_tokens"/i)
      assert.match(seen[0], /"company_id" = \$/)
      assert.match(seen[1], /^insert into "automation_event_tokens"/i)
      assert.match(seen[1], /returning "id", "token_prefix", "created_at"/i)
      assert.equal(typeof first.id, 'number')
      assert.equal(first.prefixo, 'sacev_AAAA')
      assert.equal(second.prefixo, 'sacev_BBBB')
      assert.match(second.criadaEm, /^\d{4}-\d{2}-\d{2}T/)

      const rows = await pg.query<{ company_id: number; status: string }>(
        `SELECT company_id, status FROM automation_event_tokens ORDER BY id ASC`,
      )
      assert.deepEqual(
        rows.rows.map(row => `${row.company_id}:${row.status}`),
        [`${COMPANY_A.id}:revogado`, `${COMPANY_A.id}:ativo`, `${COMPANY_B.id}:ativo`],
      )

      // batch que não devolve a linha criada não pode passar em silêncio.
      db.batch = async () => [[], []]
      await assert.rejects(
        repo.rotateApiEventToken({
          companyId: COMPANY_A.id,
          hash: 'd'.repeat(64),
          prefix: 'sacev_DDDD',
          createdBy: 'admin-a',
        }),
      )
    } finally {
      delete db.batch
    }
  })

  test('API-T4: GET após gerar e usar devolve prefixo, criadaEm e ultimoUsoEm, nunca chave nem hash', async () => {
    const created = await (await adminRoute.POST()).json()
    const pub = await callPublicRoute(COMPANY_A.slug, created.token, 'PED-T4')
    assert.equal(pub.status, 200)

    const getRes = await adminRoute.GET()
    assert.equal(getRes.status, 200)
    const status = await getRes.json()
    assert.equal(status.existe, true)
    assert.equal(status.prefixo, created.prefixo)
    assert.ok(status.criadaEm !== null)
    assert.ok(status.ultimoUsoEm !== null)
    assert.equal(status.exigeConsentimento, true)

    const serialized = JSON.stringify(status)
    assert.equal(serialized.includes(created.token), false)
    assert.equal(serialized.includes(hashApiEventToken(created.token)), false)
  })

  test('API-T5: DELETE revoga, segunda vez devolve revogadas 0, chave antiga dá 401 e GET mostra existe false', async () => {
    const created = await (await adminRoute.POST()).json()

    const del1 = await adminRoute.DELETE()
    assert.equal(del1.status, 200)
    assert.deepEqual(await del1.json(), { ok: true, revogadas: 1 })

    const del2 = await adminRoute.DELETE()
    assert.equal(del2.status, 200)
    assert.deepEqual(await del2.json(), { ok: true, revogadas: 0 })

    const pub = await callPublicRoute(COMPANY_A.slug, created.token, 'PED-T5')
    assert.equal(pub.status, 401)

    const status = await (await adminRoute.GET()).json()
    assert.equal(status.existe, false)
  })

  test('API-T6: empresa isabela-fanini cria e usa a chave da API de eventos (motor ligado no GET) sem tocar nas outras', async () => {
    // Dono, 08/12/2026: "isabela vai fazer parte da automações sim". Antes: 403 EMPRESA_FORA_DO_MOTOR no POST e motor excluida no GET.
    authHandler = async () => ({
      company: COMPANY_ISABELA,
      user: { id: 'admin-bela', displayName: 'Admin', primaryEmail: 'admin@exemplo.com' },
      role: 'admin',
      memberId: 2,
    })

    const postRes = await adminRoute.POST()
    assert.equal(postRes.status, 201)
    const created = await postRes.json()
    assert.equal(typeof created.token, 'string')
    assert.notEqual(created.codigo, 'EMPRESA_FORA_DO_MOTOR')

    const rows = await pg.query<{ company_id: number; total: number }>(
      `SELECT company_id, count(*)::int AS total FROM automation_event_tokens GROUP BY company_id ORDER BY company_id`,
    )
    assert.deepEqual(rows.rows, [{ company_id: COMPANY_ISABELA.id, total: 1 }])

    const getRes = await adminRoute.GET()
    assert.equal(getRes.status, 200)
    const status = await getRes.json()
    assert.equal(status.existe, true)
    assert.equal(status.motor, 'ligado')

    // A chave dela funciona na rota pública dela e não abre a empresa A.
    assert.equal((await callPublicRoute(COMPANY_ISABELA.slug, created.token, 'PED-T6-ISA')).status, 200)
    assert.equal((await callPublicRoute(COMPANY_A.slug, created.token, 'PED-T6-A')).status, 401)
  })

  test('API-T6b: Isabela sem o id na env vê motor desligado (nunca excluida) e a chave continua sendo criada', async () => {
    harness.setCompanyIdsEnv(`${COMPANY_A.id},${COMPANY_B.id}`)
    authHandler = async () => ({
      company: COMPANY_ISABELA,
      user: { id: 'admin-bela', displayName: 'Admin', primaryEmail: 'admin@exemplo.com' },
      role: 'admin',
      memberId: 2,
    })

    const getRes = await adminRoute.GET()
    assert.equal(getRes.status, 200)
    assert.equal((await getRes.json()).motor, 'desligado')

    const postRes = await adminRoute.POST()
    assert.equal(postRes.status, 201)
  })

  test('API-T6c: mecanismo excluida com a lista vazia no código: slug na lista recebe 403 no POST, motor excluida no GET e 403 na rota pública; as outras seguem', async () => {
    const list = AUTOMATION_EXCLUDED_COMPANY_SLUGS as string[]
    assert.equal(list.length, 0)
    // Chave de A criada antes de A entrar na lista, para provar que mesmo chave válida não passa.
    const keyA = await (await adminRoute.POST()).json()
    const keyB = await (async () => {
      authHandler = async () => ({
        company: COMPANY_B,
        user: { id: 'admin-b', displayName: 'Operador B', primaryEmail: 'admin-b@exemplo.com' },
        role: 'admin',
        memberId: 3,
      })
      return (await adminRoute.POST()).json()
    })()

    list.push(COMPANY_A.slug)
    try {
      authHandler = async () => ({
        company: COMPANY_A,
        user: { id: 'admin-a', displayName: 'Operador A', primaryEmail: 'admin-a@exemplo.com' },
        role: 'admin',
        memberId: 1,
      })
      const postRes = await adminRoute.POST()
      assert.equal(postRes.status, 403)
      assert.equal((await postRes.json()).codigo, 'EMPRESA_FORA_DO_MOTOR')
      const getRes = await adminRoute.GET()
      assert.equal((await getRes.json()).motor, 'excluida')

      const pubA = await callPublicRoute(COMPANY_A.slug, keyA.token, 'PED-T6C-A')
      assert.equal(pubA.status, 403)
      assert.equal((await pubA.json()).codigo, 'EMPRESA_FORA_DO_MOTOR')

      // Empresa fora da lista segue ligada e funcionando.
      assert.equal((await callPublicRoute(COMPANY_B.slug, keyB.token, 'PED-T6C-B')).status, 200)
      authHandler = async () => ({
        company: COMPANY_B,
        user: { id: 'admin-b', displayName: 'Operador B', primaryEmail: 'admin-b@exemplo.com' },
        role: 'admin',
        memberId: 3,
      })
      assert.equal((await (await adminRoute.GET()).json()).motor, 'ligado')
    } finally {
      list.splice(0)
    }
    assert.equal(list.length, 0)
  })

  test('API-T7: membro e sem login no POST e DELETE recebem 403 e 401 sem alterar banco', async () => {
    authHandler = async () => {
      throw new MockAuthError()
    }
    assert.equal((await adminRoute.POST()).status, 401)
    assert.equal((await adminRoute.DELETE()).status, 401)

    authHandler = async () => {
      throw new MockForbiddenError()
    }
    assert.equal((await adminRoute.POST()).status, 403)
    assert.equal((await adminRoute.DELETE()).status, 403)

    const count = await pg.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM automation_event_tokens`,
    )
    assert.equal(count.rows[0].total, 0)
  })

  test('API-T8: isUniqueViolation reconhece código 23505 direto e em cause.code e recusa outros', () => {
    assert.equal(isUniqueViolation({ code: '23505' }), true)
    assert.equal(isUniqueViolation({ cause: { code: '23505' } }), true)
    assert.equal(isUniqueViolation({ code: '23514' }), false)
    assert.equal(isUniqueViolation({ cause: { code: '42P01' } }), false)
    assert.equal(isUniqueViolation(new Error('erro genérico')), false)
    assert.equal(isUniqueViolation(null), false)
  })

  test('API-T9: auditoria de DELETE grava só prefixo e falha na auditoria não desfaz geração nem revogação', async () => {
    const created = await (await adminRoute.POST()).json()
    const delRes = await adminRoute.DELETE()
    assert.equal(delRes.status, 200)

    const revAudits = await pg.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM sac_audit_events WHERE company_id = $1::int AND type = 'automation_api_token_revoked'`,
      [COMPANY_A.id],
    )
    assert.equal(revAudits.rows.length, 1)
    assert.deepEqual(revAudits.rows[0].payload, { prefixo: created.prefixo })

    const errSpy = mock.method(console, 'error', () => undefined)
    await pg.exec(`ALTER TABLE sac_audit_events RENAME TO sac_audit_events_tmp_t9`)
    try {
      const postRes = await adminRoute.POST()
      assert.equal(postRes.status, 201)
      const postBody = await postRes.json()
      assert.equal(postBody.token.length, 49)

      const del2Res = await adminRoute.DELETE()
      assert.equal(del2Res.status, 200)
      assert.deepEqual(await del2Res.json(), { ok: true, revogadas: 1 })
    } finally {
      await pg.exec(`ALTER TABLE sac_audit_events_tmp_t9 RENAME TO sac_audit_events`)
      errSpy.mock.restore()
    }
  })

  test('API-T10: isolamento da administração entre empresas A e B', async () => {
    authHandler = async () => ({
      company: COMPANY_B,
      user: { id: 'admin-b', displayName: 'Operador B', primaryEmail: 'admin-b@exemplo.com' },
      role: 'admin',
      memberId: 2,
    })
    const createdB = await (await adminRoute.POST()).json()
    assert.equal(createdB.token.length, 49)

    // Admin da A não vê, não revoga e não altera a chave da B
    authHandler = async () => ({
      company: COMPANY_A,
      user: { id: 'admin-a', displayName: 'Operador A', primaryEmail: 'admin-a@exemplo.com' },
      role: 'admin',
      memberId: 1,
    })
    const statusA = await (await adminRoute.GET()).json()
    assert.equal(statusA.existe, false)

    const delA = await (await adminRoute.DELETE()).json()
    assert.deepEqual(delA, { ok: true, revogadas: 0 })

    // Chave da B continua ativa e funcionando
    const pubB = await callPublicRoute(COMPANY_B.slug, createdB.token, 'PED-T10-B')
    assert.equal(pubB.status, 200)
  })
})
