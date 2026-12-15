// Testes de integração PGlite das rotas /api/settings/sheets/* e /api/cron/sync-sheets (Fatia 5).
// Nunca toca DATABASE_URL.
// Uso: node_modules/.bin/tsx --test --experimental-test-module-mocks --test-concurrency=1 scripts/sheets-sync-routes.pglite.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, describe, mock, test } from 'node:test'
import { and, eq, sql, type SQLWrapper } from 'drizzle-orm'
import { NextRequest, NextResponse } from 'next/server'
import { roleSatisfies, type CompanyRole } from '../src/lib/company-role'
import { SHEET_SHARING_REQUIRED } from '../src/lib/sheets-messages'
import {
  companies,
  companyPauseSwitches,
  newLeadEmailLimits,
  recoveryLeads,
  sacAuditEvents,
  sheetsIntegrations,
  settings,
  syncCursors,
} from '../src/lib/db/schema'
import type { SendEmailOptions } from '../src/lib/email/brevo'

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
let authMode: CompanyRole | 'anon' = 'platform_admin'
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
    requireCompanyRole: async (minimum: CompanyRole) => {
      if (authMode === 'anon') throw new MockAuthError('Não autenticado')
      if (!roleSatisfies(authMode, minimum)) throw new MockForbiddenError('Acesso negado')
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
const emailAttempts: SendEmailOptions[] = []
let rejectBrevo = false
mockModule('@/lib/email/brevo', { namedExports: {
  sendBrevoEmail: async (email: SendEmailOptions) => {
    emailAttempts.push(email)
    if (rejectBrevo) throw new Error('Responder para lead-privado@exemplo.invalid ou 5511990019933')
    return { ok: true }
  },
} })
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
const NOT_RELEASED = 'Planilha ainda não liberada pelo administrador do sistema.'
const CROSS_COMPANY_CONFLICT = 'Essa planilha já está vinculada a outra empresa'
const COMPANY_CHANGED = 'A empresa selecionada mudou. Recarregue a página e tente de novo.'

function jsonReq(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

before(async () => {
  process.env.DATABASE_URL = 'postgres://mock-lock-only/ficticio'
  delete process.env.GOOGLE_SHEETS_COMPANY_MAP
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([
    companies,
    sheetsIntegrations,
    syncCursors,
    recoveryLeads,
    sacAuditEvents,
    companyPauseSwitches,
    newLeadEmailLimits,
    settings,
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

    authMode = 'membro'
    const memberGet = await sheetsRoute.GET()
    assert.equal(memberGet.status, 403)
    assert.equal((await memberGet.text()).includes(mockServiceEmail!), false)
    assert.equal((await sheetsRoute.POST(jsonReq('http://localhost/api/settings/sheets', 'POST', { spreadsheetUrl: SHEET_A1 }))).status, 403)
    assert.equal((await sheetsTestRoute.POST(jsonReq('http://localhost/api/settings/sheets/test', 'POST', { spreadsheetUrl: SHEET_A1 }))).status, 403)
    assert.equal((await sheetsSyncRoute.POST(jsonReq('http://localhost/api/settings/sheets/sync', 'POST', {}))).status, 403)
    assert.equal((await sheetsIdRoute.PATCH(jsonReq('http://localhost/api/settings/sheets/1', 'PATCH', { isActive: false }), { params: Promise.resolve({ id: '1' }) })).status, 403)
    assert.equal((await sheetsIdRoute.DELETE(jsonReq('http://localhost/api/settings/sheets/1', 'DELETE'), { params: Promise.resolve({ id: '1' }) })).status, 403)

    authMode = 'platform_admin'
    const platformList = await (await sheetsRoute.GET()).json()
    assert.equal(platformList.canManageLinks, true)
    assert.equal(platformList.serviceAccountEmail, 'sheets-bot@exemplo.invalid')
  })

  test('POST cria integração sem mapa, bloqueia duplicatas e isola entre empresas', async () => {
    currentCompanyId = 1
    mockMetaHandler = async () => ({ title: 'Planilha Leads Alfa', tabs: ['Leads', 'Arquivo'] })
    const unregistered = await sheetsTestRoute.POST(jsonReq('http://localhost/test', 'POST', { companyId: 1, spreadsheetUrl: SHEET_A1 }))
    assert.equal(unregistered.status, 403)
    assert.deepEqual(await unregistered.json(), { ok: false, error: NOT_RELEASED })

    const createRes = await sheetsRoute.POST(
      jsonReq('http://localhost/api/settings/sheets', 'POST', {
        companyId: 1,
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
        companyId: 1,
        spreadsheetUrl: SHEET_A1,
        sheetName: 'Leads',
      }),
    )
    assert.equal(dupRes.status, 409)

    // GET retorna serviceAccountEmail, configured e somente integrações da empresa 1
    authMode = 'admin'
    const getRes = await sheetsRoute.GET()
    assert.equal(getRes.status, 200)
    const getPayload = await getRes.json()
    assert.equal(getPayload.companyId, 1)
    assert.equal(getPayload.serviceAccountEmail, 'sheets-bot@exemplo.invalid')
    assert.equal(getPayload.canManageLinks, false)
    assert.equal(getPayload.configured, true)
    assert.equal(getPayload.hasAuthorizedSpreadsheets, true)
    assert.equal(getPayload.integrations.length, 1)

    // Empresa B tenta sincronizar, pausar e remover integração da empresa A -> 404
    currentCompanyId = 2
    const otherList = await (await sheetsRoute.GET()).json()
    assert.equal(otherList.companyId, 2)
    assert.deepEqual(otherList.integrations, [])
    assert.equal(otherList.hasAuthorizedSpreadsheets, false)
    const syncForeign = await sheetsSyncRoute.POST(
      jsonReq('http://localhost/api/settings/sheets/sync', 'POST', { companyId: 2, integrationId: created.integration.id }),
    )
    assert.equal(syncForeign.status, 404)

    const patchForeign = await sheetsIdRoute.PATCH(
      jsonReq(`http://localhost/api/settings/sheets/${created.integration.id}`, 'PATCH', { isActive: false }),
      { params: Promise.resolve({ id: String(created.integration.id) }) },
    )
    assert.equal(patchForeign.status, 404)

    authMode = 'platform_admin'
    const crossCompany = await sheetsRoute.POST(jsonReq('http://localhost/settings', 'POST', {
      companyId: 2, spreadsheetUrl: SHEET_A1, sheetName: 'Arquivo',
    }))
    assert.equal(crossCompany.status, 409)
    assert.deepEqual(await crossCompany.json(), { error: CROSS_COMPANY_CONFLICT })
    const deleteForeign = await sheetsIdRoute.DELETE(
      jsonReq(`http://localhost/api/settings/sheets/${created.integration.id}`, 'DELETE', { companyId: 2 }),
      { params: Promise.resolve({ id: String(created.integration.id) }) },
    )
    assert.equal(deleteForeign.status, 404)

    // Empresa A pausa e reativa a própria integração
    currentCompanyId = 1
    authMode = 'admin'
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
    authMode = 'platform_admin'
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
        companyId: 1,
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
        jsonReq('http://localhost/api/settings/sheets/test', 'POST', { companyId: 1, spreadsheetUrl: SHEET_A1 }),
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
  test('sem mapa, sincroniza duas planilhas cadastradas e deduplica leads pelo telefone normalizado', async () => {
    currentCompanyId = 1
    mockMetaHandler = async () => ({ title: 'Planilha Alfa 2', tabs: ['Leads 2'] })
    const secondRes = await sheetsRoute.POST(
      jsonReq('http://localhost/api/settings/sheets', 'POST', {
        companyId: 1,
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
      jsonReq('http://localhost/api/settings/sheets/sync', 'POST', { companyId: 1 }),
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
      jsonReq(`http://localhost/api/settings/sheets/${secondIntegrationId}`, 'DELETE', { companyId: 1 }),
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
      jsonReq('http://localhost/api/settings/sheets/sync', 'POST', { companyId: 1, integrationId: a1.id }),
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
        jsonReq('http://localhost/api/settings/sheets', 'POST', { companyId: 1, spreadsheetUrl: SHEET_ERR, sheetName: 'Aba1' }),
      )
      assert.equal(errCreate.status, 201)
      const errIntegrationId = (await errCreate.json()).integration.id

      currentCompanyId = 2
      mockMetaHandler = async () => ({ title: 'Planilha Beta Saudável', tabs: ['Leads'] })
      const betaCreate = await sheetsRoute.POST(
        jsonReq('http://localhost/api/settings/sheets', 'POST', { companyId: 2, spreadsheetUrl: SHEET_B1, sheetName: 'Leads' }),
      )
      assert.equal(betaCreate.status, 201)
      const betaIntegrationId = (await betaCreate.json()).integration.id

      // Configura erro 403 com uma mensagem longa para SHEET_ERR e sucesso para SHEET_B1.
      mockFetchHandler = async (spreadsheetId) => {
        if (spreadsheetId === SHEET_ERR) {
          throw new MockGoogleSheetsError(`Mensagem privada: ${SHEET_ERR} ${mockServiceEmail}`, 403)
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
      assert.equal(errRow.lastSyncError, SHEET_SHARING_REQUIRED)
      currentCompanyId = 1
      const list = await (await sheetsRoute.GET()).json()
      assert.equal(list.integrations.find((item: { id: number }) => item.id === errIntegrationId).lastSyncError, SHEET_SHARING_REQUIRED)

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
  test('vínculo, sincronização e teste exigem a empresa exibida na aba quando o cookie seleciona outra', async (t) => {
    const db = dbClient()
    const spreadsheetId = '1SheetStaleCompanySelection000000000011'
    const links = () => db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId))
    t.after(async () => {
      await db.delete(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId))
      currentCompanyId = 1
    })
    authMode = 'platform_admin'
    currentCompanyId = 1
    const { companyId: companyShownInTab, integrations: tabLinks } = await (await sheetsRoute.GET()).json()
    assert.equal(companyShownInTab, 1)

    currentCompanyId = 2
    const { companyId: companySelectedInCookie } = await (await sheetsRoute.GET()).json()
    assert.equal(companySelectedInCookie, 2)
    const register = (companyId?: number) => sheetsRoute.POST(jsonReq('http://localhost/api/settings/sheets', 'POST', {
      companyId, spreadsheetUrl: spreadsheetId,
    }))
    for (const companyId of [companyShownInTab, undefined]) {
      const refused = await register(companyId)
      assert.equal(refused.status, 409)
      assert.deepEqual(await refused.json(), { error: COMPANY_CHANGED })
      assert.deepEqual(await links(), [])
    }

    const created = await register(companySelectedInCookie)
    assert.equal(created.status, 201)
    const { integration } = await created.json()
    assert.deepEqual((await links()).map(link => link.companyId), [2])

    let googleCalls = 0
    mockMetaHandler = async () => {
      googleCalls += 1
      return { title: 'Planilha Beta', tabs: ['Leads'] }
    }
    mockFetchHandler = async () => {
      googleCalls += 1
      return [['nome', 'telefone'], ['Lead da planilha Beta', '51998880011']]
    }
    const testConnection = (body?: object) => sheetsTestRoute.POST(jsonReq('http://localhost/api/settings/sheets/test', 'POST', body))
    const sync = (body?: object) => sheetsSyncRoute.POST(jsonReq('http://localhost/api/settings/sheets/sync', 'POST', body))
    const assertCompanyChanged = async (response: NextResponse) => {
      assert.equal(response.status, 409)
      assert.deepEqual(await response.json(), { ok: false, error: COMPANY_CHANGED })
    }
    const leadsBefore = await db.select().from(recoveryLeads).where(eq(recoveryLeads.companyId, 2))
    const locksBefore = lockQueries.length

    await assertCompanyChanged(await testConnection())
    for (const companyId of [companyShownInTab, undefined]) {
      await assertCompanyChanged(await testConnection({ companyId, spreadsheetUrl: spreadsheetId }))
    }
    for (const role of ['admin', 'platform_admin'] as const) {
      authMode = role
      await assertCompanyChanged(await sync())
      await assertCompanyChanged(await sync({}))
      await assertCompanyChanged(await sync({ companyId: companyShownInTab }))
      await assertCompanyChanged(await sync({ integrationId: integration.id }))
      await assertCompanyChanged(await sync({ companyId: companyShownInTab, integrationId: tabLinks[0].id }))
    }
    assert.equal(googleCalls, 0)
    assert.equal(lockQueries.length, locksBefore)
    assert.deepEqual(await db.select().from(recoveryLeads).where(eq(recoveryLeads.companyId, 2)), leadsBefore)

    const preview = await testConnection({ companyId: companySelectedInCookie, spreadsheetUrl: spreadsheetId })
    assert.equal(preview.status, 200)
    assert.equal((await preview.json()).leadsEncontrados, 1)
    assert.equal(googleCalls, 1)

    const unlink = (body?: { companyId: number }) => sheetsIdRoute.DELETE(
      jsonReq(`http://localhost/api/settings/sheets/${integration.id}`, 'DELETE', body),
      { params: Promise.resolve({ id: String(integration.id) }) },
    )
    for (const body of [{ companyId: companyShownInTab }, undefined]) {
      const refused = await unlink(body)
      assert.equal(refused.status, 409)
      assert.deepEqual(await refused.json(), { error: COMPANY_CHANGED })
      assert.deepEqual((await links()).map(link => link.id), [integration.id])
    }
    assert.equal((await unlink({ companyId: companySelectedInCookie })).status, 200)
    assert.deepEqual(await links(), [])
  })

  test('só a empresa do mapa pode cadastrar, mesmo quando outra empresa tenta primeiro', async (t) => {
    const spreadsheetId = '1SheetClaimRace0000000000000000000000007'
    process.env.GOOGLE_SHEETS_COMPANY_MAP = JSON.stringify({ 1: [spreadsheetId] })
    t.after(() => { delete process.env.GOOGLE_SHEETS_COMPANY_MAP })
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
    const request = () => jsonReq('http://localhost/settings', 'POST', { companyId: currentCompanyId, spreadsheetUrl: spreadsheetId, sheetName: 'Leads' })
    const denied = [
      await sheetsRoute.POST(request()),
      await sheetsTestRoute.POST(request()),
      await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { companyId: 2, spreadsheetId })),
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
      companyId: 1, spreadsheetUrl: spreadsheetId, sheetName: 'Backup',
    }))
    assert.equal(otherTab.status, 201)
    assert.equal((await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { companyId: 1, spreadsheetId }))).status, 409)
    assert.equal(googleCalls, 2)

    const rows = await dbClient().select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId))
    assert.deepEqual(rows.map(row => row.companyId), [1, 1])
  })

  test('cadastros concorrentes de empresas diferentes gravam um único vínculo', async (t) => {
    const db = dbClient()
    const spreadsheetId = '1SheetConcurrentCompanies00000000000006'
    t.after(async () => { await db.delete(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId)) })
    const register = (companyId: number, sheetName: string) => sheetsRoute.POST(jsonReq('http://localhost/settings', 'POST', {
      companyId, spreadsheetUrl: spreadsheetId, sheetName,
    }))
    currentCompanyId = 1
    const first = register(1, 'Leads')
    currentCompanyId = 2
    const second = register(2, 'Backup')
    const results = await Promise.all([first, second])
    assert.deepEqual(results.map(res => res.status).sort(), [201, 409])
    assert.deepEqual(await results.find(res => res.status === 409)!.json(), { error: CROSS_COMPANY_CONFLICT })
    const links = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId))
    assert.equal(links.length, 1)
  })

  test('menor ID vence no legado, inclusive pausado, e o cron importa apenas para a empresa do primeiro vínculo', async (t) => {
    const db = dbClient()
    const spreadsheetId = '1SheetLegacyCollision000000000000000007'
    const [first, duplicate, ownerTab] = await db.insert(sheetsIntegrations).values([
      { spreadsheetId, companyId: 1, title: 'Planilha original privada', isActive: false },
      { spreadsheetId, companyId: 2, sheetName: 'Aba privada', title: 'Título privado da duplicata', createdAt: new Date(0) },
      { spreadsheetId, companyId: 1, sheetName: 'Backup', isActive: false },
    ]).returning()
    t.after(async () => { await db.delete(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId)) })
    const calls: string[] = []
    mockMetaHandler = async id => {
      if (id === spreadsheetId) calls.push('metadados')
      return { title: 'Planilha original privada', tabs: ['Leads', 'Backup'] }
    }
    mockFetchHandler = async (id, range) => {
      if (id !== spreadsheetId) return []
      calls.push(range)
      return [['nome', 'telefone'], ['Lead privado do vínculo original', '41996668888']]
    }

    currentCompanyId = 2
    const register = await sheetsRoute.POST(jsonReq('http://localhost/settings', 'POST', { companyId: 2, spreadsheetUrl: spreadsheetId }))
    assert.equal(register.status, 409)
    assert.deepEqual(await register.json(), { error: CROSS_COMPANY_CONFLICT })
    const preview = await sheetsTestRoute.POST(jsonReq('http://localhost/test', 'POST', { companyId: 2, spreadsheetUrl: spreadsheetId }))
    const bySpreadsheet = await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { companyId: 2, spreadsheetId }))
    const byIntegration = await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { companyId: 2, integrationId: duplicate.id }))
    for (const res of [preview, bySpreadsheet, byIntegration]) {
      assert.equal(res.status, 403)
      assert.equal((await res.json()).error, NOT_RELEASED)
    }
    const patch = await sheetsIdRoute.PATCH(jsonReq('http://localhost/settings', 'PATCH', { isActive: true }), {
      params: Promise.resolve({ id: String(duplicate.id) }),
    })
    assert.equal(patch.status, 200)
    assert.equal((await patch.json()).integration.spreadsheetId, null)
    const listed = await (await sheetsRoute.GET()).text()
    assert.doesNotMatch(listed, /1SheetLegacyCollision|Aba privada|Título privado|Planilha original privada/)
    assert.deepEqual(calls, [])

    await syncLib.runSheetsSyncCron()
    assert.deepEqual(calls, [], 'o vínculo pausado continua impedindo a leitura pela segunda empresa')
    const [denied] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, duplicate.id))
    assert.equal(denied.lastSyncStatus, 'error')
    assert.equal(denied.lastSyncError, NOT_RELEASED)

    currentCompanyId = 1
    const ownerList = await (await sheetsRoute.GET()).json()
    assert.equal(ownerList.integrations.find((item: { id: number }) => item.id === ownerTab.id).spreadsheetId, spreadsheetId)
    await db.update(sheetsIntegrations).set({ isActive: true }).where(eq(sheetsIntegrations.id, first.id))
    await syncLib.runSheetsSyncCron()
    assert.equal(calls.filter(call => call === 'metadados').length, 1)
    const leads = await db.select().from(recoveryLeads).where(eq(recoveryLeads.name, 'Lead privado do vínculo original'))
    assert.deepEqual(leads.map(lead => lead.companyId), [1])
    const [synced] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, first.id))
    assert.equal(synced.lastSyncStatus, 'success')
  })

  test('mapa veta vínculo cadastrado, inclusive com o ID mapeado para duas empresas', async (t) => {
    currentCompanyId = 1
    t.after(() => { delete process.env.GOOGLE_SHEETS_COMPANY_MAP })
    const db = dbClient()
    const [link] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, SHEET_A1))
    const calls: string[] = []
    mockMetaHandler = async id => {
      calls.push(id)
      return { title: 'Título privado', tabs: ['Leads'] }
    }
    mockFetchHandler = async id => {
      calls.push(id)
      return []
    }
    for (const value of [JSON.stringify({ 2: [SHEET_A1] }), JSON.stringify({ 1: [SHEET_A1], 2: [SHEET_A1] }), '{']) {
      process.env.GOOGLE_SHEETS_COMPANY_MAP = value
      const req = () => jsonReq('http://localhost/settings', 'POST', { companyId: 1, spreadsheetUrl: SHEET_A1 })
      assert.equal((await sheetsRoute.POST(req())).status, 403)
      assert.equal((await sheetsTestRoute.POST(req())).status, 403)
      const sync = await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { companyId: 1, integrationId: link.id }))
      assert.equal(sync.status, 403)
      assert.equal((await sync.json()).error, NOT_RELEASED)
      const listed = await (await sheetsRoute.GET()).json()
      assert.equal(listed.integrations.find((item: { id: number }) => item.id === link.id).spreadsheetId, null)
      await syncLib.runSheetsSyncCron()
      const [denied] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, link.id))
      assert.equal(denied.lastSyncError, NOT_RELEASED)
    }
    assert.ok(!calls.includes(SHEET_A1))

    currentCompanyId = 2
    process.env.GOOGLE_SHEETS_COMPANY_MAP = JSON.stringify({ 2: [SHEET_A1] })
    const req = () => jsonReq('http://localhost/settings', 'POST', { companyId: 2, spreadsheetUrl: SHEET_A1 })
    const conflict = await sheetsRoute.POST(req())
    assert.equal(conflict.status, 409)
    assert.deepEqual(await conflict.json(), { error: CROSS_COMPANY_CONFLICT })
    assert.equal((await sheetsTestRoute.POST(req())).status, 403)
    assert.ok(!calls.includes(SHEET_A1))
  })

  test('oculta o e-mail em 403 do Google para planilha autorizada', async () => {
    currentCompanyId = 1
    mockFetchHandler = async () => { throw new MockGoogleSheetsError(`Compartilhe com ${mockServiceEmail}`, 403) }
    const res = await sheetsTestRoute.POST(jsonReq('http://localhost/test', 'POST', { companyId: 1, spreadsheetUrl: SHEET_A1 }))
    assert.equal(res.status, 403)
    assert.deepEqual(await res.json(), { ok: false, error: SHEET_SHARING_REQUIRED })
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

  test('cron grava cursor dentro da planilha, roda as seguintes e retoma as linhas pendentes', async (t) => {
    const db = dbClient()
    await db.update(sheetsIntegrations).set({ isActive: false })
    await db.insert(settings).values({ companyId: 1, notificationEmail: 'primeira-rodada@exemplo.invalid' })
    t.after(async () => { await db.delete(settings).where(eq(settings.companyId, 1)) })
    const initialEmails = emailAttempts.length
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
    assert.deepEqual(ranges, ["'Leads'!A:ZZ"])
    const [completed] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, big.id))
    const [following] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, small.id))
    assert.equal(completed.lastSyncStatus, 'success')
    assert.equal(completed.lastSyncCount, bigRows.length - 2)
    assert.equal(completed.lastSyncError, '2 conflito(s) de identificação.')
    assert.equal(following.lastSyncCount, 1)
    assert.equal(emailAttempts.length, initialEmails)
  })

  test('uma aba com grade física grande usa uma única leitura de valores', async () => {
    const db = dbClient()
    await db.update(sheetsIntegrations).set({ isActive: false })
    const companyId = 33
    const spreadsheetId = 'LargePhysicalGridSingleRead000000000001'
    await db.insert(companies).values({ id: companyId, name: 'Empresa Cota', slug: 'empresa-cota' })
    const [integration] = await db.insert(sheetsIntegrations).values({ companyId, spreadsheetId }).returning()
    const ranges: string[] = []
    mockMetaHandler = async () => ({ title: 'Grade física', tabs: ['Leads'] })
    mockFetchHandler = async (_id, range) => {
      ranges.push(range)
      return [['email'], ['lead@exemplo.invalid']]
    }

    const result = await syncLib.syncSingleIntegration(integration, { now: () => new Date('2026-12-15T03:00:00Z') })

    assert.equal(result.created, 1)
    assert.deepEqual(ranges, ["'Leads'!A:ZZ"])
  })
})

