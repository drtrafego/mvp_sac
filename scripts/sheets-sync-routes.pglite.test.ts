// Testes de integração PGlite das rotas /api/settings/sheets/* e /api/cron/sync-sheets (Fatia 5).
// Nunca toca DATABASE_URL.
// Uso: node_modules/.bin/tsx --test --experimental-test-module-mocks --test-concurrency=1 scripts/sheets-sync-routes.pglite.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, describe, mock, test } from 'node:test'
import { and, eq, sql, type SQLWrapper } from 'drizzle-orm'
import { NextRequest, NextResponse } from 'next/server'
import {
  companies,
  companyPauseSwitches,
  recoveryLeads,
  sacAuditEvents,
  sheetsIntegrations,
  syncCursors,
} from '../src/lib/db/schema'

const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')))
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (specifier: string, options: { namedExports?: Record<string, unknown>; defaultExport?: unknown }) => void
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

class MockAuthError extends Error {
  readonly status = 401
}
class MockForbiddenError extends Error {
  readonly status = 403
}

let currentCompanyId = 1
let authMode: 'admin' | 'platform_admin' | 'forbidden' | 'anon' = 'admin'
let activeDb: Record<string, unknown> | null = null
type TestTransaction = { execute: (query: SQLWrapper) => Promise<unknown> }
const dbProxy = new Proxy<Record<string, unknown>>(
  {},
  {
    get(_target, prop) {
      if (!activeDb) throw new Error(`Banco de teste ainda não iniciado (${String(prop)})`)
      if (prop === 'batch') {
        const transactionalDb = activeDb as unknown as { transaction: <T>(run: (tx: TestTransaction) => Promise<T>) => Promise<T> }
        return (queries: SQLWrapper[]) => transactionalDb.transaction(async tx => {
          const results = []
          for (const query of queries) results.push(await tx.execute(query.getSQL()))
          return results
        })
      }
      const value = activeDb[prop as keyof typeof activeDb]
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(activeDb) : value
    },
  },
)

// Mock de advisory lock via postgres
let lockGrant = true
const lockQueries: Array<{ sql: string; keys: unknown[] }> = []
let lockEnded = false
function mockPostgresFactory() {
  lockEnded = false
  const client = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const queryText = strings.join('?')
    lockQueries.push({ sql: queryText, keys: values })
    if (queryText.includes('pg_try_advisory_lock')) {
      return Promise.resolve([{ locked: lockGrant }])
    }
    return Promise.resolve([])
  }
  client.end = async () => {
    lockEnded = true
  }
  return client
}

// Mock controlado do cliente Google Sheets (zero rede)
let mockConfigured = true
let mockServiceEmail: string | null = 'sheets-bot@exemplo.invalid'
let mockMetaHandler: (spreadsheetId: string) => Promise<{ title: string; tabs: string[] }> = async (id) => ({
  title: `Planilha ${id.slice(0, 6)}`,
  tabs: ['Leads', 'Backup'],
})

let mockFetchHandler: (spreadsheetId: string, range: string) => Promise<string[][]> = async () => []

const realExtractSpreadsheetId = (raw: string): string | null => {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const urlMatch = trimmed.match(/^(?:https?:\/\/)?docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{20,128})(?:[/?#].*)?$/i)
  if (urlMatch) return urlMatch[1]
  if (/^[a-zA-Z0-9_-]{20,128}$/.test(trimmed)) return trimmed
  return null
}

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
        user: { id: `user-admin-${currentCompanyId}`, displayName: 'Admin Teste', primaryEmail: 'admin@exemplo.invalid' },
        role: authMode,
        memberId: currentCompanyId,
      }
    },
  },
})
mockModule('@/lib/db', { namedExports: { db: dbProxy } })
mockModule(localRequire.resolve('postgres'), { defaultExport: mockPostgresFactory })
mockModule('postgres', { defaultExport: mockPostgresFactory })
class MockGoogleSheetsError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message) }
}

mockModule('@/lib/google-sheets', {
  namedExports: {
    SHEETS_READONLY_SCOPE: 'https://www.googleapis.com/auth/spreadsheets.readonly',
    getSheetsServiceAccountEmail: () => mockServiceEmail,
    isGoogleSheetsConfigured: () => mockConfigured,
    extractSpreadsheetId: realExtractSpreadsheetId,
    GoogleSheetsError: MockGoogleSheetsError,
    getSpreadsheetMeta: async (spreadsheetId: string) => {
      const meta = await mockMetaHandler(spreadsheetId)
      const titles = new Set([...meta.tabs, 'Leads', 'Leads 2', 'Aba1', 'Principal'])
      return { ...meta, grid: Array.from(titles, title => ({ title, rowCount: 110, columnCount: 30 })) }
    },
    fetchSheetData: async (spreadsheetId: string, range: string) => {
      const rows = await mockFetchHandler(spreadsheetId, range)
      const window = range.match(/!A(\d+):[A-Z]+(\d+)$/)
      return window ? rows.slice(Number(window[1]) - 1, Number(window[2])) : rows
    },
  },
})

type Harness = {
  db: {
    insert: (...args: unknown[]) => unknown
    select: (...args: unknown[]) => unknown
    update: (...args: unknown[]) => unknown
    delete: (...args: unknown[]) => unknown
    execute: (...args: unknown[]) => unknown
  }
  close: () => Promise<void>
}

const originalDatabaseUrl = process.env.DATABASE_URL
const originalCompanyMap = process.env.GOOGLE_SHEETS_COMPANY_MAP
let harness: Harness
let sheetsRoute: typeof import('../src/app/api/settings/sheets/route')
let sheetsIdRoute: typeof import('../src/app/api/settings/sheets/[id]/route')
let sheetsTestRoute: typeof import('../src/app/api/settings/sheets/test/route')
let sheetsSyncRoute: typeof import('../src/app/api/settings/sheets/sync/route')
let cronRoute: typeof import('../src/app/api/cron/sync-sheets/route')
let syncLib: typeof import('../src/lib/sheets-sync')

