export const dynamic = 'force-dynamic'

import { getInheritedPauseFields } from '@/lib/bot-pause'
import { NextRequest, NextResponse } from 'next/server'
import { stripSensitiveLeadFields } from '@/lib/whatsapp/ad-referral'
import { db } from '@/lib/db'
import { recoveryLeads } from '@/lib/db/schema'
import { authenticateAgentRequest, logAgentActivity } from '@/lib/agent-auth'
import { buildFollowUpWrite, parseJobTitle, SacInputError } from '@/lib/sac-access'
import { eq, and, desc, ilike, or } from 'drizzle-orm'

type Params = { params: Promise<{ idOrSlug: string }> }

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  const { searchParams } = new URL(req.url)
  const stage = searchParams.get('stage')
  const status = searchParams.get('status')
  const channel = searchParams.get('channel')
  const platform = searchParams.get('platform')
  const q = searchParams.get('q')?.trim()
  const limit = Math.min(parseInt(searchParams.get('limit') || '100'), 500)
  const offset = parseInt(searchParams.get('offset') || '0')

  const conditions = [eq(recoveryLeads.companyId, context.company.id)]
  if (stage) conditions.push(eq(recoveryLeads.pipelineStage, stage))
  if (status) conditions.push(eq(recoveryLeads.status, status))
  if (channel) conditions.push(eq(recoveryLeads.channel, channel))
  if (platform) conditions.push(eq(recoveryLeads.platform, platform))

  if (q) {
    conditions.push(
      or(
        ilike(recoveryLeads.name, `%${q}%`),
        ilike(recoveryLeads.phone, `%${q}%`),
        ilike(recoveryLeads.email, `%${q}%`),
        ilike(recoveryLeads.jobTitle, `%${q}%`),
        ilike(recoveryLeads.productName, `%${q}%`)
      )!
    )
  }

  const leads = await db
    .select()
    .from(recoveryLeads)
    .where(and(...conditions))
    .orderBy(desc(recoveryLeads.updatedAt))
    .limit(limit)
    .offset(offset)

  return NextResponse.json({
    ok: true,
    company: { id: context.company.id, slug: context.company.slug },
    count: leads.length,
    leads: leads.map(stripSensitiveLeadFields),
  })
}

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  try {
    const body = await req.json()
    const {
      name,
      phone,
      email,
      jobTitle,
      productName,
      productValue,
      eventType,
      platform,
      channel,
      status,
      stage,
      trackingSource,
      utmCampaign,
      followUpNote,
    } = body

    if (!phone) {
      return NextResponse.json({ error: 'Campo "phone" é obrigatório' }, { status: 400 })
    }

    const parsedJobTitle = jobTitle !== undefined ? parseJobTitle(jobTitle) : null
    const cleanPhone = String(phone).replace(/\D/g, '')

    const actingAgent = body.responsibleAgent || (context.agentName === 'Luana' || context.agentName === 'Renato' ? context.agentName : null)
    const actionBy = `${context.agentName} (Agente IA)`

    const [lead] = await db
      .insert(recoveryLeads)
      .values({
        ...(await getInheritedPauseFields(context.company.id, channel || 'whatsapp')),
        companyId: context.company.id,
        name: name ? String(name).trim() : null,
        phone: cleanPhone || phone,
        email: email ? String(email).trim() : null,
        jobTitle: parsedJobTitle,
        productName: productName || 'Geral',
        productValue: productValue ? Number(productValue) : null,
        eventType: eventType || 'contato_direto',
        platform: platform || 'sac',
        channel: channel || 'whatsapp',
        status: status || 'pending',
        pipelineStage: stage || 'novo_contato',
        trackingSource: trackingSource || 'agente_ia',
        utmCampaign: utmCampaign || null,
        ...buildFollowUpWrite(body, 'v1-post'),
        followUpNote: followUpNote ? String(followUpNote).trim() : null,
        responsibleAgent: actingAgent,
        lastActionBy: actionBy,
        lastActionAt: new Date(),
      })
      .returning()

    // Registra log de auditoria do Agente (Luana / Renato)
    await logAgentActivity({
      companyId: context.company.id,
      agentName: context.agentName,
      agentId: context.agentId,
      action: 'create_lead',
      entityType: 'lead',
      entityId: String(lead.id),
      details: {
        name: lead.name,
        phone: lead.phone,
        stage: lead.pipelineStage,
        origin: lead.trackingSource,
        responsibleAgent: actingAgent,
      },
    })

    return NextResponse.json({ ok: true, lead: stripSensitiveLeadFields(lead) }, { status: 201 })
  } catch (err: unknown) {
    if (err instanceof SacInputError) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    const message = err instanceof Error && err.message ? err.message : 'Erro ao criar lead'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
