import type { recoveryLeads, settings, companies, whatsappMessages } from '@/lib/db/schema'
import type { gerarResposta, Bot, HistoricoTurno, Referral } from './ai-bridge'
import type { executarAcaoDetectada, AiScheduleState } from './agenda-actions'
import type { detectarBotDoOutroLado } from './bot-detector'
import type { sendOutboundForLead } from '@/lib/outbound-send'
import { extractAudioMediaId } from '@/lib/whatsapp/audio-media'
import { isOutboundEvidence } from '@/lib/email/brevo-history'
import { isLeadPauseBlockingChannel, isPauseOverridableByExemption } from '@/lib/bot-pause'
import { PASSIVE_INSTAGRAM_MESSAGE_TYPES, isInstagramAttachmentLabel } from '@/lib/instagram-attachments'
import { classifyChannelInMemory } from '@/lib/inbox-channel-filter'
import { notifyGastaoRespostaIndisponivel } from '@/lib/telegram-notify'
import { META_EVENT_NAMES, scheduleEventId, sendConversionEvent } from '@/lib/meta-conversions-api'

type Lead = typeof recoveryLeads.$inferSelect
type Config = typeof settings.$inferSelect
type Company = typeof companies.$inferSelect
type Message = typeof whatsappMessages.$inferSelect
export type AiReplyHistoryRow = Pick<Message, 'id' | 'direction' | 'content' | 'messageType' | 'mediaUrl' | 'createdAt' | 'sendState' | 'externalId'> & { reasoning?: Message['reasoning']; channel?: Message['channel'] }

/** The production handler and tests share this workflow. External effects are injected. */
export interface AiReplyDependencies {
  acquireLock(leadId: number): Promise<boolean>
  releaseLock(leadId: number): Promise<void>
  readLead(leadId: number): Promise<Lead | undefined>
  /**
   * Chave persistente de pausa da empresa/canal (company_pause_switches). Vale
   * além de lead.botPaused: protege lead que existe sem estar marcado. Se lançar,
   * a resposta NÃO sai (fail-closed). Opcional só para os testes antigos.
   */
  isCompanyPaused?(companyId: number, channel: string | null): Promise<boolean>
  /**
   * Consulta se o lead tem tag configurada em `settings.bot_pause_exempt_tags`
   * para furar a pausa automática/geral da empresa. Opcional: sem ela, nunca isento.
   */
  readPauseExemption?(lead: Lead): Promise<{ exempt: boolean; tag: string | null }>
  readConfig(companyId: number): Promise<Config | undefined>
  readCompany(companyId: number): Promise<Company | undefined>
  readHistory(companyId: number, leadId: number): Promise<AiReplyHistoryRow[]>
  readIntent(companyId: number, requestId: string): Promise<Message | undefined>
  /**
   * Confirma que a mensagem recebida é a primeira conversa registrada do lead.
   * Obrigatório no modo de abertura única: sem essa prova, o envio falha fechado.
   */
  hasOtherConversationMessage?(companyId: number, leadId: number, currentMessageId: number): Promise<boolean>
  /** Nara-only transcript recovery while human handoff remains paused. */
  transcribePausedAudio?(lead: Lead): Promise<void>
  persistInboundAudioTranscription?(companyId: number, messageId: number, transcription: string): Promise<void>
  persistSchedule(lead: Lead, state: AiScheduleState): Promise<void>
  schedulePortalTemplate?(lead: Lead, state: FunilCursosState): Promise<void>
  pauseIfUnchanged(lead: Lead, expectedVersion: number, reason: string): Promise<Lead | undefined>
  generate: typeof gerarResposta
  executeAction: typeof executarAcaoDetectada
  detectBot: typeof detectarBotDoOutroLado
  send: typeof sendOutboundForLead
  /** Best-effort, PII-free lifecycle audit for the AI decision chain. */
  audit?(input: {
    leadId: number
    companyId: number
    type: string
    referenceId?: string | null
    payload?: Record<string, unknown>
  }): Promise<void>
}

import {
  formatFunilCursosContext,
  evaluateFunilTransition,
  createInitialFunilCursosState,
  canOfferPortal,
  type FunilCursosState,
} from '@/lib/funnels/funil-cursos'

const BOT_POR_SLUG: Record<string, Bot> = {
  autonomia: 'nina',
  'autonomia-abertura-unica': 'nina',
  amanda: 'amanda',
  bela: 'bela',
  'isabela-fanini': 'bela',
  fanini: 'bela',
}
export const AUTONOMIA_OPENING_ONLY_AGENT_KEY = 'autonomia-abertura-unica'
export const AUTONOMIA_OPENING_MESSAGE = 'Oi! Aqui é da AutonomIA. Recebi a sua mensagem. A gente coloca na sua empresa um assistente de IA que assume tarefas da sua rotina e que você comanda pelo Telegram, por mensagem ou áudio. Qual é o seu negócio?'