const SHEET_A1 = '1SheetAlfaPrimary000000000000000000000001'
const SHEET_A2 = '1SheetAlfaSecond0000000000000000000000002'
const SHEET_B1 = '1SheetBetaPrimary000000000000000000000003'
const SHEET_ERR = '1SheetForbidden00000000000000000000000004'
const SHEET_LONG = '1SheetLongCron00000000000000000000000008'
const SHEET_SHORT = '1SheetSmallCron0000000000000000000000009'
const COMPANY_MAP = JSON.stringify({ 1: [SHEET_A1, SHEET_A2, SHEET_ERR, SHEET_LONG], 2: [SHEET_B1, SHEET_SHORT] })
const NOT_RELEASED = 'Planilha ainda não liberada pelo administrador do sistema.'

function jsonReq(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

before(async () => {
  process.env.DATABASE_URL = 'postgres://mock-lock-only/ficticio'
  process.env.GOOGLE_SHEETS_COMPANY_MAP = COMPANY_MAP
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([
    companies,
    sheetsIntegrations,
    syncCursors,
    recoveryLeads,
    sacAuditEvents,
    companyPauseSwitches,
  ])) as unknown as Harness
  activeDb = harness.db as unknown as Record<string, unknown>

  sheetsRoute = await import('../src/app/api/settings/sheets/route')
  sheetsIdRoute = await import('../src/app/api/settings/sheets/[id]/route')
  sheetsTestRoute = await import('../src/app/api/settings/sheets/test/route')
  sheetsSyncRoute = await import('../src/app/api/settings/sheets/sync/route')
  cronRoute = await import('../src/app/api/cron/sync-sheets/route')
  syncLib = await import('../src/lib/sheets-sync')

  const dbTyped = harness.db as unknown as typeof import('../src/lib/db').db
  await dbTyped.insert(companies).values([
    { id: 1, name: 'Empresa Alfa Teste', slug: 'empresa-alfa' },
    { id: 2, name: 'Empresa Beta Teste', slug: 'empresa-beta' },
  ])
})

after(async () => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = originalDatabaseUrl
  if (originalCompanyMap === undefined) delete process.env.GOOGLE_SHEETS_COMPANY_MAP
  else process.env.GOOGLE_SHEETS_COMPANY_MAP = originalCompanyMap
  await harness.close()
})

