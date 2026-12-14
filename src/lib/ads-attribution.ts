/**
 * Atribuição de anúncio (Meta Marketing API) para um lead.
 *
 * Porta de agente_painel/app.py (utm_do_anuncio, campanhas_da_conta,
 * conta_do_agente): dado o ad_id do anúncio que trouxe o lead, consulta a
 * Graph API da conta de anúncios do CLIENTE e devolve campanha/conjunto/
 * anúncio e o url_tags (Parâmetros de URL da campanha) já com as macros
 * ({{campaign.name}} etc.) resolvidas, exatamente como a Meta resolve ao
 * montar o link do anúncio.
 *
 * Host correto: graph.facebook.com (Marketing API, dados de ANÚNCIO), nunca
 * graph.instagram.com — confirmado lendo graph_get() no painel antigo.
 */

import { createHash } from 'node:crypto'
import { sanitizeReferralUrl } from './whatsapp/ad-referral'

const GRAPH_VERSION = (process.env.META_GRAPH_VERSION || 'v21.0').trim()
const GRAPH_HOST = 'https://graph.facebook.com'
export const AD_ATTRIBUTION_REQUEST_TIMEOUT_MS = 15000
const REQUEST_TIMEOUT_MS = AD_ATTRIBUTION_REQUEST_TIMEOUT_MS

export interface AdAttributionOk {
  ok: true
  // Presente nas respostas da Graph validadas por fetchAdAttribution.
  accountId?: string
  adId: string
  adName: string | null
  adsetId: string | null
  adsetName: string | null
  campaignId: string | null
  campaignName: string | null
  urlTags: string | null
  urlTagsResolved: string | null
  utm: Record<string, string>
  dinamico: boolean // sobrou {{macro}} sem resolver (placement/site_source_name só se sabe no clique)
}

// Códigos de rate limit retornados pela Graph/Marketing API da Meta, muitas
// vezes encapsulados em HTTP 400 em vez de HTTP 429:
// 4 (app limit), 17 (user limit), 32 (page limit), 613 (custom rate limit),
// 80004 (ad account call limit).
export const META_GRAPH_RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80004])

// Códigos de token/sessão inválida ou expirada na Graph API da Meta:
// 190 (OAuth access token expired/invalid), 102 (API session invalid),
// 463 (expired) e 467 (invalid access token — em code ou error_subcode).
export const META_GRAPH_AUTH_ERROR_CODES = new Set([102, 190, 463, 467])
export const META_GRAPH_AUTH_ERROR_SUBCODES = new Set([463, 467])

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

export interface AdAttributionErr {
  ok: false
  error: string
  statusCode?: number
  graphErrorCode?: number
  rateLimited?: boolean
  authInvalid?: boolean
  adIdMismatch?: boolean
  retryable?: boolean
}

export type AdAttributionResult = AdAttributionOk | AdAttributionErr

type AdAttributionLookup = {
  value: AdAttributionResult
  allowsReadToken: boolean
}

// Cache de 1h em memória por processo: url_tags quase nunca muda e o mesmo
// anúncio traz dezenas de leads. Mesmo TTL do painel antigo (ADS_TTL).
// ATENÇÃO: é cache POR INSTÂNCIA de processo, sem garantia nenhuma entre
// invocações serverless (o projeto roda na Vercel: cada invocação pode cair
// numa instância fria, e a instância pode ser reciclada a qualquer momento).
// Serve só de alívio de latência/rate limit, nunca como fonte de verdade.
const CACHE_TTL_MS = 60 * 60 * 1000
const cache = new Map<string, AdAttributionLookup & { at: number }>()

export function clearAdAttributionCache(): void {
  cache.clear()
}

export function redactAdAttributionTokens(
  message: string,
  token: string,
  readToken = process.env.META_ADS_READ_TOKEN?.trim() ?? '',
): string {
  const tokens = [token, token.trim(), readToken].filter(Boolean).sort((a, b) => b.length - a.length)
  for (const secret of tokens) message = message.split(secret).join('[redacted]')
  return message
}

