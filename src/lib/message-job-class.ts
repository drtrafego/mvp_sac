// Arquivo folha, sem imports: pix-followup-policy importa isOptOutPause daqui, então
// importar as constantes de volta criaria ciclo (TDZ). Os literais de jobType abaixo
// são conferidos contra PIX_FOLLOWUP_JOB_TYPE / ISABELA_BOLETO_JOB_TYPE no teste.


/**
 * Classificação dos jobs de mensagem do cron para a PAUSA DO BOT.
 *
 * A pausa (lead, canal, geral e a chave company_pause_switches) existe para
 * impedir o bot CONVERSACIONAL: resposta da IA, follow-up da IA, automação de
 * comentário/DM e disparo promocional. Ela NÃO pode cancelar a mensagem de
 * evento transacional que vem do checkout (compra aprovada, boleto, Pix,
 * cartão recusado e o funil pós-compra): o cliente precisa receber o boleto,
 * o aviso de Pix e o acesso mesmo com o atendimento por IA desligado.
 *
 *   transactional  -> a pausa NÃO bloqueia (opt-out e consentimento continuam
 *                     bloqueando, ver cron e isOptOutPause)
 *   conversational -> nasce da conversa/IA; o gate de resposta da IA fica em
 *                     ai-reply-flow.ts, fora do executor de fila.
 *   promotional    -> upsell, outreach, follow-up e lote/campanha são filas
 *                     operacionais; a pausa do agente não bloqueia. Opt-out e
 *                     consentimento continuam sendo verificados separadamente.
 *
 * Regra de dúvida: fora da lista de permissão, é promocional (bloqueado).
 */
export type MessageJobClass = 'transactional' | 'conversational' | 'promotional'

/**
 * LISTA DE PERMISSÃO do bypass transacional (a ordem do Gastão cobre só o
 * funil de evento da Kiwify da Isabela). Um job escapa da pausa SOMENTE se a
 * empresa, a plataforma do lead e o jobType EXPLÍCITO do job estão aqui. Nada
 * é deduzido do estado do lead (eventType/platform são sobrescrevíveis por
 * POST /api/leads), e job sem jobType nunca escapa. Recuperação de carrinho de
 * Hotmart/Greenn/Zouti e de outras empresas segue bloqueada pela pausa, como
 * antes. Para liberar outra empresa/plataforma, acrescente uma entrada aqui
 * (e garanta que o webhook dela grave jobType explícito).
 */
export interface TransactionalBypassRule {
  companySlug: string
  platform: string
  jobTypes: readonly string[]
}

export const TRANSACTIONAL_BYPASS_ALLOWLIST: readonly TransactionalBypassRule[] = [
  {
    companySlug: 'isabela-fanini',
    platform: 'kiwify',
    jobTypes: [
      'isabela_purchase_sequence', // funil pós-compra (boas-vindas, D+1, D+10)
      'boleto_followup_immediate', // boleto emitido (ISABELA_BOLETO_JOB_TYPE)
      'isabela_cartao_recusado', // cartão recusado
      'pix_followup_60m', // Pix não pago, 60 min (PIX_FOLLOWUP_JOB_TYPE)
    ],
  },
]

/** Jobs que nascem da conversa/IA, não de um evento de checkout. */
export const CONVERSATIONAL_JOB_TYPES: ReadonlySet<string> = new Set([
  'isabela_portal_after_challenge', // agendado por scheduleIsabelaPortalTemplate (ai-reply.ts)
])

/** botPausedBy de pausa causada por pedido de parar do cliente: continua bloqueando evento transacional. */
export const OPT_OUT_PAUSE_REASONS: ReadonlySet<string> = new Set([
  'optout_whatsapp',
  'optout_email',
  'optout_instagram',
  'optout_manual',
  'revisao_possivel_optout',
])

export interface ClassifiableJob {
  jobType?: string | null
  massDispatchBatchId?: number | null
  upsellContent?: string | null
}

export interface ClassifiableLead {
  platform?: string | null
}

/** O job (empresa + plataforma do lead + jobType explícito) está na lista de permissão? */
export function isPauseBypassAllowed(
  job: { jobType?: string | null },
  lead: ClassifiableLead,
  companySlug: string | null | undefined,
): boolean {
  const jobType = job.jobType ?? null
  if (!jobType || !companySlug || !lead.platform) return false
  return TRANSACTIONAL_BYPASS_ALLOWLIST.some(rule =>
    rule.companySlug === companySlug && rule.platform === lead.platform && rule.jobTypes.includes(jobType))
}

