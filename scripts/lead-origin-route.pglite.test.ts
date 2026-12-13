// GET /api/inbox/:leadId/origin contra PostgreSQL descartável (PGlite).
// Prova isolamento por empresa, que nada de outra empresa vaza para a linha do
// tempo, que tokens e raw_payload não saem na resposta e que as colunas
// opcionais de produção (meta_form_id, attribution_*) são lidas quando existem.
// Nunca toca DATABASE_URL.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/lead-origin-route.pglite.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, describe, mock, test } from 'node:test'
import { NextResponse } from 'next/server'
import {
  agentActivityLogs, companies, ga4ConversionEvents, leadTags, metaConversionEvents, recoveryLeads,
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
let authMode: 'ok' | 'forbidden' | 'anon' | 'redirect' = 'ok'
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
      // Sessão ausente/expirada: requireCompany() chama redirect() do Next.
      if (authMode === 'redirect') throw Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/handler/sign-in;307;' })
      return { company: { id: currentCompanyId, name: `Empresa ${currentCompanyId}`, slug: `empresa-${currentCompanyId}` }, user: { id: 'u1' }, role: 'membro', memberId: 1 }
    },
  },
})
mockModule('@/lib/db', { namedExports: { db: dbProxy } })

type InsertChain = { values: (row: Record<string, unknown>) => Promise<unknown> }
type Harness = { pg: { exec: (sql: string) => Promise<unknown> }; db: { insert: (table: unknown) => InsertChain }; close: () => Promise<void> }
let harness: Harness
let route: typeof import('../src/app/api/inbox/[leadId]/origin/route')

const SECRET_TOKEN = 'EAAG-segredo-que-nao-pode-vazar'

