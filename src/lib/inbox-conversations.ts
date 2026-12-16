import { and, desc, eq, inArray, isNull, isNotNull, not, or, sql, type SQL } from 'drizzle-orm'
import { db } from '@/lib/db'
import { recoveryLeads, whatsappMessages } from '@/lib/db/schema'
import { channelWhereCondition, normalizePhoneDigits } from '@/lib/inbox-channel-filter'
import { isDirectOrganicSourceFilter, normalizeInboxSourceFilter } from '@/lib/inbox-source-filter'
import { getEmailEngagement, type EmailEngagement } from '@/lib/email-engagement'

export const INBOX_PAGE_SIZE = 75
export const INBOX_PAGE_SIZE_MAX = 100

export interface ConversationSummary {
  id: number
  phone: string
  name: string | null
  email?: string | null
  eventType: string
  status: string | null
  productName: string | null
  productValue?: number | null
  platform?: string | null
  channel?: string | null
  botPaused?: boolean
  botPausedAt?: string | null
  botPausedBy?: string | null
  trackingSource?: string | null
  utmCampaign?: string | null
  adsetName?: string | null
  adName?: string | null
  allOrigins?: string[]
  allEventTypes?: string[]
  lastMessage: string | null
  // Tipo da última mensagem: a prévia mostra "📷 Imagem" etc. quando não há texto.
  lastMessageType?: string | null
  lastDirection: string | null
  lastMessageAt: string | null
  lastInboundAt?: string | null
  lastOutboundAt?: string | null
  createdAt?: string | null
  unread: number
  emailEngagement?: EmailEngagement | null
  matchedSnippet?: string | null
  matchedMessageId?: number | null
  matchedMessageAt?: string | null
}

export interface InboxPage {
  conversations: ConversationSummary[]
  nextCursor: string | null
  hasMore: boolean
}

export interface InboxPageOptions {
  companyId: number
  channel?: string | null
  source?: string | null
  status?: string | null
  query?: string | null
  cursor?: string | null
  limit?: number
  includeInstagramInGeneral?: boolean
}

type Cursor = { at: string; id: number }

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

export function decodeInboxCursor(value: string | null | undefined): Cursor | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<Cursor>
    if (typeof parsed.at !== 'string' || !Number.isInteger(parsed.id) || !Number.isFinite(Date.parse(parsed.at))) {
      return null
    }
    return { at: parsed.at, id: parsed.id! }
  } catch {
    return null
  }
}

export function createSafeSnippet(content: string | null | undefined, query: string): string | null {
  if (!content) return null
  const sanitized = content
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

  const idx = sanitized.toLowerCase().indexOf(query.toLowerCase())
  if (idx === -1) {
    return sanitized.length > 60 ? sanitized.slice(0, 60) + '…' : sanitized
  }
  const start = Math.max(0, idx - 25)
  const end = Math.min(sanitized.length, idx + query.length + 25)
  return (start > 0 ? '…' : '') + sanitized.slice(start, end) + (end < sanitized.length ? '…' : '')
}

