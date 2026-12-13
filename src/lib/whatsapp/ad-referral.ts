// Lead que clica num anúncio Click-to-WhatsApp chega com `referral` dentro da
// mensagem do webhook da Meta (source_type, source_id = id do anúncio,
// headline, body, source_url, media_type, image_url, video_url, thumbnail_url,
// ctwa_clid). O SAC captura esses metadados de forma sanitizada sem vazar o
// valor do ctwa_clid em logs de auditoria ou respostas.
export type WhatsAppAdReferral = {
  sourceType: string | null
  sourceId: string | null
  metaAdId: string | null
  adName: string | null
  headline: string | null
  body: string | null
  sourceUrl: string | null
  mediaType: 'image' | 'video' | null
  imageUrl: string | null
  videoUrl: string | null
  thumbnailUrl: string | null
  ctwaClid: string | null
}

export type StoredReferralPayload = {
  source_type: string | null
  source_id: string | null
  headline: string | null
  body: string | null
  source_url: string | null
  media_type: 'image' | 'video' | null
  image_url: string | null
  video_url: string | null
  thumbnail_url: string | null
  has_clid: boolean
  captured_at: string
}

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const REFERRAL_UTM_KEYS = new Set(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'])
const REFERRAL_URL_FIELDS = new Set([
  'url', 'source_url', 'image_url', 'video_url', 'thumbnail_url',
  'sourceUrl', 'imageUrl', 'videoUrl', 'thumbnailUrl',
])

function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, '')
}

function truncateCodePoints(value: string, max: number): string {
  const safe = stripLoneSurrogates(value)
  const codePoints = Array.from(safe)
  return codePoints.length > max ? codePoints.slice(0, max).join('') : safe
}

