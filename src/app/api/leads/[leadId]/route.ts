import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { recoveryLeads } from '@/lib/db/schema'
import { eq, and, ne, sql } from 'drizzle-orm'
import { requireCompany, requireCompanyRole, AuthError, ForbiddenError, forbiddenResponse } from '@/lib/auth'
import { buildFollowUpWrite, contextVersionBumpOnLeadChange, nullableDate, parseExpectedVersion, parseJobTitle, SacInputError } from '@/lib/sac-access'
import { followupDayToIso } from '@/lib/sac-followup-date'
import { EDITABLE_LEAD_SOURCES } from '@/lib/lead-origins'
import { formatBrazilianPhone } from '@/lib/phone'
import { stripSensitiveLeadFields } from '@/lib/whatsapp/ad-referral'
import { isCrmClosedConversionCompany, scheduleClosedStageConversion } from '@/lib/lead-stage-conversion'

type Params = { params: Promise<{ leadId: string }> }

function unauthorized(error: unknown): boolean {
  return error instanceof AuthError || (typeof error === 'object' && error !== null && 'status' in error && error.status === 401)
}

function forbidden(error: unknown): boolean {
  return error instanceof ForbiddenError || (typeof error === 'object' && error !== null && 'status' in error && error.status === 403)
}

export async function GET(_req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { leadId } = await params
  const id = parseInt(leadId)
  if (isNaN(id)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  const company = await requireCompany()

  const [lead] = await db
    .select()
    .from(recoveryLeads)
    .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, company.id)))

  if (!lead) return NextResponse.json({ error: 'Lead não encontrado' }, { status: 404 })

  return NextResponse.json(stripSensitiveLeadFields(lead))
}

