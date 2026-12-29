import { db } from '@/lib/db'
import {
  instagramCommentAutomations,
  instagramCommentLogs,
  sacAuditEvents,
  recoveryLeads,
  settings,
  whatsappMessages,
  leadTags,
} from '@/lib/db/schema'
import {
  sendInstagramPrivateReply,
  sendInstagramMessage,
  replyInstagramCommentPublic,
  hideInstagramComment,
  checkInstagramUserFollowsBusiness,
  getInstagramCommentCreatedAt,
} from '@/lib/instagram'
import { generateAndSendAiReply } from '@/lib/ai-reply'
import { getInheritedPauseFields } from '@/lib/bot-pause'
import { isFollowCheckGatePause, isIndividualLeadPause } from '@/lib/message-job-class'
import { eq, and, gte, sql } from 'drizzle-orm'
import { matchesCommentKeywords } from '@/lib/instagram-comment-keywords'
import { normalizeTag, PESSOA_TAG } from '@/lib/lead-tags'
import { isPersonOptedOut } from '@/lib/person-send-guard'
import { isUniqueViolation } from '@/lib/webhook-dedup'
import {
  instagramAutomationActivationBoundary,
  isInstagramAutomationEventAfterActivation,
} from '@/lib/instagram-automation-activation'
import {
  INSTAGRAM_COMMENT_DM_TEMPLATE_ID,
  INSTAGRAM_COMMENT_DM_TEMPLATE_KEYWORD,
  INSTAGRAM_COMMENT_DM_TEMPLATE_URL,
  renderInstagramCommentDmTemplate,
} from '@/lib/instagram-comment-dm-template'

export interface CommentEventData {
  companyId: number
  commentId: string
  commenterId: string
  commenterUsername?: string
  mediaId: string
  commentText: string
  source?: 'instagram_webhook' | 'unknown'
  commentCreatedAt?: Date | string | number
}

export interface DirectKeywordEventData {
  companyId: number
  messageId: string
  senderId: string
  text: string
  messageCreatedAt?: Date | string | number
  isStoryReply?: boolean
}

async function auditPreparedTemplate(
  companyId: number,
  type: string,
  referenceId: string,
  payload: Record<string, unknown>,
) {
  try {
    await db.insert(sacAuditEvents).values({
      companyId,
      actorType: 'system',
      actorId: 'instagram-comment-automation',
      type,
      referenceType: 'instagram_comment_dm_template',
      referenceId,
      payload,
    })
  } catch (error) {
    console.error('[Comment-to-DM Audit Error]:', error)
  }
}

function parseCommentCreatedAt(value: Date | string | number | undefined): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'number') {
    const date = new Date(value < 10_000_000_000 ? value * 1000 : value)
    return Number.isNaN(date.getTime()) ? null : date
  }
  if (typeof value === 'string' && value.trim()) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date
  }
  return null
}

function isWithinMetaPrivateReplyWindow(createdAt: Date, windowHours: number): boolean {
  const ageMs = Date.now() - createdAt.getTime()
  return ageMs >= 0 && ageMs <= windowHours * 60 * 60 * 1000
}

/**
 * Verifica se a hora atual (Horário de Brasília) está dentro da janela configurada
 */
function isWithinActiveHours(startTime?: string | null, endTime?: string | null): boolean {
  if (!startTime || !endTime) return true

  try {
    const now = new Date()
    // Horário de Brasília (UTC-3)
    const formatter = new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    const currentTimeStr = formatter.format(now) // "HH:MM"

    if (startTime <= endTime) {
      return currentTimeStr >= startTime && currentTimeStr <= endTime
    } else {
      // Janela que cruza meia-noite (ex: 22:00 até 06:00)
      return currentTimeStr >= startTime || currentTimeStr <= endTime
    }
  } catch (err) {
    console.error('[Comment Processor] Erro ao validar horário:', err)
    return true
  }
}

/**
 * Verifica se o comentário corresponde às palavras-chave da regra
 */
/**
 * Textos do gate de seguidor (24/09/2026). Não são configuráveis por
 * automação de propósito (o pedido foi só o flag liga/desliga, ver
 * comentário em schema.ts): manter fixo evita mais um campo de texto pra
 * validar/testar sem necessidade real hoje.
 */
function buildFollowCheckDenied(username?: string | null): string {
  const handle = username ? `@${username}` : 'a nossa conta'
  return `Ainda não te encontrei seguindo ${handle}. Segue lá e me responde de novo (um "pronto" já serve) que eu libero o conteúdo certinho pra você!`
}

async function auditFollowCheck(
  companyId: number,
  commentId: string,
  payload: Record<string, unknown>,
) {
  try {
    await db.insert(sacAuditEvents).values({
      companyId,
      actorType: 'system',
      actorId: 'instagram-follow-check',
      type: 'instagram_comment_follow_check',
      referenceType: 'instagram_comment',
      referenceId: commentId,
      payload,
    })
  } catch (error) {
    console.error('[Instagram Follow Check Audit Error]:', error)
  }
}

/**
 * Mudança de regra ordenada pelo Gastão em 16/11/2026: comentário é automação
 * determinística em todas as empresas. Nenhuma pausa ou tag pessoa participa
 * da decisão. O campo de origem é lido apenas para preservar opt-out/anti-loop.
 */
async function commentSafetyBlock(companyId: number, commenterId: string): Promise<'optout' | 'anti_loop' | null> {
  const [lead] = await db.select({ reason: recoveryLeads.botPausedBy })
    .from(recoveryLeads)
    .where(and(eq(recoveryLeads.companyId, companyId), eq(recoveryLeads.phone, `ig_${commenterId}`)))
    .limit(1)
  const reason = (lead?.reason ?? '').trim().toLowerCase()
  if (/opt[-_]?out/.test(reason)) return 'optout'
  // Fatia 11: a pessoa que pediu para parar em qualquer canal (consentimento, pausa de opt-out ou tag) não recebe resposta de comentário.
  // Falha do banco na conferência barra o envio (fecha, nunca deixa sair no escuro).
  if (await isPersonOptedOut({ companyId, phone: `ig_${commenterId}` }).catch(() => true)) return 'optout'
  if (reason.startsWith('anti-loop')) return 'anti_loop'
  const [config] = await db.select({ accountId: settings.instagramAccountId })
    .from(settings).where(eq(settings.companyId, companyId)).limit(1)
  if (config?.accountId?.trim() === commenterId.trim()) return 'anti_loop'
  return null
}

/**
 * Travas do Direct por palavra-chave e do gate de seguidor (ordem do dono em 10/12/2026: o "Pausar tudo" é só do bot de IA,
 * nenhuma outra função do SAC lê a chave company_pause_switches). Estas respostas são regras determinísticas, não IA.
 * Por isso a chave da empresa/canal e a pausa que ela marca no lead (bot_paused_all, canal, 'auto (...)') NÃO participam.
 * Continuam bloqueando só as travas que não são a chave: opt-out e anti-loop (mesma checagem do comentário), tag "pessoa" e
 * pausa individual de atendente (humano assumiu a conversa). Lança em erro de banco: quem chama decide (fail-closed).
 * Devolve o motivo do bloqueio ou null.
 * `forGate`: no gate de seguidor a pausa gravada pela própria IA ('IA (...)', 'anti-loop') também trava, como em origin/main
 * (isFollowCheckGatePause). O Direct por palavra-chave chama sem `forGate` e segue só com a pausa individual.
 */
