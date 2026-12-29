/**
 * An Instagram event is eligible only from the instant its automation was
 * activated. Missing timestamps are deliberately rejected: treating an
 * unknown event time as current could send a delayed webhook retroactively.
 */
export function isInstagramAutomationEventAfterActivation(
  eventCreatedAt: Date | null | undefined,
  activatedAt: Date | null | undefined,
): boolean {
  if (!eventCreatedAt || !activatedAt) return false
  const eventTime = eventCreatedAt.getTime()
  const activationTime = activatedAt.getTime()
  return Number.isFinite(eventTime) && Number.isFinite(activationTime) && eventTime >= activationTime
}

const AB025_KEYWORDS = 'AB025, AB 025, ab025, ab 025'
const AB025_AUTHORIZED_AT = new Date('2026-12-30T11:50:00.000Z')

/**
 * AB025 has a separate owner-approved start window. Keep this boundary in
 * the processor as a second line of defense if an operator or old client
 * toggles the row early; the timer remains the normal activation path.
 */
export function instagramAutomationActivationBoundary(input: {
  companyId: number
  keywords: string | null
  activatedAt: Date | null
}): Date | null {
  const isAb025 = input.companyId === 292 && input.keywords === AB025_KEYWORDS
  if (!isAb025) return input.activatedAt
  if (!input.activatedAt) return null
  if (input.activatedAt.getTime() < AB025_AUTHORIZED_AT.getTime()) {
    return AB025_AUTHORIZED_AT
  }
  return input.activatedAt
}
