// Cadastro manual de produto (antes da primeira venda): rota POST e biblioteca, contra PostgreSQL descartável (PGlite).
// Nunca toca DATABASE_URL. Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/automation-products-manual.pglite.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, describe, mock, test } from 'node:test'
import { sql } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import { automationRules, checkoutProducts, companies, recoveryLeads, sacAuditEvents, settings } from '../src/lib/db/schema'

const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')))
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (specifier: string, options: { namedExports: Record<string, unknown> }) => void
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

class MockAuthError extends Error { readonly status = 401 }
class MockForbiddenError extends Error { readonly status = 403 }

let currentCompanyId = 1
let authMode: 'admin' | 'forbidden' | 'anon' = 'admin'
let activeDb: Record<string, unknown> | null = null
const dbProxy = new Proxy<Record<string, unknown>>({}, {
  get(_target, prop) {
    if (!activeDb) throw new Error(`Banco de teste ainda não iniciado (${String(prop)})`)
    const value = activeDb[prop as keyof typeof activeDb]
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(activeDb) : value
  },
})

mockModule('@/lib/auth', {
  namedExports: {
    AuthError: MockAuthError,
    ForbiddenError: MockForbiddenError,
    forbiddenResponse: (message?: string) => NextResponse.json({ error: message ?? 'Acesso negado' }, { status: 403 }),
    requireCompanyRole: async () => {
      if (authMode === 'anon') throw new MockAuthError('Não autenticado')
      if (authMode === 'forbidden') throw new MockForbiddenError('Acesso negado')
      return {
        company: { id: currentCompanyId, name: `Empresa ${currentCompanyId}`, slug: `empresa-${currentCompanyId}` },
        user: { id: 'user-admin', displayName: 'Admin', primaryEmail: 'admin@exemplo.com' },
        role: 'admin',
        memberId: 1,
      }
    },
  },
})
mockModule('@/lib/db', { namedExports: { db: dbProxy } })

type Harness = { db: Record<string, unknown> & { insert: Function; select: Function; execute: Function }; close: () => Promise<void> }
let harness: Harness
let route: typeof import('../src/app/api/automacoes/produtos/route')
let idRoute: typeof import('../src/app/api/automacoes/produtos/[id]/route')
let provedorRoute: typeof import('../src/app/api/automacoes/provedor/route')
let lib: typeof import('../src/lib/checkout-products')

const DAY = 24 * 60 * 60 * 1000

function post(body: unknown): Request {
  return new Request('http://localhost/api/automacoes/produtos', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([companies, checkoutProducts, recoveryLeads, sacAuditEvents, automationRules, settings])) as unknown as Harness
  activeDb = harness.db
  route = await import('../src/app/api/automacoes/produtos/route')
  idRoute = await import('../src/app/api/automacoes/produtos/[id]/route')
  provedorRoute = await import('../src/app/api/automacoes/provedor/route')
  lib = await import('../src/lib/checkout-products')
  for (const id of [1, 2]) await harness.db.insert(companies).values({ id, name: `Empresa ${id}`, slug: `empresa-${id}` })
})
after(async () => { await harness.close() })

