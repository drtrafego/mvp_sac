import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { NextResponse } from 'next/server'

// Libera 'server-only' em node:test (mesmo padrão de scripts/sac-tenant-isolation-contract.test.ts)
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
  user: { id: 'user-admin-a', displayName: 'Admin A', primaryEmail: 'admin-a@exemplo.com' },
  role: 'admin',
  memberId: 1,
})

let metaTemplatesHandler: (wabaId: string, accessToken: string) => Promise<unknown> = async () => []
let metaTemplatesCallCount = 0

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
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(activeDb)
        : value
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
    listAllMetaTemplates: (wabaId: string, accessToken: string) => {
      metaTemplatesCallCount += 1
      return metaTemplatesHandler(wabaId, accessToken)
    },
  },
})

mockModule('@/lib/db', {
  namedExports: {
    db: dbProxy,
  },
})

const originalFetch = globalThis.fetch
let fetchCallCount = 0

let previaRoute: typeof import('../src/app/api/automacoes/previa/route')
let produtoPatchRoute: typeof import('../src/app/api/automacoes/produtos/[id]/route')

const STEP_TEXT_KEY = '11111111-1111-4111-8111-111111111111'
const STEP_TPL_KEY = '22222222-2222-4222-8222-222222222222'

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

function idContext(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) }
}

before(async () => {
  globalThis.fetch = (async () => {
    fetchCallCount += 1
    throw new Error('fetch global não pode ser chamado nas rotas de automação (fatia 3).')
  }) as typeof fetch

  previaRoute = await import('../src/app/api/automacoes/previa/route')
  produtoPatchRoute = await import('../src/app/api/automacoes/produtos/[id]/route')
})

after(() => {
  globalThis.fetch = originalFetch
})

// =============================================================================
// PARTE 1: CONTRATOS HTTP, PAPEL, VALIDAÇÃO ZOD E ISOLAMENTO ESTÁTICO (SEM BANCO)
// =============================================================================

