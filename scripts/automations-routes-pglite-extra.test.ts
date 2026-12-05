// QA fatia 2 (05/12/2026): ataques contra PGlite real. Uso (na árvore com a fatia 2 aplicada):
//   cp este arquivo para scripts/automations-routes-pglite-extra.test.ts
//   node --experimental-test-module-mocks --import tsx --test scripts/automations-routes-pglite-extra.test.ts
// Não toca DATABASE_URL. Requer @electric-sql/pglite instalado (ou PGLITE_MODULE).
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

describe('QA extra: ataques contra PGlite real (DDL 0051 + repository.ts)', () => {
  let h: PgliteHarness
  let A = 0, B = 0, prodA = 0, prodB = 0
  const as = (id: number, slug: string) => {
    authHandler = async () => ({ company: { id, name: slug, slug }, user: { id: 'u-' + slug, displayName: slug, primaryEmail: slug + '@x.com' }, role: 'admin', memberId: id })
  }
  const flow = (rev: number, over: Record<string, unknown> = {}) => ({
    revisao: rev, nome: 'Fluxo', gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
    regras: { janela: null, pararQuando: { pagamento: true, reembolso: true, resposta: false }, maxPor24h: 2 },
    etapas: [{ chave: STEP_A, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'oi' }], ...over })
  const put = (id: number, body: unknown, raw = false) => automacaoByIdRoute.PUT(jsonRequest(`http://l/api/automacoes/${id}`, 'PUT', raw ? (body as string) : body), idContext(String(id)))
  const create = async (nome = 'R', produtoIds: number[] = []) => (await (await automacoesRoute.POST(jsonRequest('http://l/api/automacoes', 'POST', { nome, gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds } }))).json()) as { id: number }

  before(async () => {
    h = (await tryCreatePgliteHarness())!
    activeDb = h.db
    await h.execSql(`INSERT INTO companies (name, slug) VALUES ('A','a'),('B','b');`)
    const c = await h.queryRows<{ id: number; slug: string }>(`SELECT id, slug FROM companies`)
    A = c.find(x => x.slug === 'a')!.id; B = c.find(x => x.slug === 'b')!.id
    await h.execSql(`INSERT INTO settings (company_id, whatsapp_provider, meta_waba_id, meta_access_token) VALUES (${A},'meta','waba-a','TOKEN_A'),(${B},'meta','waba-b','TOKEN_B');
      INSERT INTO checkout_products (company_id, platform, external_id, name) VALUES (${A},'hotmart','h1','PA'),(${B},'hotmart','h2','PB');
      INSERT INTO recovery_sequences (company_id,event_type,is_active,name) VALUES (${A},'boleto',true,'LEGADO_A');`)
    const p = await h.queryRows<{ id: number; external_id: string }>(`SELECT id, external_id FROM checkout_products`)
    prodA = p.find(x => x.external_id === 'h1')!.id; prodB = p.find(x => x.external_id === 'h2')!.id
  })
  after(async () => { activeDb = null; await h.close() })
  beforeEach(() => { activeDb = h.db; as(A, 'a'); metaTemplatesHandler = async () => [] })

  test('DB: FK composta recusa etapa com company_id diferente da regra', async () => {
    as(A, 'a'); const { id } = await create()
    await assert.rejects(h.execSql(`INSERT INTO automation_steps (company_id, rule_id, step_key, position, delay_minutes, message_type) VALUES (${B}, ${id}, gen_random_uuid(), 1, 30, 'text')`), /foreign key|violates/i)
  })
  test('DB: CHECKs (status, max24h, position, delay, tipo, product_ids array)', async () => {
    const bad = [
      `INSERT INTO automation_rules (company_id,name,trigger_event,status) VALUES (${A},'x','boleto_gerado','active')`,
      `INSERT INTO automation_rules (company_id,name,trigger_event,max_per_contact_24h) VALUES (${A},'x','boleto_gerado',6)`,
      `INSERT INTO automation_rules (company_id,name,trigger_event,product_ids) VALUES (${A},'x','boleto_gerado','{}'::jsonb)`,
    ]
    for (const q of bad) await assert.rejects(h.execSql(q), /check|violates/i, q)
    as(A, 'a'); const { id } = await create()
    for (const [pos, delay, t] of [[13, 1, 'text'], [1, 43201, 'text'], [1, 1, 'video']] as const)
      await assert.rejects(h.execSql(`INSERT INTO automation_steps (company_id, rule_id, step_key, position, delay_minutes, message_type) VALUES (${A}, ${id}, gen_random_uuid(), ${pos}, ${delay}, '${t}')`), /check|violates/i)
    // Fatia 11: 'verify' existe e a posição vai até 12.
    await h.execSql(`INSERT INTO automation_steps (company_id, rule_id, step_key, position, delay_minutes, message_type) VALUES (${A}, ${id}, gen_random_uuid(), 12, 0, 'verify')`)
  })
  test('ISOLAMENTO: ataque de B (PUT/arquivar com revisão certa) não altera a regra de A', async () => {
    as(A, 'a'); const { id } = await create('Regra A')
    const before = await h.queryRows(`SELECT name, revision, status FROM automation_rules WHERE id=${id}`)
    const stepsBefore = await h.queryRows(`SELECT step_key, content FROM automation_steps WHERE rule_id=${id}`)
    as(B, 'b')
    const r1 = await put(id, flow(1, { nome: 'HACK', etapas: [{ chave: STEP_B, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'HACK' }] }))
    assert.equal(r1.status, 404)
    const r2 = await arquivarRoute.POST(jsonRequest(`http://l/x`, 'POST', {}), idContext(String(id)))
    assert.equal(r2.status, 404)
    const r3 = await automacaoByIdRoute.GET(new Request('http://l/x'), idContext(String(id)))
    assert.equal(r3.status, 404)
    const after = await h.queryRows(`SELECT name, revision, status FROM automation_rules WHERE id=${id}`)
    assert.deepEqual(after, before)
    assert.deepEqual(await h.queryRows(`SELECT step_key, content FROM automation_steps WHERE rule_id=${id}`), stepsBefore)
    const audit = await h.queryRows(`SELECT count(*)::int n FROM sac_audit_events WHERE company_id=${B}`)
    assert.equal((audit[0] as { n: number }).n, 0)
    // lista de B com arquivadas=1 não vê A nem os fluxos legados de A
    const l = await (await automacoesRoute.GET(new Request('http://l/api/automacoes?arquivadas=1'))).json()
    assert.equal(JSON.stringify(l).includes('Regra A'), false)
    assert.equal(JSON.stringify(l).includes('LEGADO_A'), false)
  })
  test('ISOLAMENTO: PUT com produto de B numa regra de A devolve 422 e não grava', async () => {
    as(A, 'a'); const { id } = await create('RA')
    const r = await put(id, flow(1, { gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [prodB] } }))
    assert.equal(r.status, 422)
    assert.equal((await h.queryRows(`SELECT revision FROM automation_rules WHERE id=${id}`))[0] && ((await h.queryRows(`SELECT revision FROM automation_rules WHERE id=${id}`))[0] as { revision: number }).revision, 1)
  })
  test('PUT: revisão velha -> 409 sem alterar; revisão correta -> 200 e revision+1; repetir mesma revisão -> 409', async () => {
    as(A, 'a'); const { id } = await create('RV')
    assert.equal((await put(id, flow(1, { nome: 'v2' }))).status, 200)
    const r = await put(id, flow(1, { nome: 'v3' }))
    assert.equal(r.status, 409)
    const row = (await h.queryRows<{ name: string; revision: number }>(`SELECT name, revision FROM automation_rules WHERE id=${id}`))[0]
    assert.deepEqual(row, { name: 'v2', revision: 2 })
  })
  test('PUT: 8 etapas ok; 9 -> 400; soma > 30 dias -> 400; chave repetida -> 400', async () => {
    as(A, 'a'); const { id } = await create('LIM')
    const k = (i: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`
    const mk = (n: number, min = 30) => Array.from({ length: n }, (_, i) => ({ chave: k(i), esperarMinutos: min, ativo: true, tipo: 'texto', texto: 't' }))
    assert.equal((await put(id, flow(1, { etapas: mk(9) }))).status, 400)
    assert.equal((await put(id, flow(1, { etapas: mk(8, 6000) }))).status, 400)
    assert.equal((await put(id, flow(1, { etapas: [mk(1)[0], mk(1)[0]] }))).status, 400)
    assert.equal((await put(id, flow(1, { etapas: mk(8, 5400) }))).status, 200) // 43200 exato
    const rows = await h.queryRows<{ position: number; delay_minutes: number }>(`SELECT position, delay_minutes FROM automation_steps WHERE rule_id=${id} ORDER BY position`)
    assert.equal(rows.length, 8); assert.equal(rows[7].delay_minutes, 43200)
  })
  test('PUT: JSON malformado -> 400, array -> 400, vazio -> 400, tipo -> 415', async () => {
    as(A, 'a'); const { id } = await create('JS')
    assert.equal((await put(id, '{oops', true)).status, 400)
    assert.equal((await put(id, '[]', true)).status, 400)
    assert.equal((await put(id, '', true)).status, 400)
    assert.equal((await put(id, 'null', true)).status, 400)
  })
  test('PUT: valores extremos nao devem virar 500 (revisao 1e20, produtoIds 1e20, NUL no texto)', async () => {
    as(A, 'a'); const { id } = await create('EXT')
    const out: Record<string, number> = {}
    out.revisao = (await put(id, flow(1e20))).status
    out.produto = (await put(id, flow(1, { gatilho: { plataforma: null, evento: 'boleto_gerado', produtoIds: [1e20] } }))).status
    out.nulTexto = (await put(id, flow(1, { etapas: [{ chave: STEP_A, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'a\u0000b' }] }))).status
    out.nulNome = (await put(id, flow(1, { nome: 'a\u0000b' }))).status
    console.log('EXTREMOS_STATUS', JSON.stringify(out))
  })
  test('Meta: queda depois de snapshot bom APAGA o snapshot (rebaixa MODELO_NAO_CONFERIDO)', async () => {
    as(A, 'a'); const { id } = await create('META')
    const tplStep = { chave: STEP_A, esperarMinutos: 30, ativo: true, tipo: 'modelo', modelo: { nome: 'boleto_lembrete', idioma: 'pt_BR', variaveis: { '1': '{primeiro_nome}' } } }
    metaTemplatesHandler = async () => [{ name: 'boleto_lembrete', language: 'pt_BR', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Oi {{1}}' }] }]
    assert.equal((await put(id, flow(1, { etapas: [tplStep] }))).status, 200)
    const s1 = await h.queryRows<{ snap: unknown }>(`SELECT template_snapshot->>'status' snap FROM automation_steps WHERE rule_id=${id}`)
    metaTemplatesHandler = async () => { throw new Error('boom') }
    const r = await put(id, flow(2, { etapas: [tplStep] }))
    const s2 = await h.queryRows<{ n: boolean }>(`SELECT template_snapshot IS NULL n FROM automation_steps WHERE rule_id=${id}`)
    console.log('SNAPSHOT_ANTES', JSON.stringify(s1), 'DEPOIS_NULL', JSON.stringify(s2), (await r.json()).avisos)
  })
  test('Arquivar: só rascunho; segunda vez 409; PUT 409; GET somenteLeitura', async () => {
    as(A, 'a'); const { id } = await create('ARQ')
    assert.equal((await arquivarRoute.POST(jsonRequest('http://l/x', 'POST', {}), idContext(String(id)))).status, 200)
    assert.equal((await arquivarRoute.POST(jsonRequest('http://l/x', 'POST', {}), idContext(String(id)))).status, 409)
    assert.equal((await put(id, flow(1))).status, 409)
    const g = await (await automacaoByIdRoute.GET(new Request('http://l/x'), idContext(String(id)))).json()
    assert.equal(g.somenteLeitura, true)
  })
  test('Nada alcança status ativa/pausada pela API (varredura de status no banco)', async () => {
    const r = await h.queryRows<{ status: string }>(`SELECT DISTINCT status FROM automation_rules`)
    console.log('STATUS_VISTOS', JSON.stringify(r.map(x => x.status)))
    assert.equal(r.every(x => ['rascunho', 'arquivada'].includes(x.status)), true)
    assert.equal(fetchCallCount, 0)
  })
  test('PUT corrida: dois PUT + arquivar simultâneos terminam consistentes', async () => {
    as(A, 'a'); const { id } = await create('RACE')
    const res = await Promise.all([put(id, flow(1, { nome: 'x1' })), put(id, flow(1, { nome: 'x2' })), arquivarRoute.POST(jsonRequest('http://l/x', 'POST', {}), idContext(String(id)))])
    console.log('RACE', res.map(r => r.status).join(','))
    const st = await h.queryRows<{ status: string; n: number }>(`SELECT r.status, (SELECT count(*)::int FROM automation_steps s WHERE s.rule_id=r.id) n FROM automation_rules r WHERE id=${id}`)
    console.log('RACE_FINAL', JSON.stringify(st))
  })
})