describe('CRUD /api/settings/sheets com isolamento multi-tenant e RBAC', () => {
  test('bloqueia 401 sem login e 403 para membro comum em todas as rotas', async () => {
    authMode = 'anon'
    assert.equal((await sheetsRoute.GET()).status, 401)
    assert.equal((await sheetsRoute.POST(jsonReq('http://localhost/api/settings/sheets', 'POST', { spreadsheetUrl: SHEET_A1 }))).status, 401)
    assert.equal((await sheetsTestRoute.POST(jsonReq('http://localhost/api/settings/sheets/test', 'POST', { spreadsheetUrl: SHEET_A1 }))).status, 401)
    assert.equal((await sheetsSyncRoute.POST(jsonReq('http://localhost/api/settings/sheets/sync', 'POST', {}))).status, 401)
    assert.equal((await sheetsIdRoute.PATCH(jsonReq('http://localhost/api/settings/sheets/1', 'PATCH', { isActive: false }), { params: Promise.resolve({ id: '1' }) })).status, 401)
    assert.equal((await sheetsIdRoute.DELETE(jsonReq('http://localhost/api/settings/sheets/1', 'DELETE'), { params: Promise.resolve({ id: '1' }) })).status, 401)

    authMode = 'forbidden'
    const memberGet = await sheetsRoute.GET()
    assert.equal(memberGet.status, 403)
    assert.equal((await memberGet.text()).includes(mockServiceEmail!), false)
    assert.equal((await sheetsRoute.POST(jsonReq('http://localhost/api/settings/sheets', 'POST', { spreadsheetUrl: SHEET_A1 }))).status, 403)
    assert.equal((await sheetsTestRoute.POST(jsonReq('http://localhost/api/settings/sheets/test', 'POST', { spreadsheetUrl: SHEET_A1 }))).status, 403)
    assert.equal((await sheetsSyncRoute.POST(jsonReq('http://localhost/api/settings/sheets/sync', 'POST', {}))).status, 403)
    assert.equal((await sheetsIdRoute.PATCH(jsonReq('http://localhost/api/settings/sheets/1', 'PATCH', { isActive: false }), { params: Promise.resolve({ id: '1' }) })).status, 403)
    assert.equal((await sheetsIdRoute.DELETE(jsonReq('http://localhost/api/settings/sheets/1', 'DELETE'), { params: Promise.resolve({ id: '1' }) })).status, 403)

    authMode = 'platform_admin'
    assert.equal((await (await sheetsRoute.GET()).json()).serviceAccountEmail, null)
    authMode = 'admin'
  })

  test('POST cria integração, bloqueia duplicata na mesma empresa (409) e isola entre empresas (404 em sync/patch/delete)', async () => {
    currentCompanyId = 1
    mockMetaHandler = async () => ({ title: 'Planilha Leads Alfa', tabs: ['Leads', 'Arquivo'] })

    const createRes = await sheetsRoute.POST(
      jsonReq('http://localhost/api/settings/sheets', 'POST', {
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${SHEET_A1}/edit#gid=0`,
        sheetName: 'Leads',
      }),
    )
    assert.equal(createRes.status, 201)
    const created = await createRes.json()
    assert.equal(created.ok, true)
    assert.equal(created.integration.spreadsheetId, SHEET_A1)
    assert.equal(created.integration.sheetName, 'Leads')
    assert.equal(created.integration.title, 'Planilha Leads Alfa')

    // Duplicata na mesma empresa -> 409
    const dupRes = await sheetsRoute.POST(
      jsonReq('http://localhost/api/settings/sheets', 'POST', {
        spreadsheetUrl: SHEET_A1,
        sheetName: 'Leads',
      }),
    )
    assert.equal(dupRes.status, 409)

    // GET retorna serviceAccountEmail, configured e somente integrações da empresa 1
    const getRes = await sheetsRoute.GET()
    assert.equal(getRes.status, 200)
    const getPayload = await getRes.json()
    assert.equal(getPayload.serviceAccountEmail, 'sheets-bot@exemplo.invalid')
    assert.equal(getPayload.configured, true)
    assert.equal(getPayload.integrations.length, 1)

    // Empresa B tenta sincronizar, pausar e remover integração da empresa A -> 404
    currentCompanyId = 2
    const syncForeign = await sheetsSyncRoute.POST(
      jsonReq('http://localhost/api/settings/sheets/sync', 'POST', { integrationId: created.integration.id }),
    )
    assert.equal(syncForeign.status, 404)

    const patchForeign = await sheetsIdRoute.PATCH(
      jsonReq(`http://localhost/api/settings/sheets/${created.integration.id}`, 'PATCH', { isActive: false }),
      { params: Promise.resolve({ id: String(created.integration.id) }) },
    )
    assert.equal(patchForeign.status, 404)

    const deleteForeign = await sheetsIdRoute.DELETE(
      jsonReq(`http://localhost/api/settings/sheets/${created.integration.id}`, 'DELETE'),
      { params: Promise.resolve({ id: String(created.integration.id) }) },
    )
    assert.equal(deleteForeign.status, 404)

    // Empresa A pausa e reativa a própria integração
    currentCompanyId = 1
    const pauseRes = await sheetsIdRoute.PATCH(
      jsonReq(`http://localhost/api/settings/sheets/${created.integration.id}`, 'PATCH', { isActive: false }),
      { params: Promise.resolve({ id: String(created.integration.id) }) },
    )
    assert.equal(pauseRes.status, 200)
    assert.equal((await pauseRes.json()).integration.isActive, false)

    const resumeRes = await sheetsIdRoute.PATCH(
      jsonReq(`http://localhost/api/settings/sheets/${created.integration.id}`, 'PATCH', { isActive: true }),
      { params: Promise.resolve({ id: String(created.integration.id) }) },
    )
    assert.equal(resumeRes.status, 200)
    assert.equal((await resumeRes.json()).integration.isActive, true)
  })

  test('POST /api/settings/sheets/test devolve prévia sem gravar leads no banco', async () => {
    currentCompanyId = 1
    mockMetaHandler = async () => ({ title: 'Planilha Prévia', tabs: ['Principal', 'Outros'] })
    mockFetchHandler = async () => [
      ['full_name', 'phone_number', 'email'],
      ['Clara Prévia', '11999998888', 'clara.previa@exemplo.invalid'],
      ['Lead Teste', '11999997777', 'test@meta.com'],
    ]

    const res = await sheetsTestRoute.POST(
      jsonReq('http://localhost/api/settings/sheets/test', 'POST', {
        spreadsheetUrl: SHEET_A1,
        sheetName: 'Principal',
      }),
    )
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.equal(data.ok, true)
    assert.deepEqual(data, {
      ok: true,
      leadsEncontrados: 1,
      cabecalhosMapeados: ['name', 'phone', 'email'],
    })

    const dbTyped = harness.db as unknown as typeof import('../src/lib/db').db
    const leads = await dbTyped.select().from(recoveryLeads)
    assert.equal(leads.length, 0)

    // Quando credenciais Google não estão configuradas, /test retorna 503 e GET retorna configured: false
    mockConfigured = false
    mockServiceEmail = null
    try {
      const unconfiguredTest = await sheetsTestRoute.POST(
        jsonReq('http://localhost/api/settings/sheets/test', 'POST', { spreadsheetUrl: SHEET_A1 }),
      )
      assert.equal(unconfiguredTest.status, 503)
      const unconfiguredGet = await (await sheetsRoute.GET()).json()
      assert.equal(unconfiguredGet.configured, false)
      assert.equal(unconfiguredGet.serviceAccountEmail, null)
    } finally {
      mockConfigured = true
      mockServiceEmail = 'sheets-bot@exemplo.invalid'
    }
  })
})

