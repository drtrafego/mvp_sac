// Tela inicial por empresa: rota /api/settings (validação do valor, só admin grava, isolamento) e migração 0056,
// contra PostgreSQL descartável (PGlite). Nunca toca DATABASE_URL.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/home-settings-route.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { NextResponse } from 'next/server'
import { companies, settings } from '../src/lib/db/schema'

// Mesmo padrão de scripts/automations-routes-pglite-extra.test.ts para liberar 'server-only' em node:test.
const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')))
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (specifier: string, options: { namedExports: Record<string, unknown> }) => void
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

type Role = 'admin' | 'membro' | 'platform_admin'
let companyId = 1
let role: Role = 'admin'
const company = () => ({ id: companyId, name: `Empresa ${companyId}`, slug: `empresa-${companyId}`, agentDisplayName: null })

let activeDb: Record<string, unknown> | null = null
const dbProxy = new Proxy<Record<string, unknown>>({}, {
  get(_target, prop) {
    if (!activeDb) throw new Error(`Acesso ao banco (${String(prop)}) sem PGlite ativo.`)
    const value = activeDb[prop as string]
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(activeDb) : value
  },
})

mockModule('@/lib/auth', {
  namedExports: {
    requireCompany: async () => company(),
    getCurrentUser: async () => ({ isAdmin: false }),
    getCompanyAccess: async () => ({ company: company(), role, user: { id: 'u1' }, memberId: 1 }),
    forbiddenResponse: (message?: string) => NextResponse.json({ error: message ?? 'Acesso negado' }, { status: 403 }),
  },
})
mockModule('@/lib/db', { namedExports: { db: dbProxy } })

type Harness = { pg: { exec: (sql: string) => Promise<unknown>; query: <T>(sql: string) => Promise<{ rows: T[] }> }; db: Record<string, unknown>; close: () => Promise<void> }
let harness: Harness
let route: typeof import('../src/app/api/settings/route')

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = await createSacTestDatabase([companies, settings]) as unknown as Harness
  activeDb = harness.db
  route = await import('../src/app/api/settings/route')
  const insertable = harness.db as unknown as { insert: (table: unknown) => { values: (row: unknown) => Promise<unknown> } }
  for (const id of [1, 2]) await insertable.insert(companies).values({ id, name: `Empresa ${id}`, slug: `empresa-${id}` })
})
after(async () => { activeDb = null; await harness.close() })
beforeEach(() => { companyId = 1; role = 'admin' })

const put = (body: unknown) => route.PUT(new Request('http://localhost/api/settings', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}) as never)
const stored = async (id: number) => {
  const { rows } = await harness.pg.query<{ home_layout: string | null }>(`select home_layout from settings where company_id = ${id}`)
  return rows.length ? rows[0]!.home_layout : 'SEM LINHA'
}

describe('PUT /api/settings com homeLayout', () => {
  test('GET sem configuração salva devolve homeLayout nulo (a tela de hoje)', async () => {
    const response = await route.GET()
    assert.equal(response.status, 200)
    assert.equal((await response.json()).homeLayout, null)
  })

  test('admin grava atendimento e vendas; a resposta e a leitura seguinte mostram o valor', async () => {
    for (const layout of ['atendimento', 'vendas'] as const) {
      const response = await put({ homeLayout: layout })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).homeLayout, layout)
      assert.equal(await stored(1), layout)
      assert.equal((await (await route.GET()).json()).homeLayout, layout)
    }
  })

  test('admin volta ao padrão atual gravando null', async () => {
    await put({ homeLayout: 'vendas' })
    const response = await put({ homeLayout: null })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).homeLayout, null)
    assert.equal(await stored(1), null)
  })

  test('valor inválido é recusado com 400 e nada muda no banco', async () => {
    await put({ homeLayout: 'vendas' })
    for (const invalid of ['xyz', 'ATENDIMENTO', ' vendas', '', 123, true, {}, [], ['vendas']]) {
      const response = await put({ homeLayout: invalid })
      assert.equal(response.status, 400, `esperava 400 para ${JSON.stringify(invalid)}`)
      assert.match((await response.json()).error, /tela inicial/i)
      assert.equal(await stored(1), 'vendas')
    }
  })

  test('só admin da empresa grava: membro recebe 403 e o valor não muda', async () => {
    await put({ homeLayout: 'atendimento' })
    role = 'membro'
    for (const layout of ['vendas', null]) {
      const response = await put({ homeLayout: layout })
      assert.equal(response.status, 403)
      assert.equal(await stored(1), 'atendimento')
    }
  })

  test('salvar outros campos sem mandar homeLayout não apaga a escolha', async () => {
    await put({ homeLayout: 'vendas' })
    const response = await put({ brevoSenderName: 'SAC Teste' })
    assert.equal(response.status, 200)
    assert.equal(await stored(1), 'vendas')
    assert.equal((await (await route.GET()).json()).brevoSenderName, 'SAC Teste')
  })

  test('isolamento: a escolha de uma empresa não muda a de outra', async () => {
    await put({ homeLayout: 'atendimento' })
    companyId = 2
    await put({ homeLayout: 'vendas' })
    assert.equal(await stored(1), 'atendimento')
    assert.equal(await stored(2), 'vendas')
    companyId = 1
    assert.equal((await (await route.GET()).json()).homeLayout, 'atendimento')
  })

  test('valor desconhecido que já esteja no banco aparece como padrão atual (nulo) na leitura', async () => {
    await harness.pg.exec(`update settings set home_layout = 'lixo' where company_id = 1`)
    assert.equal((await (await route.GET()).json()).homeLayout, null)
  })
})

