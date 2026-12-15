import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import { AuthError, ForbiddenError, requireCompanyRole } from '@/lib/auth'
import { db } from '@/lib/db'
import { recoveryLeads, whatsappMessages } from '@/lib/db/schema'
import { resolveLeadDeliveryChannel } from '@/lib/lead-delivery-channel'
import {
  attachmentFormat, attachmentSizeError, ATTACHMENT_BODY_BYTES,
  ATTACHMENT_CAPTION_LIMIT,
} from '@/lib/whatsapp/attachment'
import {
  ATTACHMENT_SEND_TIMEOUT_SECONDS, findAttachmentIntent, readAttachmentState,
} from '@/lib/whatsapp/attachment-intents'
import { ATTACHMENT_BRAZIL_ONLY, ATTACHMENT_RECIPIENT_CHANGED, normalizeAttachmentPhone } from '@/lib/whatsapp/attachment-policy'
import { inboxMessageParticipants, inboxMessageThread } from '@/lib/inbox-messages'
import { matchesAttachmentSignature } from '@/lib/whatsapp/attachment-signature'
import { sanitizeCaption, sanitizeFilename } from '@/lib/whatsapp/inbound-media'
import { MEDIA_WINDOW_ERROR, sendInboxAttachment } from '@/lib/whatsapp/send-inbox-attachment'

export const runtime = 'nodejs'
export const maxDuration = 300

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

function rejected(error: string, status: number) {
  return json({ error, rejected: true }, status)
}

function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]{1,200}$/.test(value)
}

function serializeMessage(row?: typeof whatsappMessages.$inferSelect | null) {
  return row && {
    id: row.id, phone: row.phone, channel: row.channel, direction: row.direction, content: row.content,
    messageType: row.messageType, mediaUrl: row.mediaUrl, sentBy: row.sentBy,
    sendState: row.sendState === 'pending' && row.createdAt && Date.now() - row.createdAt.getTime() >= ATTACHMENT_SEND_TIMEOUT_SECONDS * 1000
      ? 'uncertain' : row.sendState,
    sendError: row.sendError, clientRequestId: row.clientRequestId,
    leadId: row.leadId, createdAt: row.createdAt?.toISOString() ?? null,
  }
}

async function boundedForm(req: Request) {
  if (!req.headers.get('content-type')?.startsWith('multipart/form-data;') || !req.body) return null
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > ATTACHMENT_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        return 'too-large'
      }
      chunks.push(value)
    }
    return await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers.get('content-type')! } }).formData()
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}

type RouteContext = { params: Promise<{ leadId: string }> }

async function withLead({ params }: RouteContext, run: (context: {
  lead: typeof recoveryLeads.$inferSelect
  phone: string
  user: Awaited<ReturnType<typeof requireCompanyRole>>['user']
}) => Promise<Response>) {
  const { leadId: rawLeadId } = await params
  const leadId = Number(rawLeadId)
  if (!/^\d+$/.test(rawLeadId) || !Number.isSafeInteger(leadId) || leadId <= 0) return json({ error: 'Lead inválido.' }, 400)
  try {
    const { company, user } = await requireCompanyRole('membro')
    const [lead] = await db.select().from(recoveryLeads)
      .where(and(eq(recoveryLeads.id, leadId), eq(recoveryLeads.companyId, company.id))).limit(1)
    if (!lead) return json({ error: 'Lead não encontrado.' }, 404)
    const phone = normalizeAttachmentPhone(lead.phone)
    return await run({ lead, phone, user })
  } catch (error) {
    if (error instanceof AuthError) return json({ error: 'Entre na sua conta para enviar anexos.' }, 401)
    if (error instanceof ForbiddenError) return json({ error: 'Sem acesso a este atendimento.' }, 403)
    return json({ error: 'Não foi possível confirmar o estado do anexo. Confira o histórico antes de tentar novamente.' }, 500)
  }
}

export function GET(req: Request, context: RouteContext) {
  return withLead(context, async ({ lead, phone, user }) => {
    const requestId = new URL(req.url).searchParams.get('requestId')
    if (requestId !== null && !validRequestId(requestId)) return json({ error: 'Chave de envio inválida.' }, 400)
    const message = requestId ? await findAttachmentIntent(lead.companyId, lead.id, requestId, user.id, true) : undefined
    const pending = serializeMessage(await readAttachmentState(lead.companyId, phone))
    return json({
      scope: `${lead.companyId}:${user.id}`, message: serializeMessage(message),
      pending: pending && { ...pending, clientRequestId: null },
    })
  })
}

