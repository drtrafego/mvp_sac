// Fatia 6 (F2 + F4): visualização de criativo enriquecido e respostas de formulário
// no Histórico (Inbox + Kanban). Testes puros + renderização estática, sem banco/rede.
// Uso: node --import tsx --test scripts/lead-origin-f2-f4.test.tsx
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  CreativeMediaPreview,
  LeadOriginView,
  isLeadOriginDetails,
} from '../src/components/inbox/LeadOrigin'
import { LeadDialogOrigin } from '../src/components/leads/lead-dialog-sections'
import {
  buildLeadOriginSummary,
  buildLeadTimeline,
  classifyLeadOrigin,
  parseFormData,
  safeMetaMediaUrl,
  type LeadOriginDetails,
  type LeadOriginInput,
  type LeadTimelineSources,
} from '../src/lib/lead-origin-details'

function input(overrides: Partial<LeadOriginInput> = {}): LeadOriginInput {
  return {
    platform: 'sac',
    channel: 'whatsapp',
    eventType: 'atendimento',
    trackingSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
    utmPlacement: null,
    adsetName: null,
    adName: null,
    metaCampaignId: null,
    metaAdsetId: null,
    metaAdId: null,
    metaFormId: null,
    metaLeadgenId: null,
    metaFormName: null,
    formIsOrganic: null,
    hasGoogleClickId: false,
    landingPage: null,
    referrer: null,
    createdAt: '2026-12-12T22:16:36.584Z',
    firstContactAt: null,
    firstHumanMessageAt: null,
    firstHumanMessageChannel: null,
    adAccountId: null,
    storedReferral: null,
    referralEvent: null,
    acceptedReferralAt: null,
    hasAnyMessage: true,
    hasInbound: true,
    hasOutbound: true,
    ...overrides,
  }
}

function sources(overrides: Partial<LeadTimelineSources> = {}): LeadTimelineSources {
  return {
    lead: {
      createdAt: '2026-12-12T10:00:00Z',
      firstContactAt: null,
      firstHumanMessageAt: null,
      firstHumanMessageChannel: null,
      originTitle: 'Formulário de anúncio do Meta (Lead Ads)',
    },
    auditEvents: [],
    activity: [],
    tags: [],
    messages: { firstInbound: null, firstOutbound: null },
    conversions: [],
    ...overrides,
  }
}

const ACCEPTED = {
  present: true,
  accepted: true,
  sourceType: 'ad',
  hasClid: true,
  leadIsNew: true,
  occurredAt: '2026-12-12T22:16:36.589Z',
}

test('[1] safeMetaMediaUrl aceita CDNs HTTPS da Meta e rejeita http, javascript, hosts externos e credenciais', () => {
  const validCdn = 'https://scontent.fgru1-1.fna.fbcdn.net/v/t45.1600-4/123456_n.jpg?_nc_cat=100&oh=abc123&oe=67890'
  assert.equal(safeMetaMediaUrl(validCdn), validCdn)
  assert.equal(
    safeMetaMediaUrl('https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123'),
    'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123',
  )
  assert.equal(
    safeMetaMediaUrl('https://scontent.cdninstagram.com/v/t51.2885-15/foto.jpg'),
    'https://scontent.cdninstagram.com/v/t51.2885-15/foto.jpg',
  )
  assert.equal(
    safeMetaMediaUrl('https://www.facebook.com/ads/image/?d=abc'),
    'https://www.facebook.com/ads/image/?d=abc',
  )
  assert.equal(
    safeMetaMediaUrl('https://www.instagram.com/p/media.jpg'),
    'https://www.instagram.com/p/media.jpg',
  )
  // Remove fragmento e parâmetros sensíveis se presentes, mantendo parâmetros do CDN.
  assert.equal(
    safeMetaMediaUrl('https://scontent.fgru1-1.fna.fbcdn.net/img.jpg?oh=ok&ctwa_clid=SECRETO&access_token=TOK#frag'),
    'https://scontent.fgru1-1.fna.fbcdn.net/img.jpg?oh=ok',
  )

  for (const invalid of [
    'http://scontent.fgru1-1.fna.fbcdn.net/v/img.jpg',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'https://evil.example/x.png',
    'https://fbcdn.net.evil.example/x.png',
    'https://notfbcdn.net/x.png',
    'https://user:pass@scontent.fgru1-1.fna.fbcdn.net/x.png',
    'https://user@scontent.fgru1-1.fna.fbcdn.net/x.png',
    'https://:pass@scontent.fgru1-1.fna.fbcdn.net/x.png',
    'https://scontent.fgru1-1.fna.fbcdn.net:8443/x.png',
    '',
    null,
    undefined,
    123,
  ]) {
    assert.equal(safeMetaMediaUrl(invalid), null, `deveria rejeitar: ${String(invalid)}`)
  }
})