// Pedido do Gastão por áudio (24/12/2026): a primeira resposta não pode ser
// sempre o mesmo texto fixo pra qualquer pessoa — tem que "conversar" com a
// frase pronta que a pessoa manda pelo botão do anúncio (CTWA), reconhecendo
// o pedido dela (diagnóstico, como funciona, valor) e já perguntando sobre o
// negócio dela. Mensagem que não bate com nenhum padrão conhecido continua
// recebendo a abertura genérica de sempre (fallback).
//
// Tom trocado por pedido urgente do Gastão (25/12/2026, via Luana, áudio
// 35357): a primeira versão soava "muito vendedora". Novo tom: diz quem é,
// reconhece o pedido, faz UMA pergunta simples sobre o negócio, sem empurrar
// venda, sem pergunta de vendedor ("o que você quer automatizar primeiro?")
// e sem prometer nada. "Diagnóstico gratuito" só continua no texto do
// diagnóstico.
function normalizarAberturaAutonomia(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
}

export function pickAutonomiaOpeningMessage(leadText: string): string {
  const texto = normalizarAberturaAutonomia(leadText || '')
  if (texto.includes('diagnostico')) {
    return 'Oi! Aqui é da AutonomIA. No diagnóstico gratuito a gente vê onde um assistente de IA pode assumir tarefas da sua rotina. Para começar, qual é o seu negócio?'
  }
  if (texto.includes('como funciona')) {
    return 'Oi! Aqui é da AutonomIA. A gente coloca na sua empresa um assistente de IA que assume tarefas como contratos, financeiro, cobranças, e-mails, campanhas e relatórios, e você comanda tudo pelo Telegram, por mensagem ou áudio. Para te mostrar como ficaria no seu caso, qual é o seu negócio?'
  }
  if (/\bvalor\b/.test(texto) || /\bpreco\b/.test(texto) || texto.includes('quanto custa')) {
    return 'Oi! Aqui é da AutonomIA. Recebi o seu pedido de valor. Para te explicar direito, qual é o seu negócio?'
  }
  return AUTONOMIA_OPENING_MESSAGE
}
// Teste do Gastão (21/12/2026, pedido via Luana): só este telefone sai do modo
// "abertura única" e recebe resposta normal da IA (bot nina), pra fechar o
// laço completo (sai, aparece no SAC, responde) sem mudar o comportamento de
// nenhum lead real da AutonomIA.
//
// Produção do Lote 1 de mineração (21/12/2026, pedido do Gastão via Luana:
// "mensagens têm que sair, aparecer no SAC e ser RESPONDIDAS"): os contatos
// de uma campanha de abordagem fria (cadastro_1 por WhatsApp, e-mail frio)
// também precisam sair do modo "abertura única" — sem isso, a resposta do
// lead a um disparo NOSSO nunca gera nem a abertura fixa (porque a conversa
// "já existe", ver hasOtherConversationMessage abaixo) nem resposta de IA:
// fica muda pra sempre. A lista desses contatos entra por variável de
// ambiente (AUTONOMIA_OUTREACH_EXEMPT_PHONES / _EMAILS, dígitos/endereços
// separados por vírgula), não hardcoded no código: cada lote novo só precisa
// de uma troca de variável na Vercel, sem deploy, e o telefone/e-mail de
// lead real não fica cravado no histórico do git.
function parseEnvList(value: string | undefined): string[] {
  return (value || '').split(',').map(v => v.trim()).filter(Boolean)
}
const AUTONOMIA_OPENING_ONLY_TEST_EXEMPT_PHONES = new Set([
  '5491151133210',
  ...parseEnvList(process.env.AUTONOMIA_OUTREACH_EXEMPT_PHONES),
])
const AUTONOMIA_OPENING_ONLY_TEST_EXEMPT_EMAILS = new Set([
  'dr.trafego@gmail.com',
  ...parseEnvList(process.env.AUTONOMIA_OUTREACH_EXEMPT_EMAILS).map(v => v.toLowerCase()),
])
export const AUTONOMIA_OPENING_PAUSE_REASON = 'AutonomIA (abertura única enviada)'
// Pedido do Gastão (27/12/2026, via Luana, áudios 35564/35565/35567/35571):
// "comece a fazer o atendimento dos anúncios também... eu quero que a Nina
// atenda e mande a mensagem inicial". Atrás de uma chave: desligada (padrão),
// lead de anúncio continua exatamente como hoje (abertura fixa + pausa). Ligada,
// pula a abertura fixa, deixa a Nina gerar a PRIMEIRA mensagem de verdade (com
// o anúncio no contexto, ver AUTONOMIA_AD_LEAD_CONTEXT_FIELDS abaixo) e segue
// pra conversa normal sem pausar depois. Os 4 textos fixos (AUTONOMIA_OPENING_MESSAGE
// e pickAutonomiaOpeningMessage) continuam vivos só como fallback se a geração falhar.
export const AUTONOMIA_AD_LEAD_FULL_AI_ENABLED = process.env.AUTONOMIA_AD_LEAD_FULL_AI === 'true'
const textOf = (row: AiReplyHistoryRow) => row.content?.trim() ? row.content : `[${row.messageType || 'mídia'}]`