async function resolveDirectBlock(
  companyId: number,
  senderId: string,
  options: { forGate?: boolean } = {},
): Promise<'optout' | 'anti_loop' | 'tag_pessoa' | 'pausa_individual' | null> {
  const safety = await commentSafetyBlock(companyId, senderId)
  if (safety) return safety
  const [lead] = await db
    .select({
      id: recoveryLeads.id,
      botPaused: recoveryLeads.botPaused,
      botPausedBy: recoveryLeads.botPausedBy,
      botPausedAll: recoveryLeads.botPausedAll,
      botPausedChannel: recoveryLeads.botPausedChannel,
    })
    .from(recoveryLeads)
    .where(and(eq(recoveryLeads.companyId, companyId), eq(recoveryLeads.phone, `ig_${senderId}`)))
    .limit(1)
  if (!lead) return null
  const [pessoaTag] = await db
    .select({ id: leadTags.id })
    .from(leadTags)
    .where(and(eq(leadTags.leadId, lead.id), eq(leadTags.tag, PESSOA_TAG)))
    .limit(1)
  if (pessoaTag) return 'tag_pessoa'
  if (options.forGate ? isFollowCheckGatePause(lead) : isIndividualLeadPause(lead)) return 'pausa_individual'
  return null
}

/**
 * Reaproveita o log 'ignorado_pausa' (e só ele) de (automação, pessoa, mídia)
 * como claim do comentário novo, em qualquer empresa.
 * UPDATE condicionado ao status = atômico.
 * Violação do índice por comment_id (corrida) vira "já reivindicado".
 */
async function reuseIgnoredPauseClaim(input: {
  companyId: number
  automationId: number
  commentId: string
  commenterId: string
  commenterUsername?: string
  mediaId: string
  commentText: string
  matchedKeyword?: string
  dedupeScope?: 'both'
}): Promise<{ id: number } | null> {
  try {
    const [row] = await db
      .update(instagramCommentLogs)
      .set({
        commentId: input.commentId,
        commenterUsername: input.commenterUsername,
        mediaId: input.mediaId,
        commentText: input.commentText,
        matchedKeyword: input.matchedKeyword,
        dedupeScope: input.dedupeScope ?? null,
        status: 'processing',
        errorMessage: null,
        sentAt: null,
        createdAt: new Date(),
      })
      .where(and(
        eq(instagramCommentLogs.companyId, input.companyId),
        eq(instagramCommentLogs.automationId, input.automationId),
        eq(instagramCommentLogs.commenterId, input.commenterId),
        ...(input.dedupeScope === 'both'
          ? [eq(instagramCommentLogs.dedupeScope, 'both')]
          : [eq(instagramCommentLogs.mediaId, input.mediaId)]),
        eq(instagramCommentLogs.status, 'ignorado_pausa'),
      ))
      .returning({ id: instagramCommentLogs.id })
    return row ?? null
  } catch (err) {
    if (isUniqueViolation(err)) return null
    throw err
  }
}

/**
 * Processador central de comentários do Instagram para acionamento de DM automática
 */
