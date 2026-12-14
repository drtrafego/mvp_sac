// Testes unitários da Fatia 3 (CTWA referral + Marketing API retryability).
// Uso: node --import tsx --test scripts/ctwa-capture-and-job.test.ts
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, mock, test } from 'node:test'
import {
  buildStoredReferralPayload,
  extractAdReferral,
  summarizeReferralForAudit,
} from '../src/lib/whatsapp/ad-referral'
import { clearAdAttributionCache, fetchAdAttribution } from '../src/lib/ads-attribution'

afterEach(() => {
  mock.restoreAll()
  clearAdAttributionCache()
})

describe('extractAdReferral e buildStoredReferralPayload', () => {
  test('captura todos os metadados CTWA válidos e trunca campos de texto', () => {
    const longBody = 'B'.repeat(1200)
    const longHeadline = 'H'.repeat(250)
    const longClid = 'C'.repeat(350)
    const result = extractAdReferral({
      referral: {
        source_type: 'AD',
        source_id: '120248976767490686',
        headline: `  ${longHeadline}\u0000 `,
        body: ` ${longBody}\n `,
        source_url: 'https://www.instagram.com/p/AbCdE12/?utm_source=ig',
        media_type: 'VIDEO',
        image_url: 'https://cdn.exemplo.invalid/img/foto.jpg?sig=1',
        video_url: 'https://cdn.exemplo.invalid/vid/anuncio.mp4?sig=2',
        thumbnail_url: 'https://cdn.exemplo.invalid/thumb/capa.jpg?sig=3',
        ctwa_clid: longClid,
      },
    })

    assert.ok(result)
    assert.equal(result.sourceType, 'ad')
    assert.equal(result.metaAdId, '120248976767490686')
    assert.equal(result.headline, 'H'.repeat(200))
    assert.equal(result.adName, result.headline)
    assert.equal(result.body, 'B'.repeat(1000))
    assert.equal(result.sourceUrl, 'https://www.instagram.com/p/AbCdE12/?utm_source=ig')
    assert.equal(result.mediaType, 'video')
    assert.equal(result.imageUrl, 'https://cdn.exemplo.invalid/img/foto.jpg')
    assert.equal(result.videoUrl, 'https://cdn.exemplo.invalid/vid/anuncio.mp4')
    assert.equal(result.thumbnailUrl, 'https://cdn.exemplo.invalid/thumb/capa.jpg')
    assert.equal(result.ctwaClid, 'C'.repeat(300))
  })

  test('rejeita URLs inválidas, com protocolo fora de HTTP(S) ou acima do limite', () => {
    const cases = [
      'javascript:alert(1)',
      'ftp://cdn.exemplo.invalid/foto.jpg',
      'data:image/png;base64,AAAA',
      'not-a-valid-url',
      `https://cdn.exemplo.invalid/${'a'.repeat(1000)}`,
    ]

    for (const badUrl of cases) {
      const r = extractAdReferral({
        referral: {
          source_type: 'ad',
          source_id: '120248976767490686',
          headline: 'Anúncio Teste',
          source_url: badUrl,
          image_url: badUrl,
          video_url: badUrl,
          thumbnail_url: badUrl,
          ctwa_clid: 'clid-ficticio-123',
        },
      })
      assert.ok(r, `referral deve continuar aceito para URL ruim: ${badUrl}`)
      assert.equal(r.sourceUrl, null, `sourceUrl deve rejeitar: ${badUrl}`)
      assert.equal(r.imageUrl, null, `imageUrl deve rejeitar: ${badUrl}`)
      assert.equal(r.videoUrl, null, `videoUrl deve rejeitar: ${badUrl}`)
      assert.equal(r.thumbnailUrl, null, `thumbnailUrl deve rejeitar: ${badUrl}`)
    }

    const tooLongSourceUrl = `https://exemplo.invalid/${'x'.repeat(500)}`
    const rLongSource = extractAdReferral({
      referral: {
        source_type: 'ad',
        source_id: '120248976767490686',
        source_url: tooLongSourceUrl,
        media_type: 'audio',
      },
    })
    assert.ok(rLongSource)
    assert.equal(rLongSource.sourceUrl, null)
    assert.equal(rLongSource.mediaType, null)
  })

  test('normaliza HTTP(S) com credenciais e mantém somente os cinco parâmetros UTM', () => {
    const dirty = 'http://user:pass@exemplo.invalid/referral?ctwa_clid=clid-teste&access_token=token-teste' +
      '&token=x&key=x&sig=x&signature=x&fbclid=x&utm_id=x&utm_placement=x' +
      '&utm_source=ig&utm_medium=meta&utm_campaign=teste&utm_content=criativo&utm_term=publico#fragmento'
    const referral = extractAdReferral({ referral: { source_type: 'ad', source_url: dirty } })
    assert.equal(referral?.sourceUrl, 'http://exemplo.invalid/referral?utm_source=ig&utm_medium=meta&utm_campaign=teste&utm_content=criativo&utm_term=publico')
  })

  test('buildStoredReferralPayload monta objeto seguro sem vazar ctwa_clid', () => {
    const referral = extractAdReferral({
      referral: {
        source_type: 'post',
        source_id: '120248976767490686',
        headline: 'Headline Teste',
        body: 'Corpo do anúncio fictício',
        source_url: 'https://fb.me/ficticio',
        media_type: 'image',
        image_url: 'https://cdn.exemplo.invalid/capa.jpg',
        ctwa_clid: 'CLID-SECRETO-NAO-VAZAR',
      },
    })
    assert.ok(referral)
    const fixedDate = new Date('2026-12-13T10:00:00.000Z')
    const stored = buildStoredReferralPayload(referral, fixedDate)

    assert.deepEqual(stored, {
      source_type: 'post',
      source_id: '120248976767490686',
      headline: 'Headline Teste',
      body: 'Corpo do anúncio fictício',
      source_url: 'https://fb.me/ficticio',
      media_type: 'image',
      image_url: 'https://cdn.exemplo.invalid/capa.jpg',
      video_url: null,
      thumbnail_url: null,
      has_clid: true,
      captured_at: '2026-12-13T10:00:00.000Z',
    })
    assert.equal('ctwa_clid' in stored, false)
    assert.equal(JSON.stringify(stored).includes('CLID-SECRETO-NAO-VAZAR'), false)
  })

  test('summarizeReferralForAudit nunca expõe ctwa_clid, headline, body ou URLs', () => {
    const summary = summarizeReferralForAudit({
      referral: {
        source_type: 'ad',
        source_id: '120248976767490686',
        ctwa_clid: 'CLID-SECRETO-AUDITORIA',
        headline: 'Título Secreto Teste',
        body: 'Texto longo do corpo do anúncio',
        source_url: 'https://fb.me/url-secreta',
        media_type: 'image',
        image_url: 'https://cdn.exemplo.invalid/imagem-secreta.jpg',
        video_url: 'https://cdn.exemplo.invalid/video-secreto.mp4',
        thumbnail_url: 'https://cdn.exemplo.invalid/thumb-secreta.jpg',
      },
    })

    const serialized = JSON.stringify(summary)
    for (const forbidden of [
      'CLID-SECRETO-AUDITORIA',
      'Título Secreto Teste',
      'Texto longo do corpo do anúncio',
      'https://fb.me/url-secreta',
      'imagem-secreta.jpg',
      'video-secreto.mp4',
      'thumb-secreta.jpg',
      '120248976767490686',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `auditoria não pode vazar: ${forbidden}`)
    }
    assert.equal(summary.present, true)
    assert.equal(summary.accepted, true)
    assert.equal(summary.sourceType, 'ad')
    assert.equal(summary.hasSourceId, true)
    assert.equal(summary.hasClid, true)
    assert.ok(summary.keys.includes('body'))
    assert.ok(summary.keys.includes('media_type'))
    assert.ok(summary.keys.includes('image_url'))
    assert.deepEqual(Object.keys(summary).sort(), ['accepted', 'hasClid', 'hasSourceId', 'keys', 'present', 'sourceType'])
  })

  test('trunca por code points Unicode sem partir par substituto (emoji) e remove surrogates isolados', () => {
    const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    const result = extractAdReferral({
      referral: {
        source_type: 'ad',
        source_id: '120248976767490686',
        headline: `${'H'.repeat(199)}🚀🔥`,
        body: `${'B'.repeat(999)}🚀🔥`,
        ctwa_clid: `${'C'.repeat(299)}🚀🔥`,
      },
    })
    assert.ok(result)
    assert.equal(loneSurrogateRe.test(result.headline ?? ''), false, 'headline não pode ter surrogate isolado')
    assert.equal(loneSurrogateRe.test(result.body ?? ''), false, 'body não pode ter surrogate isolado')
    assert.equal(loneSurrogateRe.test(result.ctwaClid ?? ''), false, 'ctwaClid não pode ter surrogate isolado')
    assert.equal(Array.from(result.headline ?? '').length, 200)
    assert.equal(Array.from(result.body ?? '').length, 1000)
    assert.equal(Array.from(result.ctwaClid ?? '').length, 300)
    assert.ok((result.headline ?? '').endsWith('🚀'))
    assert.ok((result.body ?? '').endsWith('🚀'))

    const withLoneInput = extractAdReferral({
      referral: {
        source_type: 'ad',
        source_id: '120248976767490686',
        headline: 'Oferta \uD83D especial',
        body: 'Corpo \uDE80 teste',
      },
    })
    assert.ok(withLoneInput)
    assert.equal(loneSurrogateRe.test(withLoneInput.headline ?? ''), false)
    assert.equal(loneSurrogateRe.test(withLoneInput.body ?? ''), false)
  })
})

