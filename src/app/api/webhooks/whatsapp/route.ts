// generateAndSendAiReply roda via after() e chama a ponte de IA, que tem
// timeout de 150s (TIMEOUT_MS em src/lib/ai/ai-bridge.ts). Sem maxDuration
// explícito, o default da Vercel pode matar a function antes disso e o
// finally que libera o lock de concorrência nunca roda.
export const maxDuration = 180

import { ensureLeadPausedBySwitch, getInheritedPauseFields } from '@/lib/bot-pause'
import { buildStoredReferralPayload, extractAdReferral, summarizeReferralForAudit } from '@/lib/whatsapp/ad-referral'
import {
  blankReferral, fillAdReferralBlanks, fillBlankText, legacyReferralAdId, nonBlankText,
  referralClickUrl, referralSourceId, storedAdReferral, storedPayloadField, storedReferralAdId,
  withReferralHistory, withStoredAdReferral,
} from '@/lib/whatsapp/ad-referral-sql'
import { extractAudioMedia } from '@/lib/whatsapp/audio-media'
import { describeNonMediaMessage, describeUnsupportedMetaMessage, extractMetaFileMedia, fileMediaMarker, isInboundFileType, isInboundInfoType } from '@/lib/whatsapp/inbound-media'
import { NextRequest, NextResponse } from 'next/server'
import { after } from 'next/server'
import { db } from '@/lib/db'
import { whatsappMessages, recoveryLeads, settings, messageJobs, sacAuditEvents, companies, leadTags } from '@/lib/db/schema'
import { and, eq, getTableColumns, inArray, sql, type SQLWrapper } from 'drizzle-orm'
import { checkWebhookToken } from '@/lib/webhook-auth'
import { markLeadContacted } from '@/lib/leads'
import { verifyMetaSignature } from '@/lib/meta-signature'
import { generateAndSendAiReply } from '@/lib/ai-reply'
import { isInboundMessageAlreadyProcessed, isUniqueViolation } from '@/lib/webhook-dedup'
import { isWhatsAppOptOutButtonLabel, isWhatsAppOptOutExactText, isWhatsAppOptOutText, isWhatsAppPossibleOptOutText } from '@/lib/recovery-sequence-policy'
import { normalizeWhatsAppPhone } from '@/lib/whatsapp/jid'
import { extractUazapi, readUazapiInstanceToken } from '@/lib/whatsapp/uazapi-webhook'
import { phoneLookupVariants } from '@/lib/whatsapp/uazapi-phone'
import { META_EVENT_NAMES, leadEventId, sendConversionEvent } from '@/lib/meta-conversions-api'
import { brazilianMobilePhoneAlternatives } from '@/lib/whatsapp/sheet-lead-phone'
import { stopAutomationEnrollmentsForPhone } from '@/lib/automations/enroll'
import { applyOptOutForLead, OPT_OUT_TAG } from '@/lib/opt-out-tag'

// O erro do Drizzle pode incluir os parâmetros da consulta, inclusive o CLID.
function safeSqlErrorCode(err: unknown): string | null {
  for (let depth = 0; depth < 4 && err && typeof err === 'object'; depth++) {
    const { code, cause } = err as { code?: unknown; cause?: unknown }
    if (typeof code === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(code) && !/\d{6,}/.test(code)) {
      return code
    }
    err = cause
  }
  return null
}

function safeLeadUpsertError(err: unknown): Error {
  const code = safeSqlErrorCode(err)
  return new Error(code ? `Falha no upsert do lead WhatsApp (${code})` : 'Falha no upsert do lead WhatsApp')
}

// Reconcilia um celular brasileiro com DDI 55 (12 ↔ 13 dígitos, sem/com o nono dígito)
// com uma ficha de planilha ou formulário Meta da mesma empresa. O opt-out
// tem precedência sobre o telefone exato; erro de banco cai no telefone literal.
async function resolveImportedLeadUpsertPhone(companyId: number, inboundPhone: string): Promise<string> {
  const alternatives = brazilianMobilePhoneAlternatives(inboundPhone)
  if (alternatives.length === 0) return inboundPhone

  try {
    const candidates = await db
      .select({
        phone: recoveryLeads.phone,
        platform: recoveryLeads.platform,
        channel: recoveryLeads.channel,
        eventType: recoveryLeads.eventType,
        metaLeadgenId: recoveryLeads.metaLeadgenId,
        whatsappConsentStatus: recoveryLeads.whatsappConsentStatus,
      })
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        // Achado real 26/12/2026 (Gastão, lead "Thauan Maia de Moraes"): disparo de
        // mineração/outreach (api_outbound) grava platform NULL/'', fora da lista
        // original — por isso a resposta automática do mesmo número sem o nono
        // dígito nunca batia aqui e virava um lead/conversa nova, desvinculada.
        sql`(${recoveryLeads.platform} in ('instagram', 'sac', 'hermes', 'import_planilha') or ${recoveryLeads.platform} is null or ${recoveryLeads.platform} = '')`,
        inArray(recoveryLeads.phone, [inboundPhone, ...alternatives]),
      ))

    const optedOut = candidates.find(row => row.whatsappConsentStatus === 'opted_out'
      && (!row.channel || row.channel === 'whatsapp'))
    if (optedOut) return optedOut.phone
    if (candidates.some(row => row.phone === inboundPhone)) return inboundPhone
    if (candidates.length !== 1) return inboundPhone

    const [candidate] = candidates
    if (candidate.channel && candidate.channel !== 'whatsapp') return inboundPhone
    if (candidate.platform === 'import_planilha' ||
        candidate.metaLeadgenId ||
        // Achado do qa (28/12/2026): desde que messages/route.ts passou a
        // gravar `platform: 'sac'` em todo lead de abordagem (fix do
        // incidente "respostas em chats diferentes"), a condição exigindo
        // platform FALSY nunca mais bate pra lead novo — reabriria a MESMA
        // classe de duplicata pelo caminho do nono dígito. Aceita platform
        // null (leads antigos, antes do fix) OU 'sac' (leads novos).
        ((!candidate.platform || candidate.platform === 'sac') && candidate.eventType === 'api_outbound') ||
        (candidate.platform === 'sac' && candidate.eventType === 'meta_lead_ads')) return candidate.phone

    return inboundPhone
  } catch (err) {
    const code = safeSqlErrorCode(err)
    console.error('[WhatsApp Webhook] falha na consulta de variante de lead importado; seguindo com telefone literal', {
      companyId,
      ...(code ? { code } : {}),
    })
    return inboundPhone
  }
}

