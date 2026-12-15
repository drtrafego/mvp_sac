import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { normalizeMetaLeadPageId } from '@/lib/db/meta-leadforms-settings'
import { recoveryLeads, sacAuditEvents, settings, syncCursors } from '@/lib/db/schema'
import { ingestLeadFormSubmission, isMetaTestLead, normalizeLeadFormContact } from '@/lib/lead-form-ingest'
import { shouldWriteSettingsField } from '@/lib/settings-mask'
import { NewLeadNotificationRound } from '@/lib/notify-lead'
import {
  fetchMetaFormLeads,
  fetchMetaLeadForms,
  metaFormLeadPosition,
  MetaGraphError,
  parseMetaFormLead,
  type MetaLeadForm,
} from '@/lib/meta-leadgen'

export const META_LEADFORMS_BUDGET_MS = 45_000
const MAX_PAGES_PER_FORM = 5
const REPLAY_OVERLAP_MS = 24 * 60 * 60_000
const ROW_RETRY_MS = 48 * 60 * 60_000
const MIN_ROW_ATTEMPTS = 3
const PAGE_SOURCE = 'meta_leadforms_page'
const FORM_SOURCE = 'meta_leadforms'
const PAGE_ID_WHITESPACE = '\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF'

type CursorKey = Pick<typeof syncCursors.$inferInsert, 'companyId' | 'source' | 'sourceKey'>
type CursorValues = Pick<typeof syncCursors.$inferInsert,
  'newestSyncedAt' | 'newestSyncedId' | 'backfillBeforeAt' | 'backfillBeforeId' | 'lastRunAt'>
type FailedRow = {
  submittedAt: number | null
  firstFailureAt: number
  attempts?: number
  expired?: boolean
  phonePending?: { adId: string | null }
}

class MetaLeadPageChanged extends Error {}

async function pageIsExclusive(companyId: number, pageId: string) {
  const owners = await db.select({ companyId: settings.companyId }).from(settings).where(and(
    eq(settings.metaLeadsEnabled, true),
    sql`btrim(${settings.metaLeadsPageId}, ${PAGE_ID_WHITESPACE}) = ${pageId}`,
  )).limit(2)
  return owners.length === 1 && owners[0].companyId === companyId
}

