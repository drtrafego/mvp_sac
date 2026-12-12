// generateAndSendAiReply roda via after() e chama a ponte de IA, que tem
// timeout de 150s (TIMEOUT_MS em src/lib/ai/ai-bridge.ts). Sem maxDuration
// explícito, o default da Vercel pode matar a function antes disso e o
// finally que libera o lock de concorrência nunca roda.
export const maxDuration = 180

import { ensureLeadPausedBySwitch, getInheritedPauseFields } from '@/lib/bot-pause'
import { NextRequest, NextResponse } from "next/server"
import { after } from "next/server"
import { db } from "@/lib/db"
import { companies, settings, webhookReceived, recoveryLeads } from "@/lib/db/schema"
import { and, eq, sql } from "drizzle-orm"
import { maskedHeaders } from "@/lib/webhook-headers"
import { verifyMetaSignature } from "@/lib/meta-signature"
import { processInstagramComment, processInstagramDirectKeyword, handleFollowCheckReply } from "@/lib/instagram-comment-processor"
import { fetchInstagramUserProfile } from "@/lib/instagram"
import { markLeadContacted } from "@/lib/leads"
import { generateAndSendAiReply } from "@/lib/ai-reply"
import { isInboundMessageAlreadyProcessed, isUniqueViolation } from "@/lib/webhook-dedup"
import { AmbiguousCredentialError } from "@/lib/instagram-webhook-errors"
import { captureInstagramInboundInteraction, isInstagramStoryReaction, isInstagramStoryReply, persistInstagramInboundWithTags, InstagramInboundPersistenceError } from "@/lib/instagram-inbound-tags"
import { handleInstagramStoryReplyItem } from '@/lib/instagram-story-trigger'
import { isFollowCheckGatePause } from '@/lib/message-job-class'
import { isPassiveInstagramInbound, isTemplateOnlyAttachmentMessage, summarizeInstagramAttachments } from '@/lib/instagram-attachments'


// Resolve a empresa dona do Instagram Business User ID e,
// junto, o slug dela pra registrar em webhook_received (mesmo padrão de log
// que a rota [slug] já grava sempre, ver POST abaixo).
async function resolveCompanyForInstagramAccountId(instagramAccountId: string): Promise<{ companyId: number; slug: string } | null> {
  const cleanId = instagramAccountId ? instagramAccountId.trim() : ''
  if (!cleanId) return null

  const byAccountId = await db
    .select({ companyId: settings.companyId, slug: companies.slug })
    .from(settings)
    .innerJoin(companies, eq(companies.id, settings.companyId))
    .where(eq(settings.instagramAccountId, cleanId))

  if (byAccountId.length > 1) {
    console.error(`[Instagram Webhook AMBIGUIDADE CRÍTICA] Múltiplas empresas possuem instagramAccountId="${cleanId}". Fail-closed 409.`)
    throw new AmbiguousCredentialError(`Ambiguous instagramAccountId "${cleanId}"`)
  }
  if (byAccountId.length === 1) return byAccountId[0]
  return null
}

// Extrai o Instagram Business User ID do primeiro entry, só pra resolver qual empresa validar o
// segredo, ANTES de qualquer outro processamento do payload.

function instagramDebugPayload(opts: {
  entry?: Record<string, unknown>
  item?: Record<string, unknown>
  instagramAccountId?: string
  companyId?: number | null
  slug?: string | null
  senderId?: string | null
  recipientId?: string | null
  mid?: string | null
  text?: string | null
  isEcho?: boolean
  attachmentTypes?: string[]
  referral?: unknown
  isAd?: boolean
  trackingSource?: string
  leadId?: number | null
  decision?: string
  reason?: string | null
}) {
  return {
    entry: opts.entry,
    item: opts.item,
    debug: {
      source: 'instagram',
      instagramAccountId: opts.instagramAccountId ?? null,
      companyId: opts.companyId ?? null,
      slug: opts.slug ?? null,
      senderId: opts.senderId ?? null,
      recipientId: opts.recipientId ?? null,
      mid: opts.mid ?? null,
      hasText: Boolean(opts.text && opts.text.trim()),
      textPreview: opts.text ? opts.text.slice(0, 500) : null,
      isEcho: Boolean(opts.isEcho),
      attachmentTypes: opts.attachmentTypes ?? [],
      referral: opts.referral ?? null,
      isAd: Boolean(opts.isAd),
      trackingSource: opts.trackingSource ?? null,
      leadId: opts.leadId ?? null,
      decision: opts.decision ?? null,
      reason: opts.reason ?? null,
      loggedAt: new Date().toISOString(),
    },
  }
}