function get(leadId: string) {
  return route.GET(new Request(`http://localhost/api/inbox/${leadId}/origin`), { params: Promise.resolve({ leadId }) })
}

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([
    companies, settings, recoveryLeads, sacAuditEvents, agentActivityLogs, leadTags, whatsappMessages,
    metaConversionEvents, ga4ConversionEvents, webhookReceived,
  ])) as unknown as Harness
  activeDb = harness.db
  route = await import('../src/app/api/inbox/[leadId]/origin/route')
  const db = harness.db
  for (const id of [1, 2, 292]) await db.insert(companies).values({ id, name: `Empresa ${id}`, slug: `empresa-${id}` })
  await db.insert(settings).values({ companyId: 1, metaAdsAccountId: 'act_111222333', metaAdsAccessToken: SECRET_TOKEN })
  await db.insert(settings).values({ companyId: 2, metaAdsAccountId: 'act_999888777', metaAdsAccessToken: SECRET_TOKEN })
  // Empresa 1: lead de anúncio CTWA (como o caso real) e lead direto.
  await db.insert(recoveryLeads).values({ id: 101, companyId: 1, phone: '5500000000101', name: 'Katia', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'meta_ads', utmMedium: 'whatsapp', adName: 'Marketing sem contratar mais gente', metaAdId: '120249560963960686', createdAt: new Date('2026-12-12T22:16:36.584Z'), firstHumanMessageAt: new Date('2026-12-12T22:16:36.594Z'), firstHumanMessageChannel: 'whatsapp', rawPayload: { pix: 'nao-deve-sair', referral: { campaign_name: 'Campanha X', adset_name: 'Conjunto Y', ad_name: 'Criativo Z', headline: 'Título', body: 'Corpo', source_url: 'https://user:pass@www.instagram.com/p/AbCdE12/?ctwa_clid=clid-url-ficticio&access_token=token-url-ficticio&fbclid=x&utm_campaign=campanha#fragmento-ficticio', source_id: '120249560963960686', ctwa_clid: 'clid-secreto' } } })
  await db.insert(recoveryLeads).values({ id: 102, companyId: 1, phone: '5500000000102', name: 'Direto', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'whatsapp_direto', createdAt: new Date('2026-12-10T10:00:00Z') })
  // Lead fantasma: marca de anúncio com referral de outra conta, sem mensagem e sem clique.
  await db.insert(recoveryLeads).values({ id: 104, companyId: 1, phone: '5500000000104', platform: 'sac', channel: 'whatsapp', eventType: 'nina_anuncio', trackingSource: 'meta_ads', metaAdId: '120250239095140691', createdAt: new Date('2026-11-20T22:32:31Z'), rawPayload: { source: 'ctwa_referrals', referral: { headline: 'Reserve sua mesa', body: 'Gramado Plazza', source_url: 'https://fb.me/x', source_id: '120250239095140691' } } })
  // Contato iniciado pelo bot (agente_ia) e sem resposta.
  await db.insert(recoveryLeads).values({ id: 105, companyId: 1, phone: '5500000000105', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento_ia', trackingSource: 'agente_ia', createdAt: new Date('2026-12-01T10:00:00Z') })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 105, phone: '5500000000105', direction: 'outbound', content: 'Olá, sou a Nina', sentBy: 'bot', createdAt: new Date('2026-12-01T10:00:05Z') })
  // Entrada legada: mensagem recebida só pelo telefone (sem lead_id), como o Inbox enxerga.
  await db.insert(recoveryLeads).values({ id: 108, companyId: 1, phone: '+55 (00) 0000-0108', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento_ia', trackingSource: 'agente_ia', createdAt: new Date('2026-12-01T10:00:00Z') })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: null, phone: '550000000108', direction: 'inbound', content: 'oi', sentBy: 'user', createdAt: new Date('2026-12-01T09:00:00Z') })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 108, phone: '550000000108', direction: 'outbound', content: 'resposta', sentBy: 'bot', createdAt: new Date('2026-12-01T10:00:05Z') })
  // Lead real sem conversa no SAC (reserva do Hermes): texto neutro, não fantasma.
  await db.insert(recoveryLeads).values({ id: 109, companyId: 1, phone: '5500000000109', platform: 'hermes', channel: 'whatsapp', eventType: 'reserva_confirmada', trackingSource: 'meta_ads', createdAt: new Date('2026-12-01T10:00:00Z') })
  // Marca copiada + só uma tentativa que falhou + referral recusado: não confirma.
  await db.insert(recoveryLeads).values({ id: 110, companyId: 1, phone: '5500000000110', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'meta_ads', adName: 'Anúncio alheio', metaAdId: '120250239095140691', createdAt: new Date('2026-12-01T10:00:00Z'), rawPayload: { referral: { headline: 'Anúncio alheio', source_id: '120250239095140691' } } })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 110, phone: '5500000000110', direction: 'outbound', content: 'x', sentBy: 'bot', sendState: 'failed', createdAt: new Date('2026-12-01T10:00:05Z') })
  await db.insert(sacAuditEvents).values({ companyId: 1, leadId: 110, type: 'whatsapp_inbound_referral_check', actorType: 'system', payload: { present: true, accepted: false }, occurredAt: new Date('2026-12-01T10:00:01Z') })
  // [F1.1 item 1] Criativo copiado de outra empresa + clique VÁLIDO posterior (leadIsNew=false) + mensagem recebida.
  await db.insert(recoveryLeads).values({ id: 111, companyId: 1, phone: '5500000000111', platform: 'sac', channel: 'whatsapp', eventType: 'nina_anuncio', trackingSource: 'meta_ads', adName: 'CRIATIVO-COPIADO', metaAdId: '120250239095140691', createdAt: new Date('2026-11-01T10:00:00Z'), rawPayload: { referral: { headline: 'CRIATIVO-COPIADO', body: 'TEXTO-COPIADO', source_id: '120250239095140691' } } })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 111, phone: '5500000000111', direction: 'inbound', content: 'oi', sentBy: 'user', createdAt: new Date('2026-12-05T10:00:00Z') })
  await db.insert(sacAuditEvents).values({ companyId: 1, leadId: 111, type: 'whatsapp_inbound_referral_check', actorType: 'system', payload: { present: true, accepted: true, leadIsNew: false }, occurredAt: new Date('2026-12-05T10:00:00Z') })
  // [F1.2 item 6] Clique "leadIsNew" 15 s depois do cadastro (anúncio A já gravado): não é prova de inserção.
  await db.insert(recoveryLeads).values({ id: 117, companyId: 1, phone: '5500000000117', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'meta_ads', adName: 'ANUNCIO-A', metaAdId: '120000000000000117', createdAt: new Date('2026-12-03T10:00:00Z') })
  await db.insert(sacAuditEvents).values({ companyId: 1, leadId: 117, type: 'whatsapp_inbound_referral_check', actorType: 'system', payload: { present: true, accepted: true, leadIsNew: true }, occurredAt: new Date('2026-12-03T10:00:15Z') })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 117, phone: '5500000000117', direction: 'inbound', content: 'oi', sentBy: 'user', createdAt: new Date('2026-12-03T10:00:15Z') })
  // [F1.2 item 5] Quiz só com gbraid.
  await db.insert(recoveryLeads).values({ id: 118, companyId: 1, phone: '5500000000118', platform: 'quiz', channel: 'whatsapp', eventType: 'quiz', trackingSource: 'google_ads', createdAt: new Date('2026-12-02T10:00:00Z'), rawPayload: { attribution: { gbraid: 'GBRAID-SECRETO' } } })
  // [F1.1 item 2] Checkout com o mesmo telefone de um lead do SAC que já conversou: não herda a conversa.
  await db.insert(recoveryLeads).values({ id: 113, companyId: 1, phone: '5500000000113', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'whatsapp_direto', createdAt: new Date('2026-12-01T10:00:00Z') })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 113, phone: '5500000000113', direction: 'inbound', content: 'oi', sentBy: 'user', createdAt: new Date('2026-12-01T10:00:00Z') })
  await db.insert(recoveryLeads).values({ id: 112, companyId: 1, phone: '5500000000113', platform: 'kiwify', channel: 'whatsapp', eventType: 'compra_aprovada', trackingSource: 'whatsapp_direto', createdAt: new Date('2026-12-02T10:00:00Z') })
  // Entrada legada sem lead_id, mas de outro canal: também não conta.
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: null, phone: '5500000000113', channel: 'instagram', direction: 'inbound', content: 'oi', sentBy: 'user', createdAt: new Date('2026-11-30T10:00:00Z') })
  // [F1.1 item 3] Quiz com gclid só na atribuição do raw_payload.
  await db.insert(recoveryLeads).values({ id: 114, companyId: 1, phone: '5500000000114', platform: 'quiz', channel: 'whatsapp', eventType: 'quiz', trackingSource: 'google_ads', createdAt: new Date('2026-12-02T10:00:00Z'), rawPayload: { attribution: { gclid: 'GCLID-SECRETO-123', landing_page: 'https://quiz.example/x' } } })
  // [F1.1 item 4] facebook/cpc sem conversa.
  await db.insert(recoveryLeads).values({ id: 115, companyId: 1, phone: '5500000000115', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'facebook', utmMedium: 'cpc', createdAt: new Date('2026-12-02T10:00:00Z') })
  // [F1.1 item 4] Mineração com clique antigo que cai no corte final de 80 itens.
  await db.insert(recoveryLeads).values({ id: 116, companyId: 1, phone: '5500000000116', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'mineracao_prospeccao', createdAt: new Date('2026-09-01T10:00:00Z') })
  await db.insert(sacAuditEvents).values({ companyId: 1, leadId: 116, type: 'whatsapp_inbound_referral_check', actorType: 'system', payload: { present: true, accepted: true, leadIsNew: false }, occurredAt: new Date('2026-09-02T10:00:00Z') })
  for (let i = 0; i < 45; i++) await db.insert(sacAuditEvents).values({ companyId: 1, leadId: 116, type: 'pending_rule_triggered', actorType: 'system', payload: {}, occurredAt: new Date(Date.UTC(2026, 9, 3, 0, i)) })
  for (let i = 0; i < 40; i++) await db.insert(agentActivityLogs).values({ companyId: 1, entityType: 'lead', entityId: '116', action: 'update_lead', agentName: 'Ana', details: {}, createdAt: new Date(Date.UTC(2026, 9, 4, 0, i)) })
  // Mineração que depois clicou num anúncio: origem gravada fica.
  await db.insert(recoveryLeads).values({ id: 106, companyId: 1, phone: '5500000000106', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'mineracao_prospeccao', createdAt: new Date('2026-11-01T10:00:00Z') })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 106, phone: '5500000000106', direction: 'inbound', content: 'oi', sentBy: 'user', createdAt: new Date('2026-12-02T10:00:00Z') })
  await db.insert(sacAuditEvents).values({ companyId: 1, leadId: 106, type: 'whatsapp_inbound_referral_check', actorType: 'system', actorName: 'Webhook WhatsApp', payload: { present: true, accepted: true, sourceType: 'ad', hasClid: true, leadIsNew: false }, occurredAt: new Date('2026-12-02T10:00:00Z') })
  // Muitas auditorias: o corte tem de ser avisado.
  await db.insert(recoveryLeads).values({ id: 107, companyId: 1, phone: '5500000000107', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'whatsapp_direto', createdAt: new Date('2026-10-01T10:00:00Z') })
  for (let i = 0; i < 61; i++) await db.insert(sacAuditEvents).values({ companyId: 1, leadId: 107, type: 'pending_rule_triggered', actorType: 'system', payload: {}, occurredAt: new Date(Date.UTC(2026, 9, 2, 0, i)) })
  // Empresa 2: lead com o mesmo telefone e eventos próprios.
  await db.insert(recoveryLeads).values({ id: 201, companyId: 2, phone: '5500000000101', name: 'Outra empresa', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'meta_ads', adName: 'Anúncio da empresa 2', metaAdId: '555555555', createdAt: new Date('2026-12-11T10:00:00Z') })
  await db.insert(sacAuditEvents).values({ companyId: 2, leadId: 201, type: 'whatsapp_inbound_referral_check', actorType: 'system', payload: { present: true, accepted: true, leadIsNew: true, createdLead: true, metaAdId: '555555555' }, occurredAt: new Date('2026-12-11T10:00:00.004Z') })

  await db.insert(sacAuditEvents).values({ companyId: 1, leadId: 101, type: 'whatsapp_inbound_referral_check', actorType: 'system', actorName: 'Webhook WhatsApp', payload: { present: true, accepted: true, keys: ['source_id'], sourceType: 'ad', hasSourceId: true, hasClid: true, leadIsNew: true, createdLead: true, metaAdId: '120249560963960686' }, occurredAt: new Date('2026-12-12T22:16:36.589Z') })
  await db.insert(sacAuditEvents).values({ companyId: 1, leadId: 101, type: 'ai_reply_sent', actorType: 'bot', payload: {}, occurredAt: new Date('2026-12-12T22:17:00Z') })
  // Linha forjada: evento da empresa 2 apontando para o lead 101 não pode aparecer.
  await db.insert(sacAuditEvents).values({ companyId: 2, leadId: 101, type: 'pause_bot', actorType: 'human', actorName: 'INTRUSO-EMPRESA-2', payload: {}, occurredAt: new Date('2026-12-12T23:00:00Z') })
  await db.insert(agentActivityLogs).values({ companyId: 1, agentName: 'Administrador', action: 'update_stage', entityType: 'lead', entityId: '101', details: { newStage: 'qualificado' }, createdAt: new Date('2026-12-13T10:00:00Z') })
  await db.insert(agentActivityLogs).values({ companyId: 2, agentName: 'INTRUSO-EMPRESA-2', action: 'update_stage', entityType: 'lead', entityId: '101', details: { newStage: 'perdido' }, createdAt: new Date('2026-12-13T11:00:00Z') })
  await db.insert(leadTags).values({ leadId: 101, tag: 'quente', createdBy: 'Ana', createdAt: new Date('2026-12-13T09:00:00Z') })
  await db.insert(leadTags).values({ leadId: 201, tag: 'tag-da-empresa-2', createdAt: new Date('2026-12-13T09:00:00Z') })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 101, phone: '5500000000101', direction: 'inbound', content: 'Olá! Meu amigo 5511987654321 indicou', messageType: 'text', sentBy: 'user', createdAt: new Date('2026-12-12T22:16:36.600Z') })
  // Primeira tentativa falhou (não conta como enviada); a aceita vem depois.
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 101, phone: '5500000000101', direction: 'outbound', content: 'falhou', sentBy: 'bot', sendState: 'failed', createdAt: new Date('2026-12-12T22:16:40Z') })
  await db.insert(whatsappMessages).values({ companyId: 1, leadId: 101, phone: '5500000000101', direction: 'outbound', content: 'Oi Katia', sentBy: 'human', sendState: 'accepted', createdAt: new Date('2026-12-12T22:16:50Z') })
  await db.insert(whatsappMessages).values({ companyId: 2, leadId: 101, phone: '5500000000101', direction: 'inbound', content: 'MENSAGEM-EMPRESA-2', sentBy: 'user', createdAt: new Date('2026-12-12T20:00:00Z') })
  await db.insert(metaConversionEvents).values({ companyId: 1, leadId: 101, eventName: 'Lead', eventId: 'lead_101', status: 'sent', createdAt: new Date('2026-12-13T11:00:00Z') })
  await db.insert(webhookReceived).values({ companyId: 2, leadId: 101, source: 'hotmart', event: 'INTRUSO-EMPRESA-2', rawBody: { token: SECRET_TOKEN } })
  await db.insert(webhookReceived).values({ companyId: 1, leadId: 101, source: 'hotmart', event: 'PURCHASE_APPROVED', rawBody: {} })
})
after(async () => { await harness?.close() })