async function importedByAnotherCompany(companyId: number, leadgenId: string) {
  const { rows: [row] } = await db.execute<{ imported: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${recoveryLeads}
      WHERE ${recoveryLeads.metaLeadgenId} = ${leadgenId}
        AND ${recoveryLeads.companyId} <> ${companyId}
    ) OR EXISTS (
      SELECT 1 FROM ${sacAuditEvents}
      WHERE ${sacAuditEvents.referenceId} = ${leadgenId}
        AND ${sacAuditEvents.referenceType} = 'meta_leadgen'
        AND ${sacAuditEvents.type} = 'lead_form_submitted'
        AND ${sacAuditEvents.companyId} <> ${companyId}
    ) AS imported
  `)
  return row.imported
}

async function loadCursor(key: CursorKey) {
  const [cursor] = await db.select().from(syncCursors).where(and(
    eq(syncCursors.companyId, key.companyId),
    eq(syncCursors.source, key.source),
    eq(syncCursors.sourceKey, key.sourceKey),
  ))
  return cursor
}

async function saveCursor(key: CursorKey, values: CursorValues, now: number) {
  const update = { ...values, updatedAt: new Date(now) }
  await db.insert(syncCursors).values({ ...key, ...update }).onConflictDoUpdate({
    target: [syncCursors.companyId, syncCursors.source, syncCursors.sourceKey],
    set: update,
  })
}

function reportError(companyId: number, pageId: string, formId: string | null, kind: string) {
  console.warn('[cron/sync-meta-leadforms]', { companyId, pageId, formId, kind })
}

/** A rota serializa execuções para que dois lotes não disputem o mesmo cursor. */
export async function runMetaLeadFormsCron({ deadlineMs, now = Date.now, notificationRound }: {
  deadlineMs: number
  now?: () => number
  notificationRound?: NewLeadNotificationRound
}) {
  const timeLeft = () => deadlineMs - now()
  const notifications = notificationRound ?? new NewLeadNotificationRound()
  const summary = { companies: 0, forms: 0, created: 0, enriched: 0, duplicates: 0, noPhone: 0,
    skippedRows: 0, expiredRows: 0, errors: 0, partial: false }

  function markError(companyId: number, pageId: string, formId: string | null, kind: string) {
    summary.errors += 1
    summary.partial = true
    reportError(companyId, pageId, formId, kind)
  }

  async function syncForm(companyId: number, pageId: string, token: string, form: MetaLeadForm) {
    const key = { companyId, source: FORM_SOURCE, sourceKey: `${pageId}:${form.id}` }
    const cursor = await loadCursor(key)
    const since = cursor?.newestSyncedAt ?? null
    // Sem fronteira confirmada, a varredura ainda é histórica. A marca de
    // fase independe do cursor opaco, que a Meta pode expirar entre rodadas.
    const historical = !since
    // Campos do cursor do formulário: marca confirmada, falhas por ID, maior data
    // da primeira página e posição opaca da varredura atual, respectivamente.
    const failures: Record<string, FailedRow> = cursor?.newestSyncedId ? JSON.parse(cursor.newestSyncedId) : {}
    // Cursores anteriores não guardavam a marca da primeira página.
    let after = cursor?.newestSyncedId ? cursor.backfillBeforeId : null
    let firstPageMax = after ? cursor?.backfillBeforeAt ?? null : null
    // Mantém o filtro que originou o cursor opaco também nas próximas execuções.
    // Cursores antigos, sem lastRunAt, foram iniciados com o filtro original.
    const scanStartedAt = after ? cursor?.lastRunAt ?? null : new Date(now())
    const scanSince = since && scanStartedAt && form.phoneKeys?.length
      ? new Date(Math.min(since.getTime(), scanStartedAt.getTime() - ROW_RETRY_MS))
      : since
    const scope = { companyId, pageId, formId: form.id, source: 'meta_leadgen', platform: 'sac' } as const

    async function canImport(leadgenId: string) {
      if (await importedByAnotherCompany(companyId, leadgenId)) {
        reportError(companyId, pageId, form.id, 'ja-importado-outra-empresa')
        delete failures[leadgenId]
        return false
      }
      if (!(await pageIsExclusive(companyId, pageId))) throw new MetaLeadPageChanged()
      return true
    }

    function skipRow(rowKey: string, submittedAt: number | null, kind: string) {
      const failure = failures[rowKey] ??= { submittedAt, firstFailureAt: now() }
      failure.submittedAt ??= submittedAt
      failure.attempts = (failure.attempts ?? 0) + 1
      summary.skippedRows += 1
      if (!failure.phonePending && failure.attempts >= MIN_ROW_ATTEMPTS && now() - failure.firstFailureAt >= ROW_RETRY_MS) {
        failure.expired = true
        summary.expiredRows += 1
        reportError(companyId, pageId, form.id, 'lead-retry-expired')
        return
      }
      markError(companyId, pageId, form.id, kind)
    }

    for (let page = 0; page < MAX_PAGES_PER_FORM && timeLeft() > 0; page++) {
      let batch
      try {
        batch = await fetchMetaFormLeads(form.id, scanSince, { token, after, timeLeft })
      } catch (error) {
        if (error instanceof MetaGraphError && error.kind === 'invalid-cursor') {
          // Se o cursor opaco expirar, recomeça na fronteira já concluída.
          await saveCursor(key, {
            backfillBeforeId: null,
            backfillBeforeAt: firstPageMax ?? cursor?.backfillBeforeAt ?? new Date(0),
          }, now())
        }
        throw error
      }
      const fromStart = !after
      for (const row of batch.entries) {
        if (timeLeft() <= 0) return
        const { id, submittedAt } = metaFormLeadPosition(row)
        const time = submittedAt?.getTime() ?? null
        if (fromStart && submittedAt && (!firstPageMax || submittedAt > firstPageMax)) firstPageMax = submittedAt
        const rowKey = id ?? `incompleto:${time ?? 'sem-data'}`
        const lead = parseMetaFormLead(row, form)
        if (!lead) {
          skipRow(rowKey, time, 'partial-lead')
          continue
        }
        try {
          if (!(await canImport(lead.leadgenId))) continue
          if (timeLeft() <= 0) return
          const pendingPhone = form.phoneKeys?.length && !normalizeLeadFormContact(lead).phone && !isMetaTestLead(lead)
          if (pendingPhone && now() - lead.submittedAt.getTime() < ROW_RETRY_MS) {
            failures[rowKey] = { submittedAt: lead.submittedAt.getTime(), firstFailureAt: now(), phonePending: { adId: lead.adId } }
            summary.skippedRows += 1
            markError(companyId, pageId, form.id, 'phone-pending')
            continue
          }
          if (!pendingPhone && failures[rowKey]?.phonePending) delete failures[rowKey]
          const result = await ingestLeadFormSubmission({
            ...lead, ...scope, formName: form.name,
          }, historical ? false : notifications)
          if (result.status === 'created') summary.created += 1
          if (result.status === 'enriched') summary.enriched += 1
          if (result.status === 'duplicate') summary.duplicates += 1
          if (result.status === 'skipped' && result.reason === 'sem-telefone') summary.noPhone += 1
          delete failures[rowKey]
        } catch (error) {
          if (error instanceof MetaLeadPageChanged) throw error
          skipRow(rowKey, time, 'ingest-failed')
        }
      }
      if (timeLeft() <= 0) return
      after = batch.after
      if (after) {
        await saveCursor(key, { backfillBeforeId: after, backfillBeforeAt: firstPageMax ?? new Date(0),
          lastRunAt: scanStartedAt, newestSyncedId: JSON.stringify(failures) }, now())
        continue
      }

      // Só confirma após alcançar o fim. Páginas retomadas não alteram a
      // marca capturada no início, mesmo quando chegam com datas mais novas.
      const completedAt = now()
      for (const [leadgenId, failure] of Object.entries(failures)) {
        if (!failure.phonePending || failure.submittedAt === null || completedAt - failure.submittedAt < ROW_RETRY_MS) continue
        if (timeLeft() <= 0) return
        try {
          if (!(await canImport(leadgenId))) continue
          if (timeLeft() <= 0) return
          const result = await ingestLeadFormSubmission({
            ...scope, leadgenId, adId: failure.phonePending.adId,
          })
          if (result.status === 'skipped' && result.reason === 'sem-telefone') summary.noPhone += 1
          delete failures[leadgenId]
        } catch (error) {
          if (error instanceof MetaLeadPageChanged) throw error
          skipRow(leadgenId, failure.submittedAt, 'ingest-failed')
        }
      }
      let watermark = Math.max(since?.getTime() ?? -Infinity,
        firstPageMax ? firstPageMax.getTime() - REPLAY_OVERLAP_MS : -Infinity)
      for (const failure of Object.values(failures)) {
        if (!failure.expired) {
          watermark = Math.min(watermark, failure.submittedAt ?? since?.getTime() ?? -Infinity)
        }
      }
      for (const [rowKey, failure] of Object.entries(failures)) {
        if (failure.submittedAt !== null &&
            Math.floor(watermark / 1000) > Math.floor(failure.submittedAt / 1000)) delete failures[rowKey]
      }
      await saveCursor(key, {
        newestSyncedAt: Number.isFinite(watermark) ? new Date(watermark) : null,
        newestSyncedId: JSON.stringify(failures), backfillBeforeId: null, backfillBeforeAt: null,
      }, completedAt)
      return
    }
    summary.partial = true
  }

  const active = await db.select({
    companyId: settings.companyId,
    pageId: settings.metaLeadsPageId,
    token: settings.metaLeadsPageAccessToken,
  }).from(settings).leftJoin(syncCursors, and(
    eq(syncCursors.companyId, settings.companyId),
    eq(syncCursors.source, PAGE_SOURCE),
    eq(syncCursors.sourceKey, sql`btrim(${settings.metaLeadsPageId})`),
  )).where(eq(settings.metaLeadsEnabled, true))
    .orderBy(sql`${syncCursors.lastRunAt} asc nulls first`, settings.companyId)

  const configs = active.map(config => ({ ...config, pageId: normalizeMetaLeadPageId(config.pageId), token: config.token?.trim() }))
  const pageCounts = new Map<string, number>()
  for (const { pageId } of configs) {
    if (pageId) pageCounts.set(pageId, (pageCounts.get(pageId) ?? 0) + 1)
  }
  for (const { companyId, pageId, token } of configs) {
    if (!pageId) continue
    if ((pageCounts.get(pageId) ?? 0) > 1) {
      markError(companyId, pageId, null, 'pagina-ambigua')
      continue
    }
    if (timeLeft() <= 0 || !token || !shouldWriteSettingsField('metaLeadsPageAccessToken', token)) continue
    summary.companies += 1

    const key = { companyId, source: PAGE_SOURCE, sourceKey: pageId }
    try {
      const cursor = await loadCursor(key)
      let after = cursor?.backfillBeforeId ?? null
      let lastForm = cursor?.newestSyncedId ?? null
      const visited = new Set<string>()
      const formListCursors = new Set<string | null>([after])
      await saveCursor(key, { lastRunAt: new Date(now()) }, now())
      while (timeLeft() > 0) {
        const batch = await fetchMetaLeadForms(pageId, { token, after, timeLeft })
        const start = lastForm ? batch.forms.findIndex(form => form?.id === lastForm) + 1 : 0
        for (const form of batch.forms.slice(start)) {
          if (timeLeft() <= 0) break
          if (!form) {
            markError(companyId, pageId, null, 'invalid-form')
            continue
          }
          if (visited.has(form.id)) continue
          visited.add(form.id)
          summary.forms += 1
          try {
            await syncForm(companyId, pageId, token, form)
          } catch (error) {
            if (error instanceof MetaLeadPageChanged) throw error
            if (timeLeft() > 0) markError(companyId, pageId, form.id,
              error instanceof MetaGraphError ? error.kind : 'sync-failed')
          }
          if (timeLeft() <= 0) break
          await saveCursor(key, { newestSyncedId: form.id }, now())
        }

        if (timeLeft() <= 0) break
        if (batch.after && formListCursors.has(batch.after)) throw new MetaGraphError('invalid-cursor')
        after = batch.after
        lastForm = null
        await saveCursor(key, { backfillBeforeId: after, newestSyncedId: null }, now())
        if (!after) break
        formListCursors.add(after)
      }
    } catch (error) {
      if (error instanceof MetaLeadPageChanged) {
        markError(companyId, pageId, null, 'pagina-ambigua')
        continue
      }
      if (error instanceof MetaGraphError && error.kind === 'invalid-cursor') {
        await saveCursor(key, { backfillBeforeId: null, newestSyncedId: null }, now()).catch(() => {})
      }
      if (timeLeft() > 0) markError(companyId, pageId, null,
        error instanceof MetaGraphError ? error.kind : 'sync-failed')
    }
  }
  if (timeLeft() <= 0) summary.partial = true
  if (!notificationRound) await notifications.flush()
  return summary
}