describe('Sync sequencial, deduplicação por telefone normalizado e histórico', () => {
  test('duas planilhas da mesma empresa deduplicam pelo telefone normalizado, salvam form_data/cargo/meta_form_id/leadgen_id e gravam evento lead_form_submitted', async () => {
    currentCompanyId = 1
    mockMetaHandler = async () => ({ title: 'Planilha Alfa 2', tabs: ['Leads 2'] })
    const secondRes = await sheetsRoute.POST(
      jsonReq('http://localhost/api/settings/sheets', 'POST', {
        spreadsheetUrl: SHEET_A2,
        sheetName: 'Leads 2',
      }),
    )
    assert.equal(secondRes.status, 201)

    mockFetchHandler = async (spreadsheetId) => {
      if (spreadsheetId === SHEET_A1) {
        return [
          [
            'id', 'created_time', 'campaign_name', 'adset_name', 'ad_name',
            'campaign_id', 'adset_id', 'ad_id', 'form_id', 'form_name',
            'is_organic', 'platform', 'full_name', 'phone_number', 'email',
            'company_name', 'job_title', '_Qual seu interesse?',
          ],
          [
            'l:700001', '2026-12-10T12:00:00Z', 'Campanha A', 'Conjunto A', 'Anúncio A',
            '1001', '2001', '3001', '4001', 'Form A',
            'false', 'fb', 'Maria Alfa', '+55 (11) 99123-4567', 'maria.alfa@exemplo.invalid',
            'Alfa Ltda', 'Gerente', 'Consultoria',
          ],
        ]
      }
      if (spreadsheetId === SHEET_A2) {
        return [
          ['full_name', 'phone_number', 'email', 'job_title'],
          // Mesmo celular com DDD local e sem o nono dígito.
          ['Maria Alfa Duplicada', '(11) 9123-4567', 'outro.email@exemplo.invalid', 'Outro Cargo'],
          // Lead novo distinto
          ['Pedro Alfa', '11998887766', 'pedro.alfa@exemplo.invalid', 'Diretor'],
        ]
      }
      return []
    }

    const syncRes = await sheetsSyncRoute.POST(
      jsonReq('http://localhost/api/settings/sheets/sync', 'POST', {}),
    )
    assert.equal(syncRes.status, 200)
    const syncData = await syncRes.json()
    assert.equal(syncData.ok, true)
    assert.equal(syncData.created, 2)
    assert.equal(syncData.skipped, 1)
    assert.equal(syncData.total, 3)

    const dbTyped = harness.db as unknown as typeof import('../src/lib/db').db
    const leads = await dbTyped
      .select()
      .from(recoveryLeads)
      .where(eq(recoveryLeads.companyId, 1))
    assert.equal(leads.length, 2)

    const maria = leads.find(l => l.email === 'maria.alfa@exemplo.invalid')
    assert.ok(maria)
    assert.equal(maria.jobTitle, 'Gerente')
    assert.equal(maria.company, 'Alfa Ltda')
    assert.equal(maria.metaFormId, '4001')
    assert.equal(maria.metaLeadgenId, '700001')
    assert.equal(maria.metaFormName, 'Form A')
    assert.equal(maria.utmCampaign, 'Campanha A')
    assert.equal(maria.adsetName, 'Conjunto A')
    assert.equal(maria.adName, 'Anúncio A')
    assert.equal(maria.formData?.['Qual seu interesse?'], 'Consultoria')
    assert.equal(maria.formData?._is_organic, false)
    assert.equal(maria.formData?._platform, 'fb')
    assert.equal(maria.formData?._sheet_name, 'Leads')
    assert.ok(maria.notes?.includes('2026-12-10T12:00:00Z'))

    // Evento lead_form_submitted gravado no histórico
    const events = await dbTyped
      .select()
      .from(sacAuditEvents)
      .where(and(eq(sacAuditEvents.companyId, 1), eq(sacAuditEvents.type, 'lead_form_submitted')))
    assert.equal(events.length, 2)

    // Remover uma integração NÃO apaga leads já importados
    const secondIntegrationId = (await secondRes.json()).integration.id
    const delRes = await sheetsIdRoute.DELETE(
      jsonReq(`http://localhost/api/settings/sheets/${secondIntegrationId}`, 'DELETE'),
      { params: Promise.resolve({ id: String(secondIntegrationId) }) },
    )
    assert.equal(delRes.status, 200)

    const leadsAfterDelete = await dbTyped
      .select()
      .from(recoveryLeads)
      .where(eq(recoveryLeads.companyId, 1))
    assert.equal(leadsAfterDelete.length, 2)
  })

  test('só associa respostas pelo telefone da mesma empresa e contabiliza colisões de unicidade', async (t) => {
    currentCompanyId = 1
    const dbTyped = harness.db as unknown as typeof import('../src/lib/db').db
    const [a1] = await dbTyped.select().from(sheetsIntegrations)
      .where(and(eq(sheetsIntegrations.companyId, 1), eq(sheetsIntegrations.spreadsheetId, SHEET_A1)))
    const [maria] = await dbTyped.select().from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, 1), eq(recoveryLeads.metaLeadgenId, '700001')))

    await dbTyped.insert(companyPauseSwitches).values({
      companyId: 1, scope: 'all', active: true, pausedAt: new Date(), pausedBy: 'admin-teste',
    })
    t.after(async () => { await dbTyped.delete(companyPauseSwitches).where(eq(companyPauseSwitches.companyId, 1)) })

    mockFetchHandler = async () => [
      ['id', 'full_name', 'phone_number', 'email', 'Resposta'],
      ['l:700001', 'Outro telefone', '11911112222', 'maria.outro@exemplo.invalid', 'Resposta de outro telefone'],
      ['l:700009', 'Carla Email', '', 'Carla.Email@Exemplo.Invalid', 'Resposta de Carla'],
      ['l:700010', 'Outra pessoa', '', 'carla.email@exemplo.invalid', 'Resposta sem telefone'],
      ['l:700011', 'E-mail compartilhado', '21998882222', maria.email!, 'Resposta do novo lead'],
    ]

    const res = await sheetsSyncRoute.POST(
      jsonReq('http://localhost/api/settings/sheets/sync', 'POST', { integrationId: a1.id }),
    )
    assert.equal(res.status, 200)
    const data = await res.json()
    assert.deepEqual(data, { ok: true, created: 2, skipped: 0, conflicts: 2, total: 4 })
    const [saved] = await dbTyped.select().from(recoveryLeads).where(eq(recoveryLeads.id, maria.id))
    assert.deepEqual(saved.formData, maria.formData)
    const mariaEvents = await dbTyped.select().from(sacAuditEvents).where(eq(sacAuditEvents.leadId, maria.id))
    assert.equal(mariaEvents.length, 1)
    const [newLead] = await dbTyped.select().from(recoveryLeads).where(eq(recoveryLeads.metaLeadgenId, '700011'))
    assert.equal(newLead.phone, '5521998882222')
    assert.equal(newLead.email, maria.email)
    assert.equal(newLead.formData?.Resposta, 'Resposta do novo lead')

    const [status] = await dbTyped.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, a1.id))
    assert.equal(status.lastSyncError, '2 conflito(s) de identificação.')

    const [carla] = await dbTyped
      .select()
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, 1), eq(recoveryLeads.metaLeadgenId, '700009')))
    assert.ok(carla)
    assert.equal(carla.channel, 'email')
    assert.equal(carla.phone, 'email:carla.email@exemplo.invalid')
    assert.equal(carla.botPaused, true)
    assert.equal(carla.botPausedAll, true)
    assert.equal(carla.formData?.Resposta, 'Resposta de Carla')
    const carlaEvents = await dbTyped.select().from(sacAuditEvents).where(eq(sacAuditEvents.leadId, carla.id))
    assert.equal(carlaEvents.length, 1)

  })
})