function sanitizeGraphError(message: string, token: string, otherToken: string): string {
  const cleaned = message
    .replace(LONE_SURROGATE_RE, '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
  return Array.from(redactAdAttributionTokens(cleaned, token, otherToken)).slice(0, 160).join('')
}

function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function cachedAttribution(key: string, cacheFailures: boolean): AdAttributionLookup | undefined {
  const hit = cache.get(key)
  return hit && (hit.value.ok || cacheFailures) && Date.now() - hit.at < CACHE_TTL_MS ? hit : undefined
}

export function isNumericId(v: string | null | undefined): v is string {
  return !!v && /^\d+$/.test(v.trim())
}

export function normalizeAdAccountId(raw: string | null | undefined): string | null {
  const v = (raw || '').trim()
  if (!v) return null
  return v.startsWith('act_') ? v : `act_${v}`
}

/** url_tags (ou qualquer querystring) -> dicionário. Devolve tudo, não só utm_*. */
export function parseUtmQuery(qs: string | null | undefined): Record<string, string> {
  const clean = (qs || '').replace(/^[?&]+/, '')
  if (!clean) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of new URLSearchParams(clean)) {
    if (v) out[k] = v
  }
  return out
}

/**
 * UTM do link que a pessoa REALMENTE clicou (source_url de um referral de
 * Click-to-WhatsApp, por exemplo): vale mais que o url_tags do anúncio
 * porque é o estado no momento do clique, não o de hoje.
 */
export function utmFromClickUrl(url: string | null | undefined): Record<string, string> {
  const safe = sanitizeReferralUrl(url)
  return safe ? parseUtmQuery(new URL(safe).search) : {}
}

type AdGraphNode = {
  id?: string
  name?: string
  url_tags?: string
  creative?: { url_tags?: string } | null
  account_id?: string
  campaign?: { id?: string; name?: string } | null
  adset?: { id?: string; name?: string } | null
}

// Macros que dependem da impressão (placement, site_source_name) não têm
// como ser resolvidas fora do clique: ficam como estão, "dinamico" sinaliza.
function resolveMacros(texto: string, ad: AdGraphNode): string {
  if (!texto) return ''
  const troca: Record<string, string> = {
    '{{ad.id}}': ad.id || '',
    '{{ad.name}}': ad.name || '',
    '{{adset.id}}': ad.adset?.id || '',
    '{{adset.name}}': ad.adset?.name || '',
    '{{campaign.id}}': ad.campaign?.id || '',
    '{{campaign.name}}': ad.campaign?.name || '',
  }
  let out = texto
  for (const [macro, valor] of Object.entries(troca)) {
    if (valor) out = out.split(macro).join(valor)
  }
  return out
}

/**
 * Busca no Graph API o url_tags do anúncio, com as macros resolvidas e já
 * quebrado em utm_*. Consulta com settings.metaAdsAccessToken da empresa.
 * Se a Graph devolver HTTP 400, código 100 e indicar falta de acesso, pode
 * tentar uma vez com META_ADS_READ_TOKEN (ads_read na conta do anúncio),
 * apenas se a empresa estiver em META_ADS_READ_COMPANIES, a conta esperada
 * em META_ADS_READ_ACCOUNTS e o par empresa:conta em META_ADS_READ_PAIRS.
 * As listas são separadas por vírgulas e as contas são comparadas após normalização.
 *
 * `expectedAdAccountId` (settings.metaAdsAccountId da empresa) é OBRIGATÓRIO
 * e é conferido contra o account_id que a Graph API devolve para o ad_id.
 * O ad_id chega de fonte não confiável (parâmetro de URL de checkout: ver
 * src/app/api/webhooks/zouti/[slug]/route.ts e greenn/[slug]/route.ts), e um
 * token de sistema pode enxergar mais de uma conta de anúncios no mesmo
 * Business Manager. Sem essa checagem, um ad_id forjado (ou de outro cliente
 * do mesmo BM) vazaria nome de campanha/anúncio de conta alheia. Por isso a
 * ausência de metaAdsAccountId configurado também é tratada como erro, nunca
 * como "não filtra": aqui o padrão seguro é rejeitar, não abrir.
 */
export interface FetchAdAttributionOptions {
  companyId?: number
  timeoutMs?: number
  cacheFailures?: boolean
  canUseFallback?: () => boolean
}

