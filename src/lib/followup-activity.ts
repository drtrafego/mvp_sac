// Visão única dos follow-ups no painel. Sem acesso a banco: só regras puras,
// para que o painel e os testes usem a mesma classificação.
//
// Contexto (22/11/2026): o motor de follow-up do Gramado (followup_uaz.py, no
// Hetzner) grava em recovery_leads.follow_up_date/follow_up_note o ÚLTIMO TOQUE
// JÁ ENVIADO ("Follow-up Gramado: 60min enviado"). O painel contava isso como
// "retorno agendado" e a lista de follow-ups por pessoa não existia em lugar
// nenhum. Aqui separamos o que ainda vai acontecer do que já foi enviado.

export type FollowupActivityKind = 'fila' | 'retorno' | 'enviado'
export type FollowupActivityState = 'pending' | 'processing' | 'scheduled' | 'sent'

export type FollowupActivityRow = {
  kind: FollowupActivityKind
  /** Estado operacional; `sent` é registro de envio, não confirmação de entrega. */
  state: FollowupActivityState
  leadId: number | null
  name: string | null
  phone: string | null
  /** Quando vai sair (fila/retorno) ou quando saiu (enviado). */
  at: string | null
  label: string
  source: 'sac' | 'central' | 'legacy'
  /** ID estável da fonte histórica, quando o registro vem do Hermes legado. */
  eventId?: string
}

export type FollowupHistoryCursor = {
  eventAt: string
  eventId: string
}

export function encodeFollowupHistoryCursor(cursor: FollowupHistoryCursor): string {
  return encodeURIComponent(JSON.stringify(cursor))
}

export function decodeFollowupHistoryCursor(value: string | null | undefined): FollowupHistoryCursor | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(decodeURIComponent(value)) as Partial<FollowupHistoryCursor>
    if (typeof parsed.eventAt !== 'string' || typeof parsed.eventId !== 'string' || !parsed.eventId) return null
    if (Number.isNaN(new Date(parsed.eventAt).getTime())) return null
    return { eventAt: parsed.eventAt, eventId: parsed.eventId }
  } catch {
    return null
  }
}

/** Paginação determinística para QA local e para mesclar páginas sem duplicatas. */
export function paginateFollowupHistory<T extends { at: string | null; eventId?: string }>(
  rows: T[],
  cursor: FollowupHistoryCursor | null,
  limit = 200,
): { rows: T[]; nextCursor: string | null } {
  const ordered = [...rows].sort((a, b) => {
    const dateOrder = (b.at ?? '').localeCompare(a.at ?? '')
    return dateOrder || (b.eventId ?? '').localeCompare(a.eventId ?? '')
  })
  const start = cursor
    ? ordered.findIndex((row) => row.at === cursor.eventAt && row.eventId === cursor.eventId) + 1
    : 0
  const safeStart = start < 0 ? 0 : start
  const page = ordered.slice(safeStart, safeStart + limit)
  const last = page[page.length - 1]
  const nextCursor = last && safeStart + page.length < ordered.length && last.eventId
    ? encodeFollowupHistoryCursor({ eventAt: last.at || '', eventId: last.eventId })
    : null
  return { rows: page, nextCursor }
}

const BOT_TOUCH_NOTE = /^follow-?up\b[^\n]*\benviado\s*$/i

/** Nota gravada pelo motor do bot depois de ENVIAR um toque (não é retorno agendado). */
export function isBotTouchStamp(note: string | null | undefined): boolean {
  return typeof note === 'string' && BOT_TOUCH_NOTE.test(note.trim())
}

/** Condição SQL equivalente a isBotTouchStamp, para filtrar no banco. */
export const BOT_TOUCH_NOTE_SQL_PATTERN = 'Follow-up%enviado'

const JOB_LABELS: Record<string, string> = {
  pix_followup_60m: 'Lembrete de Pix (60 min)',
  isabela_cartao_recusado: 'Cartão recusado',
  isabela_purchase_sequence: 'Sequência de compra',
}

export function followupJobLabel(jobType: string | null | undefined, messageOrder?: number | null): string {
  const base = (jobType && JOB_LABELS[jobType]) || 'Sequência de recuperação'
  return messageOrder != null ? `${base}, mensagem ${messageOrder}` : base
}

export function centralStepLabel(stepIndex: number | null | undefined): string {
  return stepIndex == null ? 'Follow-up enviado' : `Follow-up enviado, toque ${Number(stepIndex) + 1}`
}

export function followupStateLabel(state: FollowupActivityState): string {
  switch (state) {
    case 'pending': return 'na fila'
    case 'processing': return 'processando'
    case 'scheduled': return 'agendado'
    case 'sent': return 'registrado como enviado'
  }
}

export function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}
