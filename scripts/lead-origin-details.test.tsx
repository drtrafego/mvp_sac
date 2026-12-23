// Bloco "ORIGEM DO LEAD" + Histórico da aba Detalhes. Sem banco e sem rede:
// regras puras e renderização estática do componente.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { fetchLeadOrigin, LeadOriginView } from '../src/components/inbox/LeadOrigin'
import {
  AD_MARK_NO_CONVERSATION_TITLE,
  COMPANY_INITIATED_TITLE,
  hasConfirmedAdEvidence,
  nextInboundMark,
  originEditReducer,
  NO_ORIGIN_TITLE,
  UNCONFIRMED_AD_TITLE,
  adEvidence,
  adsManagerUrl,
  attributionUrlText,
  buildLeadOriginSummary,
  buildLeadTimeline,
  cleanText,
  isAdTrackingSource,
  safeMetaUrl,
  sanitizeFormAnswers,
  toIso,
  type LeadOriginDetails,
  type LeadOriginInput,
  type LeadTimelineSources,
} from '../src/lib/lead-origin-details'

function input(overrides: Partial<LeadOriginInput> = {}): LeadOriginInput {
  return {
    platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: null,
    utmMedium: null, utmCampaign: null, utmContent: null, utmTerm: null, utmPlacement: null,
    adsetName: null, adName: null, metaCampaignId: null, metaAdsetId: null, metaAdId: null,
    metaFormId: null, metaLeadgenId: null, hasGoogleClickId: false, landingPage: null, referrer: null,
    createdAt: '2026-12-12T22:16:36.584Z', firstContactAt: null, firstHumanMessageAt: null, firstHumanMessageChannel: null,
    adAccountId: null, storedReferral: null, referralEvent: null, acceptedReferralAt: null,
    hasAnyMessage: true, hasInbound: true, hasOutbound: true,
    ...overrides,
  }
}

function details(i: LeadOriginInput, timeline: LeadOriginDetails['timeline'] = [], truncated = false): LeadOriginDetails {
  return { leadId: 1, origin: buildLeadOriginSummary(i), timeline, timelineTruncated: truncated }
}

function render(d: LeadOriginDetails | null, extra: { loading?: boolean; error?: string | null } = {}) {
  return renderToStaticMarkup(<LeadOriginView details={d} {...extra} />)
}

function sources(overrides: Partial<LeadTimelineSources> = {}): LeadTimelineSources {
  return {
    lead: { createdAt: '2026-12-12T10:00:00Z', firstContactAt: null, firstHumanMessageAt: null, firstHumanMessageChannel: null, originTitle: 'x' },
    auditEvents: [], activity: [], tags: [], messages: { firstInbound: null, firstOutbound: null }, conversions: [],
    ...overrides,
  }
}

const ACCEPTED = { present: true, accepted: true, sourceType: 'ad', hasClid: true, leadIsNew: true, occurredAt: '2026-12-12T22:16:36.589Z' }

// Caso real mostrado pelo Gastão em 12/12/2026 (lead 73837, AutonomIA): só
// valores não pessoais; o telefone não entra no teste.
const KATIA = input({
  trackingSource: 'meta_ads', utmMedium: 'whatsapp', adName: 'Marketing sem contratar mais gente', metaAdId: '120249560963960686',
  firstInboundAt: '2026-12-12T22:16:36.594Z', firstInboundLegacy: false,
  firstHumanMessageAt: '2026-12-12T22:16:36.594Z', firstHumanMessageChannel: 'whatsapp', adAccountId: 'act_123456789',
  referralEvent: ACCEPTED, acceptedReferralAt: ACCEPTED.occurredAt, acceptedReferralCreatedLead: true,
})

// Assinatura dos 1.040 leads copiados (empresas 292 e 3) com o anúncio do Gramado.
const FANTASMA = input({
  trackingSource: 'meta_ads', eventType: 'nina_anuncio', metaAdId: '120250239095140691', adAccountId: 'act_749281420794331',
  storedReferral: { campaignName: null, adsetName: null, adName: null, headline: 'Reserve sua mesa 🍝', body: 'Sequência italiana completa no Gramado Plazza', sourceUrl: 'https://fb.me/4XMn0ZTfl', sourceId: '120250239095140691' },
  hasAnyMessage: false, hasInbound: false, hasOutbound: false,
})

test('caso Katia: anúncio Click-to-WhatsApp com nome, id e link do Gerenciador', () => {
  assert.equal(adEvidence(KATIA).creative, true)
  const summary = buildLeadOriginSummary(KATIA)
  assert.equal(summary.confirmedAdName, KATIA.adName)
  assert.equal(summary.kind, 'ctwa')
  assert.equal(summary.paid, true)
  const ad = summary.rows.find(r => r.key === 'ad')!
  assert.equal(ad.value, 'Marketing sem contratar mais gente · ID 120249560963960686')
  assert.equal(ad.href, 'https://adsmanager.facebook.com/adsmanager/manage/ads?act=123456789&selected_ad_ids=120249560963960686')
  assert.match(ad.hint ?? '', /Título do anúncio/)
  assert.ok(summary.notes.some(n => /A Meta enviou a marca do anúncio/.test(n)))
  // Item 10 do QA: deixa claro que só há título e ID e que o resto vem na próxima etapa.
  assert.ok(summary.notes.some(n => /só temos o título e o ID do anúncio/.test(n) && /próxima etapa/.test(n)))
  const html = render(details(KATIA))
  assert.match(html, /Origem do lead/)
  assert.match(html, /Anúncio Click-to-WhatsApp \(Meta\)/)
  assert.match(html, />Pago</)
  assert.match(html, /utm_source=meta_ads · utm_medium=whatsapp/)
  assert.match(html, /href="https:\/\/adsmanager\.facebook\.com\/adsmanager\/manage\/ads\?act=123456789&amp;selected_ad_ids=120249560963960686"/)
  assert.match(html, /rel="noopener noreferrer nofollow"/)
})

test('[QA 1] lead fantasma (anúncio sem nenhuma mensagem nem clique): aviso neutro, sem Pago, sem anúncio e sem link', () => {
  const s = buildLeadOriginSummary(FANTASMA)
  assert.equal(s.kind, 'unconfirmed_ad')
  assert.equal(s.title, UNCONFIRMED_AD_TITLE)
  assert.equal(s.paid, false)
  for (const key of ['ad', 'headline', 'ad_body', 'source_url', 'campaign', 'adset']) assert.ok(!s.rows.some(r => r.key === key), key)
  assert.ok(s.rows.every(r => !r.href))
  const html = render(details(FANTASMA))
  assert.match(html, /Marca de anúncio sem conversa: origem não confirmada/)
  assert.doesNotMatch(html, />Pago</)
  assert.doesNotMatch(html, /Reserve sua mesa|Gramado|adsmanager|fb\.me|Click-to-WhatsApp/)
  // Mensagem recebida não libera o criativo copiado; clique posterior mostra só o clique.
  const talked = buildLeadOriginSummary({ ...FANTASMA, hasAnyMessage: true, hasInbound: true })
  assert.equal(talked.kind, 'ad_mark')
  assert.ok(!JSON.stringify(talked).includes('Reserve sua mesa'))
  const clicked = buildLeadOriginSummary({ ...FANTASMA, hasAnyMessage: true, referralEvent: { ...ACCEPTED, leadIsNew: false }, acceptedReferralAt: ACCEPTED.occurredAt, acceptedReferralCreatedLead: false })
  assert.equal(clicked.kind, 'ctwa')
  assert.equal(clicked.title, 'Clique em anúncio Click-to-WhatsApp (criativo não confirmado)')
  assert.equal(clicked.confirmedAdName, null)
  assert.ok(clicked.notes.some(n => /o anúncio gravado no lead é anterior ao clique/.test(n)))
  assert.ok(!/Reserve sua mesa|Gramado|120250239095140691|adsmanager/.test(JSON.stringify(clicked)))
})