function emailMetadata(row: AiReplyHistoryRow): { subject?: string; references?: string; recipient?: string } {
  if (!row.reasoning) return {}
  try {
    const value = JSON.parse(row.reasoning) as { emailSubject?: unknown; references?: unknown; recipient?: unknown }
    return {
      subject: typeof value.emailSubject === 'string' ? value.emailSubject.slice(0, 998) : undefined,
      references: typeof value.references === 'string' ? value.references.slice(0, 998) : undefined,
      recipient: typeof value.recipient === 'string' ? value.recipient.toLowerCase() : undefined,
    }
  } catch {
    return {}
  }
}

// Identidade de resposta por ENDEREÇO DE ENTRADA, não por empresa (correção
// do qa, 21/12/2026): a mesma empresa pode ter mais de um endereço (teste e
// produção), e responder pelo endereço errado prende a PRÓXIMA mensagem do
// lead numa caixa com allowedSenders restrito, travando a conversa de novo.
// "recipient" vem gravado na mensagem pelo webhook (route.ts); endereço sem
// mapa (mensagem antiga ou rota nova esquecida aqui) cai no padrão da Amanda,
// igual sempre foi.
const EMAIL_REPLY_IDENTITY: Record<string, { email: string; name: string }> = {
  'nara@casaldotrafego.email': { email: 'nara@casaldotrafego.email', name: 'Nara' },
  'teste-autonomia@casaldotrafego.email': { email: 'teste-autonomia@casaldotrafego.email', name: 'Nina' },
  'oportunidade@casaldotrafego.email': { email: 'oportunidade@casaldotrafego.email', name: 'Nina' },
}

function emailDelivery(lead: Lead, current: AiReplyHistoryRow) {
  if (lead.channel !== 'email' || !current.externalId) return {}
  const metadata = emailMetadata(current)
  const references = [metadata.references, current.externalId].filter(Boolean).join(' ').slice(0, 998)
  const identity = EMAIL_REPLY_IDENTITY[metadata.recipient ?? ''] ?? EMAIL_REPLY_IDENTITY['nara@casaldotrafego.email']
  return {
    channelOverride: 'email' as const,
    subject: metadata.subject ? `Re: ${metadata.subject.replace(/^(?:Re:\s*)+/i, '')}` : undefined,
    emailReplyTo: identity,
    emailHeaders: {
      'In-Reply-To': current.externalId,
      References: references,
    },
  }
}