describe('GET /api/inbox/:leadId/origin', () => {
  test('lead de anúncio da própria empresa: origem, anúncio, link e histórico', async () => {
    currentCompanyId = 1
    const response = await get('101')
    assert.equal(response.status, 200)
    assert.match(response.headers.get('cache-control') ?? '', /no-store/)
    const { details } = await response.json()
    assert.equal(details.leadId, 101)
    assert.equal(details.origin.kind, 'ctwa')
    const rows = Object.fromEntries(details.origin.rows.map((r: { key: string }) => [r.key, r]))
    assert.equal(rows.campaign.value, 'Campanha X')
    assert.equal(rows.adset.value, 'Conjunto Y')
    assert.equal(rows.ad.value, 'Marketing sem contratar mais gente · ID 120249560963960686')
    assert.equal(rows.ad.href, 'https://adsmanager.facebook.com/adsmanager/manage/ads?act=111222333&selected_ad_ids=120249560963960686')
    assert.equal(rows.source_url.href, 'https://www.instagram.com/p/AbCdE12/?utm_campaign=campanha')
    assert.equal(rows.source_url.value, rows.source_url.href)
    const titles = details.timeline.map((i: { title: string }) => i.title)
    assert.ok(titles.includes('Etapa alterada para Qualificado (por Administrador)'))
    assert.ok(titles.includes('Clique em anúncio Click-to-WhatsApp registrado'))
    assert.ok(titles.includes('Tag "quente" adicionada (por Ana)'))
    assert.ok(titles.includes('Primeira resposta de um atendente'), 'a tentativa que falhou não conta como enviada')
    assert.equal(details.timeline.find((i: { key: string }) => i.key === 'first-outbound').at, '2026-12-12T22:16:50.000Z')
    assert.ok(titles.includes('Conversão Lead para a Meta: sent'))
    assert.ok(!titles.some((t: string) => /ai_reply_sent/.test(t)), 'respostas do bot uma a uma não poluem o histórico')
    const body = JSON.stringify(details)
    for (const forbidden of ['INTRUSO-EMPRESA-2', 'MENSAGEM-EMPRESA-2', 'tag-da-empresa-2', 'Anúncio da empresa 2', 'act_999888777', '999888777', SECRET_TOKEN, 'nao-deve-sair', 'clid-secreto', 'clid-url-ficticio', 'token-url-ficticio', 'user:pass@', 'fragmento-ficticio', '5500000000101', '5511987654321', 'Meu amigo', 'Oi Katia', 'falhou']) {
      assert.ok(!body.includes(forbidden), `não pode vazar: ${forbidden}`)
    }
    assert.equal(details.timeline.find((i: { key: string }) => i.key === 'first-human').detail, 'Tipo: texto')
    assert.ok(!titles.some((t: string) => /Webhook/.test(t)), 'webhook_received saiu do histórico (sem índice por lead)')
  })

  test('lead de OUTRA empresa responde 404 e não devolve nada dele', async () => {
    currentCompanyId = 1
    const response = await get('201')
    assert.equal(response.status, 404)
    const text = await response.text()
    assert.ok(!text.includes('Outra empresa') && !text.includes('555555555'))
    currentCompanyId = 2
    const own = await (await get('201')).json()
    assert.equal(own.details.origin.rows.find((r: { key: string }) => r.key === 'ad')?.href, 'https://adsmanager.facebook.com/adsmanager/manage/ads?act=999888777&selected_ad_ids=555555555')
    assert.equal((await get('101')).status, 404)
    currentCompanyId = 1
  })

  test('Origem usa as colunas de anúncio quando raw_payload é um array', async () => {
    const createdAt = new Date('2026-12-12T22:17:00Z')
    await harness.db.insert(recoveryLeads).values({
      id: 119,
      companyId: 1,
      phone: '5500000000119',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120000000000000119',
      adName: 'Nome validado na Meta',
      rawPayload: [
        { attribution: { gclid: 'gclid-ficticio-119' } },
        { referral: { source_id: '120000000000000119', headline: 'Título histórico do array' } },
        'item legado',
      ],
      createdAt,
    })
    await harness.db.insert(whatsappMessages).values({
      companyId: 1, leadId: 119, phone: '5500000000119', direction: 'inbound', content: 'Olá', createdAt,
    })

    const response = await get('119')
    assert.equal(response.status, 200)
    const body = await response.text()
    const { details } = JSON.parse(body)
    const rows = Object.fromEntries(details.origin.rows.map((row: { key: string; value: string }) => [row.key, row.value]))
    assert.equal(rows.headline, undefined)
    assert.equal(rows.ad, 'Nome validado na Meta · ID 120000000000000119')
    assert.equal(body.includes('gclid-ficticio-119'), false)
    assert.equal(body.includes('item legado'), false)
  })

  test('conversa na criação com anúncio nas colunas e sem referral devolve o nome para o selo', async () => {
    const db = harness.db
    const phone = '5500000000123'
    await db.insert(recoveryLeads).values({
      id: 123, companyId: 1, phone, platform: 'sac', channel: 'whatsapp', eventType: 'atendimento',
      trackingSource: 'meta_ads', metaAdId: '120000000000000123', adName: 'Criativo fictício',
      createdAt: new Date('2026-12-12T22:17:00Z'),
    })
    await db.insert(whatsappMessages).values({
      companyId: 1, leadId: 123, phone, channel: 'whatsapp', direction: 'inbound', content: 'Olá',
      createdAt: new Date('2026-12-12T22:17:15Z'),
    })

    const response = await get('123')
    assert.equal(response.status, 200)
    const { details } = await response.json()
    assert.equal(details.origin.kind, 'meta_ads')
    assert.equal(details.origin.confirmedAdName, 'Criativo fictício')
    const ad = details.origin.rows.find((row: { key: string }) => row.key === 'ad')
    assert.equal(ad?.value, 'Criativo fictício · ID 120000000000000123')

    // O referral de outro anúncio derruba a confirmação mesmo com a mesma conversa.
    await harness.pg.exec(`update recovery_leads
      set raw_payload = '{"referral":{"source_id":"120000000000000124","headline":"Outro anúncio"}}'
      where company_id = 1 and id = 123`)
    const mismatchedResponse = await get('123')
    assert.equal(mismatchedResponse.status, 200)
    const { details: mismatched } = await mismatchedResponse.json()
    assert.equal(mismatched.origin.confirmedAdName, null)
    assert.ok(!mismatched.origin.rows.some((row: { key: string }) => row.key === 'ad'))
  })

  test('lead 73837 da empresa 292 recebe o nome do anúncio com a prova legada de criação', async () => {
    const db = harness.db
    const id = 73837
    const companyId = 292
    const phone = '5500000073837'
    const adName = 'Criativo fictício (73837)'
    const createdAt = new Date('2026-12-12T22:16:36.584Z')
    await db.insert(recoveryLeads).values({
      id, companyId, phone, platform: 'sac', channel: 'whatsapp', eventType: 'atendimento',
      trackingSource: 'meta_ads', metaAdId: '120000000000073837', adName, createdAt,
    })
    await db.insert(whatsappMessages).values({
      companyId, leadId: id, phone, channel: 'whatsapp', direction: 'inbound', content: 'Olá',
      createdAt: new Date(createdAt.getTime() + 10),
    })
    await db.insert(sacAuditEvents).values({
      companyId, leadId: id, type: 'whatsapp_inbound_referral_check', actorType: 'system',
      payload: { accepted: true, sourceType: 'ad', leadIsNew: true },
      occurredAt: new Date(createdAt.getTime() + 5),
    })

    assert.equal((await get(String(id))).status, 404)
    currentCompanyId = companyId
    try {
      const response = await get(String(id))
      assert.equal(response.status, 200)
      const { details } = await response.json()
      assert.equal(details.origin.kind, 'ctwa')
      assert.equal(details.origin.confirmedAdName, adName)
    } finally {
      currentCompanyId = 1
    }
  })

  test('clique aceito com leadIsNew=false não confirma o anúncio mesmo com a conversa na janela', async () => {
    const db = harness.db
    const id = 122
    const phone = '5500000000122'
    const createdAt = new Date('2026-12-12T22:17:00Z')
    const inboundAt = new Date(createdAt.getTime() + 10)
    await db.insert(recoveryLeads).values({
      id, companyId: 1, phone, platform: 'sac', channel: 'whatsapp', eventType: 'atendimento',
      trackingSource: 'meta_ads', metaAdId: '120000000000000122', adName: 'Título anterior', createdAt,
    })
    await db.insert(whatsappMessages).values({
      companyId: 1, leadId: id, phone, channel: 'whatsapp', direction: 'inbound', content: 'Olá', createdAt: inboundAt,
    })
    await db.insert(sacAuditEvents).values({
      companyId: 1, leadId: id, type: 'whatsapp_inbound_referral_check', actorType: 'system',
      payload: { accepted: true, sourceType: 'ad', leadIsNew: false }, occurredAt: inboundAt,
    })
    const response = await get(String(id))
    assert.equal(response.status, 200)
    const { details } = await response.json()
    assert.equal(details.origin.kind, 'ctwa')
    assert.equal(details.origin.confirmedAdName, null)
    assert.doesNotMatch(JSON.stringify(details.origin), /Título anterior|adsmanager/)
  })

  test('lead direto mostra "Sem marca de origem (entrou direto)"', async () => {
    const { details } = await (await get('102')).json()
    assert.equal(details.origin.kind, 'direct')
    assert.equal(details.origin.title, 'Sem marca de origem (entrou direto)')
    assert.equal(details.timeline.at(-1).title, 'Entrada no SAC')
  })

  test('id inválido 400, inexistente 404, sem login 401, sem acesso 403', async () => {
    for (const bad of ['abc', '0', '-1', '1.5', '101;drop', '9'.repeat(20), '2147483648', '9999999999', '999999999999']) assert.equal((await get(bad)).status, 400, bad)
    assert.equal((await get('2147483647')).status, 404)
    assert.equal((await get('999999')).status, 404)
    authMode = 'anon'
    assert.equal((await get('101')).status, 401)
    authMode = 'forbidden'
    assert.equal((await get('101')).status, 403)
    authMode = 'redirect'
    const expired = await get('101')
    assert.equal(expired.status, 401, 'sessão expirada é 401, não 500')
    authMode = 'ok'
  })

  test('[QA 1] lead fantasma: aviso neutro, sem Pago, sem anúncio, sem link', async () => {
    const { details } = await (await get('104')).json()
    assert.equal(details.origin.kind, 'unconfirmed_ad')
    assert.equal(details.origin.paid, false)
    const body = JSON.stringify(details.origin)
    assert.ok(!/Reserve sua mesa|Gramado|adsmanager|fb\.me/.test(body), body)
  })

  test('[QA 2] contato iniciado pelo bot sem resposta', async () => {
    const { details } = await (await get('105')).json()
    assert.equal(details.origin.kind, 'company_initiated')
    assert.equal(details.origin.title, 'Contato iniciado pela empresa/bot')
  })

  test('[R3 item 7] entrada legada pelo telefone conta como mensagem recebida (vínculo do Inbox)', async () => {
    const { details } = await (await get('108')).json()
    assert.equal(details.origin.kind, 'direct')
    assert.equal(details.timeline.find((i: { key: string }) => i.key === 'first-outbound').title, 'Primeira resposta do bot')
  })

  test('[R3 item 2] lead real sem conversa: texto neutro, sem aviso de fantasma', async () => {
    const { details } = await (await get('109')).json()
    assert.equal(details.origin.kind, 'ad_mark')
    assert.equal(details.origin.paid, false)
    assert.ok(!JSON.stringify(details.origin).includes('Não use como origem'))
  })

  test('[R3 item 5] tentativa que falhou e referral recusado não confirmam anúncio', async () => {
    const { details } = await (await get('110')).json()
    assert.equal(details.origin.kind, 'ad_mark')
    assert.equal(details.origin.paid, false)
    assert.ok(!JSON.stringify(details.origin).includes('Anúncio alheio'))
  })

  test('[Codex] mineração com clique posterior mantém a origem e mostra o clique no histórico', async () => {
    const { details } = await (await get('106')).json()
    assert.equal(details.origin.kind, 'mineracao')
    assert.ok(details.origin.rows.some((r: { key: string }) => r.key === 'ad' || r.key === 'utms'))
    assert.ok(details.origin.notes.some((n: string) => /o clique aparece no histórico/.test(n)), 'clique está na lista final')
    assert.ok(details.timeline.some((i: { title: string }) => i.title === 'Clique em anúncio Click-to-WhatsApp registrado'))
  })

  test('[F1.1 item 1] criativo copiado + clique posterior: mostra só o clique, sem criativo', async () => {
    const { details } = await (await get('111')).json()
    assert.equal(details.origin.kind, 'ctwa')
    assert.equal(details.origin.title, 'Clique em anúncio Click-to-WhatsApp (criativo não confirmado)')
    assert.equal(details.origin.confirmedAdName, null)
    assert.ok(!/CRIATIVO-COPIADO|TEXTO-COPIADO|120250239095140691|adsmanager/.test(JSON.stringify(details.origin)))
  })

  test('[F1.1 item 2] checkout com telefone repetido não herda a conversa do lead do SAC', async () => {
    const { details } = await (await get('112')).json()
    assert.equal(details.origin.kind, 'checkout')
    assert.ok(!details.timeline.some((i: { key: string }) => i.key === 'first-inbound' || i.key === 'first-human'))
  })

  test('[F1.1 item 3] gclid do quiz: presença sem valor e sem Pago', async () => {
    const { details } = await (await get('114')).json()
    assert.equal(details.origin.kind, 'landing_page')
    assert.equal(details.origin.paid, false)
    assert.equal(details.origin.rows.find((r: { key: string }) => r.key === 'gclid').value, 'gclid recebido (valor não exibido)')
    assert.ok(!JSON.stringify(details).includes('GCLID-SECRETO'))
  })

  test('[F1.2 item 6] clique "novo" 15 s depois do cadastro não confirma o anúncio já gravado', async () => {
    const { details } = await (await get('117')).json()
    assert.equal(details.origin.title, 'Clique em anúncio Click-to-WhatsApp (criativo não confirmado)')
    assert.equal(details.origin.confirmedAdName, null)
    assert.ok(!JSON.stringify(details.origin).includes('ANUNCIO-A'))
  })

  test('[F1.2 item 5] quiz só com gbraid: rótulo pelo identificador presente', async () => {
    const { details } = await (await get('118')).json()
    assert.equal(details.origin.title, 'Landing page / site · gbraid recebido (Google Ads declarado)')
    assert.equal(details.origin.rows.find((r: { key: string }) => r.key === 'gclid').value, 'gbraid recebido (valor não exibido)')
    assert.ok(!JSON.stringify(details).includes('gclid recebido'))
    assert.ok(!JSON.stringify(details).includes('GBRAID-SECRETO'))
  })

  test('[F1.1 item 4] facebook/cpc sem conversa: UTM declarada', async () => {
    const { details } = await (await get('115')).json()
    assert.equal(details.origin.kind, 'declared_ad')
  })

  test('[F1.1 item 4] clique fora da lista final de 80: a nota não diz que está no histórico', async () => {
    const { details } = await (await get('116')).json()
    assert.equal(details.origin.kind, 'mineracao')
    assert.ok(!details.timeline.some((i: { title: string }) => i.title === 'Clique em anúncio Click-to-WhatsApp registrado'))
    assert.ok(details.origin.notes.some((n: string) => /ficou fora dos eventos mostrados/.test(n)))
  })

  test('[Codex] mais eventos que o limite: corte avisado', async () => {
    const { details } = await (await get('107')).json()
    assert.equal(details.timelineTruncated, true)
  })

  test('consultas por abertura: no máximo 5', async () => {
    const { loadLeadOriginDetails } = await import('../src/lib/lead-origin-loader')
    const { drizzleExecutor } = await import('../src/lib/lead-origin-loader')
    const base = drizzleExecutor(harness.db as unknown as Parameters<typeof drizzleExecutor>[0])
    let count = 0
    await loadLeadOriginDetails(async q => { count++; return base(q) }, 1, 101)
    assert.ok(count <= 5, `consultas: ${count}`)
  })

  test('colunas de produção fora do schema (formulário, LP) são lidas quando existem', async () => {
    await harness.pg.exec(`alter table recovery_leads add column if not exists meta_form_id text, add column if not exists meta_leadgen_id text, add column if not exists attribution_landing_page text, add column if not exists attribution_referrer text`)
    await harness.pg.exec(`insert into recovery_leads (id, company_id, phone, platform, channel, event_type, tracking_source, meta_form_id, meta_leadgen_id, attribution_landing_page, attribution_referrer, created_at) values (103, 1, '5500000000103', 'sac', 'whatsapp', 'atendimento', 'meta_ads', '998877', '55443322', 'https://exemplo.com.br/lp', 'https://l.facebook.com/', now())`)
    const { details } = await (await get('103')).json()
    assert.equal(details.origin.kind, 'lead_form')
    const keys = details.origin.rows.map((r: { key: string }) => r.key)
    for (const key of ['form', 'leadgen', 'landing', 'referrer']) assert.ok(keys.includes(key), key)
  })
})
