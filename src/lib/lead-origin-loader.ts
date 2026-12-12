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
import { OUTBOUND_EVIDENCE_STATES } from './email/brevo-history'
import {
  buildLeadOriginSummary,
  buildLeadTimeline,
  cleanText,
  toIso,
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

// Mesmo vínculo do Inbox (lib/inbox-messages.ts): mensagem do lead pelo
// lead_id, pelo telefone gravado ou pelo telefone só com dígitos (entrada
// legada sem lead_id). Cada ramo usa o próprio índice e devolve 1 linha.
function firstMessage(link: SQL, direction: SQL, extra: SQL): SQL {
  return sql`(select m.id, m.created_at, ${extra} from whatsapp_messages m
               where m.company_id = r.company_id and ${link} and ${direction}
               order by m.created_at asc nulls last, m.id asc limit 1)`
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
    select to_jsonb(r) - 'raw_payload' - 'pix_code' - 'boleto_code' - 'cpf_cnpj' - 'ai_schedule_state' - 'phone' - 'email' as lead,
           case when jsonb_typeof(r.raw_payload -> 'referral') = 'object' then r.raw_payload -> 'referral' end as referral,
           case when jsonb_typeof(r.raw_payload -> 'attribution') = 'object' then r.raw_payload -> 'attribution' end as site_attribution,
           (select s.meta_ads_account_id from settings s where s.company_id = r.company_id limit 1) as ad_account,
           (select json_build_object('payload', e.payload, 'at', e.occurred_at)
              from sac_audit_events e
             where e.company_id = r.company_id and e.lead_id = r.id and e.type = 'whatsapp_inbound_referral_check'
             order by e.occurred_at asc nulls last, e.id asc limit 1) as first_referral,
           (select min(e.occurred_at)
              from sac_audit_events e
             where e.company_id = r.company_id and e.lead_id = r.id and e.type = 'whatsapp_inbound_referral_check'
               and e.payload ->> 'accepted' = 'true') as accepted_referral_at,
           (select json_build_object('at', x.created_at, 'type', x.message_type) from (
              ${firstMessage(sql`m.lead_id = r.id`, sql`m.direction = 'inbound'`, sql`m.message_type`)}
              union all ${firstMessage(sql`m.phone = r.phone`, sql`m.direction = 'inbound'`, sql`m.message_type`)}
              union all ${firstMessage(sql`m.phone = regexp_replace(r.phone, '\\D', '', 'g')`, sql`m.direction = 'inbound'`, sql`m.message_type`)}
            ) x order by x.created_at asc nulls last, x.id asc limit 1) as first_inbound,
           (select json_build_object('at', x.created_at, 'sentBy', x.sent_by) from (
              ${firstMessage(sql`m.lead_id = r.id`, OUTBOUND_SENT, sql`m.sent_by`)}
              union all ${firstMessage(sql`m.phone = r.phone`, OUTBOUND_SENT, sql`m.sent_by`)}
              union all ${firstMessage(sql`m.phone = regexp_replace(r.phone, '\\D', '', 'g')`, OUTBOUND_SENT, sql`m.sent_by`)}
            ) x order by x.created_at asc nulls last, x.id asc limit 1) as first_outbound,
           (exists (select 1 from whatsapp_messages m where m.company_id = r.company_id and m.lead_id = r.id)
             or exists (select 1 from whatsapp_messages m where m.company_id = r.company_id and m.phone = r.phone)
             or exists (select 1 from whatsapp_messages m where m.company_id = r.company_id and m.phone = regexp_replace(r.phone, '\\D', '', 'g'))) as has_any_message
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
    run(sql`
      select id, type, actor_type, actor_name, payload, occurred_at
        from sac_audit_events
       where company_id = ${companyId} and lead_id = ${leadId}
         and type not in ('ai_reply_started', 'ai_reply_interpreted', 'ai_reply_sent')
       order by occurred_at desc nulls last, id desc
       limit ${AUDIT_LIMIT + 1}`),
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
  const sourceTruncated = auditRows.length > AUDIT_LIMIT || activityRows.length > ACTIVITY_LIMIT || tagRows.length > TAG_LIMIT || conversionRows.length > CONVERSION_LIMIT

  const input: LeadOriginInput = {
    platform: str(lead.platform),
    channel: str(lead.channel),
    eventType: str(lead.event_type),
    trackingSource: str(lead.tracking_source),
    utmMedium: str(lead.utm_medium) ?? str(site?.utm_medium),
    utmCampaign: str(lead.utm_campaign) ?? str(site?.utm_campaign),
    utmContent: str(lead.utm_content) ?? str(site?.utm_content),
    utmTerm: str(lead.utm_term) ?? str(site?.utm_term),
    utmPlacement: str(lead.utm_placement),
    adsetName: str(lead.adset_name),
    adName: str(lead.ad_name),
    metaCampaignId: str(lead.meta_campaign_id) ?? str(referral?.campaign_id),
    metaAdsetId: str(lead.meta_adset_id) ?? str(referral?.adset_id),
    metaAdId: str(lead.meta_ad_id),
    metaFormId: str(lead.meta_form_id),
    metaLeadgenId: str(lead.meta_leadgen_id),
    hasGoogleClickId: Boolean(str(lead.google_click_id) || str(lead.google_gbraid) || str(lead.google_wbraid)),
    landingPage: str(lead.attribution_landing_page) ?? str(site?.landing_page),
    referrer: str(lead.attribution_referrer) ?? str(site?.referrer),
    createdAt: toIso(lead.created_at),
    firstContactAt: toIso(lead.first_contact_at),
    firstHumanMessageAt: toIso(lead.first_human_message_at),
    firstHumanMessageChannel: str(lead.first_human_message_channel),
    adAccountId: str(leadRow.ad_account),
    storedReferral: referral ? {
      campaignName: str(referral.campaign_name),
      adsetName: str(referral.adset_name),
      adName: str(referral.ad_name) ?? str(referral.titulo),
      headline: str(referral.headline),
      body: str(referral.body) ?? str(referral.texto),
      sourceUrl: str(referral.source_url) ?? str(referral.url),
      sourceId: str(referral.source_id) ?? str(referral.anuncio_id),
    } : null,
    referralEvent: firstReferralPayload ? {
      present: typeof firstReferralPayload.present === 'boolean' ? firstReferralPayload.present : null,
      accepted: typeof firstReferralPayload.accepted === 'boolean' ? firstReferralPayload.accepted : null,
      sourceType: str(firstReferralPayload.sourceType),
      hasClid: typeof firstReferralPayload.hasClid === 'boolean' ? firstReferralPayload.hasClid : null,
      leadIsNew: typeof firstReferralPayload.leadIsNew === 'boolean' ? firstReferralPayload.leadIsNew : null,
      occurredAt: toIso(firstReferral?.at),
    } : null,
    acceptedReferralAt: toIso(leadRow.accepted_referral_at),
    hasAnyMessage: leadRow.has_any_message === true || leadRow.has_any_message === 't',
    hasInbound: Boolean(firstInbound),
    hasOutbound: Boolean(firstOutbound),
  }
  input.acceptedReferralInTimeline = auditRows.slice(0, AUDIT_LIMIT).some(row => row.type === 'whatsapp_inbound_referral_check' && obj(row.payload)?.accepted === true)
  const origin = buildLeadOriginSummary(input)

  const sources: LeadTimelineSources = {
    lead: {
      createdAt: input.createdAt,
      firstContactAt: input.firstContactAt,
      firstHumanMessageAt: input.firstHumanMessageAt,
      firstHumanMessageChannel: input.firstHumanMessageChannel,
      originTitle: origin.title,
    },
    auditEvents: auditRows.slice(0, AUDIT_LIMIT).map(row => ({ id: num(row.id), type: String(row.type ?? ''), actorType: str(row.actor_type), actorName: str(row.actor_name), payload: obj(row.payload), occurredAt: toIso(row.occurred_at) })),
    activity: activityRows.slice(0, ACTIVITY_LIMIT).map(row => ({ id: num(row.id), action: String(row.action ?? ''), agentName: str(row.agent_name), details: obj(row.details), createdAt: toIso(row.created_at) })),
    tags: tagRows.slice(0, TAG_LIMIT).map(row => ({ id: num(row.id), tag: String(row.tag ?? ''), createdBy: str(row.created_by), createdAt: toIso(row.created_at) })),
    messages: {
      firstInbound: firstInbound ? { at: toIso(firstInbound.at), type: str(firstInbound.type) } : null,
      firstOutbound: firstOutbound ? { at: toIso(firstOutbound.at), sentBy: str(firstOutbound.sentBy) } : null,
    },
    conversions: conversionRows.slice(0, CONVERSION_LIMIT).map(row => ({ id: num(row.id), target: row.target === 'ga4' ? 'ga4' as const : 'meta' as const, eventName: String(row.event_name ?? ''), status: String(row.status ?? ''), at: toIso(row.at) })),
    sourceTruncated,
  }
  const timeline = buildLeadTimeline(sources)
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