export function createAiReplyHandler(deps: AiReplyDependencies) {
  return async function generateAndSendAiReply(leadId: number): Promise<void> {
    let auditCompanyId: number | null = null
    const audit = async (input: Omit<Parameters<NonNullable<AiReplyDependencies['audit']>>[0], 'leadId' | 'companyId'>) => {
      if (!deps.audit || auditCompanyId === null) return
      try {
        await deps.audit({
          leadId,
          companyId: auditCompanyId,
          ...input,
        })
      } catch {
        // Audit must never turn a safe, already-guarded response into a retry.
        console.error('[AI Reply] auditoria da cadeia não foi registrada', { leadId, type: input.type })
      }
    }
    let locked = false
    try {
      locked = await deps.acquireLock(leadId)
      if (!locked) return
      const lead = await deps.readLead(leadId)
      if (!lead) return
      auditCompanyId = lead.companyId
      let cachedExemption: { exempt: boolean; tag: string | null } | null = null
      const getRoundExemption = async (): Promise<{ exempt: boolean; tag: string | null }> => {
        if (cachedExemption !== null) return cachedExemption
        cachedExemption = (await deps.readPauseExemption?.(lead)) ?? { exempt: false, tag: null }
        return cachedExemption
      }
      if (isLeadPauseBlockingChannel({ ...lead, channel: lead.channel })) {
        const exemption = isPauseOverridableByExemption(lead)
          ? await getRoundExemption()
          : { exempt: false, tag: null }
        if (!exemption.exempt) {
          // Handoff blocks the paused channel only. Nara may recover the
          // transcript while paused; this never calls send.
          if (deps.transcribePausedAudio) {
            await deps.transcribePausedAudio(lead).catch(error => {
              console.error('[AI Reply] transcrição Nara em conversa pausada falhou', { leadId, error })
            })
          }
          return
        }
        await audit({ type: 'ai_reply_pause_exempted', payload: { layer: 'lead', tag: exemption.tag } })
      }
      if (deps.isCompanyPaused && await deps.isCompanyPaused(lead.companyId, lead.channel ?? null)) {
        const exemption = await getRoundExemption()
        if (!exemption.exempt) {
          await audit({ type: 'ai_reply_skipped_company_pause', payload: { channel: lead.channel ?? null } })
          return
        }
        await audit({ type: 'ai_reply_pause_exempted', payload: { layer: 'company', tag: exemption.tag } })
      }
      const version = lead.botControlVersion ?? 0
      let ownClosure: { version: number; reason: string } | undefined
      const controlAllowsEffects = async () => {
        const current = await deps.readLead(leadId)
        if (!current || current.companyId !== lead.companyId) return false
        if (ownClosure) return current.botPaused === true && current.botPausedBy === ownClosure.reason && (current.botControlVersion ?? 0) === ownClosure.version
        if ((current.botControlVersion ?? 0) !== version) return false
        let currentExemption: { exempt: boolean; tag: string | null } | null = null
        const readCurrentExemption = async (): Promise<{ exempt: boolean; tag: string | null }> => {
          if (currentExemption !== null) return currentExemption
          currentExemption = (await deps.readPauseExemption?.(current)) ?? { exempt: false, tag: null }
          return currentExemption
        }
        if (isLeadPauseBlockingChannel({ ...current, channel: current.channel })) {
          if (!isPauseOverridableByExemption(current)) return false
          if (!(await readCurrentExemption()).exempt) return false
        }
        // A chave da empresa pode ter sido ligada depois do início da geração.
        if (deps.isCompanyPaused && await deps.isCompanyPaused(current.companyId, current.channel ?? null)) {
          if (!(await readCurrentExemption()).exempt) return false
        }
        return true
      }
      const config = await deps.readConfig(lead.companyId)
      if (!config?.aiSystemPrompt) return
      const company = await deps.readCompany(lead.companyId)
      const bot = BOT_POR_SLUG[config.aiAgentKey || company?.slug || '']
      if (!bot) return
      const rows = (await deps.readHistory(lead.companyId, lead.id)).filter(row => row.direction === 'inbound' || (row.direction === 'outbound' && isOutboundEvidence(row.sendState, row.externalId)))
      // A failed/uncertain outbound can be newer than the request; never treat it as inbound.
      // Instagram: figurinha, imagem, vídeo, arquivo, compartilhamento e "não suportado" são só registro e nunca viram a mensagem atual.
      // Exceção: lead de anúncio. Anúncio + anexo aciona a IA e grava o texto do próprio lead (nunca o rótulo "Enviou uma ..."),
      // então linha com tipo de anexo mas com texto do lead continua podendo ser a mensagem atual.
      const isPassiveInstagram = (row: AiReplyHistoryRow) =>
        (row.channel ?? lead.channel) === 'instagram'
        && PASSIVE_INSTAGRAM_MESSAGE_TYPES.has(row.messageType ?? '')
        && !(lead.trackingSource === 'instagram_ad' && row.content?.trim() && !isInstagramAttachmentLabel(row.content))
      const currentIndex = rows.findIndex(row => row.direction === 'inbound' && !isPassiveInstagram(row))
      if (currentIndex < 0) return
      const current = rows[currentIndex]
      const delivery = emailDelivery(lead, current)
      const previous = rows.slice(currentIndex + 1).reverse()
      // Calculado uma vez só e reaproveitado pelos dois fluxos (abertura única
      // e IA completa): pedido da Luana/Gastão (25/12/2026) — a Nina não pode
      // "conversar" com o robô de recepção de outra empresa (menu numerado,
      // "digite 1", resposta automática de ausência) tratando a réplica
      // automática dele como interesse humano. Antes só rodava no fluxo normal,
      // abaixo; a abertura única (lead de anúncio) não tinha nenhuma checagem.
      const chronology = [...previous, current].map(row => ({ role: row.direction === 'inbound' ? 'lead' as const : 'bot' as const, text: textOf(row), createdAt: row.createdAt }))
      const detection = deps.detectBot(chronology)

      // Modo comercial pedido pelo Gastão: a AutonomIA envia uma única
      // apresentação quando chega a PRIMEIRA mensagem de um lead novo e para.
      // Não chama modelo, não executa ação e nunca continua a conversa. A chave
      // por lead torna reentregas do webhook e corridas idempotentes.
      // QA (21/12/2026): lead.email chega com a caixa do CSV/planilha de origem
      // (nem sempre minúsculo); o Set de isenção é todo minúsculo, então o lado
      // do lead também precisa baixar caixa, senão o e-mail nunca bate e o lead
      // real fica mudo pra sempre (é exatamente o bug que essa isenção evita).
      const isOpeningOnlyTestExempt = AUTONOMIA_OPENING_ONLY_TEST_EXEMPT_PHONES.has(lead.phone)
        || (lead.channel === 'email' && !!lead.email && AUTONOMIA_OPENING_ONLY_TEST_EXEMPT_EMAILS.has(lead.email.toLowerCase()))
      const openingExemption = isOpeningOnlyTestExempt
        || (config.aiAgentKey === AUTONOMIA_OPENING_ONLY_AGENT_KEY && (await getRoundExemption()).exempt)
      // Pedido do Gastão (24/12/2026, áudio + Telegram): "a Nina está respondendo
      // algumas pessoas do anúncio, eu pedi pra responder só da mineração a
      // princípio" -> "anúncio vai receber a primeira msg e só" / "mineração vai
      // ser atendido pela Nina". A abertura única (1 msg e pausa) vale só pra lead
      // de anúncio (meta_ads); todo o resto (mineração, contato direto, instagram)
      // segue para o fluxo normal da IA (bot nina) logo abaixo.
      const isAdTrackedLead = lead.trackingSource === 'meta_ads'
      // Achado do qa (27/12/2026): tinha ficado sem o aiAgentKey, igual a toda
      // outra checagem de anúncio neste arquivo (linhas 321/397 abaixo) — sem
      // isso, lead de OUTRO bot (ex. Bela/Isabela) com trackingSource='meta_ads'
      // também entrava aqui. E só depende da chave nova, nunca de openingExemption
      // (isenção de telefone/e-mail de teste/outreach): essa isenção sempre só
      // tirou o lead da abertura fixa do WhatsApp (linha abaixo, pré-existente);
      // deixá-la also acionar o atendimento completo de anúncio (inclusive o
      // furo no portão de Instagram/mineração) mudaria o comportamento de
      // produção mesmo com a chave desligada.
      const adLeadGoesFullAi = config.aiAgentKey === AUTONOMIA_OPENING_ONLY_AGENT_KEY
        && isAdTrackedLead
        && AUTONOMIA_AD_LEAD_FULL_AI_ENABLED
      if (config.aiAgentKey === AUTONOMIA_OPENING_ONLY_AGENT_KEY && isAdTrackedLead && !openingExemption && !AUTONOMIA_AD_LEAD_FULL_AI_ENABLED) {
        if (lead.channel !== 'whatsapp') return
        if (detection.bot) {
          await deps.pauseIfUnchanged(lead, version, 'Anti-loop (bot do outro lado detectado)')
          await audit({ type: 'autonomia_opening_skipped_bot_detected', referenceId: String(current.id) })
          return
        }
        const requestId = `autonomia-opening:v1:${lead.companyId}:${lead.id}`
        const existing = await deps.readIntent(lead.companyId, requestId)
        const pauseAfterAccepted = async () => {
          await deps.pauseIfUnchanged(lead, version, AUTONOMIA_OPENING_PAUSE_REASON)
        }

        if (existing) {
          if (existing.sendState === 'accepted') await pauseAfterAccepted()
          if (existing.sendState !== 'failed' || !existing.content) return
          const retry = await deps.send({
            companyId: lead.companyId,
            lead,
            content: existing.content,
            messageType: 'text',
            clientRequestId: requestId,
            sentBy: 'bot',
            senderName: 'Gastão',
            agentId: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
            beforeTransport: controlAllowsEffects,
          })
          if (retry.ok) await pauseAfterAccepted()
          await audit({
            type: retry.ok ? 'autonomia_opening_sent' : 'autonomia_opening_send_failed',
            referenceId: String(current.id),
            payload: { status: retry.status, sendState: retry.message?.sendState ?? null, retry: true },
          })
          return
        }

        if (!deps.hasOtherConversationMessage) {
          await audit({ type: 'autonomia_opening_skipped_unproven_first_message', referenceId: String(current.id) })
          return
        }
        if (await deps.hasOtherConversationMessage(lead.companyId, lead.id, current.id)) {
          await audit({ type: 'autonomia_opening_skipped_existing_conversation', referenceId: String(current.id) })
          return
        }

        const sent = await deps.send({
          companyId: lead.companyId,
          lead,
          content: pickAutonomiaOpeningMessage(textOf(current)),
          messageType: 'text',
          clientRequestId: requestId,
          sentBy: 'bot',
          senderName: 'Gastão',
          agentId: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
          beforeTransport: controlAllowsEffects,
        })
        if (sent.ok) await pauseAfterAccepted()
        await audit({
          type: sent.ok ? 'autonomia_opening_sent' : 'autonomia_opening_send_failed',
          referenceId: String(current.id),
          payload: { status: sent.status, sendState: sent.message?.sendState ?? null, retry: false },
        })
        return
      }

      // Pedido do Gastão (26/12/2026, áudio): no Instagram da AutonomIA, a Nina
      // só atende lead de mineração. Qualquer outro contato no Instagram
      // (comentário de campanha, DM orgânica, engajamento de seguidor) fica
      // pausado, sem resposta de IA — achado real: um seguidor sem relação
      // nenhuma com o negócio (pergunta sobre "Bernardo"/"cinema") recebeu
      // resposta completa da Nina. Usa classifyChannelInMemory (mesma fonte
      // da verdade do Inbox/Origens) em vez de checar trackingSource na mão:
      // o qa achou que um prefixo literal "mineracao" perderia o valor real
      // "Minerador" (maiúsculo, gravado por sync-agents.ts bloco 5), que já
      // causou esse mesmo bug duas vezes em produção (ver inbox-channel-filter.ts).
      if (
        config.aiAgentKey === AUTONOMIA_OPENING_ONLY_AGENT_KEY
        && lead.channel === 'instagram'
        && !adLeadGoesFullAi
        && !classifyChannelInMemory({
          channel: lead.channel,
          platform: lead.platform,
          trackingSource: lead.trackingSource,
          phone: lead.phone,
        }).isMineracao
      ) {
        await deps.pauseIfUnchanged(lead, version, 'Instagram pausado (não é lead de mineração)')
        await audit({ type: 'ai_reply_skipped_instagram_not_mineracao', referenceId: String(current.id) })
        return
      }

      // Stable per inbound event: a failed notice is retried without regenerating or redoing an action.
      const requestId = `ai-reply:${lead.companyId}:${lead.id}:${current.id}`
      await audit({
        type: 'ai_reply_started',
        referenceId: String(current.id),
        payload: { inboundMessageId: current.id, requestId },
      })
      const existing = await deps.readIntent(lead.companyId, requestId)
      const senderName = bot === 'nina' ? 'Nina' : bot === 'bela' ? 'Bela' : 'Amanda'
      if (existing) {
        if (existing.sendState !== 'failed' || !existing.content) return
        const retry = await deps.send({
          companyId: lead.companyId, lead, content: existing.content, messageType: 'text',
          clientRequestId: requestId, sentBy: 'bot', senderName,
          agentId: bot, beforeTransport: controlAllowsEffects,
          ...delivery,
        })
        await audit({
          type: retry.ok ? 'ai_reply_sent' : 'ai_reply_send_failed',
          referenceId: String(existing.id),
          payload: { status: retry.status, sendState: retry.message?.sendState ?? null, retry: true },
        })
        return
      }
      if (detection.bot) {
        await deps.pauseIfUnchanged(lead, version, 'Anti-loop (bot do outro lado detectado)')
        return
      }
      const state: AiScheduleState = (lead.aiScheduleState as AiScheduleState) || {}
      const isFunilCursos = bot === 'bela' || (state as Record<string, unknown>)?.funnel_name === 'funil_cursos'
      let currentFunnelState: FunilCursosState | undefined
      const audioMediaId = current.direction === 'inbound' && !current.content?.trim()
        ? extractAudioMediaId(current.mediaUrl)
        : null
      let outgoingMessage = audioMediaId ? '[áudio recebido]' : textOf(current)

      if (isFunilCursos) {
        const existingFunnel = (state as Record<string, unknown>)?.funnel_name === 'funil_cursos'
          ? (state as unknown as FunilCursosState)
          : createInitialFunilCursosState({
              transactionId: lead.transactionId || `lead_${lead.id}`,
              productName: lead.productName,
              approvedDate: lead.approvedDate,
            })

        currentFunnelState = evaluateFunilTransition(existingFunnel, textOf(current), {
          humanTakeover: lead.botPaused || Boolean(lead.humanOwnerMemberId),
        })

        // Áudios precisam manter o contrato exato da ponte, que pede a mídia
        // pelo id; os demais turnos continuam recebendo o contexto do funil.
        if (!audioMediaId) outgoingMessage = `${formatFunilCursosContext(currentFunnelState)}\n\n${textOf(current)}`
      }

      // Pedido do Gastão (27/12/2026, via Luana): a Nina precisa saber qual
      // anúncio trouxe o lead (não só o texto pré-preenchido que ele mandou,
      // que pode ser genérico tipo "quero saber como funciona"). Só na
      // mensagem de abertura de verdade (nunca em turno seguinte, pra não
      // repetir contexto desnecessário) e só com adLeadGoesFullAi ligado.
      // Contrato real confirmado pela Luana: a ponte já aceita `referral` cru
      // (source_id obrigatório), sem precisar de campo novo do lado dela.
      const isAdLeadOpeningTurn = adLeadGoesFullAi && !!deps.hasOtherConversationMessage
        && !(await deps.hasOtherConversationMessage(lead.companyId, lead.id, current.id))
      let referral: Referral | undefined
      if (isAdLeadOpeningTurn && lead.metaAdId) {
        referral = {
          sourceId: lead.metaAdId,
          headline: lead.adName || undefined,
          body: lead.adsetName || undefined,
          ctwaClid: lead.ctwaClid || undefined,
        }
      }
      const history: HistoricoTurno[] = previous.map(row => ({ role: row.direction === 'inbound' ? 'lead' : 'bot', text: textOf(row) }))
      const generated = await deps.generate({
        bot,
        mensagem: outgoingMessage,
        historico: history,
        nomeContato: lead.name || '',
        waId: lead.phone,
        agendamentoAtual: currentFunnelState ? (currentFunnelState as unknown as Record<string, unknown>) : Object.keys(state).length ? state : null,
        ...(audioMediaId ? { audioMediaId, phoneNumberId: config.metaPhoneNumberId || undefined } : {}),
        ...(referral ? { referral } : {}),
      })
      await audit({
        type: 'ai_reply_interpreted',
        referenceId: String(current.id),
        payload: {
          ok: generated.ok,
          status: generated.ok ? generated.resposta.status : 'error',
          failure: generated.ok ? null : generated.motivo,
          actionType: generated.ok ? generated.resposta.acao_detectada?.tipo ?? null : null,
        },
      })
      if (generated.ok && audioMediaId && generated.resposta.transcricao) {
        await deps.persistInboundAudioTranscription?.(lead.companyId, current.id, generated.resposta.transcricao)
      }
      if (!generated.ok) {
        // Pedido explícito (Luana, 27/12/2026): "mantenha a abertura fixa
        // como fallback se a geração falhar". Só na abertura do lead de
        // anúncio — turno seguinte que falhar fica em silêncio, igual a
        // qualquer outro lead. Achado do qa: usar o MESMO requestId do fluxo
        // normal (não um novo), senão o `existing`/retry lá em cima (linha
        // ~430) nunca vê esse envio e uma redelivery do webhook, se a 2ª
        // tentativa de geração funcionar, manda a fixa E a de verdade (dobrado).
        // Com a mesma chave, a 2ª execução acha o `existing` (accepted ou
        // failed) e nunca chega a chamar `deps.generate` de novo.
        if (isAdLeadOpeningTurn && await controlAllowsEffects()) {
          const fallbackSent = await deps.send({
            companyId: lead.companyId,
            lead,
            content: pickAutonomiaOpeningMessage(textOf(current)),
            messageType: 'text',
            clientRequestId: requestId,
            sentBy: 'bot',
            senderName: 'Gastão',
            agentId: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
            beforeTransport: controlAllowsEffects,
          })
          await audit({
            type: fallbackSent.ok ? 'autonomia_ad_lead_ai_failed_fallback_sent' : 'autonomia_ad_lead_ai_failed_fallback_send_failed',
            referenceId: String(current.id),
            payload: { status: fallbackSent.status, motivo: generated.motivo },
          })
        } else if (adLeadGoesFullAi && !isAdLeadOpeningTurn) {
          // Pedido da Luana (28/12/2026, lead 96997/Eliana): turno que não é
          // a abertura do lead de anúncio em full-AI não tem fallback de
          // texto (exigiria inventar copy da Nina fora da abertura, fora do
          // escopo daqui), mas também não pode mais ficar em silêncio total
          // nesse caso específico. Só avisa; não reenvia nem insiste na ponte
          // nesta mesma execução (ver nota em ai-bridge.ts: o outro lado é
          // single-thread e compartilha fila com o atendimento real).
          // Restrito a `adLeadGoesFullAi` de propósito (achado do qa:
          // `!isAdLeadOpeningTurn` sozinho é verdadeiro pra QUALQUER bot/lead
          // comum, o que spamaria o Gastão a cada falha de geração de
          // qualquer empresa) — fora desse caso, falha de geração continua
          // em silêncio, igual a sempre. Não dispara quando É a abertura mas
          // controlAllowsEffects() está falso (pausado/humano assumiu): aí o
          // silêncio já é intencional, avisar seria ruído.
          void notifyGastaoRespostaIndisponivel({ telefone: lead.phone, motivo: generated.motivo, bot }).catch(() => {})
        }
        return
      }
      if (!await controlAllowsEffects()) return
      const envelope = generated.resposta
      if (envelope.status === 'sem_resposta') return
      let text = (envelope.resposta || '').trim()
      let nextState = currentFunnelState ? (currentFunnelState as unknown as AiScheduleState) : state
      if (envelope.acao_detectada) {
        await audit({
          type: 'ai_action_requested',
          referenceId: String(current.id),
          payload: { actionType: envelope.acao_detectada.tipo },
        })
        if (!await controlAllowsEffects()) return
        const action = await deps.executeAction({ acao: envelope.acao_detectada, textoVisivel: text, telefone: lead.phone, nomeContato: lead.name || '', state: nextState }, { beforeExternalEffect: controlAllowsEffects })
        text = action.textoVisivel
        nextState = action.novoState
        if (action.agendamentoConfirmado) {
          // Gastão (28 e 29/12/2026): "eu quero que essa pessoa seja
          // enviada pra meta" quando a Nina marca reunião — liga sozinho
          // por empresa (sendConversionEvent só age com settings.metaPixelId
          // + metaAdsAccessToken preenchidos), mesmo evento 'Schedule' já
          // usado pela reserva do Hermes/Gramado.
          // `void`, não `await`: a mensagem de confirmação pro lead (mais
          // abaixo, deps.send) não pode esperar a chamada de rede à Graph
          // API da Meta (achado do qa, 29/12/2026) — mesmo padrão já usado
          // logo acima no arquivo (notifyGastaoRespostaIndisponivel).
          void sendConversionEvent({
            companyId: lead.companyId,
            leadId: lead.id,
            eventName: META_EVENT_NAMES.schedule,
            eventId: scheduleEventId(lead.companyId, lead.id, new Date(action.agendamentoConfirmado.start).getTime()),
            phone: lead.phone,
            email: lead.email,
            name: lead.name,
            city: lead.city,
            state: lead.state,
            country: lead.country,
            zipcode: lead.zipcode,
            externalId: lead.cpfCnpj,
          }).catch(() => {})
        }
        await audit({
          type: 'ai_action_result',
          referenceId: String(current.id),
          payload: {
            actionType: envelope.acao_detectada.tipo,
            stateChanged: JSON.stringify(nextState) !== JSON.stringify(state),
          },
        })
      }
      // An already confirmed external action survives a human pause and a failed notice.
      if (JSON.stringify(nextState) !== JSON.stringify(state)) await deps.persistSchedule(lead, nextState)
      if (currentFunnelState && canOfferPortal(currentFunnelState)) {
        await deps.schedulePortalTemplate?.(lead, currentFunnelState)
      }
      if (currentFunnelState?.stage === 'pausado' && await controlAllowsEffects()) {
        const reason = currentFunnelState.pause_reason || 'IA (funil pausado por pedido do usuário)'
        const closed = await deps.pauseIfUnchanged(lead, version, reason)
        if (closed) ownClosure = { version: closed.botControlVersion ?? 0, reason }
      }
      if (envelope.encerrar && await controlAllowsEffects()) {
        const reason = `IA (encerrou: ${envelope.encerrar.motivo || 'sem motivo informado'})`
        const closed = await deps.pauseIfUnchanged(lead, version, reason)
        if (closed) ownClosure = { version: closed.botControlVersion ?? 0, reason }
      }
      if (!text.trim()) return
      // Sender persists the notice before its final control guard. A blocked/failed notice
      // stays recoverable; it must not cause an agenda action to be executed again.
      const sent = await deps.send({
        companyId: lead.companyId, lead, content: text, messageType: 'text',
        clientRequestId: requestId, sentBy: 'bot', senderName,
        agentId: bot, beforeTransport: controlAllowsEffects,
        ...delivery,
      })
      await audit({
        type: sent.ok ? 'ai_reply_sent' : 'ai_reply_send_failed',
        referenceId: String(current.id),
        payload: { status: sent.status, sendState: sent.message?.sendState ?? null, retry: false },
      })
    } catch {
      console.error('[AI Reply] rodada interrompida; conferir estado e aviso no atendimento', { leadId })
    } finally {
      if (locked) await deps.releaseLock(leadId)
    }
  }
}
