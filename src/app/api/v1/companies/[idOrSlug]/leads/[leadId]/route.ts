export const dynamic = 'force-dynamic'

import { getBlockingPauseSwitch } from '@/lib/bot-pause'
import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { recoveryLeads, whatsappMessages } from '@/lib/db/schema'
import { authenticateAgentRequest, logAgentActivity } from '@/lib/agent-auth'
import { propagateCentralBotPause } from '@/lib/central-bot-pause'
import { eq, and, asc, or, sql, ne } from 'drizzle-orm'
import { formatBrazilianPhone } from '@/lib/phone'
import { stripSensitiveLeadFields } from '@/lib/whatsapp/ad-referral'
import { buildFollowUpWrite, contextVersionBumpOnLeadChange, parseJobTitle, SacInputError } from '@/lib/sac-access'
import { isCrmClosedConversionCompany, scheduleClosedStageConversion } from '@/lib/lead-stage-conversion'

type Params = { params: Promise<{ idOrSlug: string; leadId: string }> }

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug, leadId } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  const id = parseInt(leadId)
  if (isNaN(id)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  const [lead] = await db
    .select()
    .from(recoveryLeads)
    .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, context.company.id)))

  if (!lead) return NextResponse.json({ error: 'Lead não encontrado' }, { status: 404 })

  const cleanPhone = (lead.phone || '').replace(/\D/g, '')
  const messages = await db
    .select()
    .from(whatsappMessages)
    .where(
      and(
        eq(whatsappMessages.companyId, context.company.id),
        or(
          eq(whatsappMessages.leadId, id),
          eq(whatsappMessages.phone, lead.phone),
          cleanPhone.length >= 9
            ? sql`right(regexp_replace(${whatsappMessages.phone}, '\\D', '', 'g'), 9) = right(${cleanPhone}, 9)`
            : undefined
        )
      )
    )
    .orderBy(asc(whatsappMessages.createdAt))
    .limit(300)

  return NextResponse.json({ ok: true, lead: stripSensitiveLeadFields(lead), messages })
}

