export const dynamic = 'force-dynamic'
export const maxDuration = 60

import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import {
  AD_ATTRIBUTION_CRON_BATCH_LIMIT,
  releaseAdAttributionLock,
  runAdAttributionJob,
  tryAcquireAdAttributionLock,
} from '@/lib/ad-attribution-job'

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

  const lockClient = await tryAcquireAdAttributionLock()
  if (!lockClient) {
    return NextResponse.json({ ok: true, skipped: 'already_running' })
  }

  try {
    const summary = await runAdAttributionJob({ limit: AD_ATTRIBUTION_CRON_BATCH_LIMIT })
    return NextResponse.json({ ok: true, ...summary })
  } catch (error) {
    console.error(
      '[cron/resolve-ad-attribution] Erro ao resolver atribuição de anúncios:',
      error instanceof Error ? error.message : String(error),
    )
    return NextResponse.json({ ok: false, error: 'Erro ao resolver atribuição de anúncios' }, { status: 500 })
  } finally {
    await releaseAdAttributionLock(lockClient)
  }
}