test('[2] buildLeadOriginSummary só devolve creativeMedia com evidência confirmada (nunca em leads fantasmas)', () => {
  const thumb = 'https://scontent.fgru1-1.fna.fbcdn.net/v/t45/thumb.jpg?oh=1'
  const img = 'https://scontent.fgru1-1.fna.fbcdn.net/v/t45/image.jpg?oh=2'

  // Lead fantasma sem conversa nem clique: creativeMedia deve ser null/ausente.
  const ghost = buildLeadOriginSummary(input({
    trackingSource: 'meta_ads',
    eventType: 'nina_anuncio',
    metaAdId: '120250239095140691',
    storedReferral: {
      campaignName: 'Campanha Alheia',
      adsetName: 'Conjunto Alheio',
      adName: 'Criativo Alheio',
      headline: 'Título',
      body: 'Corpo',
      sourceUrl: 'https://www.instagram.com/p/AbCdE12/',
      sourceId: '120250239095140691',
      mediaType: 'video',
      imageUrl: img,
      thumbnailUrl: thumb,
    },
    hasAnyMessage: false,
    hasInbound: false,
    hasOutbound: false,
  }))
  assert.equal(ghost.kind, 'unconfirmed_ad')
  assert.equal(ghost.creativeMedia ?? null, null)

  // Clique aceito posterior (leadIsNew=false): não confirma criativo nem miniatura.
  const lateClick = buildLeadOriginSummary(input({
    trackingSource: 'meta_ads',
    metaAdId: '120250239095140691',
    adName: 'Anúncio antigo',
    storedReferral: {
      campaignName: null,
      adsetName: null,
      adName: null,
      headline: null,
      body: null,
      sourceUrl: null,
      sourceId: '120250239095140691',
      mediaType: 'image',
      imageUrl: img,
      thumbnailUrl: null,
    },
    referralEvent: { ...ACCEPTED, leadIsNew: false },
    acceptedReferralAt: ACCEPTED.occurredAt,
    acceptedReferralCreatedLead: false,
  }))
  assert.equal(lateClick.creativeMedia ?? null, null)

  // Clique aceito que criou o lead (vídeo): devolve thumbnailUrl.
  const confirmedVideo = buildLeadOriginSummary(input({
    trackingSource: 'meta_ads',
    metaAdId: '120249560963960686',
    adName: 'Vídeo institucional',
    adAccountId: 'act_111222333',
    referralEvent: ACCEPTED,
    acceptedReferralAt: ACCEPTED.occurredAt,
    acceptedReferralCreatedLead: true,
    storedReferral: {
      campaignName: 'Campanha F2',
      adsetName: 'Conjunto F2',
      adName: 'Vídeo institucional',
      headline: 'Headline',
      body: 'Texto do anúncio',
      sourceUrl: 'https://www.instagram.com/reel/AbC123xyz/',
      sourceId: '120249560963960686',
      mediaType: 'video',
      imageUrl: img,
      thumbnailUrl: thumb,
    },
  }))
  assert.deepEqual(confirmedVideo.creativeMedia, { mediaType: 'video', thumbnailUrl: thumb })

  // Clique aceito que criou o lead (imagem): usa imageUrl; URL externa hostil vira null.
  const confirmedImage = buildLeadOriginSummary(input({
    trackingSource: 'meta_ads',
    metaAdId: '120249560963960686',
    adName: 'Imagem estática',
    referralEvent: ACCEPTED,
    acceptedReferralAt: ACCEPTED.occurredAt,
    acceptedReferralCreatedLead: true,
    storedReferral: {
      campaignName: null,
      adsetName: null,
      adName: null,
      headline: null,
      body: null,
      sourceUrl: null,
      sourceId: '120249560963960686',
      mediaType: 'image',
      imageUrl: img,
      thumbnailUrl: null,
    },
  }))
  assert.deepEqual(confirmedImage.creativeMedia, { mediaType: 'image', thumbnailUrl: img })

  const evilMedia = buildLeadOriginSummary(input({
    trackingSource: 'meta_ads',
    metaAdId: '120249560963960686',
    adName: 'Imagem externa bloqueada',
    referralEvent: ACCEPTED,
    acceptedReferralAt: ACCEPTED.occurredAt,
    acceptedReferralCreatedLead: true,
    storedReferral: {
      campaignName: null,
      adsetName: null,
      adName: null,
      headline: null,
      body: null,
      sourceUrl: null,
      sourceId: '120249560963960686',
      mediaType: 'image',
      imageUrl: 'https://evil.example/tracker.png',
      thumbnailUrl: 'https://evil.example/thumb.png',
    },
  }))
  assert.equal(evilMedia.creativeMedia ?? null, null)
})