describe('GET /api/cron/sync-sheets: autenticação, lock e isolamento de erro 403', () => {
  test('exige Bearer válido (500 sem env, 401 sem header/errado/?secret=), respeita advisory lock 77422003 e isola falha 403 entre empresas', async () => {
    const prevSecret = process.env.CRON_SECRET
    const prevDbUrl = process.env.DATABASE_URL
    try {
      delete process.env.CRON_SECRET
      const resNoEnv = await cronRoute.GET(new NextRequest('http://localhost/api/cron/sync-sheets'))
      assert.equal(resNoEnv.status, 500)

      process.env.CRON_SECRET = 'segredo-cron-ficticio-teste'
      process.env.DATABASE_URL = 'postgres://mock-lock-only/ficticio'

      const resNoAuth = await cronRoute.GET(new NextRequest('http://localhost/api/cron/sync-sheets'))
      assert.equal(resNoAuth.status, 401)

      const resWrong = await cronRoute.GET(
        new NextRequest('http://localhost/api/cron/sync-sheets', {
          headers: { Authorization: 'Bearer errado' },
        }),
      )
      assert.equal(resWrong.status, 401)

      // Nunca aceita ?secret= na URL
      const resQuerySecret = await cronRoute.GET(
        new NextRequest('http://localhost/api/cron/sync-sheets?secret=segredo-cron-ficticio-teste'),
      )
      assert.equal(resQuerySecret.status, 401)

      // Advisory lock já ocupado -> skipped
      lockGrant = false
      lockQueries.length = 0
      const resLocked = await cronRoute.GET(
        new NextRequest('http://localhost/api/cron/sync-sheets', {
          headers: { Authorization: 'Bearer segredo-cron-ficticio-teste' },
        }),
      )
      assert.equal(resLocked.status, 200)
      assert.deepEqual(await resLocked.json(), { ok: true, skipped: 'already_running' })
      assert.equal(lockQueries[0]?.keys[0], 77422003)

      // Cadastra planilha com erro 403 na Empresa 1 e planilha saudável na Empresa 2
      currentCompanyId = 1
      mockMetaHandler = async () => ({ title: 'Planilha Sem Permissão', tabs: ['Aba1'] })
      const errCreate = await sheetsRoute.POST(
        jsonReq('http://localhost/api/settings/sheets', 'POST', { spreadsheetUrl: SHEET_ERR, sheetName: 'Aba1' }),
      )
      assert.equal(errCreate.status, 201)
      const errIntegrationId = (await errCreate.json()).integration.id

      currentCompanyId = 2
      mockMetaHandler = async () => ({ title: 'Planilha Beta Saudável', tabs: ['Leads'] })
      const betaCreate = await sheetsRoute.POST(
        jsonReq('http://localhost/api/settings/sheets', 'POST', { spreadsheetUrl: SHEET_B1, sheetName: 'Leads' }),
      )
      assert.equal(betaCreate.status, 201)
      const betaIntegrationId = (await betaCreate.json()).integration.id

      // Configura erro 403 com uma mensagem longa para SHEET_ERR e sucesso para SHEET_B1.
      mockFetchHandler = async (spreadsheetId) => {
        if (spreadsheetId === SHEET_ERR) {
          throw new Error(`Sem permissão (403). Compartilhe como Leitor. ${'x'.repeat(600)}`)
        }
        if (spreadsheetId === SHEET_B1) {
          return [
            ['full_name', 'phone_number', 'email'],
            ['Lucas Beta', '11991234567', 'lucas.beta@exemplo.invalid'],
          ]
        }
        return []
      }

      lockGrant = true
      lockQueries.length = 0
      const resOk = await cronRoute.GET(
        new NextRequest('http://localhost/api/cron/sync-sheets', {
          headers: { Authorization: 'Bearer segredo-cron-ficticio-teste' },
        }),
      )
      assert.equal(resOk.status, 200)
      const summary = await resOk.json()
      assert.equal(summary.ok, true)
      assert.ok(summary.failed >= 1)
      assert.ok(summary.succeeded >= 1)
      assert.equal(summary.created, 1)
      assert.equal(lockEnded, true)
      assert.ok(lockQueries.some(q => q.sql.includes('pg_advisory_unlock') && q.keys[0] === 77422003))

      const dbTyped = harness.db as unknown as typeof import('../src/lib/db').db
      const [errRow] = await dbTyped
        .select()
        .from(sheetsIntegrations)
        .where(eq(sheetsIntegrations.id, errIntegrationId))
      assert.equal(errRow.lastSyncStatus, 'error')
      assert.equal(errRow.lastSyncError, 'planilha inacessível')

      const [betaRow] = await dbTyped
        .select()
        .from(sheetsIntegrations)
        .where(eq(sheetsIntegrations.id, betaIntegrationId))
      assert.equal(betaRow.lastSyncStatus, 'success')
      assert.equal(betaRow.lastSyncCount, 1)
      assert.equal(betaRow.lastSyncError, null)

      // Empresa 2 recebeu o lead com o mesmo telefone da Empresa 1.
      const betaLeads = await dbTyped
        .select()
        .from(recoveryLeads)
        .where(eq(recoveryLeads.companyId, 2))
      assert.equal(betaLeads.length, 1)
      assert.equal(betaLeads[0].name, 'Lucas Beta')

      // Verifica corte de tempo do cron (budget de 45s)
      let ticks = 0
      const budgetResult = await syncLib.runSheetsSyncCron({
        budgetMs: 100,
        now: () => {
          ticks += 1
          // Na primeira verificação 0ms; depois avança 200ms para forçar corte gracioso
          return new Date(1_700_000_000_000 + (ticks <= 2 ? 0 : 200))
        },
      })
      assert.equal(budgetResult.stoppedEarly, true)
      assert.ok(budgetResult.remaining >= 1)
    } finally {
      if (prevSecret === undefined) delete process.env.CRON_SECRET
      else process.env.CRON_SECRET = prevSecret
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = prevDbUrl
    }
  })
})

const dbClient = () => harness.db as unknown as typeof import('../src/lib/db').db