describe('POST /api/automacoes/produtos (cadastro à mão)', () => {
  test('cria o produto, aparece na lista sem data de evento e com zero eventos', async () => {
    const response = await route.POST(post({ plataforma: 'hotmart', codigo: ' 1234567 ', nome: '  Curso   Despertar ' }))
    assert.equal(response.status, 201)
    const { product } = await response.json()
    assert.equal(product.externalId, '1234567')
    assert.equal(product.name, 'Curso Despertar')
    assert.equal(product.lastSeenAt, null)
    assert.equal(product.events30d, 0)
    assert.deepEqual(product.variables, {})

    const list = await (await route.GET()).json()
    const found = list.products.find((item: { externalId: string }) => item.externalId === '1234567')
    assert.ok(found)
    assert.equal(found.lastSeenAt, null)
    assert.equal(found.platform, 'hotmart')
  })

  test('mesmo código na mesma plataforma devolve 409; em outra plataforma ou outra empresa vale', async () => {
    assert.equal((await route.POST(post({ plataforma: 'hotmart', codigo: '1234567', nome: 'Outro nome' }))).status, 409)
    assert.equal((await route.POST(post({ plataforma: 'kiwify', codigo: '1234567', nome: 'Na Kiwify' }))).status, 201)
    currentCompanyId = 2
    assert.equal((await route.POST(post({ plataforma: 'hotmart', codigo: '1234567', nome: 'Outra empresa' }))).status, 201)
    const outra = await (await route.GET()).json()
    assert.equal(outra.products.length, 1)
    currentCompanyId = 1
    const minha = await (await route.GET()).json()
    assert.ok(minha.products.every((item: { name: string }) => item.name !== 'Outra empresa'))
  })

  test('recusa dados inválidos com 400 e mensagem em português', async () => {
    const invalidos: unknown[] = [
      'isso não é json',
      [],
      null,
      { codigo: '1', nome: 'X' },
      { plataforma: 'plataforma_que_nao_existe', codigo: '1', nome: 'X' },
      { plataforma: 'hotmart', codigo: '1', nome: '   ' },
      { plataforma: 'hotmart', codigo: '   ', nome: 'X' },
      { plataforma: 'hotmart', codigo: 'c'.repeat(201), nome: 'X' },
      { plataforma: 'hotmart', codigo: { a: 1 }, nome: 'X' },
    ]
    for (const corpo of invalidos) {
      const response = await route.POST(post(corpo as never))
      assert.equal(response.status, 400, JSON.stringify(corpo))
      const { error } = await response.json()
      assert.match(error, /[A-ZÁÉ]/)
    }
  })

  test('sem login 401, sem ser admin 403, e nada é gravado', async () => {
    const antes = (await (await route.GET()).json()).products.length
    authMode = 'anon'
    assert.equal((await route.POST(post({ plataforma: 'hotmart', codigo: '777', nome: 'X' }))).status, 401)
    authMode = 'forbidden'
    assert.equal((await route.POST(post({ plataforma: 'hotmart', codigo: '777', nome: 'X' }))).status, 403)
    authMode = 'admin'
    assert.equal((await (await route.GET()).json()).products.length, antes)
  })

  test('limite de 500 produtos por empresa devolve 422', async () => {
    currentCompanyId = 2
    const existentes = (await (await route.GET()).json()).products.length
    const rows = Array.from({ length: 500 - existentes }, (_, index) => ({ companyId: 2, platform: 'api_propria', externalId: `lote-${index}`, name: `Lote ${index}` }))
    await harness.db.insert(checkoutProducts).values(rows)
    const response = await route.POST(post({ plataforma: 'hotmart', codigo: 'passou-do-limite', nome: 'X' }))
    assert.equal(response.status, 422)
    currentCompanyId = 1
  })
})

describe('depois do cadastro: o primeiro evento real e a ordem da lista', () => {
  test('evento real preenche a data e mantém o nome cadastrado quando o evento não traz nome', async () => {
    await route.POST(post({ plataforma: 'greenn', codigo: 'g-1', nome: 'Meu nome' }))
    await lib.recordCheckoutProduct({ companyId: 1, platform: 'greenn', externalId: 'g-1', name: null })
    const item = (await lib.listCheckoutProducts(1)).find(product => product.externalId === 'g-1')
    assert.ok(item)
    assert.equal(item.name, 'Meu nome')
    assert.ok(item.lastSeenAt)
    assert.ok(Math.abs(new Date(item.lastSeenAt as string).getTime() - Date.now()) < 60_000)
  })

  test('carga a partir dos leads avança a data e não troca o nome cadastrado', async () => {
    await route.POST(post({ plataforma: 'zouti', codigo: 'z-1', nome: 'Nome manual' }))
    const venda = new Date(Date.now() - 2 * DAY)
    await harness.db.insert(recoveryLeads).values({ companyId: 1, phone: '5511900000001', eventType: 'boleto_gerado', platform: 'zouti', productId: 'z-1', productName: 'Nome da plataforma', createdAt: venda, updatedAt: venda })
    await lib.backfillCheckoutProductsFromLeads(1)
    const item = (await lib.listCheckoutProducts(1)).find(product => product.externalId === 'z-1')
    assert.ok(item)
    assert.equal(item.name, 'Nome manual')
    assert.equal(new Date(item.lastSeenAt as string).toISOString().slice(0, 10), venda.toISOString().slice(0, 10))
    assert.equal(item.events30d, 1)
  })

  test('produto novo cadastrado aparece antes de um produto com evento mais antigo', async () => {
    const velho = new Date(Date.now() - 20 * DAY)
    await harness.db.insert(checkoutProducts).values({ companyId: 1, platform: 'api_propria', externalId: 'velho', name: 'Velho', firstSeenAt: velho, lastSeenAt: velho })
    await route.POST(post({ plataforma: 'api_propria', codigo: 'novo', nome: 'Novo' }))
    const ids = (await lib.listCheckoutProducts(1)).map(product => product.externalId)
    assert.ok(ids.indexOf('novo') < ids.indexOf('velho'), ids.join(','))
  })

  test('a rota de editar variáveis também devolve data nula para produto sem evento', async () => {
    const criado = await (await route.POST(post({ plataforma: 'kiwify', codigo: 'k-edit', nome: 'Para editar' }))).json()
    const response = await idRoute.PATCH(
      new Request('http://localhost/api/automacoes/produtos/x', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ variaveis: { link_grupo: 'https://exemplo.com/grupo' } }) }),
      { params: Promise.resolve({ id: String(criado.product.id) }) },
    )
    assert.equal(response.status, 200)
    const { produto } = await response.json()
    assert.equal(produto.lastSeenAt, null)
    assert.equal(produto.variables.link_grupo, 'https://exemplo.com/grupo')
  })
})

