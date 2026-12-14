export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { recoveryLeads, settings } from '@/lib/db/schema'
import { authenticateAgentRequest } from '@/lib/agent-auth'
import { eq, and } from 'drizzle-orm'
import { fetchAdAttribution, utmFromClickUrl } from '@/lib/ads-attribution'
import { CHECKOUT_PLATFORMS } from '@/lib/checkout-products'
import { referralClickUrl, storedAdReferral } from '@/lib/whatsapp/ad-referral-sql'

type Params = { params: Promise<{ idOrSlug: string; leadId: string }> }

/**
 * Devolve as UTMs da URL do clique CTWA ou as capturadas junto com o evento
 * de checkout/formulário. A Graph API pode complementar os dados do anúncio.
 */
export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug, leadId } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  const id = parseInt(leadId)
  if (isNaN(id)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  const referral = storedAdReferral(recoveryLeads.rawPayload)
  const [lead] = await db
    .select({
      id: recoveryLeads.id,
      platform: recoveryLeads.platform,
      clickUrl: referralClickUrl(referral),
      trackingSource: recoveryLeads.trackingSource,
      utmMedium: recoveryLeads.utmMedium,
      utmCampaign: recoveryLeads.utmCampaign,
      utmContent: recoveryLeads.utmContent,
      utmTerm: recoveryLeads.utmTerm,
      utmPlacement: recoveryLeads.utmPlacement,
      metaCampaignId: recoveryLeads.metaCampaignId,
      metaAdsetId: recoveryLeads.metaAdsetId,
      metaAdId: recoveryLeads.metaAdId,
    })
    .from(recoveryLeads)
    .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, context.company.id)))

  if (!lead) return NextResponse.json({ error: 'Lead não encontrado' }, { status: 404 })

  const savedUtm: Record<string, string> = {}
  if (lead.trackingSource) savedUtm.utm_source = lead.trackingSource
  if (lead.utmMedium) savedUtm.utm_medium = lead.utmMedium
  if (lead.utmCampaign) savedUtm.utm_campaign = lead.utmCampaign
  if (lead.utmContent) savedUtm.utm_content = lead.utmContent
  if (lead.utmTerm) savedUtm.utm_term = lead.utmTerm
  if (lead.utmPlacement) savedUtm.utm_placement = lead.utmPlacement
  const isCheckout = CHECKOUT_PLATFORMS.some(platform => platform === lead.platform)
  const utm = lead.clickUrl && !isCheckout ? utmFromClickUrl(lead.clickUrl) : savedUtm
  const hasUtm = Object.keys(utm).length > 0

  const meta = {
    campaignId: lead.metaCampaignId || null,
    adsetId: lead.metaAdsetId || null,
    adId: lead.metaAdId || null,
  }

  // Sem UTM salvo e sem ad_id: não tem o que atribuir (lead orgânico, ou a
  // origem não chegou a capturar rastreamento nenhum).
  if (!hasUtm && !meta.adId) {
    return NextResponse.json({
      ok: true,
      leadId: id,
      atribuido: false,
      origem: null,
      utm: {},
      meta,
      anuncio: null,
      erro: null,
    })
  }

  // UTM já salvo com o lead: essa é a atribuição, sem precisar da Graph API.
  if (hasUtm) {
    return NextResponse.json({
      ok: true,
      leadId: id,
      atribuido: true,
      origem: 'lead',
      utm,
      meta,
      anuncio: null,
      erro: null,
    })
  }

  // Só tem ad_id: consulta a Marketing API da conta de anúncios da empresa.
  const [row] = await db
    .select({ metaAdsAccessToken: settings.metaAdsAccessToken, metaAdsAccountId: settings.metaAdsAccountId })
    .from(settings)
    .where(eq(settings.companyId, context.company.id))

  const resultado = await fetchAdAttribution(row?.metaAdsAccessToken, meta.adId, row?.metaAdsAccountId, {
    companyId: context.company.id,
  })

  if (!resultado.ok) {
    return NextResponse.json({
      ok: true,
      leadId: id,
      atribuido: false,
      origem: null,
      utm: {},
      meta,
      anuncio: null,
      erro: resultado.error,
    })
  }

  return NextResponse.json({
    ok: true,
    leadId: id,
    atribuido: true,
    origem: 'campanha', // resolvido agora via Graph API, a partir do ad_id
    utm,
    meta,
    anuncio: {
      adId: resultado.adId,
      adName: resultado.adName,
      adsetId: resultado.adsetId,
      adsetName: resultado.adsetName,
      campaignId: resultado.campaignId,
      campaignName: resultado.campaignName,
      urlTags: null,
      urlTagsResolvido: null,
      dinamico: false,
    },
    erro: null,
  })
}