export async function processInstagramComment(event: CommentEventData) {
  const { companyId, commentId, commenterId, commenterUsername, mediaId, commentText } = event

  if (!commentId || !commenterId || !companyId) {
    return { status: 'skipped', reason: 'dados_incompletos' }
  }

  // 1. Idempotência por commentId (Meta pode reenviar o mesmo webhook)
  const [existingComment] = await db
    .select({ id: instagramCommentLogs.id })
    .from(instagramCommentLogs)
    .where(
      and(
        eq(instagramCommentLogs.companyId, companyId),
        eq(instagramCommentLogs.commentId, commentId)
      )
    )
    .limit(1)

  if (existingComment) {
    return { status: 'skipped', reason: 'comment_already_processed' }
  }

  // 2. Verificação de Rate Limit (Máximo 750 DMs por hora pela Meta Graph API)
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000)
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(instagramCommentLogs)
    .where(
      and(
        eq(instagramCommentLogs.companyId, companyId),
        eq(instagramCommentLogs.status, 'sent'),
        gte(instagramCommentLogs.sentAt, oneHourAgo)
      )
    )

  if (count >= 750) {
    console.warn(`[Comment-to-DM Rate Limit Exceeded] Empresa ${companyId}: ${count} DMs na última hora`)
    await db.insert(instagramCommentLogs).values({
      companyId,
      commentId,
      commenterId,
      commenterUsername,
      mediaId,
      commentText,
      status: 'rate_limited',
      errorMessage: 'Limite de 750 DMs/hora atingido para a conta.',
    }).onConflictDoNothing()
    return { status: 'rate_limited' }
  }

  // 3. Busca regras ativas da empresa
  const automations = await db
    .select()
    .from(instagramCommentAutomations)
    .where(
      and(
        eq(instagramCommentAutomations.companyId, companyId),
        eq(instagramCommentAutomations.isActive, true)
      )
    )

  if (automations.length === 0) {
    return { status: 'skipped', reason: 'no_active_automations' }
  }

  // Filtra regras que se aplicam a este post (ou a qualquer post se mediaId for null/vazio)
  let applicableAutomations = automations.filter(rule => {
    if (rule.triggerType !== 'comment' && rule.triggerType !== 'both') return false
    if (!rule.mediaId) return true // regra global para todos os posts
    return rule.mediaId === mediaId
  })
  applicableAutomations.sort((left, right) => {
    const leftIsGlobal = !left.mediaId
    const rightIsGlobal = !right.mediaId
    if (leftIsGlobal !== rightIsGlobal) return leftIsGlobal ? 1 : -1
    return left.id - right.id
  })

  if (applicableAutomations.length === 0) {
    return { status: 'skipped', reason: 'no_matching_post_rule' }
  }

  // Quando há uma regra aprovada do template 021126 aplicável ao post, Luana
  // fica reservada a ela. Sem essa regra, o gatilho segue o casamento comum
  // das regras globais e do post, na ordem já definida acima.
  const isLuanaTrigger = matchesCommentKeywords(
    commentText,
    INSTAGRAM_COMMENT_DM_TEMPLATE_KEYWORD,
    'contains',
  ).matched
  if (isLuanaTrigger) {
    const preparedRules = applicableAutomations.filter(rule => rule.templateId === INSTAGRAM_COMMENT_DM_TEMPLATE_ID)
    if (preparedRules.length > 0) applicableAutomations = preparedRules
  }

  // 4. Encontra a primeira regra que casa com o horário e as palavras-chave
  let matchedRule: typeof automations[0] | null = null
  let matchedKeywordFound: string | undefined

  for (const rule of applicableAutomations) {
    // Checa janela de horários
    if (!isWithinActiveHours(rule.activeHoursStart, rule.activeHoursEnd)) {
      continue
    }

    const { matched, matchedKeyword } = matchesCommentKeywords(commentText, rule.keywords, rule.matchType)
    if (matched) {
      matchedRule = rule
      matchedKeywordFound = matchedKeyword
      break
    }
  }

  if (!matchedRule) {
    // Antes não deixava rastro nenhum: um comentário que nunca casou com
    // palavra nenhuma era indistinguível, depois do fato, de um bloqueio por
    // opt-out/anti-loop ou de qualquer outra causa (caso real: comentário
    // "141226" no Reel #369, sem nenhuma linha em instagram_comment_logs).
    await db.insert(instagramCommentLogs).values({
      companyId,
      commentId,
      commenterId,
      commenterUsername,
      mediaId,
      commentText,
      status: 'skipped',
      errorMessage: 'no_keyword_matched',
    }).onConflictDoNothing()
    return { status: 'skipped', reason: 'no_keyword_matched' }
  }
  const dedupeScope = matchedRule.triggerType === 'both' ? 'both' as const : undefined

  // Meta can redeliver a webhook long after it was received. The event must
  // be newer than this rule's activation, and an unknown timestamp is not
  // safe to treat as current. Resolve the timestamp once and reuse it below
  // for the template's separate Meta messaging-window check.
  let commentCreatedAt = parseCommentCreatedAt(event.commentCreatedAt)
  if (!commentCreatedAt) {
    try {
      const timestamp = await getInstagramCommentCreatedAt({ commentId, companyId })
      if (timestamp.ok) commentCreatedAt = timestamp.createdAt ?? null
    } catch (error) {
      console.error(`[Comment-to-DM Timestamp Error] Empresa ${companyId}, comment ${commentId}:`, error)
    }
  }
  const activationBoundary = instagramAutomationActivationBoundary(matchedRule)
  if (!isInstagramAutomationEventAfterActivation(commentCreatedAt, activationBoundary)) {
    await db.insert(instagramCommentLogs).values({
      companyId,
      commentId,
      commenterId,
      commenterUsername,
      mediaId,
      commentText,
      matchedKeyword: matchedKeywordFound,
      dedupeScope,
      status: 'skipped',
      errorMessage: 'timestamp_ausente_ou_anterior_a_ativacao',
    }).onConflictDoNothing()
    return { status: 'skipped', reason: 'event_before_automation_activation' }
  }

  // Opt-out e anti-loop continuam bloqueando, independentemente da pausa.
  try {
    const block = await commentSafetyBlock(companyId, commenterId)
    if (block) {
      await db.insert(instagramCommentLogs).values({
        companyId,
        automationId: matchedRule.id,
        commentId,
        commenterId,
        commenterUsername,
        mediaId,
        commentText,
        matchedKeyword: matchedKeywordFound,
        dedupeScope,
        status: 'blocked',
        errorMessage: block,
      }).onConflictDoNothing()
      return { status: 'blocked', reason: block }
    }
  } catch (err) {
    console.error('[Comment-to-DM Safety Check Error]:', err)
    await db.insert(instagramCommentLogs).values({
      companyId,
      automationId: matchedRule.id,
      commentId,
      commenterId,
      commenterUsername,
      mediaId,
      commentText,
      matchedKeyword: matchedKeywordFound,
      dedupeScope,
      status: 'blocked',
      errorMessage: 'safety_check_failed',
    }).onConflictDoNothing()
    return { status: 'blocked', reason: 'safety_check_failed' }
  }

  const isPreparedTemplate = matchedRule.templateId === INSTAGRAM_COMMENT_DM_TEMPLATE_ID
  if (isPreparedTemplate) {
    const invalidRegistration =
      event.source !== 'instagram_webhook' ||
      !matchedRule.consentRequired ||
      matchedRule.apiOrigin !== 'instagram_graph' ||
      matchedRule.publicReply !== null ||
      matchedRule.hideCommentAfterReply ||
      matchedRule.dmMessage !== renderInstagramCommentDmTemplate({ url: INSTAGRAM_COMMENT_DM_TEMPLATE_URL }) ||
      matchedRule.templateVariables?.url !== INSTAGRAM_COMMENT_DM_TEMPLATE_URL

    if (invalidRegistration) {
      await auditPreparedTemplate(companyId, 'instagram_comment_dm_blocked', commentId, {
        templateId: INSTAGRAM_COMMENT_DM_TEMPLATE_ID,
        reason: 'registro_invalido_ou_evento_sem_consentimento_oficial',
        apiOrigin: matchedRule.apiOrigin,
      })
      return { status: 'blocked', reason: 'template_registration_or_consent_invalid' }
    }

    if (!commentCreatedAt || !isWithinMetaPrivateReplyWindow(commentCreatedAt, matchedRule.metaWindowHours || 168)) {
      await auditPreparedTemplate(companyId, 'instagram_comment_dm_blocked', commentId, {
        templateId: INSTAGRAM_COMMENT_DM_TEMPLATE_ID,
        reason: 'fora_da_janela_meta_ou_timestamp_indisponivel',
        windowHours: matchedRule.metaWindowHours || 168,
      })
      return { status: 'blocked', reason: 'meta_private_reply_window' }
    }
  }

  // O comentário já é a interação oficial recebida pelo Instagram. Consulta
  // a própria Instagram User Profile API imediatamente; nunca transforma a
  // verificação em uma pergunta de confirmação para o cliente.
  let followCheckFollows: boolean | null = null
  if (matchedRule.requireFollowCheck) {
    const followCheck = await checkInstagramUserFollowsBusiness({
      igsid: commenterId,
      companyId,
    })

    if (!followCheck.ok) {
      await auditFollowCheck(companyId, commentId, {
        decision: 'blocked',
        reason: 'instagram_follow_api_error',
        apiOrigin: 'instagram_graph',
        error: followCheck.error ?? 'erro_sem_detalhe',
      })
      console.error(`[Comment-to-DM Follow Check Error] Empresa ${companyId}, comment ${commentId}:`, followCheck.error)
      return { status: 'blocked', reason: 'follow_check_api_error', error: followCheck.error }
    }

    followCheckFollows = followCheck.follows === true
    await auditFollowCheck(companyId, commentId, {
      decision: followCheckFollows ? 'follows' : 'does_not_follow',
      apiOrigin: 'instagram_graph',
    })
  }

  // 5. Deduplicação por Usuário + Post + Regra. Para "ambos", comentário e
  // Direct são uma só promessa: a pessoa recebe a DM uma vez, independente da
  // ordem ou do post em que usou a palavra.
  if (mediaId) {
    const [alreadySentToUser] = await db
      .select({ id: instagramCommentLogs.id })
      .from(instagramCommentLogs)
      .where(
        and(
          eq(instagramCommentLogs.automationId, matchedRule.id),
          eq(instagramCommentLogs.commenterId, commenterId),
          ...(matchedRule.triggerType === 'both' ? [] : [eq(instagramCommentLogs.mediaId, mediaId)]),
          eq(instagramCommentLogs.status, 'sent')
        )
      )
      .limit(1)

    if (alreadySentToUser) {
      await db.insert(instagramCommentLogs).values({
        companyId,
        automationId: matchedRule.id,
        commentId,
        commenterId,
        commenterUsername,
        mediaId,
        commentText,
        matchedKeyword: matchedKeywordFound,
        status: 'skipped',
        errorMessage: 'Usuário já recebeu DM para este mesmo post.',
      }).onConflictDoNothing()
      return { status: 'skipped', reason: 'already_sent_for_this_media' }
    }
  }

  // A claim is written before the external call. The unique comment index
  // makes concurrent Meta webhook deliveries idempotent and prevents two DMs
  // from leaving the process at the same time.
  let [claim] = await db.insert(instagramCommentLogs).values({
    companyId,
    automationId: matchedRule.id,
    commentId,
    commenterId,
    commenterUsername,
    mediaId,
    commentText,
    matchedKeyword: matchedKeywordFound,
    dedupeScope,
    status: 'processing',
  }).onConflictDoNothing().returning({ id: instagramCommentLogs.id })
  if (!claim) {
    if (dedupeScope) {
      ;[claim] = await db.update(instagramCommentLogs).set({
        commentId, commenterUsername, mediaId, commentText, matchedKeyword: matchedKeywordFound,
        status: 'processing', errorMessage: null, sentAt: null, createdAt: new Date(),
      }).where(and(
        eq(instagramCommentLogs.automationId, matchedRule.id),
        eq(instagramCommentLogs.commenterId, commenterId),
        eq(instagramCommentLogs.dedupeScope, dedupeScope),
        eq(instagramCommentLogs.status, 'failed'),
      )).returning({ id: instagramCommentLogs.id })
    }
  }
  if (!claim) {
    // Índice único (automação, pessoa, mídia): o log 'ignorado_pausa' de um
    // comentário ANTERIOR da mesma pessoa no mesmo post ocupa a vaga e barrava
    // para sempre o comentário novo. Em todas as empresas, só quando o status
    // existente é 'ignorado_pausa' (nunca
    // enviado/falha/processando) a linha é reaproveitada, com UPDATE atômico
    // condicionado ao status: entregas concorrentes disputam e só uma vence.
    const reused = await reuseIgnoredPauseClaim({
      companyId, automationId: matchedRule.id, commentId, commenterId, commenterUsername, mediaId, commentText,
      matchedKeyword: matchedKeywordFound,
      dedupeScope,
    })
    if (!reused) return { status: 'skipped', reason: 'comment_claim_already_exists' }
    claim = reused
  }

  // 6. Disparo da Resposta Privada (Private Reply) via Graph API.
  // A verificação de seguidor já aconteceu acima, no próprio comentário.
  // Não seguimos a alegação do cliente: o conteúdo final só sai quando a
  // Instagram User Profile API confirmou is_user_follow_business=true.
  let sentText = matchedRule.dmMessage
  const followCheckRequiresAnotherInteraction =
    matchedRule.requireFollowCheck && followCheckFollows === false
  if (followCheckRequiresAnotherInteraction) {
    const [config] = await db
      .select({ instagramUsername: settings.instagramUsername })
      .from(settings)
      .where(eq(settings.companyId, companyId))
      .limit(1)
    sentText = buildFollowCheckDenied(config?.instagramUsername)
  }

  // Reconfere apenas opt-out/anti-loop após a consulta externa de seguidor.
  // Uma pausa ligada durante a consulta não interfere na automação da regra.
  let safetyBlock: string | null = 'safety_check_failed'
  try {
    safetyBlock = await commentSafetyBlock(companyId, commenterId)
  } catch (err) {
    console.error('[Comment-to-DM Safety Recheck Error]:', err)
  }
  if (safetyBlock) {
    await db.update(instagramCommentLogs).set({ status: 'blocked', errorMessage: safetyBlock })
      .where(eq(instagramCommentLogs.id, claim.id))
    return { status: 'blocked', reason: safetyBlock }
  }

  const dmResult = await sendInstagramPrivateReply({
    commentId,
    text: sentText,
    companyId,
  })

  if (!dmResult.ok) {
    console.error(`[Comment-to-DM Error] Empresa ${companyId}, comment ${commentId}:`, dmResult.error)
    await db.update(instagramCommentLogs).set({ status: 'failed', errorMessage: dmResult.error }).where(eq(instagramCommentLogs.id, claim.id))
    if (isPreparedTemplate) {
      await auditPreparedTemplate(companyId, 'instagram_comment_dm_failed', commentId, {
        templateId: INSTAGRAM_COMMENT_DM_TEMPLATE_ID,
        mediaId,
        error: dmResult.error ?? 'erro_sem_detalhe',
      })
    }
    return { status: 'failed', error: dmResult.error }
  }

  // 7. Sucesso no Envio da DM: grava log e incrementa contador da automação
  const now = new Date()
  await db.update(instagramCommentLogs).set({ status: 'sent', sentAt: now, errorMessage: null }).where(eq(instagramCommentLogs.id, claim.id))

  if (isPreparedTemplate) {
    await auditPreparedTemplate(companyId, 'instagram_comment_dm_sent', commentId, {
      templateId: INSTAGRAM_COMMENT_DM_TEMPLATE_ID,
      mediaId,
      apiOrigin: 'instagram_graph',
      publicReply: false,
    })
  }

  await db
    .update(instagramCommentAutomations)
    .set({
      totalTriggered: sql`${instagramCommentAutomations.totalTriggered} + 1`,
      updatedAt: now,
    })
    .where(eq(instagramCommentAutomations.id, matchedRule.id))

  // 8. Ações Adicionais Opcionais: Resposta pública e Ocultação de comentário
  if (matchedRule.publicReply && matchedRule.publicReply.trim()) {
    replyInstagramCommentPublic({
      commentId,
      mediaId,
      text: matchedRule.publicReply.trim(),
      companyId,
    }).catch(err => console.error('[Comment-to-DM Public Reply Error]:', err))
  }

  if (matchedRule.hideCommentAfterReply) {
    hideInstagramComment({
      commentId,
      companyId,
      hide: true,
    }).catch(err => console.error('[Comment-to-DM Hide Comment Error]:', err))
  }

  // 9. Vinculação e Registro na Linha do Tempo Unificada do SAC (Inbox & Leads)
  try {
    const igPhone = `ig_${commenterId}`
    const displayName = commenterUsername ? `@${commenterUsername}` : `Instagram (${commenterId.slice(-4)})`

    let [lead] = await db
      .select()
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, companyId), eq(recoveryLeads.phone, igPhone)))
      .limit(1)

    if (!lead) {
      const inheritedPause = await getInheritedPauseFields(companyId, 'instagram')
      const [newLead] = await db
        .insert(recoveryLeads)
        .values({
          ...inheritedPause,
          companyId,
          platform: 'instagram',
          channel: 'instagram',
          eventType: 'comment_to_dm',
          phone: igPhone,
          name: displayName,
          status: 'in_conversation',
          trackingSource: 'instagram_comment',
          // Lead novo, sem estado anterior pra preservar: grava direto.
          pendingFollowCheckAutomationId: followCheckRequiresAnotherInteraction ? matchedRule.id : null,
          pendingFollowCheckAttempts: 0,
        })
        .returning()
      lead = newLead
    } else {
      const updateSet: Partial<typeof recoveryLeads.$inferInsert> = {
        updatedAt: now,
        // lastActionAt precisa entrar aqui: o COALESCE de ordenação do
        // Inbox trava no primeiro valor não nulo, então a DM enviada pelo
        // comentário automático não subia a conversa quando lastActionAt
        // já existia de antes.
        lastActionAt: now,
        channel: 'instagram',
        name: lead.name && !lead.name.startsWith('Instagram Direct') ? lead.name : displayName,
      }

      // FIX CRÍTICO de QA (24/09/2026, 2ª rodada): só grava o campo do gate
      // quando ESTA automação exige seguir. Antes, qualquer comentário casado
      // (inclusive de automação SEM o flag) sobrescrevia
      // pendingFollowCheckAutomationId pra null incondicionalmente, e
      // derrubava silenciosamente um gate pendente de OUTRA automação: pessoa
      // comenta no post A (com o flag) → fica pendente → comenta no post B
      // (sem o flag) antes de responder → o pendente de A é apagado sem
      // ninguém saber → a resposta dela confirmando A cai direto na IA
      // normal, o conteúdo de A nunca libera mesmo ela seguindo de verdade.
      // Automação sem o flag agora NUNCA toca este campo (nem lê, nem
      // escreve): o gate pendente de outra automação, se existir, continua
      // intacto até ela responder ou até o limite de tentativas (ver
      // handleFollowCheckReply). Automação COM o flag ainda sobrescreve um
      // gate pendente de OUTRA automação com flag (última pergunta vale,
      // decisão de produto já documentada em schema.ts) — isso não mudou.
      if (matchedRule.requireFollowCheck) {
        updateSet.pendingFollowCheckAutomationId = followCheckRequiresAnotherInteraction ? matchedRule.id : null
        updateSet.pendingFollowCheckAttempts = 0
      }

      await db.update(recoveryLeads).set(updateSet).where(eq(recoveryLeads.id, lead.id))
    }

    // A regra já foi casada e a conversa foi materializada no SAC. O índice
    // único de lead_tags torna reentregas da Meta e corridas inofensivas.
    if (matchedRule.autoTag && lead?.id) {
      await db.insert(leadTags).values({
        leadId: lead.id,
        tag: normalizeTag(matchedRule.autoTag),
        scopeChannel: 'instagram',
        createdBy: 'automation:instagram:comment',
      }).onConflictDoNothing()
    }

    // Grava a mensagem enviada (orientação aprovada para não seguidores ou
    // dmMessage aprovado para seguidores) na tabela unificada de mensagens.
    await db.insert(whatsappMessages).values({
      companyId,
      leadId: lead?.id ?? null,
      phone: igPhone,
      channel: 'instagram',
      direction: 'outbound',
      content: sentText,
      messageType: 'text',
      sentBy: 'bot',
      externalId: dmResult.messageId ?? null,
    })
  } catch (err) {
    console.error('[Comment-to-DM Lead/Message Sync Error]:', err)
  }

  return { status: 'sent', messageId: dmResult.messageId }
}

