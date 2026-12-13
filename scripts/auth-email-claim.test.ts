// Passo 2.1 de getCurrentCompany (reconhecer membro ativo pelo e-mail) contra
// PostgreSQL descartável (PGlite). Nunca toca DATABASE_URL.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/auth-email-claim.test.ts
//
// Defeito coberto: o passo 2.1 aceitava conta com e-mail NÃO verificado e
// regravava stackAuthUserId de todos os membros ativos daquele e-mail, inclusive
// os já vinculados a outra conta. Quem conseguisse uma sessão Stack Auth com o
// e-mail de um membro entrava na empresa dele, com o cargo dele, e desvinculava
// o dono legítimo.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { companies, companyMembers } from '@/lib/db/schema'

const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')))
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (specifier: string, options: { namedExports: Record<string, unknown> }) => void
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

type FakeUser = { id: string; primaryEmail: string | null; primaryEmailVerified: boolean; displayName: string | null }
let currentUser: FakeUser | null = null
// Fila opcional: cada chamada a getUser consome um usuário (simula requisições de contas diferentes em paralelo).
let userQueue: FakeUser[] = []
let activeDb: Record<string, unknown> | null = null
const dbProxy = new Proxy<Record<string, unknown>>({}, {
  get(_target, prop) {
    if (!activeDb) throw new Error(`Banco de teste ainda não iniciado (${String(prop)})`)
    const value = activeDb[prop as keyof typeof activeDb]
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(activeDb) : value
  },
})

mockModule('@/lib/db', { namedExports: { db: dbProxy } })
mockModule('@/stack', { namedExports: { stackServerApp: { getUser: async () => userQueue.shift() ?? currentUser } } })
mockModule('next/headers', {
  namedExports: {
    cookies: async () => ({ get: () => undefined, delete: () => undefined }),
    headers: async () => ({ get: () => null }),
  },
})
mockModule('@/lib/agent-session', {
  namedExports: {
    verifyAgentSessionCookie: async () => null,
    verifyTenantSelectionCookie: async () => null,
  },
})

type Harness = { db: import('drizzle-orm/pglite').PgliteDatabase; close: () => Promise<void> }
let harness: Harness
let auth: typeof import('../src/lib/auth')

const VICTIM_COMPANY = 10
const OTHER_COMPANY = 11

async function memberRows() {
  return harness.db.select().from(companyMembers).orderBy(companyMembers.id) as Promise<Array<typeof companyMembers.$inferSelect>>
}

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([companies, companyMembers])) as unknown as Harness
  activeDb = harness.db as unknown as Record<string, unknown>
  auth = await import('../src/lib/auth')
})
after(async () => { await harness.close() })

beforeEach(async () => {
  await harness.db.delete(companyMembers)
  await harness.db.delete(companies)
  await harness.db.insert(companies).values([
    { id: VICTIM_COMPANY, name: 'Empresa da vítima', slug: 'empresa-vitima' },
    { id: OTHER_COMPANY, name: 'Outra empresa', slug: 'outra-empresa' },
  ])
  currentUser = null
  userQueue = []
})

