import { NextRequest, NextResponse } from 'next/server'
import { stripSensitiveLeadFields } from '@/lib/whatsapp/ad-referral'
import { requireSacActor, ForbiddenError, AuthError } from '@/lib/auth'
import { db } from '@/lib/db'
import { recoveryLeads } from '@/lib/db/schema'
import { eq, and, sql, type SQL } from 'drizzle-orm'
import { updateLeadWithStageAudit } from '@/lib/pipeline-stage-audit'
import { scheduleClosedStageConversion } from '@/lib/lead-stage-conversion'
import { parseSacObject, parsePositiveId, parseExpectedVersion, validateSacContextFields, sacEpisodeForState, SacInputError } from '@/lib/sac-access'

export const dynamic = 'force-dynamic'

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ leadId: string }> }) {
  try {
    const id = parsePositiveId((await params).leadId, 'Lead')
    const { company, actorId, actorName } = await requireSacActor()
    const body = parseSacObject(await req.json().catch(() => null))
    const [lead] = await db.select().from(recoveryLeads).where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, company.id)))
    if (!lead) return NextResponse.json({ error: 'Lead não encontrado.' }, { status: 404 })
    // Fatia 3.1: toda gravação do Kanban (arrastar e editar) leva a versão do
    // card. Sem ela, um card desatualizado sobrescrevia a etapa salva na conversa.
    const expected = parseExpectedVersion(body.expectedContextVersion)
    const contextBody = { ...body, ...(body.stage !== undefined ? { pipelineStage: body.stage || 'novo_contato' } : {}) }
    const updateData: Partial<{ [K in keyof typeof recoveryLeads.$inferInsert]: typeof recoveryLeads.$inferInsert[K] | SQL }> = await validateSacContextFields(contextBody, lead)
    if (typeof updateData.sacCaseState === 'string') updateData.sacCaseEpisode = sacEpisodeForState(updateData.sacCaseState)
    for (const key of ['name', 'phone', 'email', 'productName', 'trackingSource', 'company'] as const) {
      if (body[key] !== undefined) {
        if (body[key] !== null && typeof body[key] !== 'string') throw new SacInputError(`${key} deve ser texto.`)
        if (key === 'company' && typeof body[key] === 'string' && body[key].trim().length > 200) throw new SacInputError('Empresa excede 200 caracteres.')
        if (key === 'phone') {
          if (typeof body[key] !== 'string' || !body[key].trim()) throw new SacInputError('Telefone obrigatório.')
          updateData.phone = body[key].trim()
        } else updateData[key] = typeof body[key] === 'string' ? body[key].trim() || null : null
      }
    }
    if (body.productValue !== undefined) {
      if (body.productValue !== null && (typeof body.productValue !== 'number' || !Number.isFinite(body.productValue))) throw new SacInputError('Valor do produto inválido.')
      updateData.productValue = body.productValue === null ? null : Math.round(body.productValue as number)
    }
    if (!Object.keys(updateData).length) throw new SacInputError('Nenhum campo alterado foi informado.')
    updateData.updatedAt = new Date()
    updateData.lastActionBy = actorName
    updateData.lastActionAt = new Date()
    updateData.contextVersion = sql`coalesce(${recoveryLeads.contextVersion}, 1) + 1`
    const { lead: updated, stageChange } = await updateLeadWithStageAudit({ companyId: company.id, leadId: id, before: lead, set: updateData, expectedVersion: expected, actorId, actorName, via: 'kanban' })
    if (!updated) return NextResponse.json({ error: 'Este card foi alterado em outro lugar. Atualize antes de salvar.', code: 'CONTEXT_CONFLICT' }, { status: 409 })
    if (stageChange) {
      scheduleClosedStageConversion({
        companyId: company.id,
        leadId: id,
        beforeStage: stageChange.from,
        afterStage: stageChange.to,
      })
    }
    return NextResponse.json({ success: true, lead: stripSensitiveLeadFields(updated) })
  } catch (error: unknown) {
    if (error instanceof SacInputError || error instanceof ForbiddenError || error instanceof AuthError) return NextResponse.json({ error: error.message }, { status: error.status })
    return NextResponse.json({ error: 'Erro ao atualizar lead.' }, { status: 500 })
  }
}
