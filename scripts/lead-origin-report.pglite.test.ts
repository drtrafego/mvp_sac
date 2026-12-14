// Testes de integração PGlite do relatório "Origem dos leads" (Meta Ads):
// - Isolamento entre empresas (company_id) em leads e mensagens
// - Origens pagas da Meta e limite de período exclusivo no fim do dia de São Paulo
// - Contagem de conversando com inbound vinculada por company_id e lead_id
// - Contagem de fechados alinhada a inferPipelineStage (pipeline_stage, status='converted', event_type='compra_aprovada')
// - Hierarquia consultada na Meta simulada, validação de conta e linha única de não identificados
// - Somas por conjunto/campanha, ordenação (fechados desc, conversando desc, leads desc) e destaque do melhor (5+ leads)
// Nunca usa DATABASE_URL nem rede externa.
// Uso: node_modules/.bin/tsx --test --experimental-test-module-mocks scripts/lead-origin-report.pglite.test.ts
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { clearAdAttributionCache, type AdAttributionOk } from '../src/lib/ads-attribution'
import { companies, recoveryLeads, settings, whatsappMessages } from '../src/lib/db/schema'
import { inferPipelineStage } from '../src/lib/pipeline-stage'
import type { LeadOriginDbClient } from '../src/lib/lead-origin-report'

type MockModuleFn = (
  specifier: string,
  options: { namedExports?: Record<string, unknown>; defaultExport?: unknown },
) => void

const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)

let activeDb: Record<string, unknown> | null = null
const dbProxy = new Proxy<Record<string, unknown>>(
  {},
  {
    get(_target, prop) {
      if (!activeDb) {
        throw new Error(`Banco de teste ainda não iniciado (${String(prop)})`)
      }
      const value = activeDb[prop as keyof typeof activeDb]
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(activeDb)
        : value
    },
  },
)

mockModule('@/lib/db', { namedExports: { db: dbProxy } })
mockModule('@/lib/auth', { namedExports: { requireCompany: async () => ({ id: 1, name: 'Empresa Alfa' }) } })

type Harness = {
  pg: {
    query: (sql: string, params?: unknown[], options?: unknown) => Promise<{ rows: Array<Record<string, unknown>> }>
    exec: (sql: string) => Promise<unknown>
  }
  db: LeadOriginDbClient
  close: () => Promise<void>
}

let harness: Harness
let reportMod: typeof import('../src/lib/lead-origin-report')
let phoneCounter = 1

const FROM = new Date('2026-11-01T03:00:00.000Z')
const TO_EXCLUSIVE = new Date('2026-12-01T03:00:00.000Z')
const IN_RANGE = new Date('2026-11-15T12:00:00.000Z')

function nextPhone(): string {
  const num = String(phoneCounter++).padStart(7, '0')
  return `551199${num}`
}

type InsertLeadInput = {
  companyId: number
  phone?: string
  platform?: string | null
  channel?: string | null
  eventType?: string
  trackingSource?: string | null
  utmCampaign?: string | null
  metaCampaignId?: string | null
  metaAdsetId?: string | null
  adsetName?: string | null
  metaAdId?: string | null
  metaFormId?: string
  adAttributionSyncedAt?: Date
  adAttributionLastError?: string
  adName?: string | null
  pipelineStage?: string | null
  status?: string | null
  rawPayload?: unknown
  createdAt?: Date
}

async function insertLead(input: InsertLeadInput): Promise<number> {
  const phone = input.phone ?? nextPhone()
  const { rows } = await harness.pg.query(
    `INSERT INTO recovery_leads (
      company_id, phone, platform, event_type, tracking_source, utm_campaign,
      meta_campaign_id, meta_adset_id, adset_name, meta_ad_id, ad_name,
      pipeline_stage, status, raw_payload, created_at, channel, meta_form_id,
      ad_attribution_synced_at, ad_attribution_last_error
    ) VALUES (
      $1, $2, $3, $4, $5, $6,
      $7, $8, $9, $10, $11,
      $12, $13, $14::jsonb, $15, $16, $17, $18, $19
    ) RETURNING id`,
    [
      input.companyId,
      phone,
      input.platform === undefined ? 'sac' : input.platform,
      input.eventType ?? 'atendimento',
      input.trackingSource === undefined ? 'meta_ads' : input.trackingSource,
      input.utmCampaign ?? null,
      input.metaCampaignId ?? null,
      input.metaAdsetId ?? null,
      input.adsetName ?? null,
      input.metaAdId ?? null,
      input.adName ?? null,
      input.pipelineStage ?? null,
      input.status === undefined ? 'pending' : input.status,
      input.rawPayload === undefined ? null : JSON.stringify(input.rawPayload),
      input.createdAt ?? IN_RANGE,
      input.channel === undefined ? 'whatsapp' : input.channel,
      input.metaFormId ?? null,
      input.adAttributionSyncedAt ?? null,
      input.adAttributionLastError ?? null,
    ],
  )
  return Number(rows[0]?.id)
}