// A compatibilidade e o preenchimento usam a linha bloqueada pelo upsert.
function referralOnLeadConflict(messageId: string | null) {
  const payload = recoveryLeads.rawPayload
  const saved = storedAdReferral(payload)
  const incoming = sql`(excluded.raw_payload->'referral')`
  const incomingAdId = sql`excluded.meta_ad_id`
  const columnAdId = nonBlankText(recoveryLeads.metaAdId)
  const savedAdId = storedReferralAdId(saved)
  const savedClids = sql.join([
    nonBlankText(recoveryLeads.ctwaClid),
    nonBlankText(sql`${saved}->>'ctwa_clid'`),
    nonBlankText(sql`${saved}->>'ctwaClid'`),
    nonBlankText(sql`${storedPayloadField(payload, 'ctwa_clid')} #>> '{}'`),
    nonBlankText(sql`${storedPayloadField(payload, 'ctwaClid')} #>> '{}'`),
  ], sql`, `)
  const incomingClid = nonBlankText(sql`excluded.ctwa_clid`)
  const savedType = sql`CASE WHEN ${saved} ? 'source_type' THEN ${saved}->>'source_type' ELSE 'ad' END`
  const incomingType = sql`(${incoming}->>'source_type')`

  // Origem própria pode receber dados do clique. O valor gravado em
  // tracking_source continua valendo, inclusive para leads diretos.
  const source = nonBlankText(recoveryLeads.trackingSource)
  const genericSource = sql`${source} IN ('whatsapp_direto', 'meta_messaging_unattributed', 'agente_ia')`
  const sourceAllowsFill = sql`(${source} IS NULL OR ${genericSource} OR ${source} = 'meta_ads')`
  const utmColumns = [
    recoveryLeads.utmMedium, recoveryLeads.utmCampaign, recoveryLeads.utmContent,
    recoveryLeads.utmTerm, recoveryLeads.utmPlacement,
  ]
  const attributionColumns = [
    recoveryLeads.adName, recoveryLeads.adsetName, recoveryLeads.metaCampaignId, recoveryLeads.metaAdsetId,
    recoveryLeads.metaFormId, recoveryLeads.metaLeadgenId, recoveryLeads.metaFormName,
    recoveryLeads.trackingSourceSck, recoveryLeads.trackingExternalCode,
    ...utmColumns,
    recoveryLeads.googleClickId, recoveryLeads.googleGbraid, recoveryLeads.googleWbraid,
  ]
  const savedHistory = storedPayloadField(payload, 'referral_history')
  const hasAttribution = sql`(
    (${source} IS NOT NULL AND NOT (${genericSource}))
    OR ${columnAdId} IS NOT NULL
    OR num_nonnulls(${savedClids}, ${sql.join(attributionColumns.map(nonBlankText), sql`, `)}) > 0
    OR NOT ${blankReferral(saved)}
    OR NOT ${blankReferral(storedPayloadField(payload, 'attribution'))}
    OR coalesce(${savedHistory} <> '[]'::jsonb AND NOT ${blankReferral(savedHistory)}, false)
  )`
  // Um bloco anônimo não pode ganhar a identidade de um clique posterior.
  const matchesBlock = sql`(${blankReferral(saved)} OR (
    jsonb_typeof(${saved}) = 'object'
    AND ${savedAdId} IS NOT DISTINCT FROM ${incomingAdId}
    AND (${legacyReferralAdId(saved)} IS NULL OR ${legacyReferralAdId(saved)} = ${incomingAdId})
    AND (${incomingAdId} IS NOT NULL OR (
      ${savedType} IS NOT DISTINCT FROM ${incomingType}
      AND ${referralSourceId(saved)} IS NOT DISTINCT FROM ${referralSourceId(incoming)}
    ))
  ))`
  const hasSavedClickAttribution = sql`(
    ${referralClickUrl(saved)} IS NOT NULL
    OR num_nonnulls(${sql.join(utmColumns.map(nonBlankText), sql`, `)}) > 0
    OR (COALESCE(${columnAdId}, ${savedAdId}) IS NOT NULL AND NOT ${sourceAllowsFill})
  )`
  const matchesSavedClids = sql`${incomingClid} = ALL (array_remove(ARRAY[${savedClids}], NULL))`
  // Uma atribuição já capturada só aceita detalhes adicionais do mesmo clique.
  const matchesClick = sql`(
    CASE
      WHEN ${hasSavedClickAttribution} THEN num_nonnulls(${savedClids}) > 0 AND ${matchesSavedClids}
      WHEN ${incomingClid} IS NULL THEN ${incomingAdId} IS NOT NULL OR NOT ${hasAttribution}
      ELSE ${matchesSavedClids}
    END
  )`
  const compatible = sql`COALESCE((
    (${columnAdId} IS NULL OR ${columnAdId} = ${incomingAdId}) AND ${matchesBlock} AND ${matchesClick}
  ), false)`
  const canFill = sql`(${sourceAllowsFill} AND ${compatible})`
  const fill = (column: SQLWrapper, value: SQLWrapper) =>
    sql`CASE WHEN ${canFill} THEN ${fillBlankText(column, value)} ELSE ${column} END`
  const incomingDetails = sql`CASE WHEN ${hasSavedClickAttribution} THEN ${incoming} - 'source_url' ELSE ${incoming} END`

  const historyEntry = sql`jsonb_build_object(
    'source_id', ${incoming}->'source_id',
    'source_type', ${incoming}->'source_type',
    'headline', ${incoming}->'headline',
    'image_url', ${incoming}->'image_url',
    'has_clid', ${incoming}->'has_clid',
    'captured_at', ${incoming}->'captured_at',
    'message_id', CAST(${messageId} AS text)
  ) || jsonb_strip_nulls(jsonb_build_object(
    'source_url', ${incoming}->'source_url',
    'video_url', ${incoming}->'video_url',
    'thumbnail_url', ${incoming}->'thumbnail_url'
  ))`
  return {
    trackingSource: fill(recoveryLeads.trackingSource, sql`excluded.tracking_source`),
    utmMedium: fill(recoveryLeads.utmMedium, sql`excluded.utm_medium`),
    metaAdId: fill(recoveryLeads.metaAdId, incomingAdId),
    adName: fill(recoveryLeads.adName, sql`excluded.ad_name`),
    ctwaClid: fill(recoveryLeads.ctwaClid, sql`excluded.ctwa_clid`),
    rawPayload: sql`CASE
      WHEN ${canFill} THEN ${withStoredAdReferral(payload, fillAdReferralBlanks(saved, incomingDetails))}
      WHEN NOT ${compatible} THEN ${withReferralHistory(payload, historyEntry, messageId)}
      ELSE ${payload}
    END`,
  }
}

