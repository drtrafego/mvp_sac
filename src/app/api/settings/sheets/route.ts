import { NextRequest, NextResponse } from 'next/server'
import { desc, eq } from 'drizzle-orm'
import { AuthError, ForbiddenError, forbiddenResponse, requireCompanyRole } from '@/lib/auth'
import { db } from '@/lib/db'
import { sheetsIntegrations } from '@/lib/db/schema'
import {
  extractSpreadsheetId,
  getSheetsServiceAccountEmail,
  getSpreadsheetMeta,
  isGoogleSheetsConfigured,
} from '@/lib/google-sheets'
import {
  authorizedSpreadsheetIds,
  isSpreadsheetAuthorized,
  publicSheetIntegration,
  sanitizeSyncError,
  SHEET_ACCESS_CONFLICT,
  SHEET_ACCESS_DENIED,
} from '@/lib/sheets-sync'

export const dynamic = 'force-dynamic'

function normalizeSheetName(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'string') return { ok: false, error: 'Nome da aba inválido.' }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }
  if (trimmed.length > 150) return { ok: false, error: 'Nome da aba deve ter no máximo 150 caracteres.' }
  return { ok: true, value: trimmed }
}

export async function GET(): Promise<NextResponse> {
  try {
    const { company, role } = await requireCompanyRole('admin')
    const integrations = await db
      .select()
      .from(sheetsIntegrations)
      .where(eq(sheetsIntegrations.companyId, company.id))
      .orderBy(desc(sheetsIntegrations.createdAt), desc(sheetsIntegrations.id))

    const authorizedIds = authorizedSpreadsheetIds(company.id)
    return NextResponse.json({
      serviceAccountEmail: role === 'admin' ? getSheetsServiceAccountEmail() : null,
      configured: isGoogleSheetsConfigured(),
      hasAuthorizedSpreadsheets: authorizedIds.size > 0,
      integrations: integrations.map(item => publicSheetIntegration(item, authorizedIds.has(item.spreadsheetId))),
    })
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
    }
    if (error instanceof ForbiddenError) {
      return forbiddenResponse('Apenas administradores da empresa podem gerenciar planilhas Google.')
    }
    console.error('[settings/sheets GET]', sanitizeSyncError(error))
    return NextResponse.json({ error: 'Não foi possível carregar as integrações de planilha.' }, { status: 500 })
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const raw: unknown = await req.json().catch(() => null)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return NextResponse.json({ error: 'Envie os dados da planilha.' }, { status: 400 })
    }
    const body = raw as Record<string, unknown>

    if (typeof body.spreadsheetUrl !== 'string' || !body.spreadsheetUrl.trim()) {
      return NextResponse.json({ error: 'Informe o link ou ID da planilha do Google Sheets.' }, { status: 400 })
    }

    const spreadsheetId = extractSpreadsheetId(body.spreadsheetUrl)
    if (!spreadsheetId) {
      return NextResponse.json({ error: 'Link ou ID da planilha do Google Sheets inválido.' }, { status: 400 })
    }

    const sheetNameRes = normalizeSheetName(body.sheetName)
    if (!sheetNameRes.ok) {
      return NextResponse.json({ error: sheetNameRes.error }, { status: 400 })
    }
    const sheetName = sheetNameRes.value
    if (!isSpreadsheetAuthorized(company.id, spreadsheetId)) {
      return NextResponse.json({ error: SHEET_ACCESS_DENIED }, { status: 403 })
    }

    const [integration] = await db.insert(sheetsIntegrations)
      .values({ companyId: company.id, spreadsheetId, sheetName })
      .onConflictDoNothing()
      .returning()
    if (!integration) {
      return NextResponse.json({ error: SHEET_ACCESS_CONFLICT }, { status: 409 })
    }

    if (isGoogleSheetsConfigured()) {
      try {
        const meta = await getSpreadsheetMeta(spreadsheetId, AbortSignal.timeout(5_000))
        await db.update(sheetsIntegrations).set({ title: meta.title }).where(eq(sheetsIntegrations.id, integration.id))
        integration.title = meta.title
      } catch {
        // A conexão pode ser cadastrada antes do compartilhamento com a conta de serviço.
      }
    }

    return NextResponse.json({ ok: true, integration: publicSheetIntegration(integration) }, { status: 201 })
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
    }
    if (error instanceof ForbiddenError) {
      return forbiddenResponse('Apenas administradores da empresa podem adicionar planilhas Google.')
    }
    console.error('[settings/sheets POST]', sanitizeSyncError(error))
    return NextResponse.json({ error: 'Não foi possível salvar a integração de planilha.' }, { status: 500 })
  }
}
