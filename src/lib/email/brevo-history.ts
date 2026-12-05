/**
 * States used when an e-mail was sent outside the SAC and is being recorded
 * afterwards. This module deliberately contains no transport or database
 * side effects: it only turns provider events already read back from Brevo
 * into a truthful terminal label for the Inbox.
 */

export const BREVO_HISTORY_STATES = [
  'accepted',
  'delivered',
  'delivered_soft_bounce',
  'soft_bounced',
  'hard_bounced',
  'unsubscribed',
] as const

export type BrevoHistoryState = typeof BREVO_HISTORY_STATES[number]

const EVENT_ORDER = ['requests', 'delivered', 'softBounces', 'hardBounces', 'unsubscribed', 'opened', 'clicks'] as const
export type BrevoEventName = typeof EVENT_ORDER[number]

// Ordem de progresso do resultado do e-mail: o estado só avança (aceito -> entregue -> bounce/descadastro).
const STATE_RANK: Record<BrevoHistoryState, number> = {
  accepted: 0,
  delivered: 1,
  soft_bounced: 1,
  delivered_soft_bounce: 2,
  hard_bounced: 3,
  unsubscribed: 4,
}

export function brevoHistoryStateRank(state: string | null | undefined): number {
  if (state == null) return 0
  return (STATE_RANK as Record<string, number>)[state] ?? -1
}

/** Estados em que o e-mail da empresa saiu e conta como histórico da conversa (contexto da IA, última saída); descadastro foi entregue antes, então também conta. */
export const OUTBOUND_EVIDENCE_STATES = ['accepted', 'delivered', 'delivered_soft_bounce', 'soft_bounced', 'unsubscribed'] as const

export function isOutboundEvidence(sendState: string | null | undefined, externalId: unknown): boolean {
  if (sendState == null) return !!externalId
  return (OUTBOUND_EVIDENCE_STATES as readonly string[]).includes(sendState)
}

export function deriveBrevoHistoryState(events: Iterable<string>): BrevoHistoryState {
  const present = new Set([...events].map(event => event.trim()))
  if (present.has('unsubscribed')) return 'unsubscribed'
  if (present.has('hardBounces')) return 'hard_bounced'
  if (present.has('delivered') && present.has('softBounces')) return 'delivered_soft_bounce'
  if (present.has('delivered')) return 'delivered'
  if (present.has('softBounces')) return 'soft_bounced'
  return 'accepted'
}

export function normalizeBrevoEvents(events: Iterable<string>): BrevoEventName[] {
  const present = new Set([...events].map(event => event.trim()))
  return EVENT_ORDER.filter(event => present.has(event))
}

export function brevoHistoryStateLabel(state: string | null | undefined): string | null {
  switch (state) {
    case 'accepted': return 'Aceito pelo Brevo'
    case 'delivered': return 'Entregue pelo Brevo'
    case 'delivered_soft_bounce': return 'Entregue; soft bounce posterior'
    case 'soft_bounced': return 'Soft bounce'
    case 'hard_bounced': return 'Hard bounce'
    case 'unsubscribed': return 'Descadastro'
    default: return null
  }
}