// Extrai o phone_number_id cedo, só pra resolver qual empresa validar o
// segredo, ANTES de qualquer outro processamento do payload.
function extractPhoneNumberIdForSecret(body: Record<string, unknown>): string | null {
  if (body.object !== 'whatsapp_business_account') return null
  const entries = (body.entry as Record<string, unknown>[]) ?? []
  for (const entry of entries) {
    const changes = (entry.changes as Record<string, unknown>[]) ?? []
    for (const change of changes) {
      const value = change.value as Record<string, unknown> | undefined
      const phoneNumberId = value?.metadata ? (value.metadata as Record<string, string>).phone_number_id : null
      if (phoneNumberId) return phoneNumberId
    }
  }
  return null
}

// ─── Meta Cloud API ───────────────────────────────────────────────────────────

interface MetaStatus {
  id: string
  status: string // sent | delivered | read | failed
  phoneNumberId: string
}

function extractMetaStatuses(body: Record<string, unknown>): MetaStatus[] {
  if (body.object !== 'whatsapp_business_account') return []
  const result: MetaStatus[] = []
  const entries = (body.entry as Record<string, unknown>[]) ?? []
  for (const entry of entries) {
    const changes = (entry.changes as Record<string, unknown>[]) ?? []
    for (const change of changes) {
      const value = change.value as Record<string, unknown> | undefined
      if (!value) continue
      const phoneNumberId = value.metadata ? (value.metadata as Record<string, string>).phone_number_id : ''
      const statuses = (value.statuses as Record<string, unknown>[]) ?? []
      for (const s of statuses) {
        const wamid = s.id as string | undefined
        const status = s.status as string | undefined
        if (wamid && status) result.push({ id: wamid, status, phoneNumberId })
      }
    }
  }
  return result
}

