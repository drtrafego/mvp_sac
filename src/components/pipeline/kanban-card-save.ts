// Gravação do card do Kanban com versão (fatia 3.1).
// O card só manda os campos que a pessoa EDITOU e a versão em que ela abriu o
// card (expectedContextVersion). Se outra tela gravou antes (ex.: a etapa
// "Agendado" salva na conversa), o servidor devolve 409 e o card é recarregado
// em vez de sobrescrever o que a outra pessoa salvou.
import { inferPipelineStage } from '@/lib/pipeline-stage'
import { followupDayKey, followupDayToIso, followupTimeKey, parseFollowUpDateTime } from '@/lib/sac-followup-date'
import type { KanbanLead } from './kanban-board'

export const KANBAN_FORM_FIELDS = [
  'name', 'phone', 'email', 'company', 'notes', 'jobTitle',
  'productName', 'productValue', 'trackingSource', 'stage',
  'followUpDate', 'followUpTime', 'followUpNote', 'responsibleAgent',
] as const
export type KanbanFormField = typeof KANBAN_FORM_FIELDS[number]
/** Valores como aparecem no formulário do card (texto). */
export type KanbanForm = Record<KanbanFormField, string>

export const KANBAN_CONFLICT_MESSAGE = 'Este card foi alterado em outro lugar (ex.: na conversa). Recarregamos os dados; confira e salve de novo.'

function safeDayKey(value: string | Date | null | undefined): string {
  try { return followupDayKey(value ?? null) ?? '' } catch { return '' }
}

function safeTimeKey(value: string | Date | null | undefined, hasTime?: boolean | null): string {
  try { return followupTimeKey(value ?? null, hasTime) } catch { return '' }
}

export function kanbanFormFromLead(lead: KanbanLead): KanbanForm {
  return {
    name: lead.name || '',
    phone: lead.phone || '',
    email: lead.email || '',
    company: lead.company || '',
    notes: lead.notes || '',
    jobTitle: lead.jobTitle || '',
    productName: lead.productName || '',
    productValue: lead.productValue ? (lead.productValue / 100).toFixed(2).replace('.', ',') : '',
    // Sem origem gravada fica vazio: salvar o card não pode inventar "Meta Ads".
    trackingSource: lead.trackingSource || '',
    stage: lead.stage || 'novo_contato',
    followUpDate: safeDayKey(lead.followUpDate),
    followUpTime: lead.followUpDate && lead.followUpHasTime ? safeTimeKey(lead.followUpDate, true) : '',
    followUpNote: lead.followUpNote || '',
    responsibleAgent: lead.responsibleAgent || '',
  }
}

/** Campos que a pessoa mudou em relação ao card aberto (espaços nas pontas não contam). */
export function kanbanDirtyFields(original: KanbanForm, edited: KanbanForm): KanbanFormField[] {
  return KANBAN_FORM_FIELDS.filter(field => original[field].trim() !== edited[field].trim())
}

export function parseProductValueCents(value: string): number | null {
  if (!value.trim()) return null
  const cents = Math.round(parseFloat(value.replace(/\./g, '').replace(',', '.')) * 100)
  return Number.isNaN(cents) ? null : cents
}

/** Corpo do PATCH /api/pipeline/:id: só os campos editados, mais a versão do card. */
export function kanbanPatchBody(edited: KanbanForm, dirty: readonly KanbanFormField[], expectedContextVersion: number): Record<string, unknown> {
  const body: Record<string, unknown> = { expectedContextVersion }
  const dirtySet = new Set(dirty)
  if (dirtySet.has('followUpDate') || dirtySet.has('followUpTime')) {
    const dateStr = edited.followUpDate.trim()
    const timeStr = edited.followUpTime.trim()
    if (!dateStr) {
      body.followUpDate = null
      if (dirtySet.has('followUpTime')) body.followUpHasTime = false
    } else if (timeStr) {
      const parsed = parseFollowUpDateTime(`${dateStr}T${timeStr}`)
      body.followUpDate = parsed.iso
      body.followUpHasTime = true
    } else {
      body.followUpDate = followupDayToIso(dateStr)
      if (dirtySet.has('followUpTime')) body.followUpHasTime = false
    }
  }
  for (const field of dirty) {
    if (field === 'followUpDate' || field === 'followUpTime') continue
    const text = edited[field].trim()
    if (field === 'productValue') body.productValue = parseProductValueCents(text)
    else if (field === 'phone' || field === 'stage') body[field] = text
    else body[field] = text || null
  }
  return body
}