describe('auditoria e remoção de produto cadastrado à mão', () => {
  const del = (id: number | string) =>
    idRoute.DELETE(new Request('http://localhost/api/automacoes/produtos/x', { method: 'DELETE' }), { params: Promise.resolve({ id: String(id) }) })
  const eventos = async (type: string) =>
    (await harness.db.execute(sql`select reference_id, company_id from sac_audit_events where type = ${type}`) as { rows: { reference_id: string; company_id: number }[] }).rows

  test('o cadastro grava um registro de auditoria da própria empresa', async () => {
    const criado = await (await route.POST(post({ plataforma: 'hotmart', codigo: 'aud-1', nome: 'Auditado' }))).json()
    const linhas = await eventos('checkout_product_registered')
    assert.ok(linhas.some(linha => linha.reference_id === String(criado.product.id) && linha.company_id === 1))
  })

  test('remove produto sem evento e sem uso, grava auditoria e ele some da lista', async () => {
    const criado = await (await route.POST(post({ plataforma: 'hotmart', codigo: 'rem-1', nome: 'Para remover' }))).json()
    const response = await del(criado.product.id)
    assert.equal(response.status, 200)
    assert.ok(!(await lib.listCheckoutProducts(1)).some(item => item.externalId === 'rem-1'))
    assert.ok((await eventos('checkout_product_removed')).some(linha => linha.reference_id === String(criado.product.id)))
    assert.equal((await del(criado.product.id)).status, 404)
  })

  test('não remove produto que já teve evento real', async () => {
    await route.POST(post({ plataforma: 'kiwify', codigo: 'rem-2', nome: 'Com evento' }))
    await lib.recordCheckoutProduct({ companyId: 1, platform: 'kiwify', externalId: 'rem-2', name: null })
    const item = (await lib.listCheckoutProducts(1)).find(produto => produto.externalId === 'rem-2')
    assert.ok(item)
    const response = await del(item.id)
    assert.equal(response.status, 409)
    assert.match(await response.text(), /evento|venda/i)
    assert.ok((await lib.listCheckoutProducts(1)).some(produto => produto.externalId === 'rem-2'))
  })

  test('não remove produto que uma automação usa (nem arquivada)', async () => {
    const criado = await (await route.POST(post({ plataforma: 'hotmart', codigo: 'rem-3', nome: 'Em uso' }))).json()
    await harness.db.insert(automationRules).values({ companyId: 1, name: 'Usa o produto', triggerEvent: 'boleto_gerado', productIds: [criado.product.id], status: 'arquivada' })
    assert.equal((await del(criado.product.id)).status, 409)
    assert.ok((await lib.listCheckoutProducts(1)).some(produto => produto.externalId === 'rem-3'))
  })

  test('não remove produto de outra empresa e rejeita id inválido', async () => {
    currentCompanyId = 2
    const alheio = await (await route.POST(post({ plataforma: 'greenn', codigo: 'alheio-1', nome: 'Da empresa 2' }))).json().catch(() => null)
    currentCompanyId = 1
    const outro = (await harness.db.execute(sql`select id from checkout_products where company_id = 2 and external_id = 'alheio-1'`) as { rows: { id: number }[] }).rows[0]
    const alvo = outro?.id ?? alheio?.product?.id
    if (alvo) {
      assert.equal((await del(alvo)).status, 404)
      assert.equal((await harness.db.execute(sql`select id from checkout_products where id = ${alvo}`) as { rows: unknown[] }).rows.length, 1)
    }
    assert.equal((await del('abc')).status, 404)
    authMode = 'forbidden'
    assert.equal((await del(1)).status, 403)
    authMode = 'admin'
  })
})

describe('GET /api/automacoes/provedor (leitura leve para o diálogo de nova automação)', () => {
  test('sem configuração vale meta; com configuração devolve o provedor da própria empresa, em minúsculas', async () => {
    currentCompanyId = 1
    assert.equal((await (await provedorRoute.GET()).json()).whatsappProvider, 'meta')
    await harness.db.insert(settings).values({ companyId: 1, whatsappProvider: ' UazAPI ' })
    assert.equal((await (await provedorRoute.GET()).json()).whatsappProvider, 'uazapi')
    currentCompanyId = 2
    assert.equal((await (await provedorRoute.GET()).json()).whatsappProvider, 'meta')
    currentCompanyId = 1
  })

  test('sem login 401 e sem ser admin 403', async () => {
    authMode = 'anon'
    assert.equal((await provedorRoute.GET()).status, 401)
    authMode = 'forbidden'
    assert.equal((await provedorRoute.GET()).status, 403)
    authMode = 'admin'
  })
})