describe('Regressões da revisão independente', () => {
  test('só a empresa do mapa pode cadastrar, mesmo quando outra empresa tenta primeiro', async (t) => {
    const spreadsheetId = '1SheetClaimRace0000000000000000000000007'
    process.env.GOOGLE_SHEETS_COMPANY_MAP = JSON.stringify({ 1: [spreadsheetId] })
    t.after(() => { process.env.GOOGLE_SHEETS_COMPANY_MAP = COMPANY_MAP })
    let googleCalls = 0
    mockMetaHandler = async () => {
      googleCalls += 1
      return { title: 'Título privado', tabs: ['Leads'] }
    }
    mockFetchHandler = async () => {
      googleCalls += 1
      return [['email'], ['privado@exemplo.invalid']]
    }
    currentCompanyId = 2
    const request = () => jsonReq('http://localhost/settings', 'POST', { spreadsheetUrl: spreadsheetId, sheetName: 'Leads' })
    const denied = [
      await sheetsRoute.POST(request()),
      await sheetsTestRoute.POST(request()),
      await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { spreadsheetId })),
    ]
    for (const res of denied) {
      assert.equal(res.status, 403)
      assert.equal((await res.json()).error, NOT_RELEASED)
    }
    assert.equal(googleCalls, 0)

    currentCompanyId = 1
    const results = await Promise.all([sheetsRoute.POST(request()), sheetsRoute.POST(request())])
    assert.deepEqual(results.map(res => res.status).sort(), [201, 409])
    const otherTab = await sheetsRoute.POST(jsonReq('http://localhost/settings', 'POST', {
      spreadsheetUrl: spreadsheetId, sheetName: 'Backup',
    }))
    assert.equal(otherTab.status, 201)
    assert.equal((await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { spreadsheetId }))).status, 409)
    assert.equal(googleCalls, 2)

    const rows = await dbClient().select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId))
    assert.deepEqual(rows.map(row => row.companyId), [1, 1])
  })

  test('bloqueia legado da empresa errada no sync por ID e no cron sem impedir a empresa autorizada', async (t) => {
    const db = dbClient()
    const spreadsheetId = '1SheetLegacyCollision000000000000000007'
    process.env.GOOGLE_SHEETS_COMPANY_MAP = JSON.stringify({ 2: [spreadsheetId] })
    t.after(() => { process.env.GOOGLE_SHEETS_COMPANY_MAP = COMPANY_MAP })
    const [legacy] = await db.insert(sheetsIntegrations).values({
      spreadsheetId, companyId: 1, title: 'Título privado do registro legado',
    }).returning()
    t.after(async () => { await db.delete(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId)) })
    let googleCalls = 0
    mockMetaHandler = async () => {
      googleCalls += 1
      return { title: 'Título autorizado', tabs: ['Leads'] }
    }
    mockFetchHandler = async () => [['telefone'], ['41996668888']]
    currentCompanyId = 1
    const res = await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { integrationId: legacy.id }))
    assert.equal(res.status, 403)
    assert.equal((await res.json()).error, NOT_RELEASED)

    const cron = await syncLib.runSheetsSyncCron()
    assert.equal(cron.failed, cron.processed)
    assert.ok(cron.failed > 0)
    assert.equal(googleCalls, 0)
    const [status] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, legacy.id))
    assert.equal(status.lastSyncStatus, 'error')
    assert.equal(status.lastSyncError, NOT_RELEASED)
    const listed = await (await sheetsRoute.GET()).text()
    assert.doesNotMatch(listed, /Título privado|1SheetLegacyCollision/)

    currentCompanyId = 2
    const authorized = await sheetsRoute.POST(jsonReq('http://localhost/settings', 'POST', { spreadsheetUrl: spreadsheetId }))
    assert.equal(authorized.status, 201)
    const { integration } = await authorized.json()
    const allowedSync = await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { integrationId: integration.id }))
    assert.equal(allowedSync.status, 200)
    assert.equal((await allowedSync.json()).created, 1)
    assert.equal(googleCalls, 2)
  })

  test('nega acesso com mapa ausente, vazio, inválido ou com o mesmo ID em duas empresas', async (t) => {
    currentCompanyId = 1
    t.after(() => { process.env.GOOGLE_SHEETS_COMPANY_MAP = COMPANY_MAP })
    let googleCalls = 0
    mockMetaHandler = async () => {
      googleCalls += 1
      return { title: 'Título privado', tabs: ['Leads'] }
    }
    mockFetchHandler = async () => {
      googleCalls += 1
      return [['email'], ['privado@exemplo.invalid']]
    }
    for (const value of [undefined, ' ', '{}', '[]', '{', '{"1":[]}', JSON.stringify({ 1: SHEET_A1 }),
      JSON.stringify({ 1: [SHEET_A1], 2: [SHEET_A1] })]) {
      if (value === undefined) delete process.env.GOOGLE_SHEETS_COMPANY_MAP
      else process.env.GOOGLE_SHEETS_COMPANY_MAP = value
      const req = () => jsonReq('http://localhost/settings', 'POST', { spreadsheetUrl: SHEET_A1 })
      assert.equal((await sheetsRoute.POST(req())).status, 403, String(value))
      assert.equal((await sheetsTestRoute.POST(req())).status, 403, String(value))
      assert.equal((await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', {}))).status, 403, String(value))
      assert.equal((await (await sheetsRoute.GET()).json()).hasAuthorizedSpreadsheets, false, String(value))
    }
    assert.equal(googleCalls, 0)
  })

  test('oculta o e-mail em 403 do Google para planilha autorizada', async () => {
    currentCompanyId = 1
    mockFetchHandler = async () => { throw new MockGoogleSheetsError(`Compartilhe com ${mockServiceEmail}`, 403) }
    const res = await sheetsTestRoute.POST(jsonReq('http://localhost/test', 'POST', { spreadsheetUrl: SHEET_A1 }))
    assert.equal(res.status, 403)
    assert.equal((await res.text()).includes(mockServiceEmail!), false)
  })

  test('oculta parâmetros do Drizzle no log, no resultado e no status persistido', async (t) => {
    const [integration] = await dbClient().select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, SHEET_A1))
    const db = dbClient()
    await db.execute(sql`alter table recovery_leads add constraint f5_test_reject_name check (name <> 'PII Fictícia')`)
    const logs = t.mock.method(console, 'error', () => {})
    mockFetchHandler = async () => [
      ['nome', 'telefone', 'email', 'Resposta'],
      ['PII Fictícia', '21998889999', 'pii@exemplo.invalid', 'resposta privada fictícia'],
    ]
    try {
      const result = await syncLib.syncSingleIntegration(integration)
      assert.equal(result.error, 'erro de banco')
      const [status] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, integration.id))
      assert.equal(status.lastSyncError, 'erro de banco')
      assert.ok(logs.mock.calls.length > 0)
      assert.match(JSON.stringify(logs.mock.calls.map(c => c.arguments)), /erro de banco/)
      assert.doesNotMatch(JSON.stringify(logs.mock.calls.map(c => c.arguments)), /params:|PII Fictícia|21998889999|pii@|resposta privada/)
    } finally {
      await db.execute(sql`alter table recovery_leads drop constraint f5_test_reject_name`)
    }
  })

  test('completa só campos vazios em leads existentes de qualquer plataforma', async () => {
    const db = dbClient()
    const [integration] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, SHEET_A1))
    const [existing, existingBlank] = await db.insert(recoveryLeads).values([
      {
        companyId: 1, phone: '+55 (21) 99876-5432', platform: 'checkout', eventType: 'atendimento',
        name: 'Nome preservado', email: 'preservado@exemplo.invalid', company: 'Empresa preservada',
        jobTitle: 'Cargo preservado', formData: { Preferência: 'preservada', Região: '', Confirmado: false },
      },
      { companyId: 1, phone: '5521986543210', platform: 'sac', eventType: 'atendimento', jobTitle: ' ' },
    ]).returning()
    mockFetchHandler = async () => [
      ['nome', 'telefone', 'cargo', 'Preferência', 'Região', 'Confirmado', 'Pergunta', 'email', 'empresa'],
      ['Nome da planilha', '21 99876-5432', 'Outro cargo', 'nova', 'Sul', 'sim', 'Primeira', 'outro@exemplo.invalid', 'Outra empresa'],
      ['Outra linha', '21 99876-5432', 'Terceiro cargo', 'nova', '', '', 'Segunda'],
      ['Outra linha', '21 99876-5432', 'Terceiro cargo', '', '', '', ''],
      ['Nome novo', '21 98654-3210', 'Diretora', '', '', '', 'Resposta nova', 'novo@exemplo.invalid', 'Nova empresa'],
      ['Lead novo', '31 99555-0001', 'Gerente', '', '', '', 'Resposta do lead novo'],
      ['DDD diferente', '41 99876-5432', '', '', '', '', ''],
      ['Resposta posterior', '21 99876-5432', '', '', '', '', ''],
    ]
    assert.equal((await syncLib.syncSingleIntegration(integration)).created, 2)

    const [saved] = await db.select().from(recoveryLeads).where(eq(recoveryLeads.id, existing.id))
    assert.equal(saved.name, 'Nome preservado')
    assert.equal(saved.email, 'preservado@exemplo.invalid')
    assert.equal(saved.company, 'Empresa preservada')
    assert.equal(saved.jobTitle, 'Cargo preservado')
    assert.equal(saved.formData?.['Preferência'], 'preservada')
    assert.equal(saved.formData?.['Região'], 'Sul')
    assert.equal(saved.formData?.Confirmado, false)
    assert.equal(saved.formData?.Pergunta, 'Primeira')
    const submissions = await db.select().from(sacAuditEvents).where(eq(sacAuditEvents.leadId, saved.id))
    assert.ok(submissions.some(event => {
      const payload = event.payload as { formData?: Record<string, unknown> } | null
      return payload?.formData?.Pergunta === 'Segunda'
    }))
    const [filled] = await db.select().from(recoveryLeads).where(eq(recoveryLeads.id, existingBlank.id))
    assert.equal(filled.jobTitle, 'Diretora')
    assert.equal(filled.name, 'Nome novo')
    assert.equal(filled.email, 'novo@exemplo.invalid')
    assert.equal(filled.company, 'Nova empresa')
    assert.equal(filled.formData?.Pergunta, 'Resposta nova')

    const [imported] = await db.select().from(recoveryLeads).where(and(eq(recoveryLeads.companyId, 1), eq(recoveryLeads.phone, '5531995550001')))
    assert.ok(imported)
    assert.equal(imported.formData?.Pergunta, 'Resposta do lead novo')
  })

  test('cron grava cursor dentro da planilha, roda as seguintes e retoma as linhas pendentes', async () => {
    const db = dbClient()
    await db.update(sheetsIntegrations).set({ isActive: false })
    const bigId = SHEET_LONG
    const smallId = SHEET_SHORT
    const [big, small] = await db.insert(sheetsIntegrations).values([
      { spreadsheetId: bigId, companyId: 1 },
      { spreadsheetId: smallId, companyId: 2 },
    ]).returning()
    const bigRows = Array.from({ length: 7 }, (_, i) => [`cron-longo-${i}@exemplo.invalid`])
    bigRows.splice(1, 0, bigRows[0])
    bigRows.push(bigRows.at(-1)!)
    const ranges: string[] = []
    mockFetchHandler = async (id, range) => {
      if (id === bigId) ranges.push(range)
      return [['email'], ...(id === bigId ? bigRows : [['cron-curto@exemplo.invalid']])]
    }
    let ticks = 0
    const first = await syncLib.runSheetsSyncCron({
      now: () => new Date(1_700_000_000_000 + (ticks++ < 12 ? 0 : 46_000)),
    })
    assert.equal(first.stoppedEarly, true)
    const [progress] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, big.id))
    assert.equal(progress.lastSyncStatus, 'partial')
    assert.ok(progress.lastSyncCount > 0 && progress.lastSyncCount < bigRows.length)
    assert.equal(first.conflicts, 1)
    assert.equal(progress.lastSyncError, '1 conflito(s) de identificação.')
    const firstCount = progress.lastSyncCount

    ranges.length = 0
    const second = await syncLib.runSheetsSyncCron({ now: () => new Date(1_700_000_050_000) })
    assert.equal(second.created, bigRows.length - 2 - firstCount + 1)
    assert.equal(second.conflicts, 1)
    assert.ok(ranges.some(range => range.includes(`A${2 + firstCount + first.conflicts}:`)), ranges.join(', '))
    const [completed] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, big.id))
    const [following] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, small.id))
    assert.equal(completed.lastSyncStatus, 'success')
    assert.equal(completed.lastSyncCount, bigRows.length - 2)
    assert.equal(completed.lastSyncError, '2 conflito(s) de identificação.')
    assert.equal(following.lastSyncCount, 1)
  })
})