test('anúncio do clique que criou o lead + referral do sync do MESMO anúncio: campanha, conjunto, título, texto e post', () => {
  const i = input({
    trackingSource: 'meta_ads', utmCampaign: '[ENG] Empresários', adsetName: 'Remarketing 30d', adName: 'Criativo depoimento', metaAdId: '120000000000000001',
    referralEvent: ACCEPTED, acceptedReferralAt: ACCEPTED.occurredAt, acceptedReferralCreatedLead: true,
    storedReferral: { campaignName: '[ENG] Empresários', adsetName: 'Remarketing 30d', adName: 'Criativo depoimento', headline: 'Fale com a gente', body: 'Texto do anúncio', sourceUrl: 'https://www.instagram.com/reel/AbC123xyz/?igsh=SEGREDO#frag', sourceId: '120000000000000001' },
  })
  const s = buildLeadOriginSummary(i)
  assert.equal(s.kind, 'ctwa')
  const byKey = Object.fromEntries(s.rows.map(r => [r.key, r]))
  assert.equal(byKey.campaign.value, '[ENG] Empresários')
  assert.equal(byKey.adset.value, 'Remarketing 30d')
  assert.equal(byKey.ad.value, 'Criativo depoimento · ID 120000000000000001')
  assert.equal(byKey.ad.href, undefined, 'sem conta de anúncios cadastrada não monta link do Gerenciador')
  assert.equal(byKey.headline.value, 'Fale com a gente')
  assert.equal(byKey.source_url.href, 'https://www.instagram.com/reel/AbC123xyz/')
  assert.ok(!JSON.stringify(s).includes('SEGREDO'))
  assert.equal(s.confirmedAdName, 'Criativo depoimento')
  // Sem clique desta empresa, o sync sozinho não mostra criativo.
  const noClick = buildLeadOriginSummary({ ...i, referralEvent: null, acceptedReferralAt: null, acceptedReferralCreatedLead: false })
  assert.equal(noClick.kind, 'ad_mark')
  assert.ok(!noClick.rows.some(r => ['campaign', 'ad', 'headline', 'source_url'].includes(r.key)))
})

test('Detalhes mostra o nome resolvido pela Meta e mantém o título do clique em sua própria linha', () => {
  const headline = 'Anúncio no Status'
  const adName = 'IMG A time 11/12'
  const storedReferral = {
    campaignName: null, adsetName: null, adName, headline, body: null, sourceUrl: null,
    sourceId: KATIA.metaAdId, resolvedAt: '2026-12-13T10:00:00Z',
  }
  const lead = { ...KATIA, adName: headline, storedReferral }
  const result = details(lead)
  const origin = result.origin
  const ad = origin.rows.find(row => row.key === 'ad')
  assert.equal(origin.confirmedAdName, adName)
  assert.equal(ad?.value, `${adName} · ID ${KATIA.metaAdId}`)
  assert.equal(ad?.hint, undefined)
  assert.doesNotMatch(origin.notes.join(' '), /só temos o título/)
  assert.deepEqual(origin.rows.find(row => row.key === 'headline'), { key: 'headline', label: 'Título do anúncio', value: headline })
  const html = render(result)
  assert.match(html, /IMG A time 11\/12/)
  assert.match(html, /Título do anúncio/)
  assert.match(html, /Anúncio no Status/)
  assert.doesNotMatch(html, /Título do anúncio enviado pela Meta/)

  for (const referral of [null, { ...storedReferral, resolvedAt: null }, { ...storedReferral, sourceId: '120000000000000009' }]) {
    const fallback = buildLeadOriginSummary({ ...lead, storedReferral: referral })
    assert.equal(fallback.rows.find(row => row.key === 'ad')?.value, `${headline} · ID ${KATIA.metaAdId}`)
  }
})

test('formulário do Meta (Lead Ads) tem prioridade e mostra formulário e leadgen', () => {
  const s = buildLeadOriginSummary(input({ trackingSource: 'meta_ads', metaFormId: '998877', metaLeadgenId: '55443322', utmCampaign: 'Captação', hasAnyMessage: false }))
  assert.equal(s.kind, 'lead_form')
  const keys = s.rows.map(r => r.key)
  assert.ok(keys.includes('form') && keys.includes('leadgen') && keys.includes('campaign'))
})

test('contato direto mostra "Sem marca de origem (entrou direto)"', () => {
  for (const trackingSource of [null, 'whatsapp_direto', 'agente_ia', 'whatsapp']) {
    const s = buildLeadOriginSummary(input({ trackingSource }))
    assert.equal(s.kind, 'direct', String(trackingSource))
    assert.equal(s.title, NO_ORIGIN_TITLE)
    assert.equal(s.paid, false)
  }
  const html = render(details(input({ trackingSource: 'whatsapp_direto' })))
  assert.match(html, /Sem marca de origem \(entrou direto\)/)
  assert.doesNotMatch(html, /Anúncio \/ criativo/)
  assert.doesNotMatch(html, /:<\/span><\/div>/)
})

test('[QA 2] só a empresa/bot mandou mensagem: "Contato iniciado pela empresa/bot", não "entrou direto"', () => {
  const s = buildLeadOriginSummary(input({ trackingSource: 'agente_ia', hasInbound: false, hasOutbound: true }))
  assert.equal(s.kind, 'company_initiated')
  assert.equal(s.title, COMPANY_INITIATED_TITLE)
  assert.ok(!s.notes.some(n => /Nenhum anúncio, formulário/.test(n)))
  assert.ok(s.notes.some(n => /ainda não respondeu/.test(n)))
})

