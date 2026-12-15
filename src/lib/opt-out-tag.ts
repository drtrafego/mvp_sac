// Opt-out por TAG, valendo para todos os canais (fatia 11, ordem do dono em 05/12/2026:
// "o opt-out vale para todos" e "a pessoa que pediu para parar ganha uma tag, não recebe mais;
// se quiser voltar é só retirar a tag").
//
// Duas operações, cada uma em UMA instrução SQL (neon-http não tem transação):
//  - applyOptOutForLead: grava consentimento 'opted_out' + tag "Não receber mais" no grupo da pessoa.
//  - releaseOptOutForLead: apaga a tag, devolve o consentimento a 'unknown' e solta a pausa de opt-out.
// "Grupo da pessoa" = o lead, os leads do mesmo telefone (com e sem o 9, com ou sem máscara), do mesmo
// identificador de canal (ig_<id>, email:<endereço>) e do mesmo e-mail, dentro da MESMA empresa.
import { sql } from 'drizzle-orm'
import { getAutomationPhoneVariants } from '@/lib/automations/policy'
import { db } from '@/lib/db'
import { OPT_OUT_PAUSE_REASONS } from '@/lib/message-job-class'

/** Texto que a pessoa vê na tela. */
export const OPT_OUT_TAG_LABEL = 'Não receber mais'
/** Como a tag é gravada (normalizeTag: trim + minúsculas), igual às outras tags. */
export const OPT_OUT_TAG = 'não receber mais'
/** Tag antiga gravada pelo "PARAR" do WhatsApp até a fatia 10. Continua valendo como opt-out. */
export const LEGACY_OPT_OUT_TAGS: readonly string[] = ['naoenviar']
export const OPT_OUT_TAGS: readonly string[] = [OPT_OUT_TAG, ...LEGACY_OPT_OUT_TAGS]

export type OptOutSource = 'whatsapp' | 'email' | 'instagram' | 'manual'

/** Motivo gravado em bot_paused_by. Todos fazem parte de OPT_OUT_PAUSE_REASONS. */
export const OPT_OUT_PAUSE_REASON_BY_SOURCE: Record<OptOutSource, string> = {
  whatsapp: 'optout_whatsapp',
  email: 'optout_email',
  instagram: 'optout_instagram',
  manual: 'optout_manual',
}

/** Pausas que o "voltar a receber" solta. 'revisao_possivel_optout' é revisão humana e NÃO é solta aqui. */
export const RELEASABLE_OPT_OUT_PAUSE_REASONS: readonly string[] = Object.values(OPT_OUT_PAUSE_REASON_BY_SOURCE)

/** Mesma normalização das rotas de tags (trim + minúsculas). */
export function normalizeOptOutTagInput(raw: string): string {
  return raw.trim().toLowerCase()
}

/**
 * Grafia à prova de descuido: sem acento, sem pontuação no fim, espaços repetidos viram um. "Nao receber mais", "NÃO  receber mais."
 * e "não receber mais" são a mesma tag. Opt-out ignorado em silêncio por causa de um acento é o pior erro possível aqui.
 */
export function foldOptOutTag(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[\s.!?,;:]+$/, '')
    .trim()
}

const OPT_OUT_FOLDED_TAGS: readonly string[] = OPT_OUT_TAGS.map(foldOptOutTag)

export function isOptOutTag(raw: string): boolean {
  return OPT_OUT_FOLDED_TAGS.includes(foldOptOutTag(raw))
}

/** Mesma dobra, em SQL, para a remoção achar a tag mesmo quando foi digitada de outro jeito. */
const FOLDED_TAG_SQL = sql`rtrim(regexp_replace(translate(lower(trim(tag)), 'áàâãäéèêëíìîïóòôõöúùûüç', 'aaaaaeeeeiiiiooooouuuuc'), '[[:space:]]+', ' ', 'g'), ' .!?,;:')`

const LOOKS_LIKE_PHONE = /^\+?[\d\s().-]+$/

/**
 * Formas do telefone a procurar (só dígitos). Vazio quando o identificador não é telefone
 * (ig_123, email:a@b.com): nesses casos só vale a igualdade exata.
 */
export function phoneIdentityVariants(phone: string | null | undefined): string[] {
  const value = (phone ?? '').trim()
  if (!value || !LOOKS_LIKE_PHONE.test(value)) return []
  return getAutomationPhoneVariants(value)
}

function extractRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  if (result && typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows: unknown }).rows)) {
    return (result as { rows: T[] }).rows
  }
  return []
}

function sqlList(values: readonly string[]) {
  return sql.join(values.map(value => sql`${value}`), sql`, `)
}

/** Condição SQL "este lead `l` é da mesma pessoa que o lead `t`" (ambos já filtrados pela empresa). */
function samePersonCondition(variants: string[]) {
  const digitsClause = variants.length > 0
    ? sql`OR regexp_replace(l.phone, '[^0-9]', '', 'g') IN (${sqlList(variants)})`
    : sql``
  return sql`(
    l.id = t.id
    OR l.phone = t.phone
    ${digitsClause}
    OR (t.email IS NOT NULL AND t.email <> '' AND lower(l.email) = lower(t.email))
  )`
}

export interface ApplyOptOutInput {
  companyId: number
  leadId: number
  source: OptOutSource
  /** Quem pediu ou marcou: vai em created_by da tag e na auditoria. */
  actor: string
  referenceId?: string | null
  /** false quando o chamador já audita o próprio evento (PARAR do WhatsApp). Padrão: audita. */
  audit?: boolean
}

export interface OptOutResult {
  leads: number
  tags: number
}

/** Registra o opt-out da pessoa em todos os canais. Idempotente (rodar de novo não duplica a tag). */
export async function applyOptOutForLead(input: ApplyOptOutInput): Promise<OptOutResult> {
  const target = await db.execute<{ phone: string }>(sql`
    SELECT phone FROM recovery_leads
    WHERE id = ${input.leadId}::int AND company_id = ${input.companyId}::int
    LIMIT 1
  `)
  const phone = extractRows<{ phone: string }>(target)[0]?.phone
  if (!phone) return { leads: 0, tags: 0 }

  const variants = phoneIdentityVariants(phone)
  const reason = OPT_OUT_PAUSE_REASON_BY_SOURCE[input.source]

  const result = await db.execute<{ leads: number; tags: number }>(sql`
    WITH company_lock AS (
      -- O envio de anexo segura esta mesma linha até o POST terminar. Se o
      -- opt-out chegar primeiro, ele confirma antes e o envio final o verá;
      -- se chegar depois, espera o envio já iniciado terminar.
      SELECT id FROM companies WHERE id = ${input.companyId}::int FOR UPDATE
    ), t AS (
      SELECT l.id, l.phone, l.email FROM recovery_leads l, company_lock
      WHERE l.id = ${input.leadId}::int AND l.company_id = ${input.companyId}::int
    ), grp AS (
      SELECT l.id FROM recovery_leads l, t
      WHERE l.company_id = ${input.companyId}::int
        AND ${samePersonCondition(variants)}
    ), upd AS (
      UPDATE recovery_leads l SET
        whatsapp_consent_status = 'opted_out',
        whatsapp_consent_at = now(),
        -- Se o lead já estava pausado por outro motivo (atendente assumiu), a pausa continua como está:
        -- o bloqueio do opt-out vem do consentimento e da tag, e voltar a receber não solta a pausa do atendente.
        bot_paused = true,
        bot_paused_at = CASE WHEN l.bot_paused = true THEN l.bot_paused_at ELSE now() END,
        bot_paused_by = CASE WHEN l.bot_paused = true THEN l.bot_paused_by ELSE ${reason}::text END,
        bot_control_version = coalesce(l.bot_control_version, 0) + 1,
        updated_at = now()
      FROM grp WHERE l.id = grp.id
      RETURNING l.id
    ), tagged AS (
      INSERT INTO lead_tags (lead_id, tag, scope_channel, created_by)
      SELECT id, ${OPT_OUT_TAG}::text, NULL, ${input.actor}::text FROM upd
      ON CONFLICT DO NOTHING
      RETURNING lead_id
    ), audit AS (
      INSERT INTO sac_audit_events (company_id, lead_id, type, actor_type, actor_id, actor_name, reference_type, reference_id, payload)
      SELECT
        ${input.companyId}::int, ${input.leadId}::int, 'opt_out_registrado', 'system', ${input.source}::text,
        ${input.actor}::text, 'opt_out', ${input.referenceId ?? null}::text,
        jsonb_build_object('source', ${input.source}::text, 'tag', ${OPT_OUT_TAG}::text)
      WHERE ${input.audit !== false}::boolean
      RETURNING id
    )
    SELECT (SELECT count(*) FROM upd)::int AS leads, (SELECT count(*) FROM tagged)::int AS tags
  `)
  const row = extractRows<{ leads: number; tags: number }>(result)[0]
  return { leads: Number(row?.leads ?? 0), tags: Number(row?.tags ?? 0) }
}