test('a importação reaproveita leads com e sem DDI e nono dígito, inclusive no DDD 55', async (t) => {
  const db = dbClient()
  const companyId = 3
  await db.insert(companies).values({ id: companyId, name: 'Teste de variantes', slug: 'teste-variantes' })
  const [integration] = await db.insert(sheetsIntegrations).values({ spreadsheetId: SHEET_A1, companyId }).returning()
  const previousMap = process.env.GOOGLE_SHEETS_COMPANY_MAP
  process.env.GOOGLE_SHEETS_COMPANY_MAP = JSON.stringify({ [companyId]: [SHEET_A1] })
  t.after(() => {
    if (previousMap === undefined) delete process.env.GOOGLE_SHEETS_COMPANY_MAP
    else process.env.GOOGLE_SHEETS_COMPANY_MAP = previousMap
  })
  mockMetaHandler = async () => ({ title: 'Teste de variantes', tabs: ['Leads'] })

  const variants = [
    { sheet: '55 9800-2101', stored: '5555998002101' },
    { sheet: '+55 (55) 99800-2102', stored: '555598002102' },
    { sheet: '555598002103', stored: '55998002103' },
    { sheet: '5555998002104', stored: '5598002104' },
    { sheet: '21 9800-2105', stored: '+55 (21) 99800-2105' },
    { sheet: '21998002106', stored: '552198002106' },
    { sheet: '+55 (21) 9800-2107', stored: '021998002107' },
    { sheet: '5521998002108', stored: '(21) 9800-2108' },
    { sheet: '+55 (55) 3234-2109', stored: '5532342109' },
  ]

  for (const { sheet, stored } of variants) {
    await t.test(`reaproveita ${stored} para a entrada ${sheet}`, async () => {
      const before = await db.select().from(recoveryLeads).where(eq(recoveryLeads.companyId, companyId))
      const [existing] = await db.insert(recoveryLeads).values({
        companyId, phone: stored, name: 'Nome original', platform: 'sac', eventType: 'atendimento',
      }).returning()
      mockFetchHandler = async () => [['nome', 'telefone', 'Resposta'], ['Nome da planilha', sheet, 'Resposta importada']]

      const result = await syncLib.syncSingleIntegration(integration)
      const after = await db.select().from(recoveryLeads).where(eq(recoveryLeads.companyId, companyId))
      const saved = after.find(lead => lead.id === existing.id)
      assert.deepEqual(result, { ok: true, created: 0, skipped: 1, conflicts: 0, total: 1 })
      assert.equal(after.length, before.length + 1)
      assert.equal(saved?.phone, stored)
      assert.equal(saved?.name, 'Nome original')
      assert.equal(saved?.formData?.Resposta, 'Resposta importada')
      const events = await db.select().from(sacAuditEvents).where(eq(sacAuditEvents.leadId, existing.id))
      assert.deepEqual(events.map(event => event.type), ['lead_form_submitted'])
    })
  }
})

