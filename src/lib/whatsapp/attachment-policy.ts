import { and, desc, eq, isNull, sql, type SQLWrapper } from 'drizzle-orm'
import { getAutomationPhoneVariants } from '@/lib/automations/policy'
import { db } from '@/lib/db'
import { companies, recoveryLeads, sacAuditEvents, whatsappMessages } from '@/lib/db/schema'
import { normalizeImportedPhone } from '@/lib/import-phone'
import { inboxMessageThread } from '@/lib/inbox-messages'
import { withConfirmationTransaction } from '@/lib/mass-dispatch-transaction'
import { getMetaWindowInfo } from '@/lib/meta-window'
import { OptOutBlockedError } from '@/lib/outbound-opt-out-guard'
import { phoneOptOutQuery } from '@/lib/phone-opt-out'
import {
  attachmentAudit, attachmentIntent, lastAttachmentDispatch, liveAttachmentReservation,
  lockAttachmentCompany, withinAttachmentRetryWindow,
} from './attachment-intents'

export const ATTACHMENT_RECIPIENT_CHANGED = 'O número do contato mudou, reabra a conversa.'
export const ATTACHMENT_BRAZIL_ONLY = 'anexo só para números do Brasil por enquanto'

export class AttachmentRecipientChangedError extends Error {
  constructor() {
    super(ATTACHMENT_RECIPIENT_CHANGED)
  }
}

interface Recipient {
  companyId: number
  leadId: number
  phone: string
  historyPhone: string
}

type AttachmentExecutor = { execute(query: SQLWrapper): PromiseLike<unknown> }

export function normalizeAttachmentPhone(raw: string) {
  const compact = raw.replace(/[().\s-]/g, '')
  if (!/^\+?\d+$/.test(compact)) return ''
  const explicitCountry = /^(?:\+|00)/.test(compact)
  const digits = compact.replace(/^(?:\+|00|0)/, '')
  const hasBrazilianDdi = /^55\d{10,11}$/.test(digits)
  if (explicitCountry && !hasBrazilianDdi) return ''

  const local = hasBrazilianDdi ? digits.slice(2) : digits
  if (!/^\d{2}(?:[2-9]\d{7}|9\d{8})$/.test(local)) return ''
  const normalized = normalizeImportedPhone(`+55${local}`)
  if (!normalized.ok) return ''
  return local.length === 10 && /[2-5]/.test(local[2]) ? `55${local}` : normalized.phone
}

/**
 * Janela de mídia da Meta: mesma regra de janela da conversa usada no envio de texto
 * (24h padrão, 72h quando o lead veio de anúncio Meta — src/lib/meta-window.ts), nunca
 * um prazo fixo próprio. Antes só olhava se havia inbound nas últimas 24h direto no SQL
 * (ignorava anúncio); por isso um lead de anúncio com 45h de janela ainda via "falha no
 * transporte, janela de 24h fechada" ao anexar mídia, mesmo com o badge mostrando aberto.
 */
export async function hasRecentAttachmentInbound(recipient: Recipient) {
  const variants = getAutomationPhoneVariants(recipient.phone)
  if (!variants.length) return false
  const variantsSql = sql.join(variants.map(value => sql`${value}`), sql`, `)
  const [inbound] = await db.select({ createdAt: whatsappMessages.createdAt }).from(whatsappMessages).where(and(
    eq(whatsappMessages.companyId, recipient.companyId), eq(whatsappMessages.direction, 'inbound'),
    sql`regexp_replace(coalesce(${whatsappMessages.phone}, ''), '[^0-9]', '', 'g') in (${variantsSql})`,
    inboxMessageThread('whatsapp'),
  )).orderBy(desc(whatsappMessages.createdAt)).limit(1)
  if (!inbound) return false

  const [lead] = await db.select({
    channel: recoveryLeads.channel,
    platform: recoveryLeads.platform,
    eventType: recoveryLeads.eventType,
    trackingSource: recoveryLeads.trackingSource,
    utmCampaign: recoveryLeads.utmCampaign,
  }).from(recoveryLeads)
    .where(and(eq(recoveryLeads.id, recipient.leadId), eq(recoveryLeads.companyId, recipient.companyId))).limit(1)

  const info = getMetaWindowInfo({
    lastInboundAt: inbound.createdAt ? inbound.createdAt.toISOString() : null,
    channel: lead?.channel,
    platform: lead?.platform,
    phone: recipient.phone,
    trackingSource: lead?.trackingSource,
    eventType: lead?.eventType,
    utmCampaign: lead?.utmCampaign,
  })
  return !info.requiresTemplate
}

