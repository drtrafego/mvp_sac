import { createHmac, timingSafeEqual } from 'node:crypto'
import { after } from 'next/server'
import { and, eq, sql } from 'drizzle-orm'
import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { companies, recoveryLeads, sacAuditEvents, settings, whatsappMessages } from '@/lib/db/schema'
import { generateAndSendAiReply } from '@/lib/ai-reply'
import { markLeadContacted } from '@/lib/leads'
import { isUniqueViolation } from '@/lib/webhook-dedup'
import { applyOptOutForLead } from '@/lib/opt-out-tag'

export const runtime = 'nodejs'
export const maxDuration = 180
export const dynamic = 'force-dynamic'

const NARA_EMAIL = 'nara@casaldotrafego.email'
const AMANDA_COMPANY_ID = 498

// Teste do Gastão (21/12/2026, pedido via Luana): segundo endereço de
// e-mail de entrada, amarrado à empresa autonomia, pra fechar o laço
// completo (sai, aparece no SAC, responde) em teste. O domínio inteiro
// casaldotrafego.email já cai no mesmo webhook Brevo/signer; só o endereço
// muda quem recebe. O caminho da Amanda/nara@ não muda em nada.
const INBOUND_EMAIL_ROUTES: Record<string, { companyId: number; slug: string; aiAgentKey: string; actorName: string; allowedSenders?: string[] }> = {
  [NARA_EMAIL]: { companyId: AMANDA_COMPANY_ID, slug: 'amanda', aiAgentKey: 'amanda', actorName: 'Brevo Inbound Nara' },
  // allowedSenders: achado do qa (21/12/2026) - sem isso, qualquer terceiro
  // que descubra este endereço de teste cria lead de verdade na empresa 292.
  // Só o Gastão (remetente do teste) passa; qualquer outro remetente é
  // ignorado como se o endereço não existisse (mesmo retorno de 'skipped').
  'teste-autonomia@casaldotrafego.email': { companyId: 292, slug: 'autonomia', aiAgentKey: 'autonomia-abertura-unica', actorName: 'Brevo Inbound AutonomIA (teste)', allowedSenders: ['dr.trafego@gmail.com'] },
  // Produção do Lote 1 de mineração (21/12/2026, pedido do Gastão via Luana).
  // oportunidade@casaldotrafego.email é o próprio remetente da AutonomIA
  // (settings.brevoSenderEmail da empresa 292): sem Reply-To customizado no
  // envio, a resposta do lead já cai aqui por padrão (From = Reply-To
  // implícito). allowedSenders vem de env (nunca hardcoded: lead real não
  // fica no código) e, com a env ausente ou vazia, bloqueia todo mundo
  // (fail-closed) em vez de abrir pro mundo.
  'oportunidade@casaldotrafego.email': {
    companyId: 292,
    slug: 'autonomia',
    aiAgentKey: 'autonomia-abertura-unica',
    actorName: 'Brevo Inbound AutonomIA (produção, lote mineração)',
    allowedSenders: (process.env.AUTONOMIA_OUTREACH_EXEMPT_EMAILS || '')
      .split(',').map(v => v.trim().toLowerCase()).filter(Boolean),
  },
}