export async function fetchAdAttribution(
  accessToken: string | null | undefined,
  adIdRaw: string | null | undefined,
  expectedAdAccountId: string | null | undefined,
  options?: FetchAdAttributionOptions
): Promise<AdAttributionResult> {
  const adId = (adIdRaw || '').trim()
  if (!adId || !isNumericId(adId)) return { ok: false, error: 'ad_id inválido ou ausente', retryable: false }
  const token = (accessToken || '').trim()
  if (!token) return { ok: false, error: 'empresa sem metaAdsAccessToken configurado', retryable: false }
  const contaEsperada = normalizeAdAccountId(expectedAdAccountId)
  if (!contaEsperada) {
    return {
      ok: false,
      error: 'empresa sem metaAdsAccountId configurado (obrigatório para validar a origem do ad_id)',
      retryable: false,
    }
  }

  const readToken = process.env.META_ADS_READ_TOKEN?.trim() ?? ''
  const companyId = options?.companyId
  const readAllowed = companyId !== undefined
    && process.env.META_ADS_READ_COMPANIES?.split(',').some(id => id.trim() === String(companyId))
    && process.env.META_ADS_READ_ACCOUNTS?.split(',').some(id => normalizeAdAccountId(id) === contaEsperada)
    && process.env.META_ADS_READ_PAIRS?.split(',').some(pair => {
      const separator = pair.indexOf(':')
      return separator > 0 && pair.slice(0, separator).trim() === String(companyId)
        && normalizeAdAccountId(pair.slice(separator + 1)) === contaEsperada
    })
  const cacheKey = `${tokenFingerprint(token)}:${contaEsperada}:${adId}`
  const readCacheKey = readAllowed && readToken && readToken !== token
    ? `${cacheKey}:fallback:${companyId}:${tokenFingerprint(readToken)}`
    : null

  const cacheFailures = options?.cacheFailures !== false
  const companyHit = cachedAttribution(cacheKey, cacheFailures)
  const hit = (readCacheKey && (!companyHit || companyHit.allowsReadToken)
    ? cachedAttribution(readCacheKey, cacheFailures)
    : companyHit)?.value
  if (hit) {
    return hit.ok ? hit : { ...hit, error: redactAdAttributionTokens(hit.error, token, readToken) }
  }

  const effectiveTimeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
      ? Math.max(1, Math.min(Math.floor(options.timeoutMs), REQUEST_TIMEOUT_MS))
      : REQUEST_TIMEOUT_MS

  const url = new URL(`${GRAPH_HOST}/${GRAPH_VERSION}/${adId}`)
  url.searchParams.set('fields', 'id,name,account_id,campaign{id,name},adset{id,name},creative{url_tags}')
  const requestUrl = url.toString()
  const signal = AbortSignal.timeout(effectiveTimeoutMs)
  let lookup = companyHit ?? await requestAdAttribution(requestUrl, token, readToken, signal, adId, contaEsperada)
  let resultCacheKey = cacheKey

  if (readCacheKey && lookup.allowsReadToken && !signal.aborted && options?.canUseFallback?.() !== false) {
    lookup = await requestAdAttribution(requestUrl, readToken, token, signal, adId, contaEsperada)
    resultCacheKey = readCacheKey
  }

  // Erros transitórios (429, 5xx, timeout, rede) nunca entram em cache para
  // permitir nova tentativa na próxima execução.
  const result = lookup.value
  if (result.ok || (cacheFailures && !result.retryable && !result.adIdMismatch)) {
    cache.set(resultCacheKey, { ...lookup, at: Date.now() })
  }
  return result
}

