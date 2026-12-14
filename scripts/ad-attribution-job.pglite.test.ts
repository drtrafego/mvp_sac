// Testes de integração PGlite da Fatia 3:
// 1. Webhook CTWA (POST /api/webhooks/whatsapp) + merge preservando raw_payload.attribution
// 2. runAdAttributionJob com deduplicação por (companyId, metaAdId) e preservação de headline
// 3. Erro permanente de conta divergente + erro 429 (parada por conta na rodada e teto de 3)
// 4. Rota GET /api/cron/resolve-ad-attribution (401/500/?secret= e advisory lock)
// Nunca usa DATABASE_URL nem rede externa.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/ad-attribution-job.pglite.test.ts
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, afterEach, before, describe, mock, test } from 'node:test'
import { format } from 'node:util'
import { NextRequest, NextResponse } from 'next/server'
import {
  companies,
  companyPauseSwitches,
  leadTags,
  messageJobs,
  recoveryLeads,
  sacAuditEvents,
  settings,
  whatsappMessages,
} from '../src/lib/db/schema'

const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')))
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (specifier: string, options: { namedExports?: Record<string, unknown>; defaultExport?: unknown }) => void
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

let activeDb: Record<string, unknown> | null = null
const dbProxy = new Proxy<Record<string, unknown>>({}, {
  get(_target, prop) {
    if (!activeDb) throw new Error(`Banco de teste ainda não iniciado (${String(prop)})`)
    const value = activeDb[prop as keyof typeof activeDb]
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(activeDb) : value
  },
})

let lockBusy = false
let lockAcquireCount = 0
let lockReleaseCount = 0
let lastLockKeySeen: number | null = null

const mockPostgresFactory = () => {
  const tagFn = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sqlText = strings.join(' ')
    if (/pg_try_advisory_lock/i.test(sqlText)) {
      lockAcquireCount++
      lastLockKeySeen = typeof values[0] === 'number' ? values[0] : null
      return [{ locked: !lockBusy }]
    }
    if (/pg_advisory_unlock/i.test(sqlText)) {
      lockReleaseCount++
      return [{ pg_advisory_unlock: true }]
    }
    return []
  }
  return Object.assign(tagFn, {
    end: async () => undefined,
  })
}

mockModule(localRequire.resolve('postgres'), { defaultExport: mockPostgresFactory })
class MockAuthError extends Error { readonly status = 401 }
class MockForbiddenError extends Error { readonly status = 403 }

mockModule('@/lib/auth', {
  namedExports: {
    AuthError: MockAuthError,
    ForbiddenError: MockForbiddenError,
    forbiddenResponse: (message?: string) => NextResponse.json({ error: message ?? 'Acesso negado' }, { status: 403 }),
    requireCompany: async () => ({ id: 1, name: 'Empresa Alfa Teste', slug: 'empresa-alfa-teste' }),
    getCurrentCompany: async () => ({ id: 1, name: 'Empresa Alfa Teste', slug: 'empresa-alfa-teste' }),
    requireCompanyRole: async () => ({
      company: { id: 1, name: 'Empresa Alfa Teste', slug: 'empresa-alfa-teste' },
      user: { id: 'u1' },
      role: 'admin',
      memberId: 1,
    }),
    requireSacActor: async () => ({
      company: { id: 1, name: 'Empresa Alfa Teste', slug: 'empresa-alfa-teste' },
      user: { id: 'u1' },
      role: 'admin',
      memberId: 1,
      actorId: 'u1',
      actorName: 'Ana Teste',
    }),
  },
})
mockModule('postgres', { defaultExport: mockPostgresFactory })
mockModule('next/server', {
  namedExports: { NextRequest, NextResponse, after: () => undefined },
})
mockModule('@/lib/db', { namedExports: { db: dbProxy } })
mockModule('@/lib/agent-auth', {
  namedExports: {
    authenticateAgentRequest: async () => ({ context: { company: { id: 1, slug: 'empresa-alfa-teste' }, agentName: 'Agente Teste' } }),
    logAgentActivity: async () => undefined,
  },
})
mockModule('@/lib/ai-reply', {
  namedExports: {
    generateAndSendAiReply: async () => {
      throw new Error('IA não deve executar neste teste')
    },
  },
})

type Harness = {
  pg: {
    query: (sql: string, params?: unknown[], options?: unknown) => Promise<{ rows: Array<Record<string, unknown>> }>
    exec: (sql: string) => Promise<unknown>
  }
  db: Record<string, unknown>
  close: () => Promise<void>
}

let harness: Harness
let whatsappRoute: typeof import('../src/app/api/webhooks/whatsapp/route')
let cronRoute: typeof import('../src/app/api/cron/resolve-ad-attribution/route')
let leadByIdRoute: typeof import('../src/app/api/leads/[leadId]/route')
let leadsListRoute: typeof import('../src/app/api/leads/route')
let pipelineLeadRoute: typeof import('../src/app/api/pipeline/[leadId]/route')
let inboxLeadRoute: typeof import('../src/app/api/inbox/[leadId]/route')
let inboxClaimRoute: typeof import('../src/app/api/inbox/[leadId]/claim/route')
let adJobMod: typeof import('../src/lib/ad-attribution-job')
let adsAttrMod: typeof import('../src/lib/ads-attribution')
let v1AttributionRoute: typeof import('../src/app/api/v1/companies/[idOrSlug]/leads/[leadId]/ad-attribution/route')
let v1LeadRoute: typeof import('../src/app/api/v1/companies/[idOrSlug]/leads/[leadId]/route')
let v1ListRoute: typeof import('../src/app/api/v1/companies/[idOrSlug]/leads/route')
let v1PipelineRoute: typeof import('../src/app/api/v1/companies/[idOrSlug]/pipeline/route')

const WEBHOOK_SECRET = 'segredo-webhook-ficticio-teste'
const PHONE_NUMBER_ID = '999000111222'
const META_TOKEN_1 = 'token-ficticio-empresa-1-xyz'
const META_TOKEN_2 = 'token-ficticio-empresa-2-abc'
const PRIVATE_URL_QUERY = 'ctwa_clid=CLID-FICTICIO-EM-URL&access_token=CREDENCIAL-FICTICIA&fbclid=fb-ficticio&token=token-ficticio&key=chave-ficticia&sig=sig-ficticio&signature=assinatura-ficticia&utm_custom=extra-ficticio'
const URL_PRIVACY_PATTERN = /ctwa_clid|ctwaClid|access_token|fbclid|[?&](?:token|key|sig|signature|utm_custom)=|user:pass@|FRAGMENTO-FICTICIO|CLID-FICTICIO-EM-URL|CREDENCIAL-FICTICIA/

function referralUrls(prefix: string, dirty: boolean) {
  const base = 'https://' + (dirty ? 'user:pass@' : '') + 'exemplo.invalid'
  const query = '?utm_source=meta&utm_content=' + prefix
  const tail = dirty ? '&' + PRIVATE_URL_QUERY + '#FRAGMENTO-FICTICIO' : ''
  return {
    source_url: `${base}/${prefix}/anuncio${query}${tail}`,
    image_url: `${base}/${prefix}/imagem.jpg${query}${tail}`,
    video_url: `${base}/${prefix}/video.mp4${query}${tail}`,
    thumbnail_url: `${base}/${prefix}/miniatura.jpg${query}${tail}`,
  }
}

function assertReferralUrls(actual: Record<string, unknown>, prefix: string) {
  for (const [field, expected] of Object.entries(referralUrls(prefix, false))) {
    assert.equal(actual[field], expected, field)
  }
}

function buildSignedMetaRequest(params: {
  from: string
  wamid: string
  name?: string
  text?: string
  referral?: Record<string, unknown>
}) {
  const message: Record<string, unknown> = {
    from: params.from,
    id: params.wamid,
    type: 'text',
    text: { body: params.text ?? 'Olá, vim pelo anúncio' },
  }
  if (params.referral) message.referral = params.referral
  const payload = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      changes: [{
        value: {
          metadata: { phone_number_id: PHONE_NUMBER_ID },
          contacts: [{ profile: { name: params.name ?? 'Maria Teste' } }],
          messages: [message],
        },
      }],
    }],
  })
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex')
  return new NextRequest('http://localhost/api/webhooks/whatsapp', {
    method: 'POST',
    body: payload,
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': `sha256=${signature}`,
    },
  })
}

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([
    companies,
    settings,
    companyPauseSwitches,
    recoveryLeads,
    whatsappMessages,
    sacAuditEvents,
    messageJobs,
    leadTags,
  ])) as unknown as Harness
  activeDb = harness.db

  whatsappRoute = await import('../src/app/api/webhooks/whatsapp/route')
  adJobMod = await import('../src/lib/ad-attribution-job')
  cronRoute = await import('../src/app/api/cron/resolve-ad-attribution/route')
  leadByIdRoute = await import('../src/app/api/leads/[leadId]/route')
  leadsListRoute = await import('../src/app/api/leads/route')
  pipelineLeadRoute = await import('../src/app/api/pipeline/[leadId]/route')
  inboxLeadRoute = await import('../src/app/api/inbox/[leadId]/route')
  inboxClaimRoute = await import('../src/app/api/inbox/[leadId]/claim/route')
  adsAttrMod = await import('../src/lib/ads-attribution')
  v1AttributionRoute = await import('../src/app/api/v1/companies/[idOrSlug]/leads/[leadId]/ad-attribution/route')
  v1LeadRoute = await import('../src/app/api/v1/companies/[idOrSlug]/leads/[leadId]/route')
  v1ListRoute = await import('../src/app/api/v1/companies/[idOrSlug]/leads/route')
  v1PipelineRoute = await import('../src/app/api/v1/companies/[idOrSlug]/pipeline/route')

  const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }
  await db.insert(companies).values({ id: 1, name: 'Empresa Alfa Teste', slug: 'empresa-alfa-teste' })
  await db.insert(companies).values({ id: 2, name: 'Empresa Beta Teste', slug: 'empresa-beta-teste' })
  await db.insert(companies).values({ id: 3, name: 'Empresa Sem Marketing API', slug: 'empresa-sem-api-teste' })

  await db.insert(settings).values({
    companyId: 1,
    metaPhoneNumberId: PHONE_NUMBER_ID,
    metaAppSecret: WEBHOOK_SECRET,
    metaAdsAccessToken: META_TOKEN_1,
    metaAdsAccountId: 'act_111222333',
  })
  await db.insert(settings).values({
    companyId: 2,
    metaAdsAccessToken: META_TOKEN_2,
    metaAdsAccountId: 'act_444555666',
  })
  await db.insert(settings).values({
    companyId: 3,
    metaAdsAccessToken: null,
    metaAdsAccountId: null,
  })
})

afterEach(() => {
  mock.restoreAll()
  adsAttrMod?.clearAdAttributionCache()
  lockBusy = false
  lockAcquireCount = 0
  lockReleaseCount = 0
  lastLockKeySeen = null
})

after(async () => {
  await harness?.close()
})

// Intercala outro trabalho depois de o banco gravar o upsert, enquanto
// a primeira chamada do webhook ainda aguarda o resultado de RETURNING.
function afterNextLeadUpsert(hook: () => Promise<void>) {
  const query = harness.pg.query.bind(harness.pg)
  let pending = true
  mock.method(harness.pg, 'query', async (statement: string, params?: unknown[], options?: unknown) => {
    const result = await query(statement, params, options)
    if (pending && statement.startsWith('insert into "recovery_leads"') && statement.includes('on conflict')) {
      pending = false
      await hook()
    }
    return result
  })
}

async function capturedLead(phone: string) {
  const { rows } = await harness.pg.query(
    `SELECT id, meta_ad_id, ad_name, ctwa_clid, raw_payload->'referral' AS referral, raw_payload->'referral_history' AS referral_history,
            whatsapp_consent_status, bot_paused, bot_paused_by, bot_control_version
       FROM recovery_leads WHERE company_id = 1 AND phone = $1`,
    [phone],
  )
  assert.equal(rows.length, 1)
  return rows[0]
}

async function readV1Attribution(id: number) {
  const route = 'http://localhost/api/v1/companies/empresa-alfa-teste/leads'
  const response = await v1AttributionRoute.GET(new NextRequest(`${route}/${id}/ad-attribution`), {
    params: Promise.resolve({ idOrSlug: 'empresa-alfa-teste', leadId: String(id) }),
  })
  assert.equal(response.status, 200)
  return response.json()
}

async function inboundMessages(phone: string) {
  return (await harness.pg.query(
    'SELECT external_id, content FROM whatsapp_messages WHERE company_id = 1 AND phone = $1 ORDER BY id',
    [phone],
  )).rows
}

