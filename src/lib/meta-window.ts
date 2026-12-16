// Regra de negócio da janela da Meta (WhatsApp Business API): 24h para
// atendimento comum e 72h sempre que a origem for anúncio da Meta.
// Fora da janela desde a última mensagem RECEBIDA do lead (inbound), a Meta
// exige template aprovado; mensagem livre é recusada (ou pior, some
// silenciosamente em algum canal). Extraído de
// src/components/inbox/MetaWindowBadge.tsx pra ser reaproveitado também no
// servidor (executor da fila em src/app/api/cron/route.ts), sem duplicar a
// regra em dois lugares que podem divergir.

import { normalizeOrigin } from '@/lib/origins'

export interface MetaWindowInfo {
  type: 'ad_72h' | 'standard_24h'
  typeLabel: string
  status: 'active' | 'expiring_soon' | 'expired' | 'waiting_user'
  remainingMs: number
  remainingHours: number
  remainingMinutes: number
  text: string
  badgeClass: string
  requiresTemplate: boolean
  isAd: boolean
  windowHours: number
}

export function getMetaWindowInfo(lead: {
  channel?: string | null
  platform?: string | null
  phone?: string | null
  trackingSource?: string | null
  eventType?: string | null
  utmCampaign?: string | null
  lastInboundAt?: string | null
  lastMessageAt?: string | null
  lastDirection?: string | null
}): MetaWindowInfo {
  const origin = normalizeOrigin(
    lead.trackingSource,
    lead.trackingSource?.trim() ? null : lead.utmCampaign,
    lead.platform,
    lead.eventType,
    lead.channel,
  )
  const channelOrPlatform = `${lead.channel || ''} ${lead.platform || ''}`.toLowerCase()
  const sourceSignals = `${lead.trackingSource || lead.eventType || lead.utmCampaign || ''}`.toLowerCase()
  const genericMetaAd = /(^|[^a-z])(anuncio|meta_ads)([^a-z]|$)/.test(channelOrPlatform)
    && !/(^|[^a-z])(google|gclid|adwords|gads)([^a-z]|$)/.test(sourceSignals)
  const isAd = (origin.category === 'anuncio' && origin.subcategory === 'meta_ads') || genericMetaAd
  const windowHours = isAd ? 72 : 24
  const type = isAd ? 'ad_72h' as const : 'standard_24h' as const
  const typeLabel = isAd ? '72h Anúncio Meta' : '24h Atendimento'
  const windowDurationMs = windowHours * 3600 * 1000

  // 1. Se ainda não há mensagem enviada pelo cliente (apenas mensagens nossas outbound)
  if (!lead.lastInboundAt) {
    return {
      type,
      typeLabel,
      status: 'waiting_user',
      remainingMs: 0,
      remainingHours: 0,
      remainingMinutes: 0,
      text: '📨 Aguardando resposta do cliente',
      badgeClass: 'bg-surface-inset text-fg-subtle border-line-subtle',
      requiresTemplate: true,
      isAd,
      windowHours,
    }
  }

  // 2. Cálculo estrito de 24 horas a partir da última mensagem recebida DA PESSOA (inbound)
  const inboundTime = new Date(lead.lastInboundAt).getTime()
  if (isNaN(inboundTime)) {
    return {
      type,
      typeLabel,
      status: 'waiting_user',
      remainingMs: 0,
      remainingHours: 0,
      remainingMinutes: 0,
      text: '📨 Aguardando resposta do cliente',
      badgeClass: 'bg-surface-inset text-fg-subtle border-line-subtle',
      requiresTemplate: true,
      isAd,
      windowHours,
    }
  }

  const expiresAt = inboundTime + windowDurationMs
  const remainingMs = expiresAt - Date.now()

  // 3. Janela expirada desde a última mensagem da pessoa.
  if (remainingMs <= 0) {
    return {
      type,
      typeLabel,
      status: 'expired',
      remainingMs,
      remainingHours: 0,
      remainingMinutes: 0,
      text: `🔒 Janela ${windowHours}h fechada (Exige Template)`,
      badgeClass: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30 font-semibold',
      requiresTemplate: true,
      isAd,
      windowHours,
    }
  }

  const totalMins = Math.floor(remainingMs / 60_000)
  const hours = Math.floor(totalMins / 60)
  const minutes = totalMins % 60

  // 4. Expirando em breve (< 4 horas restantes)
  if (hours < 4) {
    return {
      type,
      typeLabel,
      status: 'expiring_soon',
      remainingMs,
      remainingHours: hours,
      remainingMinutes: minutes,
      text: `⚠️ Janela ${windowHours}h · ${hours}h ${minutes}m rest.`,
      badgeClass: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30 font-bold animate-pulse',
      requiresTemplate: false,
      isAd,
      windowHours,
    }
  }

  // 5. Janela Ativa (Dentro das 24h da última mensagem do cliente)
  return {
    type,
    typeLabel,
    status: 'active',
    remainingMs,
    remainingHours: hours,
    remainingMinutes: minutes,
    text: `⏱️ Janela ${windowHours}h · ${hours}h ${minutes}m rest.`,
    badgeClass: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30 font-medium',
    requiresTemplate: false,
    isAd,
    windowHours,
  }
}
