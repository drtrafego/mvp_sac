// Fatia 3.2 contra PostgreSQL descartável (PGlite): escritores de etapa sem versão
// (modal de Leads, API v1, Hermes, sync-agents) passam a subir context_version na
// mesma gravação, e um card velho do Kanban recebe 409 em vez de sobrescrever.
// Inbox devolve a linha do próprio UPDATE...RETURNING. Nunca toca DATABASE_URL.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/crm-sac-f32.pglite.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { readFileSync } from 'node:fs'
import { after, before, describe, mock, test } from 'node:test'
import { NextRequest, NextResponse } from 'next/server'
import {
  agentActivityLogs, companies, companyMembers, ga4ConversionEvents, leadTags, metaConversionEvents, recoveryLeads,
  sacAuditEvents, settings, webhookReceived, whatsappMessages,
} from '../src/lib/db/schema'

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

const currentCompanyId = 1
let activeDb: Record<string, unknown> | null = null
const dbProxy = new Proxy<Record<string, unknown>>({}, {
  get(_target, prop) {
    if (!activeDb) throw new Error(`Banco de teste ainda não iniciado (${String(prop)})`)
    const value = activeDb[prop as keyof typeof activeDb]
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(activeDb) : value
  },
})
const company = () => ({ id: currentCompanyId, name: `Empresa ${currentCompanyId}`, slug: `empresa-${currentCompanyId}` })
mockModule('@/lib/auth', {
  namedExports: {
    AuthError: MockAuthError,
    ForbiddenError: MockForbiddenError,
    forbiddenResponse: (message?: string) => NextResponse.json({ error: message ?? 'Acesso negado' }, { status: 403 }),
    requireCompany: async () => company(),
    getCurrentCompany: async () => company(),
    requireCompanyRole: async () => ({ company: company(), user: { id: 'u1' }, role: 'membro', memberId: 1 }),
    requireSacActor: async () => ({ company: company(), user: { id: 'u1' }, role: 'membro', memberId: 1, actorId: 'u1', actorName: 'Ana Teste' }),
  },
})
mockModule('@/lib/db', { namedExports: { db: dbProxy } })
mockModule('@/lib/agent-auth', {
  namedExports: {
    authenticateAgentRequest: async () => ({ error: null, context: { company: company(), agentName: 'Bia', agentId: 'a1' } }),
    logAgentActivity: async () => {},
  },
})

type InsertChain = { values: (row: Record<string, unknown>) => Promise<unknown> }
type Harness = { pg: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }; db: { insert: (table: unknown) => InsertChain }; close: () => Promise<void> }
let harness: Harness
let pipelineRoute: typeof import('../src/app/api/pipeline/[leadId]/route')
let inboxRoute: typeof import('../src/app/api/inbox/[leadId]/route')
let leadRoute: typeof import('../src/app/api/leads/[leadId]/route')
let importRoute: typeof import('../src/app/api/leads/import/route')
let v1Route: typeof import('../src/app/api/v1/companies/[idOrSlug]/leads/[leadId]/route')

