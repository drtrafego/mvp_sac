// Fatia 3 contra PostgreSQL descartável (PGlite): evento de etapa gravado pelo
// Kanban (PATCH /api/pipeline/:id) e pela conversa (PATCH /api/inbox/:id),
// mostrado no Histórico (GET /api/inbox/:id/origin), Empresa/Observações
// gravadas, isolamento por empresa e ordenação da lista de Leads com paginação.
// Nunca toca DATABASE_URL.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/crm-sac-f3.pglite.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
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

let currentCompanyId = 1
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

type InsertChain = { values: (row: Record<string, unknown>) => Promise<unknown> }
type Harness = { pg: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }; db: { insert: (table: unknown) => InsertChain }; close: () => Promise<void> }
let harness: Harness
let pipelineRoute: typeof import('../src/app/api/pipeline/[leadId]/route')
let inboxRoute: typeof import('../src/app/api/inbox/[leadId]/route')
let originRoute: typeof import('../src/app/api/inbox/[leadId]/origin/route')
let leadsRoute: typeof import('../src/app/api/leads/route')

function patch(kind: 'pipeline' | 'inbox', leadId: number, body: unknown) {
  const req = new NextRequest(`http://localhost/api/${kind}/${leadId}`, { method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const params = { params: Promise.resolve({ leadId: String(leadId) }) }
  return kind === 'pipeline' ? pipelineRoute.PATCH(req, params) : inboxRoute.PATCH(req, params)
}
async function version(leadId: number): Promise<number> {
  const { rows } = await harness.pg.query('select coalesce(context_version, 1) as v from recovery_leads where id = $1', [leadId])
  return Number(rows[0]?.v ?? 1)
}
async function stageEvents(leadId: number) {
  const { rows } = await harness.pg.query(`select company_id, actor_id, actor_name, payload from sac_audit_events where lead_id = $1 and type = 'pipeline_stage_changed' order by id`, [leadId])
  return rows
}
async function timeline(leadId: number) {
  const res = await originRoute.GET(new Request(`http://localhost/api/inbox/${leadId}/origin`), { params: Promise.resolve({ leadId: String(leadId) }) })
  return (await res.json()).details.timeline as Array<{ kind: string; title: string; detail?: string }>
}
async function list(query: string) {
  const res = await leadsRoute.GET(new NextRequest(`http://localhost/api/leads?${query}`))
  return { status: res.status, body: await res.json() }
}

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([
    companies, settings, companyMembers, recoveryLeads, sacAuditEvents, agentActivityLogs, leadTags, whatsappMessages,
    metaConversionEvents, ga4ConversionEvents, webhookReceived,
  ])) as unknown as Harness
  activeDb = harness.db as unknown as Record<string, unknown>
  pipelineRoute = await import('../src/app/api/pipeline/[leadId]/route')
  inboxRoute = await import('../src/app/api/inbox/[leadId]/route')
  originRoute = await import('../src/app/api/inbox/[leadId]/origin/route')
  leadsRoute = await import('../src/app/api/leads/route')
  const db = harness.db
  for (const id of [1, 2]) await db.insert(companies).values({ id, name: `Empresa ${id}`, slug: `empresa-${id}` })
  await db.insert(settings).values({ companyId: 1, pipelineColumns: [
    { id: 'novo_contato', label: 'Novo Contato', color: '#000' }, { id: 'proposta', label: 'Proposta Enviada', color: '#000' }, { id: 'perdido', label: 'Perdido', color: '#000' },
  ] })
  const at = (d: string) => new Date(d)
  await db.insert(recoveryLeads).values({ id: 301, companyId: 1, phone: '5500000000301', name: 'Bruna', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'whatsapp_direto', pipelineStage: 'novo_contato', productValue: 1000, status: 'pending', createdAt: at('2026-12-01T10:00:00Z') })
  await db.insert(recoveryLeads).values({ id: 302, companyId: 1, phone: '5500000000302', name: 'alberto', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'whatsapp_direto', productValue: 5000, status: 'converted', createdAt: at('2026-12-02T10:00:00Z') })
  await db.insert(recoveryLeads).values({ id: 303, companyId: 1, phone: '5500000000303', name: 'Carla', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'whatsapp_direto', productValue: null, status: 'pending', createdAt: at('2026-12-03T10:00:00Z') })
  await db.insert(recoveryLeads).values({ id: 304, companyId: 1, phone: '5500000000304', name: null, platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'whatsapp_direto', productValue: 300, status: 'lost', createdAt: at('2026-12-04T10:00:00Z') })
  // Última mensagem do 301 é a mais recente de todas: "Último contato" põe ele primeiro.
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 301, phone: '5500000000301', direction: 'inbound', content: 'oi', sentBy: 'user', createdAt: at('2026-12-10T10:00:00Z') })
  await db.insert(recoveryLeads).values({ id: 401, companyId: 2, phone: '5500000000401', name: 'Outra empresa', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'whatsapp_direto', createdAt: at('2026-12-05T10:00:00Z') })
})

after(async () => { await harness?.close() })