function extractMeta(body: Record<string, unknown>) {
  if (body.object !== 'whatsapp_business_account') return null
  const entries = (body.entry as Record<string, unknown>[]) ?? []
  for (const entry of entries) {
    const changes = (entry.changes as Record<string, unknown>[]) ?? []
    for (const change of changes) {
      const value = change.value as Record<string, unknown> | undefined
      if (!value) continue
      const phoneNumberId = value.metadata ? (value.metadata as Record<string, string>).phone_number_id : null
      const messages = (value.messages as Record<string, unknown>[]) ?? []
      for (const msg of messages) {
        const from = msg.from as string | undefined
        if (!from) continue
        const type = (msg.type as string) ?? 'text'
        let content: string | null = null
        let mediaUrl: string | null = null
        let messageType = 'text'
        let optOutRequested = false
        if (type === 'text') {
          content = (msg.text as Record<string, string>)?.body ?? null
        } else if (type === 'interactive') {
          messageType = 'interactive_buttons'
          const buttonReply = ((msg.interactive as Record<string, unknown> | undefined)?.button_reply ?? {}) as Record<string, unknown>
          const buttonId = typeof buttonReply.id === 'string' ? buttonReply.id : null
          const buttonTitle = typeof buttonReply.title === 'string' ? buttonReply.title : null
          content = buttonTitle ?? buttonId
          optOutRequested = isWhatsAppOptOutText(buttonTitle) || isWhatsAppOptOutText(buttonId)
            || isWhatsAppOptOutButtonLabel(buttonTitle) || isWhatsAppOptOutButtonLabel(buttonId)
        } else if (type === 'button') {
          // Clique em botão de TEMPLATE chega como type "button" (não "interactive").
          messageType = 'button'
          const button = (msg.button ?? {}) as Record<string, unknown>
          const buttonText = typeof button.text === 'string' ? button.text : null
          const buttonPayload = typeof button.payload === 'string' ? button.payload : null
          content = buttonText ?? buttonPayload
          optOutRequested = isWhatsAppOptOutText(buttonText) || isWhatsAppOptOutText(buttonPayload)
            || isWhatsAppOptOutButtonLabel(buttonText) || isWhatsAppOptOutButtonLabel(buttonPayload)
        } else if (isInboundFileType(type)) {
          // Imagem, vídeo, documento e figurinha: guarda o marcador wa-file:<id>
          // (o arquivo é buscado na Meta sob demanda, pela rota autenticada do
          // Inbox) e a legenda. Sem legenda o content continua null.
          messageType = type
          const file = extractMetaFileMedia(msg)
          mediaUrl = fileMediaMarker(file?.id, file?.filename)
          content = file?.caption ?? null
        } else if (isInboundInfoType(type)) {
          // Localização, contato e reação não têm arquivo: viram uma linha de texto legível.
          messageType = type
          content = describeNonMediaMessage(msg)
        } else if (type === 'unsupported') {
          // A Meta não entregou o conteúdo original. Preserva a razão na conversa
          // e não finge que o evento é um texto vazio nem uma mídia baixável.
          messageType = 'unsupported'
          content = describeUnsupportedMetaMessage(msg)
        } else if (type === 'audio') {
          messageType = 'audio'
          const mediaId = extractAudioMedia(msg.audio)
          if (mediaId) mediaUrl = `wa-media:${mediaId}`
        }
        const contacts = (value.contacts as Record<string, unknown>[]) ?? []
        const name = contacts[0] ? (contacts[0].profile as Record<string, string>)?.name ?? null : null
        return { phone: normalizeWhatsAppPhone(from), name, content, mediaUrl, messageType, externalId: msg.id as string | null, phoneNumberId, optOutRequested, referral: extractAdReferral(msg), referralAudit: summarizeReferralForAudit(msg), provider: 'meta' as const }
      }
    }
  }
  return null
}

// ─── GET: verificação de webhook Meta ─────────────────────────────────────────
export async function GET(req: NextRequest): Promise<NextResponse> {
  const { searchParams } = new URL(req.url)
  const mode = searchParams.get('hub.mode')
  const token = searchParams.get('hub.verify_token')
  const challenge = searchParams.get('hub.challenge')

  if (mode === 'subscribe' && token && challenge) {
    const [config] = await db.select({ companyId: settings.companyId }).from(settings).where(eq(settings.metaVerifyToken, token))
    if (config) return new NextResponse(challenge, { status: 200 })
    return NextResponse.json({ error: 'Token inválido' }, { status: 403 })
  }

  return NextResponse.json({ ok: true })
}

