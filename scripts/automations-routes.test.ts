import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { NextResponse } from 'next/server'

// Mesmo padrão de scripts/sac-tenant-isolation-contract.test.ts para liberar 'server-only' em node:test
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

// Classes locais de erro compatíveis com src/lib/auth.ts (seção 4.4)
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
  user: { id: 'user-admin-a', displayName: 'Admin A', primaryEmail: 'admin-a@exemplo.com' },
  role: 'admin',
  memberId: 1,
})

let metaTemplatesHandler: (wabaId: string, accessToken: string) => Promise<unknown> = async () => []

// Proxy único para '@/lib/db': na Parte 1 (sem banco real) bloqueia qualquer consulta inesperada;
// na Parte 2 (com PGlite real) delega para a instância Drizzle ligada ao PGlite.
let activeDb: Record<string, unknown> | null = null
const dbProxy = new Proxy<Record<string, unknown>>(
  {},
  {
    get(_target, prop) {
      if (!activeDb) {
        throw new Error(
          `Acesso inesperado ao banco (${String(prop)}) durante teste sem banco real.`,
        )
      }
      const value = activeDb[prop as keyof typeof activeDb]
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(activeDb) : value
    },
  },
)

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

mockModule('@/lib/db', {
  namedExports: {
    db: dbProxy,
  },
})

// Proíbe qualquer chamada de rede/envio via fetch global durante toda a suíte (seção 4.4)
const originalFetch = globalThis.fetch
let fetchCallCount = 0

// tsx compila este arquivo como CJS (sem await de topo): as rotas são importadas no before().
let automacoesRoute: typeof import('../src/app/api/automacoes/route')
let automacaoByIdRoute: typeof import('../src/app/api/automacoes/[id]/route')
let arquivarRoute: typeof import('../src/app/api/automacoes/[id]/arquivar/route')
let catalogoRoute: typeof import('../src/app/api/automacoes/catalogo/route')
let httpLib: typeof import('../src/lib/automations/http')

before(async () => {
  globalThis.fetch = (async () => {
    fetchCallCount += 1
    throw new Error('fetch global não pode ser chamado nas rotas de automação (fatia 2).')
  }) as typeof fetch
  automacoesRoute = await import('../src/app/api/automacoes/route')
  automacaoByIdRoute = await import('../src/app/api/automacoes/[id]/route')
  arquivarRoute = await import('../src/app/api/automacoes/[id]/arquivar/route')
  catalogoRoute = await import('../src/app/api/automacoes/catalogo/route')
  httpLib = await import('../src/lib/automations/http')
})

after(() => {
  globalThis.fetch = originalFetch
})


const STEP_A = '11111111-1111-4111-8111-111111111111'
const STEP_B = '22222222-2222-4222-8222-222222222222'
const STEP_C = '33333333-3333-4333-8333-333333333333'