test('[QA 3] Instagram só quando a conversa é no Instagram; utm ig em quiz/Kiwify/WhatsApp não vira Instagram', () => {
  assert.equal(buildLeadOriginSummary(input({ platform: 'instagram', channel: 'instagram', trackingSource: 'instagram_direct' })).kind, 'instagram')
  assert.equal(buildLeadOriginSummary(input({ platform: 'quiz', channel: 'whatsapp', trackingSource: 'ig' })).kind, 'landing_page')
  assert.equal(buildLeadOriginSummary(input({ platform: 'kiwify', channel: 'whatsapp', trackingSource: 'ig' })).kind, 'checkout')
  const wa = buildLeadOriginSummary(input({ platform: 'sac', channel: 'whatsapp', trackingSource: 'instagram' }))
  assert.equal(wa.kind, 'other')
  assert.match(wa.title, /Origem registrada: instagram \(conversa no WhatsApp\)/)
  assert.ok(wa.notes.some(n => /conversa não é no Instagram/.test(n)))
  const unattributed = buildLeadOriginSummary(input({ platform: 'instagram', channel: 'instagram', trackingSource: 'meta_messaging_unattributed' }))
  assert.equal(unattributed.title, 'Instagram sem marca de anúncio')
  const ad = buildLeadOriginSummary(input({ platform: 'instagram', channel: 'instagram', trackingSource: 'instagram_ad', adName: 'Reel depoimento', metaAdId: '120000000000000009' }))
  assert.equal(buildLeadOriginSummary(input({ platform: 'instagram', channel: 'instagram', trackingSource: 'instagram_ad' })).paid, false, 'sem anúncio gravado não confirma')
  assert.equal(ad.kind, 'ad_mark', 'anúncio do Instagram sem clique registrado pelo webhook não confirma criativo')
  assert.equal(ad.paid, false)
})

test('[QA 3 menor] meta_ads + utm_medium=whatsapp sem anúncio gravado nem clique não afirma anúncio', () => {
  const s = buildLeadOriginSummary(input({ trackingSource: 'meta_ads', utmMedium: 'whatsapp' }))
  assert.equal(s.kind, 'ad_mark')
  assert.equal(s.paid, false)
  assert.ok(!s.rows.some(r => r.key === 'ad'))
})

test('[Codex] lead de mineração que depois clicou em anúncio mantém a origem gravada', () => {
  const s = buildLeadOriginSummary(input({ trackingSource: 'mineracao_prospeccao', referralEvent: { ...ACCEPTED, leadIsNew: false }, acceptedReferralAt: '2026-12-13T10:00:00Z' }))
  assert.equal(s.kind, 'mineracao')
  assert.equal(s.paid, false)
  assert.ok(s.notes.some(n => /Origem gravada mantida/.test(n)))
  const tl = buildLeadTimeline(sources({ auditEvents: [{ id: 1, type: 'whatsapp_inbound_referral_check', actorType: 'system', actorName: 'Webhook', payload: { accepted: true, present: true }, occurredAt: '2026-12-13T10:00:00Z' }] }))
  assert.ok(tl.items.some(i => i.title === 'Clique em anúncio Click-to-WhatsApp registrado'))
})

