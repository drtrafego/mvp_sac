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
import type { CentralBotPauseInput } from '../src/lib/central-bot-pause'
import { isFollowUpOverdue } from '../src/lib/sac-followup-date'
import {
  agentActivityLogs, companies, companyMembers, companyPauseSwitches, ga4ConversionEvents, leadTags, metaConversionEvents, recoveryLeads,
  sacAuditEvents, sacPendingItems, settings, webhookReceived, whatsappMessages,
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
const propagateCentralBotPause = mock.fn<(input: CentralBotPauseInput) => Promise<{ ok: boolean }>>(async () => ({ ok: true }))
mockModule('@/lib/central-bot-pause', { namedExports: { propagateCentralBotPause } })

type InsertChain = { values: (row: Record<string, unknown>) => Promise<unknown> }
type Harness = { pg: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }; db: { insert: (table: unknown) => InsertChain }; close: () => Promise<void> }
let harness: Harness
let pipelineRoute: typeof import('../src/app/api/pipeline/[leadId]/route')
let inboxRoute: typeof import('../src/app/api/inbox/[leadId]/route')
let leadRoute: typeof import('../src/app/api/leads/[leadId]/route')
let panelLeadCollection: typeof import('../src/app/api/leads/route')
let importRoute: typeof import('../src/app/api/leads/import/route')
let v1Route: typeof import('../src/app/api/v1/companies/[idOrSlug]/leads/[leadId]/route')
let v1LeadCollection: typeof import('../src/app/api/v1/companies/[idOrSlug]/leads/route')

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
    companies, settings, companyMembers, recoveryLeads, sacAuditEvents, sacPendingItems, agentActivityLogs, leadTags, whatsappMessages,
    metaConversionEvents, ga4ConversionEvents, webhookReceived, companyPauseSwitches,
  ])) as unknown as Harness
  // Exercita leads legados sem indicador antes de receberem um retorno.
  await harness.pg.query('alter table recovery_leads alter column follow_up_has_time drop not null')
  activeDb = harness.db as unknown as Record<string, unknown>
  pipelineRoute = await import('../src/app/api/pipeline/[leadId]/route')
  inboxRoute = await import('../src/app/api/inbox/[leadId]/route')
  leadRoute = await import('../src/app/api/leads/[leadId]/route')
  panelLeadCollection = await import('../src/app/api/leads/route')
  importRoute = await import('../src/app/api/leads/import/route')
  v1Route = await import('../src/app/api/v1/companies/[idOrSlug]/leads/[leadId]/route')
  v1LeadCollection = await import('../src/app/api/v1/companies/[idOrSlug]/leads/route')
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