export function POST(req: Request, context: RouteContext) {
  const site = req.headers.get('sec-fetch-site')
  if (req.headers.get('origin') !== new URL(req.url).origin || (site !== null && site !== 'same-origin')) {
    return json({ error: 'Origem do envio inválida.' }, 403)
  }

  return withLead(context, async ({ lead, phone, user }) => {
    const { companyId, id: leadId } = lead
    if (Number(req.headers.get('content-length')) > ATTACHMENT_BODY_BYTES) return rejected('O anexo excede o limite de 3 MiB.', 413)
    const form = await boundedForm(req)
    if (form === 'too-large') return rejected('O anexo excede o limite de 3 MiB.', 413)
    if (!form) return rejected('Envie o arquivo em multipart/form-data.', 400)
    const actorName = user.displayName || user.primaryEmail || 'Atendente'
    const scope = form.get('scope')
    if (scope !== null && scope !== `${companyId}:${user.id}`) {
      return rejected('A conta mudou. Confira o estado do anexo com o atendente atual.', 409)
    }
    const requestId = form.get('clientRequestId')
    if (!validRequestId(requestId)) return rejected('Chave de envio inválida.', 400)
    if (form.has('action') || form.has('index') || form.has('size') || form.getAll('file').length !== 1) {
      return rejected('Envie um arquivo inteiro por requisição.', 400)
    }
    if (resolveLeadDeliveryChannel(lead) !== 'whatsapp') {
      const [thread] = await db.select({ id: whatsappMessages.id }).from(whatsappMessages).where(and(
        eq(whatsappMessages.companyId, companyId), inboxMessageParticipants(leadId, lead.phone),
        inboxMessageThread('whatsapp'),
      )).limit(1)
      if (!thread) return rejected('Abra uma conversa de WhatsApp para enviar anexos.', 400)
    }
    const recipientPhone = form.get('recipientPhone')
    if (typeof recipientPhone !== 'string' || !recipientPhone.trim()) {
      return rejected('Confira o número do destinatário antes de enviar.', 400)
    }
    const expectedPhone = normalizeAttachmentPhone(recipientPhone)
    if (!phone || !expectedPhone) return rejected(ATTACHMENT_BRAZIL_ONLY, 422)
    if (expectedPhone !== phone) return rejected(ATTACHMENT_RECIPIENT_CHANGED, 409)

    const file = form.get('file')
    const filename = file instanceof File && file.name.length <= 200 ? sanitizeFilename(file.name) : null
    const format = filename ? attachmentFormat(filename) : null
    if (!(file instanceof File) || !filename || !format || format.extension === 'webp') {
      return rejected('Formato de arquivo não aceito. Use JPG ou PNG para imagens.', 415)
    }
    const sizeError = attachmentSizeError(format.kind, file.size)
    if (sizeError) return rejected(sizeError, file.size > 0 ? 413 : 400)

    const caption = form.get('caption')
    if (caption !== null && (typeof caption !== 'string' || caption.length > ATTACHMENT_CAPTION_LIMIT
        || (format.kind === 'audio' && caption.trim()))) {
      return rejected('A legenda deve ter até 1.000 caracteres e só é aceita para imagens e documentos.', 400)
    }
    const bytes = Buffer.from(await file.arrayBuffer())
    if (!matchesAttachmentSignature(bytes, format.extension)) {
      return rejected('O arquivo está incompleto ou o conteúdo não corresponde ao formato selecionado.', 415)
    }
    const result = await sendInboxAttachment({
      companyId, lead, channelOverride: 'whatsapp', clientRequestId: requestId,
      messageType: format.kind, content: sanitizeCaption(caption), sentBy: 'human', senderName: actorName,
      attachment: { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), filename, mime: format.mime,
        actorId: user.id, phone },
    })
    const message = serializeMessage(result.message)
    if (result.ok) return json({ message })
    const windowClosed = result.error === MEDIA_WINDOW_ERROR
    return json({
      message, error: result.error, rejected: result.message?.sendState === 'failed' || result.status === 409,
      ...(windowClosed ? { code: 'META_TEMPLATE_REQUIRED' } : {}),
    }, windowClosed ? 400 : result.status)
  })
}
