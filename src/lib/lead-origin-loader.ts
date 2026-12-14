// Carrega do banco, SÓ LEITURA, a origem e a linha do tempo de um lead do SAC.
//
// Isolamento: toda consulta recebe company_id da sessão e filtra por ele (a
// tabela lead_tags não tem company_id e por isso vai por JOIN com o lead da
// empresa). Lead de outra empresa devolve null, igual a lead inexistente.
//
// Colunas opcionais (meta_form_id, meta_leadgen_id, attribution_*) existem no
// banco de produção mas não no schema do código: são lidas por to_jsonb(r),
// que devolve null quando a coluna não existe, em vez de quebrar a consulta.
// raw_payload nunca sai inteiro daqui: só o referral do anúncio e o bloco de
// atribuição do site, campo a campo. O texto das mensagens não é lido.

import { sql, type SQL } from 'drizzle-orm'
import type { recoveryLeads } from './db/schema'
import { OUTBOUND_EVIDENCE_STATES } from './email/brevo-history'
import {
  buildConfirmedLeadAdOrigin,
  buildLeadOriginSummary,
  buildLeadTimeline,
  canHaveLeadAdOrigin,
  cleanText,
  parseFormData,
  parseFormEventAnswers,
  toIso,
  type LeadAdInput,
  type LeadAdOrigin,
  type LeadOriginDetails,
  type LeadOriginInput,
  type LeadTimelineSources,
} from './lead-origin-details'

/** Maior id que cabe na coluna integer do Postgres. */
export const MAX_PG_INT = 2147483647

export type LeadOriginQuery = (query: SQL) => Promise<Record<string, unknown>[]>

type Row = Record<string, unknown>

function str(value: unknown): string | null {
  return cleanText(value, 500)
}

function rawMediaUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed && trimmed.length <= 2000 ? trimmed : null
}