describe('retorno na API v1', () => {
  const iso = '2026-12-13T19:30:00.000Z'

  async function readFollowUp(response: NextResponse, status: number) {
    assert.equal(response.status, status, await response.clone().text())
    const { lead } = await response.json() as {
      lead: { id: number; followUpDate: string | null; followUpHasTime: boolean; contextVersion: number }
    }
    const { rows: [saved] } = await harness.pg.query(`
      select to_char(follow_up_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as date,
             follow_up_has_time as "hasTime", context_version as version
      from recovery_leads where id = $1
    `, [lead.id])
    assert.deepEqual(saved, {
      date: lead.followUpDate, hasTime: lead.followUpHasTime, version: lead.contextVersion,
    })
    return lead
  }

  function postLead(phone: string, followUpDate: unknown, followUpHasTime?: boolean | null) {
    const request = new NextRequest('http://localhost/api/v1/companies/1/leads', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone, followUpDate, followUpHasTime }),
    })
    return v1LeadCollection.POST(request, { params: Promise.resolve({ idOrSlug: '1' }) })
  }

  async function createLead(phone: string, followUpHasTime?: boolean) {
    const lead = await readFollowUp(await postLead(phone, iso, followUpHasTime), 201)
    assert.equal(lead.followUpDate, iso)
    assert.equal(lead.followUpHasTime, followUpHasTime ?? true)
    return lead
  }

  test('PATCH com ISO em minúsculas grava o retorno e propaga a pausa do bot', async () => {
    const created = await createLead('5500000000910', true)
    const response = await legacyPatch('v1', created.id, {
      botPaused: true,
      followUpDate: '2026-12-13t19:30:00z',
    })
    const updated = await readFollowUp(response, 200)
    assert.equal(updated.followUpDate, iso)
    assert.equal(updated.followUpHasTime, true)
    assert.equal(updated.contextVersion, created.contextVersion)
    const { rows } = await harness.pg.query('select bot_paused from recovery_leads where id = $1', [created.id])
    assert.deepEqual(rows, [{ bot_paused: true }])
    assert.deepEqual(propagateCentralBotPause.mock.calls.map(call => call.arguments[0]), [{
      company: company(), channel: 'whatsapp', phone: '5500000000910', paused: true,
      by: 'Bia (Agente IA)', leadId: created.id,
    }])
  })

  test('POST com hora, PATCH do mesmo instante sem indicador preserva hora e versão', async () => {
    const created = await createLead('5500000000707', true)
    for (const followUpDate of [iso, '2026-12-13t19:30:00z', '2026-12-13T16:30:00-03:00']) {
      const updated = await readFollowUp(await legacyPatch('v1', created.id, { followUpDate }), 200)
      assert.equal(updated.followUpDate, iso)
      assert.equal(updated.followUpHasTime, true)
      assert.equal(updated.contextVersion, created.contextVersion)
    }
  })

  test('PATCH no mesmo instante preserva false e aceita true e false explícitos', async () => {
    const created = await createLead('5500000000708', false)
    const repeated = await readFollowUp(await legacyPatch('v1', created.id, { followUpDate: '2026-12-13t16:30:00-0300' }), 200)
    assert.equal(repeated.followUpHasTime, false)
    assert.equal(repeated.contextVersion, created.contextVersion)

    for (const [index, followUpHasTime] of [true, false].entries()) {
      const updated = await readFollowUp(await legacyPatch('v1', created.id, { followUpDate: iso, followUpHasTime }), 200)
      assert.equal(updated.followUpDate, iso)
      assert.equal(updated.followUpHasTime, followUpHasTime)
      assert.equal(updated.contextVersion, created.contextVersion + index + 1)
    }
    const flagOnly = await readFollowUp(await legacyPatch('v1', created.id, { followUpHasTime: true }), 200)
    assert.equal(flagOnly.followUpDate, iso)
    assert.equal(flagOnly.followUpHasTime, true)
    assert.equal(flagOnly.contextVersion, created.contextVersion + 3)
  })

  test('PATCH preserva o indicador quando o instante muda e limpa o retorno com null', async () => {
    const created = await createLead('5500000000709', true)
    const changes = [
      { input: '2026-12-13T20:30:00Z', iso: '2026-12-13T20:30:00.000Z', hasTime: true },
      { input: '2026-12-13T18:30', iso: new Date('2026-12-13T18:30').toISOString(), hasTime: true },
      { input: null, iso: null, hasTime: false },
    ]
    for (const [index, change] of changes.entries()) {
      const updated = await readFollowUp(await legacyPatch('v1', created.id, { followUpDate: change.input }), 200)
      assert.equal(updated.followUpDate, change.iso)
      assert.equal(updated.followUpHasTime, change.hasTime)
      assert.equal(updated.contextVersion, created.contextVersion + index + 1)
    }
  })

  test('POST e PATCH v1 preservam horas explícitas e tratam indicador nulo como omitido', async (t) => {
    const midnight = '2026-12-13T00:00:00.000Z'
    const cases = [
      { label: 'meia-noite UTC com true', input: midnight, flag: true, date: midnight },
      { label: 'hora local com offset', input: '2026-12-12T21:00:00-03:00', flag: null, date: midnight },
      { label: 'hora local sem offset', input: '2026-12-13T00:00', date: new Date('2026-12-13T00:00').toISOString() },
      { label: 'um milissegundo após a meia-noite', input: '2026-12-13T00:00:00.001Z', date: '2026-12-13T00:00:00.001Z' },
      { label: 'indicador nulo sem data', flag: null, date: null },
    ]
    for (const [index, { label, input, flag, date }] of cases.entries()) {
      await t.test(label, async () => {
        const created = await readFollowUp(await postLead(`550000000092${index}`, input, flag), 201)
        assert.equal(created.followUpDate, date)
        assert.equal(created.followUpHasTime, date !== null)

        const previous = await createLead(`550000000093${index}`, true)
        const updated = await readFollowUp(await legacyPatch('v1', previous.id, {
          followUpDate: input, followUpHasTime: flag,
        }), 200)
        assert.equal(updated.followUpDate, input === undefined ? iso : date)
        assert.equal(updated.followUpHasTime, true)
      })
    }
  })
})

