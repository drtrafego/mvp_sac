import { NextRequest, NextResponse } from 'next/server'
import { and, eq } from 'drizzle-orm'
import { AuthError, ForbiddenError, forbiddenResponse, requireCompanyRole } from '@/lib/auth'
import { db } from '@/lib/db'
import { sheetsIntegrations } from '@/lib/db/schema'
import {
  deleteSheetIntegration, publicSheetIntegration, releaseSheetsSyncLock, sanitizeSyncError, tryAcquireSheetsSyncLock,
} from '@/lib/sheets-sync'

export const dynamic = 'force-dynamic'

function parseIntegrationId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null
  const num = Number(raw)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const { id: rawId } = await context.params
    const integrationId = parseIntegrationId(rawId)
    if (!integrationId) {
      return NextResponse.json({ error: 'ID de integração inválido.' }, { status: 400 })
    }

    const raw: unknown = await req.json().catch(() => null)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return NextResponse.json({ error: 'Corpo da requisição inválido.' }, { status: 400 })
    }
    const body = raw as Record<string, unknown>
    if (typeof body.isActive !== 'boolean') {
      return NextResponse.json({ error: 'Informe isActive como booleano.' }, { status: 400 })
    }

    const [updated] = await db
      .update(sheetsIntegrations)
      .set({ isActive: body.isActive, updatedAt: new Date() })
      .where(
        and(
          eq(sheetsIntegrations.id, integrationId),
          eq(sheetsIntegrations.companyId, company.id),
        ),
      )
      .returning()

    if (!updated) {
      return NextResponse.json({ error: 'Integração de planilha não encontrada.' }, { status: 404 })
    }

    return NextResponse.json({ ok: true, integration: publicSheetIntegration(updated) })
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
    }
    if (error instanceof ForbiddenError) {
      return forbiddenResponse('Apenas administradores da empresa podem alterar planilhas.')
    }
    console.error('[settings/sheets/[id] PATCH]', sanitizeSyncError(error))
    return NextResponse.json({ error: 'Não foi possível atualizar a integração de planilha.' }, { status: 500 })
  }
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const { id: rawId } = await context.params
    const integrationId = parseIntegrationId(rawId)
    if (!integrationId) {
      return NextResponse.json({ error: 'ID de integração inválido.' }, { status: 400 })
    }

    const lockClient = await tryAcquireSheetsSyncLock()
    if (!lockClient) {
      return NextResponse.json({ error: 'Já existe uma sincronização em andamento.' }, { status: 409 })
    }
    let deleted
    try {
      deleted = await deleteSheetIntegration(company.id, integrationId)
    } finally {
      await releaseSheetsSyncLock(lockClient)
    }

    if (!deleted) {
      return NextResponse.json({ error: 'Integração de planilha não encontrada.' }, { status: 404 })
    }

    return NextResponse.json({ ok: true, deletedId: deleted.id })
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
    }
    if (error instanceof ForbiddenError) {
      return forbiddenResponse('Apenas administradores da empresa podem remover planilhas.')
    }
    console.error('[settings/sheets/[id] DELETE]', sanitizeSyncError(error))
    return NextResponse.json({ error: 'Não foi possível remover a integração de planilha.' }, { status: 500 })
  }
}
