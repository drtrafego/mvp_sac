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

  test('fonte ficticio por plataforma usa o id de transação da plataforma e zera os campos que ela não manda', async () => {
    const casos = [
      { plataforma: 'kiwify', transacao: 'KW00000000000' },
      { plataforma: 'greenn', transacao: 'GR00000000000' },
      { plataforma: 'zouti', transacao: 'ZT00000000000' },
      { plataforma: 'hotmart', transacao: 'HP00000000000' },
    ] as const
    for (const caso of casos) {
      const res = await previaRoute.POST(
        jsonRequest('http://localhost/api/automacoes/previa', 'POST', {
          gatilho: { plataforma: caso.plataforma, evento: 'boleto_gerado', produtoIds: [] },
          fonte: 'ficticio',
          etapa: {
            chave: STEP_TEXT_KEY,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'texto',
            texto: 'Boleto: {boleto_url}',
          },
        }),
      )
      assert.equal(res.status, 200, caso.plataforma)
      const data = (await res.json()) as {
        exemplo: { campos: Record<string, string | null> }
        renderizado: { faltando: string[] }
      }
      assert.equal(data.exemplo.campos.transactionId, caso.transacao, caso.plataforma)
      assert.equal(data.exemplo.campos.boletoExpiry, null, caso.plataforma)
      assert.equal(data.exemplo.campos.checkoutUrl, null, caso.plataforma)
      assert.deepEqual(data.renderizado.faltando, [], caso.plataforma)
    }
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

describe('rotas /api/automacoes/previa e /api/automacoes/produtos/[id] — PGlite real', () => {
  let closeDb: (() => Promise<void>) | null = null
  let pgliteDb:
    | Awaited<ReturnType<typeof import('./sac-test-pglite').createSacTestDatabase>>['db']
    | null = null
  let schemaModule: typeof import('../src/lib/db/schema') | null = null
  let companyAId = 0
  let companyBId = 0
  let productA1Id = 0
  let productA2Id = 0
  let productB1Id = 0
  let pgliteUnavailableReason: string | null = null

  before(async () => {
    try {
      const [{ createSacTestDatabase }, schema] = await Promise.all([
        import('./sac-test-pglite'),
        import('../src/lib/db/schema'),
      ])
      const harness = await createSacTestDatabase([
        schema.companies,
        schema.settings,
        schema.recoveryLeads,
        schema.checkoutProducts,
        schema.messageJobs,
        schema.sacAuditEvents,
      ])
      schemaModule = schema
      pgliteDb = harness.db
      closeDb = harness.close
      activeDb = harness.db as unknown as Record<string, unknown>

      const [companyA] = await harness.db
        .insert(schema.companies)
        .values({ name: 'Empresa A', slug: 'empresa-a' })
        .returning({ id: schema.companies.id })
      const [companyB] = await harness.db
        .insert(schema.companies)
        .values({ name: 'Empresa B', slug: 'empresa-b' })
        .returning({ id: schema.companies.id })

      companyAId = companyA.id
      companyBId = companyB.id

      await harness.db.insert(schema.settings).values({
        companyId: companyAId,
        whatsappProvider: 'meta',
        metaWabaId: 'waba-a',
        metaAccessToken: 'tok-secreto-meta-a',
      })

      const [pA1] = await harness.db
        .insert(schema.checkoutProducts)
        .values({
          companyId: companyAId,
          platform: 'hotmart',
          externalId: 'HOT-100',
          name: 'Curso Principal',
          variables: {
            link_grupo: 'https://chat.whatsapp.com/principal',
            nome_turma: 'Turma 1',
            somente_p1: 'exclusivo',
          },
        })
        .returning({ id: schema.checkoutProducts.id })
      const [pA2] = await harness.db
        .insert(schema.checkoutProducts)
        .values({
          companyId: companyAId,
          platform: 'hotmart',
          externalId: 'HOT-200',
          name: 'Curso Avançado',
          variables: {
            link_grupo: 'https://chat.whatsapp.com/avancado',
            nome_turma: 'Turma 2',
            somente_p2: 'outro',
          },
        })
        .returning({ id: schema.checkoutProducts.id })
      const [pB1] = await harness.db
        .insert(schema.checkoutProducts)
        .values({
          companyId: companyBId,
          platform: 'hotmart',
          externalId: 'HOT-999',
          name: 'Curso da Empresa B',
          variables: { segredo_b: 'valor-b' },
        })
        .returning({ id: schema.checkoutProducts.id })

      productA1Id = pA1.id
      productA2Id = pA2.id
      productB1Id = pB1.id

      await harness.db.insert(schema.recoveryLeads).values([
        {
          companyId: companyAId,
          platform: 'hotmart',
          eventType: 'boleto',
          phone: '5511987654321',
          name: 'Joana Pereira',
          email: 'joana.pereira@cliente.com.br',
          cpfCnpj: '123.456.789-42',
          city: 'Curitiba',
          state: 'PR',
          productId: 'HOT-100',
          productName: 'Curso Principal',
          productValue: 99700,
          transactionId: 'HP998877',
          paymentType: 'boleto',
          installments: 1,
          boletoCode: '23793.11111 22222.333333',
          boletoUrl: 'https://hotmart.exemplo/boleto/real-1',
        },
        {
          companyId: companyBId,
          platform: 'hotmart',
          eventType: 'pix',
          phone: '5521999998888',
          name: 'Segredo Empresa B',
          email: 'segredo@empresab.com',
          cpfCnpj: '987.654.321-00',
          productId: 'HOT-999',
          productName: 'Curso da Empresa B',
          productValue: 19900,
          pixCode: '000201pix-empresa-b',
        },
      ])
    } catch (error) {
      activeDb = null
      pgliteUnavailableReason = error instanceof Error ? error.message : String(error)
    }
  })

  after(async () => {
    activeDb = null
    pgliteDb = null
    if (closeDb) {
      await closeDb()
      closeDb = null
    }
  })

  beforeEach(() => {
    metaTemplatesCallCount = 0
    metaTemplatesHandler = async () => []
    authHandler = async () => ({
      company: { id: companyAId, name: 'Empresa A', slug: 'empresa-a' },
      user: { id: 'user-admin-a', displayName: 'Admin A', primaryEmail: 'admin-a@exemplo.com' },
      role: 'admin',
      memberId: 1,
    })
  })

  test('POST /api/automacoes/previa devolve lead real mascarado, preserva dados do pedido e isola empresas', async t => {
    if (pgliteUnavailableReason) {
      t.skip(`PGlite indisponível neste ambiente: ${pgliteUnavailableReason}`)
      return
    }

    const res = await previaRoute.POST(
      jsonRequest('http://localhost/api/automacoes/previa', 'POST', {
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productA1Id] },
        fonte: 'auto',
      }),
    )

    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const data = (await res.json()) as {
      exemplo: { origem: string; descricao: string; campos: Record<string, string | null> }
      variaveisProduto: Record<string, string>
    }

    assert.equal(data.exemplo.origem, 'lead_real')
    assert.match(data.exemplo.descricao, /^Último lead real deste produto/)
    assert.equal(data.exemplo.campos.name, 'Joana P.')
    assert.equal(data.exemplo.campos.phone, '(11) 9****-4321')
    assert.equal(data.exemplo.campos.email, 'j***@cliente.com.br')
    assert.equal(data.exemplo.campos.cpfCnpj, '***.***.***-42')
    assert.equal(data.exemplo.campos.boletoUrl, 'https://hotmart.exemplo/boleto/real-1')
    assert.equal(data.exemplo.campos.productValue, '99700')
    assert.deepEqual(data.variaveisProduto, {
      link_grupo: 'https://chat.whatsapp.com/principal',
      nome_turma: 'Turma 1',
      somente_p1: 'exclusivo',
    })

    // Empresa A buscando pix não enxerga o lead pix da Empresa B -> cai no fictício
    const pixRes = await previaRoute.POST(
      jsonRequest('http://localhost/api/automacoes/previa', 'POST', {
        gatilho: { plataforma: 'hotmart', evento: 'pix_gerado', produtoIds: [] },
        fonte: 'auto',
      }),
    )
    assert.equal(pixRes.status, 200)
    const pixData = (await pixRes.json()) as {
      exemplo: { origem: string; campos: Record<string, string | null> }
    }
    assert.equal(pixData.exemplo.origem, 'ficticio')
    assert.notEqual(pixData.exemplo.campos.pixCode, '000201pix-empresa-b')

    // Produto da Empresa B no gatilho da Empresa A -> 422 PRODUTO_INVALIDO
    const crossProductRes = await previaRoute.POST(
      jsonRequest('http://localhost/api/automacoes/previa', 'POST', {
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productB1Id] },
        fonte: 'auto',
      }),
    )
    assert.equal(crossProductRes.status, 422)
    const crossProductData = (await crossProductRes.json()) as { codigo?: string }
    assert.equal(crossProductData.codigo, 'PRODUTO_INVALIDO')
  })

  test('POST /api/automacoes/previa usa fictício em compra_cancelada e interseção de variáveis com múltiplos produtos', async t => {
    if (pgliteUnavailableReason) {
      t.skip(`PGlite indisponível neste ambiente: ${pgliteUnavailableReason}`)
      return
    }

    const cancelRes = await previaRoute.POST(
      jsonRequest('http://localhost/api/automacoes/previa', 'POST', {
        gatilho: {
          plataforma: 'hotmart',
          evento: 'compra_cancelada',
          produtoIds: [productA1Id, productA2Id],
        },
        fonte: 'auto',
      }),
    )

    assert.equal(cancelRes.status, 200)
    const cancelData = (await cancelRes.json()) as {
      exemplo: { origem: string; campos: Record<string, string | null> }
      variaveisProduto: Record<string, string>
    }

    assert.equal(cancelData.exemplo.origem, 'ficticio')
    assert.equal(cancelData.exemplo.campos.productName, 'Curso Principal')
    assert.deepEqual(cancelData.variaveisProduto, {
      link_grupo: 'https://chat.whatsapp.com/principal',
      nome_turma: 'Turma 1',
    })
  })

  test('POST /api/automacoes/previa renderiza etapa de modelo lendo template pela função da Meta (sem enviar)', async t => {
    if (pgliteUnavailableReason) {
      t.skip(`PGlite indisponível neste ambiente: ${pgliteUnavailableReason}`)
      return
    }

    metaTemplatesHandler = async (wabaId, token) => {
      assert.equal(wabaId, 'waba-a')
      assert.equal(token, 'tok-secreto-meta-a')
      return [
        {
          name: 'boleto_lembrete',
          language: 'pt_BR',
          status: 'APPROVED',
          category: 'UTILITY',
          components: [
            { type: 'BODY', text: 'Oi {{1}}, grupo {{2}} e boleto {{3}}!' },
          ],
        },
      ]
    }

    const res = await previaRoute.POST(
      jsonRequest('http://localhost/api/automacoes/previa', 'POST', {
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [productA1Id] },
        fonte: 'auto',
        etapa: {
          chave: STEP_TPL_KEY,
          esperarMinutos: 30,
          ativo: true,
          tipo: 'modelo',
          modelo: {
            nome: 'boleto_lembrete',
            idioma: 'pt_BR',
            variaveis: {
              '1': '{primeiro_nome}',
              '2': '{produto.link_grupo}',
              '3': '{boleto_url}',
            },
          },
        },
      }),
    )

    assert.equal(res.status, 200)
    assert.equal(metaTemplatesCallCount, 1)
    const data = (await res.json()) as {
      renderizado: { texto: string; faltando: string[] }
    }
    assert.equal(
      data.renderizado.texto,
      'Oi Joana, grupo https://chat.whatsapp.com/principal e boleto https://hotmart.exemplo/boleto/real-1!',
    )
    assert.deepEqual(data.renderizado.faltando, [])
  })

  test('PATCH /api/automacoes/produtos/[id] substitui variáveis, audita sem valores e bloqueia outra empresa com 404', async t => {
    if (pgliteUnavailableReason || !schemaModule || !pgliteDb) {
      t.skip(`PGlite indisponível neste ambiente: ${pgliteUnavailableReason ?? 'indisponível'}`)
      return
    }

    const patchRes = await produtoPatchRoute.PATCH(
      jsonRequest(`http://localhost/api/automacoes/produtos/${productA1Id}`, 'PATCH', {
        variaveis: {
          link_grupo: 'https://chat.whatsapp.com/novo-link',
          area_membros: 'https://membros.exemplo.com',
        },
      }),
      idContext(String(productA1Id)),
    )

    assert.equal(patchRes.status, 200)
    assert.equal(patchRes.headers.get('cache-control'), 'no-store')
    const patchData = (await patchRes.json()) as {
      produto: {
        id: number
        variables: Record<string, string>
        events30d: number
      }
    }
    assert.equal(patchData.produto.id, productA1Id)
    assert.deepEqual(patchData.produto.variables, {
      link_grupo: 'https://chat.whatsapp.com/novo-link',
      area_membros: 'https://membros.exemplo.com',
    })
    assert.equal(patchData.produto.events30d, 1)

    // Confere auditoria: só chaves, nunca os valores nem dados de lead
    const audits = await pgliteDb
      .select()
      .from(schemaModule.sacAuditEvents)
      .where(eq(schemaModule.sacAuditEvents.companyId, companyAId))

    const productAudit = audits.find(a => a.type === 'checkout_product_variables_updated')
    assert.ok(productAudit)
    assert.equal(productAudit.referenceType, 'checkout_product')
    assert.equal(productAudit.referenceId, String(productA1Id))
    assert.deepEqual(productAudit.payload, { chaves: ['area_membros', 'link_grupo'] })
    assert.doesNotMatch(JSON.stringify(productAudit.payload), /novo-link|membros\.exemplo/)

    // Empresa B tentando editar produto da Empresa A recebe 404
    authHandler = async () => ({
      company: { id: companyBId, name: 'Empresa B', slug: 'empresa-b' },
      user: { id: 'user-admin-b', displayName: 'Admin B', primaryEmail: 'admin-b@exemplo.com' },
      role: 'admin',
      memberId: 2,
    })
    const crossPatchRes = await produtoPatchRoute.PATCH(
      jsonRequest(`http://localhost/api/automacoes/produtos/${productA1Id}`, 'PATCH', {
        variaveis: { invadido: 'nao-pode' },
      }),
      idContext(String(productA1Id)),
    )
    assert.equal(crossPatchRes.status, 404)

    // Nada foi enviado: 0 linhas em message_jobs e 0 chamadas a fetch global
    const allJobs = await pgliteDb.select().from(schemaModule.messageJobs)
    assert.equal(allJobs.length, 0)
    assert.equal(fetchCallCount, 0)
  })
})
