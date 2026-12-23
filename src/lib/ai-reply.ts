// Motor de resposta automática da IA (Nina/AutonomIA, Amanda). Chamado pelo
// webhook via `after()`, depois da mensagem inbound já estar gravada e da
// resposta HTTP do webhook já ter saído: nada aqui pode atrasar a Meta.
//
// Mudança de arquitetura (19/09/2026, ordem do Gastão): este SAC NÃO chama
// mais nenhuma API de IA direto. Ele pede o texto pronto pra ponte da Luana
// (`gerarResposta`, em lib/ai/ai-bridge.ts), que fala com o cérebro DE
// VERDADE da Nina/Amanda (o mesmo claude -p / SOUL que já atende em
// produção) e já aplica, do lado dela, as travas de conteúdo (vazamento,
// sinal interno etc. do receiver.py). Evita duplicar aquela lógica aqui.
//
// O que sobra pro SAC é o FLUXO: quando chamar (respeitar botPaused e o
// gate por empresa), pra quem enviar, o rate limit da NOSSA aplicação, e
// executar de verdade a ação de agenda que a ponte apenas detectar
// (`acao_detectada`) — a ponte só gera texto, nunca mexe na agenda sozinha.

import { and, or, isNull, isNotNull, eq, ne, desc, inArray, sql } from 'drizzle-orm'
import { OUTBOUND_EVIDENCE_STATES } from '@/lib/email/brevo-history'
import { db } from '@/lib/db'
import { baseSettingsColumns } from '@/lib/db/meta-leadforms-settings'
import { recoveryLeads, settings, whatsappMessages, companies, metaMessageTemplates, messageJobs, recoverySequences, sequenceMessages, sacAuditEvents } from '@/lib/db/schema'
import { gerarResposta } from '@/lib/ai/ai-bridge'
import { executarAcaoDetectada } from '@/lib/ai/agenda-actions'
import { detectarBotDoOutroLado } from '@/lib/ai/bot-detector'
import { sendOutboundForLead } from '@/lib/outbound-send'
import { getBlockingPauseSwitch, getPauseExemption } from '@/lib/bot-pause'
import { AUTONOMIA_OPENING_PAUSE_REASON, createAiReplyHandler, type AiReplyDependencies } from '@/lib/ai/ai-reply-flow'
import type { FunilCursosState } from '@/lib/funnels/funil-cursos'
import { isConfiguredIsabelaFlow } from '@/lib/recovery-sequence-policy'
import { extractAudioMediaId } from '@/lib/whatsapp/audio-media'

const NARA_COMPANY_ID = 498

async function scheduleIsabelaPortalTemplate(lead: typeof recoveryLeads.$inferSelect, state: FunilCursosState): Promise<void> {
  const auditBlock = async (reason: string) => {
    await db.insert(sacAuditEvents).values({
      companyId: lead.companyId,
      leadId: lead.id,
      type: 'isabela_portal_template_blocked',
      actorType: 'system',
      actorId: 'isabela_portal_sequence',
      actorName: 'SAC Isabela',
      referenceType: 'lead',
      referenceId: String(lead.id),
      payload: { reason, stage: state.stage },
    }).catch(() => {})
  }

  // Só o opt-out bloqueia (ordem do Gastão, 04/12/2026: sem exigência de aceite).
  if (lead.whatsappConsentStatus === 'opted_out') {
    await auditBlock('contato_pediu_para_nao_receber')
    return
  }

  const [config] = await db.select({ whatsappProvider: settings.whatsappProvider, metaPhoneNumberId: settings.metaPhoneNumberId })
    .from(settings)
    .where(eq(settings.companyId, lead.companyId))
    .limit(1)
  if ((config?.whatsappProvider ?? 'meta') !== 'meta' || !config?.metaPhoneNumberId) {
    await auditBlock('provedor_meta_nao_configurado')
    return
  }

  const [company] = await db.select({ slug: companies.slug }).from(companies).where(eq(companies.id, lead.companyId)).limit(1)
  if (company?.slug !== 'isabela-fanini') {
    await auditBlock('empresa_nao_e_isabela_fanini')
    return
  }

  const [sequence] = await db.select().from(recoverySequences).where(and(
    eq(recoverySequences.companyId, lead.companyId),
    eq(recoverySequences.eventType, 'portal_apos_desafio'),
    eq(recoverySequences.isActive, true),
  )).limit(1)
  if (!sequence) {
    await auditBlock('sequencia_portal_nao_configurada')
    return
  }

  const [message] = await db.select().from(sequenceMessages).where(and(
    eq(sequenceMessages.sequenceId, sequence.id),
    eq(sequenceMessages.isActive, true),
    eq(sequenceMessages.templateName, 'convite_portal_apos_desafio'),
  )).limit(1)
  if (!message) {
    await auditBlock('template_portal_nao_configurado')
    return
  }

  const [template] = await db.select({ name: metaMessageTemplates.name, language: metaMessageTemplates.language, status: metaMessageTemplates.status, category: metaMessageTemplates.category })
    .from(metaMessageTemplates)
    .where(and(
      eq(metaMessageTemplates.companyId, lead.companyId),
      eq(metaMessageTemplates.name, 'convite_portal_apos_desafio'),
      eq(metaMessageTemplates.language, 'pt_BR'),
    )).limit(1)
  if (!template || template.status !== 'APPROVED' || template.category !== 'MARKETING') {
    await auditBlock('template_portal_nao_aprovado_marketing')
    return
  }
  if (!isConfiguredIsabelaFlow([message], 'portal_apos_desafio', new Map([[template.name, template]]))) {
    await auditBlock('template_portal_fora_do_catalogo_explicito')
    return
  }

  const idempotencyKey = `isabela_portal:${lead.companyId}:${lead.id}`
  const [job] = await db.insert(messageJobs).values({
    leadId: lead.id,
    messageId: message.id,
    scheduledFor: new Date(),
    status: 'pending',
    checkBeforeSend: false,
    messageOrder: message.order,
    jobType: 'isabela_portal_after_challenge',
    idempotencyKey,
  }).onConflictDoNothing({ target: messageJobs.idempotencyKey }).returning({ id: messageJobs.id })

  try {
    await db.insert(sacAuditEvents).values({
      companyId: lead.companyId,
      leadId: lead.id,
      type: job ? 'isabela_portal_template_scheduled' : 'isabela_portal_template_duplicate',
      actorType: 'system',
      actorId: 'isabela_portal_sequence',
      actorName: 'SAC Isabela',
      referenceType: 'message_job',
      referenceId: job ? String(job.id) : idempotencyKey,
      payload: { templateName: 'convite_portal_apos_desafio', stage: state.stage, consent: true },
    })
  } catch (error) {
    if (job) {
      await db.update(messageJobs).set({
        status: 'cancelled',
        error: 'Auditoria do convite do Portal da Isabela não foi registrada',
      }).where(eq(messageJobs.id, job.id))
    }
    console.error('[isabela-portal] auditoria indisponível; job cancelado', { leadId: lead.id, error })
  }
}