describe('Webhook CTWA: captura completa e merge seguro em raw_payload', () => {
  test('insere lead CTWA com ctwa_clid na coluna dedicada e metadados em raw_payload.referral sem vazar clid', async () => {
    const req = buildSignedMetaRequest({
      from: '5511999990001',
      wamid: 'wamid.ctwa.001',
      name: 'Maria Teste',
      referral: {
        source_type: 'ad',
        source_id: '120249560963960686',
        headline: 'Agende sua avaliação gratuita',
        body: 'Atendimento especializado em todo o Brasil',
        source_url: 'https://www.instagram.com/p/Teste123/',
        media_type: 'image',
        image_url: 'https://cdn.exemplo.invalid/anuncio-capa.jpg',
        thumbnail_url: 'https://cdn.exemplo.invalid/anuncio-thumb.jpg',
        ctwa_clid: 'CLID-SECRETO-TESTE-001',
      },
    })

    const res = await whatsappRoute.POST(req)
    assert.equal(res.status, 200)

    const { rows } = await harness.pg.query(
      `SELECT tracking_source, utm_medium, meta_ad_id, ad_name, ctwa_clid, raw_payload
         FROM recovery_leads
        WHERE company_id = 1 AND phone = '5511999990001'`,
    )
    assert.equal(rows.length, 1)
    const lead = rows[0]
    assert.equal(lead.tracking_source, 'meta_ads')
    assert.equal(lead.utm_medium, 'whatsapp')
    assert.equal(lead.meta_ad_id, '120249560963960686')
    assert.equal(lead.ad_name, 'Agende sua avaliação gratuita')
    assert.equal(lead.ctwa_clid, 'CLID-SECRETO-TESTE-001')

    const rawPayload = lead.raw_payload as Record<string, unknown>
    assert.equal(JSON.stringify(rawPayload).includes('CLID-SECRETO-TESTE-001'), false)
    const referral = rawPayload.referral as Record<string, unknown>
    assert.equal(referral.source_type, 'ad')
    assert.equal(referral.source_id, '120249560963960686')
    assert.equal(referral.headline, 'Agende sua avaliação gratuita')
    assert.equal(referral.body, 'Atendimento especializado em todo o Brasil')
    assert.equal(referral.source_url, 'https://www.instagram.com/p/Teste123/')
    assert.equal(referral.media_type, 'image')
    assert.equal(referral.image_url, 'https://cdn.exemplo.invalid/anuncio-capa.jpg')
    assert.equal(referral.thumbnail_url, 'https://cdn.exemplo.invalid/anuncio-thumb.jpg')
    assert.equal(referral.has_clid, true)
    assert.equal(typeof referral.captured_at, 'string')
  })

  test('faz merge atômico preservando raw_payload.attribution e origem protegida', async () => {
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // Caso A: lead whatsapp_direto já existente com raw_payload.attribution
    await db.insert(recoveryLeads).values({
      companyId: 1,
      phone: '5511999990002',
      name: 'João Teste',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'whatsapp_direto',
      rawPayload: {
        attribution: { gclid: 'GCLID-FICTICIO', landing_page: 'https://exemplo.invalid/lp' },
        custom_flag: 'preservar',
      },
    })

    const resMerge = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990002',
      wamid: 'wamid.ctwa.002',
      referral: {
        source_type: 'ad',
        source_id: '120249560963960700',
        headline: 'Headline Merge',
        body: 'Body Merge',
        source_url: 'https://fb.me/merge-teste',
        media_type: 'video',
        video_url: 'https://cdn.exemplo.invalid/merge.mp4',
        ctwa_clid: 'CLID-MERGE-002',
      },
    }))
    assert.equal(resMerge.status, 200)

    const merged = (await harness.pg.query(
      `SELECT tracking_source, meta_ad_id, ctwa_clid, raw_payload
         FROM recovery_leads
        WHERE company_id = 1 AND phone = '5511999990002'`,
    )).rows[0]
    assert.equal(merged.tracking_source, 'whatsapp_direto')
    assert.equal(merged.meta_ad_id, '120249560963960700')
    assert.equal(merged.ctwa_clid, 'CLID-MERGE-002')
    const mergedRaw = merged.raw_payload as Record<string, unknown>
    assert.deepEqual(mergedRaw.attribution, {
      gclid: 'GCLID-FICTICIO',
      landing_page: 'https://exemplo.invalid/lp',
    })
    assert.equal(mergedRaw.custom_flag, 'preservar')
    assert.equal((mergedRaw.referral as Record<string, unknown>).source_id, '120249560963960700')

    // Outra entrega do mesmo clique preserva o enriquecimento e preenche uma lacuna.
    await harness.pg.query(
      `UPDATE recovery_leads
          SET raw_payload = raw_payload || jsonb_build_object(
                'referral',
                (raw_payload->'referral') || '{"campaign_name":"Campanha Preservada","resolved_at":"2026-12-13T08:00:00.000Z"}'::jsonb
              )
        WHERE company_id = 1 AND phone = '5511999990002'`,
    )
    const resSameAd = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990002',
      wamid: 'wamid.ctwa.003b',
      referral: {
        source_type: 'ad',
        source_id: '120249560963960700',
        headline: 'Headline Merge',
        body: 'Tentativa de sobrescrever corpo',
        image_url: 'https://cdn.exemplo.invalid/merge.jpg',
        source_url: 'https://fb.me/merge-teste',
        ctwa_clid: 'CLID-MERGE-002',
      },
    }))
    assert.equal(resSameAd.status, 200)
    const afterSameAd = (await harness.pg.query(
      `SELECT ctwa_clid, raw_payload FROM recovery_leads WHERE company_id = 1 AND phone = '5511999990002'`,
    )).rows[0]
    assert.equal(afterSameAd.ctwa_clid, 'CLID-MERGE-002')
    const sameAdRef = (afterSameAd.raw_payload as Record<string, unknown>).referral as Record<string, unknown>
    assert.equal(sameAdRef.campaign_name, 'Campanha Preservada')
    assert.equal(sameAdRef.resolved_at, '2026-12-13T08:00:00.000Z')
    assert.equal(sameAdRef.body, 'Body Merge')
    assert.equal(sameAdRef.image_url, 'https://cdn.exemplo.invalid/merge.jpg')

    // Caso C: lead de outra origem (mineração) não é sobrescrito
    await db.insert(recoveryLeads).values({
      companyId: 1,
      phone: '5511999990003',
      name: 'Carla Mineração',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'mineracao_prospeccao',
      rawPayload: { mineracao: { lote: 'lote-1' } },
    })
    const resMineracao = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990003',
      wamid: 'wamid.ctwa.004',
      referral: {
        source_type: 'ad',
        source_id: '120249560963960777',
        headline: 'Não sobrescrever mineração',
        ctwa_clid: 'CLID-MINERACAO-IGNORAR',
      },
    }))
    assert.equal(resMineracao.status, 200)
    const mineracao = (await harness.pg.query(
      `SELECT tracking_source, meta_ad_id, ctwa_clid, raw_payload
         FROM recovery_leads
        WHERE company_id = 1 AND phone = '5511999990003'`,
    )).rows[0]
    assert.equal(mineracao.tracking_source, 'mineracao_prospeccao')
    assert.equal(mineracao.meta_ad_id, null)
    assert.equal(mineracao.ctwa_clid, null)
    assert.deepEqual(mineracao.raw_payload, { mineracao: { lote: 'lote-1' } })
  })

  test('emoji no limite de headline/body chega intacto ao JSONB e o opt-out é gravado', async () => {
    const resEmoji = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990010',
      wamid: 'wamid.ctwa.emoji.001',
      name: 'Ana Emoji Teste',
      text: 'PARAR',
      referral: {
        source_type: 'ad',
        source_id: '120249560963960810',
        headline: `${'H'.repeat(199)}🚀🔥`,
        body: `${'B'.repeat(999)}🚀🔥`,
        ctwa_clid: 'CLID-EMOJI-VALIDO-010',
      },
    }))
    assert.equal(resEmoji.status, 200)
    assert.deepEqual(await resEmoji.json(), { ok: true, optedOut: true })

    const emojiLead = (await harness.pg.query(
      `SELECT ctwa_clid, whatsapp_consent_status, bot_paused, raw_payload
         FROM recovery_leads
        WHERE company_id = 1 AND phone = '5511999990010'`,
    )).rows[0]
    assert.equal(emojiLead.ctwa_clid, 'CLID-EMOJI-VALIDO-010')
    assert.equal(emojiLead.whatsapp_consent_status, 'opted_out')
    assert.equal(emojiLead.bot_paused, true)
    assert.ok(String(((emojiLead.raw_payload as Record<string, unknown>).referral as Record<string, unknown>).body).endsWith('🚀'))

    const emojiMsgs = (await harness.pg.query(
      `SELECT content FROM whatsapp_messages WHERE company_id = 1 AND phone = '5511999990010'`,
    )).rows
    assert.equal(emojiMsgs.length, 1)
    assert.equal(emojiMsgs[0].content, 'PARAR')
  })

  test('descarta campos inválidos do referral antes do upsert e grava lead, mensagem e opt-out', async () => {
    const phone = '5511999990011'
    const wamid = 'wamid.ctwa.invalid.001'
    // URLs HTTPS que seriam aceitas pelo parser de URLs, mas que contêm
    // surrogates isolados que não podem ser gravados em JSONB.
    const invalidUrl = 'https://exemplo.invalid/\uD800fim'
    const response = await whatsappRoute.POST(buildSignedMetaRequest({
      from: phone,
      wamid,
      text: 'Pare',
      referral: {
        source_type: 'ad',
        source_id: 'id-inválido',
        headline: { invalid: true },
        body: 'Corpo \uD800com controle \u0000.',
        source_url: invalidUrl,
        image_url: invalidUrl,
        video_url: invalidUrl,
        thumbnail_url: invalidUrl,
        ctwa_clid: 'CLID-FICTICIO-011',
      },
    }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, optedOut: true })
    const lead = await capturedLead(phone)
    assert.equal(lead.whatsapp_consent_status, 'opted_out')
    assert.equal(lead.bot_paused, true)
    assert.equal(lead.meta_ad_id, null)
    assert.equal(lead.ctwa_clid, 'CLID-FICTICIO-011')
    const referral = lead.referral as Record<string, unknown>
    assert.equal(referral.headline, null)
    assert.equal(referral.body, 'Corpo com controle  .')
    for (const field of ['source_url', 'image_url', 'video_url', 'thumbnail_url']) {
      assert.equal(referral[field], null)
    }
    assert.deepEqual(await inboundMessages(phone), [{ external_id: wamid, content: 'Pare' }])
  })

  for (const [index, scenario] of [
    { text: 'Não quero mais mensagens', result: 'optOutReview', consent: 'opted_in', pausedBy: 'revisao_possivel_optout' },
    { text: 'Pare', result: 'optedOut', consent: 'opted_out', pausedBy: 'optout_whatsapp' },
  ].entries()) {
    test(`CTWA com "${scenario.text}" pausa a fila e conserva a atribuição na reentrega`, async () => {
      const phone = `551199999012${index}`
      const wamid = `wamid.ctwa.optout.${index}`
      const adId = '120299600000120'
      const clid = 'CLID-FICTICIO-OPTOUT'
      await harness.pg.query(
        `INSERT INTO recovery_leads (company_id, phone, platform, channel, event_type, whatsapp_consent_status)
         VALUES (1, $1, 'sac', 'whatsapp', 'atendimento', 'opted_in')`,
        [phone],
      )
      const { id } = await capturedLead(phone)
      await harness.pg.query(
        `INSERT INTO message_jobs (lead_id, status, scheduled_for, message_order)
         VALUES ($1, 'pending', NOW(), 1), ($1, 'processing', NOW(), 2)`,
        [id],
      )
      const query = harness.pg.query.bind(harness.pg)
      mock.method(harness.pg, 'query', async (statement: string, params?: unknown[], options?: unknown) => {
        // Simula indisponibilidade nas duas tentativas do antigo UPDATE
        // separado. O upsert principal e as operações de opt-out estão saudáveis.
        if (statement.startsWith('update "recovery_leads" set ') && /"(?:ctwa_clid|raw_payload)" = /.test(statement)) {
          throw Object.assign(new Error('connection terminated unexpectedly'), { code: '08006' })
        }
        return query(statement, params, options)
      })
      const request = () => buildSignedMetaRequest({
        from: phone,
        wamid,
        text: scenario.text,
        referral: { source_type: 'ad', source_id: adId, ctwa_clid: clid },
      })

      const response = await whatsappRoute.POST(request())
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { ok: true, [scenario.result]: true })
      const lead = await capturedLead(phone)
      assert.equal(lead.whatsapp_consent_status, scenario.consent)
      assert.equal(lead.bot_paused, true)
      assert.equal(lead.bot_paused_by, scenario.pausedBy)
      assert.deepEqual((await harness.pg.query(
        'SELECT status FROM message_jobs WHERE lead_id = $1 ORDER BY message_order', [id],
      )).rows, [
        { status: 'cancelled' },
        { status: scenario.result === 'optedOut' ? 'cancelled' : 'processing' },
      ])
      assert.deepEqual((await harness.pg.query(
        "SELECT type FROM sac_audit_events WHERE lead_id = $1 AND type = 'whatsapp_opted_out'", [id],
      )).rows, scenario.result === 'optedOut' ? [{ type: 'whatsapp_opted_out' }] : [])
      assert.equal(lead.meta_ad_id, adId)
      assert.equal(lead.ctwa_clid, clid)
      assert.equal((lead.referral as Record<string, unknown>).source_id, adId)

      const duplicate = await whatsappRoute.POST(request())
      assert.equal(duplicate.status, 200)
      assert.deepEqual(await duplicate.json(), { ok: true, duplicate: true })
      assert.deepEqual(await capturedLead(phone), lead)
      assert.deepEqual(await inboundMessages(phone), [{ external_id: wamid, content: scenario.text }])
    })
  }

  test('A mantém a atribuição quando B chega antes de o upsert de A retornar', async () => {
    const phone = '5511999990122'
    const delivery = (label: 'A' | 'B', adId: string) => buildSignedMetaRequest({
      from: phone,
      wamid: `wamid.ctwa.concurrent.${label}`,
      text: `Mensagem ${label}`,
      referral: { source_type: 'ad', source_id: adId, headline: `Título ${label}`, ctwa_clid: `CLID-${label}` },
    })
    let beforeB: Record<string, unknown> | undefined
    let responseB: Response | undefined
    afterNextLeadUpsert(async () => {
      beforeB = await capturedLead(phone)
      responseB = await whatsappRoute.POST(delivery('B', '120299600000122'))
    })

    const responseA = await whatsappRoute.POST(delivery('A', '120299600000121'))
    assert.equal(responseA.status, 200)
    assert.equal(responseB?.status, 200)
    assert.ok(beforeB)
    assert.equal(beforeB.meta_ad_id, '120299600000121')
    assert.equal(beforeB.ctwa_clid, 'CLID-A')
    assert.equal((beforeB.referral as Record<string, unknown>).headline, 'Título A')

    const finalLead = await capturedLead(phone)
    assert.equal(finalLead.meta_ad_id, '120299600000121')
    assert.equal(finalLead.ctwa_clid, 'CLID-A')
    assert.equal(finalLead.ad_name, 'Título A')
    assert.deepEqual(finalLead.referral, beforeB.referral)
    const [click] = finalLead.referral_history as Array<Record<string, unknown>>
    assert.equal(click.source_id, '120299600000122')
    assert.equal(click.headline, 'Título B')
    assert.equal(click.has_clid, true)
    assert.equal(click.ctwa_clid, undefined)
    assert.ok(Number.isFinite(Date.parse(String(click.captured_at))))

    const { rows: audit } = await harness.pg.query(
      `SELECT payload->>'metaAdId' AS ad_id, payload->'createdLead' AS created_lead
         FROM sac_audit_events WHERE type = 'whatsapp_inbound_referral_check' AND lead_id = $1 ORDER BY id`,
      [finalLead.id],
    )
    assert.deepEqual(audit, [
      { ad_id: '120299600000122', created_lead: false },
      { ad_id: '120299600000121', created_lead: true },
    ])
    assert.deepEqual(await inboundMessages(phone), [
      { external_id: 'wamid.ctwa.concurrent.B', content: 'Mensagem B' },
      { external_id: 'wamid.ctwa.concurrent.A', content: 'Mensagem A' },
    ])
  })

  test('webhook preenche dados no referral enriquecido com mesmo ID e preserva o bloco legado sem ID', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    await harness.pg.exec('DELETE FROM whatsapp_messages')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // 4A: lead antigo só com meta_ad_id enriquecido pelo cron e depois clicado no mesmo anúncio
    await db.insert(recoveryLeads).values({
      id: 801,
      companyId: 1,
      phone: '5511999990088',
      name: 'Lead Enriquecido',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '10102030',
      createdAt: new Date('2026-12-13T08:00:00Z'),
    })

    await adJobMod.runAdAttributionJob({
      fetchAttribution: async () => ({
        ok: true,
        adId: '10102030',
        adName: 'Anúncio teste',
        adsetId: '10102031',
        adsetName: 'Conjunto teste',
        campaignId: '10102032',
        campaignName: 'Campanha teste',
        urlTags: null,
        urlTagsResolved: null,
        utm: {},
        dinamico: false,
      }),
    })

    const enriched = (await harness.pg.query(
      `SELECT raw_payload FROM recovery_leads WHERE id = 801`,
    )).rows[0]
    assert.equal(((enriched.raw_payload as Record<string, unknown>).referral as Record<string, unknown>).source_id, '10102030')

    const resAfterEnrich = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990088',
      wamid: 'wamid.review.capture.4a',
      referral: {
        source_type: 'ad',
        source_id: '10102030',
        ctwa_clid: 'TESTE-CLIQUE',
        headline: 'Criativo teste',
      },
    }))
    assert.equal(resAfterEnrich.status, 200)
    const after4a = (await harness.pg.query(
      `SELECT ctwa_clid, raw_payload FROM recovery_leads WHERE id = 801`,
    )).rows[0]
    assert.equal(after4a.ctwa_clid, 'TESTE-CLIQUE')
    const ref4a = (after4a.raw_payload as Record<string, unknown>).referral as Record<string, unknown>
    assert.equal(ref4a.source_id, '10102030')
    assert.equal(ref4a.campaign_name, 'Campanha teste')
    assert.equal(ref4a.headline, 'Criativo teste')

    // 4B: o JSON legado sem ID é preservado; o clique vai para o histórico.
    await db.insert(recoveryLeads).values({
      id: 802,
      companyId: 1,
      phone: '5511999990089',
      name: 'Lead Legado Sem SourceId',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '10102040',
      rawPayload: { referral: { campaign_name: 'Campanha Legada', resolved_at: '2026-12-01T00:00:00.000Z' } },
      createdAt: new Date('2026-12-13T08:05:00Z'),
    })
    // O ID da coluna não serve como prova da origem desse bloco de JSON.
    await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990089',
      wamid: 'wamid.review.capture.4b.same',
      referral: { source_type: 'ad', source_id: '10102040', ctwa_clid: 'TESTE-CLIQUE-LEGADO', headline: 'Criativo legado' },
    }))
    const after4b = (await harness.pg.query(`SELECT ctwa_clid, raw_payload FROM recovery_leads WHERE id = 802`)).rows[0]
    assert.equal(after4b.ctwa_clid, null)
    const ref4b = (after4b.raw_payload as Record<string, unknown>).referral as Record<string, unknown>
    assert.equal(ref4b.campaign_name, 'Campanha Legada')
    assert.equal(ref4b.source_id, undefined)
    assert.equal(((after4b.raw_payload as Record<string, unknown>).referral_history as Record<string, unknown>[])[0].source_id, '10102040')
  })

  test('[Codex R2-1] segundo clique parcial do mesmo anúncio preserva título/descrição/imagem e mantém has_clid=true quando CLID segue salvo', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    await harness.pg.exec('DELETE FROM whatsapp_messages')

    // Clique 1: referral completo com título, descrição, imagem e ctwa_clid
    const res1 = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990091',
      wamid: 'wamid.r2.partial.1',
      name: 'Clara Parcial Teste',
      referral: {
        source_type: 'ad',
        source_id: '120299100000001',
        headline: 'Título Completo R2',
        body: 'Descrição Completa R2',
        source_url: 'https://fb.me/r2-completo',
        media_type: 'image',
        image_url: 'https://cdn.exemplo.invalid/r2-imagem.jpg',
        thumbnail_url: 'https://cdn.exemplo.invalid/r2-thumb.jpg',
        ctwa_clid: 'CLID-R2-PRESERVAR',
      },
    }))
    assert.equal(res1.status, 200)

    // Clique 2: mesmo anúncio, mas payload parcial (sem headline, body, imagem nem ctwa_clid)
    const res2 = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990091',
      wamid: 'wamid.r2.partial.2',
      referral: {
        source_type: 'ad',
        source_id: '120299100000001',
      },
    }))
    assert.equal(res2.status, 200)

    const row = (await harness.pg.query(
      `SELECT ctwa_clid, raw_payload FROM recovery_leads WHERE company_id = 1 AND phone = '5511999990091'`,
    )).rows[0]
    assert.equal(row.ctwa_clid, 'CLID-R2-PRESERVAR')
    const ref = (row.raw_payload as Record<string, unknown>).referral as Record<string, unknown>
    assert.equal(ref.headline, 'Título Completo R2')
    assert.equal(ref.body, 'Descrição Completa R2')
    assert.equal(ref.source_url, 'https://fb.me/r2-completo')
    assert.equal(ref.media_type, 'image')
    assert.equal(ref.image_url, 'https://cdn.exemplo.invalid/r2-imagem.jpg')
    assert.equal(ref.thumbnail_url, 'https://cdn.exemplo.invalid/r2-thumb.jpg')
    assert.equal(ref.has_clid, true)
  })

  for (const [index, scenario] of [
    {
      name: 'URL legada',
      referral: { anuncio_id: '120299600000098', url: 'https://exemplo.invalid/?utm_content=original' },
      savedClid: 'CLIQUE-ORIGINAL',
      utmContent: null,
    },
    {
      name: 'URL canônica',
      referral: { source_type: 'ad', source_id: '120299600000098', source_url: 'https://exemplo.invalid/?utm_content=original' },
      savedClid: 'CLIQUE-ORIGINAL',
      utmContent: null,
    },
    {
      name: 'UTM na coluna sem referral',
      referral: null,
      savedClid: null,
      utmContent: 'original',
    },
    {
      name: 'apenas a fonte original de UTM',
      referral: null,
      savedClid: null,
      utmContent: null,
      trackingSource: 'fonte-original',
    },
    {
      name: 'URL legada com source_url preenchido por uma versão anterior',
      referral: {
        anuncio_id: '120299600000098',
        url: 'https://exemplo.invalid/?utm_content=original',
        source_url: 'https://exemplo.invalid/?utm_content=reclique-anterior',
      },
      savedClid: null,
      utmContent: null,
    },
  ].entries()) {
    test(`reclique no mesmo anúncio vai ao histórico quando já existe ${scenario.name}`, async () => {
      const phone = `551199998093${index}`
      const adId = '120299600000098'
      const [original] = (await harness.pg.query(
        `INSERT INTO recovery_leads (company_id, phone, platform, tracking_source, meta_ad_id, ctwa_clid, utm_content, raw_payload)
         VALUES (1, $1, 'sac', $2, $3, $4, $5, $6::jsonb)
         RETURNING id, tracking_source, meta_ad_id, ad_name, ctwa_clid, utm_medium, utm_content`,
        [phone, scenario.trackingSource ?? 'meta_ads', adId, scenario.savedClid, scenario.utmContent,
          scenario.referral && JSON.stringify({ referral: scenario.referral })],
      )).rows
      const messageId = `wamid.reclique.atribuicao-original.${index}`
      const response = await whatsappRoute.POST(buildSignedMetaRequest({
        from: phone,
        wamid: messageId,
        referral: {
          source_type: 'ad', source_id: adId, ctwa_clid: 'CLIQUE-POSTERIOR',
          headline: 'Título posterior', source_url: 'https://exemplo.invalid/?utm_content=posterior',
        },
      }))
      assert.equal(response.status, 200)
      const [saved] = (await harness.pg.query(
        `SELECT id, tracking_source, meta_ad_id, ad_name, ctwa_clid, utm_medium, utm_content,
                raw_payload->'referral' AS referral, raw_payload->'referral_history' AS history
           FROM recovery_leads WHERE id = $1`, [original.id],
      )).rows as Array<Record<string, unknown> & { history: Array<{ message_id: string; has_clid: boolean; ctwa_clid?: string }> }>
      const { referral, history, ...columns } = saved
      const { utm } = await readV1Attribution(Number(original.id))
      assert.deepEqual(utm, scenario.trackingSource ? { utm_source: scenario.trackingSource } : {
        ...(scenario.utmContent && { utm_source: 'meta_ads' }), utm_content: 'original',
      })
      assert.deepEqual(columns, original)
      assert.deepEqual(referral, scenario.referral)
      assert.equal(history.length, 1)
      assert.equal(history[0].message_id, messageId)
      assert.equal(history[0].has_clid, true)
      assert.equal(history[0].ctwa_clid, undefined)
    })
  }

  test('clique sem ID e com outro CLID vai ao histórico e preserva a atribuição principal', async () => {
    const phone = '5511999990097'
    const click = (suffix: string, referral: Record<string, unknown>) => whatsappRoute.POST(buildSignedMetaRequest({
      from: phone, wamid: `wamid.sem-id.clid-distinto.${suffix}`, referral: { source_type: 'ad', ...referral },
    }))
    assert.equal((await click('A', { body: 'Texto A', ctwa_clid: 'CLIQUE-A' })).status, 200)
    const readAttribution = async () => (await harness.pg.query(
      `SELECT meta_ad_id, ad_name, ctwa_clid, tracking_source, utm_medium, utm_campaign, utm_content, utm_term, utm_placement,
              raw_payload - 'referral_history' AS raw_payload, raw_payload->'referral_history' AS referral_history
         FROM recovery_leads WHERE company_id = 1 AND phone = $1`,
      [phone],
    )).rows[0]
    await harness.pg.query(
      `UPDATE recovery_leads SET utm_medium = NULL, utm_campaign = 'campanha-teste',
              utm_content = 'conteudo-teste', utm_term = 'termo-teste', utm_placement = 'posicao-teste'
         WHERE company_id = 1 AND phone = $1`,
      [phone],
    )
    const { referral_history: firstHistory, ...first } = await readAttribution()
    assert.equal(firstHistory, null)
    assert.equal(first.meta_ad_id, null)
    assert.equal(first.ad_name, null)
    assert.equal(first.ctwa_clid, 'CLIQUE-A')
    const image = 'https://cdn.exemplo.invalid/imagem-b.jpg'
    assert.equal((await click('B', { headline: 'Título B', image_url: image, body: 'Texto B', ctwa_clid: 'CLIQUE-B' })).status, 200)
    const { referral_history: history, ...second } = await readAttribution()
    assert.deepEqual(second, first)
    assert.ok(Array.isArray(history))
    assert.equal(history.length, 1)
    const [{ captured_at: capturedAt, ...entry }] = history
    assert.ok(Number.isFinite(Date.parse(capturedAt)))
    assert.deepEqual(entry, {
      source_id: null, source_type: 'ad', headline: 'Título B', image_url: image,
      has_clid: true, message_id: 'wamid.sem-id.clid-distinto.B',
    })
  })

  test('clique sem CLID e sem ID só preenche o principal quando o lead está sem atribuição', async () => {
    const image = 'https://cdn.exemplo.invalid/clique-sem-identificadores.jpg'
    for (const [index, seed] of [
      { clid: 'PRIMEIRO-CLIQUE', campaign: null, payload: { referral: { source_type: 'ad', body: 'Texto original' } } },
      { clid: 'APENAS-COLUNA', campaign: null, payload: null },
      { clid: null, campaign: 'Campanha original', payload: null },
      { clid: null, campaign: null, payload: [{ attribution: { utm_source: 'busca-teste' } }] },
      { clid: null, campaign: null, payload: null },
    ].entries()) {
      const phone = `551199998091${index}`
      const messageId = `wamid.sem-identificadores.${index}`
      await harness.pg.query(
        `INSERT INTO recovery_leads (company_id, phone, platform, channel, event_type, tracking_source, ctwa_clid, utm_campaign, raw_payload)
         VALUES (1, $1, 'sac', 'whatsapp', 'atendimento', 'whatsapp_direto', $2, $3, $4::jsonb)`,
        [phone, seed.clid, seed.campaign, seed.payload && JSON.stringify(seed.payload)],
      )
      const readAttribution = async () => (await harness.pg.query(
        `SELECT tracking_source, utm_medium, utm_campaign, meta_ad_id, ad_name, ctwa_clid, raw_payload
           FROM recovery_leads WHERE company_id = 1 AND phone = $1`, [phone],
      )).rows[0]
      const { raw_payload: beforePayload, ...beforeColumns } = await readAttribution()
      const response = await whatsappRoute.POST(buildSignedMetaRequest({
        from: phone, wamid: messageId,
        referral: { source_type: 'ad', headline: 'Título novo', body: 'Texto novo', image_url: image },
      }))
      assert.equal(response.status, 200)
      const { raw_payload: afterPayload, ...afterColumns } = await readAttribution()
      if (seed.clid || seed.campaign || seed.payload) {
        assert.deepEqual(afterColumns, beforeColumns)
        const { referral_history: history, ...main } = Array.isArray(afterPayload) ? afterPayload.at(-1) : afterPayload
        if (Array.isArray(beforePayload)) {
          assert.ok(Array.isArray(afterPayload))
          assert.deepEqual(afterPayload.slice(0, -1), beforePayload)
        }
        assert.deepEqual(main, Array.isArray(beforePayload) ? {} : beforePayload ?? {})
        assert.equal(history.length, 1)
        assert.equal(history[0].message_id, messageId)
        assert.equal(history[0].image_url, image)
        assert.equal(history[0].headline, 'Título novo')
      } else {
        assert.equal(afterColumns.utm_medium, 'whatsapp')
        assert.equal(afterColumns.ad_name, 'Título novo')
        assert.equal((afterPayload as { referral: { image_url: string } }).referral.image_url, image)
        assert.equal((afterPayload as { referral_history?: unknown }).referral_history, undefined)
      }
    }
  })

  test('CLID legado do referral também impede a mistura de cliques sem ID de anúncio', async () => {
    const original = { source_type: 'ad', body: 'Texto original', ctwa_clid: 'CLID-LEGADO-A' }
    for (const [index, { candidateClid, columnClid }] of [
      { candidateClid: 'CLID-LEGADO-B', columnClid: null },
      { candidateClid: 'CLID-LEGADO-C', columnClid: 'CLID-LEGADO-C' },
      { candidateClid: original.ctwa_clid, columnClid: null },
    ].entries()) {
      const phone = `551199998092${index}`
      const payload = candidateClid !== original.ctwa_clid ? [{ conservar: true }, { referral: original }] : { referral: original }
      await harness.pg.query(
        `INSERT INTO recovery_leads (company_id, phone, platform, channel, event_type, raw_payload, ctwa_clid)
         VALUES (1, $1, 'sac', 'whatsapp', 'atendimento', $2::jsonb, $3)`, [phone, JSON.stringify(payload), columnClid],
      )
      const image = 'https://cdn.exemplo.invalid/clique-legado.jpg'
      const response = await whatsappRoute.POST(buildSignedMetaRequest({
        from: phone, wamid: `wamid.clid-legado.${index}`,
        referral: { source_type: 'ad', ctwa_clid: candidateClid, headline: 'Título novo', image_url: image },
      }))
      assert.equal(response.status, 200)
      const [row] = (await harness.pg.query(
        'SELECT raw_payload, ctwa_clid, ad_name, utm_medium FROM recovery_leads WHERE company_id = 1 AND phone = $1', [phone],
      )).rows
      if (candidateClid !== original.ctwa_clid) {
        assert.equal(row.ctwa_clid, columnClid)
        assert.equal(row.ad_name, null)
        assert.equal(row.utm_medium, null)
        assert.ok(Array.isArray(row.raw_payload))
        assert.deepEqual(row.raw_payload.slice(0, -1), payload)
        const [click] = row.raw_payload.at(-1).referral_history
        assert.equal(click.has_clid, true)
        assert.equal(click.ctwa_clid, undefined)
        assert.equal(click.image_url, image)
      } else {
        const main = row.raw_payload as { referral: Record<string, unknown>; referral_history?: unknown }
        assert.equal(row.ctwa_clid, candidateClid)
        assert.equal(main.referral.body, original.body)
        assert.equal(main.referral.image_url, image)
        assert.equal(main.referral_history, undefined)
      }
    }
  })

  test('segundo clique sem ID e com o mesmo CLID preenche lacunas e preserva o restante', async () => {
    const phone = '5511999990095'
    const click = (suffix: string, referral: Record<string, unknown>) => whatsappRoute.POST(buildSignedMetaRequest({
      from: phone, wamid: `wamid.sem-id.${suffix}`, referral: { source_type: 'ad', ...referral },
    }))
    const clid = 'CLID-FICTICIO-SEM-ID'
    assert.equal((await click('1', { body: 'Oferta original', ctwa_clid: clid })).status, 200)
    const first = await capturedLead(phone)
    assert.equal(first.ad_name, null)
    const image = 'https://cdn.exemplo.invalid/mesmo-clique.jpg'
    assert.equal((await click('2', { headline: 'Título recebido depois', body: 'Outro texto', image_url: image, ctwa_clid: clid })).status, 200)
    const second = await capturedLead(phone)
    assert.equal(second.meta_ad_id, null)
    assert.equal(second.ad_name, 'Título recebido depois')
    assert.equal(second.ctwa_clid, first.ctwa_clid)
    assert.deepEqual(second.referral, { ...(first.referral as object), headline: 'Título recebido depois', image_url: image })
    assert.equal(second.referral_history, null)

    assert.equal((await click('3', { source_id: '120299600000095', headline: 'Novo anúncio' })).status, 200)
    const third = await capturedLead(phone)
    assert.equal(third.meta_ad_id, null)
    assert.equal(third.ad_name, second.ad_name)
    assert.deepEqual(third.referral, second.referral)
    assert.equal((third.referral_history as Record<string, unknown>[])[0].source_id, '120299600000095')
  })

  test('post depois de anúncio preserva o ID e o bloco ativo mesmo quando o número coincide', async () => {
    const phone = '5511999990096'
    const adId = '120299600000096'
    const click = (suffix: string, referral: Record<string, unknown>) => whatsappRoute.POST(buildSignedMetaRequest({
      from: phone, wamid: `wamid.post.${suffix}`, referral,
    }))
    assert.equal((await click('ad', { source_type: 'ad', source_id: adId })).status, 200)
    const first = await capturedLead(phone)
    for (const sourceId of [adId, '120299600009996']) {
      const post = await click(sourceId, {
        source_type: 'post', source_id: sourceId, headline: 'Título de post', ctwa_clid: 'CLID-FICTICIO-POST',
      })
      assert.equal(post.status, 200)
    }
    const after = await capturedLead(phone)
    assert.equal(after.meta_ad_id, adId)
    assert.equal(after.ad_name, null)
    assert.equal(after.ctwa_clid, null)
    assert.deepEqual(after.referral, first.referral)
    const history = after.referral_history as Record<string, unknown>[]
    assert.deepEqual(history.map(item => [item.source_id, item.source_type, item.headline]), [
      ['120299600009996', 'post', 'Título de post'], [adId, 'post', 'Título de post'],
    ])
  })

  test('webhook grava o referral e preserva raw_payload legado de texto e de número', async () => {
    const adId = '120299600000104'
    for (const [phone, rawPayload] of [['5511999990101', 'payload legado'], ['5511999990102', 0]] as const) {
      await harness.pg.query(
        `INSERT INTO recovery_leads (company_id, phone, platform, channel, event_type, tracking_source, raw_payload)
         VALUES (1, $1, 'sac', 'whatsapp', 'atendimento', 'whatsapp_direto', $2::jsonb)`,
        [phone, JSON.stringify(rawPayload)],
      )
      for (const click of [1, 2]) {
        assert.equal((await whatsappRoute.POST(buildSignedMetaRequest({
          from: phone,
          wamid: `wamid.r6.scalar.${phone}.${click}`,
          referral: { source_type: 'ad', source_id: adId, body: `Descrição ${click}` },
        }))).status, 200)
        const { rows } = await harness.pg.query(
          `SELECT raw_payload FROM recovery_leads WHERE company_id = 1 AND phone = $1`, [phone],
        )
        const payload = rows[0].raw_payload as Record<string, unknown>
        assert.equal(payload.original_payload, rawPayload)
        const referral = payload.referral as Record<string, unknown>
        assert.equal(referral.source_id, adId)
        assert.equal(referral.body, 'Descrição 1')
      }
    }
  })

  test('lead legado conserva campanha, conjunto, UTMs e estado do cron ao receber outros anúncios', async () => {
    const phone = '5511999990186'
    const adId = '120299600000186'
    await harness.pg.query(
      `INSERT INTO recovery_leads (company_id, phone, platform, channel, event_type, tracking_source,
        meta_ad_id, ad_name, ctwa_clid, meta_campaign_id, meta_adset_id, adset_name, utm_campaign,
        utm_content, utm_term, utm_placement, ad_attribution_synced_at, ad_attribution_attempts,
        ad_attribution_last_error, raw_payload)
       VALUES (1, $1, 'sac', 'whatsapp', 'atendimento', 'meta_ads', $2, 'Nome original', 'CLID-FICTICIO-A',
         '55501', '55502', 'Conjunto original', 'Campanha original', 'Conteúdo original', 'Termo original',
         'Placement original', '2026-12-10T09:00:00Z', 2, 'Estado anterior',
         '{"attribution":{"origem":"legada"},"flag":true}'::jsonb)`, [phone, adId],
    )
    const fields = async () => (await harness.pg.query(
      `SELECT tracking_source, meta_ad_id, ad_name, ctwa_clid, meta_campaign_id, meta_adset_id, adset_name,
              utm_medium, utm_campaign, utm_content, utm_term, utm_placement, ad_attribution_synced_at,
              ad_attribution_attempts, ad_attribution_last_error, raw_payload - 'referral_history' AS main
         FROM recovery_leads WHERE company_id = 1 AND phone = $1`, [phone],
    )).rows[0]
    const before = await fields()
    for (const sourceId of ['120299600000182', '120299600000183', '120299600000184', '120299600000185']) {
      const request = () => buildSignedMetaRequest({
        from: phone, wamid: `wamid.divergente.${sourceId}`,
        referral: { source_type: 'ad', source_id: sourceId, headline: `Título ${sourceId}`, ctwa_clid: `CLID-FICTICIO-${sourceId}` },
      })
      assert.equal((await whatsappRoute.POST(request())).status, 200)
      assert.deepEqual(await fields(), before)
      assert.equal((await whatsappRoute.POST(request())).status, 200)
    }
    const final = await capturedLead(phone)
    const history = final.referral_history as Record<string, unknown>[]
    assert.deepEqual(history.map(item => item.source_id), ['120299600000185', '120299600000184', '120299600000183'])
    assert.equal(history[0].headline, 'Título 120299600000185')
    assert.equal(history[0].has_clid, true)
    assert.equal(history[0].ctwa_clid, undefined)
    assert.ok(Number.isFinite(Date.parse(String(history[0].captured_at))))
  })

  test('falha de banco no upsert segue o erro normal e a reentrega grava lead, mensagem e atribuição', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    await harness.pg.exec('DELETE FROM whatsapp_messages')

    const phone = '5511999990100'
    const wamid = 'wamid.ctwa.transient.001'
    const adId = '120299600000100'
    const clid = 'CLID-TRANSITORIO-FICTICIO'
    const headline = 'Título Transitório Fictício'
    const text = 'Pare'
    const logged: unknown[][] = []
    mock.method(console, 'error', (...args: unknown[]) => { logged.push(args) })
    const request = () => buildSignedMetaRequest({
      from: phone,
      wamid,
      text,
      referral: { source_type: 'ad', source_id: adId, headline, ctwa_clid: clid },
    })

    // Erro do banco ao finalizar o INSERT, com ou sem parâmetros CTWA.
    // O próprio banco precisa desfazer a gravação que chegou a executar.
    await harness.pg.exec(`
      CREATE FUNCTION reject_test_lead_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'connection failure: % %', NEW.ctwa_clid, NEW.ad_name USING ERRCODE = '08006';
      END
      $$;
      CREATE TRIGGER reject_test_lead_insert AFTER INSERT ON recovery_leads
      FOR EACH ROW WHEN (NEW.phone = '5511999990100')
      EXECUTE FUNCTION reject_test_lead_insert();
    `)
    try {
      const plain = await whatsappRoute.POST(buildSignedMetaRequest({ from: phone, wamid, text }))
      const ctwa = await whatsappRoute.POST(request())
      assert.equal(plain.status, 500)
      assert.equal(ctwa.status, plain.status)
      assert.deepEqual(await ctwa.json(), await plain.json())
      assert.deepEqual(await inboundMessages(phone), [])
      assert.deepEqual((await harness.pg.query(
        'SELECT id FROM recovery_leads WHERE company_id = 1 AND phone = $1', [phone],
      )).rows, [])
      assert.equal(logged.length, 2)
      const [context, ...details] = logged[1]
      const log = format(context, ...details)
      assert.match(log, /whatsapp webhook error:/)
      assert.match(log, /08006/)
      assert.equal(log.includes(clid), false)
      assert.equal(log.includes(headline), false)
    } finally {
      await harness.pg.exec('DROP TRIGGER reject_test_lead_insert ON recovery_leads; DROP FUNCTION reject_test_lead_insert()')
    }

    const retry = await whatsappRoute.POST(request())
    assert.equal(retry.status, 200)
    assert.deepEqual(await retry.json(), { ok: true, optedOut: true })
    const lead = await capturedLead(phone)
    assert.equal(lead.whatsapp_consent_status, 'opted_out')
    assert.equal(lead.bot_paused, true)
    assert.equal(lead.meta_ad_id, adId)
    assert.equal(lead.ctwa_clid, clid)
    assert.equal((lead.referral as Record<string, unknown>).source_id, adId)
    assert.deepEqual(await inboundMessages(phone), [{ external_id: wamid, content: text }])

    mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
      id: adId,
      name: 'Anúncio Recuperado Pós-Queda',
      account_id: '111222333',
      campaign: { id: 'CP6', name: 'Campanha R6' },
      adset: { id: 'AS6', name: 'Conjunto R6' },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const jobRes = await adJobMod.runAdAttributionJob()
    assert.equal(jobRes.candidates, 1)
    assert.equal(jobRes.resolved, 1)
  })

  test('webhook assinado sanitiza URLs do primeiro clique e do histórico antes de gravar', async () => {
    const phone = '5511999991100'
    for (const [suffix, prefix] of ['primeiro', 'posterior'].entries()) {
      const response = await whatsappRoute.POST(buildSignedMetaRequest({
        from: phone,
        wamid: `wamid.ctwa.privacidade.${prefix}`,
        referral: {
          source_type: 'ad',
          source_id: `12029960000110${suffix}`,
          ctwa_clid: `CLID-INTERNO-${prefix}`,
          ...referralUrls(prefix, true),
        },
      }))
      assert.equal(response.status, 200)
      assert.doesNotMatch(await response.text(), URL_PRIVACY_PATTERN)
    }

    const lead = await capturedLead(phone)
    assert.equal(lead.ctwa_clid, 'CLID-INTERNO-primeiro')
    const main = lead.referral as Record<string, unknown>
    const [history] = lead.referral_history as Record<string, unknown>[]
    assertReferralUrls(main, 'primeiro')
    assertReferralUrls(history, 'posterior')
    assert.equal(history.has_clid, true)
    assert.doesNotMatch(JSON.stringify([main, history]), URL_PRIVACY_PATTERN)
    assert.doesNotMatch(JSON.stringify([main, history]), /CLID-INTERNO-/)
  })

  test('rotas do painel e v1 sanitizam o referral e o histórico legados em todas as respostas de lead', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }
    const id = 1101
    const phone = '5511999991101'
    const secretClid = 'CLID-SECRETO-NAO-VAZAR-NAVEGADOR-999'
    const legacyClid = 'CLID-FICTICIO-NO-HISTORICO'
    const rawPayload = [
      { integracao: { url: 'https://exemplo.invalid/fora-do-referral?campo=preservado' } },
      { referral: { source_id: '120299600001101', has_clid: true, ...referralUrls('principal', true) } },
      { referral_history: [
        { source_id: '120299600001102', ctwa_clid: legacyClid, ...referralUrls('historico', true) },
        { image_url: 'data:image/png;base64,AAAA', video_url: 'ftp://exemplo.invalid/privado' },
      ] },
    ]

    await db.insert(recoveryLeads).values({
      id, companyId: 1, phone, name: 'Julia Privacidade Clid', platform: 'sac', channel: 'whatsapp',
      eventType: 'atendimento', trackingSource: 'meta_ads', pipelineStage: 'novo_contato',
      metaAdId: '120299600001101', ctwaClid: secretClid, rawPayload, createdAt: new Date('2026-12-13T10:00:00Z'),
    })

    const idOrSlug = 'empresa-alfa-teste'
    const params = { params: Promise.resolve({ idOrSlug, leadId: String(id) }) }
    const companyParams = { params: Promise.resolve({ idOrSlug }) }
    const v1 = `/api/v1/companies/${idOrSlug}`
    const request = (pathname: string, method = 'GET', body?: Record<string, unknown>) => new NextRequest(
      'http://localhost' + pathname,
      { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) },
    )
    const single = (body: { lead: { rawPayload: typeof rawPayload } }) => body.lead
    const list = (body: Array<{ rawPayload: typeof rawPayload }>) => body[0]
    const cases = [
      { route: 'GET painel lead', run: () => leadByIdRoute.GET(request(`/api/leads/${id}`), params), lead: (body: ReturnType<typeof single>) => body },
      { route: 'PATCH painel lead', run: () => leadByIdRoute.PATCH(request(`/api/leads/${id}`, 'PATCH', { name: 'Julia Editada' }), params), lead: single },
      { route: 'GET painel lista', run: () => leadsListRoute.GET(request('/api/leads?from=2026-12-01&to=2026-12-31&limit=10')), lead: list },
      { route: 'PATCH painel pipeline', run: () => pipelineLeadRoute.PATCH(request(`/api/pipeline/${id}`, 'PATCH', { notes: 'Observação segura', expectedContextVersion: 1 }), params), lead: single },
      { route: 'PATCH painel inbox', run: () => inboxLeadRoute.PATCH(request(`/api/inbox/${id}`, 'PATCH', { nextAction: 'Retornar amanhã', expectedContextVersion: 2 }), params), lead: single },
      { route: 'POST painel assumir atendimento', run: () => inboxClaimRoute.POST(request(`/api/inbox/${id}/claim`, 'POST'), params), lead: single },
      { route: 'POST painel atualizar lead', run: () => leadsListRoute.POST(request('/api/leads', 'POST', { phone, trackingSource: 'meta_ads' })), lead: single },
      { route: 'GET v1 lead', run: () => v1LeadRoute.GET(request(`${v1}/leads/${id}`), params), lead: single },
      { route: 'PATCH v1 lead', run: () => v1LeadRoute.PATCH(request(`${v1}/leads/${id}`, 'PATCH', { name: 'Julia v1' }), params), lead: single },
      { route: 'GET v1 lista', run: () => v1ListRoute.GET(request(`${v1}/leads`), companyParams), lead: (body: { leads: Parameters<typeof list>[0] }) => list(body.leads) },
      { route: 'GET v1 pipeline', run: () => v1PipelineRoute.GET(request(`${v1}/pipeline`), companyParams), lead: (body: { pipeline: { novo_contato: { leads: Parameters<typeof list>[0] } } }) => list(body.pipeline.novo_contato.leads) },
    ]
    for (const { route, run, lead } of cases) {
      const response = await run()
      const body = await response.text()
      assert.equal(response.status, 200, `${route}: ${body}`)
      assert.doesNotMatch(body, URL_PRIVACY_PATTERN, route)
      assert.ok(!body.includes(secretClid) && !body.includes(legacyClid), route)
      const actual = lead(JSON.parse(body)).rawPayload
      assert.deepEqual(actual[0], rawPayload[0], route)
      assert.ok(actual[1].referral, route)
      assert.ok(actual[2].referral_history, route)
      assertReferralUrls(actual[1].referral, 'principal')
      assertReferralUrls(actual[2].referral_history[0], 'historico')
      assert.deepEqual(actual[2].referral_history[1], { image_url: null, video_url: null }, route)
    }
    const attribution = await readV1Attribution(id)
    assert.deepEqual(attribution.utm, { utm_source: 'meta', utm_content: 'principal' })
    assert.doesNotMatch(JSON.stringify(attribution), URL_PRIVACY_PATTERN)

    const created = await v1ListRoute.POST(request(`${v1}/leads`, 'POST', {
      phone: '5511999991102', rawPayload, ctwaClid: secretClid,
    }), companyParams)
    assert.equal(created.status, 201)
    const createdBody = await created.text()
    assert.equal(JSON.parse(createdBody).lead.rawPayload, null)
    assert.doesNotMatch(createdBody, URL_PRIVACY_PATTERN)

    await harness.pg.query(
      "UPDATE recovery_leads SET raw_payload = jsonb_set(raw_payload, '{1,referral,source_url}', to_jsonb($1::text)) WHERE id = $2",
      ['ftp://user:pass@exemplo.invalid/?utm_content=protocolo-invalido', id],
    )
    mock.method(globalThis, 'fetch', async () => Response.json({
      id: '120299600001101', account_id: '111222333', name: 'Criativo fictício',
    }))
    assert.deepEqual((await readV1Attribution(id)).utm, {})
  })
})