test('[3] classifyLeadOrigin distingue Lead Ads pago vs Formulário orgânico (_is_organic = "true")', () => {
  const parsedOrganic = parseFormData({ _is_organic: 'true', _sheet_name: 'Leads Orgânicos', cargo: 'Diretor' })
  assert.equal(parsedOrganic.isOrganic, true)
  assert.equal(parsedOrganic.sheetName, 'Leads Orgânicos')
  assert.deepEqual(parsedOrganic.answers, [{ label: 'cargo', value: 'Diretor' }])

  const parsedPaid = parseFormData({ _is_organic: 'false', _fbclid: 'fb-secreto', cargo: 'Gerente' })
  assert.equal(parsedPaid.isOrganic, false)
  assert.deepEqual(parsedPaid.answers, [{ label: 'cargo', value: 'Gerente' }])

  const organic = classifyLeadOrigin(input({
    platform: 'meta_lead_ads',
    metaFormId: '998877',
    metaFormName: 'Diagnóstico Comercial',
    formIsOrganic: parsedOrganic.isOrganic,
  }))
  assert.deepEqual(organic, {
    kind: 'lead_form',
    title: 'Formulário do Meta (orgânico)',
    paid: false,
  })

  const paid = classifyLeadOrigin(input({
    platform: 'meta_lead_ads',
    metaFormId: '998877',
    metaFormName: 'Diagnóstico Comercial',
    formIsOrganic: parsedPaid.isOrganic,
  }))
  assert.deepEqual(paid, {
    kind: 'lead_form',
    title: 'Formulário de anúncio do Meta (Lead Ads)',
    paid: true,
  })

  // Resumo inclui linha form_name quando metaFormName existe.
  const summary = buildLeadOriginSummary(input({
    platform: 'meta_lead_ads',
    metaFormId: '998877',
    metaLeadgenId: '55443322',
    metaFormName: 'Diagnóstico Comercial',
    formIsOrganic: false,
  }))
  const rowsByKey = Object.fromEntries(summary.rows.map(r => [r.key, r]))
  assert.equal(rowsByKey.form_name?.value, 'Diagnóstico Comercial')
  assert.equal(rowsByKey.form?.value, '998877')
  assert.equal(rowsByKey.leadgen?.value, '55443322')
})