/** Aplica no card só o que foi gravado (os campos editados). */
export function applyKanbanEdits(lead: KanbanLead, edited: KanbanForm, dirty: readonly KanbanFormField[]): KanbanLead {
  const next: KanbanLead = { ...lead }
  const body = kanbanPatchBody(edited, dirty, 0)
  const dirtySet = new Set(dirty)
  if (dirtySet.has('followUpDate') || dirtySet.has('followUpTime')) {
    next.followUpDate = (body.followUpDate as string | null) ?? null
    next.followUpHasTime = Boolean(edited.followUpDate.trim() && edited.followUpTime.trim())
  }
  for (const field of dirty) {
    if (field === 'followUpDate' || field === 'followUpTime') continue
    if (field === 'stage') next.stage = String(body.stage)
    else (next as unknown as Record<string, unknown>)[field] = body[field]
  }
  return next
}

/** Depois do 409: valores novos do servidor, mantendo o que a pessoa editou. */
export function rebaseKanbanForm(fresh: KanbanForm, edited: KanbanForm, dirty: readonly KanbanFormField[]): KanbanForm {
  const next = { ...fresh }
  for (const field of dirty) next[field] = edited[field]
  return next
}

type DateLike = string | Date | null | undefined
const iso = (value: DateLike): string | null => {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

/** Linha de recovery_leads (do banco ou do JSON de /api/leads/:id) para o card. */
export function kanbanLeadFromRow(row: {
  id: number; name: string | null; phone: string; email?: string | null; company?: string | null; jobTitle?: string | null; notes?: string | null
  productName?: string | null; productValue?: number | null; eventType: string; platform?: string | null; status?: string | null
  pipelineStage?: string | null; priority?: number | null; channel?: string | null; rawPayload?: unknown
  trackingSource?: string | null; utmCampaign?: string | null; utmContent?: string | null; adOrigin?: KanbanLead['adOrigin']
  followUpDate?: DateLike; followUpHasTime?: boolean | null; followUpNote?: string | null; responsibleAgent?: string | null
  lastActionBy?: string | null; lastActionAt?: DateLike; updatedAt?: DateLike; contextVersion?: number | null; createdAt?: DateLike
}): KanbanLead {
  const payloadChannel = (row.rawPayload && typeof row.rawPayload === 'object' ? (row.rawPayload as { channel?: unknown }).channel : undefined)
  const channel = (typeof payloadChannel === 'string' && payloadChannel) || row.channel || 'whatsapp'
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email ?? null,
    company: row.company ?? null,
    notes: row.notes ?? null,
    jobTitle: row.jobTitle ?? null,
    productName: row.productName ?? null,
    productValue: row.productValue ?? null,
    eventType: row.eventType,
    platform: row.platform ?? null,
    status: row.status ?? null,
    stage: inferPipelineStage(row),
    channel: channel as KanbanLead['channel'],
    trackingSource: row.trackingSource ?? null,
    utmCampaign: row.utmCampaign ?? null,
    utmContent: row.utmContent ?? null,
    adOrigin: row.adOrigin ?? null,
    followUpDate: iso(row.followUpDate),
    followUpHasTime: Boolean(row.followUpHasTime),
    followUpNote: row.followUpNote ?? null,
    responsibleAgent: row.responsibleAgent ?? null,
    lastActionBy: row.lastActionBy ?? null,
    lastActionAt: iso(row.lastActionAt),
    updatedAt: iso(row.updatedAt),
    createdAt: iso(row.createdAt),
    contextVersion: row.contextVersion ?? 1,
  }
}