describe('vencimento na fila após gravar um retorno', () => {
  async function loadAttention(view: 'today' | 'overdue', now: string) {
    const { loadSacAttention } = await import('../src/lib/sac-attention')
    return loadSacAttention({ companyId: 1, userId: 'u1', view, page: 1, pageSize: 25, now: new Date(now) })
  }

  test('Inbox, Kanban, Leads e v1 usam os segundos gravados para determinar o vencimento', async () => {
    const routes = ['inbox', 'pipeline', 'leads', 'v1'] as const
    const followUpDate = '2026-12-13T12:00:43-03:00'
    const ids = []
    for (const [index, route] of routes.entries()) {
      const id = 18_610 + index
      ids.push(id)
      await harness.db.insert(recoveryLeads).values({
        id, companyId: 1, phone: `551199778${id}`, eventType: 'atendimento', contextVersion: 1,
        followUpDate: new Date('2026-12-13T12:00:00-03:00'), followUpHasTime: true,
      })
      const response = route === 'inbox' || route === 'pipeline'
        ? await patch(route, id, { followUpDate, expectedContextVersion: 1, dirtyFields: ['followUpDate'] })
        : await legacyPatch(route, id, { followUpDate })
      assert.equal(response.status, 200, `${route} ${await response.text()}`)
    }

    const today = await loadAttention('today', '2026-12-13T12:00:42.999-03:00')
    const overdue = await loadAttention('overdue', '2026-12-13T12:00:43.001-03:00')
    for (const id of ids) {
      assert.equal(today.items.find(item => item.leadId === id)?.dueAt, '2026-12-13T15:00:43.000Z')
      assert.equal(overdue.items.find(item => item.leadId === id)?.dueAt, '2026-12-13T15:00:43.000Z')
    }
  })

  test('POST e PATCH v1 com retorno só por data vencem na virada de dia em São Paulo', async (t) => {
    const cases = [
      { label: 'data pura com true', followUpDate: '2026-12-13', followUpHasTime: true },
      { label: 'data pura com espaço final', followUpDate: '2026-12-13 ' },
      { label: 'data pura com null', followUpDate: '2026-12-13', followUpHasTime: null },
      { label: 'meia-noite UTC', followUpDate: '2026-12-13T00:00:00.000Z' },
      { label: 'meia-noite UTC com null', followUpDate: '2026-12-13T00:00:00.000Z', followUpHasTime: null },
      { label: 'meia-noite com offset zero', followUpDate: '2026-12-13T00:00:00+00:00' },
    ]
    for (const [index, { label, ...fields }] of cases.entries()) {
      await t.test(label, async () => {
        const request = new NextRequest('http://localhost/api/v1/companies/1/leads', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ phone: `551199778862${index}`, ...fields }),
        })
        const response = await v1LeadCollection.POST(request, { params: Promise.resolve({ idOrSlug: '1' }) })
        assert.equal(response.status, 201, await response.clone().text())
        const { lead: created } = await response.json()
        const patchedId = 18_620 + index
        await harness.db.insert(recoveryLeads).values({
          id: patchedId, companyId: 1, phone: `551199778863${index}`, eventType: 'atendimento',
          followUpDate: new Date('2026-12-12T19:30:00Z'), followUpHasTime: true,
        })
        const patched = await legacyPatch('v1', patchedId, fields)
        assert.equal(patched.status, 200, await patched.clone().text())
        const { lead: updated } = await patched.json()
        for (const lead of [created, updated]) {
          assert.equal(lead.followUpDate, '2026-12-13T00:00:00.000Z')
          assert.equal(lead.followUpHasTime, false)
        }

        const beforeMidnight = '2026-12-12T23:59:59.999-03:00'
        const today = await loadAttention('today', beforeMidnight)
        const tooEarly = await loadAttention('overdue', beforeMidnight)
        const overdue = await loadAttention('overdue', '2026-12-13T00:00:00-03:00')
        for (const id of [created.id, patchedId]) {
          assert.ok(!tooEarly.items.some(item => item.leadId === id))
          for (const view of [today, overdue]) {
            const item = view.items.find(item => item.leadId === id)
            assert.ok(item && 'dueHasTime' in item)
            assert.equal(item.dueHasTime, false)
          }
        }
      })
    }
  })
})