test('[4] buildLeadTimeline gera item formulario sanitizado, oculta chaves _* e não duplica evento + form_data', () => {
  const formAnswers = parseFormData({
    'Qual seu cargo?': 'Diretor\u202Ecomercial',
    'Faturamento mensal': ['R$ 50k - 100k', 'Acima desse valor'],
    _is_organic: 'false',
    _fbclid: 'fbclid-oculto-123',
    _sheet_name: 'Planilha Comercial',
    _nativeCrmMirror: { stage: 'x' },
  })
  assert.ok(!JSON.stringify(formAnswers.answers).includes('_is_organic'))
  assert.ok(!JSON.stringify(formAnswers.answers).includes('fbclid-oculto'))
  assert.ok(!JSON.stringify(formAnswers.answers).includes('Planilha Comercial'))

  // Caso A: evento lead_form_submitted + form_data no lead -> apenas 1 item, sem duplicar.
  const withEvent = buildLeadTimeline(sources({
    lead: {
      createdAt: '2026-12-12T10:00:00Z',
      firstContactAt: null,
      firstHumanMessageAt: null,
      firstHumanMessageChannel: null,
      originTitle: 'Formulário de anúncio do Meta (Lead Ads)',
      metaFormName: 'Diagnóstico 2026',
      formAnswers: formAnswers.answers,
      formSheetName: formAnswers.sheetName,
    },
    auditEvents: [
      {
        id: 50,
        type: 'lead_form_submitted',
        actorType: 'system',
        actorName: 'Meta Lead Ads',
        payload: {
          formName: 'Diagnóstico 2026',
          answers: {
            'Qual seu objetivo?': 'Escalar atendimento',
            _is_organic: 'false',
            _fbclid: 'fbclid-oculto-456',
            _sheet_name: 'Oculta',
          },
        },
        occurredAt: '2026-12-12T10:00:05Z',
      },
    ],
  }))
  const formItemsA = withEvent.items.filter(i => i.kind === 'formulario')
  assert.equal(formItemsA.length, 1, 'não deve duplicar evento + form_data')
  assert.equal(formItemsA[0].title, 'Formulário Meta enviado: Diagnóstico 2026')
  assert.deepEqual(formItemsA[0].answers, [{ label: 'Qual seu objetivo?', value: 'Escalar atendimento' }])

  // Caso B: evento lead_form_submitted via Planilha Google sem answers no payload -> reaproveita formAnswers sem duplicar.
  const viaSheets = buildLeadTimeline(sources({
    lead: {
      createdAt: '2026-12-12T10:00:00Z',
      firstContactAt: null,
      firstHumanMessageAt: null,
      firstHumanMessageChannel: null,
      originTitle: 'Formulário de anúncio do Meta (Lead Ads)',
      metaFormName: 'Captação Planilha',
      formAnswers: formAnswers.answers,
      formSheetName: 'Planilha Comercial',
    },
    auditEvents: [
      {
        id: 51,
        type: 'lead_form_submitted',
        actorType: 'system',
        actorName: 'Google Sheets',
        payload: { source: 'google_sheets', sheetName: 'Planilha Comercial' },
        occurredAt: '2026-12-12T10:01:00Z',
      },
    ],
  }))
  const formItemsB = viaSheets.items.filter(i => i.kind === 'formulario')
  assert.equal(formItemsB.length, 1)
  assert.equal(formItemsB[0].title, 'Formulário enviado via Planilha Google')
  assert.equal(formItemsB[0].answers?.length, 2)
  assert.equal(formItemsB[0].answers?.[0].value, 'Diretor comercial')

  // Caso C: apenas form_data no lead sem evento lead_form_submitted -> sintetiza 1 item de fallback na data de entrada.
  const fallbackOnly = buildLeadTimeline(sources({
    lead: {
      createdAt: '2026-12-12T09:30:00Z',
      firstContactAt: null,
      firstHumanMessageAt: null,
      firstHumanMessageChannel: null,
      originTitle: 'Formulário do Meta (orgânico)',
      metaFormName: 'Form Legado',
      formAnswers: [{ label: 'Cargo', value: 'Sócio' }],
      formSheetName: null,
    },
    auditEvents: [],
  }))
  const formItemsC = fallbackOnly.items.filter(i => i.kind === 'formulario')
  assert.equal(formItemsC.length, 1)
  assert.equal(formItemsC[0].at, '2026-12-12T09:30:00Z')
  assert.equal(formItemsC[0].title, 'Formulário Meta enviado: Form Legado')
  assert.deepEqual(formItemsC[0].answers, [{ label: 'Cargo', value: 'Sócio' }])
})

test('preserva uma submissão explicitamente vazia mesmo com respostas legadas no cadastro', () => {
  const at = '2026-12-12T10:00:00Z'
  const { items } = buildLeadTimeline(sources({
    lead: {
      createdAt: at,
      firstContactAt: null,
      firstHumanMessageAt: null,
      firstHumanMessageChannel: null,
      originTitle: 'Formulário do Meta',
      metaFormName: 'Diagnóstico',
      formAnswers: [{ label: 'Cargo', value: 'Gerência' }],
    },
    auditEvents: [{
      id: 52,
      type: 'lead_form_submitted',
      actorType: 'system',
      actorName: 'Meta Lead Ads',
      payload: { formName: 'Diagnóstico', answers: [] },
      occurredAt: at,
    }],
  }))
  const forms = items.filter(item => item.kind === 'formulario')
  assert.equal(forms.length, 1)
  assert.equal(forms[0].answers, undefined)
})

