// Fatia 3.1 contra PostgreSQL descartável (PGlite): corrida Kanban x Inbox com
// versão, etapa e evento na mesma query, "de" vindo da própria gravação,
// correlação pelo contextVersion, autor sem e-mail, e "Último contato" na
// regra do Histórico (envio falho não conta, vínculo legado), em ISO UTC, com
// paginação estável por asOf. Nunca toca DATABASE_URL.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/crm-sac-f31.pglite.test.ts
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

const currentCompanyId = 1
let currentActorName = 'Ana Teste'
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
    requireSacActor: async () => ({ company: company(), user: { id: 'u1' }, role: 'membro', memberId: 1, actorId: 'u1', actorName: currentActorName }),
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
  await db.insert(companies).values({ id: 1, name: 'Empresa 1', slug: 'empresa-1' })
  await db.insert(settings).values({ companyId: 1, pipelineColumns: [
    { id: 'novo_contato', label: 'Novo Contato', color: '#000' }, { id: 'agendado', label: 'Agendado', color: '#000' },
    { id: 'proposta', label: 'Proposta Enviada', color: '#000' }, { id: 'perdido', label: 'Perdido', color: '#000' },
  ] })
  const lead = (id: number, extra: Record<string, unknown> = {}) => db.insert(recoveryLeads).values({
    id, companyId: 1, phone: `55119900${id}`, name: `Lead ${id}`, platform: 'sac', channel: 'whatsapp', eventType: 'atendimento',
    trackingSource: 'whatsapp_direto', pipelineStage: 'novo_contato', status: 'pending', createdAt: new Date('2026-11-20T10:00:00Z'), ...extra,
  })
  for (const id of [501, 502, 503, 504, 505]) await lead(id)
  // Leads da lista (outubro, fora dos de cima): só mensagens definem a ordem.
  for (const id of [601, 602, 603, 604, 605]) await lead(id, { createdAt: new Date('2026-10-05T10:00:00Z') })
  const msg = (values: Record<string, unknown>) => db.insert(whatsappMessages).values({ companyId: 1, content: 'x', sentBy: 'user', ...values } as never)
  await msg({ leadId: 601, phone: '55119900601', direction: 'inbound', createdAt: new Date('2026-10-10T10:00:00Z') })
  // Envio que FALHOU depois: não é contato.
  await msg({ leadId: 601, phone: '55119900601', direction: 'outbound', sentBy: 'human', sendState: 'failed', createdAt: new Date('2026-10-10T12:00:00Z') })
  // Legado: sem lead_id, mesmo telefone e canal. Conta, como no Histórico.
  await msg({ leadId: null, phone: '55119900602', direction: 'inbound', createdAt: new Date('2026-10-10T11:00:00Z') })
  // Legado de OUTRO canal: não conta.
  await msg({ leadId: null, phone: '55119900603', channel: 'instagram', direction: 'inbound', createdAt: new Date('2026-10-10T13:00:00Z') })
  // Envio aceito: conta.
  await msg({ leadId: 604, phone: '55119900604', direction: 'outbound', sentBy: 'human', sendState: 'accepted', createdAt: new Date('2026-10-10T09:00:00Z') })
  await msg({ leadId: 605, phone: '55119900605', direction: 'inbound', createdAt: new Date('2026-10-10T08:00:00Z') })
})

after(async () => { await harness?.close() })

