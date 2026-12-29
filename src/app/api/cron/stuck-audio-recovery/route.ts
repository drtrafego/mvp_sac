export const dynamic = 'force-dynamic'
export const maxDuration = 60

import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import {
  releaseStuckAudioRecoveryLock,
  runStuckAudioRecoveryJob,
  tryAcquireStuckAudioRecoveryLock,
} from '@/lib/stuck-audio-recovery-job'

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

  const lockClient = await tryAcquireStuckAudioRecoveryLock()
  if (!lockClient) {
    return NextResponse.json({ ok: true, skipped: 'already_running' })
  }

  try {
    const summary = await runStuckAudioRecoveryJob()
    return NextResponse.json({ ok: true, ...summary })
  } catch (error) {
    console.error(
      '[cron/stuck-audio-recovery] Erro ao reprocessar áudios travados:',
      error instanceof Error ? error.message : String(error),
    )
    return NextResponse.json({ ok: false, error: 'Erro ao reprocessar áudios travados' }, { status: 500 })
  } finally {
    await releaseStuckAudioRecoveryLock(lockClient)
  }
}