export async function PATCH(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { leadId } = await params
  const id = parseInt(leadId)
  if (isNaN(id)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  const company = await requireCompany()

  const body = await req.json() as Record<string, unknown>
  const updateData: Record<string, unknown> = {
    updatedAt: new Date(),
  }

  if (body.stage !== undefined) updateData.pipelineStage = body.stage
  if (body.pipelineStage !== undefined) updateData.pipelineStage = body.pipelineStage
  if (body.status !== undefined) updateData.status = body.status
  if (body.name !== undefined) updateData.name = body.name ? String(body.name).trim() : null
  if (body.email !== undefined) updateData.email = body.email ? String(body.email).trim() : null
  if (body.company !== undefined) updateData.company = body.company ? String(body.company).trim() : null
  if (body.jobTitle !== undefined) {
    try {
      updateData.jobTitle = parseJobTitle(body.jobTitle)
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Cargo inválido.' },
        { status: error instanceof SacInputError ? error.status : 400 },
      )
    }
  }
  if (body.phone !== undefined) {
    const rawPhone = String(body.phone).trim()
    const normalizedPhone = rawPhone.startsWith('ig_') ? rawPhone : formatBrazilianPhone(rawPhone)
    if (!normalizedPhone || normalizedPhone.length < 8) return NextResponse.json({ error: 'Número de telefone inválido.' }, { status: 400 })
    const [conflictingLead] = await db
      .select({ id: recoveryLeads.id })
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, company.id), eq(recoveryLeads.phone, normalizedPhone), ne(recoveryLeads.id, id)))
      .limit(1)
    if (conflictingLead) return NextResponse.json({ error: 'Já existe outro lead com este telefone nesta empresa.' }, { status: 409 })
    updateData.phone = normalizedPhone
  }
  if (body.productName !== undefined) updateData.productName = body.productName ? String(body.productName).trim() : null
  if (body.productValue !== undefined) {
    if (typeof body.productValue === 'number') {
      updateData.productValue = body.productValue
    } else if (typeof body.productValue === 'string') {
      const num = parseFloat(body.productValue.replace(/[^\d.,]/g, '').replace(',', '.'))
      updateData.productValue = isNaN(num) ? 0 : Math.round(num * 100)
    }
  }
  if (body.eventType !== undefined) updateData.eventType = String(body.eventType)
  if (body.paymentType !== undefined) updateData.paymentType = body.paymentType ? String(body.paymentType) : null
  if (body.platform !== undefined) updateData.platform = body.platform ? String(body.platform) : null
  if (body.trackingSource !== undefined) {
    const nextSource = body.trackingSource ? String(body.trackingSource).trim() : null
    if (nextSource !== null && !(EDITABLE_LEAD_SOURCES as readonly string[]).includes(nextSource)) {
      // Origens automáticas (whatsapp_direto, meta_ads com campanha, mineração
      // etc.) não estão na lista editável: o formulário reenvia o valor atual,
      // então só se aceita um valor fora da lista se for IGUAL ao já gravado.
      const [current] = await db
        .select({ trackingSource: recoveryLeads.trackingSource })
        .from(recoveryLeads)
        .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, company.id)))
      if (!current) return NextResponse.json({ error: 'Lead não encontrado' }, { status: 404 })
      if (current.trackingSource !== nextSource) {
        return NextResponse.json({ error: 'Origem inválida.' }, { status: 400 })
      }
    }
    updateData.trackingSource = nextSource
  }
  if (body.utmMedium !== undefined) updateData.utmMedium = body.utmMedium ? String(body.utmMedium) : null
  if (body.notes !== undefined) updateData.notes = body.notes ? String(body.notes) : null

  try {
    Object.assign(updateData, buildFollowUpWrite(body, 'leads'))
    if (body.nextActionDueAt !== undefined) {
      const value = body.nextActionDueAt
      updateData.nextActionDueAt = nullableDate(
        typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? followupDayToIso(value) : value,
        'nextActionDueAt',
      )
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Prazo inválido' }, { status: error instanceof SacInputError ? error.status : 400 })
  }
  if (body.followUpNote !== undefined) {
    updateData.followUpNote = body.followUpNote ? String(body.followUpNote) : null
  }

  // SAC Context & Atendimento
  if (body.requestSummary !== undefined) updateData.requestSummary = body.requestSummary ? String(body.requestSummary) : null
  if (body.commitment !== undefined) updateData.commitment = body.commitment ? String(body.commitment) : null
  if (body.nextAction !== undefined) updateData.nextAction = body.nextAction ? String(body.nextAction) : null
  if (body.humanOwnerMemberId !== undefined) {
    updateData.humanOwnerMemberId = body.humanOwnerMemberId ? parseInt(String(body.humanOwnerMemberId), 10) : null
  }
  if (body.sacCaseState !== undefined) {
    updateData.sacCaseState = body.sacCaseState ? String(body.sacCaseState) : 'aberto'
  }

  let expectedVersion: number | undefined
  if (body.expectedContextVersion !== undefined) {
    try {
      expectedVersion = parseExpectedVersion(body.expectedContextVersion)
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Versão inválida.' },
        { status: error instanceof SacInputError ? error.status : 400 },
      )
    }
  }

  // Sobe context_version atomicamente (+1 no mesmo UPDATE) quando etapa,
  // status, Cargo, retorno ou contexto SAC mudam de fato.
  const versionBump = contextVersionBumpOnLeadChange(updateData)
  if (versionBump) updateData.contextVersion = versionBump

  const whereCondition = expectedVersion !== undefined
    ? and(
        eq(recoveryLeads.id, id),
        eq(recoveryLeads.companyId, company.id),
        sql`coalesce(${recoveryLeads.contextVersion}, 1) = ${expectedVersion}`,
      )
    : and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, company.id))

  const [beforeStage] = updateData.pipelineStage !== undefined && isCrmClosedConversionCompany(company.id)
    ? await db
        .select({ pipelineStage: recoveryLeads.pipelineStage })
        .from(recoveryLeads)
        .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, company.id)))
        .limit(1)
    : []

  const [updated] = await db
    .update(recoveryLeads)
    .set(updateData as Partial<typeof recoveryLeads.$inferInsert>)
    .where(whereCondition)
    .returning()

  if (!updated) {
    if (expectedVersion !== undefined) {
      const [exists] = await db
        .select({ id: recoveryLeads.id })
        .from(recoveryLeads)
        .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, company.id)))
        .limit(1)
      if (exists) {
        return NextResponse.json(
          { error: 'Este lead foi alterado em outro lugar. Recarregue antes de salvar.', code: 'CONTEXT_CONFLICT' },
          { status: 409 },
        )
      }
    }
    return NextResponse.json({ error: 'Lead não encontrado ou não pertence a esta empresa' }, { status: 404 })
  }

  if (beforeStage && beforeStage.pipelineStage !== updated.pipelineStage) {
    scheduleClosedStageConversion({
      companyId: company.id,
      leadId: id,
      beforeStage: beforeStage.pipelineStage,
      afterStage: updated.pipelineStage,
    })
  }

  return NextResponse.json({ ok: true, lead: stripSensitiveLeadFields(updated) })
}

/** DELETE - somente administrador da empresa; o frontend exige confirmação em dois cliques. */
export async function DELETE(_req: NextRequest, { params }: Params): Promise<NextResponse> {
  try {
    const { leadId } = await params
    const id = /^[1-9]\d*$/.test(leadId) ? Number(leadId) : 0
    if (!id) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

    const { company } = await requireCompanyRole('admin')
    const [deleted] = await db
      .delete(recoveryLeads)
      .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, company.id)))
      .returning({ id: recoveryLeads.id })

    if (!deleted) return NextResponse.json({ error: 'Lead não encontrado ou não pertence a esta empresa.' }, { status: 404 })
    return NextResponse.json({ ok: true, deletedLeadId: deleted.id })
  } catch (error) {
    if (unauthorized(error)) return NextResponse.json({ error: 'Não autorizado' }, { status: 401 })
    if (forbidden(error)) return forbiddenResponse()
    console.error('[Lead DELETE Error]:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'Não foi possível excluir o lead.' }, { status: 500 })
  }
}