/**
 * Resposta determinística a uma palavra recebida no Direct. Ela usa os mesmos
 * logs do comentário; nunca executa IA, nunca trata resposta de Story como Direct comum
 * e NÃO depende do "Pausar tudo" (ver resolveDirectBlock para as travas que valem).
 */
export async function processInstagramDirectKeyword(event: DirectKeywordEventData) {
  const { companyId, messageId, senderId, text } = event
  if (!companyId || !messageId || !senderId || !text.trim() || event.isStoryReply) {
    return { status: 'skipped', reason: 'dados_incompletos_ou_story' }
  }

  const createdAt = parseCommentCreatedAt(event.messageCreatedAt)
  // A Messaging API só pode responder enquanto a conversa está aberta. Não
  // aceitamos timestamp ausente, pois seria possível responder uma DM antiga.
  if (!createdAt || !isWithinMetaPrivateReplyWindow(createdAt, 24)) {
    return { status: 'skipped', reason: 'meta_messaging_window' }
  }

  const automations = await db.select().from(instagramCommentAutomations).where(and(
    eq(instagramCommentAutomations.companyId, companyId),
    eq(instagramCommentAutomations.isActive, true),
  ))
  let matchedRule: typeof automations[number] | null = null
  let matchedKeyword: string | undefined
  for (const rule of automations) {
    if (rule.triggerType !== 'direct' && rule.triggerType !== 'both') continue
    // "Qualquer comentário" não é uma palavra-chave e nunca pode capturar
    // toda a conversa no Direct.
    if (rule.matchType === 'any') continue
    // O follow check só existe para a interação de comentário. Em uma regra
    // "ambos", o Direct deixa a mensagem seguir para o fluxo normal da IA.
    if (rule.requireFollowCheck) continue
    if (!isWithinActiveHours(rule.activeHoursStart, rule.activeHoursEnd)) continue
    const match = matchesCommentKeywords(text, rule.keywords, rule.matchType)
    if (match.matched) {
      matchedRule = rule
      matchedKeyword = match.matchedKeyword
      break
    }
  }
  if (!matchedRule) return { status: 'skipped', reason: 'no_direct_keyword_matched', matched: false }
  const dedupeScope = matchedRule.triggerType === 'both' ? 'both' as const : undefined

  const activationBoundary = instagramAutomationActivationBoundary(matchedRule)
  if (!isInstagramAutomationEventAfterActivation(createdAt, activationBoundary)) {
    await db.insert(instagramCommentLogs).values({
      companyId,
      // Do not occupy the (automation, person, media) delivery slot: a later
      // valid event from the same person must still be eligible to send once.
      automationId: null,
      commentId: messageId,
      commenterId: senderId,
      mediaId: null,
      commentText: text,
      matchedKeyword,
      dedupeScope,
      status: 'skipped',
      errorMessage: 'timestamp_ausente_ou_anterior_a_ativacao',
    }).onConflictDoNothing()
    return { status: 'skipped', reason: 'event_before_automation_activation', matched: false }
  }

  // O "Pausar tudo" (chave da empresa/canal) NÃO participa: só opt-out, anti-loop, tag pessoa e pausa individual de atendente.
  let directBlock: Awaited<ReturnType<typeof resolveDirectBlock>>
  try {
    directBlock = await resolveDirectBlock(companyId, senderId)
  } catch (error) {
    console.error(`[Instagram Direct Keyword Safety Check Error] Empresa ${companyId}, mensagem ${messageId}:`, error)
    return { status: 'blocked', reason: 'safety_check_failed', matched: false }
  }
  if (directBlock) {
    await db.insert(instagramCommentLogs).values({
      companyId, automationId: matchedRule.id, commentId: messageId, commenterId: senderId,
      mediaId: null, commentText: text, matchedKeyword, dedupeScope, status: 'ignorado_pausa',
      errorMessage: 'Conversa com trava (opt-out, anti-loop, pessoa ou atendente). Nenhuma mensagem enviada.',
    }).onConflictDoNothing()
    return { status: 'ignored', reason: 'ignorado_pausa', matched: false }
  }

  // Uma DM já confirmada, seja por comentário ou por Direct, encerra a regra
  // "both" para esta pessoa. Não é um match desta chamada, portanto a IA pode
  // responder a uma nova pergunta recebida no Direct.
  const [alreadySent] = await db.select({ id: instagramCommentLogs.id })
    .from(instagramCommentLogs)
    .where(and(
      eq(instagramCommentLogs.automationId, matchedRule.id),
      eq(instagramCommentLogs.commenterId, senderId),
      eq(instagramCommentLogs.status, 'sent'),
    ))
    .limit(1)
  if (alreadySent) return { status: 'skipped', reason: 'direct_rule_already_claimed', matched: false }

  let [claim] = await db.insert(instagramCommentLogs).values({
    companyId, automationId: matchedRule.id, commentId: messageId, commenterId: senderId,
    mediaId: null, commentText: text, matchedKeyword, dedupeScope, status: 'processing',
  }).onConflictDoNothing().returning({ id: instagramCommentLogs.id })
  // Falha de Graph é transitória. A próxima mensagem com a mesma palavra pode
  // tentar novamente, mas somente a linha failed é retomada de forma atômica.
  if (!claim) {
    ;[claim] = await db.update(instagramCommentLogs).set({
      commentId: messageId, commentText: text, matchedKeyword, status: 'processing',
      errorMessage: null, sentAt: null, createdAt: new Date(),
    }).where(and(
      eq(instagramCommentLogs.companyId, companyId),
      eq(instagramCommentLogs.automationId, matchedRule.id),
      eq(instagramCommentLogs.commenterId, senderId),
      ...(dedupeScope
        ? [eq(instagramCommentLogs.dedupeScope, dedupeScope)]
        : [sql`${instagramCommentLogs.mediaId} is null`]),
      eq(instagramCommentLogs.status, 'failed'),
    )).returning({ id: instagramCommentLogs.id })
  }
  // Um log 'ignorado_pausa' antigo (trava de atendente, opt-out ou da época em que a chave bloqueava o Direct) ocupa a vaga única
  // da pessoa. Reaproveita só ele, em qualquer empresa e com UPDATE atômico condicionado ao status, como no comentário.
  if (!claim) {
    ;[claim] = await db.update(instagramCommentLogs).set({
      commentId: messageId, commentText: text, matchedKeyword, status: 'processing',
      errorMessage: null, sentAt: null, createdAt: new Date(),
    }).where(and(
      eq(instagramCommentLogs.companyId, companyId),
      eq(instagramCommentLogs.automationId, matchedRule.id),
      eq(instagramCommentLogs.commenterId, senderId),
      ...(dedupeScope
        ? [eq(instagramCommentLogs.dedupeScope, dedupeScope)]
        : [sql`${instagramCommentLogs.mediaId} is null`]),
      eq(instagramCommentLogs.status, 'ignorado_pausa'),
    )).returning({ id: instagramCommentLogs.id })
  }
  if (!claim) return { status: 'skipped', reason: 'direct_rule_already_claimed', matched: false }

  let lastBlock: Awaited<ReturnType<typeof resolveDirectBlock>> | 'safety_check_failed' = 'safety_check_failed'
  try {
    lastBlock = await resolveDirectBlock(companyId, senderId)
  } catch (error) {
    console.error(`[Instagram Direct Keyword Safety Recheck Error] Empresa ${companyId}, mensagem ${messageId}:`, error)
  }
  if (lastBlock) {
    await db.update(instagramCommentLogs).set({
      status: 'ignorado_pausa',
      errorMessage: 'Conversa com trava antes do envio. Nenhuma mensagem enviada.',
    }).where(eq(instagramCommentLogs.id, claim.id))
    return { status: 'ignored', reason: 'ignorado_pausa', matched: false }
  }

  const result = await sendInstagramMessage({ companyId, recipientId: senderId, text: matchedRule.dmMessage })
  if (!result.ok) {
    await db.update(instagramCommentLogs).set({ status: 'failed', errorMessage: result.error ?? 'Falha ao enviar Direct.' }).where(eq(instagramCommentLogs.id, claim.id))
    return { status: 'failed', error: result.error, matched: true }
  }

  const now = new Date()
  await db.update(instagramCommentLogs).set({ status: 'sent', sentAt: now, errorMessage: null }).where(eq(instagramCommentLogs.id, claim.id))
  await db.update(instagramCommentAutomations).set({
    totalTriggered: sql`${instagramCommentAutomations.totalTriggered} + 1`, updatedAt: now,
  }).where(eq(instagramCommentAutomations.id, matchedRule.id))
  // O inbound já materializou o lead antes desta função no webhook. Não o
  // reativa nem mexe na pausa dele: a automação determinística só registra a DM.
  try {
    const igPhone = `ig_${senderId}`
    const [lead] = await db.select({ id: recoveryLeads.id }).from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, companyId), eq(recoveryLeads.phone, igPhone))).limit(1)
    if (matchedRule.autoTag && lead?.id) {
      await db.insert(leadTags).values({
        leadId: lead.id, tag: normalizeTag(matchedRule.autoTag), scopeChannel: 'instagram',
        createdBy: 'automation:instagram:direct',
      }).onConflictDoNothing()
    }
    await db.insert(whatsappMessages).values({
      companyId, leadId: lead?.id ?? null, phone: igPhone, channel: 'instagram',
      direction: 'outbound', content: matchedRule.dmMessage, messageType: 'text', sentBy: 'bot',
      externalId: result.messageId ?? null,
    })
  } catch (error) {
    console.error(`[Instagram Direct Keyword Inbox Sync Error] Empresa ${companyId}:`, error)
  }
  return { status: 'sent', automationId: matchedRule.id, matched: true }
}

