// Fatia 6 (F2 + F4): teste de integração em PGlite para loadLeadOriginDetails.
// Confirma: isolamento multi-tenant, ausência total de ctwa_clid e chaves _* no JSON final,
// leitura de creativeMedia (media_type/image_url/thumbnail_url), classificação de formulário
// pago vs orgânico (_is_organic), meta_form_name e respostas de formulário no timeline.
// Nunca toca DATABASE_URL.
// Uso: node --import tsx --test scripts/lead-origin-f2-f4.pglite.test.ts
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import {
  agentActivityLogs,
  companies,
  ga4ConversionEvents,
  leadTags,
  metaConversionEvents,
  recoveryLeads,
  sacAuditEvents,
  settings,
  whatsappMessages,
} from '../src/lib/db/schema'
import { drizzleExecutor, loadLeadOriginDetails } from '../src/lib/lead-origin-loader'

type InsertChain = { values: (row: Record<string, unknown>) => Promise<unknown> }
type Harness = {
  pg: { exec: (sql: string) => Promise<unknown> }
  db: { insert: (table: unknown) => InsertChain; execute: (query: unknown) => Promise<unknown> }
  close: () => Promise<void>
}

let harness: Harness

const SECRET_CTWA_CLID = 'ctwa-clid-ficticio-ultra-secreto-987654'
const SECRET_FBCLID = 'fbclid-ficticio-nao-deve-sair-123456'
const SAFE_THUMB = 'https://scontent.fgru1-1.fna.fbcdn.net/v/t45.1600-4/thumb-ficticio.jpg?oh=ok123&oe=69999'
const SAFE_IMAGE = 'https://scontent.fgru1-1.fna.fbcdn.net/v/t45.1600-4/img-ficticia.jpg?oh=ok456&oe=69999'

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([
    companies,
    settings,
    recoveryLeads,
    sacAuditEvents,
    agentActivityLogs,
    leadTags,
    whatsappMessages,
    metaConversionEvents,
    ga4ConversionEvents,
  ])) as unknown as Harness

  const db = harness.db
  await db.insert(companies).values({ id: 1, name: 'Empresa Alfa Teste', slug: 'empresa-alfa-teste' })
  await db.insert(companies).values({ id: 2, name: 'Empresa Beta Teste', slug: 'empresa-beta-teste' })
  await db.insert(settings).values({ companyId: 1, metaAdsAccountId: 'act_111222333' })
  await db.insert(settings).values({ companyId: 2, metaAdsAccountId: 'act_999888777' })

  // 1) Lead CTWA enriquecido + form_data + evento lead_form_submitted (empresa 1).
  const createdAt = new Date('2026-12-12T22:16:36.500Z')
  await db.insert(recoveryLeads).values({
    id: 501,
    companyId: 1,
    phone: '5511999990001',
    name: 'Maria Teste',
    platform: 'sac',
    channel: 'whatsapp',
    eventType: 'atendimento',
    trackingSource: 'meta_ads',
    utmMedium: 'whatsapp',
    utmCampaign: 'Campanha F2 Real',
    adsetName: 'Conjunto F2 Real',
    adName: 'Anúncio F2 Real',
    metaCampaignId: '2385000000001',
    metaAdsetId: '2385000000002',
    metaAdId: '120249560963960686',
    ctwaClid: SECRET_CTWA_CLID,
    metaFormId: null,
    metaLeadgenId: null,
    metaFormName: 'Diagnóstico Comercial',
    formData: {
      'Qual seu cargo?': 'Diretora Comercial',
      'Tamanho da equipe': ['10 a 30 pessoas'],
      _is_organic: 'false',
      _fbclid: SECRET_FBCLID,
      _sheet_name: 'Planilha Interna',
    },
    createdAt,
    firstHumanMessageAt: new Date('2026-12-12T22:16:36.600Z'),
    firstHumanMessageChannel: 'whatsapp',
    rawPayload: {
      referral: {
        campaign_name: 'Campanha F2 Real',
        adset_name: 'Conjunto F2 Real',
        ad_name: 'Anúncio F2 Real',
        headline: 'Título do Criativo F2',
        body: 'Descrição completa do anúncio F2',
        source_url: 'https://www.instagram.com/reel/AbCdEf12345/?ctwa_clid=ctwa-clid-ficticio-ultra-secreto-987654',
        source_id: '120249560963960686',
        media_type: 'video',
        image_url: SAFE_IMAGE,
        thumbnail_url: SAFE_THUMB,
        ctwa_clid: SECRET_CTWA_CLID,
      },
    },
  })
  await db.insert(whatsappMessages).values({
    companyId: 1,
    leadId: 501,
    phone: '5511999990001',
    direction: 'inbound',
    content: 'Olá, vi o anúncio',
    messageType: 'text',
    sentBy: 'user',
    createdAt: new Date('2026-12-12T22:16:36.600Z'),
  })
  await db.insert(sacAuditEvents).values({
    companyId: 1,
    leadId: 501,
    type: 'whatsapp_inbound_referral_check',
    actorType: 'system',
    actorName: 'Webhook WhatsApp',
    payload: {
      present: true,
      accepted: true,
      sourceType: 'ad',
      hasClid: true,
      leadIsNew: true,
    },
    occurredAt: new Date('2026-12-12T22:16:36.550Z'),
  })
  await db.insert(sacAuditEvents).values({
    companyId: 1,
    leadId: 501,
    type: 'lead_form_submitted',
    actorType: 'system',
    actorName: 'Meta Lead Ads',
    payload: {
      formName: 'Diagnóstico Comercial',
      answers: {
        'Qual seu cargo?': 'Diretora Comercial',
        'Qual seu objetivo?': 'Automatizar atendimento',
        _is_organic: 'false',
        _fbclid: SECRET_FBCLID,
      },
    },
    occurredAt: new Date('2026-12-12T22:17:00.000Z'),
  })

  // 2) Lead de Formulário Meta ORGÂNICO (_is_organic = 'true') sem evento lead_form_submitted (fallback).
  await db.insert(recoveryLeads).values({
    id: 502,
    companyId: 1,
    phone: '5511999990002',
    name: 'João Teste Orgânico',
    platform: 'meta_lead_ads',
    channel: 'whatsapp',
    eventType: 'lead_form',
    trackingSource: 'meta_lead_ads',
    metaFormId: '77665544',
    metaLeadgenId: '88776655',
    metaFormName: 'Lista de Espera Orgânica',
    formData: {
      'Cidade': 'São Paulo',
      'Interesse': 'Consultoria',
      _is_organic: 'true',
      _sheet_name: 'Leads Planilha Org',
      _fbclid: SECRET_FBCLID,
    },
    createdAt: new Date('2026-12-12T18:00:00.000Z'),
  })

  // 3) Lead fantasma com thumbnail_url: nunca pode exibir creativeMedia.
  await db.insert(recoveryLeads).values({
    id: 503,
    companyId: 1,
    phone: '5511999990003',
    name: 'Fantasma Teste',
    platform: 'sac',
    channel: 'whatsapp',
    eventType: 'nina_anuncio',
    trackingSource: 'meta_ads',
    metaAdId: '120250239095140691',
    ctwaClid: SECRET_CTWA_CLID,
    createdAt: new Date('2026-11-20T22:00:00.000Z'),
    rawPayload: {
      referral: {
        source_id: '120250239095140691',
        media_type: 'image',
        image_url: SAFE_IMAGE,
        thumbnail_url: SAFE_THUMB,
        headline: 'Criativo Fantasma',
      },
    },
  })

  // 4) Lead CTWA puro confirmado (sem form) para validar creativeMedia e link do Gerenciador.
  await db.insert(recoveryLeads).values({
    id: 504,
    companyId: 1,
    phone: '5511999990004',
    name: 'Carlos Teste CTWA',
    platform: 'sac',
    channel: 'whatsapp',
    eventType: 'atendimento',
    trackingSource: 'meta_ads',
    utmMedium: 'whatsapp',
    utmCampaign: 'Campanha F2 CTWA',
    adsetName: 'Conjunto F2 CTWA',
    adName: 'Anúncio F2 CTWA',
    metaAdId: '120249560963960686',
    ctwaClid: SECRET_CTWA_CLID,
    createdAt,
    rawPayload: {
      referral: {
        campaign_name: 'Campanha F2 CTWA',
        adset_name: 'Conjunto F2 CTWA',
        ad_name: 'Anúncio F2 CTWA',
        headline: 'Título CTWA',
        body: 'Corpo CTWA',
        source_url: 'https://www.instagram.com/reel/AbCdEf12345/',
        source_id: '120249560963960686',
        media_type: 'video',
        image_url: SAFE_IMAGE,
        thumbnail_url: SAFE_THUMB,
        ctwa_clid: SECRET_CTWA_CLID,
      },
    },
  })
  await db.insert(whatsappMessages).values({
    companyId: 1,
    leadId: 504,
    phone: '5511999990004',
    direction: 'inbound',
    content: 'Oi',
    messageType: 'text',
    sentBy: 'user',
    createdAt: new Date('2026-12-12T22:16:36.600Z'),
  })
  await db.insert(sacAuditEvents).values({
    companyId: 1,
    leadId: 504,
    type: 'whatsapp_inbound_referral_check',
    actorType: 'system',
    actorName: 'Webhook WhatsApp',
    payload: { present: true, accepted: true, sourceType: 'ad', hasClid: true, leadIsNew: true },
    occurredAt: new Date('2026-12-12T22:16:36.550Z'),
  })
})