function extractFirstInstagramAccountIdForSecret(body: Record<string, unknown>): string | null {
  if (body.object !== 'instagram' || !Array.isArray(body.entry)) return null
  for (const entry of body.entry as Record<string, unknown>[]) {
    const instagramAccountId = entry.id as string | undefined
    if (instagramAccountId && instagramAccountId.trim()) return instagramAccountId.trim()
  }
  return null
}

/**
 * GET - Global Meta Instagram Webhook verification handshake
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const mode = searchParams.get("hub.mode")
  const token = searchParams.get("hub.verify_token")
  const challenge = searchParams.get("hub.challenge")

  if (mode === "subscribe" && token && (token === process.env.META_VERIFY_TOKEN || token === process.env.INSTAGRAM_VERIFY_TOKEN)) {
    return new NextResponse(challenge ?? "", {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    })
  }

  // Verifica se o token pertence a alguma empresa
  if (token) {
    const [found] = await db.select().from(settings).where(eq(settings.instagramVerifyToken, token))
    if (found && mode === "subscribe") {
      return new NextResponse(challenge ?? "", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      })
    }
  }

  return new NextResponse("Token de verificação inválido", { status: 403 })
}

/**
 * POST - Global Instagram message receiver
 */
export async function POST(req: NextRequest) {
  let rawBodyText = ""
  let rawBody: Record<string, unknown> = {}
  try {
    rawBodyText = await req.text()
    rawBody = JSON.parse(rawBodyText) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  // Validação da assinatura x-hub-signature-256 da Meta: falha fechada, nunca aceita sem checagem.
  // ‼️ 23/09/2026: o app do Instagram (Instagram API with Instagram Login, sem
  // Página do Facebook) tem App Secret PRÓPRIO, diferente do app principal
  // (WhatsApp). Usar metaAppSecret aqui rejeitava TODO webhook real do
  // Instagram com 401, mesmo com tudo mais configurado certo. Ordem: secret
  // do Instagram da empresa > secret do Instagram global > secret do app
  // principal da empresa (compat) > secret do app principal global (compat).
  let companySecret: string | null = null
  let companyMetaSecret: string | null = null
  const instagramAccountIdForSecret = extractFirstInstagramAccountIdForSecret(rawBody)
  if (instagramAccountIdForSecret) {
    try {
      const resolvedSecretCompany = await resolveCompanyForInstagramAccountId(instagramAccountIdForSecret)
      if (resolvedSecretCompany) {
        const [row] = await db.select().from(settings).where(eq(settings.companyId, resolvedSecretCompany.companyId))
        companySecret = row?.instagramAppSecret ?? null
        companyMetaSecret = row?.metaAppSecret ?? null
      }
    } catch (err) {
      if (err instanceof AmbiguousCredentialError) {
        return NextResponse.json({ error: "Ambiguous tenant configuration" }, { status: 409 })
      }
      throw err
    }
  }
  const secret =
    companySecret ||
    process.env.INSTAGRAM_APP_SECRET ||
    companyMetaSecret ||
    process.env.META_APP_SECRET
  if (!secret) {
    console.error("[Instagram Webhook] Nenhum App Secret configurado (nem da empresa, nem o compartilhado), recusando requisição")
    return NextResponse.json({ error: "meta_app_secret_not_configured" }, { status: 503 })
  }
  const sigHeader = req.headers.get("x-hub-signature-256")
  if (!sigHeader || !verifyMetaSignature(rawBodyText, sigHeader, secret)) {
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 })
  }

  const headersObj = maskedHeaders(req)

  try {
    if (rawBody.object === 'instagram' && Array.isArray(rawBody.entry)) {
      for (const entry of rawBody.entry as Record<string, unknown>[]) {
        try {
          const instagramAccountId = (entry.id as string) || ''
          const messagingList = (entry.messaging as Record<string, unknown>[]) ?? []

          let resolved: { companyId: number; slug: string } | null = null
          try {
            resolved = await resolveCompanyForInstagramAccountId(instagramAccountId)
          } catch (err) {
            if (err instanceof AmbiguousCredentialError) {
              return NextResponse.json({ error: "Ambiguous tenant configuration" }, { status: 409 })
            }
            throw err
          }
          const companyId = resolved?.companyId ?? null
        // Registra o webhook_received pra ESTE entry, tanto no sucesso quanto
        // na falha de resolução: antes disso a rota global nunca gravava
        // nada aqui (só a rota [slug] gravava sempre), e uma empresa não
        // resolvida virava silent fail total, sem log e sem linha no banco.
        try {
          await db.insert(webhookReceived).values({
            companyId,
            slug: resolved?.slug ?? null,
            source: "instagram",
            event: (rawBody.object as string) || "instagram_direct",
            processed: !!companyId,
            skipReason: companyId
              ? null
              : `empresa não resolvida pelo Instagram Business User ID do payload (instagramAccountId=${instagramAccountId})`,
            rawBody: entry,
            headers: headersObj,
          })
        } catch (logErr) {
          console.error("[Instagram Webhook Global] Erro ao registrar webhook_received:", logErr)
        }

        if (!companyId) {
          console.error(`[Instagram Webhook Global] empresa não resolvida pelo Instagram Business User ID do payload (instagramAccountId=${instagramAccountId}), evento descartado`)
        }

        if (companyId) {
          // 1. Mensagens diretas (DM). Cada item roda isolado: uma exceção
          // num item (mensagem malformada, erro pontual de banco) não pode
          // abortar os itens seguintes do mesmo batch, mesmo os de outros
          // remetentes (achado do QA, 2ª rodada; mesmo padrão que a rota
          // [slug] já usa).
          for (const item of messagingList) {
            const sender = item.sender as { id?: string } | undefined
            const message = item.message as {
              mid?: string
              text?: string
              is_echo?: boolean
              attachments?: Array<{ type?: string; payload?: Record<string, unknown> }>
              referral?: Record<string, unknown>
              reply_to?: Record<string, unknown>
              is_story_reply?: boolean
              is_unsupported?: boolean
            } | undefined
            const recipient = item.recipient as { id?: string } | undefined

            // ‼️ Checagem de anexo/partilha (24/09/2026): quando alguém compartilha post/reel
            // ou manda mídia, a Meta manda `attachments`. Se tiver anexos, ignoramos o processamento
            // de IA (não é pergunta/conversa de texto, mesmo que venha legenda do post).
            const earlyReferral = (item.referral || message?.referral) as {
              ref?: string
              ad_id?: string
              source?: string
              type?: string
              ads_context_data?: { ad_id?: string }
            } | undefined
            const earlyIsAd = Boolean(
              earlyReferral && (
                earlyReferral.source === 'ADS' ||
                earlyReferral.ad_id ||
                earlyReferral.ads_context_data?.ad_id
              )
            )

            const attachmentTypes = (message?.attachments || []).map((a) => a.type || 'unknown')
            const hasAttachments = attachmentTypes.length > 0
            const hasAudioAttachment = attachmentTypes.includes('audio')
            // 12/12/2026: a decisão antiga continua (SEM IA, SEM palavra-chave, SEM gate de seguidor e SEM
            // automação de story), mas a mensagem agora É GRAVADA no banco e aparece no Inbox.
            const hasOnlyIgnoredShare = isPassiveInstagramInbound(message, { isAd: earlyIsAd })
            // ‼️ Checagem de origem por anúncio (Instagram Ad / Click to Direct)
            const referral = (item.referral || message?.referral) as {
              ref?: string
              ad_id?: string
              source?: string
              type?: string
              ads_context_data?: {
                ad_id?: string
                ad_title?: string
                photo_url?: string
                video_url?: string
                post_id?: string
              }
              campaign_id?: string
              adset_id?: string
              adset_name?: string
            } | undefined

            const isAd = Boolean(
              referral && (
                referral.source === 'ADS' ||
                referral.ad_id ||
                referral.ads_context_data?.ad_id
              )
            )
            const metaAdId = referral?.ad_id || referral?.ads_context_data?.ad_id || null
            const adName = referral?.ads_context_data?.ad_title || null
            const metaCampaignId = referral?.campaign_id || null
            const metaAdsetId = referral?.adset_id || null
            const adsetName = referral?.adset_name || null

            const trackingSource = isAd ? 'instagram_ad' : 'instagram_direct'

            const inboundText = (message?.text || '').trim() || (hasAudioAttachment ? 'Recebi um áudio no Instagram.' : '') || (isAd ? 'Vim do anúncio do Instagram e quero saber mais.' : '')

            // Anexo no banco: mensagem só-anexo grava o rótulo legível (ex.: "Enviou uma imagem"); anúncio
            // com anexo mantém o texto que a IA lê e só ganha messageType/mediaUrl do anexo. Áudio fica como está.
            const attachmentSummary = hasOnlyIgnoredShare || (hasAttachments && !hasAudioAttachment)
              ? summarizeInstagramAttachments(message?.attachments, { text: message?.text })
              : null
            const attachmentCarriesMedia = Boolean(attachmentSummary && attachmentSummary.messageType !== 'unsupported' && attachmentSummary.messageType !== 'audio')
            const storedContent = hasOnlyIgnoredShare && attachmentSummary ? attachmentSummary.content : inboundText
            const storedMessageType = hasOnlyIgnoredShare && attachmentSummary
              ? attachmentSummary.messageType
              : attachmentCarriesMedia && attachmentSummary ? attachmentSummary.messageType : 'text'
            const storedMediaUrl = hasOnlyIgnoredShare || attachmentCarriesMedia ? (attachmentSummary?.mediaUrl ?? null) : null

            let instagramItemLogId: number | null = null
            try {
              const [itemLog] = await db.insert(webhookReceived).values({
                companyId,
                slug: resolved?.slug ?? null,
                source: 'instagram',
                event: 'instagram_direct_item',
                processed: false,
                skipReason: null,
                rawBody: instagramDebugPayload({
                  entry,
                  item,
                  instagramAccountId,
                  companyId,
                  slug: resolved?.slug ?? null,
                  senderId: sender?.id ?? null,
                  recipientId: recipient?.id ?? null,
                  mid: message?.mid ?? null,
                  text: message?.text ?? null,
                  isEcho: message?.is_echo,
                  attachmentTypes,
                  referral: referral ?? null,
                  isAd,
                  trackingSource,
                  decision: 'received',
                }),
                headers: headersObj,
              }).returning({ id: webhookReceived.id })
              instagramItemLogId = itemLog?.id ?? null
            } catch (logErr) {
              console.error('[Instagram Webhook Global] Erro ao registrar item detalhado:', logErr)
            }

            async function markInstagramItemLog(update: { processed?: boolean; skipReason?: string | null; errorMessage?: string | null; leadId?: number | null; decision: string; reason?: string | null }) {
              if (!instagramItemLogId) return
              try {
                await db.update(webhookReceived).set({
                  processed: update.processed ?? false,
                  skipReason: update.skipReason ?? null,
                  errorMessage: update.errorMessage ?? null,
                  leadId: update.leadId ?? null,
                  rawBody: instagramDebugPayload({
                    entry,
                    item,
                    instagramAccountId,
                    companyId,
                    slug: resolved?.slug ?? null,
                    senderId: sender?.id ?? null,
                    recipientId: recipient?.id ?? null,
                    mid: message?.mid ?? null,
                    text: message?.text ?? null,
                    isEcho: message?.is_echo,
                    attachmentTypes,
                    referral: referral ?? null,
                    isAd,
                    trackingSource,
                    leadId: update.leadId ?? null,
                    decision: update.decision,
                    reason: update.reason ?? update.skipReason ?? update.errorMessage ?? null,
                  }),
                }).where(eq(webhookReceived.id, instagramItemLogId))
              } catch (logErr) {
                console.error('[Instagram Webhook Global] Erro ao atualizar item detalhado:', logErr)
              }
            }

            // ‼️ 23/09/2026: ECO da própria conta. A Meta reenvia, pelo mesmo
            // webhook de "messaging", toda mensagem que A PRÓPRIA conta manda.
            if (message?.is_echo || (sender?.id && sender.id === instagramAccountId)) {
              await markInstagramItemLog({ processed: false, skipReason: 'eco da própria conta', decision: 'skip_echo', reason: 'message.is_echo ou sender igual ao Instagram Business User ID' })
              console.log(`[Instagram Webhook Global] eco da própria conta ignorado, sender=${sender?.id}`)
              continue
            }

            // 12/12/2026 (achado 2 do qa): DM só com `template` e sem texto é de OUTRA voz (automação de terceiro),
            // não do lead: volta a ser ignorada, sem lead e sem mensagem (como antes do e190b00).
            if (isTemplateOnlyAttachmentMessage(message, { isAd: earlyIsAd })) {
              const types = attachmentTypes.join(', ')
              await markInstagramItemLog({ processed: false, skipReason: `anexo/partilha ignorado para IA (types=${types})`, decision: 'skip_attachment_share' })
              console.log(`[Instagram Webhook Global] template sem texto ignorado (types=${types}), mid=${message?.mid}`)
              continue
            }

            // Anexo/compartilhamento (12/12/2026): segue pelo MESMO caminho do texto (dedup por mid, lead
            // achado/criado pelo mesmo upsert, tags do canal, mensagem em whatsapp_messages), mas para
            // logo depois de gravar: nada de palavra-chave, gate de seguidor, story ou IA.
            if (sender?.id && (inboundText || hasOnlyIgnoredShare)) {
              try {
                // Idempotência contra reentrega de webhook da Meta: reentrega é
                // comportamento real dela, não hipotético. Sem isso, o mesmo
                // evento reentregue grava duas linhas inbound iguais e dispara
                // DUAS respostas reais de IA pro mesmo cliente pra mesma mensagem.
                if (message?.mid && await isInboundMessageAlreadyProcessed(companyId, message.mid)) {
                  await markInstagramItemLog({ processed: false, skipReason: 'mensagem já processada (reentrega da Meta)', decision: 'skip_duplicate' })
                  console.log(`[Instagram Webhook Global] mensagem já processada (reentrega da Meta), mid=${message?.mid}, pulando`)
                  continue
                }

                const igPhone = `ig_${sender.id}`
                const fallbackInstagramName = `Instagram Direct (${sender.id.slice(-4)})`
                let leadName = fallbackInstagramName

                const [existingLead] = await db
                  .select({ id: recoveryLeads.id, name: recoveryLeads.name })
                  .from(recoveryLeads)
                  .where(and(
                    eq(recoveryLeads.companyId, companyId),
                    eq(recoveryLeads.phone, igPhone),
                    sql`${recoveryLeads.platform} in ('instagram', 'sac', 'hermes', 'import_planilha')`,
                  ))
                  .limit(1)

                if (!existingLead) {
                  const profile = await fetchInstagramUserProfile({ igsid: sender.id, companyId })
                  if (profile.ok && profile.username) {
                    leadName = `@${profile.username}`
                  } else if (profile.ok && profile.name?.trim()) {
                    leadName = profile.name
                  }
                }

                const nameUpdateForConflict: Partial<typeof recoveryLeads.$inferInsert> = {}
                if (existingLead?.name?.startsWith('Instagram Direct')) {
                  const profile = await fetchInstagramUserProfile({ igsid: sender.id, companyId })
                  if (profile.ok && profile.username) {
                    nameUpdateForConflict.name = `@${profile.username}`
                  } else if (profile.ok && profile.name?.trim()) {
                    nameUpdateForConflict.name = profile.name
                  }
                }

                // Antes do insert, checar se canal instagram esta pausado nesta empresa
                const [channelPauseCheck] = await db
                  .select({ id: recoveryLeads.id })
                  .from(recoveryLeads)
                  .where(
                    and(
                      eq(recoveryLeads.companyId, companyId),
                      eq(recoveryLeads.botPaused, true),
                      eq(recoveryLeads.botPausedChannel, 'instagram')
                    )
                  )
                  .limit(1)
                const isChannelPaused = !!channelPauseCheck

                // Upsert atômico: SELECT-então-INSERT deixava uma janela de
                // corrida entre duas requisições concorrentes com o mesmo
                // telefone novo, e cada uma criava um lead próprio (provado
                // pelo QA ao vivo: 10 requisições concorrentes → 6 leads
                // distintos pro mesmo telefone). O índice único parcial
                // recovery_leads_chat_company_phone_unique (ver schema.ts)
                // fecha essa corrida no banco.
                const inheritedPause = await getInheritedPauseFields(companyId, 'instagram')
                const [upsertedLead] = await db
                  .insert(recoveryLeads)
                  .values({
                    companyId,
                    platform: 'instagram',
                    channel: 'instagram',
                    eventType: 'instagram_direct',
                    phone: igPhone,
                    name: leadName,
                    status: 'in_conversation',
                    trackingSource,
                    ...(isChannelPaused
                      ? {
                          botPaused: true,
                          botPausedAt: new Date(),
                          botPausedBy: 'auto (canal pausado)',
                          botPausedChannel: 'instagram',
                        }
                      : {}),
                    ...inheritedPause,
                    ...(metaAdId ? { metaAdId: String(metaAdId) } : {}),
                    ...(adName ? { adName: String(adName) } : {}),
                    ...(metaCampaignId ? { metaCampaignId: String(metaCampaignId) } : {}),
                    ...(metaAdsetId ? { metaAdsetId: String(metaAdsetId) } : {}),
                    ...(adsetName ? { adsetName: String(adsetName) } : {}),
                  })
                  .onConflictDoUpdate({
                    target: [recoveryLeads.companyId, recoveryLeads.phone],
                    // Precisa bater EXATAMENTE com o WHERE do índice
                    // recovery_leads_chat_company_phone_unique (schema.ts) pro
                    // Postgres inferir o arbiter do ON CONFLICT. Ampliado pra
                    // incluir 'hermes' em 22/09/2026 junto com a migration
                    // 0010 (fix de concorrência no webhook de conversão do
                    // Hermes) — mudou lá, muda aqui também.
                    targetWhere: sql`${recoveryLeads.platform} in ('instagram', 'sac', 'hermes', 'import_planilha')`,
                    // lastActionAt precisa entrar aqui: o COALESCE de
                    // ordenação do Inbox (lastActionAt, updatedAt, createdAt)
                    // trava no primeiro valor não nulo, então um lead que já
                    // tem lastActionAt de qualquer origem anterior nunca subia
                    // na lista quando chegava DM nova, mesmo com updatedAt
                    // fresco.
                    set: {
                      updatedAt: new Date(),
                      lastActionAt: new Date(),
                      channel: 'instagram',
                      ...nameUpdateForConflict,
                      ...(isAd
                        ? {
                            trackingSource: 'instagram_ad',
                            ...(metaAdId ? { metaAdId: String(metaAdId) } : {}),
                            ...(adName ? { adName: String(adName) } : {}),
                            ...(metaCampaignId ? { metaCampaignId: String(metaCampaignId) } : {}),
                            ...(metaAdsetId ? { metaAdsetId: String(metaAdsetId) } : {}),
                            ...(adsetName ? { adsetName: String(adsetName) } : {}),
                          }
                        : {}),
                    },
                  })
                  .returning()

                // Lead que já existia despausado e foi tocado com a chave da empresa ligada
                // passa a constar como pausado (o UPDATE só pega bot_paused = false).
                const lead = upsertedLead ? await ensureLeadPausedBySwitch(upsertedLead) : upsertedLead

                try {
                  if (!lead?.id) throw new InstagramInboundPersistenceError('lead ausente')
                  await persistInstagramInboundWithTags({
                    companyId,
                    leadId: lead.id,
                    text: inboundText,
                    isStoryReply: isInstagramStoryReply(message),
                    skipRuleTags: hasOnlyIgnoredShare,
                    additionalTags: [
                      { tag: isInstagramStoryReply(message) ? 'instagram_resposta_story' : 'instagram_direct', createdBy: `system:instagram_${isInstagramStoryReply(message) ? 'story_reply' : 'direct'}` },
                      ...(isAd ? [{ tag: 'anuncio', createdBy: 'system:instagram_ad' }] : []),
                    ],
                    message: {
                    companyId,
                    leadId: lead.id,
                    phone: igPhone,
                    channel: 'instagram',
                    direction: 'inbound',
                    content: storedContent,
                    messageType: storedMessageType,
                    mediaUrl: storedMediaUrl,
                    sentBy: 'user',
                    externalId: message?.mid ?? null,
                    },
                  })
                } catch (err) {
                  // Segunda camada (índice único parcial): corrida entre duas
                  // requisições concorrentes que passaram pelo SELECT acima ao
                  // mesmo tempo. Já processado, não é erro fatal.
                  if (isUniqueViolation(err)) {
                    await markInstagramItemLog({ processed: false, leadId: lead?.id ?? null, skipReason: 'corrida no insert, mensagem já processada', decision: 'skip_duplicate_race' })
                    console.log(`[Instagram Webhook Global] corrida no insert (unique violation), mid=${message?.mid}, tratando como já processado`)
                    continue
                  }
                  if (err instanceof InstagramInboundPersistenceError) throw err
                  throw err
                }

                await markInstagramItemLog({ processed: true, leadId: lead?.id ?? null, decision: hasOnlyIgnoredShare ? 'recorded_attachment_no_ai' : isAd ? 'processed_as_instagram_ad' : 'processed_as_instagram_direct' })

                // Mensagem real trocada: se for a primeira, marca a abordagem do lead
                await markLeadContacted(lead?.id)
                if (hasOnlyIgnoredShare) {
                  console.log(`[Instagram Webhook Global] anexo/partilha gravado sem IA (types=${attachmentTypes.join(', ') || 'nenhum'}), mid=${message?.mid}`)
                  continue
                }
                if (await handleInstagramStoryReplyItem({ companyId, companySlug: resolved?.slug, instagramAccountId, senderId: sender.id, message, itemTimestamp: (item.timestamp ?? entry.time) as string | number | undefined, lead })) continue

                let directKeyword: { matched?: boolean } = { matched: false }
                try {
                  directKeyword = await processInstagramDirectKeyword({
                    companyId,
                    messageId: message?.mid ?? '',
                    senderId: sender.id,
                    text: message?.text ?? '',
                    messageCreatedAt: (item.timestamp ?? entry.time) as string | number | undefined,
                    isStoryReply: isInstagramStoryReply(message),
                  })
                } catch (error) {
                  // Esta automação é complementar. Falha nela nunca pode
                  // derrubar a resposta de IA do Direct para a empresa.
                  console.error(`[Instagram Direct Keyword Error] Empresa ${companyId}:`, error instanceof Error ? error.name : 'erro_desconhecido')
                }
                if (directKeyword.matched) continue

                // Gate de seguidor do Comment-to-DM (24/09/2026): se este lead está
                // no meio do fluxo de 2 mensagens de uma automação com
                // requireFollowCheck, a resposta dele NUNCA cai no
                // generateAndSendAiReply normal (evitaria duas respostas
                // conflitantes pro mesmo lead na mesma mensagem: a IA respondendo
                // uma coisa qualquer enquanto o gate ainda decide se libera o
                // conteúdo). Vai pro handleFollowCheckReply, que confere de verdade
                // via Graph API e decide.
                // FIX CRÍTICO de QA (24/09/2026, 2ª rodada): `!lead.botPaused`
                // entra TAMBÉM nesta condição, não só na de baixo. Antes, um
                // atendente humano pausava a conversa pra assumir e o gate de
                // seguidor continuava mandando mensagem automática por cima
                // dele mesmo assim. Pendente + pausado agora não cai em
                // NENHUM dos dois ramos (nem gate, nem IA): não manda nada,
                // decisão fica 100% com o humano até ele despausar.
                // Ordem do dono (10/12/2026): o gate de seguidor é regra determinística e NÃO
                // depende do "Pausar tudo": só a pausa individual e a gravada pela própria IA (isFollowCheckGatePause) o segura.
                // A pausa marcada no lead pela chave segue barrando só o ramo da IA, logo abaixo.
                if (lead?.id && lead.pendingFollowCheckAutomationId && !isFollowCheckGatePause(lead)) {
                  const leadId = lead.id
                  const automationId = lead.pendingFollowCheckAutomationId
                  const igsid = sender.id
                  after(() =>
                    handleFollowCheckReply({ companyId, leadId, igsid, automationId }).catch((err) =>
                      console.error('[Follow Check] erro no after() do webhook Instagram:', err),
                    ),
                  )
                } else if (lead?.id && !lead.botPaused) {
                  // Resposta automática de IA (Fase 1): mesmo motor do WhatsApp, só
                  // muda o canal de envio (decidido dentro de generateAndSendAiReply
                  // pelo lead.channel). Roda depois do 200 sair, nunca atrasa o
                  // webhook. Respeita botPaused e o gate de aiSystemPrompt.
                  const leadId = lead.id
                  after(() =>
                    generateAndSendAiReply(leadId).catch((err) =>
                      console.error('[AI Reply] erro no after() do webhook Instagram:', err),
                    ),
                  )
                }
              } catch (itemErr) {
                await markInstagramItemLog({ processed: false, errorMessage: itemErr instanceof Error ? itemErr.message : String(itemErr), decision: 'error_processing_item' })
                console.error(`[Instagram Webhook Global] Erro ao processar mensagem (mid=${message?.mid}):`, itemErr)
                if (itemErr instanceof InstagramInboundPersistenceError) throw itemErr
              }
            } else {
              await markInstagramItemLog({ processed: false, skipReason: 'sem sender ou sem texto processável', decision: 'skip_no_sender_or_text' })
            }
          }

          // 2. Comentários em Posts/Reels (Comentário vira DM)
          const changesList = (entry.changes as Record<string, unknown>[]) ?? []
          for (const change of changesList) {
            if (change.field === 'comments' && change.value) {
              const val = change.value as Record<string, unknown>
              const commentId = (val.id as string) || ''
              const commentText = (val.text as string) || ''
              const fromObj = val.from as { id?: string; username?: string } | undefined
              const commenterId = fromObj?.id || ''
              const commenterUsername = fromObj?.username
              const mediaObj = val.media as { id?: string } | undefined
              const mediaId = mediaObj?.id || (val.media_id as string) || ''

              if (commentId && commenterId && commentText) {
                await captureInstagramInboundInteraction({
                  companyId,
                  instagramUserId: commenterId,
                  username: commenterUsername,
                  interaction: 'comment',
                })
                await processInstagramComment({
                  companyId,
                  source: 'instagram_webhook',
                  commentId,
                  commenterId,
                  commenterUsername,
                  mediaId,
                  commentText,
                  // O value do comentário não traz timestamp (payload real); entry.time (segundos) é o instante do evento.
              commentCreatedAt: (val.timestamp ?? entry.time) as string | number | undefined,
                }).catch(err => console.error('[Comment-to-DM Webhook Global Error]:', err))
              }
            }

            if (change.field === 'message_reactions' && change.value) {
              const val = change.value as Record<string, unknown>
              const sender = val.sender as { id?: string; username?: string } | undefined
              if (sender?.id && sender.id !== instagramAccountId && isInstagramStoryReaction(val)) {
                await captureInstagramInboundInteraction({
                  companyId,
                  instagramUserId: sender.id,
                  username: sender.username,
                  interaction: 'story_reaction',
                })
              }
            }
          }
        }
        } catch (entryErr) {
          console.error(`[Instagram Webhook Global] Erro ao processar entry (instagramAccountId=${(entry as Record<string, unknown>)?.id}):`, entryErr)
          if (entryErr instanceof InstagramInboundPersistenceError) throw entryErr
        }
      }
    }
  } catch (err) {
    console.error('[Global Instagram Webhook Error]:', err)
    if (err instanceof InstagramInboundPersistenceError) {
      return NextResponse.json({ error: 'instagram_inbound_persistence_failed' }, { status: 500 })
    }
  }

  return NextResponse.json({ success: true })
}