// Limite de respostas sem confirmar seguir, antes do gate desistir (FIX ALTO
// de QA, 24/09/2026, 2ª rodada). Sem isto, uma pessoa que decidiu não seguir
// mas quer falar de outra coisa (emoji, pergunta sobre outro assunto, "não
// quero seguir") ficava sequestrada pra sempre recebendo "segue lá que
// libero", sem endpoint nem atalho de UI pra um atendente zerar isso na mão.
// Fix mínimo aceitável: depois deste tanto de tentativas, o gate desiste
// sozinho e devolve a conversa pro fluxo normal de IA (ver mais abaixo).
const MAX_FOLLOW_CHECK_ATTEMPTS = 3

// db.execute(sql`...`) devolve FORMATOS DIFERENTES por driver: neon-http
// (produção, @neondatabase/serverless) devolve um objeto com `.rows`;
// postgres-js (usado nos testes contra Postgres descartável real) devolve a
// lista de linhas direto, sem essa propriedade. Sem isto, a checagem "a
// claim foi minha" abaixo quebraria silenciosamente só no ambiente de teste
// (result.rows undefined ali, mas funcionando por acaso em produção).
function unwrapExecRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows
  }
  return []
}

/**
 * Releitura das travas COLADA no envio do gate de seguidor. A checagem da entrada
 * de handleFollowCheckReply vale antes da Graph API, mas uma trava pode surgir
 * enquanto ela responde. true = NÃO enviar (trava ligada ou leitura falhou:
 * fail-closed, nenhuma mensagem sai no escuro). O "Pausar tudo" (chave da
 * empresa/canal) NÃO é trava aqui: ver resolveDirectBlock.
 */