after(async () => {
  await harness?.close()
})

describe('loadLeadOriginDetails (Fatia 6 — PGlite)', () => {
  test('isola multi-tenant (null para outra empresa), nunca vaza ctwa_clid nem chaves _*, e retorna creativeMedia + respostas no timeline', async () => {
    const run = drizzleExecutor(harness.db as unknown as Parameters<typeof drizzleExecutor>[0])

    // Empresa 2 não enxerga lead da empresa 1.
    const crossTenant = await loadLeadOriginDetails(run, 2, 501)
    assert.equal(crossTenant, null)

    // Lead 501 na empresa 1: tem evento lead_form_submitted + form_data + ctwa_clid + referral completo.
    const details = await loadLeadOriginDetails(run, 1, 501)
    assert.ok(details)
    assert.equal(details.leadId, 501)

    // Criativo confirmado presente.
    assert.deepEqual(details.origin.creativeMedia, {
      mediaType: 'video',
      thumbnailUrl: SAFE_THUMB,
    })

    const rows = Object.fromEntries(details.origin.rows.map(r => [r.key, r]))
    assert.equal(rows.campaign?.value, 'Campanha F2 Real · ID 2385000000001')
    assert.equal(rows.adset?.value, 'Conjunto F2 Real · ID 2385000000002')
    assert.equal(rows.ad?.href, 'https://adsmanager.facebook.com/adsmanager/manage/ads?act=111222333&selected_ad_ids=120249560963960686')
    assert.equal(rows.form_name?.value, 'Diagnóstico Comercial')

    // Respostas do formulário no timeline (1 item só, sem duplicar com form_data).
    const formItems = details.timeline.filter(i => i.kind === 'formulario')
    assert.equal(formItems.length, 1)
    assert.equal(formItems[0].title, 'Formulário Meta enviado: Diagnóstico Comercial')
    assert.deepEqual(formItems[0].answers, [
      { label: 'Qual seu cargo?', value: 'Diretora Comercial' },
      { label: 'Qual seu objetivo?', value: 'Automatizar atendimento' },
    ])

    // Nenhum segredo/metadado interno no JSON final.
    const serialized = JSON.stringify(details)
    for (const forbidden of [SECRET_CTWA_CLID, SECRET_FBCLID, 'ctwa_clid', '_is_organic', '_fbclid', '_sheet_name']) {
      assert.ok(!serialized.includes(forbidden), `não pode vazar no JSON final: ${forbidden}`)
    }
  })

  test('formulário orgânico (_is_organic = "true") classifica paid=false e sintetiza fallback de form_data sem evento', async () => {
    const run = drizzleExecutor(harness.db as unknown as Parameters<typeof drizzleExecutor>[0])
    const details = await loadLeadOriginDetails(run, 1, 502)
    assert.ok(details)
    assert.equal(details.origin.kind, 'lead_form')
    assert.equal(details.origin.title, 'Formulário do Meta (orgânico)')
    assert.equal(details.origin.paid, false)

    const rows = Object.fromEntries(details.origin.rows.map(r => [r.key, r]))
    assert.equal(rows.form_name?.value, 'Lista de Espera Orgânica')
    assert.equal(rows.form?.value, '77665544')
    assert.equal(rows.leadgen?.value, '88776655')

    const formItems = details.timeline.filter(i => i.kind === 'formulario')
    assert.equal(formItems.length, 1)
    assert.equal(formItems[0].at, '2026-12-12T18:00:00.000Z')
    assert.deepEqual(formItems[0].answers, [
      { label: 'Cidade', value: 'São Paulo' },
      { label: 'Interesse', value: 'Consultoria' },
    ])

    const serialized = JSON.stringify(details)
    assert.ok(!serialized.includes(SECRET_FBCLID))
    assert.ok(!serialized.includes('_is_organic'))
  })

  test('classifica formulário orgânico pelo evento da Meta com o leadgen ID do cadastro', async () => {
    const at = new Date('2026-12-12T18:30:00Z')
    await harness.db.insert(recoveryLeads).values({
      id: 510, companyId: 1, phone: 'manual:organico', platform: 'meta_lead_ads',
      trackingSource: 'meta_organico', metaLeadgenId: '51001', createdAt: at,
    })
    await harness.db.insert(sacAuditEvents).values({
      companyId: 1, leadId: 510, type: 'lead_form_submitted', actorType: 'system', occurredAt: at,
      payload: { source: 'meta_leadgen', leadgenId: '51001', isOrganic: true, answers: [] },
    })
    await harness.db.insert(sacAuditEvents).values({
      companyId: 1, leadId: 510, type: 'lead_form_submitted', actorType: 'system', occurredAt: new Date('2026-12-12T18:45:00Z'),
      payload: { source: 'meta_leadgen', leadgenId: '51002', isOrganic: false, answers: [] },
    })

    const run = drizzleExecutor(harness.db as unknown as Parameters<typeof drizzleExecutor>[0])
    const details = await loadLeadOriginDetails(run, 1, 510)
    assert.ok(details)
    assert.equal(details.origin.kind, 'lead_form')
    assert.equal(details.origin.title, 'Formulário do Meta (orgânico)')
    assert.equal(details.origin.paid, false)
  })

  test('remove telefone fixo do form_data mesmo quando é a única resposta legada', async () => {
    const at = new Date('2026-12-12T19:00:00Z')
    await harness.db.insert(recoveryLeads).values({
      id: 505, companyId: 1, phone: 'manual:ficticio',
      platform: 'meta_lead_ads', metaLeadgenId: '50501', createdAt: at,
      formData: { telefone_fixo: '+55 (11) 3456-7890' },
    })
    await harness.db.insert(sacAuditEvents).values({
      companyId: 1, leadId: 505, type: 'lead_form_submitted', actorType: 'system', occurredAt: at,
      payload: { source: 'meta_leadgen', leadgenId: '50501' },
    })

    const run = drizzleExecutor(harness.db as unknown as Parameters<typeof drizzleExecutor>[0])
    const details = await loadLeadOriginDetails(run, 1, 505)
    assert.ok(details)
    const forms = details.timeline.filter(item => item.kind === 'formulario')
    assert.equal(forms.length, 1)
    assert.equal(forms[0].answers, undefined)
    assert.doesNotMatch(JSON.stringify(details), /telefone_fixo|3456-7890/)
  })

  test('filtra chaves de contato e telefones em valores livres no JSON do loader', async () => {
    const at = new Date('2026-12-12T20:00:00Z')
    const privateFields = {
      telefone: 'não exibir A', ' Teléfóne - Fíxo ': 'não exibir B',
      phone: 'não exibir C', ' P.H.O.N.E_NÚMBER ': 'não exibir D',
      'Whats App': 'não exibir E', celular: 'não exibir F', fone: 'não exibir G', tel: 'não exibir H',
      telefone_informado: 'não exibir I', telefone_formulario: 'não exibir J',
      'E-mail pessoal': 'não exibir K', 'CTWA-CLID': SECRET_CTWA_CLID, FBCLID: SECRET_FBCLID,
      'Contato preferido': 'Ligar para +55 (11) 98765-4321 à tarde',
      'Observação numérica': 5511987654322,
      'Observação de texto': '１１ ９８７６５\u200B‐４３２３',
      'Lista de contatos': ['Também aceito chat', 'https://wa.me/5511987654324'],
      'Outro contato': 'Enviar para pessoa@example.test',
      'Rótulo com 11 98765-4325': 'texto sem número',
    }
    for (const id of [506, 507]) {
      await harness.db.insert(recoveryLeads).values({
        id, companyId: 1, phone: `manual:teste${id}`, email: 'cadastro@example.test',
        platform: 'meta_lead_ads', createdAt: at,
        formData: { ...privateFields, Cargo: 'Coordenação' },
      })
    }
    await harness.db.insert(sacAuditEvents).values({
      companyId: 1, leadId: 507, type: 'lead_form_submitted', actorType: 'system', occurredAt: at,
      payload: {
        source: 'meta_leadgen',
        answers: [
          ...Object.entries(privateFields).map(([question, values]) => ({ question, values })),
          { name: 'Cargo', values: ['Coordenação'] },
        ],
      },
    })

    const run = drizzleExecutor(harness.db as unknown as Parameters<typeof drizzleExecutor>[0])
    for (const id of [506, 507]) {
      const details = await loadLeadOriginDetails(run, 1, id)
      assert.ok(details)
      const forms = details.timeline.filter(item => item.kind === 'formulario')
      assert.equal(forms.length, 1)
      assert.deepEqual(forms[0].answers, [{ label: 'Cargo', value: 'Coordenação' }])
      assert.doesNotMatch(JSON.stringify(details), /não exibir|98765|９８７６５|example\.test|ctwa-clid|fbclid/i)
    }
  })

  test('só serializa respostas que passam por todas as verificações de privacidade', async t => {
    const at = new Date('2026-12-12T20:30:00Z')
    const privateFields = {
      'Contato principal': '+55 (11) 98888-7777',
      'Contato secundário': '11/98888/7777',
      'Opções de contato': ['11', '98888', '7777'],
      'Referência numérica': '1a2b3c4d5e6f7',
      cpf_cnpj: 'AB12CD34EF56',
      access_token: 'fixture curta',
      'Chá.ve de acesso': 'fixture de acesso',
      'Qual seu cargo e RG?': 'fixture de identidade',
      'Código de referência': 'EAABabcdefghijklmnopqrstuvwxyz',
      'Código misto': 'Prefixo abcd_efgh-ijkl_mnopq sufixo',
      Cargo: '11/98888/7777',
      'Contato por escrito': 'Falar com pessoa@example.test',
      'Texto longo': 'a '.repeat(150) + 'b',
    }
    const publicFields = {
      'Qual seu cargo?': 'Diretora Comercial',
      'Quanto investe por mês?': 'Até R$ 10 mil',
      Faturamento: '10 a 50 mil',
      'Seis dígitos': '123456',
      'Texto no limite': 'a '.repeat(149) + 'ab',
    }
    const formData = { ...privateFields, ...publicFields }
    for (const id of [509, 511, 512]) {
      await harness.db.insert(recoveryLeads).values({
        id, companyId: 1, phone: `manual:teste${id}`, platform: 'meta_lead_ads', createdAt: at,
        formData: id === 509 ? formData : { 'Resposta do cadastro': 'Somente no cadastro' },
      })
    }
    await harness.db.insert(sacAuditEvents).values({
      companyId: 1, leadId: 511, type: 'lead_form_submitted', actorType: 'system', occurredAt: at,
      payload: { source: 'google_sheets', formData },
    })
    await harness.db.insert(sacAuditEvents).values({
      companyId: 1, leadId: 512, type: 'lead_form_submitted', actorType: 'system', occurredAt: at,
      payload: {
        source: 'meta_leadgen',
        answers: Object.entries(formData).map(([name, values]) => ({ name, values })),
      },
    })

    const run = drizzleExecutor(harness.db as unknown as Parameters<typeof drizzleExecutor>[0])
    for (const [source, id] of [['cadastro legado', 509], ['evento da planilha', 511], ['evento da Meta', 512]] as const) {
      await t.test(source, async () => {
        const details = await loadLeadOriginDetails(run, 1, id)
        assert.ok(details)
        const forms = details.timeline.filter(item => item.kind === 'formulario')
        assert.equal(forms.length, 1)
        assert.deepEqual(Object.fromEntries((forms[0].answers ?? []).map(({ label, value }) => [label, value])), publicFields)
        assert.equal(forms[0].answers?.length, Object.keys(publicFields).length)
        assert.doesNotMatch(JSON.stringify(details), /98888|AB12CD34EF56|access_token|cpf_cnpj|EAAB|example\.test/)
      })
    }
  })

  test('vincula respostas ao evento da submissão mesmo quando o formulário é o mesmo', async () => {
    const firstAt = new Date('2026-12-12T21:00:00Z')
    const nextAt = new Date('2026-12-12T21:10:00Z')
    await harness.db.insert(recoveryLeads).values({
      id: 508, companyId: 1, phone: '5511999990008', platform: 'meta_lead_ads',
      metaFormId: '50800', metaLeadgenId: '50801', metaFormName: 'Diagnóstico',
      formData: { Cargo: 'Sócia' }, createdAt: firstAt,
    })
    await harness.db.insert(sacAuditEvents).values({
      id: 601, companyId: 1, leadId: 508, type: 'lead_form_submitted', actorType: 'system', occurredAt: firstAt,
      payload: { source: 'meta_leadgen', formId: '50800', leadgenId: '50801', formName: 'Diagnóstico', answers: { Cargo: 'Sócia' } },
    })
    await harness.db.insert(sacAuditEvents).values({
      id: 602, companyId: 1, leadId: 508, type: 'lead_form_submitted', actorType: 'system', occurredAt: nextAt,
      payload: { source: 'meta_leadgen', formId: '50800', leadgenId: '50802', formName: 'Diagnóstico' },
    })

    const run = drizzleExecutor(harness.db as unknown as Parameters<typeof drizzleExecutor>[0])
    const details = await loadLeadOriginDetails(run, 1, 508)
    assert.ok(details)
    const forms = details.timeline.filter(item => item.kind === 'formulario')
    assert.deepEqual(forms.map(({ key, at, answers }) => ({ key, at, answers })), [
      { key: 'audit-602', at: nextAt.toISOString(), answers: undefined },
      { key: 'audit-601', at: firstAt.toISOString(), answers: [{ label: 'Cargo', value: 'Sócia' }] },
    ])
  })

  test('lead CTWA confirmado exibe creativeMedia e lead fantasma não exibe creativeMedia nem ctwa_clid', async () => {
    const run = drizzleExecutor(harness.db as unknown as Parameters<typeof drizzleExecutor>[0])

    let queryCount = 0
    const ctwa = await loadLeadOriginDetails(async q => {
      queryCount++
      return run(q)
    }, 1, 504)
    assert.ok(ctwa)
    assert.ok(queryCount <= 5, `consultas excederam 5: ${queryCount}`)
    assert.equal(ctwa.origin.kind, 'ctwa')
    assert.deepEqual(ctwa.origin.creativeMedia, { mediaType: 'video', thumbnailUrl: SAFE_THUMB })
    assert.ok(!JSON.stringify(ctwa).includes(SECRET_CTWA_CLID))

    const ghost = await loadLeadOriginDetails(run, 1, 503)
    assert.ok(ghost)
    assert.equal(ghost.origin.kind, 'unconfirmed_ad')
    assert.equal(ghost.origin.creativeMedia ?? null, null)
    const ghostJson = JSON.stringify(ghost)
    assert.ok(!ghostJson.includes(SECRET_CTWA_CLID))
    assert.ok(!ghostJson.includes(SAFE_THUMB))
    assert.ok(!ghostJson.includes(SAFE_IMAGE))
  })
})
