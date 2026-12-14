import { and, desc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm'
import { META_GRAPH_RATE_LIMIT_CODES, fetchAdAttribution, isNumericId, normalizeAdAccountId, type AdAttributionOk } from '@/lib/ads-attribution'
import { db } from '@/lib/db'
import { recoveryLeads, settings, whatsappMessages } from '@/lib/db/schema'
import { cleanText } from '@/lib/lead-origin-details'
import { nonBlankText } from '@/lib/whatsapp/ad-referral-sql'

export const UNIDENTIFIED_AD_LABEL = 'Anúncio ainda não identificado'
export const MAX_LEAD_ORIGIN_ADS = 25
export const MAX_LEAD_ORIGIN_LEADS = 20_000
export const BEST_AD_MIN_LEADS = 5
const META_LOOKUP_CONCURRENCY = 6
const META_LOOKUP_TIMEOUT_MS = 1500
const META_FAILURE_TTL_MS = 5 * 60 * 1000

type ResolvedAd = AdAttributionOk & { campaignId: string; adsetId: string }
type LookupRender = { rateLimited: boolean }

const metaFailures = new Map<string, { expiresAt: number; rateLimited: boolean }>()
const metaInFlight = new Map<string, { renders: Set<LookupRender>; result: Promise<ResolvedAd | null> }>()
const metaWaiters: Array<() => void> = []
let activeMetaLookups = 0

function cachedMetaFailure(key: string) {
  const failure = metaFailures.get(key)
  return failure && failure.expiresAt > Date.now() ? failure : undefined
}

function rememberMetaFailure(key: string, rateLimited: boolean) {
  const failure = { rateLimited, expiresAt: Date.now() + META_FAILURE_TTL_MS }
  metaFailures.set(key, failure)
  setTimeout(() => {
    if (metaFailures.get(key) === failure) metaFailures.delete(key)
  }, META_FAILURE_TTL_MS).unref()
}

async function withMetaLookupSlot<T>(lookup: () => Promise<T>): Promise<T> {
  if (activeMetaLookups < META_LOOKUP_CONCURRENCY) activeMetaLookups++
  else await new Promise<void>((resolve) => metaWaiters.push(resolve))

  try {
    return await lookup()
  } finally {
    const next = metaWaiters.shift()
    if (next) next()
    else activeMetaLookups--
  }
}

// Inclui as fontes de anúncio do painel do lead e os formulários pagos da Meta.
const PAID_TRACKING_SOURCES = [
  'meta_ads', 'nina_anuncio', 'facebook_ad', 'facebook_ads',
  'instagram_ad', 'ig_ad', 'meta_lead_ads',
]

export type LeadOriginDbClient = Pick<typeof db, 'select'>

export interface LeadOriginMetrics {
  leads: number
  conversando: number
  fechados: number
  conversandoRate: number
  fechadosRate: number
}

export interface LeadOriginAdRow extends LeadOriginMetrics {
  key: string
  adId: string
  adName: string
  adsetId: string
  adsetName: string
  campaignId: string
  campaignName: string
  isBest: boolean
}

export interface LeadOriginAdsetGroup extends LeadOriginMetrics {
  key: string
  adsetId: string
  adsetName: string
  campaignId: string
  campaignName: string
  ads: LeadOriginAdRow[]
}

export interface LeadOriginCampaignGroup extends LeadOriginMetrics {
  key: string
  campaignId: string
  campaignName: string
  adsets: LeadOriginAdsetGroup[]
}

export interface LeadOriginReport {
  totals: LeadOriginMetrics
  campaigns: LeadOriginCampaignGroup[]
  ads: LeadOriginAdRow[]
  unidentified: LeadOriginMetrics | null
  bestAdKey: string | null
  truncated: boolean
  leadsTruncated: boolean
}

function buildMetrics(leads: number, conversando: number, fechados: number): LeadOriginMetrics {
  return {
    leads,
    conversando,
    fechados,
    conversandoRate: leads > 0 ? conversando / leads : 0,
    fechadosRate: leads > 0 ? fechados / leads : 0,
  }
}

function compareByPerformance(
  a: LeadOriginMetrics & { label: string; id?: string | null },
  b: LeadOriginMetrics & { label: string; id?: string | null },
): number {
  if (b.fechados !== a.fechados) return b.fechados - a.fechados
  if (b.conversando !== a.conversando) return b.conversando - a.conversando
  if (b.leads !== a.leads) return b.leads - a.leads
  const labelDiff = a.label.localeCompare(b.label, 'pt-BR')
  if (labelDiff !== 0) return labelDiff
  return (a.id ?? '').localeCompare(b.id ?? '', 'pt-BR')
}

function fetchLeadCounts(dbClient: LeadOriginDbClient, companyId: number, from: Date, toExclusive: Date) {
  const trackingSource = sql`lower(btrim(${recoveryLeads.trackingSource}))`
  // Filtra empresa, origem paga e data antes da janela de contagem e dos totais.
  // A linha extra detecta o truncamento antes das buscas por mensagens.
  const recentLeads = dbClient.select({
    id: recoveryLeads.id,
    companyId: recoveryLeads.companyId,
    eventType: recoveryLeads.eventType,
    createdAt: recoveryLeads.createdAt,
    metaAdId: recoveryLeads.metaAdId,
    platform: recoveryLeads.platform,
    pipelineStage: recoveryLeads.pipelineStage,
    status: recoveryLeads.status,
  })
    .from(recoveryLeads)
    .where(and(
      eq(recoveryLeads.companyId, companyId),
      or(
        and(
          inArray(trackingSource, PAID_TRACKING_SOURCES),
          inArray(recoveryLeads.platform, ['sac', 'instagram', 'meta_lead_ads']),
        ),
        and(eq(recoveryLeads.platform, 'import_planilha'), eq(trackingSource, 'meta_ads')),
      ),
      gte(recoveryLeads.createdAt, from),
      lt(recoveryLeads.createdAt, toExclusive),
    ))
    .orderBy(desc(recoveryLeads.createdAt), desc(recoveryLeads.id))
    .limit(MAX_LEAD_ORIGIN_LEADS + 1)
    .as('recent_leads')

  const sampledLeads = dbClient.select({
    id: recentLeads.id,
    companyId: recentLeads.companyId,
    eventType: recentLeads.eventType,
    pipelineStage: recentLeads.pipelineStage,
    status: recentLeads.status,
    adId: sql<string | null>`case when ${recentLeads.platform} <> 'import_planilha'
      and ${nonBlankText(recentLeads.metaAdId)} ~ '^[0-9]+$'
      then btrim(${recentLeads.metaAdId}) end`.as('ad_id'),
    leadsTruncated: sql<boolean>`count(*) over () > ${MAX_LEAD_ORIGIN_LEADS}`.as('leads_truncated'),
  })
    .from(recentLeads)
    .orderBy(desc(recentLeads.createdAt), desc(recentLeads.id))
    .limit(MAX_LEAD_ORIGIN_LEADS)
    .as('sampled_leads')

  const thirdInbound = dbClient.select({ id: whatsappMessages.id })
    .from(whatsappMessages)
    .where(and(
      eq(whatsappMessages.companyId, sampledLeads.companyId),
      eq(whatsappMessages.leadId, sampledLeads.id),
      eq(whatsappMessages.direction, 'inbound'),
    ))
    .offset(2)
    .limit(1)

  return dbClient.select({
    adId: sampledLeads.adId,
    leads: sql`count(*)`.mapWith(Number),
    conversando: sql`count(*) filter (where exists (${thirdInbound}))`.mapWith(Number),
    fechados: sql`count(*) filter (where ${sampledLeads.pipelineStage} = 'fechado'
      or (
        ${sampledLeads.pipelineStage} is null
        and (${sampledLeads.status} = 'converted' or ${sampledLeads.eventType} = 'compra_aprovada')
      )
    )`.mapWith(Number),
    leadsTruncated: sql<boolean>`bool_or(${sampledLeads.leadsTruncated})`,
  })
    .from(sampledLeads)
    .groupBy(sampledLeads.adId)
}

type LeadOriginCounts = Pick<LeadOriginMetrics, 'leads' | 'conversando' | 'fechados'>

function addMetrics(metrics: LeadOriginMetrics, counts: LeadOriginCounts) {
  Object.assign(metrics, buildMetrics(
    metrics.leads + counts.leads,
    metrics.conversando + counts.conversando,
    metrics.fechados + counts.fechados,
  ))
}

function getOrCreate<T>(map: Map<string, T>, key: string, create: () => T): T {
  const existing = map.get(key)
  if (existing) return existing
  const entry = create()
  map.set(key, entry)
  return entry
}

export async function aggregateLeadOrigins(
  companyId: number,
  from: Date,
  toExclusive: Date,
  dbClient: LeadOriginDbClient = db,
) {
  const totals = buildMetrics(0, 0, 0)
  const ads: Array<LeadOriginMetrics & { adId: string }> = []
  if (!Number.isSafeInteger(companyId) || companyId <= 0 ||
      Number.isNaN(from.getTime()) || Number.isNaN(toExclusive.getTime()) || from >= toExclusive) {
    return { companyId, totals, ads, unidentified: null, leadsTruncated: false }
  }

  const rows = await fetchLeadCounts(dbClient, companyId, from, toExclusive)
  let unidentified: LeadOriginMetrics | null = null
  for (const row of rows) {
    addMetrics(totals, row)
    const metrics = buildMetrics(row.leads, row.conversando, row.fechados)
    if (row.adId === null) unidentified = metrics
    else ads.push({ ...metrics, adId: row.adId })
  }
  ads.sort((a, b) => b.leads - a.leads || a.adId.localeCompare(b.adId, 'pt-BR'))
  return { companyId, totals, ads, unidentified, leadsTruncated: rows[0]?.leadsTruncated ?? false }
}

interface LeadOriginReportOptions {
  fetchAttribution?: typeof fetchAdAttribution
}

async function resolveLeadOriginReport(
  aggregation: Awaited<ReturnType<typeof aggregateLeadOrigins>>,
  dbClient: LeadOriginDbClient,
  fetchAttribution: typeof fetchAdAttribution,
): Promise<LeadOriginReport> {
  const { companyId, totals, leadsTruncated } = aggregation
  const candidates = aggregation.ads.slice(0, MAX_LEAD_ORIGIN_ADS)
  const truncated = aggregation.ads.length > candidates.length
  const unidentified = aggregation.unidentified ? { ...aggregation.unidentified } : buildMetrics(0, 0, 0)
  for (const ad of aggregation.ads.slice(MAX_LEAD_ORIGIN_ADS)) addMetrics(unidentified, ad)

  const [config] = candidates.length ? await dbClient.select({
    token: settings.metaAdsAccessToken,
    accountId: settings.metaAdsAccountId,
  }).from(settings).where(eq(settings.companyId, companyId)).limit(1) : []
  const token = config?.token?.trim()
  const accountId = normalizeAdAccountId(config?.accountId)
  const render = { rateLimited: candidates.some(({ adId }) => cachedMetaFailure(`${companyId}:${adId}`)?.rateLimited) }

  async function resolveAd(adId: string): Promise<ResolvedAd | null> {
    if (!token || !accountId || render.rateLimited) return null
    const key = `${companyId}:${adId}`
    const failure = cachedMetaFailure(key)
    if (failure) {
      if (failure.rateLimited) render.rateLimited = true
      return null
    }

    let flight = metaInFlight.get(key)
    if (flight) {
      flight.renders.add(render)
    } else {
      const renders = new Set([render])
      const hasActiveRender = () => [...renders].some((pending) => !pending.rateLimited)
      const result = withMetaLookupSlot(async () => {
        if (!hasActiveRender()) return null
        try {
          const attribution = await fetchAttribution(token, adId, accountId, {
            companyId, timeoutMs: META_LOOKUP_TIMEOUT_MS, cacheFailures: false, canUseFallback: hasActiveRender,
          })
          if (attribution.ok) {
            if (normalizeAdAccountId(attribution.accountId) === accountId && attribution.adId === adId &&
                isNumericId(attribution.campaignId) && isNumericId(attribution.adsetId)) {
              return { ...attribution, campaignId: attribution.campaignId.trim(), adsetId: attribution.adsetId.trim() }
            }
          } else if (attribution.rateLimited || attribution.statusCode === 429 || (
            attribution.graphErrorCode !== undefined && META_GRAPH_RATE_LIMIT_CODES.has(attribution.graphErrorCode)
          )) {
            rememberMetaFailure(key, true)
            for (const pending of renders) pending.rateLimited = true
            return null
          }
        } catch {
          // As métricas continuam disponíveis quando a resolução falha.
        }
        rememberMetaFailure(key, false)
        return null
      }).finally(() => metaInFlight.delete(key))
      flight = { renders, result }
      metaInFlight.set(key, flight)
    }

    const attribution = await flight.result
    return attribution && normalizeAdAccountId(attribution.accountId) === accountId ? attribution : null
  }

  const resolved: Array<ResolvedAd | null> = Array(candidates.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(META_LOOKUP_CONCURRENCY, candidates.length) }, async () => {
    while (!render.rateLimited && next < candidates.length) {
      const index = next++
      resolved[index] = await resolveAd(candidates[index].adId)
    }
  }))

  const campaignsByKey = new Map<string, LeadOriginCampaignGroup>()
  const adsetsByKey = new Map<string, LeadOriginAdsetGroup>()
  const ads: LeadOriginAdRow[] = []

  for (const [index, counts] of candidates.entries()) {
    const origin = resolved[index]
    if (!origin) {
      addMetrics(unidentified, counts)
      continue
    }

    const { adId, adName, adsetId, adsetName, campaignId, campaignName } = origin
    const adsetKey = JSON.stringify([campaignId, adsetId])
    const adKey = JSON.stringify([campaignId, adsetId, adId])

    const campaign = getOrCreate(campaignsByKey, campaignId, () => ({
      ...buildMetrics(0, 0, 0), key: campaignId, campaignId, campaignName: '', adsets: [],
    }))
    const adset = getOrCreate(adsetsByKey, adsetKey, () => {
      const entry = { ...buildMetrics(0, 0, 0), key: adsetKey, adsetId, adsetName: '', campaignId, campaignName: '', ads: [] }
      campaign.adsets.push(entry)
      return entry
    })
    const ad = {
      ...counts, key: adKey, adId, adName: cleanText(adName) ?? `Anúncio ${adId}`,
      adsetId, adsetName: '', campaignId, campaignName: '', isBest: false,
    }
    adset.ads.push(ad)
    ads.push(ad)

    campaign.campaignName ||= cleanText(campaignName) ?? ''
    adset.adsetName ||= cleanText(adsetName) ?? ''
    addMetrics(campaign, counts)
    addMetrics(adset, counts)
  }

  const campaigns = [...campaignsByKey.values()]
  for (const campaign of campaigns) {
    campaign.campaignName ||= `Campanha ${campaign.campaignId}`
    for (const adset of campaign.adsets) {
      adset.campaignName = campaign.campaignName
      adset.adsetName ||= `Conjunto ${adset.adsetId}`
      for (const ad of adset.ads) {
        ad.campaignName = campaign.campaignName
        ad.adsetName = adset.adsetName
      }
    }
  }

  const compareAds = (a: LeadOriginAdRow, b: LeadOriginAdRow) => compareByPerformance(
    { ...a, label: a.adName, id: a.adId },
    { ...b, label: b.adName, id: b.adId },
  )
  ads.sort(compareAds)
  let bestAd: LeadOriginAdRow | undefined
  for (const ad of ads) {
    if (ad.leads < BEST_AD_MIN_LEADS) continue
    if (!bestAd || ad.conversandoRate > bestAd.conversandoRate || (
      ad.conversandoRate === bestAd.conversandoRate && compareByPerformance(
        { ...ad, label: '', id: ad.adId }, { ...bestAd, label: '', id: bestAd.adId },
      ) < 0
    )) {
      bestAd = ad
    }
  }

  if (bestAd) bestAd.isBest = true

  for (const campaign of campaigns) {
    for (const adset of campaign.adsets) adset.ads.sort(compareAds)
    campaign.adsets.sort((a, b) => compareByPerformance(
      { ...a, label: a.adsetName, id: a.adsetId },
      { ...b, label: b.adsetName, id: b.adsetId },
    ))
  }

  return {
    totals,
    campaigns: campaigns.sort((a, b) => compareByPerformance(
      { ...a, label: a.campaignName, id: a.campaignId },
      { ...b, label: b.campaignName, id: b.campaignId },
    )),
    ads,
    unidentified: unidentified.leads > 0 ? unidentified : null,
    bestAdKey: bestAd?.key ?? null,
    truncated,
    leadsTruncated,
  }
}

export async function getLeadOriginReport(
  companyId: number,
  from: Date,
  toExclusive: Date,
  dbClient: LeadOriginDbClient = db,
  options: LeadOriginReportOptions = {},
): Promise<LeadOriginReport> {
  const aggregation = await aggregateLeadOrigins(companyId, from, toExclusive, dbClient)
  return resolveLeadOriginReport(aggregation, dbClient, options.fetchAttribution ?? fetchAdAttribution)
}