async function followCheckSendBlocked(companyId: number, leadId: number, igsid: string, where: string): Promise<boolean> {
  try {
    const block = await resolveDirectBlock(companyId, igsid, { forGate: true })
    if (block) {
      console.warn(`[Follow Check] Empresa ${companyId}, lead ${leadId}: ignorado antes do envio (${where}, ${block}); nada enviado.`)
      return true
    }
    return false
  } catch (err) {
    console.error(`[Follow Check] Empresa ${companyId}, lead ${leadId}: falha ao reler as travas antes do envio (${where}); nada enviado:`, err)
    return true
  }
}

/**
 * Segunda etapa do gate de seguidor (24/09/2026): chamado pelo webhook
 * inbound do Instagram (route.ts e [slug]/route.ts) quando o lead que
 * respondeu tem `pendingFollowCheckAutomationId` setado (e o bot não está
 * pausado por um humano, ver comentário nos webhooks), em vez de cair no
 * generateAndSendAiReply normal. Confere de verdade via Graph API
 * (is_user_follow_business) e decide:
 *   - segue: libera o dmMessage real da automação e limpa o estado pendente.
 *     Usa claim-then-act (ver FIX CRÍTICO abaixo) pra nunca liberar duas
 *     vezes com respostas concorrentes da mesma pessoa.
 *   - não segue: reforça o pedido pra seguir e MANTÉM o estado pendente, pra
 *     checar de novo na próxima resposta dela — até bater
 *     MAX_FOLLOW_CHECK_ATTEMPTS, quando desiste (ver FIX ALTO abaixo).
 *   - erro da API (token, rate limit, rede): não decide nada no escuro, só
 *     loga e mantém o estado pendente pra tentar de novo na próxima resposta.
 */