function patch(kind: 'pipeline' | 'inbox', leadId: number, body: unknown) {
  const req = new NextRequest(`http://localhost/api/${kind}/${leadId}`, { method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const params = { params: Promise.resolve({ leadId: String(leadId) }) }
  return kind === 'pipeline' ? pipelineRoute.PATCH(req, params) : inboxRoute.PATCH(req, params)
}
async function version(leadId: number): Promise<number> {
  const { rows } = await harness.pg.query('select coalesce(context_version, 1) as v from recovery_leads where id = $1', [leadId])
  return Number(rows[0]?.v ?? 1)
}

function legacyPatch(kind: 'leads' | 'v1', leadId: number, body: unknown) {
  const url = kind === 'leads' ? `http://localhost/api/leads/${leadId}` : `http://localhost/api/v1/companies/1/leads/${leadId}`
  const req = new NextRequest(url, { method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  return kind === 'leads'
    ? leadRoute.PATCH(req, { params: Promise.resolve({ leadId: String(leadId) }) })
    : v1Route.PATCH(req, { params: Promise.resolve({ idOrSlug: '1', leadId: String(leadId) }) })
}
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([
    companies, settings, companyMembers, recoveryLeads, sacAuditEvents, agentActivityLogs, leadTags, whatsappMessages,
    metaConversionEvents, ga4ConversionEvents, webhookReceived,
  ])) as unknown as Harness
  activeDb = harness.db as unknown as Record<string, unknown>
  pipelineRoute = await import('../src/app/api/pipeline/[leadId]/route')
  inboxRoute = await import('../src/app/api/inbox/[leadId]/route')
  leadRoute = await import('../src/app/api/leads/[leadId]/route')
  importRoute = await import('../src/app/api/leads/import/route')
  v1Route = await import('../src/app/api/v1/companies/[idOrSlug]/leads/[leadId]/route')
  const db = harness.db
  await db.insert(companies).values({ id: 1, name: 'Empresa 1', slug: 'empresa-1' })
  await db.insert(settings).values({ companyId: 1, pipelineColumns: [
    { id: 'novo_contato', label: 'Novo Contato', color: '#000' }, { id: 'agendado', label: 'Agendado', color: '#000' },
    { id: 'perdido', label: 'Perdido', color: '#000' }, { id: 'fechado', label: 'Fechado', color: '#000' },
  ] })
  for (const id of [701, 702, 703, 704, 705]) await db.insert(recoveryLeads).values({
    id, companyId: 1, phone: `55119900${id}`, name: `Lead ${id}`, platform: 'sac', channel: 'whatsapp', eventType: 'atendimento',
    trackingSource: 'whatsapp_direto', pipelineStage: 'novo_contato', status: 'pending', createdAt: new Date('2026-11-20T10:00:00Z'),
  })
  await db.insert(recoveryLeads).values({
    id: 706, companyId: 1, phone: '5511990000706', platform: 'sac', channel: 'whatsapp',
    eventType: 'atendimento', pipelineStage: 'novo_contato', status: 'pending',
  })
})

after(async () => { await harness?.close() })

describe('fatia 3.2', () => {
  test('[2] modal de Leads muda a etapa: versão sobe na mesma gravação e o card velho do Kanban recebe 409', async () => {
    const opened = await version(701)
    const res = await legacyPatch('leads', 701, { stage: 'perdido' })
    assert.equal(res.status, 200, 'resposta da rota não muda')
    assert.equal(await version(701), opened + 1)
    const stale = await patch('pipeline', 701, { stage: 'agendado', expectedContextVersion: opened })
    assert.equal(stale.status, 409)
    const [row] = (await harness.pg.query('select pipeline_stage from recovery_leads where id = 701')).rows
    assert.equal(row.pipeline_stage, 'perdido', 'card velho não sobrescreve')
    // Gravação que não mexe em etapa/status, ou repete a mesma etapa, não sobe a versão.
    const v = await version(701)
    assert.equal((await legacyPatch('leads', 701, { name: 'Outro nome' })).status, 200)
    assert.equal((await legacyPatch('leads', 701, { stage: 'perdido' })).status, 200)
    assert.equal(await version(701), v)
  })

  test('[2] API v1 muda a etapa: versão sobe e o card velho recebe 409; status também conta', async () => {
    const opened = await version(702)
    const res = await legacyPatch('v1', 702, { pipelineStage: 'agendado' })
    assert.equal(res.status, 200)
    assert.equal(await version(702), opened + 1)
    assert.equal((await patch('pipeline', 702, { stage: 'perdido', expectedContextVersion: opened })).status, 409)
    assert.equal((await legacyPatch('v1', 702, { status: 'converted' })).status, 200)
    assert.equal(await version(702), opened + 2)
  })

  test('[2] Hermes e sync-agents: a mesma gravação de etapa/status sobe a versão só quando muda; repetição não', async () => {
    const { contextVersionBumpOnStageChange } = await import('../src/lib/pipeline-stage-audit')
    const { eq } = await import('drizzle-orm')
    const opened = await version(703)
    // Exatamente o set da confirmação de reserva do Hermes.
    const testDb = harness.db as unknown as typeof import('../src/lib/db')['db']
    const confirm = () => testDb.update(recoveryLeads).set({
      pipelineStage: 'agendado', status: 'completed', updatedAt: new Date(),
      contextVersion: contextVersionBumpOnStageChange({ pipelineStage: 'agendado', status: 'completed' }),
    } as never).where(eq(recoveryLeads.id, 703))
    await confirm()
    assert.equal(await version(703), opened + 1)
    await confirm()
    assert.equal(await version(703), opened + 1, 'retry do bot com a mesma reserva não sobe a versão')
    assert.equal((await patch('pipeline', 703, { stage: 'perdido', expectedContextVersion: opened })).status, 409)
    assert.equal(contextVersionBumpOnStageChange({}), undefined)
    // As gravações reais usam o helper no MESMO set da etapa.
    const hermes = read('src/app/api/webhooks/hermes/[slug]/conversion/route.ts')
    assert.match(hermes, /updatedAt: new Date\(\),\n[^]*?contextVersion: contextVersionBumpOnStageChange\(\{\n\s+pipelineStage: action === 'cancelled' \? 'perdido' : 'agendado',\n\s+status: action === 'cancelled' \? 'cancelled' : 'completed',/)
    const sync = read('src/lib/sync-agents.ts')
    assert.equal(sync.match(/contextVersion: contextVersionBumpOnStageChange\(/g)?.length, 2)
  })

  test('[3] Inbox devolve a linha do próprio UPDATE...RETURNING (versão e tipos certos)', async () => {
    const v = await version(704)
    const res = await patch('inbox', 704, { pipelineStage: 'agendado', dirtyFields: ['pipelineStage'], expectedContextVersion: v })
    assert.equal(res.status, 200)
    const { lead } = await res.json() as { lead: { contextVersion: number; pipelineStage: string; createdAt: string; companyId: number } }
    assert.equal(lead.contextVersion, v + 1)
    assert.equal(lead.pipelineStage, 'agendado')
    assert.equal(lead.companyId, 1)
    assert.equal(lead.createdAt, '2026-11-20T10:00:00.000Z')
    const { rows } = await harness.pg.query("select payload from sac_audit_events where lead_id = 704 and type = 'pipeline_stage_changed'")
    assert.equal((rows[0].payload as { contextVersion: number }).contextVersion, lead.contextVersion)
    const helper = read('src/lib/pipeline-stage-audit.ts')
    assert.match(helper, /select upd\.\* from upd/)
    assert.doesNotMatch(helper, /db\.select\(\)\.from\(recoveryLeads\)/)
  })

  test('[3] leadFromRawRow converte a linha crua como o Drizzle (texto do Neon ou Date do PGlite)', async () => {
    const { leadFromRawRow } = await import('../src/lib/pipeline-stage-audit')
    const raw = { id: 9, company_id: 1, phone: '1', event_type: 'x', created_at: '2026-12-10 10:00:00.5', updated_at: new Date('2026-12-11T00:00:00Z'), raw_payload: { a: 1 }, context_version: 3, pipeline_stage: null }
    const lead = leadFromRawRow(raw)
    assert.equal(lead.companyId, 1)
    assert.equal(lead.contextVersion, 3)
    assert.equal((lead.createdAt as Date).toISOString(), '2026-12-10T10:00:00.500Z')
    assert.equal((lead.updatedAt as Date).toISOString(), '2026-12-11T00:00:00.000Z')
    assert.deepEqual(lead.rawPayload, { a: 1 })
    assert.equal(lead.pipelineStage, null)
  })

  test('[1] recuperador-admin e o painel inicial montam o card com contextVersion (sem 428/409 no primeiro arraste)', async () => {
    for (const page of ['src/app/(dashboard)/recuperador-admin/page.tsx', 'src/app/(dashboard)/page.tsx']) {
      assert.match(read(page), /recentLeads\.map\(kanbanLeadFromRow\)/, page)
    }
    const { kanbanLeadFromRow } = await import('../src/components/pipeline/kanban-card-save')
    const testDb = harness.db as unknown as typeof import('../src/lib/db')['db']
    const [row] = await testDb.select().from(recoveryLeads).where((await import('drizzle-orm')).eq(recoveryLeads.id, 705)) as never[]
    const card = kanbanLeadFromRow(row)
    // Primeiro arraste com a versão que a página entregou: 200.
    const res = await patch('pipeline', 705, { stage: 'agendado', expectedContextVersion: card.contextVersion })
    assert.equal(res.status, 200)
  })
})

test('fatia 3.3: venda importada invalida o card aberto no Kanban', async () => {
  const opened = await version(706)
  const runImport = (recordType: 'closed_sale' | 'lead') => importRoute.POST(new NextRequest('http://localhost/api/leads/import', {
    method: 'POST', body: JSON.stringify({ recordType, items: [{ phone: '5511990000706' }] }),
    headers: { 'content-type': 'application/json' },
  }))
  const sale = await runImport('closed_sale')
  assert.equal(sale.status, 200)
  assert.deepEqual(await sale.json(), {
    success: true, batchId: null, batchStatus: null, recipientCount: 0, total: 1, inserted: 0,
    updated: 1, alreadyExisting: 1, skipped: 0, tagFailed: 0, dispatchRecipientFailed: 0, errors: [],
  })

  const stale = await patch('pipeline', 706, { stage: 'agendado', expectedContextVersion: opened })
  const [row] = (await harness.pg.query('select pipeline_stage, status, context_version from recovery_leads where id = 706')).rows
  assert.deepEqual({ response: stale.status, ...row }, {
    response: 409, pipeline_stage: 'fechado', status: 'completed', context_version: opened + 1,
  })
  assert.equal((await runImport('closed_sale')).status, 200)
  assert.equal((await runImport('lead')).status, 200)
  assert.equal(await version(706), opened + 1, 'venda repetida e importação simples mantêm a versão')
})
