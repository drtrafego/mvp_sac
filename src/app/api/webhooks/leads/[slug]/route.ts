// Entrada pública de leads (formulário de site, Elementor, API). Contrato e passo a passo da
// troca: entregas/2026-12-30_sac-entrada-de-leads/PASSO_A_PASSO_TROCA.txt.
//
//   POST /api/webhooks/leads/<slug-da-empresa>?token=<token-da-empresa>
//   (token também em x-lead-token, x-webhook-token ou x-sync-token)
//   corpo: JSON, application/x-www-form-urlencoded ou multipart (inclui o formato do Elementor)
//   201 { ok, status: "created", leadId }   200 { ok, status: "exists", leadId }
//   200 { ok, status: "ignored" } (honeypot/spam)   422 { ok:false, error:"contato_invalido" }
//   401 token/slug inválidos   413 corpo grande   429 limite   503 segredo não configurado
import { after, NextResponse, type NextRequest } from 'next/server'
import { db } from '@/lib/db'
import {
  LEAD_INTAKE_MAX_BODY_BYTES,
  LEAD_INTAKE_RATE_LIMIT_PER_MINUTE,
  findCompanyBySlug,
  flattenIntakeBody,
  leadIntakeSecret,
  markIntakeResult,
  parseIntakeFields,
  recordLeadIntake,
  registerIntakeCall,
  verifyLeadIntakeToken,
} from '@/lib/lead-intake'
import { META_EVENT_NAMES, leadEventId, sendConversionEvent } from '@/lib/meta-conversions-api'
import { notifyNewLead } from '@/lib/notify-lead'

export const dynamic = 'force-dynamic'

function corsHeaders(req: NextRequest): Record<string, string> {
  const origin = req.headers.get('origin')
  return {
    ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Lead-Token, X-Webhook-Token, X-Sync-Token',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
  }
}

function reply(req: NextRequest, body: Record<string, unknown>, status: number, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...corsHeaders(req), ...extra } })
}

export function OPTIONS(req: NextRequest): NextResponse {
  return new NextResponse(null, { status: 204, headers: corsHeaders(req) })
}

/** Só devolve redirect para o mesmo site que enviou o formulário (Origin ou Referer), nunca para terceiros. */
function safeRedirect(req: NextRequest, redirect: string | null): string | null {
  if (!redirect) return null
  try {
    const target = new URL(redirect)
    if (target.protocol !== 'https:' && target.protocol !== 'http:') return null
    const sender = req.headers.get('origin') ?? req.headers.get('referer')
    if (!sender) return null
    return new URL(sender).host === target.host ? target.toString() : null
  } catch {
    return null
  }
}

async function readBody(req: NextRequest): Promise<{ ok: true; flat: Record<string, string> } | { ok: false; status: number; error: string }> {
  const declared = Number(req.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > LEAD_INTAKE_MAX_BODY_BYTES) return { ok: false, status: 413, error: 'corpo_grande' }
  const mediaType = (req.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase()
  try {
    if (mediaType === 'multipart/form-data') {
      const form = await req.formData()
      const entries: Record<string, string> = {}
      for (const [key, value] of form.entries()) if (typeof value === 'string') entries[key] = value
      return { ok: true, flat: flattenIntakeBody(entries) }
    }
    const text = await req.text()
    if (Buffer.byteLength(text, 'utf8') > LEAD_INTAKE_MAX_BODY_BYTES) return { ok: false, status: 413, error: 'corpo_grande' }
    if (mediaType === 'application/x-www-form-urlencoded') {
      return { ok: true, flat: flattenIntakeBody(Object.fromEntries(new URLSearchParams(text))) }
    }
    if (mediaType === 'application/json' || mediaType === 'text/plain' || mediaType === '') {
      return { ok: true, flat: flattenIntakeBody(JSON.parse(text)) }
    }
    return { ok: false, status: 415, error: 'tipo_nao_suportado' }
  } catch {
    return { ok: false, status: 400, error: 'corpo_invalido' }
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ slug: string }> }): Promise<NextResponse> {
  const secret = leadIntakeSecret()
  if (!secret) return reply(req, { ok: false, error: 'indisponivel' }, 503)

  try {
    const { slug } = await params
    const company = await findCompanyBySlug(db, slug)
    const incoming = req.nextUrl.searchParams.get('token')
      ?? req.headers.get('x-lead-token')
      ?? req.headers.get('x-webhook-token')
      ?? req.headers.get('x-sync-token')
    // Mesma resposta e mesmo trabalho para empresa inexistente e token errado.
    const valid = verifyLeadIntakeToken(company?.id ?? 0, incoming, secret) && company !== null
    if (!valid || !company) return reply(req, { ok: false, error: 'nao_autorizado' }, 401)

    const body = await readBody(req)
    if (!body.ok) return reply(req, { ok: false, error: body.error }, body.status)

    const call = await registerIntakeCall(db, company, Object.keys(body.flat))
    if (call.count > LEAD_INTAKE_RATE_LIMIT_PER_MINUTE) {
      await markIntakeResult(db, call.callId, 'ignored', null)
      return reply(req, { ok: false, error: 'limite_excedido' }, 429, { 'Retry-After': '60' })
    }

    const fields = parseIntakeFields(body.flat)
    const outcome = await recordLeadIntake(db, company, fields)
    await markIntakeResult(db, call.callId, outcome.status, outcome.status === 'created' || outcome.status === 'exists' ? outcome.leadId : null)

    if (outcome.status === 'invalid') {
      return reply(req, { ok: false, error: 'contato_invalido', message: 'Informe um WhatsApp com DDD ou um e-mail válido.' }, 422)
    }
    if (outcome.status === 'ignored') return reply(req, { ok: true, status: 'ignored' }, 200)

    if (outcome.status === 'created') {
      const pixelOff = fields.pixelOff || ['0', 'false', 'off'].includes((req.nextUrl.searchParams.get('pixel') ?? '').toLowerCase())
      const fromBrowser = Boolean(req.headers.get('origin'))
      const rawPayload = {
        fbc: fields.tracking._fbc,
        fbp: fields.tracking._fbp,
        ...(fromBrowser ? { client_ip_address: req.headers.get('x-forwarded-for')?.split(',')[0]?.trim(), client_user_agent: req.headers.get('user-agent') ?? undefined } : {}),
      }
      const task = async () => {
        await notifyNewLead(company.id, { id: outcome.leadId, createdAt: outcome.createdAt, insertedAt: outcome.createdAt }).catch(() => undefined)
        if (!pixelOff) {
          await sendConversionEvent({
            companyId: company.id,
            leadId: outcome.leadId,
            eventName: META_EVENT_NAMES.lead,
            eventId: fields.eventId ?? leadEventId(company.id, outcome.leadId),
            phone: outcome.phone.startsWith('email:') ? null : outcome.phone,
            email: outcome.email,
            name: outcome.name,
            productName: 'Formulário do site',
            rawPayload,
          }).catch(() => undefined)
        }
      }
      try { after(task) } catch { void task() }
    }

    const redirectTo = safeRedirect(req, fields.redirect)
    if (redirectTo) return NextResponse.redirect(redirectTo, { status: 303, headers: corsHeaders(req) })
    return reply(req, { ok: true, status: outcome.status, leadId: outcome.leadId }, outcome.status === 'created' ? 201 : 200)
  } catch (error) {
    // Nunca registra mensagem do driver nem corpo: só o tipo do erro.
    console.error('[lead-intake] erro interno', error instanceof Error ? error.name : 'erro_desconhecido')
    return reply(req, { ok: false, error: 'erro_interno' }, 500)
  }
}
