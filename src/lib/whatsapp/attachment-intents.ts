import { and, desc, eq, gt, inArray, isNull, like, or, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { sacAuditEvents, whatsappMessages } from '@/lib/db/schema'

export const ATTACHMENT_SEND_TIMEOUT_SECONDS = 300
export const ATTACHMENT_HASH_PREFIX = 'attachment:'

export function lockAttachmentCompany(companyId: number) {
  // A consulta seguinte lê o snapshot posterior à aquisição da trava.
  return db.execute(sql`select pg_advisory_xact_lock(1768842861, ${companyId}::int)`)
}

export function attachmentIntent(companyId: number) {
  return and(
    eq(whatsappMessages.companyId, companyId),
    eq(whatsappMessages.channel, 'whatsapp'),
    eq(whatsappMessages.direction, 'outbound'),
    like(whatsappMessages.outboundPayloadHash, ATTACHMENT_HASH_PREFIX + '%'),
  )
}

const unresolved = inArray(whatsappMessages.sendState, ['pending', 'uncertain'])
export const liveAttachmentReservation = and(
  eq(whatsappMessages.sendState, 'pending'),
  gt(whatsappMessages.createdAt, sql`(statement_timestamp() at time zone 'UTC') - make_interval(secs => ${ATTACHMENT_SEND_TIMEOUT_SECONDS})`),
)
export const lastAttachmentDispatch = sql`(${sacAuditEvents.payload}->>'lastDispatchAt')::numeric`
export const withinAttachmentRetryWindow = sql`${lastAttachmentDispatch} > extract(epoch from statement_timestamp()) - 600`
const activeAttachment = or(withinAttachmentRetryWindow, and(isNull(lastAttachmentDispatch), liveAttachmentReservation))

export function attachmentAudit(companyId: number) {
  return and(
    eq(sacAuditEvents.companyId, companyId),
    eq(sacAuditEvents.type, 'attachment_send_requested'),
    eq(sacAuditEvents.referenceType, 'whatsapp_message'),
    sql`${sacAuditEvents.referenceId} = ${whatsappMessages.id}::text`,
  )
}

export function attachmentBlockingQuery(companyId: number, phone: string, hash: string) {
  return db.select({ id: whatsappMessages.id }).from(whatsappMessages)
    .innerJoin(sacAuditEvents, attachmentAudit(companyId)).where(and(
      attachmentIntent(companyId), eq(whatsappMessages.phone, phone),
      eq(whatsappMessages.outboundPayloadHash, hash), activeAttachment,
    )).limit(1)
}

export async function readAttachmentState(companyId: number, phone: string) {
  const [row] = await db.select({ message: whatsappMessages }).from(whatsappMessages)
    .innerJoin(sacAuditEvents, attachmentAudit(companyId)).where(and(
      attachmentIntent(companyId), eq(whatsappMessages.phone, phone), unresolved, activeAttachment,
    )).orderBy(desc(whatsappMessages.id)).limit(1)
  return row?.message
}

export async function findAttachmentIntent(
  companyId: number, leadId: number, requestId: string, actorId: string, forStatus = false,
) {
  const [row] = await db.select({ message: whatsappMessages }).from(whatsappMessages)
    .innerJoin(sacAuditEvents, attachmentAudit(companyId)).where(and(
      attachmentIntent(companyId), eq(whatsappMessages.leadId, leadId), eq(whatsappMessages.clientRequestId, requestId),
      eq(sacAuditEvents.actorId, actorId),
      forStatus ? or(inArray(whatsappMessages.sendState, ['accepted', 'failed']), activeAttachment) : undefined,
    )).limit(1)
  return row?.message
}
