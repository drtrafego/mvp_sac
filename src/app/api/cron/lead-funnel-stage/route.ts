export const dynamic = 'force-dynamic'
export const maxDuration = 30

import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import {
  releaseLeadFunnelStageLock,
  runLeadFunnelStageJob,
  tryAcquireLeadFunnelStageLock,
} from '@/lib/lead-funnel-stage-job'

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

  const lockClient = await tryAcquireLeadFunnelStageLock()
  if (!lockClient) {
    return NextResponse.json({ ok: true, skipped: 'already_running' })
  }

  try {
    const summary = await runLeadFunnelStageJob()
    return NextResponse.json({ ok: true, ...summary })
  } catch (error) {
    console.error(
      '[cron/lead-funnel-stage] Erro ao promover leads mornos:',
      error instanceof Error ? error.message : String(error),
    )
    return NextResponse.json({ ok: false, error: 'Erro ao promover leads mornos' }, { status: 500 })
  } finally {
    await releaseLeadFunnelStageLock(lockClient)
  }
}