export interface ReleaseOptOutInput {
  companyId: number
  leadId: number
  actor: string
}

export interface ReleaseOptOutResult {
  leads: number
  tagsRemovidas: number
}

/**
 * Volta a receber: apaga a tag (todas as variantes de canal e a antiga 'naoenviar') de TODO o grupo da pessoa,
 * devolve o consentimento a 'unknown' e solta só as pausas de opt-out. Pausa de atendente continua.
 */
export async function releaseOptOutForLead(input: ReleaseOptOutInput): Promise<ReleaseOptOutResult> {
  const target = await db.execute<{ phone: string }>(sql`
    SELECT phone FROM recovery_leads
    WHERE id = ${input.leadId}::int AND company_id = ${input.companyId}::int
    LIMIT 1
  `)
  const phone = extractRows<{ phone: string }>(target)[0]?.phone
  if (!phone) return { leads: 0, tagsRemovidas: 0 }

  const variants = phoneIdentityVariants(phone)

  const result = await db.execute<{ leads: number; tags: number }>(sql`
    WITH t AS (
      SELECT id, phone, email FROM recovery_leads
      WHERE id = ${input.leadId}::int AND company_id = ${input.companyId}::int
    ), grp AS (
      SELECT l.id FROM recovery_leads l, t
      WHERE l.company_id = ${input.companyId}::int
        AND ${samePersonCondition(variants)}
    ), removed AS (
      DELETE FROM lead_tags
      WHERE lead_id IN (SELECT id FROM grp) AND ${FOLDED_TAG_SQL} IN (${sqlList(OPT_OUT_FOLDED_TAGS)})
      RETURNING lead_id
    ), upd AS (
      UPDATE recovery_leads l SET
        whatsapp_consent_status = CASE WHEN l.whatsapp_consent_status = 'opted_out' THEN 'unknown' ELSE l.whatsapp_consent_status END,
        bot_paused = CASE WHEN l.bot_paused = true AND l.bot_paused_by IN (${sqlList(RELEASABLE_OPT_OUT_PAUSE_REASONS)}) THEN false ELSE l.bot_paused END,
        bot_paused_at = CASE WHEN l.bot_paused = true AND l.bot_paused_by IN (${sqlList(RELEASABLE_OPT_OUT_PAUSE_REASONS)}) THEN NULL ELSE l.bot_paused_at END,
        bot_paused_by = CASE WHEN l.bot_paused = true AND l.bot_paused_by IN (${sqlList(RELEASABLE_OPT_OUT_PAUSE_REASONS)}) THEN NULL ELSE l.bot_paused_by END,
        bot_control_version = coalesce(l.bot_control_version, 0) + 1,
        updated_at = now()
      FROM grp WHERE l.id = grp.id
      RETURNING l.id
    ), audit AS (
      INSERT INTO sac_audit_events (company_id, lead_id, type, actor_type, actor_id, actor_name, reference_type, reference_id, payload)
      VALUES (
        ${input.companyId}::int, ${input.leadId}::int, 'opt_out_removido', 'human', ${input.actor}::text,
        ${input.actor}::text, 'opt_out', NULL,
        jsonb_build_object('tag', ${OPT_OUT_TAG}::text)
      )
      RETURNING id
    )
    SELECT (SELECT count(*) FROM upd)::int AS leads, (SELECT count(*) FROM removed)::int AS tags
  `)
  const row = extractRows<{ leads: number; tags: number }>(result)[0]
  return { leads: Number(row?.leads ?? 0), tagsRemovidas: Number(row?.tags ?? 0) }
}

// Garantia de que o que o código usa para "soltar" é só opt-out e que tudo isso é reconhecido como opt-out no envio.
export function isReleasableOptOutReason(reason: string | null | undefined): boolean {
  return reason != null && RELEASABLE_OPT_OUT_PAUSE_REASONS.includes(reason) && OPT_OUT_PAUSE_REASONS.has(reason)
}