function jsonRequest(url: string, method: string, body: unknown, contentType = 'application/json'): Request {
  return new Request(url, {
    method,
    headers: { 'content-type': contentType },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function idContext(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) }
}

// =============================================================================
// PARTE 1: CONTRATOS DE ROTA, PAPEL, VALIDAÇÃO HTTP E ISOLAMENTO (SEM BANCO)
// =============================================================================

describe('rotas /api/automacoes — contratos sem banco real', () => {
  beforeEach(() => {
    activeDb = null
    authHandler = async () => ({
      company: { id: 1, name: 'Empresa A', slug: 'empresa-a' },
      user: { id: 'user-admin-a', displayName: 'Admin A', primaryEmail: 'admin-a@exemplo.com' },
      role: 'admin',
      memberId: 1,
    })
    metaTemplatesHandler = async () => []
  })

  test('requireCompanyRole lançando ForbiddenError devolve 403 e Cache-Control: no-store em todas as rotas', async () => {
    authHandler = async minimum => {
      assert.equal(minimum, 'admin')
      throw new MockForbiddenError()
    }

    const responses = await Promise.all([
      automacoesRoute.GET(new Request('http://localhost/api/automacoes')),
      automacoesRoute.POST(
        jsonRequest('http://localhost/api/automacoes', 'POST', {
          nome: 'Teste',
          gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        }),
      ),
      automacaoByIdRoute.GET(new Request('http://localhost/api/automacoes/1'), idContext('1')),
      automacaoByIdRoute.PUT(
        jsonRequest('http://localhost/api/automacoes/1', 'PUT', {}),
        idContext('1'),
      ),
      arquivarRoute.POST(
        jsonRequest('http://localhost/api/automacoes/1/arquivar', 'POST', {}),
        idContext('1'),
      ),
      catalogoRoute.GET(),
    ])

    for (const res of responses) {
      assert.equal(res.status, 403)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      const data = await res.json()
      assert.equal(data.error, 'Apenas administradores da empresa configuram automações.')
    }
  })

  test('requireCompanyRole lançando AuthError ou NEXT_REDIRECT devolve 401 em todas as rotas', async () => {
    for (const errorFactory of [
      () => new MockAuthError(),
      () => Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/handler/sign-in;307;' }),
    ]) {
      authHandler = async () => {
        throw errorFactory()
      }

      const responses = await Promise.all([
        automacoesRoute.GET(new Request('http://localhost/api/automacoes')),
        automacoesRoute.POST(jsonRequest('http://localhost/api/automacoes', 'POST', {})),
        automacaoByIdRoute.GET(new Request('http://localhost/api/automacoes/1'), idContext('1')),
        automacaoByIdRoute.PUT(jsonRequest('http://localhost/api/automacoes/1', 'PUT', {}), idContext('1')),
        arquivarRoute.POST(jsonRequest('http://localhost/api/automacoes/1/arquivar', 'POST', {}), idContext('1')),
        catalogoRoute.GET(),
      ])

      for (const res of responses) {
        assert.equal(res.status, 401)
        assert.equal(res.headers.get('cache-control'), 'no-store')
        const data = await res.json()
        assert.equal(data.error, 'Não autenticado.')
      }
    }
  })

  test('content-type text/plain devolve 415 "Envie JSON." em POST criar, PUT salvar e POST arquivar', async () => {
    const responses = await Promise.all([
      automacoesRoute.POST(
        jsonRequest('http://localhost/api/automacoes', 'POST', '{"nome":"A"}', 'text/plain'),
      ),
      automacaoByIdRoute.PUT(
        jsonRequest('http://localhost/api/automacoes/1', 'PUT', '{}', 'text/plain'),
        idContext('1'),
      ),
      arquivarRoute.POST(
        jsonRequest('http://localhost/api/automacoes/1/arquivar', 'POST', '{}', 'text/plain'),
        idContext('1'),
      ),
    ])

    for (const res of responses) {
      assert.equal(res.status, 415)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      const data = await res.json()
      assert.equal(data.error, 'Envie JSON.')
    }
  })

  test('corpo com campo extra devolve 400 com campos do Zod (.strict)', async () => {
    const resCreate = await automacoesRoute.POST(
      jsonRequest('http://localhost/api/automacoes', 'POST', {
        nome: 'Boleto Hotmart',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        companyId: 999,
      }),
    )
    assert.equal(resCreate.status, 400)
    assert.equal(resCreate.headers.get('cache-control'), 'no-store')
    const createBody = await resCreate.json()
    assert.equal(createBody.error, 'Dados inválidos.')
    assert.ok(typeof createBody.campos === 'object')

    const resArchive = await arquivarRoute.POST(
      jsonRequest('http://localhost/api/automacoes/1/arquivar', 'POST', { forcar: true }),
      idContext('1'),
    )
    assert.equal(resArchive.status, 400)
  })

  test('id inválido na URL devolve 404 NAO_ENCONTRADA antes de tocar o banco', async () => {
    for (const invalidId of ['abc', '0', '-5', '1.5', '9999999999999']) {
      const resGet = await automacaoByIdRoute.GET(
        new Request(`http://localhost/api/automacoes/${invalidId}`),
        idContext(invalidId),
      )
      assert.equal(resGet.status, 404)
      const data = await resGet.json()
      assert.equal(data.codigo, 'NAO_ENCONTRADA')
    }
  })

  test('automationErrorResponse esconde detalhes internos em erro 500', async () => {
    const res = httpLib.automationErrorResponse(new Error('detalhe interno sensível'), 'teste')
    assert.equal(res.status, 500)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const data = await res.json()
    assert.equal(data.error, 'Não foi possível concluir. Tente de novo.')
  })

  test('contrato estático de isolamento de tenant e ausência de escrita em tabelas legadas', () => {
    const routeFiles = [
      '../src/app/api/automacoes/route.ts',
      '../src/app/api/automacoes/[id]/route.ts',
      '../src/app/api/automacoes/[id]/arquivar/route.ts',
      '../src/app/api/automacoes/catalogo/route.ts',
    ]

    for (const relativePath of routeFiles) {
      const source = fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8')
      assert.match(source, /export const dynamic = 'force-dynamic'/, relativePath)
      assert.match(source, /requireCompanyRole\('admin'\)/, relativePath)
      assert.doesNotMatch(
        source,
        /(?:body|json|searchParams|params)[^\n]*(?:companyId|company_id)/,
        relativePath,
      )
    }

    const repositorySource = fs.readFileSync(
      new URL('../src/lib/automations/repository.ts', import.meta.url),
      'utf8',
    )
    assert.match(repositorySource, /import 'server-only'/)
    assert.doesNotMatch(repositorySource, /insert\(\s*messageJobs\s*\)|message_jobs/)
    assert.doesNotMatch(repositorySource, /insert\(\s*recoveryLeads\s*\)|update\(\s*recoveryLeads\s*\)/)
    assert.doesNotMatch(repositorySource, /insert\(\s*recoverySequences\s*\)|update\(\s*recoverySequences\s*\)/)
    assert.doesNotMatch(repositorySource, /insert\(\s*settings\s*\)|update\(\s*settings\s*\)/)
    assert.equal(fetchCallCount, 0)
  })
})

// =============================================================================
// PARTE 2: TESTES DE INTEGRAÇÃO COM PGLITE (seção 4.4)
// =============================================================================
// TODO(PGlite): confirmar a assinatura exata exportada por scripts/sac-test-pglite.ts
// no repositório real (não estava em ref/) e remover o fallback de skip quando
// a função estiver conectada. Também verificar se o ambiente roda Node 24 ou se
// o PGlite funciona normalmente no Node 22.22 do servidor (observação da seção 4.4).

interface PgliteHarness {
  db: Record<string, unknown>
  execSql: (sqlText: string) => Promise<void>
  queryRows: <T = Record<string, unknown>>(sqlText: string) => Promise<T[]>
  close: () => Promise<void>
}

const BASE_TEST_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS companies (
    id SERIAL PRIMARY KEY,
    stack_auth_user_id TEXT UNIQUE,
    name TEXT NOT NULL,
    slug TEXT UNIQUE NOT NULL,
    plan TEXT DEFAULT 'free',
    invite_token TEXT UNIQUE,
    agent_display_name TEXT,
    agent_display_name_manual BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS settings (
    id SERIAL PRIMARY KEY,
    company_id INTEGER NOT NULL UNIQUE REFERENCES companies(id) ON DELETE CASCADE,
    whatsapp_provider TEXT DEFAULT 'meta',
    meta_waba_id TEXT,
    meta_access_token TEXT,
    updated_at TIMESTAMP DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS recovery_leads (
    id SERIAL PRIMARY KEY,
    company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    platform TEXT,
    event_type TEXT NOT NULL,
    phone TEXT NOT NULL,
    name TEXT,
    email TEXT,
    product_id TEXT,
    product_name TEXT,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS recovery_sequences (
    id SERIAL PRIMARY KEY,
    company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    is_active BOOLEAN DEFAULT FALSE,
    name TEXT NOT NULL,
    product_filter TEXT,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS sequence_messages (
    id SERIAL PRIMARY KEY,
    sequence_id INTEGER REFERENCES recovery_sequences(id) ON DELETE CASCADE,
    "order" INTEGER NOT NULL,
    delay_minutes INTEGER DEFAULT 0,
    message_type TEXT DEFAULT 'text',
    content TEXT,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS message_jobs (
    id SERIAL PRIMARY KEY,
    lead_id INTEGER REFERENCES recovery_leads(id) ON DELETE CASCADE,
    message_id INTEGER REFERENCES sequence_messages(id) ON DELETE SET NULL,
    scheduled_for TIMESTAMP NOT NULL,
    status TEXT DEFAULT 'pending',
    created_at TIMESTAMP DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS sac_audit_events (
    id SERIAL PRIMARY KEY,
    company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    lead_id INTEGER REFERENCES recovery_leads(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    actor_type TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT,
    reference_type TEXT,
    reference_id TEXT,
    payload JSONB,
    occurred_at TIMESTAMP DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS checkout_products (
    id SERIAL PRIMARY KEY,
    company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    external_id TEXT NOT NULL,
    name TEXT,
    variables JSONB NOT NULL DEFAULT '{}'::jsonb,
    first_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (company_id, platform, external_id)
  );
`

// CORREÇÃO DO HARNESS: o helper real exporta createSacTestDatabase(tables), não
// createSacTestPglite/createPgliteTestDb/createTestDb. Com tables = [] ele devolve
// só { pg, db, close }; as tabelas vêm do SQL real (0051) e do BASE_TEST_TABLES_SQL,
// então a FK composta e os CHECKs existem de verdade (o helper por si só não cria FK nem CHECK).
async function tryCreatePgliteHarness(): Promise<PgliteHarness | null> {
  const helper = await import('./sac-test-pglite')
  const inst = await helper.createSacTestDatabase([])
  const pg = inst.pg as { exec: (s: string) => Promise<unknown>; query: (s: string) => Promise<{ rows: unknown[] }> }
  const migration0051 = fs.readFileSync(new URL('../drizzle/0051_automation_rules.sql', import.meta.url), 'utf8')
  const migration0054 = fs.readFileSync(new URL('../drizzle/0054_automation_verify_step.sql', import.meta.url), 'utf8')
  const migration0055 = fs.readFileSync(new URL('../drizzle/0055_automation_graph.sql', import.meta.url), 'utf8')
  await pg.exec(BASE_TEST_TABLES_SQL)
  await pg.exec(migration0051)
  // Fatia 11: em produção o ensureSchema troca os CHECKs de automation_steps (tipo 'verify' e posição até 12) logo depois da 0051.
  await pg.exec(migration0054)
  // Fatia 12: este banco de teste tem um message_jobs mínimo e não tem automation_enrollments, então só entram as partes 1 e 2 da 0055
  // (colunas do grafo em automation_rules e regra de tipo v3). As partes de message_jobs e o índice de inscrições rodam no harness do motor.
  const [grafoDaRegra] = migration0055.split('-- 3. message_jobs')
  assert.ok(grafoDaRegra.includes('flow_graph') && grafoDaRegra.includes('automation_steps_type_check_v2'))
  await pg.exec(grafoDaRegra)
  return {
    db: inst.db as unknown as Record<string, unknown>,
    execSql: async sqlText => { await pg.exec(sqlText) },
    queryRows: async <T = Record<string, unknown>>(sqlText: string) => (await pg.query(sqlText)).rows as T[],
    close: async () => { await inst.close() },
  }
}

describe('rotas /api/automacoes — integração PGlite', () => {
  let harness: PgliteHarness | null = null
  let companyAId = 0
  let companyBId = 0
  let productHotmartAId = 0
  let productKiwifyAId = 0
  let productHotmartBId = 0

  const asAdminOf = (companyId: number, slug: string) => {
    authHandler = async () => ({
      company: { id: companyId, name: `Empresa ${slug}`, slug },
      user: {
        id: `user-${slug}`,
        displayName: `Admin ${slug}`,
        primaryEmail: `admin-${slug}@exemplo.com`,
      },
      role: 'admin',
      memberId: companyId,
    })
  }

  before(async () => {
    harness = await tryCreatePgliteHarness()
    if (!harness) return

    activeDb = harness.db
    await harness.execSql(`
      INSERT INTO companies (name, slug) VALUES ('Empresa A', 'empresa-a'), ('Empresa B', 'empresa-b');
    `)
    const companiesRows = await harness.queryRows<{ id: number; slug: string }>(
      `SELECT id, slug FROM companies ORDER BY id ASC`,
    )
    companyAId = companiesRows.find(c => c.slug === 'empresa-a')!.id
    companyBId = companiesRows.find(c => c.slug === 'empresa-b')!.id

    await harness.execSql(`
      INSERT INTO settings (company_id, whatsapp_provider, meta_waba_id, meta_access_token)
      VALUES
        (${companyAId}, 'meta', 'waba-a', 'EAAG_SEGREDO_META_NAO_VAZAR'),
        (${companyBId}, 'uazapi', NULL, NULL);

      INSERT INTO checkout_products (company_id, platform, external_id, name, variables)
      VALUES
        (${companyAId}, 'hotmart', 'hot-1', 'Curso X', '{"link_grupo":"https://exemplo.com/x"}'::jsonb),
        (${companyAId}, 'kiwify', 'kiw-1', 'Mentoria Kiwify', '{}'::jsonb),
        (${companyBId}, 'hotmart', 'hot-b', 'Produto da B', '{}'::jsonb);

      INSERT INTO recovery_sequences (company_id, event_type, is_active, name, product_filter)
      VALUES (${companyAId}, 'boleto', true, 'Boleto legado', 'Curso X');

      INSERT INTO sequence_messages (sequence_id, "order", delay_minutes, content, is_active)
      SELECT id, 1, 30, 'Mensagem antiga 1', true FROM recovery_sequences WHERE company_id = ${companyAId};
    `)

    const productsRows = await harness.queryRows<{ id: number; external_id: string }>(
      `SELECT id, external_id FROM checkout_products ORDER BY id ASC`,
    )
    productHotmartAId = productsRows.find(p => p.external_id === 'hot-1')!.id
    productKiwifyAId = productsRows.find(p => p.external_id === 'kiw-1')!.id
    productHotmartBId = productsRows.find(p => p.external_id === 'hot-b')!.id
  })

  after(async () => {
    activeDb = null
    if (harness) await harness.close()
  })

  beforeEach(() => {
    if (harness) activeDb = harness.db
    asAdminOf(companyAId, 'empresa-a')
    metaTemplatesHandler = async () => [
      {
        name: 'boleto_lembrete',
        language: 'pt_BR',
        category: 'UTILITY',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Olá {{1}}, seu boleto: {{2}}' }],
      },
    ]
  })

  test('criar nasce rascunho com 1 etapa (30 min para boleto e 0 min sem parar ao pagar para compra_aprovada)', async t => {
    if (!harness) {
      t.skip('PGlite indisponível: conecte scripts/sac-test-pglite.ts')
      return
    }

    const resBoleto = await automacoesRoute.POST(
      jsonRequest('http://localhost/api/automacoes', 'POST', {
        nome: 'Boleto Hotmart',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productHotmartAId] },
      }),
    )
    assert.equal(resBoleto.status, 201)
    assert.equal(resBoleto.headers.get('cache-control'), 'no-store')
    const createdBoleto = await resBoleto.json()
    assert.equal(createdBoleto.revisao, 1)

    const resDetail = await automacaoByIdRoute.GET(
      new Request(`http://localhost/api/automacoes/${createdBoleto.id}`),
      idContext(String(createdBoleto.id)),
    )
    assert.equal(resDetail.status, 200)
    const detail = await resDetail.json()
    assert.equal(detail.automacao.status, 'rascunho')
    assert.equal(detail.somenteLeitura, false)
    // Fatia 11: nada escondido. "Parar quando a pessoa pagar" nasce desligada; quem confere é o bloco Verificar compra.
    assert.equal(detail.automacao.regras.pararQuando.pagamento, false)
    assert.equal(detail.automacao.etapas.length, 2)
    assert.equal(detail.automacao.etapas[0].tipo, 'verificar_compra')
    assert.equal(detail.automacao.etapas[0].esperarMinutos, 30)
    assert.equal(detail.automacao.etapas[1].esperarMinutos, 0)
    assert.equal(detail.automacao.etapas[1].tipo, 'modelo')
    assert.equal(detail.automacao.etapas[1].modelo, null)

    const resAprovada = await automacoesRoute.POST(
      jsonRequest('http://localhost/api/automacoes', 'POST', {
        nome: 'Boas-vindas compra aprovada',
        gatilho: { plataforma: 'hotmart', evento: 'compra_aprovada', produtoIds: [] },
      }),
    )
    assert.equal(resAprovada.status, 201)
    const createdAprovada = await resAprovada.json()
    const detailAprovada = await (
      await automacaoByIdRoute.GET(
        new Request(`http://localhost/api/automacoes/${createdAprovada.id}`),
        idContext(String(createdAprovada.id)),
      )
    ).json()
    assert.equal(detailAprovada.automacao.regras.pararQuando.pagamento, false)
    assert.equal(detailAprovada.automacao.etapas[0].esperarMinutos, 0)
  })

  test('salvar grava delay acumulado, sobe revisao e reordena 3 etapas na instrução SQL única', async t => {
    if (!harness) {
      t.skip('PGlite indisponível: conecte scripts/sac-test-pglite.ts')
      return
    }

    const { id } = await (
      await automacoesRoute.POST(
        jsonRequest('http://localhost/api/automacoes', 'POST', {
          nome: 'Fluxo 3 etapas',
          gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productHotmartAId] },
        }),
      )
    ).json()

    const save1 = await automacaoByIdRoute.PUT(
      jsonRequest(`http://localhost/api/automacoes/${id}`, 'PUT', {
        revisao: 1,
        nome: 'Fluxo 3 etapas v2',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productHotmartAId] },
        regras: {
          janela: { dias: [1, 2, 3, 4, 5, 6], inicio: '08:00', fim: '21:00' },
          pararQuando: { pagamento: true, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
        etapas: [
          {
            chave: STEP_A,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'modelo',
            modelo: {
              nome: 'boleto_lembrete',
              idioma: 'pt_BR',
              variaveis: { '1': '{primeiro_nome}', '2': '{boleto_url}' },
            },
          },
          { chave: STEP_B, esperarMinutos: 1440, ativo: true, tipo: 'texto', texto: 'Lembrete 2' },
          { chave: STEP_C, esperarMinutos: 2880, ativo: true, tipo: 'texto', texto: 'Lembrete 3' },
        ],
      }),
      idContext(String(id)),
    )
    assert.equal(save1.status, 200)
    const body1 = await save1.json()
    assert.equal(body1.automacao.revisao, 2)
    assert.deepEqual(
      body1.automacao.etapas.map((e: { minutosDesdeEvento: number }) => e.minutosDesdeEvento),
      [30, 1470, 4350],
    )

    // Reordena [A, B, C] -> [C, A, B] e salva novamente com revisao 2
    const save2 = await automacaoByIdRoute.PUT(
      jsonRequest(`http://localhost/api/automacoes/${id}`, 'PUT', {
        revisao: 2,
        nome: 'Fluxo 3 etapas reordenado',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productHotmartAId] },
        regras: {
          janela: null,
          pararQuando: { pagamento: true, reembolso: true, resposta: false },
          maxPor24h: 3,
        },
        etapas: [
          { chave: STEP_C, esperarMinutos: 60, ativo: true, tipo: 'texto', texto: 'Agora primeira' },
          {
            chave: STEP_A,
            esperarMinutos: 120,
            ativo: true,
            tipo: 'modelo',
            modelo: {
              nome: 'boleto_lembrete',
              idioma: 'pt_BR',
              variaveis: { '1': '{primeiro_nome}', '2': '{boleto_url}' },
            },
          },
          { chave: STEP_B, esperarMinutos: 1440, ativo: true, tipo: 'texto', texto: 'Agora última' },
        ],
      }),
      idContext(String(id)),
    )
    assert.equal(save2.status, 200)
    const body2 = await save2.json()
    assert.equal(body2.automacao.revisao, 3)
    assert.deepEqual(
      body2.automacao.etapas.map((e: { chave: string }) => e.chave),
      [STEP_C, STEP_A, STEP_B],
    )

    const dbSteps = await harness.queryRows<{ company_id: number; position: number; delay_minutes: number }>(
      `SELECT company_id, position, delay_minutes FROM automation_steps WHERE rule_id = ${id} ORDER BY position ASC`,
    )
    assert.deepEqual(dbSteps, [
      { company_id: companyAId, position: 1, delay_minutes: 60 },
      { company_id: companyAId, position: 2, delay_minutes: 180 },
      { company_id: companyAId, position: 3, delay_minutes: 1620 },
    ])
  })

  test('concorrência de dois PUT com mesma revisao devolve um 200 e um 409 REVISAO', async t => {
    if (!harness) {
      t.skip('PGlite indisponível: conecte scripts/sac-test-pglite.ts')
      return
    }

    const { id } = await (
      await automacoesRoute.POST(
        jsonRequest('http://localhost/api/automacoes', 'POST', {
          nome: 'Teste concorrência',
          gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        }),
      )
    ).json()

    const payloadA = {
      revisao: 1,
      nome: 'Versão A',
      gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
      regras: {
        janela: null,
        pararQuando: { pagamento: true, reembolso: true, resposta: false },
        maxPor24h: 2,
      },
      etapas: [{ chave: STEP_A, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'Texto A' }],
    }
    const payloadB = {
      ...payloadA,
      nome: 'Versão B',
      etapas: [{ chave: STEP_B, esperarMinutos: 45, ativo: true, tipo: 'texto', texto: 'Texto B' }],
    }

    const [res1, res2] = await Promise.all([
      automacaoByIdRoute.PUT(jsonRequest(`http://localhost/api/automacoes/${id}`, 'PUT', payloadA), idContext(String(id))),
      automacaoByIdRoute.PUT(jsonRequest(`http://localhost/api/automacoes/${id}`, 'PUT', payloadB), idContext(String(id))),
    ])

    const statuses = [res1.status, res2.status].sort((a, b) => a - b)
    assert.deepEqual(statuses, [200, 409])

    const winnerRes = res1.status === 200 ? res1 : res2
    const loserRes = res1.status === 409 ? res1 : res2
    const winnerBody = await winnerRes.json()
    const loserBody = await loserRes.json()
    assert.equal(loserBody.codigo, 'REVISAO')

    const reloaded = await (
      await automacaoByIdRoute.GET(new Request(`http://localhost/api/automacoes/${id}`), idContext(String(id)))
    ).json()
    assert.equal(reloaded.automacao.nome, winnerBody.automacao.nome)
    assert.deepEqual(reloaded.automacao.etapas, winnerBody.automacao.etapas)
  })

  test('isolamento entre empresas (404 em GET/PUT/arquivar, 422 produto de outra empresa/plataforma, lista isolada)', async t => {
    if (!harness) {
      t.skip('PGlite indisponível: conecte scripts/sac-test-pglite.ts')
      return
    }

    const { id } = await (
      await automacoesRoute.POST(
        jsonRequest('http://localhost/api/automacoes', 'POST', {
          nome: 'Regra exclusiva A',
          gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productHotmartAId] },
        }),
      )
    ).json()

    // Produto da empresa B no gatilho da empresa A -> 422 PRODUTO_INVALIDO
    const resForeignProduct = await automacoesRoute.POST(
      jsonRequest('http://localhost/api/automacoes', 'POST', {
        nome: 'Tentativa produto B',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productHotmartBId] },
      }),
    )
    assert.equal(resForeignProduct.status, 422)
    assert.equal((await resForeignProduct.json()).codigo, 'PRODUTO_INVALIDO')

    // Produto da Kiwify numa automação Hotmart -> 422 PRODUTO_OUTRA_PLATAFORMA
    const resOtherPlatform = await automacoesRoute.POST(
      jsonRequest('http://localhost/api/automacoes', 'POST', {
        nome: 'Plataforma errada',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productKiwifyAId] },
      }),
    )
    assert.equal(resOtherPlatform.status, 422)
    assert.equal((await resOtherPlatform.json()).codigo, 'PRODUTO_OUTRA_PLATAFORMA')

    // Troca para sessão da empresa B: GET/PUT/arquivar na regra de A respondem 404
    asAdminOf(companyBId, 'empresa-b')

    const resGetB = await automacaoByIdRoute.GET(
      new Request(`http://localhost/api/automacoes/${id}`),
      idContext(String(id)),
    )
    assert.equal(resGetB.status, 404)
    assert.equal((await resGetB.json()).codigo, 'NAO_ENCONTRADA')

    const resPutB = await automacaoByIdRoute.PUT(
      jsonRequest(`http://localhost/api/automacoes/${id}`, 'PUT', {
        revisao: 1,
        nome: 'Invasão',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        regras: {
          janela: null,
          pararQuando: { pagamento: true, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
        etapas: [],
      }),
      idContext(String(id)),
    )
    assert.equal(resPutB.status, 404)

    const resArchiveB = await arquivarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${id}/arquivar`, 'POST', {}),
      idContext(String(id)),
    )
    assert.equal(resArchiveB.status, 404)

    const listB = await (
      await automacoesRoute.GET(new Request('http://localhost/api/automacoes'))
    ).json()
    assert.equal(listB.automacoes.some((item: { id: number }) => item.id === id), false)
  })

  test('arquivada some da lista padrão, aparece com ?arquivadas=1 e recusa PUT com 409 NAO_EDITAVEL', async t => {
    if (!harness) {
      t.skip('PGlite indisponível: conecte scripts/sac-test-pglite.ts')
      return
    }

    const { id } = await (
      await automacoesRoute.POST(
        jsonRequest('http://localhost/api/automacoes', 'POST', {
          nome: 'Para arquivar',
          gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        }),
      )
    ).json()

    const resArchive = await arquivarRoute.POST(
      jsonRequest(`http://localhost/api/automacoes/${id}/arquivar`, 'POST', {}),
      idContext(String(id)),
    )
    assert.equal(resArchive.status, 200)
    const archivedBody = await resArchive.json()
    assert.equal(archivedBody.automacao.status, 'arquivada')
    assert.equal(archivedBody.somenteLeitura, true)
    assert.ok(['ligado', 'desligado', 'excluida'].includes(archivedBody.motor.estado))

    const listPadrao = await (
      await automacoesRoute.GET(new Request('http://localhost/api/automacoes'))
    ).json()
    assert.equal(listPadrao.automacoes.some((item: { id: number }) => item.id === id), false)
    assert.equal(listPadrao.fluxosAntigos.length, 1)
    assert.equal(listPadrao.fluxosAntigos[0].href, '/boleto')
    assert.equal(listPadrao.fluxosAntigos[0].mensagens, 1)

    const listArquivadas = await (
      await automacoesRoute.GET(new Request('http://localhost/api/automacoes?arquivadas=1'))
    ).json()
    assert.equal(listArquivadas.automacoes.some((item: { id: number }) => item.id === id), true)

    const resPutArchived = await automacaoByIdRoute.PUT(
      jsonRequest(`http://localhost/api/automacoes/${id}`, 'PUT', {
        revisao: 2,
        nome: 'Tentativa editar arquivada',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        regras: {
          janela: null,
          pararQuando: { pagamento: true, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
        etapas: [],
      }),
      idContext(String(id)),
    )
    assert.equal(resPutArchived.status, 409)
    assert.equal((await resPutArchived.json()).codigo, 'NAO_EDITAVEL')
  })

  test('Meta fora do ar salva com 200, avisos ["modelos_nao_conferidos"], snapshot nulo e sem vazar token', async t => {
    if (!harness) {
      t.skip('PGlite indisponível: conecte scripts/sac-test-pglite.ts')
      return
    }

    const { id } = await (
      await automacoesRoute.POST(
        jsonRequest('http://localhost/api/automacoes', 'POST', {
          nome: 'Teste Meta fora do ar',
          gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        }),
      )
    ).json()

    metaTemplatesHandler = async () => {
      throw new Error('Falha na Graph API com token EAAG_SEGREDO_META_NAO_VAZAR')
    }

    const resSave = await automacaoByIdRoute.PUT(
      jsonRequest(`http://localhost/api/automacoes/${id}`, 'PUT', {
        revisao: 1,
        nome: 'Teste Meta fora do ar',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        regras: {
          janela: null,
          pararQuando: { pagamento: true, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
        etapas: [
          {
            chave: STEP_A,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'modelo',
            modelo: { nome: 'boleto_lembrete', idioma: 'pt_BR', variaveis: {} },
          },
        ],
      }),
      idContext(String(id)),
    )
    assert.equal(resSave.status, 200)
    const body = await resSave.json()
    assert.deepEqual(body.avisos, ['modelos_nao_conferidos'])
    assert.equal(body.automacao.etapas[0].modeloConferido, null)
    assert.equal(JSON.stringify(body).includes('EAAG_SEGREDO_META_NAO_VAZAR'), false)

    // Meta no ar, mas sem o modelo escolhido -> snapshot NAO_ENCONTRADO e erro MODELO_NAO_APROVADO
    metaTemplatesHandler = async () => []
    const resNotFoundModel = await automacaoByIdRoute.PUT(
      jsonRequest(`http://localhost/api/automacoes/${id}`, 'PUT', {
        revisao: body.automacao.revisao,
        nome: 'Teste modelo ausente na Meta',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        regras: {
          janela: null,
          pararQuando: { pagamento: true, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
        etapas: [
          {
            chave: STEP_A,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'modelo',
            modelo: { nome: 'modelo_que_nao_existe', idioma: 'pt_BR', variaveis: {} },
          },
        ],
      }),
      idContext(String(id)),
    )
    assert.equal(resNotFoundModel.status, 200)
    const bodyNotFound = await resNotFoundModel.json()
    assert.deepEqual(bodyNotFound.avisos, [])
    assert.equal(bodyNotFound.automacao.etapas[0].modeloConferido?.status, 'NAO_ENCONTRADO')
    assert.ok(
      bodyNotFound.problemas.some(
        (p: { codigo: string }) => p.codigo === 'MODELO_NAO_APROVADO',
      ),
    )
  })

  test('catalogo retorna constantes, produtos só da empresa, provedor e sem segredos', async t => {
    if (!harness) {
      t.skip('PGlite indisponível: conecte scripts/sac-test-pglite.ts')
      return
    }

    const res = await catalogoRoute.GET()
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const catalog = await res.json()
    assert.equal(catalog.plataformas.length, 5)
    assert.equal(catalog.gatilhos.length, 6)
    assert.equal(catalog.variaveisLead.length, 19)
    assert.equal(catalog.whatsappProvider, 'meta')
    assert.equal(catalog.metaConfigurada, true)
    assert.equal(catalog.produtos.some((p: { id: number }) => p.id === productHotmartBId), false)
    assert.equal(JSON.stringify(catalog).includes('EAAG_SEGREDO_META_NAO_VAZAR'), false)
  })

  test('nada envia (0 linhas em message_jobs, 0 fetch) e auditoria sem dados de lead', async t => {
    if (!harness) {
      t.skip('PGlite indisponível: conecte scripts/sac-test-pglite.ts')
      return
    }

    const [{ total }] = await harness.queryRows<{ total: number }>(
      `SELECT count(*)::int AS total FROM message_jobs`,
    )
    assert.equal(total, 0)
    assert.equal(fetchCallCount, 0)

    const auditRows = await harness.queryRows<{
      type: string
      lead_id: number | null
      actor_type: string
      reference_type: string
      payload: Record<string, unknown> | null
    }>(
      `SELECT type, lead_id, actor_type, reference_type, payload FROM sac_audit_events WHERE company_id = ${companyAId}`,
    )

    const types = new Set(auditRows.map(row => row.type))
    assert.ok(types.has('automation_created'))
    assert.ok(types.has('automation_saved'))
    assert.ok(types.has('automation_archived'))

    for (const row of auditRows) {
      assert.equal(row.lead_id, null)
      assert.equal(row.actor_type, 'human')
      assert.equal(row.reference_type, 'automation_rule')
      const serialized = JSON.stringify(row.payload ?? {})
      assert.doesNotMatch(serialized, /phone|telefone|email|cpf|name/i)
    }
  })
})
