import { NextRequest, NextResponse } from 'next/server'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@/lib/db'
import { recoveryLeads, sacAuditEvents } from '@/lib/db/schema'
import { AuthError, ForbiddenError, forbiddenResponse, requireCompanyRole } from '@/lib/auth'

const MAX_SELECTED_LEADS = 5000

type FailedLead = { leadId: number; error: string }

const GENERIC_DELETE_ERROR = 'Não foi possível excluir este lead.'

function unauthorized(error: unknown): boolean {
  return error instanceof AuthError || (typeof error === 'object' && error !== null && 'status' in error && error.status === 401)
}

function forbidden(error: unknown): boolean {
  return error instanceof ForbiddenError || (typeof error === 'object' && error !== null && 'status' in error && error.status === 403)
}

function invalidSelection(message: string): NextResponse {
  return NextResponse.json({ error: message }, { status: 400 })
}

/**
 * Removes only the explicitly selected leads. Filter-wide selection is
 * intentionally not supported here: deletion must never silently expand from
 * the visible page to every lead matching a filter.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const body = await req.json().catch(() => null) as Record<string, unknown> | null
    if (!body) return invalidSelection('Body inválido.')

    if (body.mode === 'filter' || body.filter !== undefined || body.selectAllFilter !== undefined) {
      return invalidSelection('A exclusão em lote exige IDs explícitos; seleção por filtro não é permitida.')
    }

    if (!Array.isArray(body.leadIds) || body.leadIds.length === 0 || body.leadIds.length > MAX_SELECTED_LEADS) {
      return invalidSelection(`Selecione de 1 a ${MAX_SELECTED_LEADS} leads explícitos.`)
    }

    const ids = [...new Set(body.leadIds)]
    if (ids.some(id => !Number.isInteger(id) || id <= 0 || !Number.isSafeInteger(id))) {
      return invalidSelection('A seleção contém IDs de lead inválidos.')
    }

    const uniqueIds = ids as number[]
    const rows = await db
      .select({ id: recoveryLeads.id })
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, company.id), inArray(recoveryLeads.id, uniqueIds)))

    if (rows.length !== uniqueIds.length) {
      return invalidSelection('Um ou mais leads não existem ou não pertencem à empresa selecionada. Nenhum lead foi excluído.')
    }

    const deletedIds: number[] = []
    const failed: FailedLead[] = []

    // neon-http does not expose a transaction wrapper in this project. Each
    // delete is independently tenant-scoped so one FK or network failure is
    // reported without claiming success for the remaining IDs.
    for (const leadId of uniqueIds) {
      try {
        const [deleted] = await db
          .delete(recoveryLeads)
          .where(and(eq(recoveryLeads.id, leadId), eq(recoveryLeads.companyId, company.id)))
          .returning({ id: recoveryLeads.id })

        if (!deleted) {
          failed.push({ leadId, error: 'Lead não encontrado ou não pertence a esta empresa.' })
        } else {
          deletedIds.push(deleted.id)
        }
      } catch (error) {
        console.error('[API /leads/bulk-delete lead]', error instanceof Error ? error.message : error)
        failed.push({ leadId, error: GENERIC_DELETE_ERROR })
      }
    }

    const actorName = user?.displayName || user?.primaryEmail?.split('@')[0] || 'humano'
    let warning: string | undefined
    try {
      await db.insert(sacAuditEvents).values({
        companyId: company.id,
        actorType: 'human',
        actorId: user?.id ? String(user.id) : null,
        actorName,
        type: 'leads_bulk_deleted',
        referenceType: 'leads_bulk_delete',
        payload: {
          requestedCount: body.leadIds.length,
          uniqueCount: uniqueIds.length,
          duplicateCount: body.leadIds.length - uniqueIds.length,
          deletedCount: deletedIds.length,
          failedCount: failed.length,
          deletedLeadIds: deletedIds,
          failedLeadIds: failed.map(item => item.leadId),
        },
      })
    } catch (error) {
      warning = 'Leads excluídos, mas não foi possível registrar a auditoria desta operação.'
      console.error('[API /leads/bulk-delete audit]', error instanceof Error ? error.message : error)
    }

    const status = failed.length === 0 ? 200 : deletedIds.length > 0 ? 207 : 500
    return NextResponse.json({
      ok: deletedIds.length > 0,
      requestedCount: body.leadIds.length,
      uniqueCount: uniqueIds.length,
      duplicateCount: body.leadIds.length - uniqueIds.length,
      deletedCount: deletedIds.length,
      deletedLeadIds: deletedIds,
      failed,
      ...(warning ? { warning } : {}),
    }, { status })
  } catch (error) {
    if (unauthorized(error)) return NextResponse.json({ error: 'Não autorizado' }, { status: 401 })
    if (forbidden(error)) return forbiddenResponse()
    console.error('[API /leads/bulk-delete]', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Não foi possível excluir os leads selecionados.' }, { status: 500 })
  }
}