test('sincronização repete a linha quando o banco recusa o histórico de formulário sem perguntas extras', async () => {
  const db = dbClient()
  const [integration] = await db.insert(sheetsIntegrations).values({
    spreadsheetId: SHEET_A2, companyId: 1, sheetName: 'Retomada',
  }).returning()
  mockMetaHandler = async () => ({ title: 'Retomada', tabs: ['Retomada'] })
  mockFetchHandler = async () => [
    ['id', 'nome', 'telefone'],
    ['l:870001', 'Linha anterior', '21998008701'],
    ['l:870002', 'Linha a repetir', '21998008702'],
  ]
  currentCompanyId = 1
  authMode = 'admin'
  const sync = async () => (await sheetsSyncRoute.POST(
    jsonReq('http://localhost/sync', 'POST', { integrationId: integration.id }),
  )).json()
  const leadScope = eq(recoveryLeads.metaLeadgenId, '870002')
  await db.execute(sql`alter table sac_audit_events add constraint f5_unavailable_history
    check (payload ->> 'metaLeadgenId' <> '870002')`)
  const failed = await sync().finally(async () => {
    await db.execute(sql`alter table sac_audit_events drop constraint f5_unavailable_history`)
  })
  const [status] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, integration.id))
  const [cursor] = await db.select().from(syncCursors).where(and(
    eq(syncCursors.companyId, 1), eq(syncCursors.source, 'google_sheets'), eq(syncCursors.sourceKey, String(integration.id)),
  ))
  const leadsAfterFailure = await db.select().from(recoveryLeads).where(leadScope)
  const retried = await sync()
  const [recovered] = await db.select().from(recoveryLeads).where(leadScope)
  const submissions = await db.select().from(sacAuditEvents).where(and(
    eq(sacAuditEvents.referenceType, 'sheets_integration'), eq(sacAuditEvents.referenceId, String(integration.id)),
  ))
  assert.deepEqual(failed, { ok: false, created: 1, skipped: 0, conflicts: 0, total: 1, error: 'erro de banco' })
  assert.equal(status.lastSyncStatus, 'error')
  assert.equal(cursor?.backfillBeforeId, '3:0')
  assert.equal(leadsAfterFailure.length, 0)
  assert.deepEqual(retried, { ok: true, created: 1, skipped: 0, conflicts: 0, total: 1 })
  assert.equal(submissions.length, 2)
  assert.equal(submissions.filter(event => event.leadId === recovered.id && event.type === 'lead_form_submitted').length, 1)
})
