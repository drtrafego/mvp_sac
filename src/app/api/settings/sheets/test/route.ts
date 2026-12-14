import { NextRequest, NextResponse } from 'next/server'
import { AuthError, ForbiddenError, forbiddenResponse, requireCompanyRole } from '@/lib/auth'
import {
  extractSpreadsheetId,
  fetchSheetData,
  GoogleSheetsError,
  isGoogleSheetsConfigured,
} from '@/lib/google-sheets'
import { SHEET_SHARING_REQUIRED, SHEETS_COMPANY_CHANGED } from '@/lib/sheets-messages'
import {
  buildSheetRange, isSpreadsheetAuthorized, mappedSheetHeaders, parseSheetRows, sanitizeSyncError,
  SHEET_ACCESS_DENIED,
} from '@/lib/sheets-sync'

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('platform_admin')

    const raw: unknown = req.body === null ? {} : await req.json().catch(() => null)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return NextResponse.json({ ok: false, error: 'Envie o link ou ID da planilha para testar.' }, { status: 400 })
    }
    const body = raw as Record<string, unknown>
    if (body.companyId !== company.id) {
      return NextResponse.json({ ok: false, error: SHEETS_COMPANY_CHANGED }, { status: 409 })
    }

    if (typeof body.spreadsheetUrl !== 'string' || !body.spreadsheetUrl.trim()) {
      return NextResponse.json({ ok: false, error: 'Informe o link ou ID da planilha do Google Sheets.' }, { status: 400 })
    }

    const spreadsheetId = extractSpreadsheetId(body.spreadsheetUrl)
    if (!spreadsheetId) {
      return NextResponse.json({ ok: false, error: 'Link ou ID da planilha do Google Sheets inválido.' }, { status: 400 })
    }

    const sheetName =
      typeof body.sheetName === 'string' && body.sheetName.trim()
        ? body.sheetName.trim()
        : null

    if (!await isSpreadsheetAuthorized(company.id, spreadsheetId)) {
      return NextResponse.json({ ok: false, error: SHEET_ACCESS_DENIED }, { status: 403 })
    }

    if (!isGoogleSheetsConfigured()) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Credenciais do Google Sheets não configuradas no servidor.',
        },
        { status: 503 },
      )
    }

    const rows = await fetchSheetData(spreadsheetId, buildSheetRange(sheetName), AbortSignal.timeout(15_000))
    return NextResponse.json({
      ok: true,
      leadsEncontrados: parseSheetRows(rows).length,
      cabecalhosMapeados: mappedSheetHeaders(rows[0] ?? []),
    })
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
    }
    if (error instanceof ForbiddenError) {
      return forbiddenResponse('Apenas administradores da plataforma podem testar conexões de planilha.')
    }
    if (error instanceof GoogleSheetsError) {
      switch (error.statusCode) {
        case 403:
          return NextResponse.json({
            ok: false, error: SHEET_SHARING_REQUIRED,
          }, { status: 403 })
        case 400:
          return NextResponse.json({ ok: false, error: 'Verifique o nome da aba.' }, { status: 400 })
        case 503:
          return NextResponse.json({ ok: false, error: 'Google Sheets indisponível.' }, { status: 503 })
        default:
          return NextResponse.json({ ok: false, error: 'Planilha inacessível.' }, { status: 422 })
      }
    }
    console.error('[settings/sheets/test POST]', sanitizeSyncError(error))
    return NextResponse.json(
      { ok: false, error: 'Não foi possível testar a conexão com a planilha.' },
      { status: 500 },
    )
  }
}