export async function PATCH(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug, leadId } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  const id = parseInt(leadId)
  if (isNaN(id)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  try {
    const body = await req.json() as Record<string, unknown>
    const updateData: Record<string, unknown> = { updatedAt: new Date() }

    if (body.name !== undefined) updateData.name = body.name
    if (body.email !== undefined) updateData.email = body.email
    if (body.jobTitle !== undefined) updateData.jobTitle = parseJobTitle(body.jobTitle)
    if (body.phone !== undefined) {
      const rawPhone = String(body.phone).trim()
      const normalizedPhone = rawPhone.startsWith('ig_') ? rawPhone : formatBrazilianPhone(rawPhone)
      if (!normalizedPhone || normalizedPhone.length < 8) return NextResponse.json({ error: 'Número de telefone inválido.' }, { status: 400 })
      const [conflictingLead] = await db
        .select({ id: recoveryLeads.id })
        .from(recoveryLeads)
        .where(and(
          eq(recoveryLeads.companyId, context.company.id),
          ne(recoveryLeads.id, id),
          sql`right(regexp_replace(${recoveryLeads.phone}, '\\D', '', 'g'), 9) = right(${normalizedPhone}, 9)`,
        ))
        .limit(1)
      if (conflictingLead) return NextResponse.json({ error: 'Já existe outro lead com este telefone nesta empresa.' }, { status: 409 })
      updateData.phone = normalizedPhone
    }
    if (body.productName !== undefined) updateData.productName = body.productName
    if (body.productValue !== undefined) updateData.productValue = body.productValue
    if (body.status !== undefined) updateData.status = body.status
    if (body.stage !== undefined) updateData.pipelineStage = body.stage
    if (body.pipelineStage !== undefined) updateData.pipelineStage = body.pipelineStage
    if (body.botPaused !== undefined) {
      updateData.botPaused = Boolean(body.botPaused)
      // Pausa/despausa individual sempre "reivindica" o lead: zera o flag da
      // ação em massa pra "Despausar Tudo" não reverter uma decisão humana
      // tomada depois do pause-all (ver pause-all/route.ts).
      updateData.botPausedAll = false
      updateData.botPausedChannel = body.botPaused ? undefined : null
      if (body.botPaused) {
        const [currentLead] = await db.select({ channel: recoveryLeads.channel }).from(recoveryLeads)
          .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, context.company.id))).limit(1)
        updateData.botPausedChannel = currentLead?.channel === 'email' ? 'email' : null
      }
    }
    if (body.botPausedBy !== undefined) updateData.botPausedBy = body.botPausedBy
    if (body.botPaused !== undefined && body.botPaused) updateData.botPausedAt = new Date()

    Object.assign(updateData, buildFollowUpWrite(body, 'v1-patch'))
    if (body.followUpNote !== undefined) {
      updateData.followUpNote = body.followUpNote ? String(body.followUpNote).trim() : null
    }

    if (body.responsibleAgent !== undefined) {
      updateData.responsibleAgent = body.responsibleAgent
    } else if (context.agentName === 'Luana' || context.agentName === 'Renato') {
      updateData.responsibleAgent = context.agentName
    }

    updateData.lastActionBy = `${context.agentName} (Agente IA)`
    updateData.lastActionAt = new Date()

    // Chave de pausa da empresa/canal ligada: reativar um lead individual não
    // faria o bot responder (o envio continua barrado), então falha explícita.
    if (body.botPaused !== undefined && !Boolean(body.botPaused)) {
      const [current] = await db
        .select({ channel: recoveryLeads.channel })
        .from(recoveryLeads)
        .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, context.company.id)))
        .limit(1)
      if (current) {
        const blockingSwitch = await getBlockingPauseSwitch(context.company.id, current.channel)
        if (blockingSwitch) {
          return NextResponse.json(
            {
              error: 'A pausa da empresa está ligada para este canal. Desligue a chave (pause-all/pause-channel unpause) antes de reativar um lead individual.',
              switchScope: blockingSwitch.scope,
            },
            { status: 409 },
          )
        }
      }
    }

    // Sobe context_version atomicamente (+1 no mesmo UPDATE) quando etapa,
    // status, Cargo ou retorno mudam de fato (card velho do Kanban recebe 409).
    const versionBump = contextVersionBumpOnLeadChange(updateData)
    if (versionBump) updateData.contextVersion = versionBump

    const [beforeStage] = updateData.pipelineStage !== undefined && isCrmClosedConversionCompany(context.company.id)
      ? await db
          .select({ pipelineStage: recoveryLeads.pipelineStage })
          .from(recoveryLeads)
          .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, context.company.id)))
          .limit(1)
      : []

    const [updated] = await db
      .update(recoveryLeads)
      .set(updateData as Partial<typeof recoveryLeads.$inferInsert>)
      .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, context.company.id)))
      .returning()

    if (!updated) return NextResponse.json({ error: 'Lead não encontrado' }, { status: 404 })

    if (beforeStage && beforeStage.pipelineStage !== updated.pipelineStage) {
      scheduleClosedStageConversion({
        companyId: context.company.id,
        leadId: id,
        beforeStage: beforeStage.pipelineStage,
        afterStage: updated.pipelineStage,
      })
    }

    // Log de auditoria da alteração
    await logAgentActivity({
      companyId: context.company.id,
      agentName: context.agentName,
      agentId: context.agentId,
      action: body.pipelineStage || body.stage ? 'update_stage' : 'update_lead',
      entityType: 'lead',
      entityId: String(updated.id),
      details: {
        leadName: updated.name,
        newStage: updated.pipelineStage,
        followUpDate: updated.followUpDate,
        followUpNote: updated.followUpNote,
        dealValue: updated.productValue,
        responsibleAgent: updated.responsibleAgent,
      },
    })

    const central = body.botPaused !== undefined
      ? await propagateCentralBotPause({
          company: context.company,
          channel: updated.channel,
          phone: updated.phone,
          paused: Boolean(body.botPaused),
          by: `${context.agentName} (Agente IA)`,
          leadId: updated.id,
        })
      : null

    return NextResponse.json({
      ok: true,
      lead: stripSensitiveLeadFields(updated),
      ...(central?.warning ? { warning: central.warning } : {}),
    })
  } catch (err: unknown) {
    if (err instanceof SacInputError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    const message = err instanceof Error ? err.message : 'Erro ao atualizar lead'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug, leadId } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  const id = parseInt(leadId)
  if (isNaN(id)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  // A API de agente não expõe exclusão destrutiva. O painel compartilhado
  // possui o DELETE admin com confirmação explícita em dois cliques.
  return NextResponse.json({ error: 'Exclusão de lead exige o painel administrativo.' }, { status: 403 })
}