export function classifyMessageJob(
  job: ClassifiableJob,
  lead: ClassifiableLead,
  companySlug: string | null | undefined,
): MessageJobClass {
  if (job.massDispatchBatchId != null) return 'promotional'
  if (job.upsellContent) return 'promotional'
  if (isPauseBypassAllowed(job, lead, companySlug)) return 'transactional'
  if (job.jobType && CONVERSATIONAL_JOB_TYPES.has(job.jobType)) return 'conversational'
  return 'promotional'
}

/** Mantido para compatibilidade de contratos antigos; fila operacional não usa pausa do agente. */
export function pauseAppliesToJob(jobClass: MessageJobClass): boolean {
  void jobClass
  return false
}

type PauseState = {
  botPaused?: boolean | null
  botPausedBy?: string | null
  botPausedAll?: boolean | null
  botPausedChannel?: string | null
}

/** Lead pausado por pedido de parar do cliente: bloqueia até o job transacional. */
export function isOptOutPause(lead: PauseState): boolean {
  return lead.botPaused === true && lead.botPausedBy != null && OPT_OUT_PAUSE_REASONS.has(lead.botPausedBy)
}

/**
 * Pausa gerada pela chave/"Pausar tudo"/"Pausar canal" (ou herdada por lead
 * novo sob a chave), a única que o bypass transacional ignora. Pausa
 * individual de atendente (humano assumiu), tag pessoa e anti-loop NÃO são
 * dessa origem e continuam bloqueando.
 */
export function isSwitchGeneratedPause(lead: PauseState): boolean {
  if (lead.botPaused !== true) return false
  if (isOptOutPause(lead)) return false
  return lead.botPausedAll === true
    || (lead.botPausedChannel != null && lead.botPausedChannel !== '')
    || (lead.botPausedBy != null && lead.botPausedBy.startsWith('auto (pausa geral'))
    || (lead.botPausedBy != null && lead.botPausedBy.startsWith('auto (canal '))
}

/**
 * Pausa individual: lead pausado que NÃO veio da chave "Pausar tudo"/"Pausar canal" (atendente assumiu, tag pessoa,
 * opt-out, anti-loop). É a única pausa de lead que as regras determinísticas do Instagram (Direct por palavra-chave e gate
 * de seguidor) respeitam; a pausa gerada pela chave não vale para elas (ordem do dono em 10/12/2026).
 */
export function isIndividualLeadPause(lead: PauseState): boolean {
  return lead.botPaused === true && !isSwitchGeneratedPause(lead)
}

/**
 * Pausa que o gate de seguidor (follow-check) respeita. LISTA POSITIVA do que é "da chave" (só isto NÃO segura o gate):
 *   - botPausedAll === true (marca do "Pausar tudo");
 *   - motivo 'auto (pausa geral...' ou 'auto (canal ...' (lead nascido/tocado sob a chave);
 *   - motivo '<ator> (Agente IA)' COM canal preenchido (o "Pausar canal").
 * QUALQUER outra pausa gravada segura o gate, como em origin/main: atendente, tag pessoa, opt-out, anti-loop e tudo que a própria
 * IA/funil grava ao se pausar ('IA (...)', 'pedido_do_usuario', motivos futuros), mesmo com o canal do lead preenchido.
 * O Direct por palavra-chave NÃO usa esta função: segue só com isIndividualLeadPause.
 */
export function isFollowCheckGatePause(lead: PauseState): boolean {
  if (lead.botPaused !== true) return false
  if (isOptOutPause(lead)) return true
  const by = (lead.botPausedBy ?? '').trim().toLowerCase()
  const channel = (lead.botPausedChannel ?? '').trim()
  const fromSwitch = lead.botPausedAll === true
    || by.startsWith('auto (pausa geral')
    || by.startsWith('auto (canal ')
    || (channel !== '' && by.endsWith('(agente ia)') && !by.startsWith('ia ('))
  return !fromSwitch
}

/** Compatibilidade de leitura: só opt-out é bloqueio universal; pausa do agente não é. */
export function isHardLeadPause(lead: PauseState): boolean {
  return isOptOutPause(lead)
}