describe('rotas /api/automacoes/previa e /api/automacoes/produtos/[id] — contratos sem banco', () => {
  beforeEach(() => {
    activeDb = null
    metaTemplatesCallCount = 0
    metaTemplatesHandler = async () => []
    authHandler = async () => ({
      company: { id: 1, name: 'Empresa A', slug: 'empresa-a' },
      user: { id: 'user-admin-a', displayName: 'Admin A', primaryEmail: 'admin-a@exemplo.com' },
      role: 'admin',
      memberId: 1,
    })
  })

  test('requireCompanyRole lançando ForbiddenError devolve 403 e Cache-Control: no-store', async () => {
    authHandler = async minimum => {
      assert.equal(minimum, 'admin')
      throw new MockForbiddenError()
    }

    const responses = await Promise.all([
      previaRoute.POST(
        jsonRequest('http://localhost/api/automacoes/previa', 'POST', {
          gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        }),
      ),
      produtoPatchRoute.PATCH(
        jsonRequest('http://localhost/api/automacoes/produtos/1', 'PATCH', {
          variaveis: { link_grupo: 'https://chat.whatsapp.com/abc' },
        }),
        idContext('1'),
      ),
    ])

    for (const res of responses) {
      assert.equal(res.status, 403)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      const data = (await res.json()) as { error?: string }
      assert.equal(data.error, 'Apenas administradores da empresa configuram automações.')
    }
  })

  test('requireCompanyRole lançando AuthError ou NEXT_REDIRECT devolve 401', async () => {
    for (const errorFactory of [
      () => new MockAuthError(),
      () =>
        Object.assign(new Error('NEXT_REDIRECT'), {
          digest: 'NEXT_REDIRECT;replace;/handler/sign-in;307;',
        }),
    ]) {
      authHandler = async () => {
        throw errorFactory()
      }

      const responses = await Promise.all([
        previaRoute.POST(jsonRequest('http://localhost/api/automacoes/previa', 'POST', {})),
        produtoPatchRoute.PATCH(
          jsonRequest('http://localhost/api/automacoes/produtos/1', 'PATCH', { variaveis: {} }),
          idContext('1'),
        ),
      ])

      for (const res of responses) {
        assert.equal(res.status, 401)
        assert.equal(res.headers.get('cache-control'), 'no-store')
        const data = (await res.json()) as { error?: string }
        assert.equal(data.error, 'Não autenticado.')
      }
    }
  })

  test('content-type text/plain devolve 415 "Envie JSON." em POST previa e PATCH produtos/[id]', async () => {
    const responses = await Promise.all([
      previaRoute.POST(
        jsonRequest('http://localhost/api/automacoes/previa', 'POST', '{}', 'text/plain'),
      ),
      produtoPatchRoute.PATCH(
        jsonRequest('http://localhost/api/automacoes/produtos/1', 'PATCH', '{}', 'text/plain'),
        idContext('1'),
      ),
    ])

    for (const res of responses) {
      assert.equal(res.status, 415)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      const data = (await res.json()) as { error?: string }
      assert.equal(data.error, 'Envie JSON.')
    }
  })

  test('validação Zod (.strict) rejeita campo extra, chave inválida e limite > 20 chaves com 400', async () => {
    const extraFieldPrevia = await previaRoute.POST(
      jsonRequest('http://localhost/api/automacoes/previa', 'POST', {
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        fonte: 'ficticio',
        companyId: 999,
      }),
    )
    assert.equal(extraFieldPrevia.status, 400)
    assert.equal(extraFieldPrevia.headers.get('cache-control'), 'no-store')

    const extraFieldProduct = await produtoPatchRoute.PATCH(
      jsonRequest('http://localhost/api/automacoes/produtos/1', 'PATCH', {
        variaveis: { link_grupo: 'https://chat.whatsapp.com/a' },
        company_id: 2,
      }),
      idContext('1'),
    )
    assert.equal(extraFieldProduct.status, 400)

    const invalidKeyProduct = await produtoPatchRoute.PATCH(
      jsonRequest('http://localhost/api/automacoes/produtos/1', 'PATCH', {
        variaveis: { LinkGrupo: 'https://chat.whatsapp.com/a' },
      }),
      idContext('1'),
    )
    assert.equal(invalidKeyProduct.status, 400)

    const emptyValueProduct = await produtoPatchRoute.PATCH(
      jsonRequest('http://localhost/api/automacoes/produtos/1', 'PATCH', {
        variaveis: { link_grupo: '   ' },
      }),
      idContext('1'),
    )
    assert.equal(emptyValueProduct.status, 400)

    const tooManyVars: Record<string, string> = {}
    for (let i = 1; i <= 21; i++) {
      tooManyVars[`chave_${i}`] = `valor ${i}`
    }
    const overLimitProduct = await produtoPatchRoute.PATCH(
      jsonRequest('http://localhost/api/automacoes/produtos/1', 'PATCH', {
        variaveis: tooManyVars,
      }),
      idContext('1'),
    )
    assert.equal(overLimitProduct.status, 400)
  })

  test('ID inválido em PATCH /api/automacoes/produtos/[id] devolve 404', async () => {
    for (const rawId of ['abc', '0', '-5', '1.5', '9999999999999']) {
      const res = await produtoPatchRoute.PATCH(
        jsonRequest(`http://localhost/api/automacoes/produtos/${rawId}`, 'PATCH', {
          variaveis: {},
        }),
        idContext(rawId),
      )
      assert.equal(res.status, 404)
      assert.equal(res.headers.get('cache-control'), 'no-store')
    }
  })

  test('fonte ficticio sem produtos nem etapa funciona sem consultar o banco e sem chamar fetch', async () => {
    const res = await previaRoute.POST(
      jsonRequest('http://localhost/api/automacoes/previa', 'POST', {
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        fonte: 'ficticio',
        etapa: {
          chave: STEP_TEXT_KEY,
          esperarMinutos: 30,
          ativo: true,
          tipo: 'texto',
          texto: 'Oi {primeiro_nome}, seu boleto de {valor}: {boleto_url}',
        },
      }),
    )

    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const data = (await res.json()) as {
      exemplo: { origem: string; descricao: string; campos: Record<string, string | null> }
      variaveisProduto: Record<string, string>
      renderizado: { texto: string; faltando: string[]; desconhecidas: string[] }
    }

    assert.equal(data.exemplo.origem, 'ficticio')
    assert.equal(data.exemplo.campos.name, 'Maria Silva')
    assert.equal(data.exemplo.campos.productName, 'Curso X')
    assert.deepEqual(data.variaveisProduto, {})
    assert.match(data.renderizado.texto, /^Oi Maria, seu boleto de R\$\s?497,00: https:\/\/exemplo\.com\/boleto\/123$/)
    assert.deepEqual(data.renderizado.faltando, [])
    assert.deepEqual(data.renderizado.desconhecidas, [])
    assert.equal(metaTemplatesCallCount, 0)
    assert.equal(fetchCallCount, 0)
  })

  test('contrato estático: rotas usam requireCompanyRole("admin"), não leem companyId da requisição e não escrevem em message_jobs', () => {
    const routeFiles = [
      new URL('../src/app/api/automacoes/previa/route.ts', import.meta.url),
      new URL('../src/app/api/automacoes/produtos/[id]/route.ts', import.meta.url),
    ]

    for (const fileUrl of routeFiles) {
      const source = fs.readFileSync(fileUrl, 'utf8')
      assert.match(source, /export const dynamic = ['"]force-dynamic['"]/)
      assert.match(source, /requireCompanyRole\(\s*['"]admin['"]\s*\)/)
      assert.doesNotMatch(source, /searchParams\.get\(\s*['"]company[_I]/i)
      assert.doesNotMatch(source, /\bmessageJobs\b|\bmessage_jobs\b/)
    }
  })
})

// =============================================================================
// PARTE 2: INTEGRAÇÃO COM PGLITE REAL (scripts/sac-test-pglite.ts)
// =============================================================================


describe('QA previa: privacidade e PATCH', () => {
  let h: Awaited<ReturnType<typeof import('./sac-test-pglite').createSacTestDatabase>>
  let schema: typeof import('../src/lib/db/schema')
  let A = 0, B = 0, pA = 0, pB = 0
  const logs: string[] = []
  const origErr = console.error, origLog = console.log, origWarn = console.warn
  const as = (id: number, slug: string, role: 'admin' | 'membro' = 'admin') => {
    authHandler = async () => {
      if (role !== 'admin') throw new MockForbiddenError()
      return { company: { id, name: slug, slug }, user: { id: 'u-' + slug, displayName: slug, primaryEmail: slug + '@x.com' }, role, memberId: id } as never
    }
  }
  before(async () => {
    const { createSacTestDatabase } = await import('./sac-test-pglite')
    schema = await import('../src/lib/db/schema')
    h = await createSacTestDatabase([schema.companies, schema.settings, schema.recoveryLeads, schema.checkoutProducts, schema.messageJobs, schema.sacAuditEvents])
    activeDb = h.db as never
    previaRoute = await import('../src/app/api/automacoes/previa/route')
    produtoPatchRoute = await import('../src/app/api/automacoes/produtos/[id]/route')
    const [a] = await h.db.insert(schema.companies).values({ name: 'A', slug: 'a' }).returning({ id: schema.companies.id })
    const [b] = await h.db.insert(schema.companies).values({ name: 'B', slug: 'b' }).returning({ id: schema.companies.id })
    A = a.id; B = b.id
    await h.db.insert(schema.settings).values({ companyId: A, whatsappProvider: 'meta', metaWabaId: 'w', metaAccessToken: 'TOKA' })
    const [p1] = await h.db.insert(schema.checkoutProducts).values({ companyId: A, platform: 'hotmart', externalId: 'H1', name: 'PA', variables: { link: 'https://x/a' } }).returning({ id: schema.checkoutProducts.id })
    const [p2] = await h.db.insert(schema.checkoutProducts).values({ companyId: B, platform: 'hotmart', externalId: 'H1', name: 'PB', variables: { segredo: 'SEGREDO_B' } }).returning({ id: schema.checkoutProducts.id })
    pA = p1.id; pB = p2.id
    await h.db.insert(schema.recoveryLeads).values([
      { companyId: A, platform: 'hotmart', eventType: 'boleto', phone: '5511987654321', name: 'Joana Pereira Lima', email: 'joana.lima@gmail.com', cpfCnpj: '123.456.789-09', productId: 'H1', productName: 'PA', boletoUrl: 'https://pay.hotmart.com/b/abc?email=joana.lima@gmail.com&name=Joana', boletoCode: '23793.38128', transactionId: 'HP123', checkoutUrl: 'https://pay.hotmart.com/H1?email=joana.lima%40gmail.com&phone=5511987654321', city: 'Santos', state: 'SP' } as never,
      { companyId: B, platform: 'hotmart', eventType: 'boleto', phone: '5521911112222', name: 'Carlos Segredo Bravo', email: 'carlos@b.com', cpfCnpj: '99999999999', productId: 'H1', productName: 'PB' } as never,
    ])
    console.error = (...a: unknown[]) => { logs.push(a.join(' ')) }; console.log = (...a: unknown[]) => { logs.push(a.join(' ')) }; console.warn = (...a: unknown[]) => { logs.push(a.join(' ')) }
  })
  after(async () => { console.error = origErr; console.log = origLog; console.warn = origWarn; activeDb = null; await h.close() })
  const call = (body: unknown) => previaRoute.POST(jsonRequest('http://l/api/automacoes/previa', 'POST', body))
  const trig = (ids: number[] = []) => ({ plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: ids })

  test('lead real mascarado e o que continua cru', async () => {
    as(A, 'a')
    const r = await call({ gatilho: trig([pA]), fonte: 'auto' })
    const txt = await r.text()
    origLog('PREVIA_BODY', txt)
    const j = JSON.parse(txt)
    assert.equal(j.exemplo.origem, 'lead_real')
    for (const raw of ['Joana Pereira', 'Pereira', 'joana.lima@gmail.com', '987654321', '123.456.789-09', '12345678909', 'Carlos', 'SEGREDO_B']) assert.equal(txt.includes(raw), false, raw)
    console.log('CRU_BOLETOURL', txt.includes('email=joana.lima'), 'CRU_CHECKOUT', txt.includes('phone=5511987654321'), 'CRU_TX', txt.includes('HP123'))
  })
  test('renderizado com etapa também sem PII e sem escrita', async () => {
    as(A, 'a')
    const before = await h.db.select().from(schema.messageJobs)
    const r = await call({ gatilho: trig([pA]), fonte: 'auto', etapa: { chave: STEP_TEXT_KEY, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'Oi {nome} {email} {telefone} {cpf} {boleto_url} {produto.link}' } })
    const txt = await r.text(); const j = JSON.parse(txt)
    origLog('RENDER_TEXT', j.renderizado.texto)
    assert.equal(txt.includes('Joana Pereira'), false)
    assert.equal((await h.db.select().from(schema.messageJobs)).length, before.length)
  })
  test('produto de B -> 422; membro -> 403; produto inexistente 422; lead de B nunca aparece', async () => {
    as(A, 'a'); assert.equal((await call({ gatilho: trig([pB]) })).status, 422)
    assert.equal((await call({ gatilho: trig([99999]) })).status, 422)
    const r = await call({ gatilho: trig([]), fonte: 'auto' }); assert.equal((await r.text()).includes('Carlos'), false)
    as(A, 'a', 'membro'); assert.equal((await call({ gatilho: trig([]) })).status, 403)
  })
  test('logs sem PII', () => {
    const all = logs.join('\n')
    for (const raw of ['Joana', 'joana.lima', '987654321', '123.456.789']) assert.equal(all.includes(raw), false, 'log vazou ' + raw)
  })
  test('PATCH: isolamento, substituição, limites, auditoria sem valores', async () => {
    as(A, 'a')
    const patch = (id: number | string, body: unknown) => produtoPatchRoute.PATCH(jsonRequest('http://l/x', 'PATCH', body), idContext(String(id)))
    assert.equal((await patch(pB, { variaveis: { x: 'hack' } })).status, 404)
    const rowB = await h.db.select().from(schema.checkoutProducts).where(eq(schema.checkoutProducts.id, pB))
    assert.deepEqual(rowB[0].variables, { segredo: 'SEGREDO_B' })
    assert.equal((await patch(pA, { variaveis: { nome_turma: 'T5' } })).status, 200)
    const rowA = await h.db.select().from(schema.checkoutProducts).where(eq(schema.checkoutProducts.id, pA))
    assert.deepEqual(rowA[0].variables, { nome_turma: 'T5' }) // substitui o objeto inteiro (link some)
    assert.equal((await patch(pA, { variaveis: { 'Nome': 'x' } })).status, 400)
    assert.equal((await patch(pA, { variaveis: { nome: 'a\u0000b' } })).status, 400)
    assert.equal((await patch(pA, { variaveis: Object.fromEntries(Array.from({ length: 21 }, (_, i) => ['k' + i, 'v'])) })).status, 400)
    assert.equal((await patch(pA, { variaveis: { nome: 'x'.repeat(1001) } })).status, 400)
    assert.equal((await patch(pA, { variaveis: { constructor: 'ok' } })).status, 200)
    assert.equal((await patch('abc', { variaveis: {} })).status, 404)
    assert.equal((await patch(pA, { variaveis: { a: 'b' }, extra: 1 })).status, 400)
    const ev = await h.db.select().from(schema.sacAuditEvents)
    const txt = JSON.stringify(ev); origLog('AUDIT', txt)
    assert.equal(txt.includes('T5'), false)
    assert.equal(ev.every(e => e.companyId === A), true)
  })
})