const productionDependencies: AiReplyDependencies = {
  async acquireLock(leadId) {
    const result = await db.execute<{ id: number }>(sql`
      UPDATE recovery_leads SET ai_reply_lock_at = now()
      WHERE id = ${leadId}
        AND (ai_reply_lock_at IS NULL OR ai_reply_lock_at < now() - interval '3 minutes')
      RETURNING id
    `)
    return result.rows.length > 0
  },
  async releaseLock(leadId) {
    await db.execute(sql`UPDATE recovery_leads SET ai_reply_lock_at = NULL WHERE id = ${leadId}`)
      .catch(() => console.warn('[AI Reply] lock será liberado por expiração', { leadId }))
  },
  async readLead(id) {
    const [lead] = await db.select().from(recoveryLeads).where(eq(recoveryLeads.id, id)).limit(1)
    return lead
  },
  async isCompanyPaused(companyId, channel) {
    return (await getBlockingPauseSwitch(companyId, channel)) !== null
  },
  async readPauseExemption(lead) {
    return getPauseExemption({ companyId: lead.companyId, leadId: lead.id, channel: lead.channel ?? null })
  },
  async readConfig(companyId) {
    const [config] = await db.select(baseSettingsColumns).from(settings).where(eq(settings.companyId, companyId)).limit(1)
    if (!config) return undefined
    // O contrato atual do fluxo recebe Settings completo. A IA só usa campos legados.
    return { ...config, metaLeadsEnabled: false, metaLeadsPageId: null, metaLeadsPageAccessToken: null }
  },
  async readCompany(id) {
    const [company] = await db.select().from(companies).where(eq(companies.id, id)).limit(1)
    return company
  },
  async readHistory(companyId, leadId) {
    return db.select({ id: whatsappMessages.id, direction: whatsappMessages.direction, content: whatsappMessages.content, messageType: whatsappMessages.messageType, mediaUrl: whatsappMessages.mediaUrl, createdAt: whatsappMessages.createdAt, sendState: whatsappMessages.sendState, externalId: whatsappMessages.externalId, reasoning: whatsappMessages.reasoning, channel: whatsappMessages.channel })
      .from(whatsappMessages).where(and(eq(whatsappMessages.companyId, companyId), eq(whatsappMessages.leadId, leadId), or(
        eq(whatsappMessages.direction, 'inbound'),
        and(eq(whatsappMessages.direction, 'outbound'), or(inArray(whatsappMessages.sendState, [...OUTBOUND_EVIDENCE_STATES]), and(isNull(whatsappMessages.sendState), isNotNull(whatsappMessages.externalId)))),
      )))
      .orderBy(desc(whatsappMessages.createdAt), desc(whatsappMessages.id)).limit(21)
  },
  async readIntent(companyId, requestId) {
    const [intent] = await db.select().from(whatsappMessages)
      .where(and(eq(whatsappMessages.companyId, companyId), eq(whatsappMessages.clientRequestId, requestId))).limit(1)
    return intent
  },
  async hasOtherConversationMessage(companyId, leadId, currentMessageId) {
    const [other] = await db.select({ id: whatsappMessages.id }).from(whatsappMessages).where(and(
      eq(whatsappMessages.companyId, companyId),
      eq(whatsappMessages.leadId, leadId),
      ne(whatsappMessages.id, currentMessageId),
    )).limit(1)
    return Boolean(other)
  },
  async transcribePausedAudio(lead) {
    // This recovery path is deliberately tenant-scoped. A human handoff stays
    // authoritative: only the audio transcript is recovered, never a reply,
    // action, pause change, or outbound intent.
    if (lead.companyId !== NARA_COMPANY_ID) return
    const [config] = await db.select({ aiAgentKey: settings.aiAgentKey, metaPhoneNumberId: settings.metaPhoneNumberId })
      .from(settings).where(eq(settings.companyId, lead.companyId)).limit(1)
    if (config?.aiAgentKey !== 'amanda') return
    const [current] = await db.select({ id: whatsappMessages.id, content: whatsappMessages.content, messageType: whatsappMessages.messageType, mediaUrl: whatsappMessages.mediaUrl })
      .from(whatsappMessages).where(and(
        eq(whatsappMessages.companyId, lead.companyId),
        eq(whatsappMessages.leadId, lead.id),
        eq(whatsappMessages.direction, 'inbound'),
      )).orderBy(desc(whatsappMessages.createdAt), desc(whatsappMessages.id)).limit(1)
    if (!current || current.messageType !== 'audio' || current.content?.trim()) return
    const audioMediaId = extractAudioMediaId(current.mediaUrl)
    if (!audioMediaId) return
    const generated = await gerarResposta({
      bot: 'amanda', mensagem: '[áudio recebido]', historico: [],
      waId: lead.phone, audioMediaId,
      phoneNumberId: config.metaPhoneNumberId || undefined,
      transcribeOnly: true,
    })
    if (generated.ok && generated.resposta.transcricao?.trim()) {
      await db.update(whatsappMessages).set({ content: generated.resposta.transcricao.trim().slice(0, 4000) }).where(and(
        eq(whatsappMessages.companyId, lead.companyId), eq(whatsappMessages.id, current.id),
        eq(whatsappMessages.direction, 'inbound'), eq(whatsappMessages.messageType, 'audio'),
        sql`coalesce(btrim(${whatsappMessages.content}), '') = ''`,
      ))
    }
  },
  async persistInboundAudioTranscription(companyId, messageId, transcription) {
    await db.update(whatsappMessages).set({ content: transcription }).where(and(
      eq(whatsappMessages.companyId, companyId),
      eq(whatsappMessages.id, messageId),
      eq(whatsappMessages.direction, 'inbound'),
      eq(whatsappMessages.messageType, 'audio'),
      sql`coalesce(btrim(${whatsappMessages.content}), '') = ''`,
    ))
  },
  async persistSchedule(lead, state) {
    await db.update(recoveryLeads).set({ aiScheduleState: state })
      .where(and(eq(recoveryLeads.id, lead.id), eq(recoveryLeads.companyId, lead.companyId)))
  },
  schedulePortalTemplate: scheduleIsabelaPortalTemplate,
  async pauseIfUnchanged(lead, version, reason) {
    const [paused] = await db.update(recoveryLeads).set({
      botPaused: true, botPausedAt: new Date(), botPausedBy: reason,
      botPausedAll: false,
      botPausedChannel: lead.channel === 'email' || lead.channel === 'instagram' ? lead.channel : null,
      botControlVersion: sql`coalesce(${recoveryLeads.botControlVersion}, 0) + 1`,
    }).where(and(
      eq(recoveryLeads.id, lead.id), eq(recoveryLeads.companyId, lead.companyId),
      sql`coalesce(${recoveryLeads.botControlVersion}, 0) = ${version}`,
      sql`(coalesce(${recoveryLeads.botPaused}, false) = false OR ${recoveryLeads.botPausedAll} = true OR ${recoveryLeads.botPausedBy} LIKE 'auto (%' OR ${recoveryLeads.botPausedBy} = ${AUTONOMIA_OPENING_PAUSE_REASON})`,
    )).returning()
    return paused
  },
  generate: gerarResposta,
  executeAction: executarAcaoDetectada,
  detectBot: detectarBotDoOutroLado,
  send: sendOutboundForLead,
  async audit({ leadId, companyId, type, referenceId, payload }) {
    await db.insert(sacAuditEvents).values({
      companyId,
      leadId,
      type,
      actorType: 'bot',
      actorId: 'sac-ai',
      actorName: 'SAC IA',
      referenceType: 'whatsapp_message',
      referenceId: referenceId ?? null,
      payload: payload ?? null,
    })
  },
}

/** Overrides inject real dependency boundaries in tests; production uses its existing bridge. */
export async function generateAndSendAiReply(leadId: number, overrides: Partial<AiReplyDependencies> = {}): Promise<void> {
  return createAiReplyHandler({ ...productionDependencies, ...overrides })(leadId)
}