describe('fetchAdAttribution retryable vs permanente', () => {
  const FAKE_TOKEN = 'token-ficticio-ads-123456'
  const ACCOUNT_ID = 'act_111222333'

  test('marca retryable=true para HTTP 429, 500, 503, timeout e falha de rede (e não faz cache)', async () => {
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls++
      return new Response(JSON.stringify({ error: { message: 'User request limit reached' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })
    })
    const r429 = await fetchAdAttribution(FAKE_TOKEN, '120200000000001', ACCOUNT_ID)
    assert.equal(r429.ok, false)
    if (!r429.ok) {
      assert.equal(r429.statusCode, 429)
      assert.equal(r429.retryable, true)
    }

    // Erro retryable não deve ficar em cache: próxima chamada com mesmo ad_id deve ir à rede
    mock.restoreAll()
    mock.method(globalThis, 'fetch', async () => {
      calls++
      return new Response(JSON.stringify({ error: { message: 'Internal error' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    })
    const r500 = await fetchAdAttribution(FAKE_TOKEN, '120200000000001', ACCOUNT_ID)
    assert.equal(r500.ok, false)
    if (!r500.ok) {
      assert.equal(r500.statusCode, 500)
      assert.equal(r500.retryable, true)
    }
    assert.equal(calls, 2)

    mock.restoreAll()
    mock.method(globalThis, 'fetch', async () => {
      const err = new Error('The operation was aborted due to timeout')
      err.name = 'TimeoutError'
      throw err
    })
    const rTimeout = await fetchAdAttribution(FAKE_TOKEN, '120200000000002', ACCOUNT_ID)
    assert.equal(rTimeout.ok, false)
    if (!rTimeout.ok) {
      assert.equal(rTimeout.retryable, true)
    }

    mock.restoreAll()
    mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('fetch failed')
    })
    const rNet = await fetchAdAttribution(FAKE_TOKEN, '120200000000003', ACCOUNT_ID)
    assert.equal(rNet.ok, false)
    if (!rNet.ok) {
      assert.equal(rNet.retryable, true)
    }
  })

  test('classifica HTTP 400 com códigos de rate limit da Graph (80004, 17, 4, 32, 613) como retryable e rateLimited sem cache', async () => {
    for (const code of [80004, 17, 4, 32, 613]) {
      let fetchCalls = 0
      mock.restoreAll()
      mock.method(globalThis, 'fetch', async () => {
        fetchCalls++
        return new Response(
          JSON.stringify({ error: { message: `Rate limit code ${code}`, code } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      })
      const adId = `1202990000${String(code).padStart(5, '0')}`
      const res1 = await fetchAdAttribution(FAKE_TOKEN, adId, ACCOUNT_ID)
      assert.equal(res1.ok, false)
      if (!res1.ok) {
        assert.equal(res1.statusCode, 400)
        assert.equal(res1.graphErrorCode, code)
        assert.equal(res1.rateLimited, true, `código ${code} deve ser rateLimited=true`)
        assert.equal(res1.retryable, true, `código ${code} deve ser retryable=true`)
      }
      // Não deve ficar em cache: segunda chamada volta à rede
      await fetchAdAttribution(FAKE_TOKEN, adId, ACCOUNT_ID)
      assert.equal(fetchCalls, 2, `código ${code} não deve ficar em cache`)
    }

    // HTTP 400 com código 100 (erro definitivo) continua retryable=false
    mock.restoreAll()
    mock.method(globalThis, 'fetch', async () => new Response(
      JSON.stringify({ error: { message: 'Unsupported get request', code: 100 } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    ))
    const permanent400 = await fetchAdAttribution(FAKE_TOKEN, '120299000000100', ACCOUNT_ID)
    assert.equal(permanent400.ok, false)
    if (!permanent400.ok) {
      assert.equal(permanent400.statusCode, 400)
      assert.equal(permanent400.retryable, false)
      assert.notEqual(permanent400.rateLimited, true)
    }
  })

  test('marca retryable=false para 400, 403, 404, conta divergente, token ausente e ad_id inválido', async () => {
    const rBadId = await fetchAdAttribution(FAKE_TOKEN, 'abc-invalido', ACCOUNT_ID)
    assert.equal(rBadId.ok, false)
    if (!rBadId.ok) assert.equal(rBadId.retryable, false)

    const rNoToken = await fetchAdAttribution('', '120200000000010', ACCOUNT_ID)
    assert.equal(rNoToken.ok, false)
    if (!rNoToken.ok) assert.equal(rNoToken.retryable, false)

    const rNoAcc = await fetchAdAttribution(FAKE_TOKEN, '120200000000010', '')
    assert.equal(rNoAcc.ok, false)
    if (!rNoAcc.ok) assert.equal(rNoAcc.retryable, false)

    for (const status of [400, 403, 404]) {
      mock.restoreAll()
      mock.method(globalThis, 'fetch', async () => new Response(
        JSON.stringify({ error: { message: `Graph error ${status}` } }),
        { status, headers: { 'content-type': 'application/json' } },
      ))
      const res = await fetchAdAttribution(FAKE_TOKEN, `120200000000${status}`, ACCOUNT_ID)
      assert.equal(res.ok, false)
      if (!res.ok) {
        assert.equal(res.statusCode, status)
        assert.equal(res.retryable, false)
      }
    }

    mock.restoreAll()
    mock.method(globalThis, 'fetch', async () => new Response(
      JSON.stringify({
        id: '120200000000099',
        name: 'Anúncio de Outra Conta',
        account_id: '999888777',
        campaign: { id: '9991', name: 'Campanha Alheia' },
        adset: { id: '9992', name: 'Conjunto Alheio' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const rCrossTenant = await fetchAdAttribution(FAKE_TOKEN, '120200000000099', ACCOUNT_ID)
    assert.equal(rCrossTenant.ok, false)
    if (!rCrossTenant.ok) {
      assert.equal(rCrossTenant.retryable, false)
      assert.equal(rCrossTenant.error, 'anúncio não pertence à conta configurada')
    }
  })

  test('Graph precisa devolver o ID consultado, inclusive quando a conta coincide', async () => {
    for (const id of [undefined, '120200000000098']) {
      mock.restoreAll()
      mock.method(globalThis, 'fetch', async () => new Response(
        JSON.stringify({ id, account_id: ACCOUNT_ID, name: 'Criativo fictício' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ))
      const result = await fetchAdAttribution(FAKE_TOKEN, '120200000000097', ACCOUNT_ID)
      assert.equal(result.ok, false)
      if (!result.ok) assert.equal(result.adIdMismatch, true)
    }
  })

  test('[Codex R2-2] HTTP 200 com timeout na leitura do corpo ou JSON truncado é retryable=true (nunca erro permanente) e respeita timeoutMs', async () => {
    let calls = 0
    mock.method(globalThis, 'fetch', async () => {
      calls++
      return {
        ok: true,
        status: 200,
        json: async () => {
          const err = new Error('The operation was aborted due to timeout while reading body')
          err.name = 'TimeoutError'
          throw err
        },
      } as unknown as Response
    })

    const rBodyTimeout = await fetchAdAttribution(FAKE_TOKEN, '120299100000201', ACCOUNT_ID)
    assert.equal(rBodyTimeout.ok, false)
    if (!rBodyTimeout.ok) {
      assert.equal(rBodyTimeout.retryable, true, 'timeout ao ler corpo HTTP 200 deve ser retentável')
      assert.equal(/não pertence à conta/.test(rBodyTimeout.error), false)
    }

    // Não deve entrar em cache: nova chamada tenta novamente
    await fetchAdAttribution(FAKE_TOKEN, '120299100000201', ACCOUNT_ID)
    assert.equal(calls, 2)

    // HTTP 200 com JSON truncado também deve ser retentável
    mock.restoreAll()
    mock.method(globalThis, 'fetch', async () => new Response('{"id":"120299100000202","account_id":', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const rTruncated = await fetchAdAttribution(FAKE_TOKEN, '120299100000202', ACCOUNT_ID)
    assert.equal(rTruncated.ok, false)
    if (!rTruncated.ok) {
      assert.equal(rTruncated.retryable, true)
      assert.equal(/não pertence à conta/.test(rTruncated.error), false)
    }

    // Respeita timeoutMs customizado (ex.: orçamento restante da rodada do cron)
    mock.restoreAll()
    mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          reject(signal.reason ?? new Error('aborted'))
          return
        }
        // Mantém o event loop vivo enquanto aguarda o AbortSignal.timeout (timer unref no Node 22)
        const keepAlive = setTimeout(() => reject(new Error('timeout fallback')), 2000)
        signal?.addEventListener('abort', () => {
          clearTimeout(keepAlive)
          reject(signal.reason ?? new Error('aborted'))
        }, { once: true })
      })
    })
    const started = Date.now()
    const rCustomTimeout = await fetchAdAttribution(FAKE_TOKEN, '120299100000203', ACCOUNT_ID, { timeoutMs: 60 })
    const elapsed = Date.now() - started
    assert.equal(rCustomTimeout.ok, false)
    if (!rCustomTimeout.ok) {
      assert.equal(rCustomTimeout.retryable, true)
    }
    assert.ok(elapsed < 1000, `timeoutMs customizado deve abortar rápido (levou ${elapsed}ms)`)
  })

  test('[Codex R3-2] classifica HTTP 400 com códigos de sessão/token inválido (190, 102, 463, 467) como authInvalid e retryable sem cache', async () => {
    const authCases = [
      { code: 190, subcode: 463 },
      { code: 190, subcode: 467 },
      { code: 102 },
      { code: 463 },
      { code: 467 },
    ]
    for (const c of authCases) {
      let calls = 0
      mock.restoreAll()
      mock.method(globalThis, 'fetch', async () => {
        calls++
        return new Response(
          JSON.stringify({
            error: {
              message: `Session expired (${c.code})`,
              code: c.code,
              ...(c.subcode ? { error_subcode: c.subcode } : {}),
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      })
      const adId = `120299300${String(c.code).padStart(3, '0')}${String(c.subcode ?? 0).padStart(3, '0')}`
      const res = await fetchAdAttribution(FAKE_TOKEN, adId, ACCOUNT_ID)
      assert.equal(res.ok, false)
      if (!res.ok) {
        assert.equal(res.statusCode, 400)
        assert.equal(res.graphErrorCode, c.code)
        assert.equal(res.authInvalid, true, `código ${c.code}/${c.subcode ?? '-'} deve ser authInvalid=true`)
        assert.equal(res.retryable, true, `código ${c.code}/${c.subcode ?? '-'} deve ser retryable=true`)
        assert.notEqual(res.rateLimited, true)
      }
      // Nunca deve entrar em cache
      await fetchAdAttribution(FAKE_TOKEN, adId, ACCOUNT_ID)
      assert.equal(calls, 2)
    }
  })
})

describe('fetchAdAttribution com META_ADS_READ_TOKEN', () => {
  const COMPANY_TOKEN = 'token-ficticio-empresa-ads'
  const READ_TOKEN = 'token-ficticio-leitura-ads'
  const AD_ID = '120299500000001'
  const ACCOUNT_ID = 'act_111222333'
  const OPTIONS = { companyId: 292 }
  const GRAPH_MESSAGE = 'Unsupported get request. Object could not be loaded due to missing permissions'
  let previousReadToken: string | undefined
  let previousReadCompanies: string | undefined
  let previousReadAccounts: string | undefined
  let previousReadPairs: string | undefined

  beforeEach(() => {
    previousReadToken = process.env.META_ADS_READ_TOKEN
    previousReadCompanies = process.env.META_ADS_READ_COMPANIES
    previousReadAccounts = process.env.META_ADS_READ_ACCOUNTS
    previousReadPairs = process.env.META_ADS_READ_PAIRS
    delete process.env.META_ADS_READ_TOKEN
    process.env.META_ADS_READ_COMPANIES = ' 7, 292 '
    process.env.META_ADS_READ_ACCOUNTS = ' act_444555666, , 111222333 '
    process.env.META_ADS_READ_PAIRS = ' 7:act_444555666, 292:111222333 '
  })

  afterEach(() => {
    if (previousReadToken === undefined) delete process.env.META_ADS_READ_TOKEN
    else process.env.META_ADS_READ_TOKEN = previousReadToken
    if (previousReadCompanies === undefined) delete process.env.META_ADS_READ_COMPANIES
    else process.env.META_ADS_READ_COMPANIES = previousReadCompanies
    if (previousReadAccounts === undefined) delete process.env.META_ADS_READ_ACCOUNTS
    else process.env.META_ADS_READ_ACCOUNTS = previousReadAccounts
    if (previousReadPairs === undefined) delete process.env.META_ADS_READ_PAIRS
    else process.env.META_ADS_READ_PAIRS = previousReadPairs
  })

  function graphError(code = 100, status = 400, message = GRAPH_MESSAGE, errorSubcode?: number) {
    return Response.json({ error: { code, message, error_subcode: errorSubcode } }, { status })
  }

  test('usa o token de leitura após código 100 com a mesma URL e o mesmo prazo', async () => {
    process.env.META_ADS_READ_TOKEN = ` ${READ_TOKEN} `
    const calls = mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const authorization = new Headers(init.headers).get('Authorization')
      if (authorization === `Bearer ${COMPANY_TOKEN}`) return graphError()
      assert.equal(authorization, `Bearer ${READ_TOKEN}`)
      return Response.json({
        id: AD_ID,
        account_id: '111222333',
        campaign: { id: '101', name: 'Campanha AutonomIA' },
        adset: { id: '201', name: 'Conjunto AutonomIA' },
        url_tags: 'utm_campaign={{campaign.name}}',
      })
    })

    const result = await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)
    assert.ok(result.ok)
    assert.equal(result.campaignId, '101')
    assert.equal(result.adsetId, '201')
    assert.deepEqual(result.utm, { utm_campaign: 'Campanha AutonomIA' })
    assert.equal(calls.mock.callCount(), 2)
    const [[companyUrl, companyInit], [readUrl, readInit]] = calls.mock.calls.map(call => call.arguments)
    assert.ok(companyInit && readInit)
    assert.equal(readUrl, companyUrl)
    const requestedFields = new URL(String(readUrl)).searchParams.get('fields') ?? ''
    assert.ok(requestedFields.includes('creative{url_tags}'))
    assert.ok(!requestedFields.split(',').includes('url_tags'))
    assert.equal(readInit.method, companyInit.method)
    assert.equal(readInit.signal, companyInit.signal)

    assert.deepEqual(await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS), result)
    assert.equal(calls.mock.callCount(), 2)
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, { companyId: 29 })).ok, false)
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID)).ok, false)
    assert.equal(calls.mock.callCount(), 3)
    delete process.env.META_ADS_READ_TOKEN
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, false)
    assert.equal(calls.mock.callCount(), 3)
  })

  test('desliga o fallback quando a lista de empresas está ausente ou vazia', async () => {
    process.env.META_ADS_READ_TOKEN = READ_TOKEN
    const calls = mock.method(globalThis, 'fetch', async () => graphError())
    delete process.env.META_ADS_READ_COMPANIES
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, false)
    process.env.META_ADS_READ_COMPANIES = ' , '
    clearAdAttributionCache()
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, false)
    assert.equal(calls.mock.callCount(), 2)
  })

  test('só usa o token de leitura para a conta esperada quando ela está na lista', async () => {
    const otherAccount = '999888777'
    process.env.META_ADS_READ_TOKEN = READ_TOKEN
    process.env.META_ADS_READ_PAIRS += `,292:${otherAccount}`
    const authorizations: (string | null)[] = []
    mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const authorization = new Headers(init.headers).get('Authorization')
      authorizations.push(authorization)
      if (authorization === `Bearer ${COMPANY_TOKEN}`) return graphError()
      assert.equal(authorization, `Bearer ${READ_TOKEN}`)
      return Response.json({ id: AD_ID, account_id: otherAccount })
    })

    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, otherAccount, OPTIONS)).ok, false)
    assert.deepEqual(authorizations, [`Bearer ${COMPANY_TOKEN}`])

    process.env.META_ADS_READ_ACCOUNTS = ` ${ACCOUNT_ID}, act_${otherAccount} `
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, otherAccount, OPTIONS)).ok, true)
    assert.deepEqual(authorizations, [`Bearer ${COMPANY_TOKEN}`, `Bearer ${READ_TOKEN}`])

    process.env.META_ADS_READ_ACCOUNTS = ACCOUNT_ID
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, otherAccount, OPTIONS)).ok, false)
    assert.deepEqual(authorizations, [`Bearer ${COMPANY_TOKEN}`, `Bearer ${READ_TOKEN}`])
  })

  test('desliga o fallback quando a lista de contas está ausente ou vazia', async () => {
    process.env.META_ADS_READ_TOKEN = READ_TOKEN
    const calls = mock.method(globalThis, 'fetch', async () => graphError())
    delete process.env.META_ADS_READ_ACCOUNTS
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, false)
    process.env.META_ADS_READ_ACCOUNTS = ' , '
    clearAdAttributionCache()
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, false)
    assert.equal(calls.mock.callCount(), 2)
  })

  test('desliga o fallback sem o par empresa:conta, inclusive com sucesso anterior em cache', async () => {
    process.env.META_ADS_READ_TOKEN = READ_TOKEN
    const calls = mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      if (new Headers(init.headers).get('Authorization') === `Bearer ${COMPANY_TOKEN}`) return graphError()
      return Response.json({ id: AD_ID, account_id: ACCOUNT_ID })
    })

    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, true)
    delete process.env.META_ADS_READ_PAIRS
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, false)
    process.env.META_ADS_READ_PAIRS = '7:111222333, 292:act_444555666'
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, false)
    assert.equal(calls.mock.callCount(), 3)
  })

  test('sem token de leitura retorna o mesmo erro permanente e permite o fallback se configurado depois', async () => {
    const calls = mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      if (new Headers(init.headers).get('Authorization') === `Bearer ${COMPANY_TOKEN}`) return graphError()
      return Response.json({ id: AD_ID, account_id: ACCOUNT_ID })
    })

    assert.deepEqual(await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS), {
      ok: false,
      error: GRAPH_MESSAGE,
      statusCode: 400,
      graphErrorCode: 100,
      retryable: false,
    })
    assert.equal(calls.mock.callCount(), 1)
    process.env.META_ADS_READ_TOKEN = READ_TOKEN
    assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, true)
  })

  test('recusa anúncio de outra conta retornado pelo token de leitura', async () => {
    process.env.META_ADS_READ_TOKEN = READ_TOKEN
    const calls = mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      if (new Headers(init.headers).get('Authorization') === `Bearer ${COMPANY_TOKEN}`) return graphError()
      return Response.json({ id: AD_ID, account_id: '999888777', campaign: { id: '991', name: 'Campanha Alheia' } })
    })

    const result = await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)
    assert.ok(!result.ok)
    assert.equal(result.error, 'anúncio não pertence à conta configurada')
    assert.equal(result.retryable, false)
    assert.equal(calls.mock.callCount(), 2)
  })

  test('não usa o token de leitura para erros de autenticação ou rate limit', async () => {
    process.env.META_ADS_READ_TOKEN = READ_TOKEN
    const cases = [
      { code: 190 }, { code: 102 }, { code: 463 }, { code: 467 },
      { code: 100, subcode: 463 }, { code: 100, subcode: 467 },
      { code: 4, rateLimited: true }, { code: 100, status: 429, rateLimited: true },
    ]
    for (const { code, status, subcode, rateLimited } of cases) {
      const calls = mock.method(globalThis, 'fetch', async () => graphError(code, status, GRAPH_MESSAGE, subcode))
      const result = await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)
      assert.ok(!result.ok)
      assert.equal(result.graphErrorCode, code)
      assert.equal(result.retryable, true)
      assert.equal(result.rateLimited, rateLimited)
      assert.equal(result.authInvalid, rateLimited ? undefined : true)
      assert.equal(calls.mock.callCount(), 1)
      calls.mock.restore()
    }
  })

  test('só repete HTTP 400 com código 100 e mensagem de falta de acesso', async () => {
    process.env.META_ADS_READ_TOKEN = READ_TOKEN
    for (const { status, message, retryable } of [
      { status: 400, message: 'Invalid parameter', retryable: false },
      { status: 403, message: GRAPH_MESSAGE, retryable: false },
      { status: 408, message: GRAPH_MESSAGE, retryable: true },
      { status: 503, message: GRAPH_MESSAGE, retryable: true },
    ]) {
      clearAdAttributionCache()
      const calls = mock.method(globalThis, 'fetch', async () => graphError(100, status, message))
      const result = await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)
      assert.ok(!result.ok)
      assert.equal(result.statusCode, status)
      assert.equal(result.retryable, retryable)
      assert.equal(calls.mock.callCount(), 1)
      calls.mock.restore()
    }

    const calls = mock.method(globalThis, 'fetch', async () => {
      throw new DOMException('Timeout na consulta à Graph API', 'TimeoutError')
    })
    const result = await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)
    assert.ok(!result.ok)
    assert.equal(result.retryable, true)
    assert.equal(calls.mock.callCount(), 1)
  })

  test('redige ambos os tokens do erro do fallback e não faz uma terceira chamada', async () => {
    process.env.META_ADS_READ_TOKEN = READ_TOKEN
    const message = `Unsupported get request: ${READ_TOKEN}, ${COMPANY_TOKEN}`
    const calls = mock.method(globalThis, 'fetch', async () => graphError(100, 400, message))

    const result = await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)
    assert.ok(!result.ok)
    assert.equal(result.error, 'Unsupported get request: [redacted], [redacted]')
    assert.equal(calls.mock.callCount(), 2)
  })

  test('não repete a chamada com token de leitura em branco ou igual ao da empresa', async () => {
    for (const readToken of ['   ', ` ${COMPANY_TOKEN} `]) {
      process.env.META_ADS_READ_TOKEN = readToken
      clearAdAttributionCache()
      const calls = mock.method(globalThis, 'fetch', async () => graphError())
      assert.equal((await fetchAdAttribution(COMPANY_TOKEN, AD_ID, ACCOUNT_ID, OPTIONS)).ok, false)
      assert.equal(calls.mock.callCount(), 1)
      calls.mock.restore()
    }
  })
})
