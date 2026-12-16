export const OPPORTUNITY_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000
export const OPPORTUNITY_POLICY_STARTED_AT = new Date('2026-12-16T11:58:00.000Z')

export interface OpportunityCandidate {
  occurredAt: Date | null
  sourceSubmissionId?: string | null
}

interface ReuseOpportunityInput {
  incomingAt: Date | null
  sourceSubmissionId?: string | null
  candidates: OpportunityCandidate[]
  windowMs?: number
  policyStartedAt?: Date
}

function validTime(value: Date | null | undefined): number | null {
  if (!(value instanceof Date)) return null
  const time = value.getTime()
  return Number.isFinite(time) ? time : null
}

/**
 * Reutiliza o card somente para reprocessamento/inscrição seguida.
 * Linhas antigas ou sem data preservam a política anterior para não fazer
 * backfill de oportunidades na primeira execução desta regra.
 */
export function shouldReuseOpportunity({
  incomingAt,
  sourceSubmissionId,
  candidates,
  windowMs = OPPORTUNITY_DEDUP_WINDOW_MS,
  policyStartedAt = OPPORTUNITY_POLICY_STARTED_AT,
}: ReuseOpportunityInput): boolean {
  const normalizedSourceId = sourceSubmissionId?.trim() || null
  if (normalizedSourceId && candidates.some(candidate => candidate.sourceSubmissionId === normalizedSourceId)) {
    return true
  }
  if (candidates.length === 0) return false

  const incomingTime = validTime(incomingAt)
  const policyStartTime = validTime(policyStartedAt)
  if (incomingTime === null || policyStartTime === null || incomingTime < policyStartTime) {
    return true
  }

  return candidates.some(candidate => {
    const candidateTime = validTime(candidate.occurredAt)
    return candidateTime !== null && Math.abs(incomingTime - candidateTime) <= windowMs
  })
}