async function insertMessages(
  companyId: number,
  leadId: number | null,
  direction: 'inbound' | 'outbound',
  count: number,
  phone = '5511900000000',
  channel: string | null = 'whatsapp',
  createdAt = IN_RANGE,
): Promise<void> {
  for (let i = 0; i < count; i++) {
    await harness.pg.query(
      `INSERT INTO whatsapp_messages (company_id, lead_id, phone, channel, direction, content, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [companyId, leadId, phone, channel, direction, `msg-${direction}-${i + 1}`, createdAt],
    )
  }
}

type GraphAd = {
  id: string
  account_id: string
  name?: string
  adset?: { id: string; name?: string }
  campaign?: { id: string; name?: string }
}

const graphAds = new Map<string, GraphAd>()
const graphCalls: Array<{ id: string; authorization: string | null; signal: AbortSignal | null }> = []

function setGraphAd(id: string, fields: Partial<GraphAd> = {}) {
  graphAds.set(id, { id, account_id: '10101', adset: { id: '200' }, campaign: { id: '100' }, ...fields })
}

function mockAttribution(adId: string, accountId: string): AdAttributionOk {
  return {
    ok: true, accountId, adId, adName: 'Anúncio simulado',
    adsetId: '200', adsetName: 'Conjunto simulado', campaignId: '100', campaignName: 'Campanha simulada',
    urlTags: null, urlTagsResolved: null, utm: {}, dinamico: false,
  }
}

let restoreFetch: () => void

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([
    companies,
    recoveryLeads,
    settings,
    whatsappMessages,
  ])) as unknown as Harness
  activeDb = harness.db as unknown as Record<string, unknown>

  const fetchMock = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://graph.facebook.com')
    const id = url.pathname.split('/').at(-1) ?? ''
    graphCalls.push({ id, authorization: new Headers(init?.headers).get('Authorization'), signal: init?.signal ?? null })
    const ad = graphAds.get(id)
    return ad ? Response.json(ad) : Response.json({ error: { message: 'Falha simulada da Meta' } }, { status: 503 })
  })
  restoreFetch = () => fetchMock.mock.restore()
  reportMod = await import('../src/lib/lead-origin-report')

  await harness.pg.query(
    `INSERT INTO companies (id, name, slug) VALUES
      (1, 'Empresa Alfa', 'empresa-alfa'),
      (2, 'Empresa Beta', 'empresa-beta')`,
  )
})

beforeEach(async () => {
  await harness.pg.exec('DELETE FROM whatsapp_messages')
  await harness.pg.exec('DELETE FROM recovery_leads')
  await harness.pg.exec(`
    DELETE FROM settings;
    INSERT INTO settings (company_id, meta_ads_account_id, meta_ads_access_token)
    VALUES (1, 'act_10101', 'segredo-alfa-teste'), (2, '20202', 'segredo-beta-teste');
  `)
  clearAdAttributionCache()
  graphAds.clear()
  graphCalls.length = 0
  phoneCounter = 1
})

after(async () => {
  restoreFetch?.()
  await harness?.close()
})

describe('getLeadOriginReport (PGlite)', () => {
  test('isola leads, mensagens e configurações da empresa e rejeita o ID de outra conta', async () => {
    setGraphAd('301', { name: 'Anúncio Alfa', campaign: { id: '101', name: 'Campanha Alfa' } })
    setGraphAd('302', { account_id: '20202', name: 'Anúncio Beta' })
    const leadAlfa = await insertLead({ companyId: 1, metaAdId: '301' })
    await insertMessages(1, leadAlfa, 'inbound', 2)
    await insertMessages(2, leadAlfa, 'inbound', 5)

    const leadBeta = await insertLead({ companyId: 2, metaAdId: '301', pipelineStage: 'fechado' })
    await insertMessages(2, leadBeta, 'inbound', 4)
    await insertLead({ companyId: 2, metaAdId: '302' })

    const reportAlfa = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.deepEqual(reportAlfa.totals, { leads: 1, conversando: 0, fechados: 0, conversandoRate: 0, fechadosRate: 0 })
    assert.deepEqual(reportAlfa.ads.map((ad) => ad.adName), ['Anúncio Alfa'])
    assert.equal(reportAlfa.campaigns[0]?.campaignName, 'Campanha Alfa')

    const reportBeta = await reportMod.getLeadOriginReport(2, FROM, TO_EXCLUSIVE, harness.db)
    assert.deepEqual(reportBeta.totals, { leads: 2, conversando: 1, fechados: 1, conversandoRate: 0.5, fechadosRate: 0.5 })
    assert.deepEqual(reportBeta.ads.map((ad) => ad.adName), ['Anúncio Beta'])
    assert.equal(reportBeta.unidentified?.leads, 1)
    assert.equal(reportBeta.unidentified?.conversando, 1)
    assert.doesNotMatch(JSON.stringify(reportBeta), /Anúncio Alfa|Campanha Alfa|"301"|segredo/)
    assert.deepEqual(graphCalls.map(({ id, authorization }) => [id, authorization]), [
      ['301', 'Bearer segredo-alfa-teste'], ['301', 'Bearer segredo-beta-teste'], ['302', 'Bearer segredo-beta-teste'],
    ])
  })

  test('o fallback exige o vínculo exato entre a empresa e a conta', async (t) => {
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const env = {
      META_ADS_READ_TOKEN: 'token-leitura-teste',
      META_ADS_READ_COMPANIES: '1,2',
      META_ADS_READ_ACCOUNTS: 'act_10101,20202',
      META_ADS_READ_PAIRS: '1:10101, 2 : act_20202 ',
    }
    for (const [key, value] of Object.entries(env)) {
      const previous = process.env[key]
      process.env[key] = value
      t.after(() => {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      })
    }
    await harness.pg.exec("UPDATE settings SET meta_ads_account_id = 'act_20202' WHERE company_id = 1")
    await insertLead({ companyId: 1, metaAdId: '7001' })
    await insertLead({ companyId: 2, metaAdId: '7001' })
    const authorizations: Array<string | null> = []
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const authorization = new Headers(init.headers).get('Authorization')
      authorizations.push(authorization)
      if (authorization === `Bearer ${env.META_ADS_READ_TOKEN}`) {
        return Response.json({ id: '7001', account_id: '20202', name: 'Anúncio da Beta', campaign: { id: '110' }, adset: { id: '210' } })
      }
      return Response.json({ error: { code: 100, message: 'Object could not be loaded due to missing permissions' } }, { status: 400 })
    })

    const { default: Page } = await import('../src/app/(dashboard)/origem-leads/page')
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ from: '2026-11-01', to: '2026-11-30' }) }))
    assert.match(html, /Anúncio ainda não identificado/)
    assert.doesNotMatch(html, /Anúncio da Beta|7001/)
    assert.deepEqual(authorizations, ['Bearer segredo-alfa-teste'])

    const beta = await reportMod.getLeadOriginReport(2, FROM, TO_EXCLUSIVE, harness.db)
    assert.deepEqual(beta.ads.map((ad) => ad.adName), ['Anúncio da Beta'])
    assert.deepEqual(authorizations, ['Bearer segredo-alfa-teste', 'Bearer segredo-beta-teste', 'Bearer token-leitura-teste'])

    process.env.META_ADS_READ_PAIRS = '1:act_20202,2:20202'
    now += 5 * 60 * 1000 - 1
    const cached = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(cached.unidentified?.leads, 1)
    assert.equal(authorizations.length, 3)
    now++
    const allowed = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.deepEqual(allowed.ads.map((ad) => ad.adName), ['Anúncio da Beta'])
    assert.deepEqual(authorizations.slice(3), ['Bearer segredo-alfa-teste', 'Bearer token-leitura-teste'])
  })

  test('inclui cada origem paga da Meta e exclui as demais origens mesmo com ID de anúncio', async () => {
    const paid = [
      { trackingSource: 'meta_ads', platform: 'sac' },
      { trackingSource: 'nina_anuncio', platform: 'sac' },
      { trackingSource: 'facebook_ad', platform: 'sac' },
      { trackingSource: ' FACEBOOK_ADS ', platform: 'sac' },
      { trackingSource: 'instagram_ad', platform: 'instagram', channel: 'instagram' },
      { trackingSource: 'ig_ad', platform: 'instagram', channel: 'instagram' },
      { trackingSource: 'meta_ads', platform: 'instagram', channel: 'instagram' },
      { trackingSource: 'meta_lead_ads', platform: 'sac', eventType: 'meta_lead_ads', metaFormId: '987654321' },
      { trackingSource: 'meta_lead_ads', platform: 'meta_lead_ads', eventType: 'meta_lead_ads' },
    ]
    for (const lead of paid) await insertLead({ companyId: 1, ...lead })

    const excluded = [
      'google_ads', 'mineracao', 'google_sheets', 'organico', 'meta_organico',
      'whatsapp_direto', 'agente_ia', 'instagram', 'meta_messaging_unattributed', null,
    ]
    for (const trackingSource of excluded) {
      await insertLead({ companyId: 1, trackingSource, metaAdId: '400' })
    }
    await insertLead({ companyId: 1, trackingSource: 'meta_organico', platform: 'meta_lead_ads', metaAdId: '401' })
    await insertLead({ companyId: 1, platform: 'hotmart', metaAdId: '402' })
    await insertLead({ companyId: 1, trackingSource: 'meta_lead_ads', platform: 'import_planilha', metaAdId: '403' })

    await insertLead({
      companyId: 1, trackingSource: ' META_ADS ', platform: 'import_planilha',
      metaAdId: '405', pipelineStage: 'fechado',
    })
    setGraphAd('405', { name: 'Criativo da planilha' })
    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(report.totals.leads, paid.length + 1)
    assert.equal(report.unidentified?.leads, paid.length + 1)
    assert.equal(report.unidentified?.fechados, 1)
    assert.equal(graphCalls.length, 0)
    assert.deepEqual(report.campaigns, [])
    assert.deepEqual(report.ads, [])
  })

  test('uma inbound comum no cadastro de nina_anuncio não revela o criativo copiado nem seu ID no relatório ou no HTML', async () => {
    setGraphAd('120000000001', { account_id: '20202', name: 'Criativo do Dr. Lucas' })
    const copied = await insertLead({
      companyId: 1, trackingSource: 'nina_anuncio', eventType: 'nina_anuncio',
      metaAdId: '120000000001', adName: 'Criativo do Dr. Lucas',
      metaCampaignId: '120000000002', utmCampaign: 'Campanha do Dr. Lucas',
      metaAdsetId: '120000000003', adsetName: 'Conjunto do Dr. Lucas',
      rawPayload: { referral: { source_id: '120000000001', campaign_name: 'Referral do Dr. Lucas' } },
    })
    await insertMessages(1, copied, 'inbound', 1, undefined, 'whatsapp', new Date(IN_RANGE.getTime() + 60_000))
    const other = await insertLead({ companyId: 1, pipelineStage: 'fechado' })
    await insertMessages(1, other, 'inbound', 3)

    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.deepEqual(report.unidentified, report.totals)
    assert.deepEqual(report.totals, {
      leads: 2, conversando: 1, fechados: 1, conversandoRate: 0.5, fechadosRate: 0.5,
    })
    assert.deepEqual(report.campaigns, [])
    assert.deepEqual(report.ads, [])

    const { default: Page } = await import('../src/app/(dashboard)/origem-leads/page')
    const html = renderToStaticMarkup(await Page({
      searchParams: Promise.resolve({ from: '2026-11-01', to: '2026-11-30' }),
    }))
    const unidentifiedRows = [...html.matchAll(/<tr\b[^>]*>(?:(?!<\/tr>).)*Anúncio ainda não identificado.*?<\/tr>/g)]
    assert.equal(unidentifiedRows.length, 1)
    assert.doesNotMatch(unidentifiedRows[0][0], /title=|ID:|Campanha|Conjunto/)
    assert.match(html, /A Meta ainda não confirmou o anúncio destes leads/)
    assert.match(html, /Conversas antigas sem esse vínculo ficam fora da contagem/)
    assert.doesNotMatch(html, /Nenhum lead de anúncio/)
    for (const output of [JSON.stringify(report), html]) {
      assert.doesNotMatch(output, /Dr\. Lucas|12000000000[123]/)
    }
  })

  test('ignora nomes, hierarquia e estado do job no banco, inclusive no HTML', async () => {
    const fields = {
      companyId: 1, metaAdId: '301', adName: 'Criativo sobrescrito no banco',
      metaCampaignId: '9001', utmCampaign: 'Campanha UTM do banco',
      rawPayload: { referral: { campaign_name: 'Campanha sobrescrita no referral' } },
      metaAdsetId: '9002', adsetName: 'Conjunto sobrescrito no banco',
    }
    setGraphAd('301', {
      name: 'Criativo da Meta', adset: { id: '201', name: 'Conjunto da Meta' },
      campaign: { id: '101', name: 'Campanha da Meta' },
    })
    const first = await insertLead({ ...fields, pipelineStage: 'fechado', adAttributionSyncedAt: IN_RANGE })
    await insertMessages(1, first, 'inbound', 3)
    await insertLead({ ...fields, metaAdId: ' 301 ', metaCampaignId: null, adAttributionLastError: 'erro no job' })
    await insertLead({ ...fields, metaAdId: null })
    await insertLead({ ...fields, metaAdId: 'id-inválido' })

    const aggregation = await reportMod.aggregateLeadOrigins(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(graphCalls.length, 0)
    assert.deepEqual(aggregation.ads, [
      { adId: '301', leads: 2, conversando: 1, fechados: 1, conversandoRate: 0.5, fechadosRate: 0.5 },
    ])

    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(report.totals.leads, 4)
    assert.equal(report.unidentified?.leads, 2)
    assert.deepEqual(report.campaigns.map((campaign) => [campaign.campaignId, campaign.campaignName]), [['101', 'Campanha da Meta']])
    assert.deepEqual(report.campaigns[0]?.adsets.map((adset) => [adset.adsetId, adset.adsetName]), [['201', 'Conjunto da Meta']])
    assert.deepEqual(report.ads.map((ad) => [ad.adId, ad.adName]), [['301', 'Criativo da Meta']])
    for (const group of [report.campaigns[0], report.campaigns[0]?.adsets[0], report.ads[0]]) {
      assert.deepEqual([group?.leads, group?.conversando, group?.fechados], [2, 1, 1])
    }
    assert.deepEqual(graphCalls.map(({ id }) => id), ['301'])
    assert.ok(graphCalls[0]?.signal)

    const { default: Page } = await import('../src/app/(dashboard)/origem-leads/page')
    const html = renderToStaticMarkup(await Page({
      searchParams: Promise.resolve({ from: '2026-11-01', to: '2026-11-30' }),
    }))
    assert.match(html, /title="Campanha da Meta \(ID: 101\)"/)
    assert.match(html, /title="Conjunto da Meta \(ID: 201\)"/)
    assert.match(html, /title="Criativo da Meta \(ID: 301\)"/)
    assert.doesNotMatch(html, /sobrescrit|Campanha UTM|900[12]|id-inválido|segredo-alfa-teste|10101/)
    assert.equal(graphCalls.length, 1, 'o carregamento reaproveita o cache da Meta')
  })

  test('agrupa por IDs da Meta e mantém campanhas, conjuntos e anúncios homônimos separados', async () => {
    const campaign = { id: '101', name: 'Campanha local' }
    const adset = { id: '201', name: 'Conjunto local' }
    const data = { campaign, adset, name: 'Criativo local' }
    setGraphAd('301', data)
    setGraphAd('302', { ...data, campaign: { ...campaign, id: '102' }, adset: { ...adset, id: '202' } })
    setGraphAd('303', { ...data, adset: { ...adset, id: '203' } })
    setGraphAd('304', data)
    for (const metaAdId of ['301', '301', '302', '303', '304', '301', null]) {
      await insertLead({ companyId: 1, metaCampaignId: '999', metaAdId })
    }

    const { totals, campaigns, unidentified } = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(totals.leads, 7)
    assert.equal(unidentified?.leads, 1)
    assert.deepEqual(campaigns.map((c) => [c.campaignId, c.campaignName, c.leads]), [
      ['101', 'Campanha local', 5], ['102', 'Campanha local', 1],
    ])
    assert.deepEqual(campaigns[0]?.adsets.map((set) => [set.adsetId, set.adsetName, set.leads]), [
      ['201', 'Conjunto local', 4], ['203', 'Conjunto local', 1],
    ])
    assert.deepEqual(campaigns[0]?.adsets[0]?.ads.map((ad) => [ad.adId, ad.adName, ad.leads]), [
      ['301', 'Criativo local', 3], ['304', 'Criativo local', 1],
    ])
  })

  test('inclui 23:59:59.999 e microssegundos seguintes, até a meia-noite exclusiva de São Paulo', async () => {
    await insertLead({ companyId: 1, metaAdId: '302', createdAt: new Date(FROM.getTime() - 1) })
    await insertLead({ companyId: 1, metaAdId: '302', createdAt: FROM })
    await insertLead({ companyId: 1, metaAdId: '302', createdAt: IN_RANGE })
    await insertLead({ companyId: 1, metaAdId: '302', createdAt: new Date(TO_EXCLUSIVE.getTime() - 1) })
    const microsecondLead = await insertLead({ companyId: 1, metaAdId: '302' })
    await harness.pg.query('UPDATE recovery_leads SET created_at = $1::timestamp WHERE id = $2',
      ['2026-12-01 02:59:59.999500', microsecondLead])
    await insertLead({ companyId: 1, metaAdId: '302', createdAt: TO_EXCLUSIVE })
    await insertLead({ companyId: 1, metaAdId: '302', createdAt: new Date(TO_EXCLUSIVE.getTime() + 1) })

    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(report.totals.leads, 4)
    assert.equal(report.unidentified?.leads, 4)
  })

  test('recriar um lead com o mesmo telefone e canal cinco minutos depois não herda conversas', async () => {
    const phone = '5511900000111'
    const oldCreatedAt = new Date('2026-11-15T11:55:00Z')
    const old = await insertLead({ companyId: 1, phone, createdAt: oldCreatedAt })
    await insertMessages(1, old, 'inbound', 3, phone, 'whatsapp', new Date('2026-11-15T11:56:00Z'))
    // Reproduz o ON DELETE SET NULL, que o banco de teste não instala.
    await harness.pg.query('UPDATE whatsapp_messages SET lead_id = NULL WHERE lead_id = $1', [old])
    await harness.pg.query('DELETE FROM recovery_leads WHERE id = $1', [old])

    const fresh = await insertLead({ companyId: 1, phone })
    const read = () => reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal((await read()).totals.conversando, 0)
    await insertMessages(1, null, 'inbound', 3, phone)
    await insertMessages(1, fresh, 'inbound', 2, phone)
    assert.equal((await read()).totals.conversando, 0)
    await insertMessages(1, fresh, 'inbound', 1, phone)
    assert.equal((await read()).totals.conversando, 1)
  })

  test('conta conversando apenas com 3 ou mais mensagens inbound (2 não conta, 3 conta, outbound ignorado)', async () => {
    setGraphAd('307')
    const leadZero = await insertLead({ companyId: 1, metaAdId: '307', adName: 'Criativo Conversa' })
    await insertMessages(1, leadZero, 'outbound', 6)

    const leadDois = await insertLead({ companyId: 1, metaAdId: '307', adName: 'Criativo Conversa' })
    await insertMessages(1, leadDois, 'inbound', 2)
    await insertMessages(1, leadDois, 'outbound', 4)

    const leadTres = await insertLead({ companyId: 1, metaAdId: '307', adName: 'Criativo Conversa' })
    await insertMessages(1, leadTres, 'inbound', 3)

    const leadQuatro = await insertLead({ companyId: 1, metaAdId: '307', adName: 'Criativo Conversa' })
    await insertMessages(1, leadQuatro, 'inbound', 4)
    await insertMessages(1, leadQuatro, 'outbound', 1)

    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(report.totals.leads, 4)
    assert.equal(report.totals.conversando, 2)
    assert.equal(report.totals.conversandoRate, 0.5)
    assert.equal(report.ads[0]?.conversando, 2)
    assert.equal(report.ads[0]?.conversandoRate, 0.5)
  })

  test('conta fechados por pipeline_stage, por status converted e por compra_aprovada (alinhado a inferPipelineStage)', async () => {
    setGraphAd('308')
    const cases: Array<{
      pipelineStage: string | null
      status: string
      eventType: string
    }> = [
      { pipelineStage: 'fechado', status: 'pending', eventType: 'atendimento' },
      { pipelineStage: null, status: 'converted', eventType: 'atendimento' },
      { pipelineStage: null, status: 'pending', eventType: 'compra_aprovada' },
      { pipelineStage: 'perdido', status: 'converted', eventType: 'compra_aprovada' },
      { pipelineStage: 'qualificado', status: 'in_progress', eventType: 'atendimento' },
      { pipelineStage: null, status: 'pending', eventType: 'atendimento' },
    ]

    let expectedFechados = 0
    for (const item of cases) {
      if (inferPipelineStage(item) === 'fechado') expectedFechados++
      await insertLead({
        companyId: 1,
        metaAdId: '308',
        adName: 'Criativo Fechamento',
        pipelineStage: item.pipelineStage,
        status: item.status,
        eventType: item.eventType,
      })
    }

    assert.equal(expectedFechados, 3)

    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(report.totals.leads, 6)
    assert.equal(report.totals.fechados, 3)
    assert.equal(report.totals.fechadosRate, 0.5)
    assert.equal(report.ads[0]?.fechados, 3)
    assert.equal(report.ads[0]?.fechadosRate, 0.5)
  })

  test('mantém métricas sem expor anúncios quando a Meta falha ou faltam partes da hierarquia', async () => {
    setGraphAd('312', { adset: undefined, name: 'Nome com hierarquia incompleta' })
    setGraphAd('313', { campaign: { id: '113' }, adset: { id: '213' } })
    setGraphAd('314', { id: '315', name: 'Nome de anúncio diferente' })
    for (const metaAdId of ['311', '312', '313', '314']) {
      const leadId = await insertLead({ companyId: 1, metaAdId, adName: 'Nome gravado', metaAdsetId: '999' })
      if (metaAdId === '311') await insertMessages(1, leadId, 'inbound', 3)
    }

    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(report.totals.leads, 4)
    assert.equal(report.unidentified?.leads, 3)
    assert.equal(report.unidentified?.conversando, 1)
    assert.deepEqual(report.ads.map((ad) => [ad.adId, ad.adName, ad.adsetName, ad.campaignName]), [
      ['313', 'Anúncio 313', 'Conjunto 213', 'Campanha 113'],
    ])
    assert.doesNotMatch(JSON.stringify(report), /Nome |"31[1245]"|"999"/)
    assert.deepEqual(await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db), report)
    assert.equal(graphCalls.length, 4)
  })

  test('reaproveita uma falha por timeout da Meta no render seguinte', async (t) => {
    await insertLead({ companyId: 1, metaAdId: '7002' })
    const calls = t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ id: '7002' })), 5_000)
      init.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(init.signal?.reason)
      }, { once: true })
    }))
    const render = () => reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    const report = await render()
    assert.deepEqual(report.unidentified, report.totals)
    assert.equal(calls.mock.calls[0].arguments[1]?.signal?.reason?.name, 'TimeoutError')
    assert.deepEqual(await render(), report)
    assert.equal(calls.mock.callCount(), 1)
  })

  test('sem token ou conta, mantém os totais e dispensa consultas à Meta', async () => {
    await insertLead({ companyId: 1, metaAdId: '319', adName: 'Nome gravado' })
    setGraphAd('319', { name: 'Nome na Meta' })
    for (const [token, account] of [[null, 'act_10101'], ['segredo-alfa-teste', null]]) {
      await harness.pg.query('UPDATE settings SET meta_ads_access_token = $1, meta_ads_account_id = $2 WHERE company_id = 1', [token, account])
      const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
      assert.deepEqual(report.unidentified, report.totals)
      assert.equal(report.ads.length, 0)
      assert.equal(report.campaigns.length, 0)
      assert.doesNotMatch(JSON.stringify(report), /319|Nome|segredo/)
    }
    assert.equal(graphCalls.length, 0)
  })

  test('o resolvedor injetável rejeita conta divergente e preserva os totais em exceções', async () => {
    for (const metaAdId of ['316', '317', '318']) await insertLead({ companyId: 1, metaAdId })
    const attempts: Array<[string | null | undefined, string | null | undefined, string | null | undefined, number | undefined, number | undefined]> = []
    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db, {
      async fetchAttribution(token, adId, accountId, options) {
        attempts.push([token, adId, accountId, options?.companyId, options?.timeoutMs])
        if (adId === '316') return mockAttribution(adId, 'act_20202')
        if (adId === '317') throw new Error('segredo de falha da Meta')
        assert.equal(adId, '318')
        return mockAttribution(adId, '10101')
      },
    })
    assert.deepEqual(attempts, ['316', '317', '318'].map((id) => ['segredo-alfa-teste', id, 'act_10101', 1, 1500]))
    assert.equal(report.unidentified?.leads, 2)
    assert.deepEqual(report.ads.map((ad) => ad.adId), ['318'])
    assert.doesNotMatch(JSON.stringify(report), /316|317|20202|segredo/)
  })

  test('ordena campanhas, conjuntos e anúncios por fechados desc, conversando desc, leads desc, soma totais e destaca o melhor (5+ leads)', async () => {
    const campaignB = { id: '120', name: 'Campanha B' }
    const graphAdsetB1 = { id: '220', name: 'Conjunto B1' }
    setGraphAd('320', { campaign: campaignB, adset: graphAdsetB1, name: 'Anúncio B1A' })
    setGraphAd('321', { campaign: campaignB, adset: graphAdsetB1, name: 'Anúncio B1B' })
    setGraphAd('322', { campaign: campaignB, adset: { id: '221', name: 'Conjunto B2' } })
    setGraphAd('323', { campaign: { id: '121', name: 'Campanha A' }, adset: { id: '222' } })
    setGraphAd('324', { campaign: { id: '122', name: 'Campanha C' }, adset: { id: '223' } })
    setGraphAd('325', { campaign: { id: '123', name: 'Campanha D' }, adset: { id: '224' } })

    // Campanha B: 2 fechados no total (deve ficar em 1º)
    //   Conjunto B1: ad-b1a (1 fechado, 1 conversando, 2 leads — taxa 50%, < 5 leads)
    //                ad-b1b (1 fechado, 4 conversando, 5 leads — taxa 80%, 5+ leads -> MELHOR!)
    for (let i = 0; i < 2; i++) {
      const id = await insertLead({
        companyId: 1,
        metaAdId: '320',
        pipelineStage: i === 0 ? 'fechado' : 'qualificado',
      })
      await insertMessages(1, id, 'inbound', i === 0 ? 3 : 1)
    }

    for (let i = 0; i < 5; i++) {
      const id = await insertLead({
        companyId: 1,
        metaAdId: '321',
        pipelineStage: i === 0 ? 'fechado' : null,
      })
      await insertMessages(1, id, 'inbound', i < 4 ? 3 : 1)
    }

    //   Conjunto B2 dentro da Campanha B: 0 fechados, 2 conversando, 2 leads (taxa 100%, mas < 5 leads -> NÃO é melhor)
    for (let i = 0; i < 2; i++) {
      const id = await insertLead({
        companyId: 1,
        metaAdId: '322',
      })
      await insertMessages(1, id, 'inbound', 3)
    }

    // Campanha A: 1 fechado, 3 conversando, 6 leads (taxa 50% em 6 leads -> perde o destaque para 80%)
    for (let i = 0; i < 6; i++) {
      const id = await insertLead({
        companyId: 1,
        metaAdId: '323',
        status: i === 0 ? 'converted' : 'pending',
      })
      await insertMessages(1, id, 'inbound', i < 3 ? 3 : 1)
    }

    // Campanha C: 1 fechado, 0 conversando, 4 leads (empata em fechados com Campanha A, perde em conversando)
    for (let i = 0; i < 4; i++) {
      await insertLead({
        companyId: 1,
        metaAdId: '324',
        pipelineStage: i === 0 ? 'fechado' : null,
      })
    }

    // Campanha D: 0 fechados, 0 conversando, 3 leads
    for (let i = 0; i < 3; i++) {
      await insertLead({
        companyId: 1,
        metaAdId: '325',
      })
    }

    // Também exercita o parâmetro padrão dbClient = db (roteado ao PGlite via dbProxy)
    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE)

    assert.deepEqual(
      report.campaigns.map((c) => c.campaignId),
      ['120', '121', '122', '123'],
    )

    const campB = report.campaigns[0]
    assert.ok(campB)
    assert.equal(campB.leads, 9)
    assert.equal(campB.conversando, 7)
    assert.equal(campB.fechados, 2)
    assert.deepEqual(
      campB.adsets.map((s) => s.adsetId),
      ['220', '221'],
    )

    const adsetB1 = campB.adsets[0]
    assert.ok(adsetB1)
    assert.equal(adsetB1.leads, 7)
    assert.equal(adsetB1.conversando, 5)
    assert.equal(adsetB1.fechados, 2)
    // Dentro de B1: ambos têm 1 fechado; ad-b1b tem 4 conversando vs 1 de ad-b1a
    assert.deepEqual(
      adsetB1.ads.map((a) => a.adId),
      ['321', '320'],
    )

    // Destaque "melhor": maior taxa de conversando entre os com 5+ leads (ad-b1b: 4/5 = 80%)
    assert.equal(report.bestAdKey, adsetB1.ads[0]?.key)
    assert.equal(adsetB1.ads[0]?.isBest, true)
    assert.equal(adsetB1.ads[1]?.isBest, false)
    assert.equal(campB.adsets[1]?.ads[0]?.isBest, false)

    // Totais gerais = soma exata das campanhas
    assert.equal(report.totals.leads, 22)
    assert.equal(report.totals.conversando, 10)
    assert.equal(report.totals.fechados, 4)
  })

  test('destaca anúncio elegível com taxa zero e mantém a linha sem ID no total', async () => {
    setGraphAd('326')
    for (let i = 0; i < 5; i++) {
      await insertLead({ companyId: 1, metaAdId: '326' })
      const unidentified = await insertLead({ companyId: 1 })
      await insertMessages(1, unidentified, 'inbound', 3)
    }

    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(report.totals.leads, 10)
    assert.equal(report.totals.conversando, 5)
    assert.equal(report.bestAdKey, report.ads[0]?.key)
    assert.equal(report.ads[0]?.adId, '326')
    assert.equal(report.unidentified?.leads, 5)
  })

  test('consulta até 25 anúncios por volume, com até seis chamadas simultâneas', async () => {
    const cap = reportMod.MAX_LEAD_ORIGIN_ADS
    assert.equal(cap, 25)
    await harness.pg.query(`
      INSERT INTO recovery_leads (company_id, phone, platform, event_type, tracking_source,
        meta_ad_id, pipeline_stage, created_at)
      SELECT 1, '5511800' || n, 'sac', 'atendimento', 'meta_ads', (1000 + n)::text, 'fechado', $2
      FROM generate_series(1, $1::int) AS n`, [cap + 1, IN_RANGE])

    for (let i = 0; i < 5; i++) {
      const id = await insertLead({ companyId: 1, metaAdId: '5000' })
      await insertMessages(1, id, 'inbound', 3)
    }
    await insertLead({ companyId: 1 })

    const attempted: string[] = []
    let active = 0
    let peak = 0
    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db, {
      async fetchAttribution(_token, adId) {
        assert.ok(adId)
        attempted.push(adId)
        active++
        peak = Math.max(peak, active)
        await new Promise<void>((resolve) => setImmediate(resolve))
        active--
        if (adId === '1001') return { ok: false, error: 'Falha simulada' }
        return mockAttribution(adId, 'act_10101')
      },
    })
    assert.equal(peak, 6)
    assert.equal(attempted.length, cap)
    assert.equal(new Set(attempted).size, cap)
    assert.equal(attempted[0], '5000', 'mais leads têm prioridade mesmo com menos fechados')
    assert.ok(!attempted.includes('1025') && !attempted.includes('1026'))
    assert.equal(report.ads.length, cap - 1)
    assert.equal(report.unidentified?.leads, 4)
    assert.equal(report.unidentified?.fechados, 3)
    assert.equal(report.truncated, true)
    assert.equal(report.ads.find((ad) => ad.key === report.bestAdKey)?.adId, '5000')
    assert.deepEqual(report.totals, {
      leads: cap + 7,
      conversando: 5,
      fechados: cap + 1,
      conversandoRate: 5 / (cap + 7),
      fechadosRate: (cap + 1) / (cap + 7),
    })
    assert.equal(report.campaigns[0]?.leads, cap + 3)
    assert.equal(report.campaigns[0]?.adsets[0]?.leads, cap + 3)
  })

  test('o semáforo limita a seis as chamadas simultâneas de empresas distintas', async (t) => {
    for (const companyId of [1, 2]) {
      for (let i = 0; i < 10; i++) await insertLead({ companyId, metaAdId: String(7100 + i) })
    }
    let active = 0
    let peak = 0
    const calls = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const account = new Headers(init.headers).get('Authorization') === 'Bearer segredo-alfa-teste' ? '10101' : '20202'
      peak = Math.max(peak, ++active)
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
      active--
      return Response.json({ id: url.split('?')[0].split('/').at(-1), account_id: account, campaign: { id: '110' }, adset: { id: '210' } })
    })

    const reports = await Promise.all([1, 2].map((id) => reportMod.getLeadOriginReport(id, FROM, TO_EXCLUSIVE, harness.db)))
    assert.equal(peak, 6)
    assert.equal(calls.mock.callCount(), 20)
    assert.deepEqual(reports.map((report) => report.ads.length), [10, 10])
  })

  test('oito renders compartilham até seis chamadas sob 429 e o próximo faz zero por cinco minutos', async (t) => {
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    for (let i = 0; i < 40; i++) await insertLead({ companyId: 1, metaAdId: String(7200 + i) })
    const attempted: string[] = []
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      attempted.push(url)
      await new Promise<void>((resolve) => setTimeout(resolve, 20))
      return Response.json({ error: { message: 'Limite da Meta' } }, { status: 429 })
    })
    const { default: Page } = await import('../src/app/(dashboard)/origem-leads/page')
    const render = () => Page({ searchParams: Promise.resolve({ from: '2026-11-01', to: '2026-11-30' }) })

    const pages = await Promise.all(Array.from({ length: 8 }, render))
    assert.equal(attempted.length, 6)
    assert.equal(new Set(attempted).size, 6)
    for (const page of pages) {
      const html = renderToStaticMarkup(page)
      assert.match(html, /Anúncio ainda não identificado/)
      assert.match(html, />40<\/td>/)
      assert.match(html, /prioriza os 25 anúncios/)
    }

    now += 5 * 60 * 1000 - 1
    await render()
    assert.equal(attempted.length, 6)
    now++
    await render()
    assert.equal(attempted.length, 12)
  })

  test('os códigos de rate limit da Meta também interrompem o render quando o HTTP é 400', async (t) => {
    let code = 4
    const calls = t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ error: { code, message: 'Limite da Meta' } }, { status: 400 }))
    for (const [index, graphCode] of [4, 17, 32, 613, 80004].entries()) {
      code = graphCode
      await harness.pg.exec('DELETE FROM recovery_leads')
      for (let i = 0; i < 7; i++) await insertLead({ companyId: 1, metaAdId: String(7300 + index * 10 + i) })
      const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
      assert.deepEqual(report.unidentified, report.totals)
      assert.equal(report.totals.leads, 7)
      assert.equal(calls.mock.callCount(), (index + 1) * 6)
    }
  })

  test('avisa na página quando os totais consideram só os 20 mil leads mais recentes', async () => {
    const cap = reportMod.MAX_LEAD_ORIGIN_LEADS
    await insertLead({ companyId: 1, pipelineStage: 'fechado', createdAt: FROM })
    await harness.pg.query(`
      INSERT INTO recovery_leads (company_id, phone, platform, event_type, tracking_source, created_at)
      SELECT 1, '5511800' || n, 'sac', 'atendimento', 'meta_ads', $2
      FROM generate_series(1, $1::int) AS n`, [cap, IN_RANGE])

    const report = await reportMod.getLeadOriginReport(1, FROM, TO_EXCLUSIVE, harness.db)
    assert.equal(report.leadsTruncated, true)
    assert.equal(report.totals.leads, cap)
    assert.equal(report.totals.fechados, 0)
    const { default: Page } = await import('../src/app/(dashboard)/origem-leads/page')
    const html = renderToStaticMarkup(await Page({
      searchParams: Promise.resolve({ from: '2026-11-01', to: '2026-11-30' }),
    }))
    assert.match(html, /Totais parciais\. O período tem mais de 20\.000 leads de anúncio/)
  })

  test('limita o período da página a 120 dias mantendo a data final selecionada', async () => {
    const { default: Page } = await import('../src/app/(dashboard)/origem-leads/page')
    setGraphAd('7400', { name: 'Criativo anterior ao limite' })
    setGraphAd('7401', { name: 'Criativo no início do período reduzido' })
    await insertLead({ companyId: 1, metaAdId: '7400', createdAt: new Date('2026-08-03T02:59:59.999Z') })
    await insertLead({ companyId: 1, metaAdId: '7401', createdAt: new Date('2026-08-03T03:00:00.000Z') })

    const render = async (from: string) => renderToStaticMarkup(await Page({
      searchParams: Promise.resolve({ from, to: '2026-11-30' }),
    }))
    const limited = await render('2025-01-01')
    assert.match(limited, /Período limitado a 120 dias/)
    assert.match(limited, /03\/08\/2026 a 30\/11\/2026/)
    assert.match(limited, /Criativo no início do período reduzido/)
    assert.doesNotMatch(limited, /Criativo anterior ao limite/)
    assert.deepEqual(graphCalls.map((call) => call.id), ['7401'])
    assert.doesNotMatch(await render('2026-08-03'), /Período limitado/)
  })

  test('renderiza a empresa autenticada e o período local, incluindo o estado vazio', async () => {
    const { default: Page } = await import('../src/app/(dashboard)/origem-leads/page')
    setGraphAd('340', { name: 'Anúncio da Alfa' })
    setGraphAd('341', { name: 'Anúncio da Beta', account_id: '20202' })
    setGraphAd('342', { name: 'Anúncio do dia anterior' })
    setGraphAd('343', { name: 'Anúncio do dia seguinte' })
    setGraphAd('344', { name: 'Anúncio nos microssegundos finais' })
    const phone = '5511900012345'
    const id = await insertLead({
      companyId: 1,
      metaAdId: '340',
      phone,
      createdAt: new Date('2026-11-02T02:59:59.999Z'),
    })
    await harness.pg.query('UPDATE recovery_leads SET name = $1 WHERE id = $2', ['Nome privado de teste', id])
    await insertMessages(1, id, 'inbound', 3, phone, 'whatsapp', new Date('2026-11-02T02:59:59.999Z'))
    await insertLead({ companyId: 2, metaAdId: '341', createdAt: new Date('2026-11-01T12:00:00Z') })
    await insertLead({ companyId: 1, metaAdId: '342', createdAt: new Date('2026-11-01T02:59:59.999Z') })
    await insertLead({ companyId: 1, metaAdId: '343', createdAt: new Date('2026-11-02T03:00:00Z') })
    const microsecondLead = await insertLead({ companyId: 1, metaAdId: '344' })
    await harness.pg.query('UPDATE recovery_leads SET created_at = $1::timestamp WHERE id = $2',
      ['2026-11-02 02:59:59.999500', microsecondLead])
    await insertMessages(1, microsecondLead, 'inbound', 1, phone, 'whatsapp', new Date('2026-11-02T02:59:59.999Z'))

    const params = { from: '2026-11-01', to: '2026-11-01', companyId: '2' }
    const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }))
    assert.match(html, /Origem dos leads/)
    assert.match(html, /Empresa Alfa/)
    assert.match(html, /Anúncio da Alfa/)
    assert.match(html, /Anúncio nos microssegundos finais/)
    assert.match(html, /01\/11\/2026 a 01\/11\/2026/)
    assert.match(html, /50,0%/)
    assert.doesNotMatch(html, /Anúncio da Beta|Anúncio do dia anterior|Anúncio do dia seguinte|Nome privado de teste|msg-inbound/)
    assert.ok(!html.includes(phone))

    const empty = renderToStaticMarkup(await Page({
      searchParams: Promise.resolve({ from: '2026-11-03', to: '2026-11-03' }),
    }))
    assert.match(empty, /Nenhum lead de anúncio da Meta Ads neste período/)
    assert.match(empty, /0,0%/)
    assert.doesNotMatch(empty, /NaN|Infinity|Anúncio da Alfa/)
  })
})