function clean(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const text = stripLoneSurrogates(value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return text ? truncateCodePoints(text, max) : null
}

export function sanitizeReferralUrl(value: unknown, max?: number): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!/^https?:\/\//i.test(raw)) return null
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null
  if (stripLoneSurrogates(raw) !== raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  parsed.username = ''
  parsed.password = ''
  parsed.hash = ''
  for (const key of new Set(parsed.searchParams.keys())) {
    if (!REFERRAL_UTM_KEYS.has(key)) parsed.searchParams.delete(key)
  }
  if (!parsed.searchParams.size) parsed.search = ''
  const safe = parsed.href
  return max !== undefined && Array.from(safe).length > max ? null : safe
}

function cleanMediaType(value: unknown): 'image' | 'video' | null {
  const normalized = clean(value, 20)?.toLowerCase() ?? null
  if (normalized === 'image' || normalized === 'video') return normalized
  return null
}

export function extractAdReferral(message: unknown): WhatsAppAdReferral | null {
  if (!message || typeof message !== 'object') return null
  const raw = (message as { referral?: unknown }).referral
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const referral = raw as Record<string, unknown>
  const sourceType = clean(referral.source_type, 20)?.toLowerCase() ?? null
  const ctwaClid = clean(referral.ctwa_clid, 300)
  // ctwa_clid só existe em clique de anúncio Click-to-WhatsApp, inclusive quando
  // source_type é "post" (publicação impulsionada). Sem clid, só "ad" vale.
  if (!ctwaClid && sourceType !== 'ad') return null
  const rawSourceId = typeof referral.source_id === 'string' ? referral.source_id.trim() : ''
  const sourceId = /^\d{5,40}$/.test(rawSourceId) ? rawSourceId : null
  const headline = clean(referral.headline, 200)
  return {
    sourceType,
    sourceId,
    metaAdId: sourceType === 'ad' ? sourceId : null,
    adName: headline,
    headline,
    body: clean(referral.body, 1000),
    sourceUrl: sanitizeReferralUrl(referral.source_url, 500),
    mediaType: cleanMediaType(referral.media_type),
    imageUrl: sanitizeReferralUrl(referral.image_url, 1000),
    videoUrl: sanitizeReferralUrl(referral.video_url, 1000),
    thumbnailUrl: sanitizeReferralUrl(referral.thumbnail_url, 1000),
    ctwaClid,
  }
}

// O referral principal só indica a presença do CLID na captura.
// source_id identifica a fonte do clique, que também pode ser um post.
export function buildStoredReferralPayload(
  referral: WhatsAppAdReferral,
  capturedAt: Date = new Date(),
): StoredReferralPayload {
  return {
    source_type: referral.sourceType,
    source_id: referral.sourceId,
    headline: referral.headline,
    body: referral.body,
    source_url: referral.sourceUrl,
    media_type: referral.mediaType,
    image_url: referral.imageUrl,
    video_url: referral.videoUrl,
    thumbnail_url: referral.thumbnailUrl,
    has_clid: Boolean(referral.ctwaClid),
    captured_at: capturedAt.toISOString(),
  }
}

// Resumo SEM dado pessoal do que a Meta mandou no campo `referral`, para o
// registro de auditoria: só nomes de campo, tipo da origem e se há id/clid.
// Nunca guarda o valor do clid, o texto do anúncio nem qualquer link.
export type ReferralAudit = {
  present: boolean
  accepted: boolean
  keys: string[]
  sourceType: string | null
  hasSourceId: boolean
  hasClid: boolean
}

export function summarizeReferralForAudit(message: unknown): ReferralAudit {
  const raw = message && typeof message === 'object' ? (message as { referral?: unknown }).referral : undefined
  const present = !!raw && typeof raw === 'object' && !Array.isArray(raw)
  const referral = present ? (raw as Record<string, unknown>) : {}
  return {
    present,
    accepted: extractAdReferral(message) !== null,
    keys: Object.keys(referral).filter((k) => /^[a-z_]{1,40}$/.test(k)).slice(0, 20),
    sourceType: clean(referral.source_type, 20)?.toLowerCase() ?? null,
    hasSourceId: !!clean(referral.source_id, 40),
    hasClid: !!clean(referral.ctwa_clid, 300),
  }
}

type ReferralUrlUpdate = { path: string[]; url: string | null }

function sanitizeLeadPayload(
  value: unknown,
  redactClid: boolean,
  onUrlUpdate?: (update: ReferralUrlUpdate) => void,
  path: string[] = [],
  inReferral = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => sanitizeLeadPayload(item, redactClid, onUrlUpdate, [...path, String(index)], inReferral))
  }
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !redactClid || (key !== 'ctwaClid' && key !== 'ctwa_clid'))
    .map(([key, field]) => {
      const fieldPath = [...path, key]
      if (inReferral && REFERRAL_URL_FIELDS.has(key)) {
        const url = sanitizeReferralUrl(field)
        if (url !== field) onUrlUpdate?.({ path: fieldPath, url })
        return [key, url]
      }
      const childIsReferral = inReferral || key === 'referral' || key === 'referral_history' || key === 'referralHistory'
      return [key, sanitizeLeadPayload(field, redactClid, onUrlUpdate, fieldPath, childIsReferral)]
    }))
}

export function referralUrlUpdates(payload: unknown): ReferralUrlUpdate[] {
  const updates: ReferralUrlUpdate[] = []
  sanitizeLeadPayload(payload, false, update => updates.push(update))
  return updates
}

// Protege tanto a coluna quanto o histórico dentro de payloads de objeto ou array.
export function stripSensitiveLeadFields<T extends Record<string, unknown>>(
  lead: T,
): Omit<T, 'ctwaClid' | 'ctwa_clid'> {
  const { ctwaClid: _ctwaClid, ctwa_clid: _ctwaClidSnake, ...safe } = lead
  void _ctwaClid
  void _ctwaClidSnake
  if ('rawPayload' in safe) Object.assign(safe, { rawPayload: sanitizeLeadPayload(safe.rawPayload, true) })
  if ('raw_payload' in safe) Object.assign(safe, { raw_payload: sanitizeLeadPayload(safe.raw_payload, true) })
  return safe
}