describe('fatia 3', () => {
  test('[E] mover no Kanban grava de/para com rótulo da coluna, autor e canal; sem telefone no evento', async () => {
    currentCompanyId = 1
    const v = await version(301)
    const res = await patch('pipeline', 301, { stage: 'proposta', expectedContextVersion: v })
    assert.equal(res.status, 200)
    const events = await stageEvents(301)
    assert.equal(events.length, 1)
    assert.equal(events[0].actor_id, 'u1')
    assert.equal(events[0].actor_name, 'Ana Teste')
    assert.deepEqual(events[0].payload, { from: 'novo_contato', to: 'proposta', fromLabel: 'Novo Contato', toLabel: 'Proposta Enviada', via: 'kanban', contextVersion: v + 1 })
    assert.ok(!JSON.stringify(events[0]).includes('5500000000301'))
  })

  test('[E] salvar o card sem mudar a etapa não grava evento', async () => {
    const res = await patch('pipeline', 301, { stage: 'proposta', name: 'Bruna S.', expectedContextVersion: await version(301) })
    assert.equal(res.status, 200)
    assert.equal((await stageEvents(301)).length, 1)
  })

  test('[C/E] mudar a etapa pela conversa grava o evento e o Histórico mostra os dois, sem duplicar', async () => {
    const [row] = (await harness.pg.query('select context_version from recovery_leads where id = 301')).rows
    const res = await patch('inbox', 301, { pipelineStage: 'perdido', dirtyFields: ['pipelineStage'], expectedContextVersion: row.context_version ?? 1 })
    assert.equal(res.status, 200)
    const events = await stageEvents(301)
    assert.equal(events.length, 2)
    assert.equal((events[1].payload as { via: string }).via, 'inbox')
    const items = await timeline(301)
    const stages = items.filter(i => i.kind === 'etapa').map(i => i.title)
    assert.deepEqual(stages, ['Etapa: Proposta Enviada → Perdido (por Ana Teste)', 'Etapa: Novo Contato → Proposta Enviada (por Ana Teste)'])
    assert.ok(!items.some(i => i.title.startsWith('Card de contexto atualizado')), 'context_updated só de etapa não repete')
  })

  test('[E] etapa inexistente é recusada e não grava evento; lead de outra empresa é 404 sem evento', async () => {
    const bad = await patch('pipeline', 302, { stage: 'nao_existe', expectedContextVersion: await version(302) })
    assert.equal(bad.status, 400)
    assert.equal((await stageEvents(302)).length, 0)
    const other = await patch('pipeline', 401, { stage: 'perdido', expectedContextVersion: 1 })
    assert.equal(other.status, 404)
    assert.equal((await stageEvents(401)).length, 0)
  })

  test('[A] Empresa e Observações do diálogo são gravadas; Empresa longa é recusada', async () => {
    const res = await patch('pipeline', 303, { company: '  Loja X  ', notes: 'Prefere tarde', expectedContextVersion: await version(303) })
    assert.equal(res.status, 200)
    const [row] = (await harness.pg.query('select company, notes from recovery_leads where id = 303')).rows
    assert.deepEqual(row, { company: 'Loja X', notes: 'Prefere tarde' })
    assert.equal((await patch('pipeline', 303, { company: 'x'.repeat(201), expectedContextVersion: await version(303) })).status, 400)
  })

  test('[B] Leads ordena no servidor por Nome, Valor, Status, Data e Último contato, só da empresa', async () => {
    currentCompanyId = 1
    const ids = async (q: string) => (await list(`from=2026-11-01&to=2026-12-31&limit=10&${q}`)).body.map((l: { id: number }) => l.id)
    assert.deepEqual(await ids(''), [304, 303, 302, 301], 'padrão continua por data de criação decrescente')
    assert.deepEqual(await ids('sort=created&dir=asc'), [301, 302, 303, 304])
    assert.deepEqual(await ids('sort=name&dir=asc'), [302, 301, 303, 304], 'sem acento/caixa; sem nome por último')
    assert.deepEqual(await ids('sort=value&dir=desc'), [302, 301, 304, 303], 'sem valor por último')
    assert.deepEqual(await ids('sort=status&dir=asc'), [302, 304, 301, 303], 'empate desfeito por id')
    const byContact = await list('from=2026-11-01&to=2026-12-31&limit=10&sort=last_contact&dir=desc')
    assert.equal(byContact.body[0].id, 301)
    assert.ok(byContact.body[0].lastContactAt)
    // Editar o card (303 acabou de ganhar Empresa) não conta como contato: sem mensagem fica por último, sem data.
    assert.deepEqual(byContact.body.map((l: { id: number }) => l.id), [301, 304, 303, 302])
    assert.equal(byContact.body.find((l: { id: number }) => l.id === 303).lastContactAt, null)
    assert.ok(!byContact.body.some((l: { id: number }) => l.id === 401))
  })

  test('[B] paginação com ordenação não repete nem pula lead; ordenação inválida é 400', async () => {
    const page = async (offset: number) => (await list(`from=2026-11-01&to=2026-12-31&limit=2&offset=${offset}&sort=name&dir=asc`)).body.map((l: { id: number }) => l.id)
    const all = [...await page(0), ...await page(2)]
    assert.deepEqual(all, [302, 301, 303, 304])
    for (const q of ['sort=phone', 'sort=name&dir=up', "sort=name';drop table x;--"]) {
      const res = await list(`from=2026-11-01&to=2026-12-31&${q}`)
      assert.equal(res.status, 400, q)
    }
  })
})