export async function checkAttachmentDispatch(
  recipient: Recipient, intentId: number, actorId: string, phase: 'upload' | 'send' | 'fallback' | 'final',
  executor: AttachmentExecutor = db,
) {
  const { companyId, leadId, phone } = recipient
  const international = getAutomationPhoneVariants(phone)
  const national = international.map(number => number.slice(2))
  const forms = `^((\\+|00|0)?(${international.join('|')})|0?(${national.join('|')}))$`
  const compact = sql`regexp_replace(${recoveryLeads.phone}, '[().[:space:]-]', '', 'g')`
  const normalizedPhone = sql`case when ${compact} ~ ${forms} then ${phone}::text end`
  const eligible = db.select({
    phone: normalizedPhone.as('phone'),
    auditId: sql`${sacAuditEvents.id}`.as('audit_id'),
    optedOut: sql`exists (${phoneOptOutQuery(companyId, [...international, ...national], true)})`.as('opted_out'),
  }).from(recoveryLeads)
    .innerJoin(whatsappMessages, and(
      attachmentIntent(companyId), eq(whatsappMessages.id, intentId), eq(whatsappMessages.leadId, leadId),
      eq(whatsappMessages.phone, phone), eq(whatsappMessages.sendState, 'pending'),
    ))
    .innerJoin(sacAuditEvents, and(attachmentAudit(companyId), eq(sacAuditEvents.actorId, actorId)))
    .where(and(
      eq(recoveryLeads.id, leadId), eq(recoveryLeads.companyId, companyId),
      sql`${normalizedPhone} = ${phone}`,
      phase === 'fallback' || phase === 'final'
        ? withinAttachmentRetryWindow
        : and(isNull(lastAttachmentDispatch), liveAttachmentReservation),
    ))

  type Checked = { phone: string; opted_out: boolean }
  // A reserva, o número da ficha e o opt-out são lidos no mesmo snapshot.
  const result = phase === 'upload' || phase === 'final' ? await executor.execute(eligible) : (await db.batch([
    lockAttachmentCompany(companyId),
    db.execute<Checked>(sql`
      with eligible as (${eligible}), dispatched as (
        update ${sacAuditEvents}
        set payload = coalesce(${sacAuditEvents.payload}, '{}'::jsonb)
          || jsonb_build_object('lastDispatchAt', extract(epoch from clock_timestamp()))
        from eligible
        where ${sacAuditEvents.id} = eligible.audit_id and not eligible.opted_out
        returning eligible.phone
      )
      select phone, false as opted_out from dispatched
      union all select phone, opted_out from eligible where opted_out
    `),
  ]))[1]
  const rows = Array.isArray(result) ? result : result && typeof result === 'object' && 'rows' in result
    ? (result as { rows: unknown[] }).rows : []
  const checked = rows[0] as Checked | undefined
  if (!checked) throw new AttachmentRecipientChangedError()
  if (checked.opted_out) throw new OptOutBlockedError('opt_out')
  return checked.phone
}

export async function withAttachmentDispatchLock<T>(
  recipient: Recipient, intentId: number, actorId: string, dispatch: (phone: string) => Promise<T>,
) {
  return withConfirmationTransaction(async tx => {
    // A mesma linha é travada pela gravação de opt-out. Assim, ou o opt-out
    // confirma primeiro e este SELECT final bloqueia, ou o POST já começou
    // antes do opt-out ser confirmado; nunca existe um intervalo sem ordem.
    await tx.execute(sql`select ${companies.id} from ${companies} where ${companies.id} = ${recipient.companyId}::int for update`)
    const phone = await checkAttachmentDispatch(recipient, intentId, actorId, 'final', tx)
    return dispatch(phone)
  })
}
