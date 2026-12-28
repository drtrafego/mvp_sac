export const dynamic = 'force-dynamic'

import { getInheritedPauseFields } from '@/lib/bot-pause'
import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { recoveryLeads, whatsappMessages, settings } from '@/lib/db/schema'
import { authenticateAgentRequest } from '@/lib/agent-auth'
import { sendOutboundForLead } from '@/lib/outbound-send'
import { eq, and, asc, or, sql, inArray, isNull } from 'drizzle-orm'
import { resolveLeadForContact, type ResolvedLeadForContact } from '@/lib/contact-resolution'
import { BREVO_HISTORY_STATES, brevoHistoryStateRank, deriveBrevoHistoryState, normalizeBrevoEvents } from '@/lib/email/brevo-history'
import { applyOptOutForLead } from '@/lib/opt-out-tag'
import { resolveLeadDeliveryChannel } from '@/lib/lead-delivery-channel'
import { listMetaTemplates } from '@/lib/whatsapp/meta'
import { findApprovedMetaTemplate, renderApprovedMetaTemplate } from '@/lib/composer-policy'

type Params = { params: Promise<{ idOrSlug: string; contact: string }> }


function contactIdentifierErrorResponse(err: unknown): NextResponse | null {
  if (!(err instanceof Error)) return null
  if (!['Contato é obrigatório.', 'leadId inválido: use lead:<id> com um inteiro positivo.'].includes(err.message)) {
    return null
  }
  return NextResponse.json({ error: err.message }, { status: 400 })
}

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug, contact } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  let resolved: ResolvedLeadForContact
  try {
    resolved = await resolveLeadForContact(context.company.id, contact)
  } catch (err) {
    const response = contactIdentifierErrorResponse(err)
    if (response) return response
    throw err
  }
  if (resolved.ambiguous) {
    return NextResponse.json({
      error: 'Contato ambíguo: informe o telefone completo em formato E.164 ou use lead:<id>.',
    }, { status: 409 })
  }

  let contactFilter
  if (resolved.lead) {
    contactFilter = eq(whatsappMessages.leadId, resolved.lead.id)
  } else {
    const identifier = resolved.identifier
    if (identifier.kind === 'phone') {
      contactFilter = or(
        eq(whatsappMessages.phone, identifier.raw),
        identifier.digits
          ? sql`regexp_replace(${whatsappMessages.phone}, '\\D', '', 'g') = ${identifier.digits}`
          : undefined
      )
    } else {
      contactFilter = eq(whatsappMessages.leadId, identifier.leadId)
    }
  }

  const messages = await db
    .select()
    .from(whatsappMessages)
    .where(
      and(
        eq(whatsappMessages.companyId, context.company.id),
        contactFilter
      )
    )
    .orderBy(asc(whatsappMessages.createdAt))
    .limit(300)

  return NextResponse.json({
    ok: true,
    contact,
    count: messages.length,
    messages,
  })
}

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug, contact } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Informe um objeto JSON.' }, { status: 400 })
    }
    if (body.recordOnly != null && typeof body.recordOnly !== 'boolean') {
      return NextResponse.json({ error: 'O campo recordOnly deve ser booleano.' }, { status: 400 })
    }
    for (const key of ['content', 'mediaUrl', 'messageType', 'clientRequestId', 'subject', 'senderName', 'leadName', 'channel', 'templateName', 'templateLanguage', ...(body.recordOnly === true ? ['externalId', 'sendState', 'createdAt', 'providerEvents'] : [])]) {
      if (body[key] != null && typeof body[key] !== 'string') {
        return NextResponse.json({ error: `O campo ${key} deve ser texto.` }, { status: 400 })
      }
    }
    if (body.channel && !['whatsapp', 'instagram', 'email'].includes(body.channel)) {
      return NextResponse.json({ error: 'Canal inválido.' }, { status: 400 })
    }
    if (body.templateVariables != null && (typeof body.templateVariables !== 'object' || Array.isArray(body.templateVariables))) {
      return NextResponse.json({ error: 'O campo templateVariables deve ser um objeto (ex.: {"1":"valor"}).' }, { status: 400 })
    }
    const { content, messageType = 'text', mediaUrl, channel: requestedChannel = 'whatsapp' } = body
    const templateName = typeof body.templateName === 'string' ? body.templateName.trim() : ''
    const templateLanguage = typeof body.templateLanguage === 'string' ? body.templateLanguage.trim() : ''
    const templateVariables = (body.templateVariables && typeof body.templateVariables === 'object' && !Array.isArray(body.templateVariables))
      ? body.templateVariables as Record<string, unknown>
      : {}
    const recordOnly = body.recordOnly === true

    // Brevo can be called by an external runner. This branch records the
    // provider result in the tenant Inbox without invoking any transport,
    // follow-up, AI reply, or outbound bookkeeping. The explicit email:
    // identifier prevents an e-mail address from being interpreted as a
    // WhatsApp contact by the legacy path below.
    if (recordOnly && requestedChannel === 'email') {
      if (messageType !== 'text') return NextResponse.json({ error: 'Histórico Brevo aceita somente messageType text.' }, { status: 400 })
      if (mediaUrl) return NextResponse.json({ error: 'Histórico Brevo não aceita mídia.' }, { status: 400 })
      if (typeof content !== 'string' || !content.trim()) return NextResponse.json({ error: 'content é obrigatório para histórico Brevo.' }, { status: 400 })
      if (!contact.trim().toLowerCase().startsWith('email:')) return NextResponse.json({ error: 'Histórico Brevo exige contato no formato email:<endereço>.' }, { status: 400 })

      const email = contact.trim().slice('email:'.length).trim().toLowerCase()
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
        return NextResponse.json({ error: 'Endereço de e-mail inválido.' }, { status: 400 })
      }
      const externalId = typeof body.externalId === 'string' ? body.externalId.trim() : ''
      if (!externalId || externalId.length > 998 || /[\r\n]/.test(externalId)) {
        return NextResponse.json({ error: 'externalId Brevo é obrigatório e inválido.' }, { status: 400 })
      }
      const clientRequestId = typeof body.clientRequestId === 'string' ? body.clientRequestId.trim() : ''
      if (!clientRequestId || clientRequestId.length > 200) return NextResponse.json({ error: 'clientRequestId é obrigatório para histórico Brevo.' }, { status: 400 })
      const createdAt = typeof body.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(body.createdAt) ? new Date(body.createdAt) : null
      if (!createdAt || Number.isNaN(createdAt.getTime()) || createdAt.toISOString().slice(0, 19) !== body.createdAt!.slice(0, 19)) {
        return NextResponse.json({ error: 'createdAt é obrigatório e deve ser ISO UTC canônico.' }, { status: 400 })
      }
      if (createdAt.getTime() < Date.UTC(2026, 0, 1) || createdAt.getTime() > Date.now() + 5 * 60_000) {
        return NextResponse.json({ error: 'createdAt fora da janela permitida.' }, { status: 400 })
      }

      let providerEvents: string[] = []
      if (body.providerEvents) {
        try {
          const parsed = JSON.parse(body.providerEvents)
          if (!Array.isArray(parsed) || parsed.some(event => typeof event !== 'string')) throw new Error('invalid')
          providerEvents = normalizeBrevoEvents(parsed)
        } catch {
          return NextResponse.json({ error: 'providerEvents deve ser um JSON de eventos Brevo.' }, { status: 400 })
        }
      }
      const requestedState = typeof body.sendState === 'string' ? body.sendState.trim() : ''
      // When provider events are present they are authoritative; callers
      // cannot downgrade a delivered/bounced/opted-out result to "accepted".
      const sendState = providerEvents.length > 0 ? deriveBrevoHistoryState(providerEvents) : (requestedState || 'accepted')
      if (!(BREVO_HISTORY_STATES as readonly string[]).includes(sendState)) {
        return NextResponse.json({ error: 'sendState Brevo inválido.' }, { status: 400 })
      }

      const existingByExternal = await db.select({ id: whatsappMessages.id, leadId: whatsappMessages.leadId, clientRequestId: whatsappMessages.clientRequestId })
        .from(whatsappMessages)
        .where(and(
          eq(whatsappMessages.companyId, context.company.id),
          eq(whatsappMessages.channel, 'email'),
          eq(whatsappMessages.direction, 'outbound'),
          eq(whatsappMessages.externalId, externalId),
        )).limit(1)
      if (existingByExternal[0] && existingByExternal[0].clientRequestId !== clientRequestId) {
        return NextResponse.json({ error: 'Este messageId Brevo já está registrado com outra chave.' }, { status: 409 })
      }

      const emailLeads = await db.select().from(recoveryLeads)
        .where(and(eq(recoveryLeads.companyId, context.company.id), eq(recoveryLeads.email, email), eq(recoveryLeads.channel, 'email')))
        .limit(2)
      if (emailLeads.length > 1) return NextResponse.json({ error: 'E-mail ambíguo: existem vários leads de e-mail neste tenant.' }, { status: 409 })
      const lead = emailLeads[0]
      if (lead?.id && existingByExternal[0]?.leadId && existingByExternal[0].leadId !== lead.id) {
        return NextResponse.json({ error: 'messageId Brevo e e-mail apontam para leads diferentes.' }, { status: 409 })
      }
      // Fatia 11: descadastro no Brevo é opt-out da pessoa em todos os canais (consentimento + tag "Não receber mais").
      if (sendState === 'unsubscribed' && lead?.id) {
        await applyOptOutForLead({ companyId: context.company.id, leadId: lead.id, source: 'email', actor: 'brevo_descadastro', referenceId: externalId })
      }
      const leadName = typeof body.leadName === 'string' && body.leadName.trim() ? body.leadName.trim().slice(0, 200) : 'Contato por e-mail'
      const details = JSON.stringify({ provider: 'brevo', status: sendState, events: providerEvents })
      const senderName = typeof body.senderName === 'string' ? body.senderName.trim().slice(0, 200) : context.agentName

      // Eventos do Brevo chegam depois do aceite (entregue, bounce, descadastro). O MESMO registro (mesma
      // chave e messageId) sobe de estado só para frente e nunca volta. Tudo é validado antes de escrever.
      if (existingByExternal[0] && providerEvents.length > 0) {
        const [current] = await db.select({ id: whatsappMessages.id, leadId: whatsappMessages.leadId, content: whatsappMessages.content, sendState: whatsappMessages.sendState })
          .from(whatsappMessages)
          .where(and(eq(whatsappMessages.id, existingByExternal[0].id), eq(whatsappMessages.companyId, context.company.id)))
          .limit(1)
        if (!current || !lead || current.leadId !== lead.id || current.content !== content) {
          return NextResponse.json({ error: 'Esta chave pertence a outro histórico Brevo.' }, { status: 409 })
        }
        const rank = brevoHistoryStateRank(sendState)
        if (brevoHistoryStateRank(current.sendState) < rank) {
          const lowerStates = BREVO_HISTORY_STATES.filter(state => brevoHistoryStateRank(state) < rank)
          await db.update(whatsappMessages)
            .set({ sendState, reasoning: details })
            .where(and(
              eq(whatsappMessages.id, current.id),
              eq(whatsappMessages.companyId, context.company.id),
              or(isNull(whatsappMessages.sendState), inArray(whatsappMessages.sendState, lowerStates)),
            ))
        }
      }

      // neon-http does not implement db.transaction(). Keep lead creation and
      // message creation in one SQL statement: PostgreSQL executes the whole
      // statement atomically, so a failure after the lead CTE rolls back both
      // writes. The INSERT ... SELECT also lets a replay use the same lead
      // without a second transport or a partial write between requests.
      const recordResult = await db.execute(sql`
        WITH matching_lead AS (
          SELECT id, phone
          FROM recovery_leads
          WHERE company_id = ${context.company.id}
            AND email = ${email}
            AND channel = 'email'
        ), inserted_lead AS (
          INSERT INTO recovery_leads (
            company_id, phone, name, email, channel, platform, event_type,
            status, tracking_source, created_at, updated_at
          )
          SELECT ${context.company.id}, ${`email:${email}`}, ${leadName}, ${email},
            'email', 'sac', 'email_outbound_history', 'pending',
            'brevo_external_history', ${createdAt}, ${createdAt}
          WHERE NOT EXISTS (SELECT 1 FROM matching_lead)
          ON CONFLICT (company_id, phone)
            WHERE platform IN ('instagram', 'sac', 'hermes', 'import_planilha')
            DO UPDATE SET phone = EXCLUDED.phone
          RETURNING id, phone
        ), resolved_lead AS (
          SELECT id, phone FROM matching_lead
          UNION ALL
          SELECT id, phone FROM inserted_lead
        ), inserted_message AS (
          INSERT INTO whatsapp_messages (
            company_id, lead_id, phone, channel, direction, content,
            message_type, sent_by, sender_name, external_id, send_state,
            client_request_id, reasoning, created_at
          )
          SELECT ${context.company.id}, lead.id, lead.phone, 'email', 'outbound',
            ${content}, 'text', 'system', ${senderName}, ${externalId},
            ${sendState}, ${clientRequestId}, ${details}, ${createdAt}
          FROM resolved_lead AS lead
          ON CONFLICT (company_id, client_request_id)
            WHERE client_request_id IS NOT NULL
            DO NOTHING
          RETURNING id AS "messageId", lead_id AS "leadId", external_id AS "externalId",
            content, send_state AS "sendState"
        )
        SELECT "messageId", "leadId", "externalId", content, "sendState", TRUE AS inserted
        FROM inserted_message
        UNION ALL
        SELECT id AS "messageId", lead_id AS "leadId", external_id AS "externalId",
          content, send_state AS "sendState", FALSE AS inserted
        FROM whatsapp_messages
        WHERE company_id = ${context.company.id}
          AND client_request_id = ${clientRequestId}
        LIMIT 1
      `)
      const recordRows = Array.isArray(recordResult)
        ? recordResult as Array<Record<string, unknown>>
        : (recordResult && typeof recordResult === 'object' && Array.isArray((recordResult as { rows?: unknown }).rows)
          ? (recordResult as { rows: Array<Record<string, unknown>> }).rows
          : [])
      const recordRow = recordRows[0]
      if (!recordRow) return NextResponse.json({ error: 'Não foi possível registrar o histórico Brevo atomicamente.' }, { status: 500 })
      const inserted = recordRow.inserted === true || recordRow.inserted === 't'
      const recorded = (await db.select().from(whatsappMessages)
        .where(and(eq(whatsappMessages.companyId, context.company.id), eq(whatsappMessages.clientRequestId, clientRequestId))).limit(1))[0]
      if (!recorded) return NextResponse.json({ error: 'Não foi possível recuperar o registro idempotente.' }, { status: 500 })
      const expectedLeadId = lead?.id ?? Number(recordRow.leadId)
      // Replay com estado igual ou mais avançado já gravado (ex.: sync reexecutado) é idempotente, não conflito.
      const stateAlreadyCovers = !inserted && brevoHistoryStateRank(recorded.sendState) >= brevoHistoryStateRank(sendState)
      if (recorded.leadId !== expectedLeadId || recorded.externalId !== externalId || recorded.content !== content || (recorded.sendState !== sendState && !stateAlreadyCovers)) {
        return NextResponse.json({ error: 'Esta chave pertence a outro histórico Brevo.' }, { status: 409 })
      }
      return NextResponse.json({ ok: true, message: inserted ? 'Histórico Brevo registrado sem envio.' : 'Histórico Brevo já existente.', idempotentReplay: !inserted, sentMessage: recorded }, { status: inserted ? 201 : 200 })
    }

    if (!recordOnly && !content?.trim() && !mediaUrl && messageType !== 'template') {
      return NextResponse.json({ error: 'Conteúdo da mensagem ou mediaUrl é obrigatório' }, { status: 400 })
    }
    if (!recordOnly && messageType === 'template' && (!templateName || !templateLanguage)) {
      return NextResponse.json({ error: 'templateName e templateLanguage são obrigatórios para messageType template.' }, { status: 400 })
    }
    if (recordOnly) {
      if (messageType !== 'template') return NextResponse.json({ error: 'recordOnly aceita somente messageType template.' }, { status: 400 })
      if (typeof content !== 'string' || !content.trim()) return NextResponse.json({ error: 'content é obrigatório para recordOnly.' }, { status: 400 })
      if (content.length > 4096) return NextResponse.json({ error: 'content excede 4096 caracteres.' }, { status: 400 })
      if (typeof body.externalId !== 'string' || !/^wamid\.[A-Za-z0-9+/=_-]{10,300}$/.test(body.externalId.trim())) return NextResponse.json({ error: 'externalId deve ser um wamid válido para recordOnly.' }, { status: 400 })
      if (body.sendState != null && body.sendState !== 'accepted') return NextResponse.json({ error: 'recordOnly aceita somente sendState accepted.' }, { status: 400 })
      const earlyRequestId =
        (typeof body.clientRequestId === 'string' && body.clientRequestId.trim()) ||
        req.headers.get('x-client-request-id')?.trim() ||
        null
      if (!earlyRequestId) return NextResponse.json({ error: 'clientRequestId é obrigatório para recordOnly.' }, { status: 400 })
      if (earlyRequestId.length > 200) return NextResponse.json({ error: 'clientRequestId é muito longo.' }, { status: 400 })
      const parsed = typeof body.createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(body.createdAt) ? new Date(body.createdAt) : null
      if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== body.createdAt.slice(0, 19)) {
        return NextResponse.json({ error: 'createdAt é obrigatório e deve ser ISO UTC canônico e existente (AAAA-MM-DDTHH:MM:SSZ).' }, { status: 400 })
      }
      if (parsed.getTime() < Date.UTC(2026, 0, 1) || parsed.getTime() > Date.now() + 5 * 60_000) return NextResponse.json({ error: 'createdAt fora da janela permitida.' }, { status: 400 })
    }

    let resolved: ResolvedLeadForContact
    try {
      resolved = await resolveLeadForContact(context.company.id, contact)
    } catch (err) {
      const response = contactIdentifierErrorResponse(err)
      if (response) return response
      throw err
    }
    if (resolved.ambiguous) {
      return NextResponse.json({
        error: 'Contato ambíguo: informe o telefone completo em formato E.164 ou use lead:<id>.',
      }, { status: 409 })
    }

    // Encontra lead correspondente
    let lead = resolved.lead

    // recordOnly nunca cria lead: só registra histórico de lead já existente.
    if (!lead && recordOnly) {
      return NextResponse.json({ error: 'Lead não encontrado para registro externo.' }, { status: 404 })
    }

    // Se lead não existir, auto-cria
    if (!lead) {
      // BUG real achado em 21/12/2026 (Lote 1 de mineração, 1º envio de
      // e-mail a contato nunca visto): este bloco nunca setava a coluna
      // `email`, só `phone` com o pseudo-identificador "email:<endereço>"
      // (mesma convenção do webhook Brevo, src/app/api/webhooks/brevo/
      // [slug]/route.ts). Sem `email`, o envio seguinte falhava sempre em
      // outbound-send.ts ("Contato sem endereço de e-mail.") — todo
      // primeiro contato por e-mail pela API estava bloqueado.
      const contactEmail = requestedChannel === 'email' && contact.trim().toLowerCase().startsWith('email:')
        ? contact.trim().slice('email:'.length).trim().toLowerCase()
        : null
      // Pedido do Gastão (21/12/2026, via Luana, áudio): disparo em massa
      // (Lote 1) criava lead com nome genérico "Contato 1234" por não ter
      // como informar o nome real (ex.: nome da empresa minerada) na
      // criação. `leadName` é opcional e só vale na CRIAÇÃO: lead já
      // existente nunca tem o nome trocado por aqui.
      const leadNameInput = typeof body.leadName === 'string' ? body.leadName.trim().slice(0, 200) : ''
      // qa (21/12/2026) achou e reproduziu um bug real aqui: pra contato
      // "email:<endereço>", `resolved.identifier.kind` é sempre 'phone' (não
      // existe kind 'email' em contact-resolution.ts), e `digits` vem de
      // normalizeContactDigits aplicado à string INTEIRA "email:<endereço>".
      // Se o e-mail tem QUALQUER dígito (comum: "contato2024@...",
      // "vendas01@..."), `digits` fica truthy e vira o phone gravado — só os
      // dígitos, não o e-mail inteiro. Dois e-mails diferentes com os mesmos
      // dígitos (ex.: dois domínios de 2024) colidiam no mesmo lead, e a 2ª
      // mensagem ia pro contato ERRADO, sem erro nenhum. `contactEmail`
      // sempre vence aqui, nunca passa pela extração de dígitos.
      const leadPhone = contactEmail
        ? `email:${contactEmail}`
        : resolved.identifier.kind === 'phone'
          ? (resolved.identifier.digits || resolved.identifier.raw)
          : contact
      // BUG real achado em 28/12/2026 (abordagem diária da AutonomIA,
      // incidente do Gastão "respostas ficando em chats diferentes"): este
      // insert nunca setava `platform`, então o lead nascia com platform NULL
      // — fora da lista que o índice único recovery_leads_chat_company_phone_unique
      // cobre (`platform in ('instagram','sac','hermes','import_planilha')`,
      // ver webhooks/whatsapp/route.ts). Quando o contato respondia rápido no
      // WhatsApp, o upsert do webhook não enxergava esse lead como conflito
      // (o arbiter do ON CONFLICT só considera linhas que satisfazem o WHERE
      // do índice) e criava um SEGUNDO lead pro mesmo telefone — a resposta
      // real do cliente caía num chat diferente do que recebeu a abordagem.
      // `platform: 'sac'` aqui iguala o valor que o webhook já usa pro mesmo
      // tipo de conversa, fechando essa lacuna pra leads criados a partir de agora.
      const [newLead] = await db
        .insert(recoveryLeads)
        .values({
          ...(await getInheritedPauseFields(context.company.id, requestedChannel)),
          companyId: context.company.id,
          phone: leadPhone,
          ...(contactEmail ? { email: contactEmail } : {}),
          name: leadNameInput || (contactEmail ? `Contato ${contactEmail.split('@')[0].slice(-4)}` : `Contato ${contact.slice(-4)}`),
          channel: requestedChannel,
          platform: 'sac',
          status: 'in_conversation',
          eventType: 'api_outbound',
        })
        .returning()
      lead = newLead
    }

    // O canal informado pela API só inicializa um lead novo. Para leads
    // existentes (e após a criação), o próprio lead é a fonte única do
    // transporte; um override conflitante no body é deliberadamente ignorado.
    const senderDisplayName = body.senderName || context.agentName
    const clientRequestId =
      (typeof body.clientRequestId === 'string' && body.clientRequestId.trim()) ||
      req.headers.get('x-client-request-id')?.trim() ||
      null

    if (recordOnly) {
      const createdAt = new Date(body.createdAt)

      // Registro histórico de uma aceitação que já ocorreu fora do SAC.
      // Não usa sendOutboundForLead: portanto não chama transporte, não toca
      // o lead e não inicia follow-up, IA ou qualquer automação.
      const phone = lead.phone.replace(/\D/g, '')
      if (!phone) return NextResponse.json({ error: 'Contato sem telefone válido para registro WhatsApp.' }, { status: 400 })
      const sameWamid = await db.select({ id: whatsappMessages.id, leadId: whatsappMessages.leadId, clientRequestId: whatsappMessages.clientRequestId })
        .from(whatsappMessages)
        .where(and(
          eq(whatsappMessages.companyId, context.company.id),
          eq(whatsappMessages.direction, 'outbound'),
          eq(whatsappMessages.externalId, body.externalId.trim()),
        ))
        .limit(1)
      if (sameWamid[0] && (sameWamid[0].leadId !== lead.id || sameWamid[0].clientRequestId !== clientRequestId)) {
        return NextResponse.json({ error: 'Este wamid já está registrado em outro envio.' }, { status: 409 })
      }
      const [inserted] = await db.insert(whatsappMessages).values({
        companyId: context.company.id,
        leadId: lead.id,
        phone,
        channel: 'whatsapp',
        direction: 'outbound',
        content,
        messageType: 'template',
        sentBy: 'system',
        externalId: body.externalId.trim(),
        sendState: 'accepted',
        clientRequestId,
        createdAt,
      }).onConflictDoNothing().returning()
      const [recorded] = inserted ? [inserted] : await db.select().from(whatsappMessages)
        .where(and(
          eq(whatsappMessages.companyId, context.company.id),
          eq(whatsappMessages.clientRequestId, clientRequestId),
        ))
        .limit(1)
      if (!recorded) throw new Error('Não foi possível recuperar o registro idempotente.')
      if (!inserted && (
        recorded.leadId !== lead.id
        || recorded.externalId !== body.externalId.trim()
        || recorded.content !== content
        || recorded.direction !== 'outbound'
      )) {
        return NextResponse.json({
          error: 'Esta chave pertence a outro registro. Não reutilize clientRequestId para contato, wamid ou conteúdo diferentes.',
        }, { status: 409 })
      }

      return NextResponse.json({
        ok: true,
        message: inserted ? 'Mensagem externa registrada sem envio.' : 'Registro externo já existente.',
        idempotentReplay: !inserted,
        sentMessage: recorded,
      }, { status: inserted ? 201 : 200 })
    }

    let preparedContent: string = content || ''
    let outboundTemplate: { name: string; language: string; values: string[]; names: Array<string | undefined> } | null = null
    if (messageType === 'template') {
      const effectiveChannel = resolveLeadDeliveryChannel(lead)
      if (effectiveChannel !== 'whatsapp') {
        return NextResponse.json({ error: 'Templates Meta só podem ser enviados em uma conversa WhatsApp.' }, { status: 400 })
      }
      const [config] = await db.select({
        whatsappProvider: settings.whatsappProvider,
        metaWabaId: settings.metaWabaId,
        metaAccessToken: settings.metaAccessToken,
        metaPhoneNumberId: settings.metaPhoneNumberId,
      }).from(settings).where(eq(settings.companyId, context.company.id)).limit(1)
      if (config?.whatsappProvider !== 'meta' || !config.metaWabaId || !config.metaAccessToken || !config.metaPhoneNumberId) {
        return NextResponse.json({ error: 'A empresa não tem uma conta WhatsApp Meta configurada para este template.' }, { status: 400 })
      }
      let approvedTemplate
      try {
        const templates = await listMetaTemplates(config.metaWabaId, config.metaAccessToken)
        approvedTemplate = findApprovedMetaTemplate(templates, templateName, templateLanguage)
      } catch {
        return NextResponse.json({ error: 'Não foi possível confirmar o template aprovado na Meta agora.' }, { status: 502 })
      }
      if (!approvedTemplate) return NextResponse.json({ error: 'Este template não está APPROVED para a WABA desta empresa.' }, { status: 400 })
      const rendered = renderApprovedMetaTemplate(approvedTemplate, templateVariables)
      if (rendered.missing.length > 0) {
        return NextResponse.json({ error: `Preencha as variáveis obrigatórias do template: ${rendered.missing.map(index => `{{${index}}}`).join(', ')}.` }, { status: 400 })
      }
      preparedContent = rendered.content
      outboundTemplate = { name: templateName, language: templateLanguage, values: rendered.values, names: rendered.names }
    } else if (templateName || templateLanguage || Object.keys(templateVariables).length > 0) {
      return NextResponse.json({ error: 'Dados de template só podem ser enviados com messageType template.' }, { status: 400 })
    }

    const sendResult = await sendOutboundForLead({
      companyId: context.company.id,
      lead,
      content: preparedContent,
      mediaUrl,
      messageType,
      templateName: outboundTemplate?.name,
      templateLanguage: outboundTemplate?.language,
      templateVariableValues: outboundTemplate?.values,
      templateVariableNames: outboundTemplate?.names,
      clientRequestId,
      sentBy: 'bot',
      senderName: senderDisplayName,
      agentId: context.agentId,
      subject: body.subject || 'Mensagem de Atendimento',
    })

    if (!sendResult.ok) {
      return NextResponse.json(
        {
          error: sendResult.error || 'Falha no transporte de envio',
          isTimeout: sendResult.isTimeout,
          message: sendResult.message
            ? {
                id: sendResult.message.id,
                phone: sendResult.message.phone,
                channel: sendResult.message.channel,
                direction: sendResult.message.direction,
                content: sendResult.message.content,
                messageType: sendResult.message.messageType,
                mediaUrl: sendResult.message.mediaUrl,
                sentBy: sendResult.message.sentBy,
                senderName: sendResult.message.senderName,
                sendState: sendResult.message.sendState,
                sendError: sendResult.message.sendError,
                clientRequestId: sendResult.message.clientRequestId,
                createdAt: sendResult.message.createdAt?.toISOString() ?? null,
              }
            : null,
        },
        { status: sendResult.status },
      )
    }

    const msg = sendResult.message!

    if (!sendResult.idempotentReplay) {
      try {
        // Atualiza lastActionBy do agente no lead
        await db
          .update(recoveryLeads)
          .set({
            lastActionBy: `${senderDisplayName} (Agente IA)`,
          })
          .where(eq(recoveryLeads.id, lead.id))

        // Log de auditoria
        const { logAgentActivity } = await import('@/lib/agent-auth')
        await logAgentActivity({
          companyId: context.company.id,
          agentName: senderDisplayName,
          agentId: context.agentId,
          action: 'send_message',
          entityType: 'message',
          entityId: String(msg.id),
          details: {
            leadId: lead.id,
            channel: msg.channel,
            phone: lead.phone,
            preview: (content || '').slice(0, 80),
          },
        })
      } catch {
        console.warn('[SAC v1] Envio aceito; auditoria complementar pendente', { leadId: lead.id, messageId: msg.id })
      }
    }

    return NextResponse.json({
      ok: true,
      message: 'Mensagem aceita pelo transporte e registrada.',
      idempotentReplay: sendResult.idempotentReplay || false,
      sentMessage: msg,
    }, { status: sendResult.idempotentReplay ? 200 : 201 })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Erro ao enviar mensagem'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
