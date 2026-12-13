export const dynamic = 'force-dynamic'
export const maxDuration = 60

import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import {
  releaseSheetsSyncLock,
  runSheetsSyncCron,
  sanitizeSyncError,
  SHEETS_CRON_BUDGET_MS,
  tryAcquireSheetsSyncLock,
} from '@/lib/sheets-sync'

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret) {
    return NextResponse.json({ error: 'CRON_SECRET não configurado' }, { status: 500 })
  }

  const auth = req.headers.get('Authorization') ?? ''
  if (!safeEqual(auth, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const deadlineMs = Date.now() + SHEETS_CRON_BUDGET_MS
  let lockClient: Awaited<ReturnType<typeof tryAcquireSheetsSyncLock>> = null
  try {
    lockClient = await tryAcquireSheetsSyncLock()
    if (!lockClient) {
      return NextResponse.json({ ok: true, skipped: 'already_running' })
    }
    const summary = await runSheetsSyncCron({ deadlineMs })
    return NextResponse.json({ ok: true, ...summary })
  } catch (error) {
    console.error(
      '[cron/sync-sheets] Erro ao sincronizar planilhas Google:',
      sanitizeSyncError(error),
    )
    return NextResponse.json(
      { ok: false, error: 'Erro ao sincronizar planilhas Google' },
      { status: 500 },
    )
  } finally {
    if (lockClient) await releaseSheetsSyncLock(lockClient)
  }
}