type BrevoAddress = { Address?: unknown; Name?: unknown; address?: unknown; name?: unknown }
type BrevoItem = {
  From?: BrevoAddress | string
  To?: BrevoAddress | BrevoAddress[] | string | string[]
  Subject?: unknown
  MessageId?: unknown
  InReplyTo?: unknown
  References?: unknown
  ExtractedMarkdownMessage?: unknown
  RawTextBody?: unknown
  RawHtmlBody?: unknown
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function signatureOk(req: NextRequest, raw: string): boolean {
  // The signer container still uses the shared WEBHOOK_SECRET while the
  // dedicated Brevo variable is being rolled out. Accept the dedicated
  // secret first and the shared secret as a compatibility fallback; both are
  // server-only values and the comparison remains constant-time.
  const secret = (process.env.BREVO_INBOUND_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET)?.trim()
  if (!secret) return false
  const provided = req.headers.get('x-hub-signature-256')?.trim() || ''
  const expected = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`
  return safeEqual(provided, expected)
}

function address(value: unknown): string {
  if (typeof value === 'string') {
    const match = value.match(/<([^>]+)>/) || value.match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/)
    return (match?.[1] ?? match?.[0] ?? '').trim().toLowerCase()
  }
  if (!value || typeof value !== 'object') return ''
  const item = value as BrevoAddress
  return String(item.Address ?? item.address ?? '').trim().toLowerCase()
}

function addresses(value: BrevoItem['To']): string[] {
  const values = Array.isArray(value) ? value : [value]
  return values.flatMap(item => {
    if (typeof item === 'string') return [address(item)].filter(Boolean)
    if (item && typeof item === 'object') return [address(item)].filter(Boolean)
    return []
  })
}

function displayName(value: BrevoItem['From']): string | null {
  if (!value || typeof value === 'string') return null
  const item = value as BrevoAddress
  const name = item.Name ?? item.name
  return typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : null
}

function bodyOf(item: BrevoItem): string {
  const candidates = [item.ExtractedMarkdownMessage, item.RawTextBody, item.RawHtmlBody]
  const value = candidates.find(candidate => typeof candidate === 'string' && candidate.trim())
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim().slice(0, 20_000) : ''
}

function isOptOut(value: string): boolean {
  const normalized = value.trim().toLocaleLowerCase('pt-BR').replace(/[.!?]+$/g, '')
  return /^(sair|sa[ií]r|stop|unsubscribe|cancelar|ba[jx]a|no me interesa|não quero receber|nao quero receber)$/.test(normalized)
}

function jsonResponse(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params
  const raw = await req.text()
  if (!signatureOk(req, raw)) return jsonResponse({ error: 'invalid_signature' }, 401)
  if (slug !== 'amanda') return jsonResponse({ error: 'route_not_found' }, 404)

  let payload: { items?: BrevoItem[] }
  try { payload = JSON.parse(raw) as { items?: BrevoItem[] } } catch { return jsonResponse({ error: 'invalid_json' }, 400) }
  const item = Array.isArray(payload.items) ? payload.items[0] : undefined
  if (!item) return jsonResponse({ error: 'missing_item' }, 400)

  const fromEmail = address(item.From)
  const toEmails = addresses(item.To)
  const messageId = typeof item.MessageId === 'string' ? item.MessageId.trim().slice(0, 998) : ''
  const subject = typeof item.Subject === 'string' ? item.Subject.trim().slice(0, 998) : ''
  const content = bodyOf(item)
  if (!fromEmail || !messageId || !content) return jsonResponse({ error: 'missing_email_fields' }, 400)
  const matchedRecipient = Object.keys(INBOUND_EMAIL_ROUTES).find(recipient => toEmails.includes(recipient))
  if (fromEmail === matchedRecipient || !matchedRecipient) return jsonResponse({ ok: true, skipped: true })
  const route = INBOUND_EMAIL_ROUTES[matchedRecipient]
  if (route.allowedSenders && !route.allowedSenders.includes(fromEmail)) return jsonResponse({ ok: true, skipped: true })

  const [company] = await db.select().from(companies).where(and(eq(companies.id, route.companyId), eq(companies.slug, route.slug))).limit(1)
  if (!company) return jsonResponse({ error: `${route.slug}_company_not_found` }, 503)
  const [config] = await db.select({ aiAgentKey: settings.aiAgentKey, aiSystemPrompt: settings.aiSystemPrompt }).from(settings).where(eq(settings.companyId, company.id)).limit(1)
  if (config?.aiAgentKey !== route.aiAgentKey || !config.aiSystemPrompt) return jsonResponse({ error: `${route.slug}_ai_not_configured` }, 503)

  if (await db.select({ id: whatsappMessages.id }).from(whatsappMessages).where(and(
    eq(whatsappMessages.companyId, company.id), eq(whatsappMessages.channel, 'email'),
    eq(whatsappMessages.externalId, messageId), eq(whatsappMessages.direction, 'inbound'),
  )).limit(1).then(rows => Boolean(rows[0]))) return jsonResponse({ ok: true, duplicate: true })

  const phone = `email:${fromEmail}`
  let [lead] = await db.select().from(recoveryLeads).where(and(eq(recoveryLeads.companyId, company.id), eq(recoveryLeads.channel, 'email'), eq(recoveryLeads.email, fromEmail))).limit(1)
  if (!lead) {
    const inserted = await db.insert(recoveryLeads).values({
      companyId: company.id, platform: 'sac', eventType: 'atendimento', phone,
      name: displayName(item.From), email: fromEmail, channel: 'email', status: 'in_conversation',
      trackingSource: 'email_inbound',
    }).onConflictDoNothing({ target: [recoveryLeads.companyId, recoveryLeads.phone], where: sql`${recoveryLeads.platform} in ('instagram', 'sac', 'hermes', 'import_planilha')` }).returning()
    lead = inserted[0] ?? (await db.select().from(recoveryLeads).where(and(eq(recoveryLeads.companyId, company.id), eq(recoveryLeads.phone, phone))).limit(1))[0]
  }
  if (!lead) return jsonResponse({ error: 'lead_resolution_failed' }, 500)

  try {
    await db.insert(whatsappMessages).values({
      companyId: company.id, leadId: lead.id, phone, channel: 'email', direction: 'inbound',
      content, messageType: 'text', sentBy: 'user', senderName: displayName(item.From), externalId: messageId,
      // "recipient" (achado do qa, 21/12/2026) é o endereço de ENTRADA que
      // bateu a rota (matchedRecipient), não a lista completa de "to" do
      // e-mail: é o que decide por qual caixa a RESPOSTA da IA tem que voltar
      // a entrar (ai-reply-flow.ts, EMAIL_REPLY_IDENTITY), já que uma empresa
      // pode ter mais de um endereço de entrada (teste e produção).
      reasoning: JSON.stringify({ emailSubject: subject, inReplyTo: item.InReplyTo ?? null, references: item.References ?? null, to: toEmails, recipient: matchedRecipient }),
    })
  } catch (error) {
    if (isUniqueViolation(error)) return jsonResponse({ ok: true, duplicate: true })
    throw error
  }
  await markLeadContacted(lead.id)
  await db.insert(sacAuditEvents).values({
    companyId: company.id, leadId: lead.id, type: 'email_received', actorType: 'system', actorId: 'brevo_inbound',
    actorName: route.actorName, referenceType: 'whatsapp_message', referenceId: messageId,
    payload: { channel: 'email', recipient: matchedRecipient, subject, inReplyTo: item.InReplyTo ?? null },
  }).catch(error => console.error('[Brevo inbound] audit failed', error))

  if (isOptOut(content)) {
    // Fatia 11: pedido de parar por e-mail vale para todos os canais (consentimento + tag "Não receber mais").
    await applyOptOutForLead({ companyId: company.id, leadId: lead.id, source: 'email', actor: 'brevo_inbound', referenceId: messageId, audit: false })
    await db.insert(sacAuditEvents).values({ companyId: company.id, leadId: lead.id, type: 'email_opted_out', actorType: 'system', actorId: 'brevo_inbound', referenceType: 'whatsapp_message', referenceId: messageId, payload: { channel: 'email' } }).catch(() => {})
    return jsonResponse({ ok: true, optedOut: true })
  }

  after(() => generateAndSendAiReply(lead.id).catch(error => console.error('[Brevo inbound] Amanda reply failed', error)))
  return jsonResponse({ ok: true, accepted: true })
}
