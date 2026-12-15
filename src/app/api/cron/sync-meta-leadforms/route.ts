export const dynamic = 'force-dynamic'
export const maxDuration = 60

import { after, NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'node:crypto'
import postgres from 'postgres'
import { ensureMetaLeadFormsSettingsReady } from '@/lib/db'
import { META_LEADFORMS_BUDGET_MS, runMetaLeadFormsCron } from '@/lib/meta-leadforms-sync'
import { NewLeadNotificationRound } from '@/lib/notify-lead'

const CRON_LOCK_KEY = 77422004

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const cronSecret = process.env.CRON_SECRET
  const auth = req.headers.get('Authorization') ?? ''
  if (!cronSecret || !safeEqual(auth, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const deadlineMs = Date.now() + META_LEADFORMS_BUDGET_MS
  const notificationRound = new NewLeadNotificationRound()
  let lockClient: ReturnType<typeof postgres> | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  try {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL não configurado')
    lockClient = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 5, prepare: false })
    const work = lockClient.begin(async transaction => {
      await transaction`SET LOCAL statement_timeout = '50s'`
      await transaction`SET LOCAL lock_timeout = '50s'`
      // Enquanto o Neon executa a coleta, esta conexão fica ociosa na transação.
      await transaction`SET LOCAL idle_in_transaction_session_timeout = '50s'`
      const [row] = await transaction<{ locked: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(${CRON_LOCK_KEY}) AS locked
      `
      if (!row?.locked) return NextResponse.json({ ok: true, skipped: 'already_running' })

      if (timedOut || Date.now() >= deadlineMs) return NextResponse.json({ ok: true, partial: true })
      await ensureMetaLeadFormsSettingsReady()
      if (timedOut || Date.now() >= deadlineMs) return NextResponse.json({ ok: true, partial: true })
      const summary = await runMetaLeadFormsCron({ deadlineMs, notificationRound })
      return NextResponse.json({ ok: true, ...summary })
    })
    const response = await Promise.race([
      work,
      new Promise<null>(resolve => {
        timeout = setTimeout(() => resolve(null), 50_000)
      }),
    ])
    if (response) return response
    timedOut = true
    return NextResponse.json({ ok: false, partial: true, error: 'Tempo limite da sincronização de formulários Meta' }, { status: 504 })
  } catch {
    console.error('[cron/sync-meta-leadforms] Falha na sincronização de formulários.')
    return NextResponse.json({ ok: false, error: 'Erro ao sincronizar formulários Meta' }, { status: 500 })
  } finally {
    clearTimeout(timeout)
    const closing = lockClient?.end({ timeout: timedOut ? 0 : 1 }).catch(() => {})
    if (!timedOut) await closing
    if (notificationRound.hasLeads) after(() => notificationRound.flush())
  }
}