test('lista de Leads entrega os mesmos nomes de Detalhes, com evidência restrita à empresa', async () => {
  const db = harness.db
  await db.insert(companies).values({ id: 2, name: 'Empresa 2', slug: 'empresa-2' })
  const createdAt = new Date('2026-12-12T10:00:00Z')
  const names = { campaign: 'Captação de dezembro', adset: 'Público da Serra', ad: 'IMG A time 11/12' }
  const headline = 'Anúncio no Status'
  const adId = '120250239095140691'
  const secret = 'token-ficticio-do-referral'
  const insertLead = (id: number, extra: Record<string, unknown>) => db.insert(recoveryLeads).values({
    id, companyId: 1, phone: `5511999900${id}`, platform: 'sac', channel: 'whatsapp',
    eventType: 'atendimento', trackingSource: 'meta_ads', metaAdId: adId, createdAt,
    ...extra,
  })
  const rawPayload = {
    referral: {
      source_id: adId, campaign_name: 'Campanha do referral', adset_name: names.adset,
      ad_name: names.ad, resolved_at: '2026-12-13T10:00:00Z', headline,
      source_url: `https://example.invalid/?access_token=${secret}`,
      body: 'Telefone alternativo 5511999912345',
    },
  }
  await insertLead(701, { utmCampaign: names.campaign, adName: headline, ctwaClid: secret, rawPayload })
  await insertLead(702, { utmCampaign: 'Campanha emprestada', adName: 'Criativo emprestado' })
  await insertLead(703, { companyId: 2, utmCampaign: 'Campanha da empresa 2', adName: 'Outro criativo' })
  await insertLead(704, {
    platform: 'meta_lead_ads', metaLeadgenId: '1234', metaFormId: '4321',
    utmCampaign: 'Campanha do formulário orgânico', adName: 'Criativo do formulário',
  })
  await insertLead(705, {
    rawPayload: { referral: { source_id: adId, campaign_name: 'Campanha do referral', adset_name: names.adset, headline } },
    adName: headline,
  })

  const click = (leadId: number, companyId: number) => db.insert(sacAuditEvents).values({
    leadId, companyId, type: 'whatsapp_inbound_referral_check', actorType: 'system',
    payload: { accepted: true, leadIsNew: true }, occurredAt: createdAt,
  })
  await click(701, 1)
  await click(702, 2)
  await click(703, 2)
  await db.insert(sacAuditEvents).values({
    leadId: 704, companyId: 1, type: 'lead_form_submitted', actorType: 'system',
    payload: { source: 'meta_leadgen', leadgenId: '1234', isOrganic: true }, occurredAt: createdAt,
  })
  for (const [companyId, phone] of [[2, '5511999900702'], [1, '5511999900705']] as const) {
    await db.insert(whatsappMessages).values({
      companyId, phone, channel: 'whatsapp', direction: 'inbound', sentBy: 'user',
      content: 'Olá', createdAt,
    })
  }

  const response = await leadsRoute.GET(new NextRequest('http://localhost/api/leads?from=2026-12-01&to=2026-12-31'))
  assert.equal(response.status, 200)
  const rows = await response.json() as { id: number; adOrigin: unknown }[]
  const byId = new Map(rows.map(row => [row.id, row.adOrigin]))
  assert.deepEqual(byId.get(701), names)
  assert.equal(byId.get(702), null, 'auditoria e mensagem de outra empresa não confirmam')
  assert.equal(byId.has(703), false, 'lead da outra empresa fica fora da lista')
  assert.equal(byId.get(704), null, 'formulário orgânico na auditoria')
  assert.deepEqual(byId.get(705), { ...names, campaign: 'Campanha do referral', ad: headline })

  const detail = await originRoute.GET(new Request('http://localhost/api/inbox/701/origin'), { params: Promise.resolve({ leadId: '701' }) })
  assert.equal(detail.status, 200)
  const originRows = (await detail.json()).details.origin.rows as { key: string; value: string; hint?: string }[]
  for (const key of ['campaign', 'adset', 'ad'] as const) {
    assert.equal(originRows.find(row => row.key === key)?.value.split(' · ID ')[0], names[key])
  }
  assert.equal(originRows.find(row => row.key === 'headline')?.value, headline)
  assert.equal(originRows.find(row => row.key === 'ad')?.hint, undefined)
})

