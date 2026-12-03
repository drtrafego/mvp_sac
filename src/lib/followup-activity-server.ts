import 'server-only'
import { db } from '@/lib/db'
import { followupSent, messageJobs, recoveryLeads } from '@/lib/db/schema'
import { and, desc, eq, gte, asc, isNotNull, sql } from 'drizzle-orm'
import { queryAgentsDb } from '@/lib/db/agents-db'
import {
  BOT_TOUCH_NOTE_SQL_PATTERN,
  centralStepLabel,
  decodeFollowupHistoryCursor,
  encodeFollowupHistoryCursor,
  followupJobLabel,
  toIso,
  type FollowupActivityRow,
} from '@/lib/followup-activity'

export type FollowupActivity = {
  fila: FollowupActivityRow[]
  retornos: FollowupActivityRow[]
  enviados: FollowupActivityRow[]
  historico: FollowupActivityRow[]
  totals: { fila: number; retornos: number; enviados7d: number; historico: number }
  historicoNextCursor: string | null
  /** false quando o banco central dos agentes não respondeu: o painel avisa em vez de mostrar zero. */
  centralOk: boolean | null
  /** false quando a tabela de legado ainda não existe ou não respondeu. */
  legacyOk: boolean | null
}

const LIMIT = 200

export async function loadFollowupActivity(
  companyId: number,
  agentSlug: string | null,
  now: Date = new Date(),
  options: { legacyCursor?: string | null } = {},
): Promise<FollowupActivity> {
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60_000)

  const notStamp = sql`(${recoveryLeads.followUpNote} is null or ${recoveryLeads.followUpNote} not ilike ${BOT_TOUCH_NOTE_SQL_PATTERN})`
  const isStamp = sql`(${recoveryLeads.followUpNote} ilike ${BOT_TOUCH_NOTE_SQL_PATTERN})`

  const [jobs, [jobTotal], returns, [returnTotal], stamps, [stampTotal]] = await Promise.all([
    db
      .select({
        leadId: recoveryLeads.id,
        name: recoveryLeads.name,
        phone: recoveryLeads.phone,
        at: messageJobs.scheduledFor,
        jobType: messageJobs.jobType,
        order: messageJobs.messageOrder,
        status: messageJobs.status,
      })
      .from(messageJobs)
      .innerJoin(recoveryLeads, eq(messageJobs.leadId, recoveryLeads.id))
      .where(and(eq(recoveryLeads.companyId, companyId), sql`${messageJobs.status} in ('pending', 'processing')`))
      .orderBy(asc(messageJobs.scheduledFor))
      .limit(LIMIT),
    db
      .select({ total: sql<number>`cast(count(*) as int)` })
      .from(messageJobs)
      .innerJoin(recoveryLeads, eq(messageJobs.leadId, recoveryLeads.id))
      .where(and(eq(recoveryLeads.companyId, companyId), sql`${messageJobs.status} in ('pending', 'processing')`)),
    db
      .select({
        leadId: recoveryLeads.id,
        name: recoveryLeads.name,
        phone: recoveryLeads.phone,
        at: recoveryLeads.followUpDate,
        note: recoveryLeads.followUpNote,
      })
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        isNotNull(recoveryLeads.followUpDate),
        sql`${recoveryLeads.sacCaseState} is distinct from 'resolvido'`,
        notStamp,
      ))
      .orderBy(asc(recoveryLeads.followUpDate))
      .limit(LIMIT),
    db
      .select({ total: sql<number>`cast(count(*) as int)` })
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        isNotNull(recoveryLeads.followUpDate),
        sql`${recoveryLeads.sacCaseState} is distinct from 'resolvido'`,
        notStamp,
      )),
    db
      .select({
        leadId: recoveryLeads.id,
        name: recoveryLeads.name,
        phone: recoveryLeads.phone,
        at: recoveryLeads.followUpDate,
        note: recoveryLeads.followUpNote,
      })
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, companyId), gte(recoveryLeads.followUpDate, weekAgo), isStamp))
      .orderBy(desc(recoveryLeads.followUpDate))
      .limit(LIMIT),
    db
      .select({ total: sql<number>`cast(count(*) as int)` })
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, companyId), gte(recoveryLeads.followUpDate, weekAgo), isStamp)),
  ])

  const fila: FollowupActivityRow[] = jobs.map((j) => ({
    kind: 'fila',
    state: j.status === 'processing' ? 'processing' : 'pending',
    leadId: j.leadId,
    name: j.name,
    phone: j.phone,
    at: toIso(j.at),
    label: followupJobLabel(j.jobType, j.order),
    source: 'sac',
  }))

  const retornos: FollowupActivityRow[] = returns.map((r) => ({
    kind: 'retorno',
    state: 'scheduled',
    leadId: r.leadId,
    name: r.name,
    phone: r.phone,
    at: toIso(r.at),
    label: r.note?.trim() || 'Retorno agendado',
    source: 'sac',
  }))

  const enviados: FollowupActivityRow[] = stamps.map((s) => ({
    kind: 'enviado',
    state: 'sent',
    leadId: s.leadId,
    name: s.name,
    phone: s.phone,
    at: toIso(s.at),
    label: s.note?.trim() || 'Follow-up enviado',
    source: 'sac',
  }))

  // `followup_sent` is an optional local audit table. Some production
  // databases predate this table; its absence must not hide the authoritative
  // SAC/CRM, Hermes, or worker activity already read above.
  let localSent: Array<{
    leadId: number
    name: string | null
    phone: string | null
    at: Date | string | null
    stepIndex: number | null
  }> = []
  try {
    localSent = await db
      .select({
        leadId: recoveryLeads.id,
        name: recoveryLeads.name,
        phone: recoveryLeads.phone,
        at: followupSent.sentAt,
        stepIndex: followupSent.stepIndex,
      })
      .from(followupSent)
      .innerJoin(recoveryLeads, eq(followupSent.leadId, recoveryLeads.id))
      .where(and(
        eq(followupSent.companyId, companyId),
        eq(followupSent.status, 'sent'),
        gte(followupSent.sentAt, weekAgo),
      ))
      .orderBy(desc(followupSent.sentAt))
      .limit(LIMIT)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[Followup activity] local sent history unavailable:', message.slice(0, 240))
  }

  for (const r of localSent) {
    enviados.push({
      kind: 'enviado',
      state: 'sent',
      leadId: r.leadId,
      name: r.name,
      phone: r.phone,
      at: toIso(r.at),
      label: centralStepLabel(r.stepIndex),
      source: 'sac',
    })
  }

  let centralOk: boolean | null = null
  let central7d = 0
  let legacyOk: boolean | null = null
  let legacyRows: FollowupActivityRow[] = []
  let legacyTotal = 0
  let historicoNextCursor: string | null = null
  if (agentSlug) {
    const rows = await queryAgentsDb<{ chat_id: string | null; step_index: number | null; sent_at: string | Date | null }>(
      `SELECT chat_id, step_index, sent_at
         FROM public.followup_sent
        WHERE agent_slug = $1 AND status = 'sent' AND sent_at >= now() - interval '7 days'
        ORDER BY sent_at DESC
        LIMIT ${LIMIT}`,
      [agentSlug],
    )
    centralOk = rows !== null
    for (const r of rows ?? []) {
      central7d += 1
      enviados.push({
        kind: 'enviado',
        state: 'sent',
        leadId: null,
        name: null,
        phone: r.chat_id,
        at: toIso(r.sent_at),
        label: centralStepLabel(r.step_index),
        source: 'central',
      })
    }

    const cursor = decodeFollowupHistoryCursor(options.legacyCursor)
    const cursorClause = cursor
      ? ` AND (event_at < $2::timestamptz OR (event_at = $2::timestamptz AND event_id < $3))`
      : ''
    const cursorParams = cursor ? [agentSlug, cursor.eventAt, cursor.eventId] : [agentSlug]
    const [oldRows, oldTotals] = await Promise.all([
      queryAgentsDb<{ event_id: string; chat_id: string | null; event_at: string | Date | null }>(
        `SELECT event_id, chat_id, event_at
           FROM public.followup_legacy_events
          WHERE agent_slug = $1${cursorClause}
          ORDER BY event_at DESC, event_id DESC
          LIMIT ${LIMIT + 1}`,
        cursorParams,
      ),
      queryAgentsDb<{ total: number | string }>(
        `SELECT count(*)::int AS total
           FROM public.followup_legacy_events
          WHERE agent_slug = $1`,
        [agentSlug],
      ),
    ])
    const oldTotal = oldTotals?.[0]
    legacyOk = oldRows !== null && oldTotals !== null
    legacyTotal = Number(oldTotal?.total || 0)
    const pageRows = (oldRows ?? []).slice(0, LIMIT)
    const last = pageRows[pageRows.length - 1]
    if ((oldRows?.length ?? 0) > LIMIT && last?.event_at && last.event_id) {
      historicoNextCursor = encodeFollowupHistoryCursor({
        eventAt: toIso(last.event_at) || new Date(last.event_at).toISOString(),
        eventId: last.event_id,
      })
    }
    legacyRows = pageRows.map((r) => ({
      kind: 'enviado',
      state: 'sent',
      leadId: null,
      name: null,
      phone: r.chat_id,
      at: toIso(r.event_at),
      label: 'Follow-up legado da Nina',
      source: 'legacy',
      eventId: r.event_id,
    }))
  }

  enviados.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))

  return {
    fila,
    retornos,
    enviados: enviados.slice(0, LIMIT),
    historico: legacyRows,
    totals: {
      fila: jobTotal?.total ?? 0,
      retornos: returnTotal?.total ?? 0,
      enviados7d: (stampTotal?.total ?? 0) + central7d,
      historico: legacyTotal,
    },
    historicoNextCursor,
    centralOk,
    legacyOk,
  }
}
