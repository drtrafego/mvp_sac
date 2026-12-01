import { and, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { companyPauseSwitches, recoveryLeads } from '@/lib/db/schema'

/**
 * Chave persistente de pausa do bot, por empresa e escopo.
 *
 * Antes desta chave, "Pausar tudo" e "Pausar canal" faziam UPDATE só nos leads
 * que JÁ existiam. Lead novo nascia despausado e o comentário automático do
 * Instagram (processInstagramComment) nem consultava pausa, então a empresa
 * "pausada" continuava mandando mensagem de bot. Aqui a pausa passa a ser um
 * estado da empresa:
 *   - criação de lead herda a chave (getInheritedPauseFields);
 *   - todo envio automático consulta a chave E lead.botPaused (isBotBlocked).
 *
 * A pausa é somente do agente automático/IA: decide se a resposta
 * conversacional automática pode sair. Cadastro, CRM, lotes, campanhas,
 * templates aprovados, mensagens humanas e demais operações do SAC não usam
 * esta pausa como bloqueio. Opt-out continua sendo um gate separado de
 * consentimento. "Lead nasce pausado" significa "a IA não conversa com ele".
 *
 * Escopos: 'all' (geral) vale para qualquer canal; 'whatsapp', 'instagram' e
 * 'email' valem só para leads daquele canal (canal A pausado não afeta B).
 */
export const PAUSE_SWITCH_SCOPES = ['all', 'whatsapp', 'instagram', 'email'] as const
export type PauseSwitchScope = (typeof PAUSE_SWITCH_SCOPES)[number]

export interface PauseSwitchState {
  scope: PauseSwitchScope
  active: boolean
  pausedAt: Date | null
  pausedBy: string | null
  reason: string | null
}

export function isPauseSwitchScope(value: unknown): value is PauseSwitchScope {
  return typeof value === 'string' && (PAUSE_SWITCH_SCOPES as readonly string[]).includes(value)
}

/** Escopos que valem para um lead de `channel`: sempre 'all' + o próprio canal (se for um canal pausável). */
export function pauseScopesForChannel(channel: string | null | undefined): PauseSwitchScope[] {
  const ch = (channel || 'whatsapp').toLowerCase()
  return ch !== 'all' && isPauseSwitchScope(ch) ? ['all', ch] : ['all']
}

/** Puro: entre as chaves da empresa, a que bloqueia um lead do canal (geral antes do canal). */
export function pickBlockingSwitch(
  switches: PauseSwitchState[],
  channel: string | null | undefined,
): PauseSwitchState | null {
  const scopes = pauseScopesForChannel(channel)
  for (const scope of scopes) {
    const found = switches.find(sw => sw.scope === scope && sw.active)
    if (found) return found
  }
  return null
}

export interface InheritedPauseFields {
  botPaused: true
  botPausedAt: Date
  botPausedBy: string
  botPausedAll: boolean
  botPausedChannel: string | null
}

/**
 * Puro: campos de pausa que um lead novo (ou um lead existente que ainda não
 * estava pausado) recebe. 'all' marca botPausedAll (o "Reativar tudo" reverte);
 * escopo de canal marca botPausedChannel (o "Reativar canal" reverte).
 */
export function pauseFieldsFromSwitch(sw: PauseSwitchState, now: Date = new Date()): InheritedPauseFields {
  return {
    botPaused: true,
    botPausedAt: now,
    botPausedBy: sw.scope === 'all' ? 'auto (pausa geral ativa)' : `auto (canal ${sw.scope} pausado)`,
    botPausedAll: sw.scope === 'all',
    botPausedChannel: sw.scope === 'all' ? null : sw.scope,
  }
}

function rowToState(row: typeof companyPauseSwitches.$inferSelect): PauseSwitchState | null {
  if (!isPauseSwitchScope(row.scope)) return null
  return {
    scope: row.scope,
    active: row.active,
    pausedAt: row.pausedAt ?? null,
    pausedBy: row.pausedBy ?? null,
    reason: row.reason ?? null,
  }
}

/** Todas as chaves registradas da empresa (ligadas e desligadas). */
export async function listPauseSwitches(companyId: number): Promise<PauseSwitchState[]> {
  const rows = await db
    .select()
    .from(companyPauseSwitches)
    .where(eq(companyPauseSwitches.companyId, companyId))
  return rows.map(rowToState).filter((s): s is PauseSwitchState => s !== null)
}

/** Estado das quatro chaves, sempre completo (desligada quando não há linha). */
export async function getPauseSwitchMap(companyId: number): Promise<Record<PauseSwitchScope, PauseSwitchState>> {
  const rows = await listPauseSwitches(companyId)
  const map = {} as Record<PauseSwitchScope, PauseSwitchState>
  for (const scope of PAUSE_SWITCH_SCOPES) {
    map[scope] = rows.find(r => r.scope === scope) ?? {
      scope, active: false, pausedAt: null, pausedBy: null, reason: null,
    }
  }
  return map
}

/** Chave que bloqueia o canal da empresa agora, ou null. LANÇA em erro de banco: quem envia decide (fail-closed). */
export async function getBlockingPauseSwitch(
  companyId: number,
  channel: string | null | undefined,
): Promise<PauseSwitchState | null> {
  return pickBlockingSwitch(await listPauseSwitches(companyId), channel)
}

export type BotBlockReason = 'lead' | 'switch'

export interface BotBlockDecision {
  blocked: boolean
  reason: BotBlockReason | null
  scope?: PauseSwitchScope
}

/**
 * Decide whether a lead pause applies to the conversation channel.
 *
 * `botPaused` predates channel isolation and a null `botPausedChannel` is
 * therefore a legacy per-lead pause, not an implicit pause for every other
 * channel in the tenant.  Explicit all/channel fields remain authoritative.
 * This is what prevents an old WhatsApp handoff from silencing an email
 * conversation while keeping the paused WhatsApp conversation paused.
 */
export function isLeadPauseBlockingChannel(input: {
  botPaused?: boolean | null
  botPausedAll?: boolean | null
  botPausedChannel?: string | null
  botPausedBy?: string | null
  channel: string | null | undefined
}): boolean {
  if (input.botPaused !== true) return false
  if (input.botPausedAll === true) return true

  const channel = (input.channel || 'whatsapp').trim().toLowerCase()
  const pausedChannel = input.botPausedChannel?.trim().toLowerCase()
  if (pausedChannel) return pausedChannel === channel

  // Historical opt-out rows were written without botPausedChannel. Keep the
  // old channel-specific consent semantics when the reason is unambiguous.
  const reason = input.botPausedBy?.trim().toLowerCase() || ''
  if (reason === 'optout_email') return channel === 'email'
  if (reason === 'optout_whatsapp') return channel === 'whatsapp'
  if (reason === 'optout_instagram') return channel === 'instagram'

  // Before `botPausedChannel` existed, individual pauses were created by the
  // WhatsApp/handoff path and had no channel marker. Keep that historical
  // pause effective for WhatsApp, but do not let it leak into a newer email
  // conversation on the same tenant/lead. New email/Instagram pause writers
  // persist the explicit channel; WhatsApp keeps the legacy null marker so
  // the central Gabi mirror remains compatible.
  return channel === 'whatsapp'
}

/**
 * Decisão única para o gate de resposta conversacional automática da IA.
 * Bloqueia se o lead está pausado OU se a chave da empresa/canal está ligada.
 * Operações de lote/campanha e mensagens humanas têm gates próprios e não
 * devem chamar esta função para decidir elegibilidade. Não captura erro de
 * banco de propósito: uma resposta automática nunca sai no escuro.
 */
export async function isBotBlocked(input: {
  companyId: number
  channel: string | null | undefined
  leadBotPaused?: boolean | null
  leadBotPausedAll?: boolean | null
  leadBotPausedChannel?: string | null
  leadBotPausedBy?: string | null
}): Promise<BotBlockDecision> {
  if (isLeadPauseBlockingChannel({
    botPaused: input.leadBotPaused,
    botPausedAll: input.leadBotPausedAll,
    botPausedChannel: input.leadBotPausedChannel,
    botPausedBy: input.leadBotPausedBy,
    channel: input.channel,
  })) return { blocked: true, reason: 'lead' }
  const sw = await getBlockingPauseSwitch(input.companyId, input.channel)
  if (sw) return { blocked: true, reason: 'switch', scope: sw.scope }
  return { blocked: false, reason: null }
}

/**
 * Campos de pausa para espalhar no `.values({...})` de qualquer INSERT em
 * recovery_leads. Nunca lança: se a leitura falhar, o lead nasce como hoje e
 * o guard de envio (isBotBlocked) continua barrando o bot.
 */
export async function getInheritedPauseFields(
  companyId: number,
  channel: string | null | undefined,
): Promise<Partial<InheritedPauseFields>> {
  try {
    const sw = await getBlockingPauseSwitch(companyId, channel)
    return sw ? pauseFieldsFromSwitch(sw) : {}
  } catch (err) {
    console.error('[bot-pause] falha ao ler chave de pausa para herdar no lead novo:', err instanceof Error ? err.message : err)
    return {}
  }
}

/**
 * Lead que já existia e ainda não estava pausado, tocado enquanto a chave
 * está ligada: passa a constar como pausado (a UI não mostra "ativo" um lead
 * que o bot não responde). Pausa individual existente nunca é sobrescrita.
 * Devolve o lead atualizado (ou o mesmo, se nada mudou). Nunca lança.
 */
export async function ensureLeadPausedBySwitch<
  L extends { id: number; companyId: number; channel?: string | null; botPaused?: boolean | null },
>(lead: L): Promise<L> {
  if (lead.botPaused === true) return lead
  try {
    const sw = await getBlockingPauseSwitch(lead.companyId, lead.channel)
    if (!sw) return lead
    const fields = pauseFieldsFromSwitch(sw)
    const [updated] = await db
      .update(recoveryLeads)
      .set({ ...fields, updatedAt: new Date() })
      .where(and(eq(recoveryLeads.id, lead.id), eq(recoveryLeads.botPaused, false)))
      .returning({ id: recoveryLeads.id })
    return updated ? ({ ...lead, ...fields } as L) : lead
  } catch (err) {
    console.error('[bot-pause] falha ao marcar lead existente como pausado pela chave:', err instanceof Error ? err.message : err)
    return lead
  }
}

/** Liga/desliga uma chave (upsert por empresa+escopo). */
export async function setPauseSwitch(input: {
  companyId: number
  scope: PauseSwitchScope
  active: boolean
  by: string
  reason?: string | null
}): Promise<void> {
  const now = new Date()
  const values = {
    companyId: input.companyId,
    scope: input.scope,
    active: input.active,
    pausedAt: input.active ? now : null,
    pausedBy: input.active ? input.by : null,
    reason: input.active ? input.reason ?? null : null,
    updatedAt: now,
  }
  await db
    .insert(companyPauseSwitches)
    .values(values)
    .onConflictDoUpdate({
      target: [companyPauseSwitches.companyId, companyPauseSwitches.scope],
      set: {
        active: values.active,
        pausedAt: values.pausedAt,
        pausedBy: values.pausedBy,
        reason: values.reason,
        updatedAt: now,
      },
    })
}