function mediaType(value: unknown): 'image' | 'video' | null {
  const normalized = str(value)?.toLowerCase()
  return normalized === 'image' || normalized === 'video' ? normalized : null
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

function obj(value: unknown): Row | null {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : null
}

const AUDIT_LIMIT = 60
const ACTIVITY_LIMIT = 40
const TAG_LIMIT = 30
const CONVERSION_LIMIT = 40

// Mesmo critério do Inbox (api/inbox/[leadId]): envio sem send_state conta;
// com send_state, só os estados que provam aceite.
const SENT_EVIDENCE = sql.join(OUTBOUND_EVIDENCE_STATES.map(state => sql`${state}`), sql`, `)
const OUTBOUND_SENT = sql`m.direction = 'outbound' and (m.send_state is null or m.send_state in (${SENT_EVIDENCE}))`

// Vínculo do Inbox (lib/inbox-messages.ts), mais estreito no ramo do
// telefone: mensagem do lead pelo lead_id OU entrada legada SEM lead_id, com
// telefone válido (10 a 15 dígitos) e mesmo canal do lead. Mensagem já ligada
// a outro lead (ex.: o lead do SAC com o mesmo telefone de um checkout) não
// entra. Cada ramo usa o próprio índice e devolve 1 linha.
const PHONE_OK = sql`length(regexp_replace(coalesce(r.phone, ''), '\\D', '', 'g')) between 10 and 15`
const LEGACY = sql`m.lead_id is null and ${PHONE_OK} and coalesce(m.channel, 'whatsapp') = coalesce(r.channel, 'whatsapp')`
const BY_PHONE = sql`m.phone = r.phone and ${LEGACY}`
const BY_DIGITS = sql`m.phone = regexp_replace(r.phone, '\\D', '', 'g') and ${LEGACY}`

function firstMessage(link: SQL, direction: SQL, extra: SQL, legacy = false): SQL {
  return sql`(select m.id, m.created_at, ${extra}, ${sql.raw(legacy ? 'true' : 'false')} as legacy from whatsapp_messages m
               where m.company_id = r.company_id and ${link} and ${direction}
               order by m.created_at asc nulls last, m.id asc limit 1)`
}

const ACCEPTED_REFERRALS = sql`
  from sac_audit_events e
 where e.company_id = r.company_id and e.lead_id = r.id and e.type = 'whatsapp_inbound_referral_check'
   and e.payload ->> 'accepted' = 'true'`
// O webhook audita logo depois do upsert. leadIsNew exige proximidade
// com o cadastro, pois a auditoria não guarda o ID do anúncio.
const AD_EVIDENCE_COLUMNS = sql`
  (select min(e.occurred_at) ${ACCEPTED_REFERRALS}) as accepted_referral_at,
  (select bool_or(e.payload ->> 'leadIsNew' = 'true' and abs(extract(epoch from (e.occurred_at - r.created_at))) <= 2)
     ${ACCEPTED_REFERRALS}) as accepted_referral_created_lead,
  (select json_build_object('at', x.created_at, 'type', x.message_type, 'legacy', x.legacy) from (
     ${firstMessage(sql`m.lead_id = r.id`, sql`m.direction = 'inbound'`, sql`m.message_type`)}
     union all ${firstMessage(BY_PHONE, sql`m.direction = 'inbound'`, sql`m.message_type`, true)}
     union all ${firstMessage(BY_DIGITS, sql`m.direction = 'inbound'`, sql`m.message_type`, true)}
   ) x order by x.created_at asc nulls last, x.id asc limit 1) as first_inbound`

function recentAudit(companyId: SQL, leadId: SQL, limit: number) {
  return sql`
    select id, type, actor_type, actor_name, payload, occurred_at
      from sac_audit_events
     where company_id = ${companyId} and lead_id = ${leadId}
       and type not in ('ai_reply_started', 'ai_reply_interpreted', 'ai_reply_sent')
     order by occurred_at desc nulls last, id desc
     limit ${limit}`
}

function auditFormOrganic(metaLeadgenId: string | null, events: { type: string; payload: Row | null }[]): boolean | null {
  if (!metaLeadgenId) return null
  const value = events.find(({ type, payload }) =>
    type === 'lead_form_submitted' && payload?.source === 'meta_leadgen'
    && str(payload.leadgenId) === metaLeadgenId && typeof payload.isOrganic === 'boolean',
  )?.payload?.isOrganic
  return typeof value === 'boolean' ? value : null
}

type LeadAdRow = Pick<typeof recoveryLeads.$inferSelect,
  'id' | 'companyId' | 'platform' | 'utmCampaign' | 'adsetName' | 'adName' | 'metaAdId' |
  'metaFormId' | 'metaLeadgenId' | 'metaFormName' | 'createdAt' | 'rawPayload' | 'formData'
>

type LeadAdFields = Pick<LeadAdInput, 'platform' | 'utmCampaign' | 'adsetName' | 'adName' | 'metaAdId' |
  'metaFormId' | 'metaLeadgenId' | 'metaFormName' | 'storedReferral' | 'createdAt'>

function readAdFields(lead: Record<Exclude<keyof LeadAdFields, 'storedReferral'>, unknown>, referral: Row | null, site: Row | null): LeadAdFields {
  const referralAdName = str(referral?.ad_name)
  return {
    platform: str(lead.platform),
    utmCampaign: str(lead.utmCampaign) ?? str(site?.utm_campaign),
    adsetName: str(lead.adsetName),
    adName: str(lead.adName),
    metaAdId: str(lead.metaAdId),
    metaFormId: str(lead.metaFormId),
    metaLeadgenId: str(lead.metaLeadgenId),
    metaFormName: str(lead.metaFormName),
    createdAt: toIso(lead.createdAt),
    storedReferral: referral ? {
      campaignName: str(referral.campaign_name),
      adsetName: str(referral.adset_name),
      adName: referralAdName ?? str(referral.titulo),
      resolvedAt: referralAdName ? str(referral.resolved_at) : null,
      headline: str(referral.headline),
      body: str(referral.body) ?? str(referral.texto),
      sourceUrl: str(referral.source_url) ?? str(referral.url),
      sourceId: str(referral.source_id) ?? str(referral.anuncio_id),
      mediaType: mediaType(referral.media_type),
      imageUrl: rawMediaUrl(referral.image_url),
      thumbnailUrl: rawMediaUrl(referral.thumbnail_url),
    } : null,
  }
}

function readAdEvidence(row: Row) {
  const firstInbound = obj(row.first_inbound)
  return {
    acceptedReferralAt: toIso(row.accepted_referral_at),
    acceptedReferralCreatedLead: row.accepted_referral_created_lead === true || row.accepted_referral_created_lead === 't',
    firstInboundAt: toIso(firstInbound?.at),
    firstInboundLegacy: firstInbound?.legacy === true,
  }
}

/** Reaproveita os campos da lista e carrega a evidência dos candidatos em uma consulta. */
export async function loadLeadAdOrigins(run: LeadOriginQuery, companyId: number, leads: readonly LeadAdRow[]): Promise<Map<number, LeadAdOrigin>> {
  const candidates = new Map<number, LeadAdFields & Pick<LeadAdInput, 'formIsOrganic'>>()
  for (const lead of leads) {
    if (lead.companyId !== companyId) continue
    const payload = obj(lead.rawPayload)
    const referral = typeof payload?.referral === 'object' ? obj(payload.referral) : null
    const site = typeof payload?.attribution === 'object' ? obj(payload.attribution) : null
    const input = readAdFields(lead, referral, site)
    if (canHaveLeadAdOrigin(input)) {
      candidates.set(lead.id, { ...input, formIsOrganic: parseFormData(lead.formData).isOrganic })
    }
  }

  const origins = new Map<number, LeadAdOrigin>()
  if (!candidates.size) return origins
  const evidence = await run(sql`
    select r.id, ${AD_EVIDENCE_COLUMNS},
           case when r.meta_leadgen_id is not null then (
             select json_agg(json_build_object(
               'type', e.type,
               'payload', json_build_object('source', e.payload -> 'source',
                 'leadgenId', e.payload -> 'leadgenId', 'isOrganic', e.payload -> 'isOrganic')
             ) order by e.occurred_at desc nulls last, e.id desc)
               from (${recentAudit(sql`r.company_id`, sql`r.id`, AUDIT_LIMIT)}) e
              where e.type = 'lead_form_submitted'
           ) end as form_events
      from recovery_leads r
     where r.company_id = ${companyId} and r.id = any(${sql.param([...candidates.keys()])}::integer[])`)
  for (const row of evidence) {
    const id = num(row.id)
    const input = candidates.get(id)
    if (!input) continue
    const formEvents = Array.isArray(row.form_events) ? row.form_events : []
    const origin = buildConfirmedLeadAdOrigin({
      ...input,
      ...readAdEvidence(row),
      formIsOrganic: input.formIsOrganic ?? auditFormOrganic(input.metaLeadgenId, formEvents),
    })
    if (origin) origins.set(id, origin)
  }
  return origins
}

/**
 * No máximo 5 consultas por abertura da aba, todas por índice existente
 * (recovery_leads pk; whatsapp_messages (company_id, lead_id, created_at) e
 * (company_id, phone, created_at); sac_audit_events (company_id, lead_id,
 * occurred_at); lead_tags (lead_id, ...)). webhook_received ficou fora: não
 * tem índice por lead e varria a tabela inteira.
 */
export async function loadLeadOriginDetails(run: LeadOriginQuery, companyId: number, leadId: number): Promise<LeadOriginDetails | null> {
  if (!Number.isSafeInteger(companyId) || companyId <= 0 || !Number.isSafeInteger(leadId) || leadId <= 0 || leadId > MAX_PG_INT) return null

  const [leadRow] = await run(sql`
    select to_jsonb(r) - 'raw_payload' - 'pix_code' - 'boleto_code' - 'cpf_cnpj' - 'ai_schedule_state' - 'phone' - 'email' - 'ctwa_clid' as lead,
           case when jsonb_typeof(r.raw_payload -> 'referral') = 'object' then r.raw_payload -> 'referral' end as referral,
           case when jsonb_typeof(r.raw_payload -> 'attribution') = 'object' then r.raw_payload -> 'attribution' end as site_attribution,
           (select s.meta_ads_account_id from settings s where s.company_id = r.company_id limit 1) as ad_account,
           (select json_build_object('payload', e.payload, 'at', e.occurred_at)
              from sac_audit_events e
             where e.company_id = r.company_id and e.lead_id = r.id and e.type = 'whatsapp_inbound_referral_check'
             order by e.occurred_at asc nulls last, e.id asc limit 1) as first_referral,
           ${AD_EVIDENCE_COLUMNS},
           (select json_build_object('at', x.created_at, 'sentBy', x.sent_by) from (
              ${firstMessage(sql`m.lead_id = r.id`, OUTBOUND_SENT, sql`m.sent_by`)}
              union all ${firstMessage(BY_PHONE, OUTBOUND_SENT, sql`m.sent_by`)}
              union all ${firstMessage(BY_DIGITS, OUTBOUND_SENT, sql`m.sent_by`)}
            ) x order by x.created_at asc nulls last, x.id asc limit 1) as first_outbound,
           (exists (select 1 from whatsapp_messages m where m.company_id = r.company_id and m.lead_id = r.id)
             or exists (select 1 from whatsapp_messages m where m.company_id = r.company_id and ${BY_PHONE})
             or exists (select 1 from whatsapp_messages m where m.company_id = r.company_id and ${BY_DIGITS})) as has_any_message
      from recovery_leads r
     where r.id = ${leadId} and r.company_id = ${companyId}
     limit 1`)
  if (!leadRow) return null
  const lead = obj(leadRow.lead) ?? {}
  const referral = obj(leadRow.referral)
  const site = obj(leadRow.site_attribution)
  const firstReferral = obj(leadRow.first_referral)
  const firstReferralPayload = firstReferral ? obj(firstReferral.payload) ?? {} : null
  const firstInbound = obj(leadRow.first_inbound)
  const firstOutbound = obj(leadRow.first_outbound)

  const [auditRows, activityRows, tagRows, conversionRows] = await Promise.all([
    run(recentAudit(sql`${companyId}`, sql`${leadId}`, AUDIT_LIMIT + 1)),
    run(sql`
      select id, action, agent_name, details, created_at
        from agent_activity_logs
       where company_id = ${companyId} and entity_type = 'lead' and entity_id = ${String(leadId)}
       order by created_at desc nulls last, id desc
       limit ${ACTIVITY_LIMIT + 1}`),
    run(sql`
      select t.id, t.tag, t.created_by, t.created_at
        from lead_tags t
        join recovery_leads l on l.id = t.lead_id
       where t.lead_id = ${leadId} and l.company_id = ${companyId}
       order by t.created_at desc nulls last, t.id desc
       limit ${TAG_LIMIT + 1}`),
    run(sql`
      select * from (
        select 'meta' as target, id, event_name, status, coalesce(sent_at, created_at) as at
          from meta_conversion_events where company_id = ${companyId} and lead_id = ${leadId}
        union all
        select 'ga4' as target, id, event_name, status, coalesce(sent_at, created_at) as at
          from ga4_conversion_events where company_id = ${companyId} and lead_id = ${leadId}
      ) c
      order by at desc nulls last, id desc
      limit ${CONVERSION_LIMIT + 1}`),
  ])
  const auditTruncated = auditRows.length > AUDIT_LIMIT
  const sourceTruncated = auditTruncated || activityRows.length > ACTIVITY_LIMIT || tagRows.length > TAG_LIMIT || conversionRows.length > CONVERSION_LIMIT

  const parsedForm = parseFormData(obj(lead.form_data))
  const auditEvents = auditRows.slice(0, AUDIT_LIMIT).map(row => {
    const type = String(row.type ?? '')
    const payload = obj(row.payload)
    return {
      id: num(row.id),
      type,
      actorType: str(row.actor_type),
      actorName: str(row.actor_name),
      payload,
      occurredAt: toIso(row.occurred_at),
      formAnswers: type === 'lead_form_submitted' ? parseFormEventAnswers(payload) : undefined,
    }
  })
  const adFields = readAdFields({
    platform: lead.platform,
    utmCampaign: lead.utm_campaign,
    adsetName: lead.adset_name,
    adName: lead.ad_name,
    metaAdId: lead.meta_ad_id,
    metaFormId: lead.meta_form_id,
    metaLeadgenId: lead.meta_leadgen_id,
    metaFormName: lead.meta_form_name,
    createdAt: lead.created_at,
  }, referral, site)

  const input: LeadOriginInput = {
    ...adFields,
    ...readAdEvidence(leadRow),
    channel: str(lead.channel),
    eventType: str(lead.event_type),
    trackingSource: str(lead.tracking_source),
    utmMedium: str(lead.utm_medium) ?? str(site?.utm_medium),
    utmContent: str(lead.utm_content) ?? str(site?.utm_content),
    utmTerm: str(lead.utm_term) ?? str(site?.utm_term),
    utmPlacement: str(lead.utm_placement),
    metaCampaignId: str(lead.meta_campaign_id) ?? str(referral?.campaign_id),
    metaAdsetId: str(lead.meta_adset_id) ?? str(referral?.adset_id),
    formIsOrganic: parsedForm.isOrganic ?? auditFormOrganic(adFields.metaLeadgenId, auditEvents),
    // Colunas do lead e a atribuição do quiz (raw_payload.attribution): só a presença.
    googleClickIdTypes: [
      ...(str(lead.google_click_id) || str(site?.gclid) ? ['gclid'] : []),
      ...(str(lead.google_gbraid) || str(site?.gbraid) ? ['gbraid'] : []),
      ...(str(lead.google_wbraid) || str(site?.wbraid) ? ['wbraid'] : []),
    ],
    hasGoogleClickId: false,
    landingPage: str(lead.attribution_landing_page) ?? str(site?.landing_page),
    referrer: str(lead.attribution_referrer) ?? str(site?.referrer),
    firstContactAt: toIso(lead.first_contact_at),
    firstHumanMessageAt: toIso(lead.first_human_message_at),
    firstHumanMessageChannel: str(lead.first_human_message_channel),
    adAccountId: str(leadRow.ad_account),
    referralEvent: firstReferralPayload ? {
      present: typeof firstReferralPayload.present === 'boolean' ? firstReferralPayload.present : null,
      accepted: typeof firstReferralPayload.accepted === 'boolean' ? firstReferralPayload.accepted : null,
      sourceType: str(firstReferralPayload.sourceType),
      hasClid: typeof firstReferralPayload.hasClid === 'boolean' ? firstReferralPayload.hasClid : null,
      leadIsNew: typeof firstReferralPayload.leadIsNew === 'boolean' ? firstReferralPayload.leadIsNew : null,
      occurredAt: toIso(firstReferral?.at),
    } : null,
    hasAnyMessage: leadRow.has_any_message === true || leadRow.has_any_message === 't',
    hasInbound: Boolean(firstInbound),
    hasOutbound: Boolean(firstOutbound),
  }
  input.hasGoogleClickId = (input.googleClickIdTypes ?? []).length > 0
  const firstPass = buildLeadOriginSummary(input)

  const sources: LeadTimelineSources = {
    lead: {
      createdAt: input.createdAt,
      firstContactAt: input.firstContactAt,
      firstHumanMessageAt: input.firstHumanMessageAt,
      firstHumanMessageChannel: input.firstHumanMessageChannel,
      originTitle: firstPass.title,
      metaFormName: input.metaFormName,
      metaFormId: input.metaFormId,
      metaLeadgenId: input.metaLeadgenId,
      formAnswers: parsedForm.answers,
      formSheetName: parsedForm.sheetName,
    },
    auditEvents,
    activity: activityRows.slice(0, ACTIVITY_LIMIT).map(row => ({ id: num(row.id), action: String(row.action ?? ''), agentName: str(row.agent_name), details: obj(row.details), createdAt: toIso(row.created_at) })),
    tags: tagRows.slice(0, TAG_LIMIT).map(row => ({ id: num(row.id), tag: String(row.tag ?? ''), createdBy: str(row.created_by), createdAt: toIso(row.created_at) })),
    messages: {
      firstInbound: firstInbound ? { at: toIso(firstInbound.at), type: str(firstInbound.type) } : null,
      firstOutbound: firstOutbound ? { at: toIso(firstOutbound.at), sentBy: str(firstOutbound.sentBy) } : null,
    },
    conversions: conversionRows.slice(0, CONVERSION_LIMIT).map(row => ({ id: num(row.id), target: row.target === 'ga4' ? 'ga4' as const : 'meta' as const, eventName: String(row.event_name ?? ''), status: String(row.status ?? ''), at: toIso(row.at) })),
    sourceTruncated,
    auditTruncated,
  }
  const timeline = buildLeadTimeline(sources)
  // A nota "o clique aparece no histórico" só vale se o clique sobreviveu a
  // TODOS os cortes (60 auditorias e 80 itens finais). O título não muda.
  const acceptedIds = new Set(sources.auditEvents.filter(e => e.type === 'whatsapp_inbound_referral_check' && obj(e.payload)?.accepted === true).map(e => `audit-${e.id}`))
  input.acceptedReferralInTimeline = timeline.items.some(item => acceptedIds.has(item.key))
  const origin = buildLeadOriginSummary(input)
  return { leadId, origin, timeline: timeline.items, timelineTruncated: timeline.truncated }
}

/** Adaptador do `db.execute` do Drizzle (neon-http e PGlite devolvem `{ rows }`). */
export function drizzleExecutor(db: { execute: (query: SQL) => Promise<unknown> }): LeadOriginQuery {
  return async (query: SQL) => {
    const result = await db.execute(query)
    if (Array.isArray(result)) return result as Row[]
    const rows = (result as { rows?: unknown })?.rows
    return Array.isArray(rows) ? (rows as Row[]) : []
  }
}