describe('fatia 3.1', () => {
  test('[1] corrida Kanban x Inbox: card velho recebe 409 e não sobrescreve "Agendado" (arrastar nem editar só Observações)', async () => {
    const v1 = await version(501)
    const inbox = await patch('inbox', 501, { pipelineStage: 'agendado', dirtyFields: ['pipelineStage'], expectedContextVersion: v1 })
    assert.equal(inbox.status, 200)
    const drag = await patch('pipeline', 501, { stage: 'perdido', expectedContextVersion: v1 })
    assert.equal(drag.status, 409)
    assert.equal((await drag.json()).code, 'CONTEXT_CONFLICT')
    const notesOnly = await patch('pipeline', 501, { notes: 'ligar à tarde', expectedContextVersion: v1 })
    assert.equal(notesOnly.status, 409)
    let [row] = (await harness.pg.query('select pipeline_stage, notes from recovery_leads where id = 501')).rows
    assert.deepEqual(row, { pipeline_stage: 'agendado', notes: null })
    // Sem versão também não passa mais (428).
    assert.equal((await patch('pipeline', 501, { stage: 'perdido' })).status, 428)
    // Com a versão atual, editar só Observações não mexe na etapa.
    assert.equal((await patch('pipeline', 501, { notes: 'ligar à tarde', expectedContextVersion: await version(501) })).status, 200);
    [row] = (await harness.pg.query('select pipeline_stage, notes from recovery_leads where id = 501')).rows
    assert.deepEqual(row, { pipeline_stage: 'agendado', notes: 'ligar à tarde' })
    assert.equal((await stageEvents(501)).length, 1)
  })

  test('[1] dois movimentos com a mesma versão: um grava, o outro 409; um evento só, com o "de" certo', async () => {
    const v = await version(502)
    const results = await Promise.all([
      patch('pipeline', 502, { stage: 'proposta', expectedContextVersion: v }),
      patch('pipeline', 502, { stage: 'perdido', expectedContextVersion: v }),
    ])
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
    const events = await stageEvents(502)
    assert.equal(events.length, 1)
    assert.equal((events[0].payload as { from: string }).from, 'novo_contato')
    // Próximo movimento parte da etapa gravada.
    const now = (await harness.pg.query('select pipeline_stage from recovery_leads where id = 502')).rows[0].pipeline_stage as string
    assert.equal((await patch('pipeline', 502, { stage: 'agendado', expectedContextVersion: await version(502) })).status, 200)
    const second = (await stageEvents(502))[1].payload as { from: string; to: string }
    assert.deepEqual([second.from, second.to], [now, 'agendado'])
  })

  test('[2] "de" vem da gravação: etapa mudada por rota sem versão entre a leitura e o UPDATE = nada gravado', async () => {
    const { updateLeadWithStageAudit } = await import('../src/lib/pipeline-stage-audit')
    const { sql } = await import('drizzle-orm')
    const stale = { pipelineStage: 'novo_contato', status: 'pending', eventType: 'atendimento', priority: null }
    // Outra rota (ex.: API v1) muda a etapa sem subir a versão.
    await harness.pg.query("update recovery_leads set pipeline_stage = 'proposta' where id = 503")
    const v = await version(503)
    const result = await updateLeadWithStageAudit({
      companyId: 1, leadId: 503, before: stale, expectedVersion: v, actorId: 'u1', actorName: 'Ana', via: 'kanban',
      set: { pipelineStage: 'perdido', contextVersion: sql`coalesce(${recoveryLeads.contextVersion}, 1) + 1` },
    })
    assert.equal(result.lead, null)
    assert.equal((await stageEvents(503)).length, 0)
    const [row] = (await harness.pg.query('select pipeline_stage from recovery_leads where id = 503')).rows
    assert.equal(row.pipeline_stage, 'proposta')
  })

  test('[2] etapa e evento na MESMA query: se o evento falha, a etapa não muda', async () => {
    await harness.pg.query("alter table sac_audit_events add constraint teste_sem_etapa check (type <> 'pipeline_stage_changed') not valid")
    try {
      const v = await version(504)
      const res = await patch('pipeline', 504, { stage: 'perdido', expectedContextVersion: v })
      assert.equal(res.status, 500)
      const [row] = (await harness.pg.query('select pipeline_stage, coalesce(context_version, 1) as v from recovery_leads where id = 504')).rows
      assert.deepEqual(row, { pipeline_stage: 'novo_contato', v })
    } finally {
      await harness.pg.query('alter table sac_audit_events drop constraint teste_sem_etapa')
    }
  })

  test('[2][6] conversa: evento e context_updated com a MESMA versão; Histórico mostra uma vez; autor sem nome nunca grava e-mail', async () => {
    currentActorName = 'ana.operadora@example.com'
    try {
      const v = await version(505)
      const res = await patch('inbox', 505, { pipelineStage: 'perdido', dirtyFields: ['pipelineStage'], expectedContextVersion: v })
      assert.equal(res.status, 200)
      const { rows } = await harness.pg.query("select type, actor_id, actor_name, payload from sac_audit_events where lead_id = 505 order by id")
      const stage = rows.find(r => r.type === 'pipeline_stage_changed')!
      const ctx = rows.find(r => r.type === 'context_updated')!
      assert.equal((stage.payload as { contextVersion: number }).contextVersion, v + 1)
      assert.equal((ctx.payload as { contextVersion: number }).contextVersion, v + 1)
      assert.ok(!JSON.stringify(rows).includes('@'), 'nenhum e-mail nos eventos')
      assert.deepEqual([stage.actor_id, stage.actor_name, ctx.actor_name], ['u1', 'Atendente', 'Atendente'])
      const items = await timeline(505)
      assert.deepEqual(items.filter(i => i.kind === 'etapa').map(i => i.title), ['Etapa: Novo Contato → Perdido (por Atendente)'])
      assert.ok(!items.some(i => i.title.startsWith('Card de contexto atualizado')))
    } finally {
      currentActorName = 'Ana Teste'
    }
  })

  test('[4] Último contato: regra do Histórico (envio falho não conta, legado pelo telefone conta, outro canal não) e ISO UTC', async () => {
    const res = await leadsRoute.GET(new NextRequest('http://localhost/api/leads?from=2026-10-01&to=2026-10-31&limit=10&sort=last_contact&dir=desc'))
    const body = await res.json() as Array<{ id: number; lastContactAt: string | null }>
    const at = Object.fromEntries(body.map(l => [l.id, l.lastContactAt]))
    assert.equal(at[601], '2026-10-10T10:00:00.000Z', 'envio falho das 12h não conta')
    assert.equal(at[602], '2026-10-10T11:00:00.000Z', 'mensagem legada sem lead_id conta')
    assert.equal(at[603], null, 'legado de outro canal não conta')
    assert.equal(at[604], '2026-10-10T09:00:00.000Z', 'envio aceito conta')
    assert.deepEqual(body.map(l => l.id), [602, 601, 604, 605, 603])
    // No navegador em São Paulo, 10:00 UTC aparece 07:00.
    assert.match(new Date(at[601]!).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }), /07:00:00/)
    assert.ok(res.headers.get('x-list-as-of'))
  })

  test('[4] paginação por Último contato estável: mensagem nova no meio não repete nem pula lead (asOf)', async () => {
    const url = (offset: number, asOf?: string | null) => `http://localhost/api/leads?from=2026-10-01&to=2026-10-31&limit=2&offset=${offset}&sort=last_contact&dir=desc${asOf ? `&asOf=${encodeURIComponent(asOf)}` : ''}`
    const ids = async (res: Response) => ((await res.json()) as Array<{ id: number }>).map(l => l.id)
    const first = await leadsRoute.GET(new NextRequest(url(0)))
    const asOf = first.headers.get('x-list-as-of')
    const page1 = await ids(first)
    assert.deepEqual(page1, [602, 601])
    // O lead 605 (fim da lista) recebe mensagem agora, entre a página 1 e a 2.
    await harness.db.insert(whatsappMessages).values({ companyId: 1, leadId: 605, phone: '55119900605', direction: 'inbound', content: 'x', sentBy: 'user', createdAt: new Date(new Date(asOf!).getTime() + 1) } as never)
    await new Promise(resolve => setTimeout(resolve, 5))
    const pages = [...page1, ...await ids(await leadsRoute.GET(new NextRequest(url(2, asOf)))), ...await ids(await leadsRoute.GET(new NextRequest(url(4, asOf))))]
    assert.deepEqual(pages, [602, 601, 604, 605, 603], 'mesma ordem do início da listagem, sem repetir nem pular')
    // Sem o asOf (como era), a página 2 repete o 601 e o 605 some da paginação.
    const naive = await ids(await leadsRoute.GET(new NextRequest(url(2))))
    assert.ok(naive.includes(601))
  })

  test('[4] asOf: ausente, inválido ou no futuro vira o "agora" do servidor', async () => {
    const { parseListAsOf } = await import('../src/lib/lead-list-sort')
    const now = new Date('2026-12-13T12:00:00Z')
    assert.equal(parseListAsOf(null, now).toISOString(), now.toISOString())
    assert.equal(parseListAsOf('ontem', now).toISOString(), now.toISOString())
    assert.equal(parseListAsOf("2026-12-13'; drop table x;--", now).toISOString(), now.toISOString())
    assert.equal(parseListAsOf('2027-01-01T00:00:00Z', now).toISOString(), now.toISOString())
    assert.equal(parseListAsOf('2026-12-13T11:00:00.000Z', now).toISOString(), '2026-12-13T11:00:00.000Z')
    const bad = await leadsRoute.GET(new NextRequest('http://localhost/api/leads?from=2026-10-01&to=2026-10-31&sort=last_contact&asOf=x'))
    assert.equal(bad.status, 200)
  })
})