describe('migração 0056 e ensureSchema', () => {
  const migration = fs.readFileSync(new URL('../drizzle/0056_home_layout.sql', import.meta.url), 'utf8')
  const ensureSchemaSource = fs.readFileSync(new URL('../src/lib/db/index.ts', import.meta.url), 'utf8')

  test('o SQL roda duas vezes sem erro, a coluna nasce nula e o CHECK recusa valor fora de atendimento, vendas e nulo', async () => {
    const { createSacTestDatabase } = await import('./sac-test-pglite')
    const scratch = await createSacTestDatabase([]) as unknown as Harness
    try {
      await scratch.pg.exec(`create table settings (id serial primary key, company_id integer not null)`)
      await scratch.pg.exec(`insert into settings (company_id) values (1)`)
      await scratch.pg.exec(migration)
      await scratch.pg.exec(migration)
      const { rows } = await scratch.pg.query<{ home_layout: string | null }>(`select home_layout from settings`)
      assert.deepEqual(rows, [{ home_layout: null }])
      await scratch.pg.exec(`update settings set home_layout = 'atendimento'`)
      await scratch.pg.exec(`update settings set home_layout = 'vendas'`)
      await scratch.pg.exec(`update settings set home_layout = null`)
      await assert.rejects(scratch.pg.exec(`update settings set home_layout = 'qualquer'`), /settings_home_layout_check/)
      const { rows: constraints } = await scratch.pg.query<{ conname: string }>(`select conname from pg_constraint where conrelid = 'settings'::regclass and conname = 'settings_home_layout_check'`)
      assert.equal(constraints.length, 1, 'uma regra só, com nome estável')
    } finally {
      await scratch.close()
    }
  })

  test('ensureSchema aplica o mesmo SQL da migração, no bloco sequencial (antes de qualquer leitura de settings)', () => {
    assert.match(ensureSchemaSource, /ALTER TABLE settings ADD COLUMN IF NOT EXISTS home_layout TEXT/)
    assert.match(ensureSchemaSource, /conname = 'settings_home_layout_check' AND conrelid = 'settings'::regclass/)
    assert.match(ensureSchemaSource, /CHECK \(home_layout IS NULL OR home_layout IN \('atendimento', 'vendas'\)\)/)
    assert.match(migration, /ADD COLUMN IF NOT EXISTS home_layout TEXT/)
    assert.match(migration, /CHECK \(home_layout IS NULL OR home_layout IN \('atendimento', 'vendas'\)\)/)
    // O lote best-effort começa em `await Promise.allSettled([`; a coluna tem de vir antes dele.
    const column = ensureSchemaSource.indexOf('ALTER TABLE settings ADD COLUMN IF NOT EXISTS home_layout TEXT')
    const batch = ensureSchemaSource.indexOf('await Promise.allSettled([')
    assert.ok(column > 0 && batch > 0 && column < batch)
  })
})
