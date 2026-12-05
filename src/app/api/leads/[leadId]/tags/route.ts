export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { leadTags, recoveryLeads } from '@/lib/db/schema'
import { and, desc, eq } from 'drizzle-orm'
import { requireCompany, getCurrentUser } from '@/lib/auth'
import { normalizeTag, PESSOA_TAG, MAX_TAG_LENGTH, isLeadChannel, type LeadChannel } from '@/lib/lead-tags'
import { pauseBotForPessoaTag } from '@/lib/pessoa-tag-pause'
import { propagateCentralBotPause } from '@/lib/central-bot-pause'
import { applyOptOutForLead, isOptOutTag } from '@/lib/opt-out-tag'

type Params = { params: Promise<{ leadId: string }> }

/**
 * GET /api/leads/[leadId]/tags
 * Lista as tags do lead, mais recente primeiro.
 */
export async function GET(_req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { leadId } = await params
  const id = parseInt(leadId)
  if (isNaN(id)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  const company = await requireCompany()

  const [lead] = await db
    .select({ id: recoveryLeads.id })
    .from(recoveryLeads)
    .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, company.id)))
  if (!lead) return NextResponse.json({ error: 'Lead não encontrado' }, { status: 404 })

  const tags = await db
    .select()
    .from(leadTags)
    .where(eq(leadTags.leadId, id))
    .orderBy(desc(leadTags.createdAt))

  return NextResponse.json({ tags })
}

/**
 * POST /api/leads/[leadId]/tags
 * Body: { tag: string, scopeChannel?: 'whatsapp' | 'instagram' | 'email' | 'mineracao' | null }
 *
 * Adiciona uma tag ao lead (idempotente: já existir a mesma tag não é erro).
 * A tag especial "pessoa" (normalizada, ver normalizeTag()) além de etiquetar
 * pausa o bot de IA (botPaused=true, botPausedBy='tag:pessoa') e avisa a
 * ponte da Nina pra ela também não responder o contato fora do SAC. Essa
 * segunda parte NUNCA bloqueia a primeira: se a chamada à rota da Luana
 * falhar (rede, timeout, endpoint ainda não publicado), a tag e a pausa no
 * SAC já valem por si (cobrem 100% do fluxo síncrono via SAC), e a resposta
 * carrega um `warning` avisando que o resto não foi confirmado.
 */
export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { leadId } = await params
  const id = parseInt(leadId)
  if (isNaN(id)) return NextResponse.json({ error: 'ID inválido' }, { status: 400 })

  const company = await requireCompany()
  const user = await getCurrentUser()

  let body: { tag?: string; scopeChannel?: unknown } = {}
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Body inválido' }, { status: 400 })
  }

  const rawTag = typeof body.tag === 'string' ? body.tag : ''
  const tag = normalizeTag(rawTag)
  if (!tag) {
    return NextResponse.json({ error: `Tag inválida (vazia ou só espaço, máx. ${MAX_TAG_LENGTH} caracteres)` }, { status: 400 })
  }

  let scopeChannel: LeadChannel | null = null
  if (body.scopeChannel !== undefined && body.scopeChannel !== null) {
    if (!isLeadChannel(body.scopeChannel)) {
      return NextResponse.json({ error: 'Canal de escopo inválido' }, { status: 400 })
    }
    scopeChannel = body.scopeChannel
  }

  const [lead] = await db
    .select()
    .from(recoveryLeads)
    .where(and(eq(recoveryLeads.id, id), eq(recoveryLeads.companyId, company.id)))
  if (!lead) return NextResponse.json({ error: 'Lead não encontrado' }, { status: 404 })

  const createdBy = user?.displayName || user?.primaryEmail?.split('@')[0] || 'humano'

  const [inserted] = await db
    .insert(leadTags)
    .values({ leadId: id, tag, scopeChannel, createdBy })
    // Drizzle 0.45 só aceita colunas simples como conflict target. Sem alvo
    // explícito, o Postgres usa qualquer constraint/índice único aplicável,
    // incluindo o índice funcional com COALESCE(scope_channel, '').
    .onConflictDoNothing()
    .returning()

  let optOut: { leads: number; tags: number } | undefined
  if (isOptOutTag(tag)) {
    // Fatia 11: colocar a tag "Não receber mais" à mão é opt-out em todos os canais (qualquer escopo vira geral).
    optOut = await applyOptOutForLead({ companyId: company.id, leadId: id, source: 'manual', actor: createdBy })
  }

  let warning: string | undefined

  if (tag === PESSOA_TAG) {
    // Reafirma a pausa se ela já era desta feature, mesmo quando a linha da
    // tag já existia. O helper faz o UPDATE com CAS e, portanto, não toma a
    // pausa se outro motivo concorrente/manual já estiver no lead.
    const result = await pauseBotForPessoaTag(lead)
    warning = result.warning
    const central = await propagateCentralBotPause({
      company,
      channel: lead.channel,
      phone: lead.phone,
      paused: true,
      by: createdBy,
      leadId: lead.id,
    })
    if (central.warning) warning = [warning, central.warning].filter(Boolean).join(' ')
  }

  const tags = await db
    .select()
    .from(leadTags)
    .where(eq(leadTags.leadId, id))
    .orderBy(desc(leadTags.createdAt))

  return NextResponse.json({ ok: true, tag: inserted ?? { leadId: id, tag, scopeChannel, createdBy }, tags, warning, ...(optOut ? { optOut } : {}) })
}