describe('getCurrentCompany passo 2.1 (membro ativo reconhecido por e-mail)', () => {
  test('e-mail NÃO verificado não entra na empresa nem vincula o membro', async () => {
    await harness.db.insert(companyMembers).values({ id: 1, companyId: VICTIM_COMPANY, email: 'vitima@exemplo.com', name: 'Vítima', role: 'admin', status: 'ativo', stackAuthUserId: null })
    currentUser = { id: 'atacante', primaryEmail: 'Vitima@Exemplo.com', primaryEmailVerified: false, displayName: 'Atacante' }

    const company = await auth.getCurrentCompany()
    assert.notEqual(company?.id, VICTIM_COMPANY)
    const [row] = await memberRows()
    assert.equal(row.stackAuthUserId, null)
  })

  test('e-mail verificado entra e vincula só o registro encontrado', async () => {
    await harness.db.insert(companyMembers).values([
      { id: 1, companyId: VICTIM_COMPANY, email: ' membro@exemplo.com ', name: 'Membro', role: 'membro', status: 'ativo', stackAuthUserId: null },
      { id: 2, companyId: OTHER_COMPANY, email: 'membro@exemplo.com', name: 'Membro', role: 'admin', status: 'ativo', stackAuthUserId: null },
    ])
    currentUser = { id: 'dono-legitimo', primaryEmail: 'MEMBRO@exemplo.com', primaryEmailVerified: true, displayName: 'Membro' }

    const company = await auth.getCurrentCompany()
    assert.equal(company?.id, VICTIM_COMPANY)
    const rows = await memberRows()
    assert.equal(rows.find(r => r.id === 1)?.stackAuthUserId, 'dono-legitimo')
    assert.equal(rows.find(r => r.id === 2)?.stackAuthUserId, null, 'o UPDATE não pode varrer todos os registros do e-mail')

    const access = await auth.getCompanyAccess()
    assert.equal(access.role, 'membro')
    assert.equal(access.memberId, 1)
  })

  test('registro já vinculado a outra conta não é revinculado, mesmo com e-mail verificado', async () => {
    await harness.db.insert(companyMembers).values({ id: 1, companyId: VICTIM_COMPANY, email: 'vitima@exemplo.com', name: 'Vítima', role: 'admin', status: 'ativo', stackAuthUserId: 'dono-original' })
    currentUser = { id: 'outra-conta', primaryEmail: 'vitima@exemplo.com', primaryEmailVerified: true, displayName: 'Outra conta' }

    const company = await auth.getCurrentCompany()
    assert.notEqual(company?.id, VICTIM_COMPANY)
    const [row] = await harness.db.select().from(companyMembers).where(eq(companyMembers.id, 1)) as Array<typeof companyMembers.$inferSelect>
    assert.equal(row.stackAuthUserId, 'dono-original')
  })

  test('o dono original continua entrando pelo vínculo de id (passo 2), sem depender do e-mail', async () => {
    await harness.db.insert(companyMembers).values({ id: 1, companyId: VICTIM_COMPANY, email: 'vitima@exemplo.com', name: 'Vítima', role: 'admin', status: 'ativo', stackAuthUserId: 'dono-original' })
    currentUser = { id: 'dono-original', primaryEmail: 'vitima@exemplo.com', primaryEmailVerified: false, displayName: 'Vítima' }

    const company = await auth.getCurrentCompany()
    assert.equal(company?.id, VICTIM_COMPANY)
  })

  test('corrida: requisições simultâneas do MESMO membro no primeiro login caem todas na mesma empresa', async () => {
    await harness.db.insert(companyMembers).values({ id: 1, companyId: VICTIM_COMPANY, email: 'membro@exemplo.com', name: 'Membro', role: 'membro', status: 'ativo', stackAuthUserId: null })
    currentUser = { id: 'dono-legitimo', primaryEmail: 'membro@exemplo.com', primaryEmailVerified: true, displayName: 'Membro' }

    const results = await Promise.all(Array.from({ length: 10 }, () => auth.getCurrentCompany()))
    assert.deepEqual(results.map(c => c?.id), Array(10).fill(VICTIM_COMPANY))
    const companyIds = (await harness.db.select().from(companies).orderBy(companies.id)).map(c => c.id)
    assert.deepEqual(companyIds, [VICTIM_COMPANY, OTHER_COMPANY], 'nenhuma empresa fantasma criada pelo passo 6')
    const [row] = await memberRows()
    assert.equal(row.stackAuthUserId, 'dono-legitimo')
  })

  test('corrida perdida para OUTRA conta não entra (falha fechado)', async () => {
    await harness.db.insert(companyMembers).values({ id: 1, companyId: VICTIM_COMPANY, email: 'membro@exemplo.com', name: 'Membro', role: 'membro', status: 'ativo', stackAuthUserId: null })
    const userA = { id: 'conta-a', primaryEmail: 'membro@exemplo.com', primaryEmailVerified: true, displayName: 'A' }
    const userB = { id: 'conta-b', primaryEmail: 'membro@exemplo.com', primaryEmailVerified: true, displayName: 'B' }
    userQueue = [userA, userB]
    const [ra, rb] = await Promise.all([auth.getCurrentCompany(), auth.getCurrentCompany()])
    const [row] = await memberRows()
    const winners = [ra?.id, rb?.id].filter(id => id === VICTIM_COMPANY)
    assert.equal(winners.length, 1, 'só a conta que gravou o vínculo entra')
    assert.ok(row.stackAuthUserId === 'conta-a' || row.stackAuthUserId === 'conta-b')
  })
})