export async function handleFollowCheckReply({
  companyId,
  leadId,
  igsid,
  automationId,
}: {
  companyId: number
  leadId: number
  igsid: string
  automationId: number
}): Promise<{ status: string; error?: string }> {
  // Travas defensivas (ordem do dono em 10/12/2026: o gate de seguidor é regra determinística e NÃO lê a chave do "Pausar tudo"):
  // os webhooks já só chamam isto sem pausa individual de atendente, mas opt-out, anti-loop, tag pessoa e atendente podem ter
  // surgido entre o webhook e este after(). Travado = não consulta a Graph API, não envia nada e mantém o estado pendente do gate.
  try {
    if (await resolveDirectBlock(companyId, igsid, { forGate: true })) return { status: 'ignorado_pausa' }
  } catch (err) {
    console.error(`[Follow Check] Empresa ${companyId}, lead ${leadId}: falha ao ler as travas; nada enviado:`, err)
    return { status: 'safety_check_failed' }
  }

  const [automation] = await db
    .select()
    .from(instagramCommentAutomations)
    .where(eq(instagramCommentAutomations.id, automationId))
    .limit(1)

  if (!automation) {
    // Automação foi apagada nesse meio tempo: limpa o estado pendente pra
    // não deixar o lead preso pra sempre esperando por algo que não existe.
    await db
      .update(recoveryLeads)
      .set({ pendingFollowCheckAutomationId: null, pendingFollowCheckAttempts: 0 })
      .where(eq(recoveryLeads.id, leadId))
    return { status: 'automation_not_found' }
  }

  const followCheck = await checkInstagramUserFollowsBusiness({ igsid, companyId })

  if (!followCheck.ok) {
    console.error(
      `[Follow Check] Empresa ${companyId}, lead ${leadId}: erro ao consultar Graph API:`,
      followCheck.error,
    )
    // Não manda NADA (nem libera, nem nega) e mantém o estado pendente:
    // decidir com base num erro de API seria decidir no escuro. A próxima
    // resposta da pessoa tenta de novo.
    return { status: 'api_error', error: followCheck.error }
  }

  const igPhone = `ig_${igsid.replace(/^ig_/, '')}`
  const now = new Date()

  if (followCheck.follows) {
    // FIX CRÍTICO de QA (24/09/2026, 2ª rodada): claim-then-act. Antes, o
    // dmMessage real saía ANTES de zerar pendingFollowCheckAutomationId, e
    // duas invocações quase simultâneas (retry/duplicidade real de webhook
    // da Meta, provado por teste) mandavam o conteúdo pago DUAS vezes. Este
    // UPDATE só zera o campo SE ele ainda apontar pra esta automação — quem
    // conseguir essa troca atômica é quem manda a mensagem; quem chegar
    // depois (0 linhas afetadas) desiste sem mandar nada de novo.
    const claimResult = await db.execute<{ id: number }>(sql`
      UPDATE recovery_leads
      SET pending_follow_check_automation_id = NULL,
          pending_follow_check_attempts = 0,
          updated_at = now(),
          last_action_at = now()
      WHERE id = ${leadId} AND pending_follow_check_automation_id = ${automationId}
      RETURNING id
    `)
    const claimedRows = unwrapExecRows<{ id: number }>(claimResult)

    if (claimedRows.length === 0) {
      // FIX de QA (24/09/2026, 3ª rodada): loga o rastro ANTES de desistir.
      // Sem isto, corrida esperada (outra invocação concorrente já
      // reivindicou, comportamento normal) e motivo genuíno (bug futuro
      // zerando o campo na hora errada) ficavam indistinguíveis e
      // completamente silenciosos — quem for investigar "cliente confirmou e
      // não recebeu nada" não achava rastro nenhum no log.
      const [currentLead] = await db
        .select({ pendingFollowCheckAutomationId: recoveryLeads.pendingFollowCheckAutomationId })
        .from(recoveryLeads)
        .where(eq(recoveryLeads.id, leadId))
        .limit(1)
      console.warn(
        `[Follow Check] Empresa ${companyId}, lead ${leadId}: claim de liberação NÃO afetou nenhuma linha ` +
          `(automationId esperado=${automationId}, pending_follow_check_automation_id atual do lead=${
            currentLead ? currentLead.pendingFollowCheckAutomationId ?? 'null' : 'lead não encontrado'
          }). Se o valor atual for null ou outra automação, é corrida esperada com invocação concorrente ` +
          `(comportamento normal, não é erro). Se o valor atual ainda for ${automationId}, investigar: o claim ` +
          `deveria ter afetado a linha.`,
      )
      return { status: 'already_claimed' }
    }

    // Segunda leitura da pausa, colada no envio. O claim acima já zerou o estado
    // pendente; se a pausa ligou enquanto a Graph API respondia, devolve o gate
    // (só se ninguém mexeu nele) pra próxima resposta, depois da reativação, ainda
    // liberar o conteúdo. Nada é enviado nem gravado como enviado.
    if (await followCheckSendBlocked(companyId, leadId, igsid, 'liberação')) {
      await db.execute(sql`
        UPDATE recovery_leads
        SET pending_follow_check_automation_id = ${automationId},
            updated_at = now()
        WHERE id = ${leadId} AND pending_follow_check_automation_id IS NULL
      `)
      return { status: 'ignorado_pausa' }
    }

    const sendResult = await sendInstagramMessage({
      recipientId: igsid,
      text: automation.dmMessage,
      companyId,
    })

    if (!sendResult.ok) {
      console.error(
        `[Follow Check] Empresa ${companyId}, lead ${leadId}: falha ao enviar dmMessage real depois de reivindicar a liberação:`,
        sendResult.error,
      )
    }

    await db.insert(whatsappMessages).values({
      companyId,
      leadId,
      phone: igPhone,
      channel: 'instagram',
      direction: 'outbound',
      content: automation.dmMessage,
      messageType: 'text',
      sentBy: 'bot',
      externalId: sendResult.messageId ?? null,
    })

    return { status: sendResult.ok ? 'released' : 'send_failed', error: sendResult.error }
  }

  // Não segue ainda: conta mais uma tentativa sem confirmar. A condição no
  // WHERE (pendingFollowCheckAutomationId = automationId) é a mesma trava de
  // "reivindicar antes de agir": se o estado já mudou (outra invocação
  // liberou/zerou nesse meio tempo), este UPDATE não afeta nenhuma linha e
  // não faz sentido reforçar "segue lá" por cima de um estado que já mudou.
  const [afterIncrement] = await db
    .update(recoveryLeads)
    .set({ pendingFollowCheckAttempts: sql`coalesce(${recoveryLeads.pendingFollowCheckAttempts}, 0) + 1` })
    .where(and(eq(recoveryLeads.id, leadId), eq(recoveryLeads.pendingFollowCheckAutomationId, automationId)))
    .returning({
      pendingFollowCheckAttempts: recoveryLeads.pendingFollowCheckAttempts,
      notes: recoveryLeads.notes,
      botPaused: recoveryLeads.botPaused,
    })

  if (!afterIncrement) {
    // FIX de QA (24/09/2026, 3ª rodada): mesmo rastro do claim acima, aqui pro
    // caso do incremento de tentativa. Corrida esperada (outra invocação já
    // liberou/zerou o gate nesse meio tempo) e motivo genuíno ficavam do
    // mesmo jeito indistinguíveis e silenciosos.
    const [currentLead] = await db
      .select({ pendingFollowCheckAutomationId: recoveryLeads.pendingFollowCheckAutomationId })
      .from(recoveryLeads)
      .where(eq(recoveryLeads.id, leadId))
      .limit(1)
    console.warn(
      `[Follow Check] Empresa ${companyId}, lead ${leadId}: incremento de tentativa NÃO afetou nenhuma linha ` +
        `(automationId esperado=${automationId}, pending_follow_check_automation_id atual do lead=${
          currentLead ? currentLead.pendingFollowCheckAutomationId ?? 'null' : 'lead não encontrado'
        }). Se o valor atual for null ou outra automação, é corrida esperada com invocação concorrente que já ` +
        `liberou/zerou o gate (comportamento normal, não é erro). Se o valor atual ainda for ${automationId}, ` +
        `investigar: o incremento deveria ter afetado a linha.`,
    )
    return { status: 'state_changed' }
  }

  if ((afterIncrement.pendingFollowCheckAttempts ?? 0) >= MAX_FOLLOW_CHECK_ATTEMPTS) {
    // FIX ALTO de QA (24/09/2026, 2ª rodada): desiste do gate. Zera o estado,
    // deixa uma nota no CRM nativo do lead (campo `notes`, o mesmo que
    // qualquer agente vê no Inbox) pra um humano entender por que o gate
    // saiu do ar, e devolve ESTA MESMA mensagem que acabou de chegar pro
    // fluxo normal de IA — sem isso, a mensagem simplesmente não teria
    // resposta nenhuma neste turno.
    const noteText = `[Gate de seguidor] "${automation.name}": lead não confirmou seguir após ${MAX_FOLLOW_CHECK_ATTEMPTS} tentativas em ${now.toISOString()}. Gate desativado, atendimento normal retomado.`
    const updatedNotes = afterIncrement.notes ? `${afterIncrement.notes}\n${noteText}` : noteText

    await db
      .update(recoveryLeads)
      .set({
        pendingFollowCheckAutomationId: null,
        pendingFollowCheckAttempts: 0,
        notes: updatedNotes,
        updatedAt: now,
      })
      .where(eq(recoveryLeads.id, leadId))

    // Só devolve pra IA se ninguém pausou o bot nesse meio tempo (checagem
    // fresca, veio do mesmo UPDATE acima): pendente + pausado nunca deveria
    // gerar mensagem automática nenhuma (mesma regra dos webhooks).
    if (!afterIncrement.botPaused) {
      await generateAndSendAiReply(leadId).catch(err =>
        console.error(
          `[Follow Check] Empresa ${companyId}, lead ${leadId}: erro ao devolver a conversa pro fluxo normal de IA depois do limite de tentativas:`,
          err,
        ),
      )
    }

    return { status: 'gate_abandoned_after_max_attempts' }
  }

  const [config] = await db
    .select({ instagramUsername: settings.instagramUsername })
    .from(settings)
    .where(eq(settings.companyId, companyId))
    .limit(1)
  const deniedText = buildFollowCheckDenied(config?.instagramUsername)

  // Segunda leitura da pausa, colada no envio do reforço. A tentativa que acabou
  // de ser contada não pode penalizar o lead por uma pausa: desfaz o incremento.
  if (await followCheckSendBlocked(companyId, leadId, igsid, 'reforço')) {
    await db
      .update(recoveryLeads)
      .set({ pendingFollowCheckAttempts: sql`greatest(coalesce(${recoveryLeads.pendingFollowCheckAttempts}, 0) - 1, 0)` })
      .where(and(eq(recoveryLeads.id, leadId), eq(recoveryLeads.pendingFollowCheckAutomationId, automationId)))
    return { status: 'ignorado_pausa' }
  }

  const sendResult = await sendInstagramMessage({
    recipientId: igsid,
    text: deniedText,
    companyId,
  })

  await db.insert(whatsappMessages).values({
    companyId,
    leadId,
    phone: igPhone,
    channel: 'instagram',
    direction: 'outbound',
    content: deniedText,
    messageType: 'text',
    sentBy: 'bot',
    externalId: sendResult.messageId ?? null,
  })

  return { status: 'still_pending', error: sendResult.error }
}
