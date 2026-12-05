// Testes das rotas da Fatia 12 contra PGlite real: salvar e abrir o quadro em grafo (PUT e GET /api/automacoes/[id]).
// Rodar: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/automations-fatia12-routes.test.ts
// Não toca DATABASE_URL. O banco de teste tem message_jobs mínimo: o motor e o histórico do grafo são provados em automations-fatia12-engine.test.ts.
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


const W_A = '66666666-6666-4666-8666-666666666666'
const Q_A = '77777777-7777-4777-8777-777777777777'
const lig = (de: string, saida: string, para: string) => ({ id: `${de}:${saida}`, de, saida, para })
const caixa = (chave: string, tipo: string, extra: Record<string, unknown> = {}) => ({ chave, tipo, x: 100, y: 200, ...extra })

describe('Fatia 12: rotas com o quadro em grafo (PGlite real)', () => {
  let h: PgliteHarness
  let A = 0
  let B = 0
  const as = (id: number, slug: string) => {
    authHandler = async () => ({ company: { id, name: slug, slug }, user: { id: 'u-' + slug, displayName: slug, primaryEmail: slug + '@x.com' }, role: 'admin', memberId: id })
  }
  const base = (rev: number, etapas: unknown[], grafo: unknown) => ({
    revisao: rev, nome: 'Boleto', gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
    regras: { janela: null, pararQuando: { pagamento: false, reembolso: true, resposta: false }, maxPor24h: 2 },
    etapas, grafo,
  })
  const texto = (chave: string, t = 'oi {primeiro_nome}') => ({ chave, esperarMinutos: 0, ativo: true, tipo: 'texto', texto: t })
  const put = (id: number, body: unknown) => automacaoByIdRoute.PUT(jsonRequest(`http://l/api/automacoes/${id}`, 'PUT', body), idContext(String(id)))
  const get = async (id: number) => (await automacaoByIdRoute.GET(new Request('http://l/x'), idContext(String(id)))).json() as Promise<Record<string, any>>
  const create = async (nome = 'R') => (await (await automacoesRoute.POST(jsonRequest('http://l/api/automacoes', 'POST', { nome, gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] } }))).json()) as { id: number }

  const fila = () => ({
    v: 2,
    nos: [caixa('gatilho', 'gatilho', { x: 40, y: 40 }), caixa(W_A, 'espera', { minutos: 30, unidade: 'min', x: 40, y: 230 }), caixa(STEP_A, 'mensagem', { x: 40, y: 420 })],
    arestas: [lig('gatilho', 'saida', W_A), lig(W_A, 'saida', STEP_A)],
  })
  const comPergunta = () => ({
    v: 2,
    nos: [
      caixa('gatilho', 'gatilho', { x: 40, y: 40 }),
      caixa(STEP_A, 'mensagem', { x: 40, y: 230 }),
      caixa(W_A, 'espera', { minutos: 1440, unidade: 'd', x: 40, y: 420 }),
      caixa(Q_A, 'condicao', { condicao: { tipo: 'respondeu', tag: null }, x: 40, y: 610 }),
      caixa(STEP_B, 'mensagem', { x: 400, y: 800 }),
    ],
    arestas: [lig('gatilho', 'saida', STEP_A), lig(STEP_A, 'saida', W_A), lig(W_A, 'saida', Q_A), lig(Q_A, 'nao', STEP_B)],
  })

  before(async () => {
    h = (await tryCreatePgliteHarness())!
    activeDb = h.db
    await h.execSql(`INSERT INTO companies (name, slug) VALUES ('A','a'),('B','b');`)
    const c = await h.queryRows<{ id: number; slug: string }>(`SELECT id, slug FROM companies`)
    A = c.find(x => x.slug === 'a')!.id
    B = c.find(x => x.slug === 'b')!.id
    await h.execSql(`INSERT INTO settings (company_id, whatsapp_provider) VALUES (${A},'uazapi'),(${B},'uazapi');`)
  })
  after(async () => { activeDb = null; await h.close() })
  beforeEach(() => { activeDb = h.db; as(A, 'a') })

  test('F12-R1: salvar uma FILA no quadro grava a versão 1 (motor de sempre) com as esperas nas etapas e guarda as posições', async () => {
    const { id } = await create('Fila')
    const r = await put(id, base(1, [texto(STEP_A)], fila()))
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()))
    const regra = (await h.queryRows<{ v: number; g: any }>(`SELECT flow_schema_version v, flow_graph g FROM automation_rules WHERE id=${id}`))[0]
    assert.equal(regra.v, 1)
    assert.equal(regra.g.nos.find((n: any) => n.chave === STEP_A).y, 420)
    const passos = await h.queryRows<{ delay_minutes: number; message_type: string }>(`SELECT delay_minutes, message_type FROM automation_steps WHERE rule_id=${id} ORDER BY position`)
    assert.deepEqual(passos, [{ delay_minutes: 30, message_type: 'text' }])
    const aberto = await get(id)
    assert.equal(aberto.grafo.nos.find((n: any) => n.chave === STEP_A).y, 420)
    assert.equal(aberto.automacao.etapas.length, 1)
  })

  test('F12-R2: salvar com PERGUNTA grava a versão 2, a pergunta vira uma linha condition e a tela não a vê como etapa de mensagem', async () => {
    const { id } = await create('Pergunta')
    const r = await put(id, base(1, [texto(STEP_A), texto(STEP_B, 'segunda')], comPergunta()))
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()))
    const regra = (await h.queryRows<{ v: number }>(`SELECT flow_schema_version v FROM automation_rules WHERE id=${id}`))[0]
    assert.equal(regra.v, 2)
    const linhas = await h.queryRows<{ step_key: string; position: number; delay_minutes: number; message_type: string; content: string }>(
      `SELECT step_key, position, delay_minutes, message_type, content FROM automation_steps WHERE rule_id=${id} ORDER BY position`,
    )
    assert.deepEqual(linhas.map(l => [l.message_type, l.position, l.delay_minutes]), [['text', 1, 0], ['text', 2, 1440], ['condition', 3, 1440]])
    assert.deepEqual(JSON.parse(linhas[2].content), { tipo: 'respondeu', tag: null })
    const aberto = await get(id)
    assert.equal(aberto.automacao.etapas.length, 2, 'a pergunta não aparece como mensagem')
    assert.equal(aberto.grafo.nos.length, 5)
  })

  test('F12-R3: quadro inválido (ciclo, bloco sem conteúdo, tipo trocado) devolve 400 e não muda NADA (revisão, linhas e quadro)', async () => {
    const { id } = await create('Invalido')
    assert.equal((await put(id, base(1, [texto(STEP_A)], fila()))).status, 200)
    const antes = await h.queryRows(`SELECT revision, flow_schema_version, flow_graph FROM automation_rules WHERE id=${id}`)
    const passosAntes = await h.queryRows(`SELECT step_key, content, delay_minutes FROM automation_steps WHERE rule_id=${id}`)
    const ciclo = comPergunta(); ciclo.arestas.push(lig(STEP_B, 'saida', STEP_A))
    const r1 = await put(id, base(2, [texto(STEP_A), texto(STEP_B)], ciclo))
    assert.equal(r1.status, 400)
    assert.equal((await r1.json()).codigo, 'GRAFO_INVALIDO')
    assert.equal((await put(id, base(2, [texto(STEP_A)], comPergunta()))).status, 400, 'falta o conteúdo da mensagem B')
    assert.equal((await put(id, base(2, [{ chave: STEP_A, esperarMinutos: 0, ativo: true, tipo: 'verificar_compra' }], fila()))).status, 400, 'tipo trocado')
    assert.deepEqual(await h.queryRows(`SELECT revision, flow_schema_version, flow_graph FROM automation_rules WHERE id=${id}`), antes)
    assert.deepEqual(await h.queryRows(`SELECT step_key, content, delay_minutes FROM automation_steps WHERE rule_id=${id}`), passosAntes)
  })

  test('F12-R4: o corpo ANTIGO (sem quadro) continua sendo aceito e a tela abre o fluxo em coluna sem gravar nada de novo', async () => {
    const { id } = await create('Antigo')
    const corpo = base(1, [{ chave: STEP_A, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'oi' }], undefined) as Record<string, unknown>
    delete corpo.grafo
    assert.equal((await put(id, corpo)).status, 200)
    const regra = (await h.queryRows<{ v: number; g: unknown }>(`SELECT flow_schema_version v, flow_graph g FROM automation_rules WHERE id=${id}`))[0]
    assert.equal(regra.v, 1)
    assert.equal(regra.g, null)
    const aberto = await get(id)
    assert.equal(aberto.grafo.nos.length, 3, 'gatilho, espera de 30 min e a mensagem')
    assert.equal(aberto.grafo.arestas.length, 2)
  })

  test('F12-R5: revisão velha dá 409 sem tocar no quadro; outra empresa recebe 404 e não lê nem grava o quadro', async () => {
    const { id } = await create('Rev')
    assert.equal((await put(id, base(1, [texto(STEP_A), texto(STEP_B)], comPergunta()))).status, 200)
    const antes = await h.queryRows(`SELECT flow_graph FROM automation_rules WHERE id=${id}`)
    assert.equal((await put(id, base(1, [texto(STEP_A)], fila()))).status, 409)
    assert.deepEqual(await h.queryRows(`SELECT flow_graph FROM automation_rules WHERE id=${id}`), antes)
    as(B, 'b')
    assert.equal((await put(id, base(2, [texto(STEP_A)], fila()))).status, 404)
    assert.equal((await automacaoByIdRoute.GET(new Request('http://l/x'), idContext(String(id)))).status, 404)
    assert.deepEqual(await h.queryRows(`SELECT flow_graph FROM automation_rules WHERE id=${id}`), antes)
  })

  test('F12-R7: automação do quadro novo (versão 2) NÃO aceita o corpo antigo sem quadro: 409 com a mensagem certa e nada é gravado', async () => {
    const { id } = await create('QuadroNovo')
    assert.equal((await put(id, base(1, [texto(STEP_A), texto(STEP_B, 'segunda')], comPergunta()))).status, 200)
    const colunas = `SELECT revision, flow_schema_version, flow_graph FROM automation_rules WHERE id=${id}`
    const linhas = `SELECT step_key, position, content, delay_minutes, message_type FROM automation_steps WHERE rule_id=${id} ORDER BY position`
    const antes = await h.queryRows(colunas)
    const linhasAntes = await h.queryRows(linhas)
    assert.equal((antes[0] as { flow_schema_version: number }).flow_schema_version, 2)
    const corpo = base(2, [texto(STEP_A)], undefined) as Record<string, unknown>
    delete corpo.grafo
    const r = await put(id, corpo)
    assert.equal(r.status, 409)
    const erro = (await r.json()) as { mensagem?: string; error?: string }
    assert.equal(erro.mensagem ?? erro.error, 'Esta automação foi montada no quadro novo. Recarregue a página para editar.')
    assert.deepEqual(await h.queryRows(colunas), antes, 'a versão 2 e o quadro continuam como estavam (não rebaixa para fila)')
    assert.deepEqual(await h.queryRows(linhas), linhasAntes, 'as linhas, inclusive a pergunta, continuam')
    // com o quadro junto o salvamento segue normal
    assert.equal((await put(id, base(2, [texto(STEP_A), texto(STEP_B, 'segunda')], comPergunta()))).status, 200)
  })

  test('F12-R8: fila antiga com etapa desligada (ativo: false) abre e salva SEM mexer em nada (200, continua versão 1); o corpo com a etapa sem bloco é recusado', async () => {
    const { id } = await create('FilaComDesligada')
    const antigo = base(1, [texto(STEP_A), { ...texto(STEP_B, 'desligada'), ativo: false }], undefined) as Record<string, unknown>
    delete antigo.grafo
    const gravou = await put(id, antigo)
    assert.equal(gravou.status, 200, JSON.stringify(await gravou.clone().json()))
    const aberto = await get(id)
    assert.equal(aberto.automacao.etapas.length, 2)
    assert.equal(aberto.automacao.etapas[1].ativo, false)
    const naTela = aberto.grafo.nos.filter((n: any) => n.tipo === 'mensagem')
    assert.equal(naTela.length, 1, 'a etapa desligada não tem bloco no quadro')
    // o que a tela mandava antes da correção: conteúdo de um bloco que não está no quadro
    const antes = await put(id, base(aberto.automacao.revisao, [texto(STEP_A), { ...texto(STEP_B, 'desligada'), ativo: false }], aberto.grafo))
    assert.equal(antes.status, 400)
    // o que a tela manda agora (graph-state.ts filtra ativo: false): salva sem tocar em nada
    const depois = await put(id, base(aberto.automacao.revisao, [texto(STEP_A)], aberto.grafo))
    assert.equal(depois.status, 200, JSON.stringify(await depois.clone().json()))
    const regra = (await h.queryRows<{ v: number }>(`SELECT flow_schema_version v FROM automation_rules WHERE id=${id}`))[0]
    assert.equal(regra.v, 1)
  })

  test('F12-R6: nada de envio e nada de rede: salvar quadro não cria envio e não chama fetch', async () => {
    assert.equal(fetchCallCount, 0)
  })
})