describe('runAdAttributionJob: lote, deduplicação, erros permanentes e 429', () => {
  test('cron sanitiza URLs legadas na gravação e reprocessa payload alterado pelo webhook', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const id = 1104
    const phone = '5511999991104'
    const adId = '120299600001104'
    const dirty = referralUrls('legado', true)
    await harness.pg.query(
      `INSERT INTO recovery_leads (id, company_id, phone, platform, tracking_source, meta_ad_id, ctwa_clid, raw_payload)
       VALUES ($1, 1, $2, 'sac', 'meta_ads', $3, 'CLID-INTERNO-LEGADO',
          jsonb_build_array(
            jsonb_build_object('numero_legado', 9007199254740993),
            jsonb_build_object('referral', $4::jsonb),
            jsonb_build_object('referral_history', jsonb_build_array($5::jsonb))
          ))`,
      [id, phone, adId, JSON.stringify({ source_id: adId, url: dirty.source_url, ...dirty }), JSON.stringify(referralUrls('historico', true))],
    )
    const query = harness.pg.query.bind(harness.pg)
    let raced = false
    mock.method(harness.pg, 'query', async (statement: string, params?: unknown[], options?: unknown) => {
      if (!raced && statement.startsWith('update "recovery_leads"') && statement.includes('"raw_payload" =')) {
        raced = true
        const response = await whatsappRoute.POST(buildSignedMetaRequest({
          from: phone,
          wamid: 'wamid.ctwa.privacidade.concorrente',
          referral: { source_type: 'ad', source_id: '120299600001105', ...referralUrls('concorrente', true) },
        }))
        assert.equal(response.status, 200)
      }
      return query(statement, params, options)
    })
    const fetchAttribution = async () => ({
      ok: true as const, adId, adName: 'Criativo fictício',
      adsetId: null, adsetName: null, campaignId: '238501104', campaignName: 'Campanha fictícia',
      urlTags: PRIVATE_URL_QUERY, urlTagsResolved: PRIVATE_URL_QUERY, utm: {}, dinamico: false,
    })

    assert.equal((await adJobMod.runAdAttributionJob({ fetchAttribution })).resolved, 0)
    assert.equal(raced, true)
    assert.equal((await adJobMod.runAdAttributionJob({ fetchAttribution })).resolved, 1)
    const [row] = (await harness.pg.query(
      "SELECT ctwa_clid, raw_payload, raw_payload #>> '{0,numero_legado}' AS numero_legado FROM recovery_leads WHERE id = $1",
      [id],
    )).rows
    assert.equal(row.ctwa_clid, 'CLID-INTERNO-LEGADO')
    assert.equal(row.numero_legado, '9007199254740993')
    const payload = row.raw_payload as Array<Record<string, unknown>>
    const main = payload[1].referral as Record<string, unknown>
    const [newClick, historicalClick] = payload[2].referral_history as Record<string, unknown>[]
    assert.equal(main.campaign_id, '238501104')
    assert.equal(main.url, referralUrls('legado', false).source_url)
    assertReferralUrls(main, 'legado')
    assertReferralUrls(newClick, 'concorrente')
    assertReferralUrls(historicalClick, 'historico')
    assert.doesNotMatch(JSON.stringify(payload), URL_PRIVACY_PATTERN)
  })

  test('cron marca divergências para revisão e conserva todas as colunas de atribuição e o JSON', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const adId = '120299600000187'
    const otherId = '120299600000188'
    for (const [phone, referral] of [
      ['5511999990187', { source_id: otherId, headline: 'Título de outro anúncio' }],
      ['5511999990188', { headline: 'Título de origem sem ID' }],
      ['5511999990189', { source_id: adId, headline: 'Título original' }],
    ] as const) {
      await harness.pg.query(
        `INSERT INTO recovery_leads (company_id, phone, platform, channel, event_type, tracking_source, meta_ad_id,
           ad_name, ctwa_clid, meta_campaign_id, meta_adset_id, adset_name, utm_campaign, utm_content, utm_term, raw_payload)
         VALUES (1, $1, 'sac', 'whatsapp', 'atendimento', 'meta_ads', $2, 'Título original', 'CLID-FICTICIO',
           '55501', '55502', 'Conjunto original', 'Campanha original', 'Conteúdo original', 'Termo original', $3::jsonb)`,
        [phone, adId, JSON.stringify({ referral, attribution: { origem: 'legada' } })],
      )
    }
    const read = async () => (await harness.pg.query(
      "SELECT to_jsonb(recovery_leads) - 'ad_attribution_last_error' AS lead, ad_attribution_last_error FROM recovery_leads ORDER BY phone",
    )).rows
    const before = await read()
    const fetchAttribution: typeof adsAttrMod.fetchAdAttribution = async (_token, requestedId) => {
      assert.equal(requestedId, adId)
      return {
        ok: true, adId: otherId, adName: 'Outro nome', adsetId: '43210', adsetName: 'Outro conjunto',
        campaignId: '12345', campaignName: 'Outra campanha', urlTags: null, urlTagsResolved: null, utm: {}, dinamico: false,
      }
    }
    const result = await adJobMod.runAdAttributionJob({ fetchAttribution })
    assert.deepEqual(result, { candidates: 3, resolved: 0, failedPermanent: 3, failedRetryable: 0, apiCalls: 1 })
    const after = await read()
    assert.deepEqual(after.map(row => row.lead), before.map(row => row.lead))
    assert.ok(after.every(row => /revisão de atribuição/.test(String(row.ad_attribution_last_error))))
    assert.equal((await adJobMod.runAdAttributionJob({ fetchAttribution })).candidates, 0)
  })

  test('cron só resolve campanha e conjunto coerentes entre colunas, referral e Meta', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const adId = '120299600000190'
    const campaignId = '12345'
    const adsetId = '43210'
    const matching = [campaignId, adsetId]
    const different = ['55501', '55502']
    const blank = [null, null]
    const scenarios = [
      { columns: different, referral: blank, resolves: false },
      { columns: blank, referral: different, resolves: false },
      { columns: different, referral: matching, resolves: false },
      { columns: matching, referral: different, resolves: false },
      { columns: different, referral: different, resolves: false },
      { columns: ['55501', adsetId], referral: matching, resolves: false },
      { columns: matching, referral: [campaignId, '55502'], resolves: false },
      { columns: matching, referral: blank, resolves: true },
      { columns: blank, referral: matching, resolves: true },
      { columns: matching, referral: matching, resolves: true },
      { columns: different, referral: null, resolves: false },
    ]

    for (const [index, scenario] of scenarios.entries()) {
      const [columnCampaign, columnAdset] = scenario.columns
      const [referralCampaign, referralAdset] = scenario.referral ?? blank
      const rawPayload = {
        referral: scenario.referral && {
          source_id: adId, headline: 'Título fictício', campaign_id: referralCampaign, adset_id: referralAdset,
        },
        attribution: { origem: 'legada' },
      }
      await harness.pg.query(
        `INSERT INTO recovery_leads (id, company_id, phone, platform, channel, event_type, meta_ad_id,
          meta_campaign_id, meta_adset_id, raw_payload, ad_attribution_attempts)
         VALUES ($1, 1, $2, 'sac', 'whatsapp', 'atendimento', $3, $4, $5, $6::jsonb, 1)`,
        [1900 + index, `55119999919${String(index).padStart(2, '0')}`, adId, columnCampaign, columnAdset, JSON.stringify(rawPayload)],
      )
    }

    const read = async () => (await harness.pg.query(
      `SELECT to_jsonb(recovery_leads) - 'ad_attribution_last_error' AS lead, ad_attribution_last_error
         FROM recovery_leads ORDER BY id`,
    )).rows
    const prior = await read()
    const fetchAttribution: typeof adsAttrMod.fetchAdAttribution = async (_token, requestedId) => {
      assert.equal(requestedId, adId)
      return {
        ok: true, adId, campaignId, adsetId, adName: 'Criativo fictício',
        campaignName: 'Campanha fictícia', adsetName: 'Conjunto fictício',
        urlTags: null, urlTagsResolved: null, utm: {}, dinamico: false,
      }
    }

    const summary = await adJobMod.runAdAttributionJob({ fetchAttribution })
    const current = await read()
    for (const [index, scenario] of scenarios.entries()) {
      const row = current[index]
      if (scenario.resolves) {
        const lead = row.lead as Record<string, unknown>
        const payload = lead.raw_payload as Record<string, unknown>
        const referral = payload.referral as Record<string, unknown>
        assert.deepEqual([lead.meta_campaign_id, lead.meta_adset_id], matching)
        assert.deepEqual([referral.campaign_id, referral.adset_id], matching)
        assert.equal(referral.headline, 'Título fictício')
        assert.ok(referral.resolved_at)
        assert.ok(lead.ad_attribution_synced_at)
        assert.equal(row.ad_attribution_last_error, null)
      } else {
        assert.deepEqual(row.lead, prior[index].lead, `divergência no cenário ${index}`)
        assert.equal(row.ad_attribution_last_error, 'divergência de IDs de campanha ou conjunto')
      }
    }
    assert.deepEqual(summary, { candidates: 11, resolved: 3, failedPermanent: 8, failedRetryable: 0, apiCalls: 1 })
    assert.equal((await adJobMod.runAdAttributionJob({ fetchAttribution })).candidates, 0)
  })

  test('cron grava o referral e preserva raw_payload legado de texto e de número', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const adId = '120299300000189'
    const leads = [['5511999990188', 'payload legado do cron'], ['5511999990189', 42]] as const
    for (const [phone, rawPayload] of leads) {
      await harness.pg.query(
        `INSERT INTO recovery_leads (company_id, phone, platform, channel, event_type, tracking_source, meta_ad_id, raw_payload)
         VALUES (1, $1, 'sac', 'whatsapp', 'atendimento', 'meta_ads', $2, $3::jsonb)`,
        [phone, adId, JSON.stringify(rawPayload)],
      )
    }

    const result = await adJobMod.runAdAttributionJob({
      fetchAttribution: async (_token, candidateId) => {
        assert.equal(candidateId, adId)
        return {
          ok: true, adId, adName: 'Nome Meta R6', adsetId: 'AS189', adsetName: 'Conjunto 189',
          campaignId: 'CP189', campaignName: 'Campanha 189', urlTags: null, urlTagsResolved: null, utm: {}, dinamico: false,
        }
      },
    })
    assert.equal(result.resolved, leads.length)
    for (const [phone, rawPayload] of leads) {
      const { rows } = await harness.pg.query(
        `SELECT raw_payload FROM recovery_leads WHERE company_id = 1 AND phone = $1`, [phone],
      )
      const payload = rows[0].raw_payload as Record<string, unknown>
      assert.equal(payload.original_payload, rawPayload)
      const referral = payload.referral as Record<string, unknown>
      assert.equal(referral.source_id, adId)
      assert.equal(referral.ad_name, 'Nome Meta R6')
      assert.equal(referral.campaign_id, 'CP189')
    }
  })

  test('webhook e cron preservam os itens do raw_payload array e mesclam um único referral', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const phone = '5511999990190'
    const adId = '120299300000190'
    const originalPayload = [{ attribution: { gclid: 'gclid-ficticio' } }, ['item aninhado'], null, 42]
    const trailingItems: string[] = []
    await harness.pg.query(
      `INSERT INTO recovery_leads (company_id, phone, platform, channel, event_type, tracking_source, raw_payload)
       VALUES (1, $1, 'sac', 'whatsapp', 'atendimento', 'whatsapp_direto', $2::jsonb)`,
      [phone, JSON.stringify(originalPayload)],
    )

    const deliver = (click: number, referral: Record<string, unknown>) => whatsappRoute.POST(buildSignedMetaRequest({
      from: phone,
      wamid: `wamid.ctwa.array.${click}`,
      referral: { source_type: 'ad', source_id: adId, ...referral },
    }))
    const readLead = async () => {
      const [row] = (await harness.pg.query(
        'SELECT ad_name, ctwa_clid, raw_payload FROM recovery_leads WHERE company_id = 1 AND phone = $1', [phone],
      )).rows
      const payload = row.raw_payload
      assert.ok(Array.isArray(payload))
      assert.deepEqual(payload.slice(0, originalPayload.length), originalPayload)
      assert.deepEqual(payload.slice(originalPayload.length + 1), trailingItems)
      return { adName: row.ad_name, clid: row.ctwa_clid, referral: payload[originalPayload.length].referral as Record<string, unknown> }
    }

    assert.equal((await deliver(1, { headline: 'Título do array', ctwa_clid: 'CLID-FICTICIO-ARRAY' })).status, 200)
    const first = await readLead()
    assert.equal(first.clid, 'CLID-FICTICIO-ARRAY')
    assert.equal(first.referral.source_id, adId)
    assert.equal(first.referral.has_clid, true)
    assert.equal(first.referral.ctwa_clid, undefined)

    trailingItems.push('item depois do referral')
    await harness.pg.query(
      'UPDATE recovery_leads SET raw_payload = raw_payload || $2::jsonb WHERE company_id = 1 AND phone = $1',
      [phone, JSON.stringify(trailingItems)],
    )
    assert.equal((await deliver(2, { body: 'Descrição atualizada', ctwa_clid: first.clid })).status, 200)
    const second = await readLead()
    assert.equal(second.referral.body, 'Descrição atualizada')
    assert.equal(second.referral.headline, 'Título do array')

    const result = await adJobMod.runAdAttributionJob({
      fetchAttribution: async (_token, candidateId) => {
        assert.equal(candidateId, adId)
        return {
          ok: true,
          adId,
          adName: 'Nome Meta do array',
          adsetId: 'AS190',
          adsetName: 'Conjunto 190',
          campaignId: 'CP190',
          campaignName: 'Campanha 190',
          urlTags: null,
          urlTagsResolved: null,
          utm: {},
          dinamico: false,
        }
      },
      limit: 1,
    })
    assert.equal(result.resolved, 1)
    const synced = await readLead()
    assert.equal(synced.adName, 'Nome Meta do array')
    assert.equal(synced.referral.ad_name, 'Nome Meta do array')
    assert.equal(synced.referral.headline, 'Título do array')
    assert.equal(synced.referral.body, 'Descrição atualizada')
    assert.equal(synced.referral.campaign_id, 'CP190')
  })

  test('2 leads do mesmo anúncio fazem 1 chamada à Meta, gravam nome real e preservam headline em raw_payload.referral', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // 2 leads do mesmo anúncio na Empresa 1
    await db.insert(recoveryLeads).values({
      id: 501,
      companyId: 1,
      phone: '5511999990501',
      name: 'Lead Um',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120250000000001',
      adName: 'Headline Original 1',
      rawPayload: {
        attribution: { gclid: 'preservar-job' },
        referral: {
          source_type: 'ad',
          source_id: '120250000000001',
          headline: 'Headline Original 1',
          body: 'Corpo Original 1',
          source_url: 'https://exemplo.invalid/oferta?utm_content=criativo-no-clique&utm_term=publico-no-clique',
          has_clid: true,
        },
      },
      createdAt: new Date('2026-12-13T09:00:00Z'),
    })
    await db.insert(recoveryLeads).values({
      id: 502,
      companyId: 1,
      phone: '5511999990502',
      name: 'Lead Dois',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120250000000001',
      adName: 'Headline Original 2',
      utmCampaign: 'Campanha Já Preenchida',
      utmContent: 'Conteúdo do clique',
      utmTerm: 'Termo do clique',
      rawPayload: {
        referral: {
          source_type: 'ad',
          source_id: '120250000000001',
          headline: 'Headline Original 2',
          has_clid: true,
        },
      },
      createdAt: new Date('2026-12-13T10:00:00Z'),
    })
    // Lead da Empresa 3 (sem Marketing API configurada): NÃO deve ser tocado nem marcado erro
    await db.insert(recoveryLeads).values({
      id: 503,
      companyId: 3,
      phone: '5511999990503',
      name: 'Lead Sem Token',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120250000000001',
      createdAt: new Date('2026-12-13T11:00:00Z'),
    })

    let fetchCount = 0
    mock.method(globalThis, 'fetch', async () => {
      fetchCount++
      return new Response(
        JSON.stringify({
          id: '120250000000001',
          name: 'AD07_Video_Depoimento_Real',
          account_id: '111222333',
          campaign: { id: '23850001', name: 'Campanha Leads Dezembro' },
          adset: { id: '23850002', name: 'Conjunto Lookalike 1%' },
          url_tags: 'utm_campaign={{campaign.name}}&utm_content=criativo-video-07&utm_term=publico-quente',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const summary = await adJobMod.runAdAttributionJob()
    assert.deepEqual(summary, {
      candidates: 2,
      resolved: 2,
      failedPermanent: 0,
      failedRetryable: 0,
      apiCalls: 1,
    })
    assert.equal(fetchCount, 1)

    const rows = (await harness.pg.query(
      `SELECT id, meta_campaign_id, meta_adset_id, utm_campaign, adset_name, ad_name,
              utm_content, utm_term, raw_payload, ad_attribution_synced_at, ad_attribution_attempts, ad_attribution_last_error
         FROM recovery_leads
        WHERE id IN (501, 502, 503)
        ORDER BY id ASC`,
    )).rows

    const [l501, l502, l503] = rows
    assert.equal(l501.meta_campaign_id, '23850001')
    assert.equal(l501.meta_adset_id, '23850002')
    assert.equal(l501.utm_campaign, null)
    assert.equal(l501.adset_name, 'Conjunto Lookalike 1%')
    assert.equal(l501.ad_name, 'AD07_Video_Depoimento_Real')
    assert.equal(l501.utm_content, null)
    assert.equal(l501.utm_term, null)
    assert.ok(l501.ad_attribution_synced_at)
    assert.equal(l501.ad_attribution_last_error, null)

    const raw501 = l501.raw_payload as Record<string, unknown>
    assert.deepEqual(raw501.attribution, { gclid: 'preservar-job' })
    const ref501 = raw501.referral as Record<string, unknown>
    assert.equal(ref501.headline, 'Headline Original 1')
    assert.equal(ref501.body, 'Corpo Original 1')
    assert.equal(ref501.source_url, 'https://exemplo.invalid/oferta?utm_content=criativo-no-clique&utm_term=publico-no-clique')
    assert.equal(ref501.campaign_id, '23850001')
    assert.equal(ref501.campaign_name, 'Campanha Leads Dezembro')
    assert.equal(ref501.adset_id, '23850002')
    assert.equal(ref501.adset_name, 'Conjunto Lookalike 1%')
    assert.equal(ref501.ad_name, 'AD07_Video_Depoimento_Real')
    assert.equal(typeof ref501.resolved_at, 'string')

    assert.equal(l502.utm_campaign, 'Campanha Já Preenchida')
    assert.equal(l502.utm_content, 'Conteúdo do clique')
    assert.equal(l502.utm_term, 'Termo do clique')
    assert.equal(l502.ad_name, 'AD07_Video_Depoimento_Real')
    assert.equal(((l502.raw_payload as Record<string, unknown>).referral as Record<string, unknown>).headline, 'Headline Original 2')

    // Lead 503 da empresa sem credenciais Marketing API não foi tocado
    assert.equal(l503.ad_attribution_synced_at, null)
    assert.equal(l503.ad_attribution_attempts, 0)
    assert.equal(l503.ad_attribution_last_error, null)

    const publicAttribution = await readV1Attribution(501)
    assert.deepEqual(publicAttribution.utm, { utm_content: 'criativo-no-clique', utm_term: 'publico-no-clique' })
    assert.equal(fetchCount, 1)
  })

  test('conta divergente encerra sem retry; HTTP 429 para a conta na rodada e mantém o lead pendente sem consumir tentativa', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // Lead 601 (Empresa 1, mais recente): ad_id pertence a outra conta (erro permanente)
    await db.insert(recoveryLeads).values({
      id: 601,
      companyId: 1,
      phone: '5511999990601',
      name: 'Lead Fantasma Cross-Tenant',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120260000000601',
      createdAt: new Date('2026-12-13T12:00:00Z'),
    })
    // Lead 602 (Empresa 1): receberá HTTP 429
    await db.insert(recoveryLeads).values({
      id: 602,
      companyId: 1,
      phone: '5511999990602',
      name: 'Lead Rate Limit A',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120260000000602',
      createdAt: new Date('2026-12-13T11:00:00Z'),
    })
    // Lead 603 (Empresa 1, mesma conta act_111222333): deve ser PULADO na rodada após 429 do 602
    await db.insert(recoveryLeads).values({
      id: 603,
      companyId: 1,
      phone: '5511999990603',
      name: 'Lead Rate Limit B Mesma Conta',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120260000000603',
      createdAt: new Date('2026-12-13T10:00:00Z'),
    })
    // Lead 604 (Empresa 2, outra conta act_444555666): deve ser resolvido normalmente na mesma rodada
    await db.insert(recoveryLeads).values({
      id: 604,
      companyId: 2,
      phone: '5511999990604',
      name: 'Lead Outra Conta OK',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120260000000604',
      createdAt: new Date('2026-12-13T09:00:00Z'),
    })

    const calledAdIds: string[] = []
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('120260000000601')) {
        calledAdIds.push('601')
        return new Response(
          JSON.stringify({
            id: '120260000000601',
            name: 'Anúncio Alheio Proibido',
            account_id: '999888777',
            campaign: { id: '991', name: 'Campanha Alheia' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('120260000000602')) {
        calledAdIds.push('602')
        return new Response(
          JSON.stringify({ error: { message: `Rate limit reached for ${META_TOKEN_1}` } }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('120260000000603')) {
        calledAdIds.push('603')
        return new Response(JSON.stringify({ error: { message: 'Não deveria ter sido chamado na rodada 1' } }), { status: 429 })
      }
      if (url.includes('120260000000604')) {
        calledAdIds.push('604')
        return new Response(
          JSON.stringify({
            id: '120260000000604',
            name: 'Anúncio Empresa Beta',
            account_id: '444555666',
            campaign: { id: '441', name: 'Campanha Beta' },
            adset: { id: '442', name: 'Conjunto Beta' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`URL inesperada: ${url}`)
    })

    // Rodada 1 (round-robin por conta): 601 (Conta 1, rank 1) falha permanente,
    // 604 (Conta 2, rank 1) resolve, 602 (Conta 1, rank 2) toma 429 e 603 (Conta 1, rank 3) é pulado
    const run1 = await adJobMod.runAdAttributionJob()
    assert.deepEqual(calledAdIds, ['601', '604', '602'])
    assert.deepEqual(run1, {
      candidates: 4,
      resolved: 1,
      failedPermanent: 1,
      failedRetryable: 1,
      apiCalls: 3,
    })

    const afterRun1 = (await harness.pg.query(
      `SELECT id, utm_campaign, ad_name, ad_attribution_synced_at, ad_attribution_attempts, ad_attribution_last_error
         FROM recovery_leads
        WHERE id IN (601, 602, 603, 604)
        ORDER BY id ASC`,
    )).rows
    const [r601, r602, r603, r604] = afterRun1

    // 601: permanente (synced_at preenchido, sem gravar campanha alheia)
    assert.ok(r601.ad_attribution_synced_at)
    assert.equal(r601.ad_attribution_attempts, 1)
    assert.equal(r601.utm_campaign, null)
    assert.equal(r601.ad_name, null)
    assert.match(String(r601.ad_attribution_last_error), /não pertence à conta/)

    // 602: limite de uso (429): segue pendente, sem consumir tentativa, erro sem token
    assert.equal(r602.ad_attribution_synced_at, null)
    assert.equal(r602.ad_attribution_attempts, 0)
    assert.equal(String(r602.ad_attribution_last_error).includes(META_TOKEN_1), false)

    // 603: pulado na rodada 1 após 429 da mesma conta
    assert.equal(r603.ad_attribution_synced_at, null)
    assert.equal(r603.ad_attribution_attempts, 0)

    // 604: resolvido com sucesso
    assert.ok(r604.ad_attribution_synced_at)
    assert.equal(r604.utm_campaign, null)
    assert.equal(r604.ad_name, 'Anúncio Empresa Beta')

    // Rodada 2 e 3: 602 continua levando 429 até atingir 3 tentativas e encerrar (synced_at != null)
    const run2 = await adJobMod.runAdAttributionJob()
    assert.equal(run2.failedRetryable, 1)
    const [r602After2] = (await harness.pg.query(
      `SELECT ad_attribution_synced_at, ad_attribution_attempts FROM recovery_leads WHERE id = 602`,
    )).rows
    assert.equal(r602After2.ad_attribution_attempts, 0)
    assert.equal(r602After2.ad_attribution_synced_at, null)

    const run3 = await adJobMod.runAdAttributionJob()
    assert.equal(run3.failedRetryable, 1)
    const [r602After3] = (await harness.pg.query(
      `SELECT ad_attribution_synced_at, ad_attribution_attempts FROM recovery_leads WHERE id = 602`,
    )).rows
    assert.equal(r602After3.ad_attribution_attempts, 0)
    assert.equal(r602After3.ad_attribution_synced_at, null, '429 não encerra o lead: ele continua pendente')
  })

  test('429 num anúncio com muitos leads não consome tentativa de nenhum e a rodada seguinte resolve todos', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }
    for (let i = 1; i <= 60; i++) {
      await db.insert(recoveryLeads).values({
        id: 900 + i, companyId: 1, phone: `551199996${String(i).padStart(4, '0')}`, name: `Lead 429 ${i}`,
        platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'meta_ads',
        metaAdId: '120270000000001', createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
      })
    }
    let status = 429
    mock.method(globalThis, 'fetch', async () => status === 429
      ? new Response(JSON.stringify({ error: { message: 'limite' } }), { status: 429 })
      : new Response(JSON.stringify({
        id: '120270000000001', name: 'Anúncio 429', account_id: '111222333',
        campaign: { id: '701', name: 'Campanha 429' }, adset: { id: '702', name: 'Conjunto 429' },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))
    for (let i = 0; i < 4; i++) await adJobMod.runAdAttributionJob({ limit: adJobMod.AD_ATTRIBUTION_CRON_BATCH_LIMIT })
    const after429 = (await harness.pg.query(
      `SELECT count(*) FILTER (WHERE ad_attribution_synced_at IS NOT NULL) AS encerrados, max(ad_attribution_attempts) AS tentativas FROM recovery_leads`,
    )).rows[0]
    assert.equal(Number(after429.encerrados), 0)
    assert.equal(Number(after429.tentativas), 0)
    status = 200
    const ok = await adJobMod.runAdAttributionJob({ limit: adJobMod.AD_ATTRIBUTION_CRON_BATCH_LIMIT })
    assert.equal(ok.resolved, 60)
  })

  test('teto de 300 leads por rodada vale mesmo pedindo mais, com fila maior que o teto', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }
    for (let i = 1; i <= 310; i++) {
      await db.insert(recoveryLeads).values({
        id: 1000 + i, companyId: 1, phone: `551199995${String(i).padStart(4, '0')}`, name: `Lead Teto ${i}`,
        platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', trackingSource: 'meta_ads',
        metaAdId: '120270000000001', createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, i)),
      })
    }
    mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
      id: '120270000000001', name: 'Anúncio Teto', account_id: '111222333',
      campaign: { id: '701', name: 'Campanha Teto' }, adset: { id: '702', name: 'Conjunto Teto' },
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const run1 = await adJobMod.runAdAttributionJob({ limit: 100000 })
    assert.equal(run1.candidates, 300)
    assert.equal(run1.resolved, 300)
  })

  test('sem tempo para consultar, o grupo fica pendente sem erro nem tentativa (inclusive com referral divergente)', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }
    await db.insert(recoveryLeads).values({
      id: 1500, companyId: 1, phone: '5511999940001', name: 'Lead Prazo', platform: 'sac', channel: 'whatsapp',
      eventType: 'atendimento', trackingSource: 'meta_ads', metaAdId: '120270000000001',
      rawPayload: { referral: { ad_id: '999' } }, createdAt: new Date(Date.UTC(2026, 11, 1)),
    })
    const fetchMock = mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }))
    const r = await adJobMod.runAdAttributionJob({ maxDurationMs: 1_500, now: (() => { let n = 0; return () => new Date(1_000_000 + (n++ < 2 ? 0 : 600)) })() })
    assert.equal(fetchMock.mock.callCount(), 0)
    assert.equal(r.failedPermanent, 0)
    const row = (await harness.pg.query(`SELECT ad_attribution_attempts AS a, ad_attribution_last_error AS e, ad_attribution_synced_at AS s FROM recovery_leads WHERE id = 1500`)).rows[0]
    assert.equal(row.a, 0)
    assert.equal(row.e, null)
    assert.equal(row.s, null)
  })

  test('prazo que vence durante a pré-validação impede a consulta à Meta', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }
    await db.insert(recoveryLeads).values({
      id: 1600, companyId: 1, phone: '5511999930001', name: 'Lead Pre A', platform: 'sac', channel: 'whatsapp',
      eventType: 'atendimento', trackingSource: 'meta_ads', metaAdId: '120270000000001',
      rawPayload: { referral: { ad_id: '999' } }, createdAt: new Date(Date.UTC(2026, 11, 1, 0, 1)),
    })
    await db.insert(recoveryLeads).values({
      id: 1601, companyId: 1, phone: '5511999930002', name: 'Lead Pre B', platform: 'sac', channel: 'whatsapp',
      eventType: 'atendimento', trackingSource: 'meta_ads', metaAdId: '120270000000001',
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 2)),
    })
    const fetchMock = mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 200 }))
    // Relógio: início e conferências iniciais em 0 s; depois da pré-validação já passou do prazo.
    let calls = 0
    const r = await adJobMod.runAdAttributionJob({
      maxDurationMs: 40_000,
      now: () => new Date(1_000_000 + (calls++ < 3 ? 0 : 47_000)),
    })
    assert.equal(fetchMock.mock.callCount(), 0)
    assert.equal(r.apiCalls, 0)
    const rows = (await harness.pg.query(`SELECT id, ad_attribution_attempts AS a, ad_attribution_synced_at AS s FROM recovery_leads WHERE id = 1601`)).rows
    assert.equal(rows[0].a, 0)
    assert.equal(rows[0].s, null)
  })

  test('lote do cron resolve todos os leads do mesmo anúncio numa rodada, com uma só consulta à Meta', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    for (let i = 1; i <= 45; i++) {
      await db.insert(recoveryLeads).values({
        id: 800 + i,
        companyId: 1,
        phone: `551199997${String(i).padStart(4, '0')}`,
        name: `Lead Cron ${i}`,
        platform: 'sac',
        channel: 'whatsapp',
        eventType: 'atendimento',
        trackingSource: 'meta_ads',
        metaAdId: '120270000000001',
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
      })
    }

    mock.method(globalThis, 'fetch', async () => new Response(
      JSON.stringify({
        id: '120270000000001',
        name: 'Anúncio Cron',
        account_id: '111222333',
        campaign: { id: '701', name: 'Campanha Cron' },
        adset: { id: '702', name: 'Conjunto Cron' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))

    assert.equal(adJobMod.AD_ATTRIBUTION_BATCH_LIMIT, 20)
    const run1 = await adJobMod.runAdAttributionJob({ limit: adJobMod.AD_ATTRIBUTION_CRON_BATCH_LIMIT })
    assert.equal(run1.candidates, 45)
    assert.equal(run1.resolved, 45)
    assert.equal(run1.apiCalls, 1)

    // Pedir mais que o teto continua limitado ao teto.
    const teto = await adJobMod.runAdAttributionJob({ limit: 100000 })
    assert.equal(teto.candidates, 0)
  })

  test('respeita limite estrito de 20 leads por rodada em ordem created_at DESC (novos primeiro)', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    for (let i = 1; i <= 25; i++) {
      await db.insert(recoveryLeads).values({
        id: 700 + i,
        companyId: 1,
        phone: `551199998${String(i).padStart(4, '0')}`,
        name: `Lead Lote ${i}`,
        platform: 'sac',
        channel: 'whatsapp',
        eventType: 'atendimento',
        trackingSource: 'meta_ads',
        metaAdId: '120270000000001',
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
      })
    }

    mock.method(globalThis, 'fetch', async () => new Response(
      JSON.stringify({
        id: '120270000000001',
        name: 'Anúncio Lote 20',
        account_id: '111222333',
        campaign: { id: '701', name: 'Campanha Lote' },
        adset: { id: '702', name: 'Conjunto Lote' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))

    const run1 = await adJobMod.runAdAttributionJob()
    assert.equal(run1.candidates, 20)
    assert.equal(run1.resolved, 20)
    assert.equal(run1.apiCalls, 1)

    // Os 5 mais antigos (701..705) ficaram pendentes; os 20 mais novos (706..725) foram sincronizados
    const pending = (await harness.pg.query(
      `SELECT id FROM recovery_leads WHERE ad_attribution_synced_at IS NULL ORDER BY id ASC`,
    )).rows.map(r => Number(r.id))
    assert.deepEqual(pending, [701, 702, 703, 704, 705])
  })

  test('[Codex 2] corrida no cron: mudança de meta_ad_id ou conta durante consulta impede overwrite e preserva campos já preenchidos', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // Lead 901: meta_ad_id muda durante a consulta à Meta
    await db.insert(recoveryLeads).values({
      id: 901,
      companyId: 1,
      phone: '5511999990901',
      name: 'Lead Corrida AdId',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120290000000901',
      createdAt: new Date('2026-12-13T12:00:00Z'),
    })
    // Lead 902: IDs preenchidos e título que o operador edita durante a consulta.
    await db.insert(recoveryLeads).values({
      id: 902,
      companyId: 1,
      phone: '5511999990902',
      name: 'Lead Campos Preenchidos',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120290000000902',
      metaCampaignId: 'CAMP-EXISTENTE',
      metaAdsetId: 'ADSET-EXISTENTE',
      adName: 'Anúncio no Status',
      rawPayload: { referral: { source_id: '120290000000902', headline: 'Anúncio no Status' } },
      createdAt: new Date('2026-12-13T11:00:00Z'),
    })

    const runRace = await adJobMod.runAdAttributionJob({
      fetchAttribution: async (_token, adId) => {
        if (adId === '120290000000901') {
          // Simula atualização concorrente de meta_ad_id durante a requisição à Meta
          await harness.pg.query(
            `UPDATE recovery_leads SET meta_ad_id = '120290000000999' WHERE id = 901`,
          )
          return {
            ok: true,
            adId: '120290000000901',
            adName: 'Anúncio Antigo Desatualizado',
            adsetId: 'OLD-ADSET',
            adsetName: 'Conjunto Antigo',
            campaignId: 'OLD-CAMP',
            campaignName: 'Campanha Antiga',
            urlTags: null,
            urlTagsResolved: null,
            utm: {},
            dinamico: false,
          }
        }
        await harness.pg.query(
          `UPDATE recovery_leads SET ad_name = 'Nome Manual Preservado' WHERE id = 902`,
        )
        return {
          ok: true,
          adId: '120290000000902',
          adName: 'Nome Meta Novo',
          adsetId: 'ADSET-EXISTENTE',
          adsetName: 'Conjunto Novo',
          campaignId: 'CAMP-EXISTENTE',
          campaignName: 'Campanha Nova',
          urlTags: null,
          urlTagsResolved: null,
          utm: {},
          dinamico: false,
        }
      },
    })

    assert.equal(runRace.candidates, 2)
    assert.equal(runRace.resolved, 1, 'lead 901 não deve ser contado como resolvido após troca de meta_ad_id')
    assert.equal(runRace.failedPermanent, 1)

    const [l901, l902] = (await harness.pg.query(
      `SELECT id, meta_ad_id, meta_campaign_id, meta_adset_id, utm_campaign, adset_name, ad_name,
              ad_attribution_synced_at, ad_attribution_last_error
         FROM recovery_leads
        WHERE id IN (901, 902)
        ORDER BY id ASC`,
    )).rows
    assert.equal(l901.meta_ad_id, '120290000000999')
    assert.equal(l901.meta_campaign_id, null)
    assert.equal(l901.utm_campaign, null)
    assert.equal(l901.ad_name, null)
    assert.equal(l901.ad_attribution_synced_at, null)
    assert.match(String(l901.ad_attribution_last_error), /revisão de atribuição/)

    assert.equal(l902.meta_campaign_id, 'CAMP-EXISTENTE')
    assert.equal(l902.meta_adset_id, 'ADSET-EXISTENTE')
    assert.equal(l902.ad_name, 'Nome Manual Preservado')
    assert.equal(l902.utm_campaign, null)
    assert.equal(l902.adset_name, 'Conjunto Novo')
    assert.ok(l902.ad_attribution_synced_at)

    // Corrida de troca de conta de anúncios na settings durante a consulta à Meta
    await db.insert(recoveryLeads).values({
      id: 903,
      companyId: 1,
      phone: '5511999990903',
      name: 'Lead Corrida Conta',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120290000000903',
      createdAt: new Date('2026-12-13T13:00:00Z'),
    })
    try {
      const runAccountRace = await adJobMod.runAdAttributionJob({
        limit: 1,
        fetchAttribution: async () => {
          await harness.pg.query(
            `UPDATE settings SET meta_ads_account_id = 'act_777888999' WHERE company_id = 1`,
          )
          return {
            ok: true,
            adId: '120290000000903',
            adName: 'Anúncio Conta Antiga',
            adsetId: 'A1',
            adsetName: 'Conjunto Conta Antiga',
            campaignId: 'C1',
            campaignName: 'Campanha Conta Antiga',
            urlTags: null,
            urlTagsResolved: null,
            utm: {},
            dinamico: false,
          }
        },
      })
      assert.equal(runAccountRace.resolved, 0)
      const [l903] = (await harness.pg.query(
        `SELECT utm_campaign, ad_attribution_synced_at FROM recovery_leads WHERE id = 903`,
      )).rows
      assert.equal(l903.utm_campaign, null)
      assert.equal(l903.ad_attribution_synced_at, null)
    } finally {
      await harness.pg.query(
        `UPDATE settings SET meta_ads_account_id = 'act_111222333' WHERE company_id = 1`,
      )
    }
  })

  test('[Codex 3] HTTP 400 código 80004 interrompe a conta sem encerrar definitivo e prazo total (40s) encerra a rodada deixando o restante pendente', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // 3A: HTTP 400 código 80004 (rate limit de conta de anúncios na Graph API)
    await db.insert(recoveryLeads).values({
      id: 951,
      companyId: 1,
      phone: '5511999990951',
      name: 'Lead 80004 A',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120295000000951',
      createdAt: new Date('2026-12-13T12:00:00Z'),
    })
    await db.insert(recoveryLeads).values({
      id: 952,
      companyId: 1,
      phone: '5511999990952',
      name: 'Lead 80004 B Mesma Conta',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120295000000952',
      createdAt: new Date('2026-12-13T11:00:00Z'),
    })

    const called80004: string[] = []
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      called80004.push(url)
      return new Response(
        JSON.stringify({ error: { message: 'There have been too many calls to this ad-account.', code: 80004 } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    })

    const run80004 = await adJobMod.runAdAttributionJob()
    assert.equal(called80004.length, 1, 'após HTTP 400 code 80004 não deve chamar o segundo anúncio da mesma conta')
    assert.equal(run80004.failedPermanent, 0)
    assert.equal(run80004.failedRetryable, 1)

    const [l951, l952] = (await harness.pg.query(
      `SELECT id, ad_attribution_attempts, ad_attribution_synced_at FROM recovery_leads WHERE id IN (951, 952) ORDER BY id ASC`,
    )).rows
    assert.equal(l951.ad_attribution_attempts, 0) // limite de uso (429/80004) não consome tentativa
    assert.equal(l951.ad_attribution_synced_at, null)
    assert.equal(l952.ad_attribution_attempts, 0)
    assert.equal(l952.ad_attribution_synced_at, null)

    // 3B: orçamento de tempo total da rodada (40s): para de iniciar novas consultas após estourar o prazo
    await harness.pg.exec('DELETE FROM recovery_leads')
    for (let i = 1; i <= 3; i++) {
      await db.insert(recoveryLeads).values({
        id: 960 + i,
        companyId: 1,
        phone: `551199999096${i}`,
        name: `Lead Budget ${i}`,
        platform: 'sac',
        channel: 'whatsapp',
        eventType: 'atendimento',
        trackingSource: 'meta_ads',
        metaAdId: `12029600000096${i}`,
        createdAt: new Date(Date.UTC(2026, 11, 13, 10, i)),
      })
    }

    let currentTimeMs = Date.UTC(2026, 11, 13, 12, 0, 0)
    const runBudget = await adJobMod.runAdAttributionJob({
      now: () => new Date(currentTimeMs),
      fetchAttribution: async (_token, adId) => {
        // Cada consulta "leva" 25s; após 2 consultas (50s >= 40s), a 3ª não deve iniciar
        currentTimeMs += 25_000
        return {
          ok: true,
          adId: String(adId),
          adName: `Anúncio ${adId}`,
          adsetId: 'AS1',
          adsetName: 'Conjunto Budget',
          campaignId: 'CP1',
          campaignName: 'Campanha Budget',
          urlTags: null,
          urlTagsResolved: null,
          utm: {},
          dinamico: false,
        }
      },
    })

    assert.equal(runBudget.candidates, 3)
    assert.equal(runBudget.apiCalls, 2, 'deve parar de iniciar consultas após 40s')
    assert.equal(runBudget.resolved, 2)

    const [l961] = (await harness.pg.query(
      `SELECT ad_attribution_synced_at, ad_attribution_attempts FROM recovery_leads WHERE id = 961`,
    )).rows
    assert.equal(l961.ad_attribution_synced_at, null, 'lead restante fica pendente para a próxima rodada')
    assert.equal(l961.ad_attribution_attempts, 0)
  })

  test('[Codex R2-2] timeout na leitura do corpo HTTP 200 não encerra lead definitivo e cada consulta respeita o tempo restante da rodada', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // 2A: HTTP 200 cujo corpo expira -> erro retentável (não permanente)
    await db.insert(recoveryLeads).values({
      id: 971,
      companyId: 1,
      phone: '5511999990971',
      name: 'Lead Corpo Timeout',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120297000000971',
      createdAt: new Date('2026-12-13T12:00:00Z'),
    })
    mock.method(globalThis, 'fetch', async () => ({
      ok: true,
      status: 200,
      json: async () => {
        const err = new Error('body read timeout')
        err.name = 'TimeoutError'
        throw err
      },
    }) as unknown as Response)

    const runBodyTimeout = await adJobMod.runAdAttributionJob()
    assert.equal(runBodyTimeout.failedPermanent, 0)
    assert.equal(runBodyTimeout.failedRetryable, 1)
    const [l971] = (await harness.pg.query(
      `SELECT ad_attribution_synced_at, ad_attribution_attempts, ad_attribution_last_error FROM recovery_leads WHERE id = 971`,
    )).rows
    assert.equal(l971.ad_attribution_synced_at, null)
    assert.equal(l971.ad_attribution_attempts, 1)
    assert.equal(/não pertence à conta/.test(String(l971.ad_attribution_last_error ?? '')), false)

    // 2B: limitação por consulta ao tempo restante e não inicia nova consulta aos 39,9 s
    mock.restoreAll()
    await harness.pg.exec('DELETE FROM recovery_leads')
    for (let i = 1; i <= 3; i++) {
      await db.insert(recoveryLeads).values({
        id: 980 + i,
        companyId: 1,
        phone: `551199999098${i}`,
        name: `Lead Remaining ${i}`,
        platform: 'sac',
        channel: 'whatsapp',
        eventType: 'atendimento',
        trackingSource: 'meta_ads',
        metaAdId: `12029800000098${i}`,
        createdAt: new Date(Date.UTC(2026, 11, 13, 10, i)),
      })
    }

    const seenTimeouts: Array<number | undefined> = []
    let clockMs = Date.UTC(2026, 11, 13, 12, 0, 0)
    const runClamped = await adJobMod.runAdAttributionJob({
      now: () => new Date(clockMs),
      fetchAttribution: async (_token, adId, _acc, opts) => {
        seenTimeouts.push(opts?.timeoutMs)
        if (seenTimeouts.length === 1) {
          // 1ª chamada termina aos 35,0 s (restam 5,0 s de orçamento)
          clockMs += 35_000
        } else {
          // 2ª chamada termina aos 39,9 s (restam apenas 100 ms -> 3ª NÃO deve iniciar)
          clockMs += 4_900
        }
        return {
          ok: true,
          adId: String(adId),
          adName: `Anúncio ${adId}`,
          adsetId: 'AS98',
          adsetName: 'Conjunto 98',
          campaignId: 'CP98',
          campaignName: 'Campanha 98',
          urlTags: null,
          urlTagsResolved: null,
          utm: {},
          dinamico: false,
        }
      },
    })

    assert.deepEqual(seenTimeouts, [15_000, 5_000], 'cada consulta deve receber timeoutMs limitado ao tempo restante')
    assert.equal(runClamped.apiCalls, 2, 'não deve iniciar nova consulta aos 39,9 s')
    assert.equal(runClamped.resolved, 2)
    const [l981] = (await harness.pg.query(
      `SELECT ad_attribution_synced_at, ad_attribution_attempts FROM recovery_leads WHERE id = 981`,
    )).rows
    assert.equal(l981.ad_attribution_synced_at, null)
    assert.equal(l981.ad_attribution_attempts, 0)
  })

  test('cron mantém título legado na coluna e grava nome da Meta na lacuna do JSON', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    await db.insert(recoveryLeads).values({
      id: 991,
      companyId: 1,
      phone: '5511999990991',
      name: 'Lead Legado Neon',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120299000000991',
      adName: 'Título Legado Salvo No AdName',
      metaCampaignId: null,
      metaAdsetId: null,
      rawPayload: null,
      createdAt: new Date('2026-12-13T12:00:00Z'),
    })

    const runLegacy = await adJobMod.runAdAttributionJob({
      fetchAttribution: async () => ({
        ok: true,
        adId: '120299000000991',
        adName: 'AD09_Nome_Real_Meta',
        adsetId: 'AS991',
        adsetName: 'Conjunto Legado',
        campaignId: 'CP991',
        campaignName: 'Campanha Legado',
        urlTags: null,
        urlTagsResolved: null,
        utm: {},
        dinamico: false,
      }),
    })

    assert.equal(runLegacy.resolved, 1)
    const [l991] = (await harness.pg.query(
      `SELECT ad_name, utm_campaign, adset_name, meta_campaign_id, meta_adset_id, raw_payload, ad_attribution_synced_at
         FROM recovery_leads
        WHERE id = 991`,
    )).rows
    assert.equal(l991.ad_name, 'Título Legado Salvo No AdName')
    assert.equal(l991.utm_campaign, null)
    assert.equal(l991.adset_name, 'Conjunto Legado')
    assert.equal(l991.meta_campaign_id, 'CP991')
    assert.equal(l991.meta_adset_id, 'AS991')
    assert.ok(l991.ad_attribution_synced_at)
    const ref991 = (l991.raw_payload as Record<string, unknown>).referral as Record<string, unknown>
    assert.equal(ref991.headline, undefined)
    assert.equal(ref991.ad_name, 'AD09_Nome_Real_Meta')
    assert.equal(ref991.source_id, '120299000000991')
  })

  test('reclique no mesmo anúncio preserva o título original antes e depois de o cron gravar o nome da Meta', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    await harness.pg.exec('DELETE FROM whatsapp_messages')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // Caso A: lead legado sem raw_payload.referral, com ad_name contendo o título antigo
    await db.insert(recoveryLeads).values({
      id: 992,
      companyId: 1,
      phone: '5511999990992',
      name: 'Lead Legado Novo Clique',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120299300000001',
      adName: 'Título Antigo Legado',
      metaCampaignId: null,
      metaAdsetId: null,
      rawPayload: null,
      createdAt: new Date('2026-12-13T12:00:00Z'),
    })

    // Novo clique no MESMO anúncio depois de editar o título do anúncio na Meta
    const resReclick = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990992',
      wamid: 'wamid.r3.legacy.reclick',
      referral: {
        source_type: 'ad',
        source_id: '120299300000001',
        headline: 'Título Novo Editado',
        ctwa_clid: 'CLID-R3-LEGADO',
      },
    }))
    assert.equal(resReclick.status, 200)

    // Caso B: lead novo que clica 2 vezes no mesmo anúncio com títulos diferentes antes do cron
    const resNew1 = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990993',
      wamid: 'wamid.r3.new.click1',
      name: 'Lead Novo Dois Cliques',
      referral: {
        source_type: 'ad',
        source_id: '120299300000001',
        headline: 'Título Inicial Novo',
        ctwa_clid: 'CLID-R3-NOVO-1',
      },
    }))
    assert.equal(resNew1.status, 200)
    const resNew2 = await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990993',
      wamid: 'wamid.r3.new.click2',
      referral: {
        source_type: 'ad',
        source_id: '120299300000001',
        headline: 'Título Alterado Novo',
        ctwa_clid: 'CLID-R3-NOVO-2',
      },
    }))
    assert.equal(resNew2.status, 200)

    const legacyBeforeCron = await capturedLead('5511999990992')
    const newBeforeCron = await capturedLead('5511999990993')
    assert.equal((legacyBeforeCron.referral as Record<string, unknown>).headline, 'Título Novo Editado')
    assert.equal((newBeforeCron.referral as Record<string, unknown>).headline, 'Título Inicial Novo')

    // Estado gravado por uma versão anterior: o reclique já mudou headline,
    // mas a coluna ad_name ainda contém o título original.
    await db.insert(recoveryLeads).values({
      companyId: 1,
      phone: '5511999990989',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120299300000001',
      adName: 'Título Anterior Ao Re-clique',
      rawPayload: { referral: { source_id: '120299300000001', headline: 'Título Já Alterado', ad_name_from_headline: true } },
    })

    // Cron executa e devolve o nome real validado pela Meta
    const runR3 = await adJobMod.runAdAttributionJob({
      fetchAttribution: async () => ({
        ok: true,
        adId: '120299300000001',
        adName: 'AD_VALIDADO_META_R3',
        adsetId: 'AS993',
        adsetName: 'Conjunto R3',
        campaignId: 'CP993',
        campaignName: 'Campanha R3',
        urlTags: null,
        urlTagsResolved: null,
        utm: {},
        dinamico: false,
      }),
    })
    assert.equal(runR3.resolved, 3)

    const [legacyRow, newRow] = (await harness.pg.query(
      `SELECT phone, ad_name, raw_payload, ad_attribution_synced_at
         FROM recovery_leads
        WHERE phone IN ('5511999990992', '5511999990993')
        ORDER BY phone ASC`,
    )).rows

    assert.equal(legacyRow.ad_name, 'Título Antigo Legado')
    assert.ok(legacyRow.ad_attribution_synced_at)
    const legacyRef = (legacyRow.raw_payload as Record<string, unknown>).referral as Record<string, unknown>
    assert.equal(legacyRef.headline, 'Título Novo Editado')
    assert.equal(legacyRef.ad_name, 'AD_VALIDADO_META_R3')

    assert.equal(newRow.ad_name, 'AD_VALIDADO_META_R3')
    assert.ok(newRow.ad_attribution_synced_at)
    const newRef = (newRow.raw_payload as Record<string, unknown>).referral as Record<string, unknown>
    assert.equal(newRef.headline, 'Título Inicial Novo')
    assert.equal(newRef.ad_name, 'AD_VALIDADO_META_R3')

    const recovered = await capturedLead('5511999990989')
    assert.equal(recovered.ad_name, 'Título Anterior Ao Re-clique')
    assert.equal((recovered.referral as Record<string, unknown>).headline, 'Título Já Alterado')

    assert.equal((await whatsappRoute.POST(buildSignedMetaRequest({
      from: '5511999990993',
      wamid: 'wamid.r3.new.after-cron',
      referral: { source_type: 'ad', source_id: '120299300000001', headline: 'Título Após Cron' },
    }))).status, 200)
    const afterAnotherClick = await capturedLead('5511999990993')
    assert.equal(afterAnotherClick.ad_name, 'AD_VALIDADO_META_R3')
    assert.equal((afterAnotherClick.referral as Record<string, unknown>).headline, 'Título Inicial Novo')
  })

  test('o job redige os dois tokens ao gravar erro de autenticação', async (t) => {
    const readToken = 'token-ficticio-leitura-job'
    const previous = process.env.META_ADS_READ_TOKEN
    process.env.META_ADS_READ_TOKEN = ` ${readToken} `
    t.after(() => {
      if (previous === undefined) delete process.env.META_ADS_READ_TOKEN
      else process.env.META_ADS_READ_TOKEN = previous
    })
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }
    await db.insert(recoveryLeads).values({
      id: 993,
      companyId: 1,
      phone: '5511999990993',
      name: 'Lead Teste de Sanitização',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120299400000993',
    })

    const logs = t.mock.method(console, 'error', () => {})
    const summary = await adJobMod.runAdAttributionJob({
      fetchAttribution: async () => ({
        ok: false,
        error: `Credenciais ${readToken} e ${META_TOKEN_1}`,
        graphErrorCode: 190,
        authInvalid: true,
        retryable: true,
      }),
    })
    assert.equal(summary.failedRetryable, 1)
    const [lead] = (await harness.pg.query(
      'SELECT ad_attribution_last_error FROM recovery_leads WHERE id = 993',
    )).rows
    assert.equal(lead.ad_attribution_last_error, 'token Meta inválido ou expirado (Credenciais [redacted] e [redacted])')
    assert.equal(logs.mock.callCount(), 1)
    const log = format(...logs.mock.calls[0].arguments)
    assert.equal(log.includes(readToken), false)
    assert.equal(log.includes(META_TOKEN_1), false)
  })

  test('[Codex R3-2] erro 190 (token expirado) interrompe a conta sem consumir tentativa nem encerrar leads; após renovar token, candidatos são resolvidos', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // 2 leads na Empresa 1 (anúncios distintos) + 1 lead na Empresa 2 (outra conta)
    await db.insert(recoveryLeads).values({
      id: 994,
      companyId: 1,
      phone: '5511999990994',
      name: 'Lead Token Expirado A',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120299400000001',
      createdAt: new Date('2026-12-13T12:00:00Z'),
    })
    await db.insert(recoveryLeads).values({
      id: 995,
      companyId: 1,
      phone: '5511999990995',
      name: 'Lead Token Expirado B Mesma Conta',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120299400000002',
      createdAt: new Date('2026-12-13T11:00:00Z'),
    })
    await db.insert(recoveryLeads).values({
      id: 996,
      companyId: 2,
      phone: '5511999990996',
      name: 'Lead Empresa 2 Token Valido',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120299400000003',
      createdAt: new Date('2026-12-13T10:00:00Z'),
    })

    const RENEWED_TOKEN_1 = 'token-ficticio-empresa-1-renovado-999'
    const loggedErrors: string[] = []
    mock.method(console, 'error', (...args: unknown[]) => {
      loggedErrors.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    })

    const calledAdsRound1: string[] = []
    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const authHeader = new Headers(init?.headers).get('Authorization') ?? ''
      const adId = new URL(url).pathname.split('/').pop() ?? ''

      if (authHeader === `Bearer ${META_TOKEN_1}`) {
        calledAdsRound1.push(adId)
        return new Response(
          JSON.stringify({
            error: {
              message: `Error validating access token: Session has expired (${META_TOKEN_1})`,
              type: 'OAuthException',
              code: 190,
              error_subcode: 463,
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      if (authHeader === `Bearer ${META_TOKEN_2}`) {
        calledAdsRound1.push(adId)
        return new Response(
          JSON.stringify({
            id: adId,
            name: 'Anúncio Empresa 2 OK',
            account_id: '444555666',
            campaign: { id: 'CP2', name: 'Campanha Empresa 2' },
            adset: { id: 'AS2', name: 'Conjunto Empresa 2' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (authHeader === `Bearer ${RENEWED_TOKEN_1}`) {
        return new Response(
          JSON.stringify({
            id: adId,
            name: `Anúncio Renovado ${adId}`,
            account_id: '111222333',
            campaign: { id: 'CP1R', name: 'Campanha Renovada' },
            adset: { id: 'AS1R', name: 'Conjunto Renovado' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Authorization inesperado: ${authHeader}`)
    })

    try {
      // Rodada 1 (token expirado na Empresa 1): para Empresa 1 após o 1º anúncio sem encerrar nem consumir tentativa; Empresa 2 resolve
      const run1 = await adJobMod.runAdAttributionJob()
      assert.deepEqual(calledAdsRound1, ['120299400000001', '120299400000003'], 'deve interromper o 2º anúncio da Empresa 1 após código 190')
      assert.equal(run1.failedPermanent, 0)
      assert.equal(run1.resolved, 1)

      const [r994, r995, r996] = (await harness.pg.query(
        `SELECT id, ad_attribution_synced_at, ad_attribution_attempts, ad_attribution_last_error
           FROM recovery_leads
          WHERE id IN (994, 995, 996)
          ORDER BY id ASC`,
      )).rows
      assert.equal(r994.ad_attribution_synced_at, null, 'lead 994 deve permanecer pendente após erro 190')
      assert.equal(r994.ad_attribution_attempts, 0, 'erro 190 não deve consumir tentativa do lead 994')
      assert.ok(r994.ad_attribution_last_error, 'deve registrar erro de conta sem token')
      assert.equal(String(r994.ad_attribution_last_error).includes(META_TOKEN_1), false, 'erro salvo não pode vazar token')
      assert.equal(r995.ad_attribution_synced_at, null)
      assert.equal(r995.ad_attribution_attempts, 0)
      assert.ok(r996.ad_attribution_synced_at)

      const joinedAuthLogs = loggedErrors.join('\n')
      assert.equal(joinedAuthLogs.includes(META_TOKEN_1), false, 'log não pode vazar token')
      assert.match(joinedAuthLogs, /190/)

      // Renova o token da Empresa 1 e roda o cron novamente: ambos os leads (994 e 995) devem ser selecionados e resolvidos
      await harness.pg.query(
        `UPDATE settings SET meta_ads_access_token = $1 WHERE company_id = 1`,
        [RENEWED_TOKEN_1],
      )
      const run2 = await adJobMod.runAdAttributionJob()
      assert.equal(run2.candidates, 2, 'após renovar o token, os 2 leads pendentes devem ser encontrados')
      assert.equal(run2.resolved, 2)

      const afterRenew = (await harness.pg.query(
        `SELECT id, utm_campaign, ad_attribution_synced_at, ad_attribution_last_error
           FROM recovery_leads
          WHERE id IN (994, 995)
          ORDER BY id ASC`,
      )).rows
      for (const row of afterRenew) {
        assert.equal(row.utm_campaign, null)
        assert.ok(row.ad_attribution_synced_at)
        assert.equal(row.ad_attribution_last_error, null)
      }
    } finally {
      await harness.pg.query(
        `UPDATE settings SET meta_ads_access_token = $1 WHERE company_id = 1`,
        [META_TOKEN_1],
      )
    }
  })

  test('[Codex R4-1] 20 leads recentes de conta com token expirado não bloqueiam conta saudável (distribuição por conta antes do limite global)', async () => {
    await harness.pg.exec('DELETE FROM recovery_leads')
    const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }

    // 20 leads muito recentes na Empresa 1 (conta act_111222333 com token expirado)
    for (let i = 1; i <= 20; i++) {
      await db.insert(recoveryLeads).values({
        id: 1000 + i,
        companyId: 1,
        phone: `551199997${String(i).padStart(4, '0')}`,
        name: `Lead Expirado ${i}`,
        platform: 'sac',
        channel: 'whatsapp',
        eventType: 'atendimento',
        trackingSource: 'meta_ads',
        metaAdId: `12029980000${String(i).padStart(4, '0')}`,
        createdAt: new Date(Date.UTC(2026, 11, 13, 12, i)),
      })
    }
    // 1 lead mais antigo na Empresa 2 (conta act_444555666 saudável)
    await db.insert(recoveryLeads).values({
      id: 1050,
      companyId: 2,
      phone: '5511999979999',
      name: 'Lead Conta Saudável',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      trackingSource: 'meta_ads',
      metaAdId: '120299800009999',
      createdAt: new Date(Date.UTC(2026, 11, 10, 10, 0)),
    })

    mock.method(console, 'error', () => undefined)
    const calledAccounts: string[] = []
    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization') ?? ''
      const adId = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url).pathname.split('/').pop() ?? ''
      if (auth === `Bearer ${META_TOKEN_1}`) {
        calledAccounts.push('A')
        return new Response(
          JSON.stringify({ error: { message: 'Session has expired', code: 190, error_subcode: 463 } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      if (auth === `Bearer ${META_TOKEN_2}`) {
        calledAccounts.push('B')
        return new Response(
          JSON.stringify({
            id: adId,
            name: 'Anúncio Conta Saudável',
            account_id: '444555666',
            campaign: { id: 'CPB', name: 'Campanha Conta Saudável' },
            adset: { id: 'ASB', name: 'Conjunto Conta Saudável' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Token inesperado: ${auth}`)
    })

    const run1 = await adJobMod.runAdAttributionJob()
    assert.deepEqual(calledAccounts, ['A', 'B'], 'conta saudável deve ser consultada já na 1ª rodada junto com a conta expirada')
    assert.equal(run1.candidates, 20)
    assert.equal(run1.resolved, 1)
    assert.equal(run1.failedPermanent, 0)

    const [healthy] = (await harness.pg.query(
      `SELECT utm_campaign, ad_name, ad_attribution_synced_at FROM recovery_leads WHERE id = 1050`,
    )).rows
    assert.equal(healthy.utm_campaign, null)
    assert.equal(healthy.ad_name, 'Anúncio Conta Saudável')
    assert.ok(healthy.ad_attribution_synced_at)

    const expiredStats = (await harness.pg.query(
      `SELECT count(*) FILTER (WHERE ad_attribution_synced_at IS NULL AND ad_attribution_attempts = 0) AS pending_zero_attempts
         FROM recovery_leads
        WHERE company_id = 1`,
    )).rows[0]
    assert.equal(Number(expiredStats.pending_zero_attempts), 20)
  })
})

describe('GET v1 /leads/:leadId/ad-attribution', () => {
  test('a rota e o job só usam o token de leitura para a empresa autorizada', async (t) => {
    const adId = '120299600002105'
    const readToken = 'token-ficticio-leitura-integracao'
    const previousToken = process.env.META_ADS_READ_TOKEN
    const previousCompanies = process.env.META_ADS_READ_COMPANIES
    const previousAccounts = process.env.META_ADS_READ_ACCOUNTS
    const previousPairs = process.env.META_ADS_READ_PAIRS
    process.env.META_ADS_READ_TOKEN = readToken
    process.env.META_ADS_READ_COMPANIES = '1'
    process.env.META_ADS_READ_ACCOUNTS = 'act_111222333'
    process.env.META_ADS_READ_PAIRS = '1:111222333'
    t.after(async () => {
      if (previousToken === undefined) delete process.env.META_ADS_READ_TOKEN
      else process.env.META_ADS_READ_TOKEN = previousToken
      if (previousCompanies === undefined) delete process.env.META_ADS_READ_COMPANIES
      else process.env.META_ADS_READ_COMPANIES = previousCompanies
      if (previousAccounts === undefined) delete process.env.META_ADS_READ_ACCOUNTS
      else process.env.META_ADS_READ_ACCOUNTS = previousAccounts
      if (previousPairs === undefined) delete process.env.META_ADS_READ_PAIRS
      else process.env.META_ADS_READ_PAIRS = previousPairs
      await harness.pg.exec("UPDATE settings SET meta_ads_account_id = 'act_444555666' WHERE company_id = 2")
    })

    await harness.pg.exec(`
      DELETE FROM recovery_leads;
      UPDATE settings SET meta_ads_account_id = 'act_111222333' WHERE company_id = 2;
    `)
    await harness.pg.query(
      `INSERT INTO recovery_leads (id, company_id, phone, platform, channel, event_type, meta_ad_id)
       VALUES (2105, 1, '5511999982105', 'zouti', 'checkout', 'purchase', $1),
              (2106, 2, '5511999982106', 'zouti', 'checkout', 'purchase', $1)`,
      [adId],
    )

    const authorizations: (string | null)[] = []
    mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const authorization = new Headers(init.headers).get('Authorization')
      authorizations.push(authorization)
      if (authorization === `Bearer ${readToken}`) {
        return Response.json({
          id: adId, account_id: '111222333', name: 'Anúncio da empresa 1',
          campaign: { id: '23850005', name: 'Campanha da empresa 1' },
        })
      }
      return Response.json({ error: { code: 100, message: 'Object cannot be loaded due to missing permissions' } }, { status: 400 })
    })

    const response = await readV1Attribution(2105)
    assert.equal(response.anuncio.campaignId, '23850005')
    assert.deepEqual(authorizations, [`Bearer ${META_TOKEN_1}`, `Bearer ${readToken}`])

    adsAttrMod.clearAdAttributionCache()
    authorizations.length = 0
    const summary = await adJobMod.runAdAttributionJob()
    assert.equal(summary.resolved, 1)
    assert.equal(summary.failedPermanent, 1)
    assert.deepEqual(authorizations.sort(), [`Bearer ${META_TOKEN_1}`, `Bearer ${META_TOKEN_2}`, `Bearer ${readToken}`].sort())
    const { rows } = await harness.pg.query('SELECT meta_campaign_id FROM recovery_leads ORDER BY id')
    assert.deepEqual(rows, [{ meta_campaign_id: '23850005' }, { meta_campaign_id: null }])
  })

  test('expõe só UTMs da URL do clique e ignora colunas legadas e histórico', async () => {
    await harness.pg.query(
      `INSERT INTO recovery_leads (id, company_id, phone, platform, channel, event_type, tracking_source,
          utm_medium, utm_campaign, utm_content, utm_term, meta_ad_id, raw_payload)
       VALUES (2101, 1, '5511999982101', 'sac', 'whatsapp', 'atendimento', 'meta_ads',
          'whatsapp', 'Campanha atual', 'Criativo atual', 'Público atual', '120299600002101', $1::jsonb)`,
      [JSON.stringify([
        { referral: { source_url: 'https://exemplo.invalid/oferta?utm_content=antigo' } },
        { referral: { url: 'https://exemplo.invalid/oferta?utm_content=Criativo+do+clique&utm_term=Publico+do+clique&fbclid=ficticio' } },
        { referral_history: [{ source_url: 'https://exemplo.invalid/oferta?utm_campaign=historico' }] },
      ])],
    )
    const result = await readV1Attribution(2101)
    assert.equal(result.origem, 'lead')
    assert.deepEqual(result.utm, { utm_content: 'Criativo do clique', utm_term: 'Publico do clique' })
  })

  test('sem UTMs do clique, configuração atual da Meta não aparece na resposta', async () => {
    const adId = '120299600002102'
    await harness.pg.query(
      `INSERT INTO recovery_leads (id, company_id, phone, platform, channel, event_type, meta_ad_id, raw_payload)
       VALUES (2102, 1, '5511999982102', 'sac', 'whatsapp', 'atendimento', $1, $2::jsonb)`,
      [adId, JSON.stringify({ referral: { source_url: 'https://exemplo.invalid/oferta?fbclid=ficticio' } })],
    )
    mock.method(globalThis, 'fetch', async () => Response.json({
      id: adId, account_id: '111222333', name: 'Anúncio de teste',
      campaign: { id: '23850001', name: 'Campanha de teste' },
      url_tags: 'utm_content=criativo-atual&utm_term=publico-atual',
    }))
    const result = await readV1Attribution(2102)
    assert.equal(result.anuncio.adName, 'Anúncio de teste')
    assert.deepEqual(result.utm, {})
    assert.doesNotMatch(JSON.stringify(result), /criativo-atual|publico-atual/)

    await harness.pg.query(
      `UPDATE recovery_leads SET utm_content = 'criativo-atual', utm_term = 'publico-atual' WHERE id = 2102`,
    )
    const legacyResult = await readV1Attribution(2102)
    assert.deepEqual(legacyResult.utm, {})
    assert.doesNotMatch(JSON.stringify(legacyResult), /criativo-atual|publico-atual/)
  })

  test('usa as colunas de UTM para checkout mesmo quando o payload contém referral.url', async () => {
    await harness.pg.query(
      `INSERT INTO recovery_leads (id, company_id, phone, platform, channel, event_type, tracking_source, utm_content, raw_payload)
       VALUES (2103, 1, '5511999982103', 'hotmart', 'checkout', 'purchase', 'newsletter-teste', 'link-teste', $1::jsonb)`,
      [JSON.stringify({ referral: { url: 'https://exemplo.invalid/?utm_content=link-do-referral' } })],
    )
    const result = await readV1Attribution(2103)
    assert.deepEqual(result.utm, { utm_source: 'newsletter-teste', utm_content: 'link-teste' })
  })

  for (const { platform, channel, source } of [
    { platform: 'zouti', channel: undefined, source: 'fonte-zouti' },
    { platform: 'zouti', channel: 'checkout', source: 'meta_ads' },
    { platform: 'sac', channel: 'whatsapp', source: 'meta_ads' },
  ]) {
    test(`mantém as UTMs gravadas de ${platform} com canal ${channel ?? 'padrão'} antes e depois do cron`, async () => {
      await harness.pg.exec('DELETE FROM recovery_leads')
      const adId = '120299600002104'
      const expectedUtm = {
        utm_source: source,
        utm_medium: 'midia-original',
        utm_campaign: 'campanha-original',
        utm_content: 'criativo-original',
        utm_term: 'termo-original',
        utm_placement: 'posicao-original',
      }
      const db = harness.db as { insert: (t: unknown) => { values: (v: Record<string, unknown>) => Promise<unknown> } }
      await db.insert(recoveryLeads).values({
        id: 2104, companyId: 1, phone: '5511999982104', platform,
        ...(channel && { channel }),
        trackingSource: expectedUtm.utm_source,
        utmMedium: expectedUtm.utm_medium,
        utmCampaign: expectedUtm.utm_campaign,
        utmContent: expectedUtm.utm_content,
        utmTerm: expectedUtm.utm_term,
        utmPlacement: expectedUtm.utm_placement,
        metaAdId: adId,
        rawPayload: { evento: 'ficticio' },
      })
      const [before] = (await harness.pg.query(`SELECT channel, raw_payload FROM recovery_leads WHERE id = 2104`)).rows
      assert.equal(before.channel, channel ?? 'whatsapp')
      assert.deepEqual(before.raw_payload, { evento: 'ficticio' })
      const beforeCron = await readV1Attribution(2104)

      const job = await adJobMod.runAdAttributionJob({
        fetchAttribution: async () => ({
          ok: true, adId, adName: 'Anúncio de teste',
          adsetId: null, adsetName: null, campaignId: '23850004', campaignName: 'Campanha de teste',
          urlTags: 'utm_content=criativo-atual', urlTagsResolved: 'utm_content=criativo-atual',
          utm: { utm_content: 'criativo-atual' }, dinamico: false,
        }),
      })
      assert.equal(job.resolved, 1)
      const [after] = (await harness.pg.query(`SELECT raw_payload, utm_content FROM recovery_leads WHERE id = 2104`)).rows
      const { referral } = after.raw_payload as { referral: Record<string, unknown> }
      assert.ok(referral.resolved_at)
      assert.equal(referral.source_url, undefined)
      assert.equal(after.utm_content, expectedUtm.utm_content)

      for (const response of [beforeCron, await readV1Attribution(2104)]) {
        assert.equal(response.origem, 'lead')
        assert.deepEqual(response.utm, expectedUtm)
      }
    })
  }
})

describe('GET /api/cron/resolve-ad-attribution', () => {
  test('rejeita 500 sem CRON_SECRET, 401 sem Bearer ou com ?secret=, e respeita advisory lock', async () => {
    const prevCronSecret = process.env.CRON_SECRET
    const prevDbUrl = process.env.DATABASE_URL
    try {
      delete process.env.CRON_SECRET
      const resNoEnv = await cronRoute.GET(new NextRequest('http://localhost/api/cron/resolve-ad-attribution'))
      assert.equal(resNoEnv.status, 500)

      process.env.CRON_SECRET = 'segredo-cron-ficticio-teste'
      process.env.DATABASE_URL = 'postgres://ficticio:ficticio@invalid.test:1/ficticio'

      const resNoAuth = await cronRoute.GET(new NextRequest('http://localhost/api/cron/resolve-ad-attribution'))
      assert.equal(resNoAuth.status, 401)

      const resWrongAuth = await cronRoute.GET(new NextRequest('http://localhost/api/cron/resolve-ad-attribution', {
        headers: { Authorization: 'Bearer segredo-errado' },
      }))
      assert.equal(resWrongAuth.status, 401)

      const resQuerySecret = await cronRoute.GET(
        new NextRequest('http://localhost/api/cron/resolve-ad-attribution?secret=segredo-cron-ficticio-teste'),
      )
      assert.equal(resQuerySecret.status, 401)

      // Advisory lock ocupado -> retorna 200 skipped: already_running
      lockBusy = true
      const resLocked = await cronRoute.GET(new NextRequest('http://localhost/api/cron/resolve-ad-attribution', {
        headers: { Authorization: 'Bearer segredo-cron-ficticio-teste' },
      }))
      assert.equal(resLocked.status, 200)
      assert.deepEqual(await resLocked.json(), { ok: true, skipped: 'already_running' })
      assert.equal(lastLockKeySeen, adJobMod.CRON_AD_ATTRIBUTION_ADVISORY_LOCK_KEY)
      assert.notEqual(lastLockKeySeen, 77422001)

      // Advisory lock livre -> executa job e devolve resumo 200
      lockBusy = false
      await harness.pg.exec('DELETE FROM recovery_leads')
      const resOk = await cronRoute.GET(new NextRequest('http://localhost/api/cron/resolve-ad-attribution', {
        headers: { Authorization: 'Bearer segredo-cron-ficticio-teste' },
      }))
      assert.equal(resOk.status, 200)
      assert.deepEqual(await resOk.json(), {
        ok: true,
        candidates: 0,
        resolved: 0,
        failedPermanent: 0,
        failedRetryable: 0,
        apiCalls: 0,
      })
      assert.equal(lockAcquireCount, 2)
      assert.equal(lockReleaseCount, 1)
    } finally {
      if (prevCronSecret === undefined) delete process.env.CRON_SECRET
      else process.env.CRON_SECRET = prevCronSecret
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = prevDbUrl
    }
  })
})