export async function loadInboxPage(options: InboxPageOptions): Promise<InboxPage> {
  const limit = Math.min(INBOX_PAGE_SIZE_MAX, Math.max(1, options.limit ?? INBOX_PAGE_SIZE))
  // Most writers advance lastActionAt, but historical/import paths can insert
  // a message without touching the lead in the same request. Aggregate those
  // messages once per tenant and merge them with the indexed lead activity
  // key. Keep the channel in this relation: the Inbox only exposes a lead in
  // the channel that actually has message history.
  const normalizedMessagePhoneForActivity = sql<string>`regexp_replace(${whatsappMessages.phone}, '\\D', '', 'g')`
  const messageChannelForActivity = sql<string>`coalesce(${whatsappMessages.channel}, 'whatsapp')`
  const latestMessageByLead = db
    .select({
      leadId: whatsappMessages.leadId,
      messageChannel: messageChannelForActivity.as('lead_message_channel'),
      latestAt: sql<Date>`max(${whatsappMessages.createdAt})`.as('lead_latest_at'),
    })
    .from(whatsappMessages)
    .where(and(
      eq(whatsappMessages.companyId, options.companyId),
      sql`${whatsappMessages.leadId} is not null`,
    ))
    .groupBy(whatsappMessages.leadId, messageChannelForActivity)
    .as('inbox_latest_message_by_lead')

  const latestMessageByPhone = db
    .select({
      normalizedPhone: normalizedMessagePhoneForActivity.as('phone_normalized'),
      messageChannel: messageChannelForActivity.as('phone_message_channel'),
      latestAt: sql<Date>`max(${whatsappMessages.createdAt})`.as('phone_latest_at'),
    })
    .from(whatsappMessages)
    .where(and(
      eq(whatsappMessages.companyId, options.companyId),
      isNull(whatsappMessages.leadId),
      sql`${whatsappMessages.phone} is not null`,
    ))
    .groupBy(normalizedMessagePhoneForActivity, messageChannelForActivity)
    .as('inbox_latest_message_by_phone')

  const normalizedLeadPhoneForActivity = sql<string>`regexp_replace(${recoveryLeads.phone}, '\\D', '', 'g')`
  const leadActivityAt = sql<Date>`COALESCE(${recoveryLeads.lastActionAt}, ${recoveryLeads.updatedAt}, ${recoveryLeads.createdAt})`
  const activityAt = sql<Date>`GREATEST(
    ${leadActivityAt},
    ${latestMessageByLead.latestAt},
    ${latestMessageByPhone.latestAt}
  )`
  const sourceFilter = normalizeInboxSourceFilter(options.source)
  const cursor = decodeInboxCursor(options.cursor)
  const whereConditions: SQL[] = [eq(recoveryLeads.companyId, options.companyId)]

  const channelCondition = channelWhereCondition(options.channel)
  if (channelCondition) whereConditions.push(channelCondition)
  // A área dedicada sempre passa channel=instagram_direct e não é afetada.
  if (!options.channel && options.includeInstagramInGeneral === false) {
    const instagramDirectCondition = channelWhereCondition('instagram_direct')
    if (instagramDirectCondition) whereConditions.push(not(instagramDirectCondition))
  }

  if (sourceFilter) {
    whereConditions.push(
      isDirectOrganicSourceFilter(sourceFilter)
        ? sql`coalesce(nullif(${recoveryLeads.trackingSource}, ''), nullif(${recoveryLeads.platform}, '')) is null`
        : sql`(${recoveryLeads.trackingSource} ILIKE ${'%' + sourceFilter + '%'} OR ${recoveryLeads.platform} ILIKE ${'%' + sourceFilter + '%'})`
    )
  }

  if (options.status === 'paused') whereConditions.push(eq(recoveryLeads.botPaused, true))
  if (options.status === 'active') whereConditions.push(sql`coalesce(${recoveryLeads.botPaused}, false) = false`)
  if (options.status === 'unread') {
    whereConditions.push(sql`exists (
      select 1 from whatsapp_messages inbox_unread
      where inbox_unread.company_id = ${options.companyId}
        and inbox_unread.lead_id = ${recoveryLeads.id}
        and inbox_unread.direction = 'inbound'
    )`)
  }

  const query = options.query?.trim()
  if (query) {
    const pattern = `%${query}%`
    const phoneDigits = normalizePhoneDigits(query)
    const searchConditions: SQL[] = [
      sql`${recoveryLeads.name} ILIKE ${pattern}`,
      sql`${recoveryLeads.email} ILIKE ${pattern}`,
      sql`${recoveryLeads.productName} ILIKE ${pattern}`,
      sql`exists (
        select 1 from whatsapp_messages inbox_search
        where inbox_search.company_id = ${options.companyId}
          and (inbox_search.lead_id = ${recoveryLeads.id} or inbox_search.phone = ${recoveryLeads.phone})
          and inbox_search.content ILIKE ${pattern}
      )`,
    ]
    if (phoneDigits) {
      searchConditions.push(sql`regexp_replace(${recoveryLeads.phone}, '\\D', '', 'g') LIKE ${'%' + phoneDigits + '%'}`)
    }
    whereConditions.push(or(...searchConditions)!)
  }

  if (cursor) {
    whereConditions.push(
      or(
        sql`${activityAt} < ${cursor.at}::timestamp`,
        and(sql`${activityAt} = ${cursor.at}::timestamp`, sql`${recoveryLeads.id} < ${cursor.id}`)
      )!
    )
  }

  const leadRows = await db
    .select({
      id: recoveryLeads.id,
      phone: recoveryLeads.phone,
      name: recoveryLeads.name,
      email: recoveryLeads.email,
      eventType: recoveryLeads.eventType,
      status: recoveryLeads.status,
      productName: recoveryLeads.productName,
      productValue: recoveryLeads.productValue,
      platform: recoveryLeads.platform,
      channel: recoveryLeads.channel,
      botPaused: recoveryLeads.botPaused,
      botPausedAt: recoveryLeads.botPausedAt,
      botPausedBy: recoveryLeads.botPausedBy,
      trackingSource: recoveryLeads.trackingSource,
      utmCampaign: recoveryLeads.utmCampaign,
      adsetName: recoveryLeads.adsetName,
      adName: recoveryLeads.adName,
      createdAt: recoveryLeads.createdAt,
      updatedAt: recoveryLeads.updatedAt,
      miningTags: recoveryLeads.miningTags,
      // Return text so every driver keeps PostgreSQL precision and the client
      // receives an explicit UTC instant. Keep .sssZ for millisecond values.
      activityAt: sql<string>`to_char(${activityAt}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
        .mapWith((at: string) => at.replace(/000Z$/, 'Z')),
    })
    .from(recoveryLeads)
    .leftJoin(
      latestMessageByLead,
      and(
        eq(latestMessageByLead.leadId, recoveryLeads.id),
        eq(latestMessageByLead.messageChannel, sql`coalesce(${recoveryLeads.channel}, 'whatsapp')`),
      ),
    )
    .leftJoin(
      latestMessageByPhone,
      and(
        eq(latestMessageByPhone.normalizedPhone, normalizedLeadPhoneForActivity),
        eq(latestMessageByPhone.messageChannel, sql`coalesce(${recoveryLeads.channel}, 'whatsapp')`),
      ),
    )
    .where(and(
      ...whereConditions,
      or(isNotNull(latestMessageByLead.leadId), isNotNull(latestMessageByPhone.normalizedPhone))!,
    ))
    .orderBy(desc(activityAt), desc(recoveryLeads.id))
    .limit(limit + 1)

  const hasMore = leadRows.length > limit
  const leads = hasMore ? leadRows.slice(0, limit) : leadRows
  if (leads.length === 0) return { conversations: [], nextCursor: null, hasMore: false }

  const leadIds = leads.map(lead => lead.id)
  const phones = leads.map(lead => lead.phone).filter((phone): phone is string => Boolean(phone?.trim()))
  const normalizedPhones = [...new Set(phones.map(normalizePhoneDigits).filter(Boolean))]
  const normalizedMessagePhone = sql<string>`regexp_replace(${whatsappMessages.phone}, '\\D', '', 'g')`
  const normalizedPhoneFilter = normalizedPhones.length > 0
    ? sql`${normalizedMessagePhone} IN (${sql.join(normalizedPhones.map(phone => sql`${phone}`), sql`, `)})`
    : sql`false`

  const [lastMessageByLeadId, lastMessageByPhone, lastInboundByLeadId, lastInboundByPhone, unreadRows] = await Promise.all([
    db
      .selectDistinctOn([whatsappMessages.leadId], {
        leadId: whatsappMessages.leadId,
        direction: whatsappMessages.direction,
        content: whatsappMessages.content,
        messageType: whatsappMessages.messageType,
        createdAt: whatsappMessages.createdAt,
      })
      .from(whatsappMessages)
      .where(and(eq(whatsappMessages.companyId, options.companyId), inArray(whatsappMessages.leadId, leadIds)))
      .orderBy(whatsappMessages.leadId, desc(whatsappMessages.createdAt)),
    phones.length > 0
      ? db
          .selectDistinctOn([normalizedMessagePhone], {
            phone: whatsappMessages.phone,
            normalizedPhone: normalizedMessagePhone,
            direction: whatsappMessages.direction,
            content: whatsappMessages.content,
            messageType: whatsappMessages.messageType,
            createdAt: whatsappMessages.createdAt,
          })
          .from(whatsappMessages)
          .where(and(
            eq(whatsappMessages.companyId, options.companyId),
            normalizedPhoneFilter,
            isNull(whatsappMessages.leadId),
          ))
          .orderBy(normalizedMessagePhone, desc(whatsappMessages.createdAt))
      : Promise.resolve([]),
    db
      .selectDistinctOn([whatsappMessages.leadId], {
        leadId: whatsappMessages.leadId,
        createdAt: whatsappMessages.createdAt,
      })
      .from(whatsappMessages)
      .innerJoin(recoveryLeads, and(
        eq(recoveryLeads.id, whatsappMessages.leadId),
        eq(recoveryLeads.companyId, whatsappMessages.companyId),
      ))
      .where(and(
        eq(whatsappMessages.companyId, options.companyId),
        eq(whatsappMessages.direction, 'inbound'),
        inArray(whatsappMessages.leadId, leadIds),
        sql`${messageChannelForActivity} = coalesce(${recoveryLeads.channel}, 'whatsapp')`,
      ))
      .orderBy(whatsappMessages.leadId, desc(whatsappMessages.createdAt)),
    phones.length > 0
      ? db
          .selectDistinctOn([normalizedMessagePhone, messageChannelForActivity], {
            normalizedPhone: normalizedMessagePhone,
            channel: messageChannelForActivity,
            createdAt: whatsappMessages.createdAt,
          })
          .from(whatsappMessages)
          .where(and(
            eq(whatsappMessages.companyId, options.companyId),
            eq(whatsappMessages.direction, 'inbound'),
            normalizedPhoneFilter,
            isNull(whatsappMessages.leadId),
          ))
          .orderBy(normalizedMessagePhone, messageChannelForActivity, desc(whatsappMessages.createdAt))
      : Promise.resolve([]),
    db
      .select({ leadId: whatsappMessages.leadId, count: sql<number>`count(*)::int` })
      .from(whatsappMessages)
      .where(and(
        eq(whatsappMessages.companyId, options.companyId),
        eq(whatsappMessages.direction, 'inbound'),
        inArray(whatsappMessages.leadId, leadIds)
      ))
      .groupBy(whatsappMessages.leadId),
  ])

  const msgByLead = new Map(lastMessageByLeadId.flatMap(message => message.leadId == null ? [] : [[message.leadId, message] as const]))
  const msgByPhone = new Map(lastMessageByPhone.flatMap(message => message.normalizedPhone ? [[message.normalizedPhone, message] as const] : []))
  const inboundByLead = new Map(lastInboundByLeadId.flatMap(message => message.leadId == null ? [] : [[message.leadId, message] as const]))
  const inboundByPhoneAndChannel = new Map(lastInboundByPhone.flatMap(message => message.normalizedPhone
    ? [[`${message.normalizedPhone}:${message.channel || 'whatsapp'}`, message] as const]
    : []))
  const unreadCountByLead = new Map(unreadRows.flatMap(row => row.leadId == null ? [] : [[row.leadId, row.count] as const]))

  // SAC Lote 1: Se a busca inclui termo textual, localizar a mensagem correspondente para cada conversa
  const matchedByLead = new Map<number, { id: number; snippet: string; createdAt: string | null }>()
  if (query) {
    const pattern = `%${query}%`
    const matchedMessages = await db
      .select({
        id: whatsappMessages.id,
        leadId: whatsappMessages.leadId,
        content: whatsappMessages.content,
        createdAt: whatsappMessages.createdAt,
      })
      .from(whatsappMessages)
      .where(
        and(
          eq(whatsappMessages.companyId, options.companyId),
          inArray(whatsappMessages.leadId, leadIds),
          sql`${whatsappMessages.content} ILIKE ${pattern}`
        )
      )
      .orderBy(desc(whatsappMessages.createdAt))

    for (const m of matchedMessages) {
      if (m.leadId && !matchedByLead.has(m.leadId) && m.content) {
        const snippet = createSafeSnippet(m.content, query) || ''
        matchedByLead.set(m.leadId, {
          id: m.id,
          snippet,
          createdAt: m.createdAt?.toISOString() ?? null,
        })
      }
    }
  }

  const conversations = leads.map((lead): ConversationSummary => {
    const lastMessage = msgByLead.get(lead.id) || msgByPhone.get(normalizePhoneDigits(lead.phone))
    const leadChannel = lead.channel || 'whatsapp'
    const lastInbound = inboundByLead.get(lead.id)
      || inboundByPhoneAndChannel.get(`${normalizePhoneDigits(lead.phone)}:${leadChannel}`)
    return {
      id: lead.id,
      phone: lead.phone,
      name: lead.name,
      email: lead.email,
      eventType: lead.eventType,
      status: lead.status,
      productName: lead.productName,
      productValue: lead.productValue,
      platform: lead.platform,
      channel: leadChannel,
      botPaused: lead.botPaused ?? false,
      botPausedAt: lead.botPausedAt?.toISOString() ?? null,
      botPausedBy: lead.botPausedBy,
      trackingSource: lead.trackingSource,
      utmCampaign: lead.utmCampaign,
      adsetName: lead.adsetName,
      adName: lead.adName,
      createdAt: lead.createdAt?.toISOString() ?? null,
      lastMessage: lastMessage?.content ?? null,
      lastMessageType: lastMessage?.messageType ?? null,
      lastDirection: lastMessage?.direction ?? null,
      // Keep the displayed timestamp identical to the ordering/cursor key.
      // Otherwise updatedAt could make a card look newer than its position
      // when the lead has no directly linked message.
      lastMessageAt: lead.activityAt || lastMessage?.createdAt?.toISOString() || lead.updatedAt?.toISOString() || null,
      lastInboundAt: lastInbound?.createdAt?.toISOString() ?? null,
      lastOutboundAt: lastMessage?.direction === 'outbound' ? lastMessage.createdAt?.toISOString() ?? null : null,
      unread: unreadCountByLead.get(lead.id) ?? 0,
      emailEngagement: getEmailEngagement(lead.miningTags),
      matchedSnippet: lead.id ? matchedByLead.get(lead.id)?.snippet ?? null : null,
      matchedMessageId: lead.id ? matchedByLead.get(lead.id)?.id ?? null : null,
      matchedMessageAt: lead.id ? matchedByLead.get(lead.id)?.createdAt ?? null : null,
    }
  })

  const last = leads.at(-1)!
  return {
    conversations,
    hasMore,
    nextCursor: hasMore && last.activityAt
      ? encodeCursor({ at: last.activityAt, id: last.id })
      : null,
  }
}