// ─── POST: recebe mensagens e status de entrega ───────────────────────────────
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const rawBody = await req.text()
    let body: Record<string, unknown>
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>
    } catch {
      return NextResponse.json({ error: 'Payload inválido' }, { status: 400 })
    }

    const isMeta = body.object === 'whatsapp_business_account'

    if (isMeta) {
      // Validação da assinatura x-hub-signature-256 da Meta: falha fechada, nunca aceita sem checagem.
      // Se a empresa (achada pelo phone_number_id do payload) tiver App Secret próprio, usa o dela;
      // senão cai no META_APP_SECRET compartilhado de hoje.
      let companySecret: string | null = null
      let companyId: number | null = null
      const phoneNumberIdForSecret = extractPhoneNumberIdForSecret(body)
      if (phoneNumberIdForSecret && phoneNumberIdForSecret.trim()) {
        const cleanPhoneId = phoneNumberIdForSecret.trim()
        const cfgsForSecret = await db
          .select({ companyId: settings.companyId, metaAppSecret: settings.metaAppSecret })
          .from(settings)
          .where(eq(settings.metaPhoneNumberId, cleanPhoneId))

        if (cfgsForSecret.length > 1) {
          console.error(`[WhatsApp Webhook AMBIGUIDADE CRÍTICA] Múltiplas empresas cadastradas com metaPhoneNumberId="${cleanPhoneId}". Fail-closed 409.`)
          return NextResponse.json({ error: 'Ambiguous metaPhoneNumberId' }, { status: 409 })
        }
        companySecret = cfgsForSecret[0]?.metaAppSecret ?? null
        companyId = cfgsForSecret[0]?.companyId ?? null
      }
      const secret = companySecret || process.env.META_APP_SECRET || process.env.WHATSAPP_APP_SECRET
      if (!secret) {
        console.error('[WhatsApp Webhook] Nenhum App Secret configurado (nem da empresa, nem o compartilhado), recusando requisição', { phoneNumberId: phoneNumberIdForSecret, companyId })
        return NextResponse.json({ error: 'meta_app_secret_not_configured' }, { status: 503 })
      }
      const sigHeader = req.headers.get('x-hub-signature-256')
      if (!sigHeader || !verifyMetaSignature(rawBody, sigHeader, secret)) {
        console.error('[WhatsApp Webhook] Assinatura invalida, recusando requisicao', { phoneNumberId: phoneNumberIdForSecret, companyId, temSigHeader: Boolean(sigHeader) })
        return NextResponse.json({ error: 'Assinatura inválida ou ausente' }, { status: 401 })
      }
    } else {
      // UazAPI ou Webhook genérico
      const instanceToken = readUazapiInstanceToken(body)
      if (instanceToken) {
        const cleanToken = instanceToken.trim()
        if (!cleanToken) {
          return NextResponse.json({ error: 'Não autorizado (token em branco)' }, { status: 401 })
        }
        const cfgs = await db.select({ companyId: settings.companyId }).from(settings).where(eq(settings.uazapiInstanceToken, cleanToken))
        if (cfgs.length > 1) {
          console.error('[WhatsApp Webhook AMBIGUIDADE CRÍTICA] Múltiplas empresas com uazapiInstanceToken. Fail-closed 409.')
          return NextResponse.json({ error: 'Ambiguous uazapiInstanceToken' }, { status: 409 })
        }
        if (cfgs.length === 0) {
          return NextResponse.json({ error: 'Não autorizado' }, { status: 401 })
        }
      } else {
        const auth = checkWebhookToken(req)
        if (!auth.ok) {
          return NextResponse.json({ error: auth.reason }, { status: auth.status })
        }
      }
    }

    // Processar atualizações de status (sent/delivered/read) da Meta
    const metaStatuses = extractMetaStatuses(body)
    if (metaStatuses.length > 0) {
      for (const s of metaStatuses) {
        await db
          .update(messageJobs)
          .set({ deliveryStatus: s.status })
          .where(eq(messageJobs.externalWamid, s.id))
      }
    }

    const parsed = extractMeta(body) ?? extractUazapi(body)
    if (!parsed || !parsed.phone) return NextResponse.json({ ok: true, skipped: true })

    const { phone, name, content, mediaUrl, messageType, externalId, optOutRequested } = parsed
    const adReferral = 'referral' in parsed ? parsed.referral : null
    const referralAudit = 'referralAudit' in parsed ? parsed.referralAudit : null

    let companyId: number | null = null

    if (parsed.provider === 'meta' && 'phoneNumberId' in parsed && parsed.phoneNumberId && parsed.phoneNumberId.trim()) {
      const cleanPhoneId = parsed.phoneNumberId.trim()
      const cfgs = await db.select({ companyId: settings.companyId }).from(settings).where(eq(settings.metaPhoneNumberId, cleanPhoneId))
      if (cfgs.length > 1) {
        console.error(`[WhatsApp Webhook AMBIGUIDADE CRÍTICA] Múltiplas empresas com metaPhoneNumberId="${cleanPhoneId}". Fail-closed 409.`)
        return NextResponse.json({ error: 'Ambiguous metaPhoneNumberId' }, { status: 409 })
      }
      companyId = cfgs[0]?.companyId ?? null
    } else if (parsed.provider === 'uazapi' && 'instanceToken' in parsed && parsed.instanceToken && parsed.instanceToken.trim()) {
      const cleanToken = parsed.instanceToken.trim()
      const cfgs = await db.select({ companyId: settings.companyId }).from(settings).where(eq(settings.uazapiInstanceToken, cleanToken))
      if (cfgs.length > 1) {
        console.error(`[WhatsApp Webhook AMBIGUIDADE CRÍTICA] Múltiplas empresas com uazapiInstanceToken. Fail-closed 409.`)
        return NextResponse.json({ error: 'Ambiguous uazapiInstanceToken' }, { status: 409 })
      }
      companyId = cfgs[0]?.companyId ?? null
    }

    if (!companyId) return NextResponse.json({ ok: true, skipped: true })

    // Idempotência contra reentrega de webhook da Meta: reentrega é
    // comportamento real dela, não hipotético. Checa ANTES de tocar no lead:
    // senão a reentrega "ressuscita" um lead que já tinha sido resolvido
    // (bump de status/updatedAt/lastActionAt pelo upsert) mesmo sem nenhuma
    // mensagem nova de verdade ser gravada. Mesmo padrão de ordem das rotas
    // de Instagram (dedup antes do upsert do lead).
    if (await isInboundMessageAlreadyProcessed(companyId, externalId)) {
      console.log(`[WhatsApp Webhook] mensagem já processada (reentrega da Meta), externalId=${externalId}, pulando`)
      return NextResponse.json({ ok: true, duplicate: true })
    }

    // Upsert atômico: SELECT-então-INSERT deixava uma janela de corrida entre
    // duas requisições concorrentes com o mesmo telefone novo, e cada uma
    // criava um lead próprio (provado pelo QA ao vivo: 10 requisições
    // concorrentes → 6 leads distintos pro mesmo telefone). O índice único
    // parcial recovery_leads_chat_company_phone_unique (ver schema.ts) fecha
    // essa corrida no banco. Nome só é sobrescrito se o lead ainda não tinha
    // um (mesma regra de antes: NULLIF trata string vazia como "sem nome").
    const inheritedPause = await getInheritedPauseFields(companyId, 'whatsapp')
    const upsertPhone = await resolveImportedLeadUpsertPhone(companyId, phone)
    // Os campos sanitizados entram no mesmo INSERT/ON CONFLICT do lead,
    // antes que outra entrega ou o cron possam ver sua atribuição.
    const storedReferral = adReferral && buildStoredReferralPayload(adReferral)
    const [leadResult] = await db
      .insert(recoveryLeads)
      .values({
        ...inheritedPause,
        companyId,
        phone: upsertPhone,
        name: name || `WhatsApp ${phone.slice(-4)}`,
        platform: 'sac',
        channel: 'whatsapp',
        eventType: 'atendimento',
        status: 'in_conversation',
        trackingSource: adReferral ? 'meta_ads' : 'whatsapp_direto',
        ...(adReferral && storedReferral ? {
          metaAdId: adReferral.metaAdId,
          adName: adReferral.adName,
          ctwaClid: adReferral.ctwaClid,
          utmMedium: 'whatsapp',
          rawPayload: { referral: storedReferral },
        } : {}),
      })
      .onConflictDoUpdate({
        target: [recoveryLeads.companyId, recoveryLeads.phone],
        // Precisa bater EXATAMENTE com o WHERE do índice
        // recovery_leads_chat_company_phone_unique (schema.ts) pro Postgres
        // inferir o arbiter do ON CONFLICT. Ampliado pra incluir 'hermes' em
        // 22/09/2026 junto com a migration 0010 (fix de concorrência no
        // webhook de conversão do Hermes) — mudou lá, muda aqui também.
        targetWhere: sql`${recoveryLeads.platform} in ('instagram', 'sac', 'hermes', 'import_planilha')`,
        set: {
          updatedAt: new Date(),
          lastActionAt: new Date(),
          status: 'in_conversation',
          ...(name ? { name: sql`COALESCE(NULLIF(${recoveryLeads.name}, ''), ${name})` } : {}),
          ...(adReferral ? referralOnLeadConflict(externalId) : {}),
        },
      })
      .returning({ ...getTableColumns(recoveryLeads), inserted: sql<boolean>`xmax = 0` })
      .catch((err: unknown) => {
        throw adReferral ? safeLeadUpsertError(err) : err
      })

    // Lead que já existia despausado e foi tocado com a chave da empresa
    // ligada passa a constar como pausado (o UPDATE só pega bot_paused = false).
    const { inserted, ...upsertedLead } = leadResult
    const lead = await ensureLeadPausedBySwitch(upsertedLead)
    const leadId = lead.id

    // Evento "Lead" pra Meta Conversions API: todo primeiro contato chegado
    // pela API oficial da Meta (Gastão, 29/12/2026, áudio: "todo o contato
    // que chegar... de API oficial... tem que criar essa pessoa no pixel...
    // marcação pra gente entender que é diferente do leads vindo do site").
    // Só dispara no INSERT novo (nunca em mensagem seguinte do mesmo lead) e
    // só pro provider 'meta' (uazapi não é API oficial da Meta). Liga sozinho
    // por empresa, igual o evento de reserva: sem metaPixelId/metaAdsAccessToken
    // em settings, sendConversionEvent só devolve ok:false, sem lançar.
    if (inserted && parsed.provider === 'meta') {
      after(() =>
        sendConversionEvent({
          companyId,
          leadId,
          eventName: META_EVENT_NAMES.lead,
          eventId: leadEventId(companyId, leadId),
          phone,
          name: lead.name,
          productName: 'Lead WhatsApp API',
          rawPayload: body,
        }).catch(() => {})
      )
    }

    // Rastro da marcação de anúncio: lead novo (primeiro contato) ou mensagem
    // que trouxe `referral`. Sem isso não dá para saber, depois, se a Meta
    // mandou ou não a origem (caso 11/12/2026: lead de anúncio entrou como
    // "whatsapp_direto" e o corpo do webhook não é guardado). Só metadados.
    if (referralAudit) {
      const leadIsNew = Date.now() - new Date(upsertedLead.createdAt ?? 0).getTime() < 20_000
      if (leadIsNew || referralAudit.present) {
        await db.insert(sacAuditEvents).values({
          companyId,
          leadId,
          type: 'whatsapp_inbound_referral_check',
          actorType: 'system',
          actorId: 'whatsapp_webhook',
          actorName: 'Webhook WhatsApp',
          referenceType: 'lead',
          referenceId: String(leadId),
          payload: {
            ...referralAudit, messageType, leadIsNew, trackingSource: lead.trackingSource ?? null,
            ...(adReferral?.metaAdId ? { metaAdId: adReferral.metaAdId, createdLead: inserted } : {}),
          },
        }).catch(() => {})
      }
    }

    try {
      await db.insert(whatsappMessages).values({
        companyId,
        leadId,
        phone,
        channel: 'whatsapp',
        direction: 'inbound',
        content,
        messageType,
        mediaUrl,
        sentBy: 'user',
        externalId: externalId ?? null,
      })
    } catch (err) {
      // Segunda camada (índice único parcial): corrida entre duas
      // requisições concorrentes que passaram pelo SELECT acima ao mesmo
      // tempo. Já processado, não é erro fatal.
      if (isUniqueViolation(err)) {
        console.log(`[WhatsApp Webhook] corrida no insert (unique violation), externalId=${externalId}, tratando como já processado`)
        return NextResponse.json({ ok: true, duplicate: true })
      }
      throw err
    }

    // Mensagem real trocada: se for a primeira, marca a abordagem do lead
    await markLeadContacted(leadId)

    const [companyForOptOut] = await db.select({ slug: companies.slug })
      .from(companies).where(eq(companies.id, companyId)).limit(1)

    // Pedido do Gastão em 16/12/2026 (áudio 16478): avisar ele no Telegram
    // toda vez que um lead GENUINAMENTE novo chegar na AutonomIA pelo
    // WhatsApp, mesmo a Nina mandando a abertura automática sozinha.
    //
    // DESLIGADO (21/12/2026, ordem direta do Gastão, Telegram 16873: "vai
    // começar uma mineração nova eu não quero receber leads novos aqui que
    // não seja das campanhas de trafego"): o Lote 1 de mineração cria leads
    // novos de WhatsApp que NÃO são de campanha (`isLeadFromMetaCampaign`
    // dá false pra eles), e cada resposta de lead frio virava um aviso
    // aqui — exatamente o que ele pediu pra parar. Lead de campanha Meta
    // continua avisado, só que pelo cron `vigia_lead_autonomia.py`, nunca
    // por aqui (pedido de 19/12/2026, msg 16836, pra manter só um aviso
    // por lead). Removido o disparo e o import de `notifyGastaoNovoLeadAutonomia`/
    // `isLeadFromMetaCampaign` (lib/telegram-notify.ts) deste arquivo; se um
    // dia ele quiser aviso de lead de campanha também aqui, reimportar e
    // filtrar pelo sentido contrário deste comentário.

    // Meta oficial: legenda de mídia e a descrição de localização/contato/reação não são texto
    // digitado e continuam fora do opt-out por texto, como eram antes de serem gravadas.
    // UazAPI já gravava a legenda como content (imagem/vídeo/figurinha): lá o opt-out por legenda
    // vale como na base, então a guarda só se aplica ao provedor Meta.
    const isTypedText = parsed.provider !== 'meta' || (messageType !== 'unsupported'
      && !isInboundFileType(messageType) && !isInboundInfoType(messageType))
    const textOptOut = isTypedText && (companyForOptOut?.slug === 'isabela-fanini'
      ? isWhatsAppOptOutText(content)
      : isWhatsAppOptOutExactText(content))
    // O mesmo celular pode estar gravado com ou sem o 9: o pedido de parar vale para as duas formas.
    const basePhoneForms = phoneLookupVariants(phone)
    const phoneForms = upsertPhone === phone
      ? basePhoneForms
      : Array.from(new Set([...basePhoneForms, ...phoneLookupVariants(upsertPhone)]))
    const phoneFormsSql = sql.join(phoneForms.map(form => sql`${form}`), sql`, `)
    const automationPhones = upsertPhone === phone ? [phone] : [phone, upsertPhone]
    if (optOutRequested || textOptOut) {
      // Opt-out é persistente por telefone/empresa. A atualização cobre todos
      // os eventos de checkout do mesmo contato e cancela a fila antes de
      // qualquer nova tentativa do cron.
      const matchingLeads = await db.select({ id: recoveryLeads.id })
        .from(recoveryLeads)
        .where(and(
          eq(recoveryLeads.companyId, companyId),
          sql`regexp_replace(${recoveryLeads.phone}, '[^0-9]', '', 'g') IN (${phoneFormsSql})`,
        ))
      const matchingLeadIds = matchingLeads.map(row => row.id)
      await db.execute(sql`
        WITH company_lock AS (
          SELECT id FROM companies WHERE id = ${companyId}::int FOR UPDATE
        )
        UPDATE recovery_leads l SET
          whatsapp_consent_status = 'opted_out',
          whatsapp_consent_at = now(),
          bot_paused = true,
          bot_paused_at = now(),
          bot_paused_by = 'optout_whatsapp',
          bot_control_version = coalesce(l.bot_control_version, 0) + 1,
          updated_at = now()
        FROM company_lock
        WHERE l.company_id = ${companyId}::int
          AND regexp_replace(l.phone, '[^0-9]', '', 'g') IN (${phoneFormsSql})
      `)
      if (matchingLeadIds.length > 0) {
        await db.insert(leadTags).values(matchingLeadIds.map(leadId => ({
          leadId,
          tag: OPT_OUT_TAG,
          createdBy: 'optout_whatsapp',
        }))).onConflictDoNothing()
      }
      // Fatia 11: o opt-out vale para todos os canais. Estende o registro à mesma pessoa em outros canais
      // (mesmo e-mail ou identificador) e grava a tag "Não receber mais" em todo o grupo. Idempotente.
      await applyOptOutForLead({
        companyId,
        leadId,
        source: 'whatsapp',
        actor: 'optout_whatsapp',
        referenceId: externalId ?? null,
        audit: false,
      }).catch(error => console.error('[WhatsApp Webhook] falha ao estender o opt-out aos outros canais', { companyId, leadId, error: error instanceof Error ? error.message : String(error) }))
      await db.execute(sql`
        UPDATE message_jobs
        SET status = 'cancelled',
            error = 'Opt-out de WhatsApp registrado antes do envio',
            processing_started_at = NULL
        WHERE lead_id IN (
          SELECT id FROM recovery_leads
          WHERE company_id = ${companyId}
            AND regexp_replace(phone, '[^0-9]', '', 'g') IN (${phoneFormsSql})
        )
          AND status IN ('pending', 'processing')
      `)
      for (const targetPhone of automationPhones) {
        await stopAutomationEnrollmentsForPhone({ companyId, companySlug: companyForOptOut?.slug, phone: targetPhone, reason: 'opt_out' }).catch(error => console.error('[WhatsApp Webhook] falha ao parar automações no opt-out', { companyId, error: error instanceof Error ? error.message : String(error) }))
      }
      await db.insert(sacAuditEvents).values({
        companyId,
        leadId,
        type: 'whatsapp_opted_out',
        actorType: 'system',
        actorId: 'whatsapp_webhook',
        actorName: 'SAC WhatsApp',
        referenceType: 'whatsapp_message',
        referenceId: externalId ?? null,
        payload: { source: parsed.provider },
      }).catch(error => console.error('[WhatsApp Webhook] falha ao auditar opt-out', { companyId, leadId, error }))
      return NextResponse.json({ ok: true, optedOut: true })
    }

    // UazAPI: documento com legenda era 'text' na base (e ia para esta revisão); agora é 'document', então entra aqui também.
    // Imagem, vídeo e figurinha com legenda já eram 'image'/'video' na base e nunca passaram por esta revisão: seguem iguais.
    const reviewableText = messageType === 'text' || (parsed.provider === 'uazapi' && messageType === 'document')
    if (companyForOptOut?.slug !== 'isabela-fanini'
      && reviewableText
      && isWhatsAppPossibleOptOutText(content)) {
      // Preserva o consentimento. Pausa todos os registros do contato nesta
      // empresa para revisão humana e interrompe a fila ainda pendente.
      await db.update(recoveryLeads).set({
        botPaused: true,
        botPausedAt: new Date(),
        botPausedBy: 'revisao_possivel_optout',
        botControlVersion: sql`coalesce(${recoveryLeads.botControlVersion}, 0) + 1`,
        updatedAt: new Date(),
      }).where(and(eq(recoveryLeads.companyId, companyId), inArray(recoveryLeads.phone, phoneForms)))
      await db.execute(sql`
        UPDATE message_jobs
        SET status = 'cancelled',
            error = 'Possível opt-out de WhatsApp aguardando revisão humana',
            processing_started_at = NULL
        WHERE lead_id IN (
          SELECT id FROM recovery_leads
          WHERE company_id = ${companyId} AND phone IN (${phoneFormsSql})
        )
          AND status = 'pending'
      `)
      for (const targetPhone of automationPhones) {
        await stopAutomationEnrollmentsForPhone({ companyId, companySlug: companyForOptOut?.slug, phone: targetPhone, reason: 'opt_out_revisao' }).catch(error => console.error('[WhatsApp Webhook] falha ao parar automações no possível opt-out', { companyId, error: error instanceof Error ? error.message : String(error) }))
      }
      return NextResponse.json({ ok: true, optOutReview: true })
    }

    // Resposta automática de IA (Fase 1): roda DEPOIS do 200 sair pra Meta,
    // nunca atrasa o webhook. Respeita o handoff humano e o gate de
    // aiSystemPrompt dentro de generateAndSendAiReply. Áudio pausado também
    // entra no handler: nesse caso o fluxo só recupera a transcrição para o
    // humano ler e não envia resposta. Antes, o gate aqui descartava o áudio
    // antes de chegar ao caminho transcribePausedAudio da Nara.
    if (messageType !== 'unsupported'
      && ((!lead.botPaused && lead.whatsappConsentStatus !== 'opted_out') || messageType === 'audio')) {
      after(() =>
        generateAndSendAiReply(leadId).catch((err) => console.error('[AI Reply] erro no after() do webhook WhatsApp:', err)),
      )
    }

    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error('whatsapp webhook error:', err)
    return NextResponse.json({ error: 'Internal error' }, { status: 500 })
  }
}
