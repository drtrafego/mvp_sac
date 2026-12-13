import { NextRequest, NextResponse } from 'next/server'
import { and, eq } from 'drizzle-orm'
import { AuthError, ForbiddenError, forbiddenResponse, requireCompanyRole } from '@/lib/auth'
import { db } from '@/lib/db'
import { sheetsIntegrations } from '@/lib/db/schema'
import { extractSpreadsheetId } from '@/lib/google-sheets'
import {
  authorizedSpreadsheetIds, isSpreadsheetAuthorized, releaseSheetsSyncLock, sanitizeSyncError, SHEET_ACCESS_CONFLICT,
  SHEET_ACCESS_DENIED, SHEETS_CRON_BUDGET_MS, syncCompanyIntegrations, syncSingleIntegration,
  tryAcquireSheetsSyncLock,
} from '@/lib/sheets-sync'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')

    const raw: unknown = await req.json().catch(() => ({}))
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {}

    const rawSheetId = body.spreadsheetId ?? body.spreadsheetUrl
    const spreadsheetId = typeof rawSheetId === 'string' ? extractSpreadsheetId(rawSheetId) : null
    if (rawSheetId !== undefined && !spreadsheetId) {
      return NextResponse.json({ ok: false, error: 'ID de planilha inválido.' }, { status: 400 })
    }
    if (spreadsheetId && !isSpreadsheetAuthorized(company.id, spreadsheetId)) {
      return NextResponse.json({ ok: false, error: SHEET_ACCESS_DENIED }, { status: 403 })
    }

    const rawIntegrationId = body.integrationId
    const id = rawIntegrationId == null ? null : Number(rawIntegrationId)
    if (id !== null && (!Number.isSafeInteger(id) || id <= 0)) {
      return NextResponse.json({ ok: false, error: 'ID de integração inválido.' }, { status: 400 })
    }

    const syncAll = id === null && !spreadsheetId
    if (syncAll && !authorizedSpreadsheetIds(company.id).size) {
      return NextResponse.json({ ok: false, error: SHEET_ACCESS_DENIED }, { status: 403 })
    }

    const deadlineMs = Date.now() + SHEETS_CRON_BUDGET_MS
    const lockClient = await tryAcquireSheetsSyncLock()
    if (!lockClient) {
      return NextResponse.json({ ok: false, error: 'Já existe uma sincronização em andamento.' }, { status: 409 })
    }
    try {
      if (syncAll) {
        const result = await syncCompanyIntegrations(company.id, { deadlineMs })
        return NextResponse.json(result, { status: result.status ?? 200 })
      }

      const [integration, anotherTab] = await db.select().from(sheetsIntegrations)
        .where(and(
          eq(sheetsIntegrations.companyId, company.id),
          id === null ? undefined : eq(sheetsIntegrations.id, id),
          spreadsheetId ? eq(sheetsIntegrations.spreadsheetId, spreadsheetId) : undefined,
        ))
        .limit(2)
      if (!integration) {
        return NextResponse.json({ ok: false, error: 'Integração de planilha não encontrada.' }, { status: 404 })
      }
      if (anotherTab) {
        return NextResponse.json({ ok: false, error: SHEET_ACCESS_CONFLICT }, { status: 409 })
      }
      const result = await syncSingleIntegration(integration, { deadlineMs })
      return NextResponse.json(result, { status: result.status ?? 200 })
    } finally {
      await releaseSheetsSyncLock(lockClient)
    }
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
    }
    if (error instanceof ForbiddenError) {
      return forbiddenResponse('Apenas administradores da empresa podem sincronizar planilhas.')
    }
    console.error('[settings/sheets/sync POST]', sanitizeSyncError(error))
    return NextResponse.json(
      { ok: false, created: 0, skipped: 0, conflicts: 0, total: 0, error: 'Não foi possível sincronizar as planilhas.' },
      { status: 500 },
    )
  }
}