test('[5] LeadOriginView exibe miniatura segura, respostas em data-testid="lead-history" e nunca vaza ctwa_clid', () => {
  const thumb = 'https://scontent.fgru1-1.fna.fbcdn.net/v/t45/criativo.jpg?oh=123'
  const summary = buildLeadOriginSummary(input({
    trackingSource: 'meta_ads',
    metaAdId: '120249560963960686',
    adName: 'Criativo F2',
    adAccountId: 'act_111222333',
    referralEvent: ACCEPTED,
    acceptedReferralAt: ACCEPTED.occurredAt,
    acceptedReferralCreatedLead: true,
    storedReferral: {
      campaignName: 'Campanha F2',
      adsetName: 'Conjunto F2',
      adName: 'Criativo F2',
      headline: 'Título do Anúncio',
      body: 'Corpo do Anúncio',
      sourceUrl: 'https://www.instagram.com/p/AbCdE12/',
      sourceId: '120249560963960686',
      mediaType: 'video',
      thumbnailUrl: thumb,
      imageUrl: null,
    },
  }))
  const timeline = buildLeadTimeline(sources({
    lead: {
      createdAt: '2026-12-12T22:16:36.584Z',
      firstContactAt: null,
      firstHumanMessageAt: null,
      firstHumanMessageChannel: null,
      originTitle: summary.title,
      metaFormName: 'Diagnóstico',
      formAnswers: [
        { label: 'Qual seu cargo?', value: 'Diretor de Operações' },
        { label: 'Observação', value: '<script>alert(1)</script>' },
      ],
    },
  })).items

  const details: LeadOriginDetails = {
    leadId: 42,
    origin: summary,
    timeline,
    timelineTruncated: false,
  }

  assert.equal(isLeadOriginDetails(details), true)
  // Rejeita creativeMedia com URL externa ou answers inválidos no guarda de contrato.
  assert.equal(isLeadOriginDetails({
    ...details,
    origin: { ...details.origin, creativeMedia: { mediaType: 'image', thumbnailUrl: 'https://evil.example/x.png' } },
  }), false)
  assert.equal(isLeadOriginDetails({
    ...details,
    timeline: [{ key: 'k', at: '2026-12-12T10:00:00Z', kind: 'formulario', title: 'Form', answers: [{ label: 123 }] }],
  }), false)

  const html = renderToStaticMarkup(<LeadOriginView details={details} />)
  // Miniatura com atributos obrigatórios de privacidade e lazy loading.
  assert.match(html, /data-testid="lead-creative-media"/)
  assert.match(html, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/i)
  assert.match(html, /loading="lazy"/)
  assert.match(html, /scontent\.fgru1-1\.fna\.fbcdn\.net/)

  // Respostas dentro do Histórico (data-testid="lead-history").
  const historyIdx = html.indexOf('data-testid="lead-history"')
  assert.ok(historyIdx > 0)
  const historyHtml = html.slice(historyIdx)
  assert.match(historyHtml, /data-testid="lead-timeline"/)
  assert.match(historyHtml, /data-testid="lead-form-answers"/)
  assert.match(historyHtml, /<dl[\s>]/)
  assert.match(historyHtml, /Qual seu cargo\?/)
  assert.match(historyHtml, /Diretor de Operações/)
  assert.doesNotMatch(historyHtml, /<script>alert\(1\)<\/script>/i)
  assert.match(historyHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)

  // Nunca renderiza ctwa_clid.
  assert.doesNotMatch(html, /ctwa_clid/i)

  // CreativeMediaPreview não renderiza URL insegura.
  assert.equal(
    renderToStaticMarkup(<CreativeMediaPreview media={{ mediaType: 'image', thumbnailUrl: 'https://evil.example/a.png' }} />),
    '',
  )

  // Verifica fallback textual no código-fonte do componente (acionado no onError do browser).
  const originSrc = readFileSync(new URL('../src/components/inbox/LeadOrigin.tsx', import.meta.url), 'utf8')
  assert.match(originSrc, /Miniatura expirada na Meta; use o link do Gerenciador ou do post/)
})

test('[6] bloco Rastreio mostra o formulário e os dados do criativo', () => {
  const sample: LeadOriginDetails = {
    leadId: 9,
    timeline: [],
    timelineTruncated: false,
    origin: {
      kind: 'lead_form',
      title: 'Formulário de anúncio do Meta (Lead Ads)',
      paid: true,
      confirmedAdName: null,
      creativeMedia: { mediaType: 'image', thumbnailUrl: 'https://scontent.xx.fbcdn.net/creative.jpg' },
      notes: [],
      rows: [
        { key: 'form_name', label: 'Formulário', value: 'Diagnóstico Comercial' },
        { key: 'form', label: 'Formulário (ID)', value: '998877' },
        { key: 'leadgen', label: 'Leadgen (ID)', value: '55443322' },
      ],
    },
  }
  const html = renderToStaticMarkup(<LeadDialogOrigin state={{ details: sample, loading: false, error: null, retry() {} }} />)
  assert.match(html, /data-testid="lead-tracking"/)
  for (const label of ['Diagnóstico Comercial', '998877', '55443322', 'Imagem do criativo do anúncio']) {
    assert.ok(html.includes(label), label)
  }
})