describe('contrato HTTP de followUpDate', () => {
  const iso = '2026-12-13T19:30:00.000Z'
  const invalidContext = 'followUpDate inválida.'
  const invalidType = 'followUpDate deve ser uma data válida ou nulo.'
  const saoPauloNoons = ['2026-12-13T15:00:00.000Z', '2018-12-13T14:00:00.000Z']
  const cases: {
    label: string
    input: unknown
    contextDate?: string | null
    contextError?: string
    calendarError?: boolean
    v1Date?: string
  }[] = [
    { label: 'omitido', input: undefined, contextDate: iso },
    { label: 'ISO com Z', input: iso, contextDate: iso },
    { label: 'ISO em minúsculas', input: '2026-12-13t19:30:00z', contextDate: iso },
    { label: 'ISO com offset', input: '2026-12-13t16:30:00-03:00', contextDate: iso },
    { label: 'meio-dia da aba antiga', input: '2026-12-13T15:00:00.000Z', contextDate: '2026-12-13T15:00:00.000Z' },
    { label: 'meio-dia com offset equivalente', input: '2026-12-13T12:00:00-03:00', contextDate: '2026-12-13T15:00:00.000Z' },
    { label: 'meio-dia em horário de verão', input: '2018-12-13T14:00:00.000Z', contextDate: '2018-12-13T14:00:00.000Z' },
    { label: 'um segundo após meio-dia', input: '2026-12-13T15:00:01.000Z', contextDate: '2026-12-13T15:00:01.000Z' },
    { label: 'um milissegundo após meio-dia', input: '2026-12-13T15:00:00.001Z', contextDate: '2026-12-13T15:00:00.001Z' },
    { label: 'ISO com fração longa no mesmo minuto', input: '2026-12-13T19:30:42.1234567Z', contextDate: '2026-12-13T19:30:42.123Z' },
    { label: 'ISO com fração longa em outro minuto', input: '2026-12-13T19:31:42.1234567Z', contextDate: '2026-12-13T19:31:42.123Z' },
    { label: 'só data', input: '2026-12-13', contextDate: '2026-12-13T15:00:00.000Z' },
    { label: 'só data com espaços', input: ' 2026-12-13 ', contextDate: new Date(' 2026-12-13 ').toISOString(), v1Date: '2026-12-13T00:00:00.000Z' },
    { label: 'sem offset', input: '2026-12-13T16:30', contextDate: new Date('2026-12-13T16:30').toISOString() },
    { label: 'datetime com espaço', input: '2026-12-13 19:30:00+00', contextDate: iso },
    { label: 'ISO com espaços externos', input: ` ${iso} `, contextError: invalidContext },
    { label: 'só espaços', input: '   ', contextError: invalidContext },
    { label: 'RFC 2822', input: 'Sun, 13 Dec 2026 19:30:00 GMT', contextDate: iso },
    { label: 'data com barras', input: '12/13/2026', contextDate: new Date('12/13/2026').toISOString() },
    { label: 'meia-noite como 24h', input: '2026-12-13T24:00:00Z', contextDate: '2026-12-14T00:00:00.000Z', v1Date: '2026-12-14T00:00:00.000Z' },
    { label: 'dia inválido só data', input: '2026-02-30', calendarError: true },
    { label: 'dia inválido com hora', input: '2026-02-30T19:30:00Z', contextError: invalidContext },
    { label: 'timestamp numérico', input: Date.parse(iso), contextError: invalidType },
    { label: 'número curto', input: 1, contextError: invalidType },
    { label: 'array com data', input: [iso], contextError: invalidType },
    { label: 'true', input: true, contextError: invalidType },
    { label: 'zero', input: 0, contextError: invalidType },
    { label: 'false', input: false, contextError: invalidType },
    { label: 'null', input: null, contextDate: null },
    { label: 'vazio', input: '', contextDate: null },
    { label: 'texto inválido', input: 'data inválida', contextError: invalidContext },
    { label: 'objeto sem data', input: {}, contextError: invalidType },
    { label: 'objeto sem coerção', input: { toString: 'inválido' }, contextError: invalidType },
  ]

  function readSaved(phone: string) {
    return harness.pg.query(`
      select to_char(follow_up_date, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as date,
             follow_up_has_time as "hasTime", follow_up_note as note, name, bot_paused as paused
      from recovery_leads where phone = $1
    `, [phone])
  }

  const routes = ['inbox', 'pipeline', 'leads', 'v1-patch', 'v1-post', 'panel-post', 'import'] as const
  for (const [routeIndex, route] of routes.entries()) {
    test(route, async (t) => {
      for (const [caseIndex, sample] of cases.entries()) {
        await t.test(sample.label, async () => {
          const { input, contextDate, contextError, calendarError, v1Date } = sample
          const phone = `551199770${routeIndex}${String(caseIndex).padStart(3, '0')}`
          const id = 8000 + routeIndex * 100 + caseIndex
          const v1 = route === 'v1-post' || route === 'v1-patch'
          const ignoresDate = route === 'panel-post' || route === 'import'
          const existing = route !== 'v1-post' && route !== 'panel-post'
          if (existing) await harness.db.insert(recoveryLeads).values({
            id, companyId: 1, phone, name: 'Antes', platform: 'sac', channel: 'whatsapp',
            eventType: 'atendimento', followUpDate: new Date(iso), followUpHasTime: true, botPaused: false,
          })
          const original = (await readSaved(phone)).rows
          const pauseCalls = propagateCentralBotPause.mock.callCount()
          const fields = { followUpDate: input, followUpNote: 'Prova de gravação', botPaused: true }
          const request = (url: string, body: unknown) => new NextRequest(`http://localhost/api/${url}`, {
            method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
          })
          let response: NextResponse
          if (route === 'v1-post') {
            response = await v1LeadCollection.POST(request('v1/companies/1/leads', { phone, ...fields }), { params: Promise.resolve({ idOrSlug: '1' }) })
          } else if (route === 'panel-post') {
            response = await panelLeadCollection.POST(request('leads', { phone, name: 'Prova de gravação', ...fields }))
          } else if (route === 'import') {
            response = await importRoute.POST(request('leads/import', { items: [{ phone, name: 'Prova de gravação', ...fields }], ...fields }))
          } else if (route === 'inbox' || route === 'pipeline') {
            response = await patch(route, id, { ...fields, expectedContextVersion: await version(id), dirtyFields: ['followUpDate', 'followUpNote'] })
          } else {
            response = await legacyPatch(route === 'v1-patch' ? 'v1' : 'leads', id, fields)
          }

          // Coerções e erros do driver em fdc563e, com exceções de v1 na tabela.
          let error = contextError
          let expectedDate = contextDate ?? null
          if (calendarError) error = route === 'leads' ? 'Data de retorno inválida' : 'Data de retorno inválida.'
          if (v1) {
            error = undefined
            try {
              expectedDate = v1Date ?? (input
                ? new Date(route === 'v1-post' ? input as string : String(input)).toISOString()
                : input === undefined && existing ? iso : null)
            } catch (err) {
              error = (err as Error).message
            }
          }
          if (ignoresDate) {
            error = undefined
            expectedDate = existing ? iso : null
          }

          const json = await response.json()
          const { rows } = await readSaved(phone)
          if (error) {
            assert.equal(response.status, v1 ? 500 : 400)
            assert.deepEqual(json, { error })
            assert.deepEqual(rows, original)
          } else {
            assert.equal(response.status, route === 'v1-post' ? 201 : 200, JSON.stringify(json))
            assert.equal(rows.length, 1)
            assert.equal(rows[0].date, expectedDate)
            const dateOnly = (v1 && v1Date !== undefined) || (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input))
            const expectedFlag = expectedDate !== null && (
              ignoresDate || (!dateOnly && (existing || !saoPauloNoons.includes(expectedDate)))
            )
            assert.equal(rows[0].hasTime, expectedFlag)
            assert.equal(rows[0].note, ignoresDate ? null : fields.followUpNote)
            if (ignoresDate) assert.equal(rows[0].name, 'Prova de gravação')
            if (route === 'import') {
              assert.deepEqual(json, {
                success: true, batchId: null, batchStatus: null, recipientCount: 0, total: 1,
                inserted: 0, updated: 1, alreadyExisting: 1, skipped: 0, tagFailed: 0, dispatchRecipientFailed: 0, errors: [],
              })
            } else {
              assert.equal(json[v1 || route === 'leads' ? 'ok' : 'success'], true)
              assert.equal(json.lead.followUpDate, expectedDate)
              assert.equal(json.lead.followUpHasTime, expectedFlag)
            }
          }
          const paused = route === 'v1-patch' && !error
          const calls = propagateCentralBotPause.mock.calls.slice(pauseCalls).map(call => call.arguments[0])
          assert.deepEqual(calls, paused ? [{
            company: company(), channel: 'whatsapp', phone, paused: true, by: 'Bia (Agente IA)', leadId: id,
          }] : [])
          if (!error) assert.equal(rows[0].paused, paused)
        })
      }
    })
  }

  const before = '2026-12-13T19:30:00.000Z'
  const noon = '2026-12-14T15:00:00.000Z'
  const later = '2026-12-14T19:30:43.271Z'
  const day = '2026-12-14'
  const previousValues = [true, false, null] as const
  const savedValue = [true, false, null] as const
  const keepsOrInfersNoTime = [true, false, false] as const
  const keepsOrInfersTime = [true, false, true] as const
  const withTime = [true, true, true] as const
  const withoutTime = [false, false, false] as const
  const updates = [
    { label: 'sem campos de retorno', input: undefined, flag: undefined, date: before, expected: savedValue },
    { label: 'ISO do mesmo instante', input: '2026-12-13t16:30:00-0300', flag: undefined, date: before, expected: keepsOrInfersTime },
    { label: 'remarca para meio-dia de outro dia', input: noon, flag: undefined, date: noon, expected: keepsOrInfersNoTime },
    { label: 'remarca com segundos e milissegundos', input: later, flag: undefined, date: later, expected: keepsOrInfersTime },
    { label: 'um milissegundo após meio-dia', input: '2026-12-14T15:00:00.001Z', flag: undefined, date: '2026-12-14T15:00:00.001Z', expected: keepsOrInfersTime },
    { label: 'somente data', input: day, flag: undefined, date: noon, expected: withoutTime },
    { label: 'somente data com true explícito', input: day, flag: true, date: noon, expected: withTime },
    { label: 'somente data com false explícito', input: day, flag: false, date: noon, expected: withoutTime },
    { label: 'meio-dia com true explícito', input: noon, flag: true, date: noon, expected: withTime },
    { label: 'instante com false explícito', input: later, flag: false, date: later, expected: withoutTime },
    { label: 'true sem data no corpo', input: undefined, flag: true, date: before, expected: withTime },
    { label: 'false sem data no corpo', input: undefined, flag: false, date: before, expected: withoutTime },
    { label: 'limpa o retorno', input: null, flag: undefined, date: null, expected: withoutTime },
    { label: 'limpa o retorno e grava true explícito', input: null, flag: true, date: null, expected: withTime },
  ]
  const patchRoutes = ['inbox', 'pipeline', 'leads', 'v1'] as const
  for (const [routeIndex, route] of patchRoutes.entries()) {
    test(`${route}: formato do retorno × indicador anterior`, async (t) => {
      for (const [index, { label, input, flag, date, expected }] of updates.entries()) {
        for (const [previousIndex, hadTime] of previousValues.entries()) {
          await t.test(`${label} [anterior: ${hadTime}]`, async () => {
            const id = 8800 + routeIndex * 100 + index * previousValues.length + previousIndex
            const phone = `551199779${id}`
            const v1DateOnly = route === 'v1' && input === day
            const hasTime = v1DateOnly ? false : expected[previousIndex]
            const expectedDate = v1DateOnly ? '2026-12-14T00:00:00.000Z' : date
            await harness.db.insert(recoveryLeads).values({
              id, companyId: 1, phone, eventType: 'atendimento', contextVersion: 1,
              followUpDate: new Date(before), followUpHasTime: hadTime,
            })
            const editsReturn = input !== undefined || flag !== undefined
            const fields = editsReturn
              ? { followUpDate: input, followUpHasTime: flag }
              : { followUpNote: 'Nota sem alteração da data ou do indicador' }
            const contextRoute = route === 'inbox' || route === 'pipeline'
            const response = contextRoute
              ? await patch(route, id, {
                ...fields, expectedContextVersion: 1,
                dirtyFields: [editsReturn ? (input === undefined ? 'followUpHasTime' : 'followUpDate') : 'followUpNote'],
              })
              : await legacyPatch(route, id, fields)
            assert.equal(response.status, 200, await response.clone().text())
            const { lead } = await response.json()
            const { rows: [saved] } = await readSaved(phone)
            assert.equal(lead.followUpDate, expectedDate)
            assert.equal(lead.followUpHasTime, hasTime)
            assert.equal(saved.date, expectedDate)
            assert.equal(saved.hasTime, hasTime)
            assert.equal(await version(id), 1 + Number(contextRoute || !editsReturn || expectedDate !== before || hasTime !== hadTime))
            if (expectedDate) {
              const due = Date.parse(expectedDate)
              assert.equal(isFollowUpOverdue(expectedDate, hasTime, new Date(due - 1)), false)
              assert.equal(isFollowUpOverdue(expectedDate, hasTime, new Date(due + 1)), hasTime === true)
              assert.equal(isFollowUpOverdue(expectedDate, hasTime, new Date(due + 86_400_000)), true)
            }
          })
        }
      }
    })
  }

  test('v1-post: formato do retorno sem valor anterior', async (t) => {
    const creations = [
      { label: 'meio-dia em São Paulo', input: noon, hasTime: false },
      { label: 'meio-dia no horário de verão', input: '2018-12-13T14:00:00.000Z', hasTime: false },
      { label: 'outro horário', input: later, hasTime: true },
      { label: 'meio-dia com true explícito', input: noon, flag: true, hasTime: true },
      { label: 'outro horário com false explícito', input: later, flag: false, hasTime: false },
      { label: 'somente data', input: day, hasTime: false },
      { label: 'somente data com true explícito', input: day, flag: true, hasTime: false },
      { label: 'somente data com false explícito', input: day, flag: false, hasTime: false },
      { label: 'sem campos de retorno', input: undefined, hasTime: false },
      { label: 'true sem data no corpo', input: undefined, flag: true, hasTime: true },
      { label: 'data nula sem indicador', input: null, hasTime: false },
      { label: 'data nula com true explícito', input: null, flag: true, hasTime: true },
    ]
    for (const [index, { label, input, flag, hasTime }] of creations.entries()) {
      await t.test(label, async () => {
        const phone = `55119978000${index}`
        const request = new NextRequest('http://localhost/api/v1/companies/1/leads', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ phone, followUpDate: input, followUpHasTime: flag }),
        })
        const response = await v1LeadCollection.POST(request, { params: Promise.resolve({ idOrSlug: '1' }) })
        assert.equal(response.status, 201, await response.clone().text())
        const { lead } = await response.json()
        const { rows: [saved] } = await readSaved(phone)
        const expectedDate = input ? new Date(input).toISOString() : null
        assert.equal(lead.followUpDate, expectedDate)
        assert.equal(lead.followUpHasTime, hasTime)
        assert.equal(saved.date, expectedDate)
        assert.equal(saved.hasTime, hasTime)
      })
    }
  })
})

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