async function requestAdAttribution(
  url: string,
  token: string,
  otherToken: string,
  signal: AbortSignal,
  adId: string,
  contaEsperada: string,
): Promise<AdAttributionLookup> {
  let result: AdAttributionResult
  let allowsReadToken = false
  let received429 = false
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      signal,
    })
    received429 = res.status === 429
    let data: (AdGraphNode & { error?: { message?: string; code?: number; error_subcode?: number } }) | null = null
    try {
      const parsed: unknown = await res.json()
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as AdGraphNode & { error?: { message?: string; code?: number; error_subcode?: number } }
      }
    } catch (bodyErr) {
      // Em HTTP 200, qualquer erro ao ler ou decodificar o corpo (timeout de
      // leitura, queda de conexão, JSON truncado) é transitório e NUNCA pode
      // cair na validação de conta divergente. Em !res.ok, erros que não sejam
      // apenas SyntaxError (ex.: TimeoutError/AbortError) também são retentáveis.
      if (res.ok || !(bodyErr instanceof SyntaxError)) {
        throw bodyErr
      }
      data = null
    }
    signal.throwIfAborted()
    if (!res.ok) {
      const graphErrorCode = typeof data?.error?.code === 'number' ? data.error.code : undefined
      const graphErrorSubcode = typeof data?.error?.error_subcode === 'number' ? data.error.error_subcode : undefined
      const authInvalid = (graphErrorCode !== undefined && META_GRAPH_AUTH_ERROR_CODES.has(graphErrorCode))
        || (graphErrorSubcode !== undefined && META_GRAPH_AUTH_ERROR_SUBCODES.has(graphErrorSubcode))
      const rateLimited = !authInvalid && (
        res.status === 429
        || (graphErrorCode !== undefined && META_GRAPH_RATE_LIMIT_CODES.has(graphErrorCode))
      )
      const retryable = authInvalid || rateLimited || res.status === 408 || res.status >= 500
      const message = typeof data?.error?.message === 'string' ? data.error.message : ''
      allowsReadToken = res.status === 400 && graphErrorCode === 100 && !retryable
        && /\b(?:unsupported get request|missing permissions)\b/i.test(message)
      result = {
        ok: false,
        error: sanitizeGraphError(message || `graph ${res.status}`, token, otherToken),
        statusCode: res.status,
        ...(graphErrorCode !== undefined ? { graphErrorCode } : {}),
        ...(rateLimited ? { rateLimited: true } : {}),
        ...(authInvalid ? { authInvalid: true } : {}),
        retryable,
      }
    } else if (!data) {
      result = {
        ok: false,
        error: 'resposta JSON inválida ou vazia da Graph API',
        statusCode: res.status,
        retryable: true,
      }
    } else {
      const contaDoAnuncio = normalizeAdAccountId(data.account_id)
      if (!contaDoAnuncio || contaDoAnuncio !== contaEsperada) {
        result = {
          ok: false,
          error: 'anúncio não pertence à conta configurada',
          retryable: false,
        }
      } else if (String(data.id ?? '') !== adId) {
        result = {
          ok: false,
          error: 'A Meta retornou um ID de anúncio ausente ou diferente do solicitado',
          adIdMismatch: true,
          retryable: false,
        }
      } else {
        // url_tags não é campo do nó Ad na Graph API (HTTP 400 code 100): vive em creative{url_tags}.
        const tagsBrutas = data.creative?.url_tags ?? data.url_tags
        const cru = typeof tagsBrutas === 'string' ? tagsBrutas : ''
        const resolvido = resolveMacros(cru, data)
        result = {
          ok: true,
          accountId: contaDoAnuncio,
          adId,
          adName: data.name ?? null,
          adsetId: data.adset?.id ?? null,
          adsetName: data.adset?.name ?? null,
          campaignId: data.campaign?.id ?? null,
          campaignName: data.campaign?.name ?? null,
          urlTags: cru || null,
          urlTagsResolved: resolvido || null,
          utm: parseUtmQuery(resolvido),
          dinamico: resolvido.includes('{{'),
        }
      }
    }
  } catch (err) {
    result = {
      ok: false,
      error: sanitizeGraphError(err instanceof Error ? err.message : 'falha na chamada à Graph API', token, otherToken),
      ...(received429 ? { statusCode: 429, rateLimited: true } : {}),
      retryable: true,
    }
  }

  return { value: result, allowsReadToken }
}

/**
 * Nomes das campanhas de uma conta de anúncios. Porta de campanhas_da_conta():
 * útil para escopar leads quando duas empresas publicam pela MESMA página do
 * Facebook (a page_id sozinha não separa). Devolve null quando NÃO dá para
 * filtrar (sem conta/token, ou a Graph falhou) — o chamador deve tratar como
 * "não filtra nada", nunca como "lista vazia" (senão a tela esvazia por
 * problema técnico em vez de mostrar lead a mais).
 */
export async function listCampaignNamesForAdAccount(
  accessToken: string | null | undefined,
  adAccountIdRaw: string | null | undefined
): Promise<Set<string> | null> {
  const conta = normalizeAdAccountId(adAccountIdRaw)
  const token = (accessToken || '').trim()
  if (!conta || !token) return null

  const nomes = new Set<string>()
  let after: string | undefined
  let paginas = 0
  try {
    while (paginas < 10) {
      const url = new URL(`${GRAPH_HOST}/${GRAPH_VERSION}/${conta}/campaigns`)
      url.searchParams.set('fields', 'name')
      url.searchParams.set('limit', '200')
      if (after) url.searchParams.set('after', after)

      const res = await fetch(url.toString(), {
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      const data: { data?: Array<{ name?: string }>; paging?: { cursors?: { after?: string } } } = await res.json().catch(() => ({}))
      if (!res.ok) return null

      for (const c of data.data || []) {
        if (c?.name) nomes.add(c.name)
      }
      after = data.paging?.cursors?.after
      paginas += 1
      if (!after || !(data.data || []).length) break
    }
  } catch {
    return null
  }
  return nomes
}
