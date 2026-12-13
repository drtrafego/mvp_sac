import { inferPipelineStage } from '../../lib/pipeline-stage'
import { followupDayKey, followupDayToIso, followupTimeKey, formatFollowUpLocal, parseFollowUpDateTime } from '../../lib/sac-followup-date'

export interface SacContextDraft {
  requestSummary: string
  commitment: string
  nextAction: string
  nextActionDueAt: string
  pipelineStage: string
  followUpDate: string
  followUpTime: string
  followUpNote: string
  sacCaseState: string
  jobTitle: string
}

export type SacContextSource = Partial<Record<Exclude<keyof SacContextDraft, 'followUpTime'>, string | null>> & {
  followUpHasTime?: boolean | null
  status?: string | null
  eventType?: string | null
  priority?: number | null
}

export function contextFromLead(lead: SacContextSource): SacContextDraft {
  return {
    requestSummary: lead.requestSummary ?? '',
    commitment: lead.commitment ?? '',
    nextAction: lead.nextAction ?? '',
    nextActionDueAt: lead.nextActionDueAt ? followupDayKey(lead.nextActionDueAt) ?? '' : '',
    pipelineStage: inferPipelineStage(lead),
    followUpDate: lead.followUpDate ? followupDayKey(lead.followUpDate) ?? '' : '',
    followUpTime: lead.followUpDate && lead.followUpHasTime ? followupTimeKey(lead.followUpDate, true) : '',
    followUpNote: lead.followUpNote ?? '',
    sacCaseState: lead.sacCaseState ?? 'aberto',
    jobTitle: lead.jobTitle ?? '',
  }
}

export function mergeContextDraft(
  draft: SacContextDraft,
  incoming: SacContextDraft,
  dirtyFields: ReadonlySet<keyof SacContextDraft>,
): SacContextDraft {
  const merged = { ...incoming }
  for (const field of dirtyFields) merged[field] = draft[field]
  return merged
}

export function buildContextPatch(
  draft: SacContextDraft,
  fields: ReadonlySet<keyof SacContextDraft>,
  expectedContextVersion: number,
): Record<string, string | number | boolean | null> {
  const patch: Record<string, string | number | boolean | null> = { expectedContextVersion }
  if (fields.has('followUpDate') || fields.has('followUpTime')) {
    const dateStr = draft.followUpDate.trim()
    const timeStr = draft.followUpTime.trim()
    if (!dateStr) {
      patch.followUpDate = null
      if (fields.has('followUpTime')) patch.followUpHasTime = false
    } else if (timeStr) {
      const parsed = parseFollowUpDateTime(`${dateStr}T${timeStr}`)
      patch.followUpDate = parsed.iso
      patch.followUpHasTime = true
    } else {
      patch.followUpDate = followupDayToIso(dateStr)
      if (fields.has('followUpTime')) patch.followUpHasTime = false
    }
  }
  for (const field of fields) {
    if (field === 'followUpDate' || field === 'followUpTime') continue
    const value = draft[field]
    patch[field] = field === 'nextActionDueAt'
      ? followupDayToIso(value)
      : value.trim() || null
  }
  return patch
}

export function unresolvedReplyVariables(value: string): string[] {
  return [...new Set(Array.from(value.matchAll(/\{([a-zA-Z0-9_]+)\}/g), match => match[1]))]
}

export function fillReplyTemplate(value: string, variables: Record<string, string | null | undefined>): string {
  return value.replace(/\{([a-zA-Z0-9_]+)\}/g, (token, key: string) => {
    const actualKey = Object.keys(variables).find(name => name.toLowerCase() === key.toLowerCase())
    const replacement = actualKey ? variables[actualKey]?.trim() : undefined
    return replacement || token
  })
}

export interface ComposerIntent {
  clientRequestId: string
  content: string
  state: 'pending' | 'uncertain' | 'failed'
}

export function canStartComposerIntent(intent: ComposerIntent | null, content: string): boolean {
  return !intent || intent.content === content || intent.state === 'failed'
}

export function draftAfterAccepted(currentDraft: string, submittedContent: string): string {
  return currentDraft.trim() === submittedContent ? '' : currentDraft
}

export interface PendingItemDueInput {
  leadId: number
  ruleType?: string | null
  reason?: string | null
  dueAt: string | null
  dueHasTime?: boolean | null
  followUpHasTime?: boolean | null
}

export function pendingItemHasTime(
  item: PendingItemDueInput,
  currentLead?: { id: number; followUpHasTime?: boolean | null } | null,
): boolean {
  if (typeof item.dueHasTime === 'boolean') return item.dueHasTime
  if (typeof item.followUpHasTime === 'boolean') {
    return item.ruleType === 'retorno_vencido' ? item.followUpHasTime : false
  }
  if (item.ruleType === 'retorno_vencido' && currentLead && item.leadId === currentLead.id && typeof currentLead.followUpHasTime === 'boolean') {
    return currentLead.followUpHasTime
  }
  if (item.ruleType === 'transbordo_sem_dono') return true
  return false
}

export function formatPendingDueAt(
  item: PendingItemDueInput,
  currentLead?: { id: number; followUpHasTime?: boolean | null } | null,
  now: Date | string = new Date(),
): string {
  if (!item.dueAt) return ''
  return formatFollowUpLocal(item.dueAt, pendingItemHasTime(item, currentLead), now)
}

export function upsertInboxMessages<T extends { id: number; createdAt: string | null }>(previous: T[], incoming: T[]): T[] {
  const merged = new Map(previous.map(message => [message.id, message]))
  for (const message of incoming) merged.set(message.id, message)
  return [...merged.values()].sort((a, b) => (
    new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime() || a.id - b.id
  ))
}