test('[R3 item 6] landing page e referrer mostram só o host, em texto, nunca link', () => {
  const lp = buildLeadOriginSummary(input({ platform: 'quiz', trackingSource: 'direto', landingPage: 'https://evil.example/convite/TOKEN-NO-CAMINHO?token=abc&fbclid=X#t', referrer: 'https://user:pw@l.instagram.com/x/SEGREDO?u=x' }))
  assert.equal(lp.kind, 'landing_page')
  const landing = lp.rows.find(r => r.key === 'landing')!
  assert.equal(landing.value, 'evil.example')
  assert.equal(landing.href, undefined)
  assert.equal(lp.rows.find(r => r.key === 'referrer'), undefined, 'URL com usuário e senha é descartada')
  assert.ok(!JSON.stringify(lp).includes('TOKEN-NO-CAMINHO'))
  assert.equal(attributionUrlText('/lp/obrigado/TOKEN?utm_source=ig'), 'próprio site (caminho relativo)')
  assert.equal(attributionUrlText('javascript:alert(1)'), null)
  const html = render(details(input({ platform: 'quiz', landingPage: 'https://evil.example/phish?token=abc' })))
  assert.doesNotMatch(html, /href="https:\/\/evil/)
  assert.doesNotMatch(html, /token=abc/)
  const g = buildLeadOriginSummary(input({ hasGoogleClickId: true, googleClickIdTypes: ['gbraid'] }))
  assert.equal(g.kind, 'google_ads')
  assert.equal(g.paid, false, '[qa O1] gclid é parâmetro de link: sem selo Pago')
  assert.equal(g.rows.find(r => r.key === 'gclid')?.value, 'gbraid recebido (valor não exibido)')
  })

test('[QA 8] caracteres bidi e de largura zero são removidos', () => {
  assert.equal(cleanText('Anúncio‮evil‬​ ok⁦x⁩﻿'), 'Anúncio evil ok x')
  const s = buildLeadOriginSummary(input({ trackingSource: 'meta_ads', adName: 'abc‮gpj.exe', metaAdId: '123' }))
  assert.ok(!/[‪-‮​-‏⁦-⁩]/.test(JSON.stringify(s)))
})

test('payload hostil: nome de anúncio, UTM e URLs com HTML/JS são texto e não viram link', () => {
  const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>'
  const i = input({
    trackingSource: 'meta_ads', utmMedium: 'whatsapp', adName: evil, utmCampaign: `"><svg onload=alert(3)>`, utmContent: 'javascript:alert(4)',
    metaAdId: '123456789"><script>', adAccountId: 'act_1;alert(5)', referrer: evil,
    storedReferral: { campaignName: null, adsetName: null, adName: null, headline: evil, body: evil, sourceUrl: 'javascript:alert(7)', sourceId: 'abc' },
  })
  const html = render(details(i, buildLeadTimeline(sources({
    auditEvents: [{ id: 1, type: evil, actorType: 'human', actorName: evil, payload: {}, occurredAt: '2026-12-12T11:00:00Z' }],
    activity: [{ id: 2, action: 'update_stage', agentName: evil, details: { newStage: evil }, createdAt: '2026-12-12T12:00:00Z' }],
    tags: [{ id: 3, tag: evil, createdBy: null, createdAt: '2026-12-12T13:00:00Z' }],
    messages: { firstInbound: { at: '2026-12-12T10:00:01Z', type: evil }, firstOutbound: null },
  })).items))
  assert.doesNotMatch(html, /<script/i)
  assert.doesNotMatch(html, /<img src=x/i)
  assert.doesNotMatch(html, /<svg onload/i)
  assert.doesNotMatch(html, /href="javascript:/i)
  assert.doesNotMatch(html, /act=1;/)
  assert.match(html, /&lt;script&gt;/)
  assert.doesNotMatch(html, /selected_ad_ids/)
})

test('[QA 8 / Codex] histórico não traz o texto da primeira mensagem, só tipo e horário', () => {
  const { items } = buildLeadTimeline(sources({
    lead: { createdAt: '2026-12-12T10:00:00Z', firstContactAt: null, firstHumanMessageAt: '2026-12-12T10:00:01Z', firstHumanMessageChannel: 'whatsapp', originTitle: 'x' },
    messages: { firstInbound: { at: '2026-12-12T10:00:01Z', type: 'text' }, firstOutbound: null },
  }))
  const first = items.find(i => i.key === 'first-human')!
  assert.equal(first.detail, 'Tipo: texto')
  // A entrada do histórico não tem campo para texto: o tipo não aceita conteúdo.
  const srcType: LeadTimelineSources['messages']['firstInbound'] = { at: null, type: null }
  assert.ok(!('text' in (srcType as object)))
})

test('links: só https de domínio do Meta; Gerenciador só com ids numéricos', () => {
  assert.equal(safeMetaUrl('https://www.instagram.com/p/AbCdE1/?igsh=1'), 'https://www.instagram.com/p/AbCdE1/')
  assert.equal(safeMetaUrl('https://instagram.com/reels/AbCdE1'), 'https://www.instagram.com/reel/AbCdE1/')
  assert.equal(safeMetaUrl('https://m.facebook.com/minhapagina/videos/123456789/?t=1'), 'https://www.facebook.com/minhapagina/videos/123456789/')
  assert.equal(safeMetaUrl('https://www.facebook.com/reel/987654321'), 'https://www.facebook.com/reel/987654321/')
  // Formatos desconhecidos, encurtadores e token no caminho não viram link.
  assert.equal(safeMetaUrl('https://fb.me/x'), null)
  assert.equal(safeMetaUrl('https://www.facebook.com/convite/TOKEN123'), null)
  assert.equal(safeMetaUrl('https://www.facebook.com/ads/x'), null)
  assert.equal(safeMetaUrl('http://www.instagram.com/p/AbCdE1/'), null)
  assert.equal(safeMetaUrl('https://fb.me.evil.com/x'), null)
  assert.equal(safeMetaUrl('https://user:pw@facebook.com/a/posts/123456?access_token=ficticio&utm_source=fb#fragmento'), 'https://www.facebook.com/a/posts/123456/?utm_source=fb')
  assert.equal(safeMetaUrl('https://wa.me/5511999999999'), null)
  assert.equal(safeMetaUrl('javascript:alert(1)'), null)
  assert.equal(adsManagerUrl('act_42', '120249560963960686'), 'https://adsmanager.facebook.com/adsmanager/manage/ads?act=42&selected_ad_ids=120249560963960686')
  assert.equal(adsManagerUrl(null, '120249560963960686'), null)
  assert.equal(adsManagerUrl('act_42', '12a'), null)
  assert.equal(isAdTrackingSource('meta_ads'), true)
  assert.equal(isAdTrackingSource('whatsapp_direto'), false)
})

test('datas do Postgres (com e sem fuso) viram ISO UTC', () => {
  assert.equal(toIso('2026-12-12 22:16:36.584023'), '2026-12-12T22:16:36.584Z')
  assert.equal(toIso('2026-12-12 22:16:36.594443+00'), '2026-12-12T22:16:36.594Z')
  assert.equal(toIso('2026-12-12T19:16:36-03:00'), '2026-12-12T22:16:36.000Z')
  assert.equal(toIso(new Date('2026-12-12T22:16:36Z')), '2026-12-12T22:16:36.000Z')
  assert.equal(toIso('lixo'), null)
  assert.equal(toIso(null), null)
})

test('linha do tempo: ordena do mais recente, traduz etapas e eventos, ignora sem data', () => {
  const { items, truncated } = buildLeadTimeline(sources({
    lead: { createdAt: '2026-12-12T22:16:36.584Z', firstContactAt: null, firstHumanMessageAt: '2026-12-12T22:16:36.594Z', firstHumanMessageChannel: 'whatsapp', originTitle: 'Anúncio Click-to-WhatsApp (Meta)' },
    auditEvents: [
      { id: 10, type: 'whatsapp_inbound_referral_check', actorType: 'system', actorName: 'Webhook WhatsApp', payload: { accepted: true, present: true }, occurredAt: '2026-12-12T22:16:36.589Z' },
      { id: 11, type: 'pause_bot', actorType: 'human', actorName: 'Ana', payload: {}, occurredAt: null },
    ],
    activity: [{ id: 5, action: 'update_stage', agentName: 'Administrador', details: { newStage: 'qualificado' }, createdAt: '2026-12-13T10:00:00Z' }],
    tags: [{ id: 7, tag: 'quente', createdBy: 'Ana', createdAt: '2026-12-13T09:00:00Z' }],
    messages: { firstInbound: { at: '2026-12-12T22:16:36.600Z', type: 'text' }, firstOutbound: { at: '2026-12-12T22:16:50Z', sentBy: 'bot' } },
    conversions: [{ id: 1, target: 'meta', eventName: 'Lead', status: 'sent', at: '2026-12-13T11:00:00Z' }],
  }))
  assert.equal(truncated, false)
  assert.deepEqual(items.map(i => i.title), [
    'Conversão Lead para a Meta: sent',
    'Etapa alterada para Qualificado (por Administrador)',
    'Tag "quente" adicionada (por Ana)',
    'Primeira resposta do bot',
    'Primeira mensagem do contato (whatsapp)',
    'Clique em anúncio Click-to-WhatsApp registrado',
    'Entrada no SAC',
  ])
})

test('pergunta/resposta real de formulário (Meta Lead Ads/Planilha, chave com "_" em vez de espaço) não é confundida com token/segredo', () => {
  const answers = sanitizeFormAnswers({
    _platform: 'ig', _is_organic: 'false', _sheet_name: '[ESPECIAL DEZEMBRO]',
    quando_pretende_tomar_uma_decisão: 'nos_próximos_3_meses',
    o_que_você_gostaria_de_entender_primeiro: 'valores_e_condições_',
    você_procura_um_imóvel_na_planta_ou_pronto: 'na_planta',
    quanto_você_teria_disponível_para_a_entrada: 'mais_de_r$_100_mil__',
  })
  assert.deepEqual(answers.map(a => a.label).sort(), [
    'o_que_você_gostaria_de_entender_primeiro',
    'quando_pretende_tomar_uma_decisão',
    'quanto_você_teria_disponível_para_a_entrada',
    'você_procura_um_imóvel_na_planta_ou_pronto',
  ].sort(), '_platform/_is_organic/_sheet_name continuam de fora (prefixo "_"); as 4 perguntas reais aparecem')
})

test('token/segredo real (sem separador, 20+ caracteres) continua bloqueado', () => {
  const answers = sanitizeFormAnswers({ observacao: 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6' })
  assert.deepEqual(answers, [])
})

test('[achado do qa] token tipo nanoid colado por engano (poucos dígitos, "_"/"-" fazem parte do próprio token) continua bloqueado mesmo com separador', () => {
  assert.deepEqual(sanitizeFormAnswers({ observacao: 'V1StGXR8_Z5jdHi6B-myT' }), [])
  assert.deepEqual(sanitizeFormAnswers({ observacao: 'AbCdEfGh-IjKlMnOp_QrStUv' }), [])
})

test('nome próprio (maiúscula só na 1ª letra) junto por "_" não é confundido com token', () => {
  assert.deepEqual(sanitizeFormAnswers({ observacao: 'Joao_Da_Silva' }), [{ label: 'observacao', value: 'Joao_Da_Silva' }])
})

test('[achado do qa, 2ª rodada] chave de licença/ativação (grupos tudo em maiúscula, sem minúscula nenhuma) continua bloqueada', () => {
  assert.deepEqual(sanitizeFormAnswers({ observacao: 'QRXTZMBKP-LMNPQRSTU-WXYZABCDE-FGHJKLMNP' }), [])
})

test('mesma chave de licença em minúscula (sem maiúscula nenhuma, mas também sem vogal) continua bloqueada', () => {
  assert.deepEqual(sanitizeFormAnswers({ observacao: 'qrxtzmbkp-lmnpqrstu-wxyzabcde-fghjklmnp' }), [])
})

test('[achado do qa, 4ª rodada] token em grupos de 1-2 caracteres sem vogal (estilo fingerprint/MAC) continua bloqueado', () => {
  assert.deepEqual(sanitizeFormAnswers({ observacao: 'xk-qm-rt-vn-lp-bz-jf-hd' }), [])
  assert.deepEqual(sanitizeFormAnswers({ observacao: 'x-k-q-m-r-t-v-n-l-p-b-z-j-f-h-d-w-g' }), [])
})

test('endereço com abreviação real sem vogal ("nr", "qto", "pq") em meio a texto humano não é bloqueado por engano', () => {
  assert.deepEqual(sanitizeFormAnswers({ observacao: 'apto_nr_12_qto_3_pq_central' }), [
    { label: 'observacao', value: 'apto_nr_12_qto_3_pq_central' },
  ])
})

test('[QA 6] "Bot retomado" gravado na auditoria e no activity log aparece uma vez só', () => {
  const { items } = buildLeadTimeline(sources({
    auditEvents: [{ id: 1, type: 'resume_bot', actorType: 'human', actorName: 'Renato', payload: {}, occurredAt: '2026-12-12T12:00:00.100Z' }],
    activity: [
      { id: 2, action: 'resume_bot', agentName: 'Renato (missão Nara)', details: {}, createdAt: '2026-12-12T12:00:00.100Z' },
      { id: 3, action: 'resume_bot', agentName: 'Renato', details: {}, createdAt: '2026-12-12T15:00:00Z' },
    ],
  }))
  assert.equal(items.filter(i => i.title.startsWith('Bot retomado')).length, 2, 'só a duplicata do mesmo instante cai')
})

test('[QA 9] tipos desconhecidos aparecem em português, sem rótulo cru solto', () => {
  const { items } = buildLeadTimeline(sources({
    auditEvents: [{ id: 1, type: 'mass_dispatch_exception_authorized', actorType: 'human', actorName: 'Ana', payload: {}, occurredAt: '2026-12-12T12:00:00Z' }, { id: 2, type: 'tipo_novo_x', actorType: 'system', actorName: null, payload: {}, occurredAt: '2026-12-12T12:01:00Z' }],
    activity: [{ id: 3, action: 'delete_lead', agentName: 'Administrador', details: {}, createdAt: '2026-12-12T12:02:00Z' }],
  }))
  const titles = items.map(i => i.title)
  assert.ok(titles.includes('Disparo em massa autorizado por exceção (por Ana)'))
  assert.ok(titles.includes('Evento do sistema (tipo_novo_x)'))
  assert.ok(titles.includes('Pedido de exclusão do lead (por Administrador)'))
})

test('[Codex] corte em alguma fonte é avisado na tela', () => {
  const { truncated } = buildLeadTimeline(sources({ sourceTruncated: true }))
  assert.equal(truncated, true)
  const html = render(details(input(), [{ key: 'a', at: '2026-12-12T10:00:00Z', kind: 'entrada', title: 'Entrada no SAC' }], true))
  assert.match(html, /data-testid="lead-timeline-truncated"/)
  assert.match(html, /\(1\+ evento\)/)
})

test('histórico recolhido por padrão, para não empurrar os controles da aba', () => {
  const html = render(details(KATIA, [{ key: 'a', at: '2026-12-12T10:00:00Z', kind: 'entrada', title: 'Entrada no SAC' }]))
  assert.match(html, /<details[^>]*data-testid="lead-history"/)
  assert.doesNotMatch(html, /<details[^>]*open/)
})

test('estados de carregamento e erro não mostram bloco vazio', () => {
  assert.match(render(null, { loading: true }), /Carregando origem/)
  const err = render(null, { error: 'Lead não encontrado' })
  assert.match(err, /role="alert"/)
  assert.doesNotMatch(err, /Histórico/)
  assert.match(render(details(input())), /Nenhum evento registrado/)
})

const PURE_FANTASMA_REAL = input({ trackingSource: 'meta_ads', eventType: 'reserva_confirmada', platform: 'hermes', hasAnyMessage: false, hasInbound: false, hasOutbound: false })

test('[R3 item 1] editar a origem: Detalhes só rebusca depois do PATCH gravar; erro volta o valor', () => {
  let st = { value: 'whatsapp_direto' as string | null, previous: null as string | null, saving: false, refreshKey: 0 }
  st = originEditReducer(st, { type: 'start', next: 'meta_ads' })
  assert.equal(st.value, 'meta_ads', 'o seletor e o selo mostram o novo valor na hora')
  assert.equal(st.refreshKey, 0, 'mas o bloco Detalhes ainda não rebusca')
  st = originEditReducer(st, { type: 'saved' })
  assert.equal(st.refreshKey, 1, 'rebusca só depois do res.ok')
  st = originEditReducer(st, { type: 'start', next: 'indicacao' })
  st = originEditReducer(st, { type: 'failed' })
  assert.equal(st.value, 'meta_ads')
  assert.equal(st.refreshKey, 1, 'falha não rebusca')
})

test('[R3 item 2] aviso forte só na assinatura dos fantasmas; lead real sem conversa recebe texto neutro', () => {
  const real = buildLeadOriginSummary(PURE_FANTASMA_REAL)
  assert.equal(real.kind, 'ad_mark')
  assert.equal(real.title, AD_MARK_NO_CONVERSATION_TITLE)
  assert.equal(real.paid, false)
  assert.ok(real.rows.every(r => !r.href))
  assert.ok(real.notes.some(n => /A conversa deste lead não está no SAC; a origem vem do cadastro \(utm_source=meta_ads\), sem anúncio identificado/.test(n)))
  assert.ok(!real.notes.some(n => /Não use como origem|sincronização antiga/.test(n)))
  assert.equal(buildLeadOriginSummary(FANTASMA).title, UNCONFIRMED_AD_TITLE)
})

test('[R3 item 3] UTM paga: lista exata, sem prefixo, declarada e sem Pago; checkout continua checkout', () => {
  const k = buildLeadOriginSummary(input({ platform: 'kiwify', trackingSource: 'facebook', utmMedium: 'cpc' }))
  assert.equal(k.kind, 'checkout')
  assert.equal(k.title, 'Checkout Kiwify · UTM indica anúncio do Meta (declarado)')
  assert.equal(k.paid, false)
  assert.ok(k.notes.some(n => /podem ser editados/.test(n)))
  assert.equal(buildLeadOriginSummary(input({ platform: 'kiwify', trackingSource: 'igrejaperfil', utmMedium: 'cpc' })).title, 'Checkout Kiwify')
  assert.equal(buildLeadOriginSummary(input({ platform: 'kiwify', trackingSource: 'meta', utmMedium: 'social' })).title, 'Checkout Kiwify')
  assert.equal(buildLeadOriginSummary(input({ platform: 'kiwify', trackingSource: 'meta', utmMedium: 'paid_social' })).paid, false)
  const wa = buildLeadOriginSummary(input({ trackingSource: 'meta', utmMedium: 'social' }))
  assert.equal(wa.kind, 'other')
  assert.equal(wa.paid, false)
  const declared = buildLeadOriginSummary(input({ trackingSource: 'facebook', utmMedium: 'cpc' }))
  assert.equal(declared.kind, 'declared_ad')
  assert.equal(declared.title, 'UTM indica anúncio do Meta (declarado)')
  assert.equal(declared.paid, false)
  const google = buildLeadOriginSummary(input({ platform: 'quiz', trackingSource: 'google', utmMedium: 'cpc' }))
  assert.equal(google.kind, 'landing_page')
  assert.equal(google.title, 'Landing page / site · UTM indica anúncio do Google (declarado)')
  assert.equal(google.paid, false)
  assert.equal(buildLeadOriginSummary(input({ trackingSource: 'google' })).kind, 'other')
  assert.equal(buildLeadOriginSummary(input({ trackingSource: 'google_ads' })).paid, false)
})

test('[R3 item 4] origem explícita fica no título e o anúncio confirmado aparece em linhas próprias', () => {
  const lp = buildLeadOriginSummary({ ...KATIA, landingPage: 'https://site.example/lp' })
  assert.equal(lp.kind, 'landing_page')
  assert.equal(lp.title, 'Landing page / site · anúncio do Meta confirmado')
  assert.equal(buildLeadOriginSummary({ ...KATIA, landingPage: 'https://site.example/lp', acceptedReferralCreatedLead: false }).title, 'Landing page / site · clique em anúncio do Meta registrado')
  const ad = lp.rows.find(r => r.key === 'ad')!
  assert.ok(ad.href?.includes('selected_ad_ids=120249560963960686'))
  const mining = { ...KATIA, trackingSource: 'mineracao_prospeccao', landingPage: 'https://site.example/lp' }
  const m = buildLeadOriginSummary({ ...mining, acceptedReferralInTimeline: true })
  assert.equal(m.kind, 'mineracao', 'mineração vence a landing page')
  assert.ok(m.rows.some(r => r.key === 'ad'))
  assert.ok(m.notes.some(n => /mostrado nas linhas acima; o clique aparece no histórico/.test(n)))
  const cut = buildLeadOriginSummary({ ...mining, acceptedReferralInTimeline: false })
  assert.ok(!cut.notes.some(n => /aparece no histórico/.test(n)))
  assert.ok(cut.notes.some(n => /ficou fora dos eventos mostrados no histórico/.test(n)))
})

test('[R3 item 5 / F1.1 item 1] evidência de criativo pela via do clique que criou o lead', () => {
  assert.equal(hasConfirmedAdEvidence({ acceptedReferral: true, acceptedReferralCreatedLead: true, adIdentity: true }), true)
  assert.equal(hasConfirmedAdEvidence({ acceptedReferral: true, acceptedReferralCreatedLead: false, adIdentity: true }), false, 'clique posterior não libera criativo antigo')
  assert.equal(hasConfirmedAdEvidence({ acceptedReferral: false, acceptedReferralCreatedLead: false, adIdentity: true }), false, 'mensagem recebida não basta')
  assert.equal(hasConfirmedAdEvidence({ acceptedReferral: true, acceptedReferralCreatedLead: true, adIdentity: false }), false)
  const copied = { ...FANTASMA, hasAnyMessage: true, hasInbound: false, hasOutbound: false, referralEvent: { ...ACCEPTED, accepted: false, present: true } }
  const s = buildLeadOriginSummary(copied)
  assert.equal(s.kind, 'ad_mark')
  assert.equal(s.paid, false)
  assert.ok(!s.rows.some(r => r.key === 'ad' || r.key === 'headline' || r.href))
  // Criativo copiado + mensagem recebida (era confirmado na v3): agora não.
  const copiedTalked = buildLeadOriginSummary({ ...FANTASMA, hasAnyMessage: true, hasInbound: true, eventType: 'atendimento', adName: 'Reserve sua mesa' })
  assert.equal(copiedTalked.kind, 'ad_mark')
  assert.equal(copiedTalked.confirmedAdName, null)
  assert.ok(copiedTalked.notes.some(n => /criativo não é mostrado/.test(n)))
  // Só o clique (sem título/ID): mostra o clique, sem criativo.
  const onlyClick = buildLeadOriginSummary(input({ trackingSource: 'whatsapp_direto', referralEvent: { ...ACCEPTED, leadIsNew: false }, acceptedReferralAt: ACCEPTED.occurredAt }))
  assert.equal(onlyClick.kind, 'ctwa')
  assert.ok(onlyClick.notes.some(n => /a Meta não mandou o título nem o ID do anúncio/.test(n)))
})

test('[F1.1 item 1] anúncio gravado só amarra o criativo quando a conversa começou junto com o cadastro', () => {
  const gramado = input({
    trackingSource: 'meta_ads', eventType: 'nina_anuncio', adName: 'Reserve sua mesa', metaAdId: '120250239095140691', createdAt: '2026-11-20T22:32:31Z', firstInboundAt: '2026-11-20T22:32:50Z',
    storedReferral: { campaignName: null, adsetName: null, adName: null, headline: 'Reserve sua mesa', body: 'Gramado', sourceUrl: null, sourceId: '120250239095140691' },
  })
  const own = buildLeadOriginSummary(gramado)
  assert.equal(own.kind, 'ctwa')
  assert.equal(own.confirmedAdName, 'Reserve sua mesa')
  // Mesma cópia, mas a primeira mensagem chegou dias depois do cadastro: não amarra.
  const late = buildLeadOriginSummary({ ...gramado, firstInboundAt: '2026-11-23T10:00:00Z' })
  assert.equal(late.kind, 'ad_mark')
  assert.equal(late.confirmedAdName, null)
  // Referral de OUTRO anúncio que o gravado no lead: não amarra.
  assert.equal(buildLeadOriginSummary({ ...gramado, storedReferral: { ...gramado.storedReferral!, sourceId: '999' } }).confirmedAdName, null)
  // No Instagram, a conversa na criação também confirma o anúncio das colunas.
  const ig = buildLeadOriginSummary(input({ platform: 'instagram', channel: 'instagram', trackingSource: 'instagram_ad', adName: 'Reel depoimento', metaAdId: '120000000000000009', createdAt: '2026-12-01T10:00:00Z', firstInboundAt: '2026-12-01T10:00:02Z' }))
  assert.equal(ig.kind, 'instagram_ad')
  assert.equal(ig.paid, true)
  assert.equal(ig.confirmedAdName, 'Reel depoimento')
})

test('[F1.1 item 4] facebook/cpc sem conversa sai como UTM declarada, não "marca no cadastro"', () => {
  const s = buildLeadOriginSummary(input({ trackingSource: 'facebook', utmMedium: 'cpc', hasAnyMessage: false, hasInbound: false, hasOutbound: false }))
  assert.equal(s.kind, 'declared_ad')
  assert.equal(s.title, 'UTM indica anúncio do Meta (declarado)')
})

test('[F1.1 item 3 / qa O1] gclid do quiz: só presença, sem valor e sem Pago; LP continua LP', () => {
  const s = buildLeadOriginSummary(input({ platform: 'quiz', trackingSource: 'google_ads', hasGoogleClickId: true, googleClickIdTypes: ['gclid', 'wbraid'] }))
  assert.equal(s.kind, 'landing_page')
  assert.equal(s.title, 'Landing page / site · gclid, wbraid recebido (Google Ads declarado)')
  assert.equal(s.paid, false)
  assert.equal(s.rows.find(r => r.key === 'gclid')?.value, 'gclid, wbraid recebido (valor não exibido)')
})

test('[qa O2] "link encurtado" só para encurtador real', () => {
  const base = { ...KATIA, storedReferral: { campaignName: null, adsetName: null, adName: null, headline: null, body: null, sourceUrl: 'https://fb.me/abc', sourceId: '120249560963960686' } }
  assert.equal(buildLeadOriginSummary(base).rows.find(r => r.key === 'source_url')?.label, 'Post do anúncio (link encurtado, só o domínio)')
  const other = { ...base, storedReferral: { ...base.storedReferral, sourceUrl: 'https://www.facebook.com/convite/TOKEN' } }
  const row = buildLeadOriginSummary(other).rows.find(r => r.key === 'source_url')!
  assert.equal(row.label, 'Post do anúncio (só o domínio)')
  assert.equal(row.value, 'www.facebook.com')
})

test('[qa O3] rebusca mostra indicador sem apagar o bloco', () => {
  const html = renderToStaticMarkup(<LeadOriginView details={details(KATIA)} loading />)
  assert.match(html, /data-testid="lead-origin-refreshing"/)
  assert.match(html, /Marketing sem contratar mais gente/)
  assert.doesNotMatch(render(details(KATIA)), /lead-origin-refreshing/)
})

test('[R3 item 7] primeiro envio sem mensagem do contato antes não é "resposta"', () => {
  const started = buildLeadTimeline(sources({ messages: { firstInbound: null, firstOutbound: { at: '2026-12-12T10:00:00Z', sentBy: 'bot' } } }))
  assert.equal(started.items.find(i => i.key === 'first-outbound')!.title, 'Primeira mensagem enviada (iniciada pela empresa, bot)')
  const before = buildLeadTimeline(sources({ messages: { firstInbound: { at: '2026-12-12T11:00:00Z', type: 'text' }, firstOutbound: { at: '2026-12-12T10:00:00Z', sentBy: 'human' } } }))
  assert.equal(before.items.find(i => i.key === 'first-outbound')!.title, 'Primeira mensagem enviada (iniciada pela empresa, atendente)')
  const reply = buildLeadTimeline(sources({ messages: { firstInbound: { at: '2026-12-12T09:00:00Z', type: 'text' }, firstOutbound: { at: '2026-12-12T10:00:00Z', sentBy: 'bot' } } }))
  assert.equal(reply.items.find(i => i.key === 'first-outbound')!.title, 'Primeira resposta do bot')
})

test('[F1.1 coordenação] busca da origem nunca derruba o chat: erro HTTP ou de rede vira erro silencioso', async () => {
  const valid = details(KATIA)
  const ok = await fetchLeadOrigin(7, (async () => new Response(JSON.stringify({ details: valid }), { status: 200 })) as typeof fetch)
  assert.equal(ok.error, null)
  assert.equal(ok.details?.origin.title, valid.origin.title)
  // [F1.2 item 1] 200 fora do contrato (proxy/CDN): vira erro, sem lançar.
  for (const bad of [{}, { details: {} }, { details: 'x' }, { details: { origin: 'x', timeline: [] } }, { details: { origin: { kind: 'ctwa', title: 't', paid: true, rows: 'x', notes: [] }, timeline: [] } }, { details: { ...valid, timeline: [{ at: 1 }] } }]) {
    const res = await fetchLeadOrigin(7, (async () => new Response(JSON.stringify(bad), { status: 200 })) as typeof fetch)
    assert.equal(res.details, null, JSON.stringify(bad))
    assert.ok(res.error)
  }
  const http = await fetchLeadOrigin(7, (async () => new Response('{"error":"Sem sessão."}', { status: 401 })) as typeof fetch)
  assert.deepEqual(http, { details: null, error: 'Sem sessão.' })
  const html = await fetchLeadOrigin(7, (async () => new Response('<html>', { status: 502 })) as typeof fetch)
  assert.equal(html.details, null)
  const net = await fetchLeadOrigin(7, (async () => { throw new TypeError('Failed to fetch') }) as typeof fetch)
  assert.equal(net.details, null)
  assert.ok(net.error)
})

test('[F1.1 coordenação] selo ao abrir a conversa e aba Detalhes usam UMA busca compartilhada', () => {
  const chat = readFileSync(new URL('../src/components/inbox/ChatWindow.tsx', import.meta.url), 'utf8')
  const origin = readFileSync(new URL('../src/components/inbox/LeadOrigin.tsx', import.meta.url), 'utf8')
  assert.equal(chat.match(/useLeadOrigin\(/g)?.length, 1, 'o chat chama o hook uma vez')
  // [F1.2 item 4] revalidação só por handler de clique da aba e pelo retorno das mensagens (sem effect, sem lista).
  // [F1.2 item 4] + [fatia 3] etapa gravada pela conversa também revalida (evento no Histórico).
  // [fatia 3.1] + etapa GRAVADA que mudou no servidor (polling/hidratação) também revalida.
  assert.equal(chat.match(/setOriginRevalidate\(n => n \+ 1\)/g)?.length, 5)
  assert.match(chat, /if \(fields\.has\('pipelineStage'\)\) setOriginRevalidate\(n => n \+ 1\)/)
  assert.match(chat, /if \(sidePanelTab !== 'info'\) setOriginRevalidate\(n => n \+ 1\)/)
  assert.doesNotMatch(chat, /<LeadOrigin[\s>]/, 'a aba Detalhes não monta o componente que busca sozinho')
  assert.match(chat, /<LeadOriginView details=\{leadOrigin\.details\}/)
  // [F1.2 itens 1 e 2] acesso seguro e guarda de origem de anúncio.
  assert.match(chat, /const adSummary = isAdTrackingSource\(originValue\) \? \(leadOrigin\.details\?\.origin\?\.confirmedAdName \?\? null\) : null/)
  assert.doesNotMatch(chat, /\/origin`/, 'o chat não faz fetch próprio da rota')
  assert.equal(origin.match(/\/api\/inbox\/\$\{leadId\}\/origin/g)?.length, 1, 'um único ponto de fetch')
})

test('[F1.2 item 4] mensagem recebida nova revalida a origem; a primeira observação e mensagens antigas não', () => {
  const first = nextInboundMark(null, [{ id: 10, direction: 'outbound' }, { id: 12, direction: 'inbound' }])
  assert.deepEqual(first, { mark: 12, revalidate: false })
  assert.deepEqual(nextInboundMark(12, [{ id: 5, direction: 'inbound' }, { id: 12, direction: 'inbound' }]), { mark: 12, revalidate: false }, 'página antiga')
  assert.deepEqual(nextInboundMark(12, [{ id: 13, direction: 'outbound' }]), { mark: 12, revalidate: false }, 'só envio')
  assert.deepEqual(nextInboundMark(12, [{ id: 14, direction: 'inbound' }]), { mark: 14, revalidate: true })
  assert.deepEqual(nextInboundMark(null, []), { mark: null, revalidate: false })
  // Sem mensagem recebida ao abrir: a primeira que chegar é observação inicial (a busca ao abrir já trouxe o estado sem conversa)...
  assert.deepEqual(nextInboundMark(null, [{ id: 20, direction: 'inbound' }]).revalidate, false)
})

test('[F1.2 item 2] selo só para título de anúncio: origem editada para google_ads/manual não vira selo', () => {
  const edited = buildLeadOriginSummary({ ...KATIA, trackingSource: 'google_ads' })
  assert.equal(edited.kind, 'other')
  assert.equal(edited.confirmedAdName, null)
  assert.ok(edited.rows.some(r => r.key === 'ad'), 'o anúncio confirmado continua nas linhas próprias')
  assert.ok(!/anúncio não identificado/.test(edited.title))
  assert.equal(buildLeadOriginSummary({ ...KATIA, trackingSource: 'outro_manual' }).confirmedAdName, null)
  assert.equal(buildLeadOriginSummary(KATIA).confirmedAdName, 'Marketing sem contratar mais gente')
})

test('[F1.2 item 3] referral do mesmo ID da integração é exibido com conversa na criação', () => {
  const base = { trackingSource: 'meta_ads', adName: 'Reserve sua mesa', metaAdId: '120250239095140691', createdAt: '2026-11-20T22:32:31Z', firstInboundAt: '2026-11-20T22:32:50Z' }
  const storedReferral = { campaignName: null, adsetName: null, adName: null, headline: null, body: 'Texto', sourceUrl: null, sourceId: base.metaAdId }
  const viaSync = buildLeadOriginSummary(input({ ...base, storedReferral }))
  assert.ok(viaSync.confirmedAdName)
  assert.doesNotMatch(JSON.stringify(viaSync), /no clique/)
  assert.match(JSON.stringify(viaSync), /gravad[oa]s? pela integração/)
  assert.match(buildLeadOriginSummary(KATIA).rows.find(r => r.key === 'ad')!.hint!, /enviado pela Meta no clique/)
})

test('anúncio nas colunas com conversa na criação confirma o criativo sem referral guardado', () => {
  const lead = input({
    trackingSource: 'meta_ads', adName: 'Criativo fictício', metaAdId: '120000000000000123',
    createdAt: '2026-12-01T10:00:00Z', firstInboundAt: '2026-12-01T10:00:15Z',
  })
  assert.equal(adEvidence(lead).creative, true)
  assert.equal(buildLeadOriginSummary(lead).confirmedAdName, 'Criativo fictício')
})

test('conversa na criação com referral de outro anúncio não confirma o criativo', () => {
  const lead = input({
    trackingSource: 'meta_ads', adName: 'Criativo fictício', metaAdId: '120000000000000123',
    createdAt: '2026-12-01T10:00:00Z', firstInboundAt: '2026-12-01T10:00:15Z',
    storedReferral: {
      campaignName: null, adsetName: null, adName: null, headline: 'Outro anúncio', body: null,
      sourceUrl: null, sourceId: '120000000000000124',
    },
  })
  assert.equal(adEvidence(lead).creative, false)
  assert.equal(buildLeadOriginSummary(lead).confirmedAdName, null)
})

test('primeira mensagem fora da janela do cadastro não confirma o criativo', () => {
  const lead = input({
    trackingSource: 'meta_ads', adName: 'Criativo fictício', metaAdId: '120000000000000123',
    createdAt: '2026-12-01T10:00:00Z', firstInboundAt: '2026-12-01T10:10:00.001Z',
  })
  assert.equal(adEvidence(lead).creative, false)
  assert.equal(buildLeadOriginSummary(lead).confirmedAdName, null)
})

test('[F1.2 item 5] só gbraid ou wbraid: nunca "gclid recebido"', () => {
  const s = buildLeadOriginSummary(input({ hasGoogleClickId: true, googleClickIdTypes: ['wbraid'] }))
  assert.equal(s.title, 'Google Ads declarado (wbraid recebido no link)')
  assert.doesNotMatch(JSON.stringify(s), /gclid recebido/)
  assert.equal(buildLeadOriginSummary(input({ hasGoogleClickId: true, googleClickIdTypes: [] })).title, 'Google Ads declarado (identificador de clique do Google recebido no link)')
})

test('[F1.2 item 6] 2ª via: legado antes do cadastro e clique sem prova de inserção não confirmam', () => {
  const base = {
    trackingSource: 'meta_ads', adName: 'Anúncio A', metaAdId: '120000000000000001', createdAt: '2026-12-01T10:00:00Z',
    storedReferral: { campaignName: null, adsetName: null, adName: null, headline: null, body: null, sourceUrl: null, sourceId: '120000000000000001' },
  }
  // mensagem vinculada ao lead 7 min antes (reserva do Hermes): mantém
  assert.ok(buildLeadOriginSummary(input({ ...base, firstInboundAt: '2026-12-01T09:53:00Z' })).confirmedAdName)
  // mensagem LEGADA (só pelo telefone) 1 min antes: não confirma; 3 s antes e 5 min depois: confirma
  assert.equal(buildLeadOriginSummary(input({ ...base, firstInboundAt: '2026-12-01T09:59:00Z', firstInboundLegacy: true })).confirmedAdName, null)
  assert.ok(buildLeadOriginSummary(input({ ...base, firstInboundAt: '2026-12-01T09:59:57Z', firstInboundLegacy: true })).confirmedAdName)
  assert.ok(buildLeadOriginSummary(input({ ...base, firstInboundAt: '2026-12-01T10:05:00Z', firstInboundLegacy: true })).confirmedAdName)
  // clique aceito 15 s depois que não criou o lead: o anúncio clicado pode ser outro
  const lead = input({ ...base, firstInboundAt: '2026-12-01T10:00:15Z', acceptedReferralAt: '2026-12-01T10:00:15Z', acceptedReferralCreatedLead: false })
  assert.equal(adEvidence(lead).creative, false)
  assert.equal(adEvidence(lead).clickOnly, true)
  const copied = buildLeadOriginSummary(lead)
  assert.equal(copied.confirmedAdName, null)
  assert.ok(!copied.rows.some(r => r.key === 'ad'))
})