test('a importação reaproveita leads com e sem DDI e nono dígito, inclusive no DDD 55', async (t) => {
  const db = dbClient()
  const companyId = 3
  await db.insert(companies).values({ id: companyId, name: 'Teste de variantes', slug: 'teste-variantes' })
  const [integration] = await db.insert(sheetsIntegrations).values({
    spreadsheetId: '1SheetPhoneVariants00000000000000000010', companyId,
  }).returning()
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
    jsonReq('http://localhost/sync', 'POST', { companyId: 1, integrationId: integration.id }),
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

test('só a plataforma concede ou remove o vínculo com mapa vazio; a empresa opera o vínculo autorizado', async (t) => {
  const db = dbClient()
  const spreadsheetId = '1SheetPlatformOwnedBeta00000000000000010'
  process.env.GOOGLE_SHEETS_COMPANY_MAP = '{}'
  t.after(() => { delete process.env.GOOGLE_SHEETS_COMPANY_MAP })

  let googleCalls = 0
  const rows = [
    ['nome', 'telefone'],
    ['Lead autorizado pela plataforma', '71998880001'],
  ]
  mockMetaHandler = async id => {
    assert.equal(id, spreadsheetId)
    googleCalls += 1
    return { title: 'Planilha da empresa Beta', tabs: ['Leads'] }
  }
  mockFetchHandler = async id => {
    assert.equal(id, spreadsheetId)
    googleCalls += 1
    return rows
  }

  const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`
  const request = () => jsonReq('http://localhost/settings', 'POST', { companyId: currentCompanyId, spreadsheetUrl: url, sheetName: 'Leads' })
  const context = (id: number) => ({ params: Promise.resolve({ id: String(id) }) })
  const unlink = (id: number) => sheetsIdRoute.DELETE(jsonReq('http://localhost/settings', 'DELETE', { companyId: currentCompanyId }), context(id))
  const sync = (id: number) => sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { companyId: currentCompanyId, integrationId: id }))
  const assertForbidden = async (response: NextResponse, message: string) => {
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: message })
  }
  const linkDenied = 'Apenas administradores da plataforma podem vincular planilhas Google.'
  const testDenied = 'Apenas administradores da plataforma podem testar conexões de planilha.'
  const removeDenied = 'Apenas administradores da plataforma podem remover planilhas.'

  currentCompanyId = 1
  authMode = 'admin'
  await assertForbidden(await sheetsRoute.POST(request()), linkDenied)
  await assertForbidden(await sheetsTestRoute.POST(request()), testDenied)
  const [ownLink] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, SHEET_A1))
  for (const fields of [{ spreadsheetUrl: url }, { spreadsheetId }, { sheetName: 'Outra aba' }, { link: url }]) {
    const patch = jsonReq('http://localhost/settings', 'PATCH', { isActive: !ownLink.isActive, ...fields })
    await assertForbidden(await sheetsIdRoute.PATCH(patch, context(ownLink.id)),
      'Apenas administradores da plataforma podem trocar o vínculo da planilha.')
  }
  const [unchanged] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, ownLink.id))
  assert.deepEqual(unchanged, ownLink)
  assert.deepEqual(await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId)), [])
  assert.equal(googleCalls, 0)

  currentCompanyId = 2
  authMode = 'platform_admin'
  const create = await sheetsRoute.POST(request())
  assert.equal(create.status, 201)
  const { integration } = await create.json()
  const platformSync = await sync(integration.id)
  assert.equal(platformSync.status, 200)
  assert.equal((await platformSync.json()).created, 1)

  authMode = 'admin'
  const list = await (await sheetsRoute.GET()).json()
  assert.equal(list.canManageLinks, false)
  assert.equal(list.integrations.find((item: { id: number }) => item.id === integration.id).spreadsheetId, spreadsheetId)
  assert.ok(list.integrations.every((item: { companyId: number }) => item.companyId === 2))
  await assertForbidden(await sheetsTestRoute.POST(request()), testDenied)
  await assertForbidden(await unlink(integration.id), removeDenied)
  rows.push(['Lead sincronizado pela empresa', '71998880002'])
  const companySync = await sync(integration.id)
  assert.equal(companySync.status, 200)
  assert.equal((await companySync.json()).created, 1)

  authMode = 'platform_admin'
  assert.equal((await unlink(integration.id)).status, 200)
  currentCompanyId = 1
  authMode = 'admin'
  const callsBeforeRecadastro = googleCalls
  await assertForbidden(await sheetsRoute.POST(request()), linkDenied)
  const syncWithoutLink = await sheetsSyncRoute.POST(jsonReq('http://localhost/sync', 'POST', { companyId: 1, spreadsheetId }))
  assert.equal(syncWithoutLink.status, 403)
  assert.equal(googleCalls, callsBeforeRecadastro)
  assert.deepEqual(await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.spreadsheetId, spreadsheetId)), [])
  const imported = await db.select().from(recoveryLeads).where(eq(recoveryLeads.name, 'Lead sincronizado pela empresa'))
  assert.deepEqual(imported.map(lead => lead.companyId), [2])
})

test('aviso de planilha agrupa integrações, pula a primeira varredura e preserva o lead se a Brevo falhar', async (t) => {
  const db = dbClient()
  const companyId = 31
  const mockNow = new Date()
  const recent = mockNow.toISOString()
  const yesterday = new Date(mockNow.getTime() - 25 * 60 * 60 * 1000).toISOString()
  const sheetIds = ['NotifySheetA000000000000000000000000001', 'NotifySheetB000000000000000000000000002']
  await db.insert(companies).values({ id: companyId, name: 'Empresa Avisos', slug: 'aviso-planilha' })
  await db.insert(settings).values({ companyId, notificationEmail: 'aviso-planilha@exemplo.invalid' })
  await db.insert(sheetsIntegrations).values(sheetIds.map(spreadsheetId => ({ companyId, spreadsheetId, sheetName: 'Leads' })))
  const rows = new Map(sheetIds.map((id, index) => [id, [
    ['created_time', 'full_name', 'phone_number', 'email', 'Interesse'],
    [recent, `Já estava na planilha ${index}`, `1199001000${index}`, '', 'Serviço'],
  ]]))
  mockMetaHandler = async () => ({ title: 'Avisos', tabs: ['Leads'] })
  mockFetchHandler = async id => rows.get(id) ?? []
  const attemptsStart = emailAttempts.length
  const sync = () => syncLib.syncCompanyIntegrations(companyId, { now: () => mockNow })

  assert.equal((await sync()).created, 2)
  assert.equal(emailAttempts.length, attemptsStart)

  for (const [index, id] of sheetIds.entries()) {
    for (let row = 0; row < 3; row++) rows.get(id)?.push([recent, `Nome ${index}/${row}`, `11990012${index}0${row}`, '', 'Serviço'])
  }
  rows.get(sheetIds[0])?.push([yesterday, 'Lead histórico', '11990019932', '', 'Antigo'])
  assert.equal((await sync()).created, 7)
  assert.equal(emailAttempts.length, attemptsStart + 1)
  assert.equal(emailAttempts.at(-1)?.subject, '6 novos leads: Empresa Avisos')
  assert.deepEqual(emailAttempts.at(-1)?.to, [{ email: 'aviso-planilha@exemplo.invalid' }])
  assert.doesNotMatch(emailAttempts.at(-1)?.htmlContent ?? '', /histórico|Já estava na planilha/)
  assert.equal((await sync()).created, 0)
  assert.equal(emailAttempts.length, attemptsStart + 1)

  const warnings = t.mock.method(console, 'warn', () => {})
  rows.get(sheetIds[0])?.push([recent, 'Lead privado', '11990019933', 'lead-privado@exemplo.invalid', '<b>Serviço</b>'])
  rejectBrevo = true
  try {
    const result = await sync()
    assert.equal(result.ok, true)
    assert.equal(result.created, 1)
    assert.equal(emailAttempts.length, attemptsStart + 2)
    const [lead] = await db.select().from(recoveryLeads).where(and(
      eq(recoveryLeads.companyId, companyId), eq(recoveryLeads.phone, '5511990019933'),
    ))
    assert.equal(lead.email, 'lead-privado@exemplo.invalid')
    assert.ok(lead.newLeadNotifiedAt)
    assert.equal(warnings.mock.callCount(), 1)
    assert.doesNotMatch(JSON.stringify(warnings.mock.calls[0].arguments), /Lead privado|5511990019933|lead-privado@/)
    assert.equal((await sync()).created, 0)
    assert.equal(emailAttempts.length, attemptsStart + 2)
  } finally {
    rejectBrevo = false
  }
})

test('retomada legada continua silenciosa e data inválida nunca autoriza aviso', async () => {
  const db = dbClient()
  const companyId = 32
  const mockNow = new Date()
  const recent = mockNow.toISOString()
  const spreadsheetId = 'LegacyResumeNotifySheet00000000000000001'
  await db.insert(companies).values({ id: companyId, name: 'Empresa Retomada', slug: 'aviso-retomada' })
  await db.insert(settings).values({ companyId, notificationEmail: 'retomada@exemplo.invalid' })
  const [integration] = await db.insert(sheetsIntegrations).values({
    companyId, spreadsheetId, sheetName: 'Leads', lastSyncedAt: mockNow,
    lastSyncStatus: 'partial', lastSyncCount: 0,
  }).returning()
  await db.insert(syncCursors).values({
    companyId, source: 'google_sheets', sourceKey: String(integration.id),
    backfillBeforeId: '2:0', newestSyncedId: null, lastRunAt: mockNow,
  })
  const rows = [
    ['created_time', 'full_name', 'phone_number'],
    [recent, 'Retomado com data', '11990023201'],
    ['data-impossível', 'Retomado sem data válida', '11990023202'],
  ]
  mockMetaHandler = async () => ({ title: 'Retomada', tabs: ['Leads'] })
  mockFetchHandler = async () => rows
  const attemptsStart = emailAttempts.length

  assert.equal((await syncLib.syncSingleIntegration(integration, { now: () => mockNow })).created, 2)
  assert.equal(emailAttempts.length, attemptsStart)

  rows.push(
    [recent, 'Incremental com data', '11990023203'],
    ['inválida', 'Incremental sem data válida', '11990023204'],
  )
  const [reloaded] = await db.select().from(sheetsIntegrations).where(eq(sheetsIntegrations.id, integration.id))
  assert.equal((await syncLib.syncSingleIntegration(reloaded, { now: () => mockNow })).created, 2)
  assert.equal(emailAttempts.length, attemptsStart + 1)
  assert.equal(emailAttempts.at(-1)?.subject, 'Novo lead: Incremental com data')
  assert.doesNotMatch(emailAttempts.at(-1)?.htmlContent ?? '', /sem data válida/)
})
