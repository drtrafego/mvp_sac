// Repositório de banco da API pública de eventos das Automações de venda (fatia 8).
// Toda consulta em automation_event_tokens e recovery_leads filtra por company_id.
// Nenhum SELECT devolve token_hash para fora. Todo parâmetro em SQL manual tem cast explícito.
import { and, eq, sql } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { getInheritedPauseFields } from '@/lib/bot-pause'
import { db } from '@/lib/db'
import {
  automationEventTokens,
  recoveryLeads,
  sacAuditEvents,
  webhookReceived,
} from '@/lib/db/schema'
import type { AutomationTrigger } from '../catalog'
import { safeErrorSummary } from '../enroll'
import { getAutomationPhoneVariants } from '../policy'
import {
  API_EVENT_ALLOWED_LOG_HEADERS,
  API_EVENT_PLATFORM,
  API_EVENT_SOURCE,
} from './constants'
import type { ApiLeadInsertValues } from './map-lead'
import { hashesEqualConstantTime } from './token'

export interface AuthenticatedApiEventToken {
  tokenId: number
  companyId: number
  companySlug: string
  exigeConsentimento: boolean
  rateCount: number
}

export interface ApiEventTokenStatus {
  existe: boolean
  prefixo: string | null
  criadaEm: string | null
  ultimoUsoEm: string | null
  exigeConsentimento: boolean | null
}

export interface CreatedApiEventTokenRow {
  id: number
  prefixo: string
  criadaEm: string
}

export interface RevokedApiEventTokenSummary {
  revogadas: number
  revogados: Array<{ id: number; prefixo: string }>
}

function extractRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  if (
    result &&
    typeof result === 'object' &&
    'rows' in result &&
    Array.isArray((result as { rows: unknown }).rows)
  ) {
    return (result as { rows: T[] }).rows
  }
  return []
}

function toIsoStringOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const direct = (error as { code?: unknown }).code
  if (direct === '23505') return true
  const cause = (error as { cause?: unknown }).cause
  if (cause && typeof cause === 'object' && (cause as { code?: unknown }).code === '23505') {
    return true
  }
  return false
}

/**
 * Autentica a chave pelo hash, confirma que o slug da URL pertence à empresa dona
 * e contabiliza a chamada na janela fixa de 1 minuto em uma única instrução SQL atômica.
 * Chave inválida, revogada, de outra empresa ou slug inexistente não atualizam nenhuma linha.
 */
export async function authenticateApiEventToken(
  hash: string,
  slug: string,
): Promise<AuthenticatedApiEventToken | null> {
  const result = await db.execute<{
    token_id: number
    token_hash: string
    company_id: number
    company_slug: string
    exige_consentimento: boolean
    rate_count: number
  }>(sql`
    UPDATE automation_event_tokens t
    SET rate_window_start = CASE
          WHEN t.rate_window_start IS NULL OR t.rate_window_start <= now() - interval '1 minute'
          THEN now()
          ELSE t.rate_window_start
        END,
        rate_count = CASE
          WHEN t.rate_window_start IS NULL OR t.rate_window_start <= now() - interval '1 minute'
          THEN 1
          ELSE t.rate_count + 1
        END,
        last_used_at = now()
    FROM companies c
    WHERE t.token_hash = ${hash}::text
      AND t.status = 'ativo'
      AND c.id = t.company_id
      AND c.slug = ${slug}::text
    RETURNING
      t.id AS token_id,
      t.token_hash AS token_hash,
      c.id AS company_id,
      c.slug AS company_slug,
      t.exige_consentimento,
      t.rate_count
  `)

  const [row] = extractRows<{
    token_id: number
    token_hash: string
    company_id: number
    company_slug: string
    exige_consentimento: boolean
    rate_count: number
  }>(result)

  if (!row) return null
  if (!hashesEqualConstantTime(String(row.token_hash), hash)) {
    return null
  }

  return {
    tokenId: Number(row.token_id),
    companyId: Number(row.company_id),
    companySlug: String(row.company_slug),
    exigeConsentimento: Boolean(row.exige_consentimento),
    rateCount: Number(row.rate_count),
  }
}

export async function getApiEventTokenStatus(companyId: number): Promise<ApiEventTokenStatus> {
  const [row] = await db
    .select({
      tokenPrefix: automationEventTokens.tokenPrefix,
      createdAt: automationEventTokens.createdAt,
      lastUsedAt: automationEventTokens.lastUsedAt,
      exigeConsentimento: automationEventTokens.exigeConsentimento,
    })
    .from(automationEventTokens)
    .where(
      and(
        eq(automationEventTokens.companyId, companyId),
        eq(automationEventTokens.status, 'ativo'),
      ),
    )
    .limit(1)

  if (!row) {
    return {
      existe: false,
      prefixo: null,
      criadaEm: null,
      ultimoUsoEm: null,
      exigeConsentimento: null,
    }
  }

  return {
    existe: true,
    prefixo: row.tokenPrefix,
    criadaEm: toIsoStringOrNull(row.createdAt),
    ultimoUsoEm: toIsoStringOrNull(row.lastUsedAt),
    exigeConsentimento: Boolean(row.exigeConsentimento),
  }
}

export async function rotateApiEventToken(args: {
  companyId: number
  hash: string
  prefix: string
  createdBy: string
}): Promise<CreatedApiEventTokenRow> {
  // Revogar as ativas e inserir a nova acontecem na MESMA transação: falha no meio nunca deixa a
  // empresa sem chave nem com duas ativas. Duas rotações simultâneas esbarram no índice único
  // parcial (23505) e a rota responde 409. Produção (neon-http) usa db.batch; o fallback com
  // db.transaction serve ao PGlite dos testes (mesmo padrão de instagram-inbound-tags.ts).
  const revokeValues = { status: 'revogado' as const, revokedAt: sql`now()` }
  const revokeWhere = and(
    eq(automationEventTokens.companyId, args.companyId),
    eq(automationEventTokens.status, 'ativo'),
  )
  const insertValues = {
    companyId: args.companyId,
    tokenHash: args.hash,
    tokenPrefix: args.prefix,
    status: 'ativo' as const,
    createdBy: args.createdBy,
  }
  const insertReturning = {
    id: automationEventTokens.id,
    tokenPrefix: automationEventTokens.tokenPrefix,
    createdAt: automationEventTokens.createdAt,
  }

  let created: { id: number; tokenPrefix: string; createdAt: Date | string | null } | undefined
  if (typeof db.batch === 'function') {
    const results = await db.batch([
      db.update(automationEventTokens).set(revokeValues).where(revokeWhere),
      db.insert(automationEventTokens).values(insertValues).returning(insertReturning),
    ] as unknown as readonly [BatchItem<'pg'>, ...BatchItem<'pg'>[]])
    created = (results[1] as unknown as Array<NonNullable<typeof created>>)[0]
  } else {
    created = await db.transaction(async tx => {
      await tx.update(automationEventTokens).set(revokeValues).where(revokeWhere)
      const [row] = await tx.insert(automationEventTokens).values(insertValues).returning(insertReturning)
      return row
    })
  }
  if (!created) {
    throw new Error('Rotação da chave não devolveu a linha criada.')
  }

  return {
    id: created.id,
    prefixo: created.tokenPrefix,
    criadaEm: toIsoStringOrNull(created.createdAt) ?? new Date().toISOString(),
  }
}

export async function revokeApiEventToken(companyId: number): Promise<RevokedApiEventTokenSummary> {
  const rows = await db
    .update(automationEventTokens)
    .set({
      status: 'revogado',
      revokedAt: sql`now()`,
    })
    .where(
      and(
        eq(automationEventTokens.companyId, companyId),
        eq(automationEventTokens.status, 'ativo'),
      ),
    )
    .returning({
      id: automationEventTokens.id,
      tokenPrefix: automationEventTokens.tokenPrefix,
    })

  return {
    revogadas: rows.length,
    revogados: rows.map(row => ({ id: row.id, prefixo: row.tokenPrefix })),
  }
}

export async function writeTokenAudit(args: {
  companyId: number
  type: 'automation_api_token_created' | 'automation_api_token_revoked'
  actorId: string
  actorName?: string | null
  tokenId: number
  prefixo: string
}): Promise<void> {
  try {
    await db.insert(sacAuditEvents).values({
      companyId: args.companyId,
      leadId: null,
      type: args.type,
      actorType: 'human',
      actorId: args.actorId,
      actorName: args.actorName ?? null,
      referenceType: 'automation_event_token',
      referenceId: String(args.tokenId),
      payload: { prefixo: args.prefixo },
    })
  } catch (error) {
    console.error('[api-eventos]', 'falha ao gravar auditoria da chave', safeErrorSummary(error))
  }
}

export async function writeConsentSkipAudit(args: {
  companyId: number
  leadId: number
  trigger: AutomationTrigger
}): Promise<void> {
  try {
    await db.insert(sacAuditEvents).values({
      companyId: args.companyId,
      leadId: args.leadId,
      type: 'automation_enroll_skipped',
      actorType: 'system',
      actorId: 'automation_engine',
      actorName: 'Motor de Automações',
      referenceType: 'recovery_lead',
      referenceId: String(args.leadId),
      payload: {
        reason: 'sem_consentimento',
        trigger: args.trigger,
        source: API_EVENT_SOURCE,
      },
    })
  } catch (error) {
    console.error('[api-eventos]', 'falha ao gravar auditoria de consentimento', safeErrorSummary(error))
  }
}

export async function insertApiLead(
  values: ApiLeadInsertValues,
): Promise<typeof recoveryLeads.$inferSelect | null> {
  const inheritedPause = await getInheritedPauseFields(values.companyId, 'whatsapp')
  const [lead] = await db
    .insert(recoveryLeads)
    .values({
      ...inheritedPause,
      ...values,
    })
    .onConflictDoNothing({
      target: [
        recoveryLeads.companyId,
        recoveryLeads.platform,
        recoveryLeads.transactionId,
        recoveryLeads.eventType,
      ],
      where: sql`${recoveryLeads.transactionId} is not null`,
    })
    .returning()

  return lead ?? null
}

export async function findApiLead(args: {
  companyId: number
  transactionId: string
  eventType: string
}): Promise<typeof recoveryLeads.$inferSelect | null> {
  const [lead] = await db
    .select()
    .from(recoveryLeads)
    .where(
      and(
        eq(recoveryLeads.companyId, args.companyId),
        eq(recoveryLeads.platform, API_EVENT_PLATFORM),
        eq(recoveryLeads.transactionId, args.transactionId),
        eq(recoveryLeads.eventType, args.eventType),
      ),
    )
    .limit(1)

  return lead ?? null
}

export async function markApiLeadsConverted(args: {
  companyId: number
  transactionId: string
  phone: string
  productId: string | null
  excludeLeadId: number
}): Promise<void> {
  const variants = getAutomationPhoneVariants(args.phone)
  const phoneCondition =
    variants.length > 0
      ? sql`OR (phone IN (${sql.join(
          variants.map(variant => sql`${variant}::text`),
          sql`, `,
        )}) AND product_id IS NOT DISTINCT FROM ${args.productId}::text)`
      : sql``

  await db.execute(sql`
    UPDATE recovery_leads
    SET status = 'converted',
        converted_from = 'webhook',
        updated_at = now()
    WHERE company_id = ${args.companyId}::int
      AND platform = ${API_EVENT_PLATFORM}::text
      AND event_type IN ('boleto', 'pix', 'carrinho_abandonado', 'cartao_recusado', 'compra_cancelada')
      AND (
        transaction_id = ${args.transactionId}::text
        ${phoneCondition}
      )
      AND status <> 'converted'
      AND id <> ${args.excludeLeadId}::int
  `)
}

function sanitizeHeadersForLog(headers: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {}
  const allowed = new Set<string>(API_EVENT_ALLOWED_LOG_HEADERS)
  for (const [key, value] of Object.entries(headers)) {
    const normalized = key.trim().toLowerCase()
    if (allowed.has(normalized) && typeof value === 'string' && value.length > 0) {
      clean[normalized] = value
    }
  }
  return clean
}

export async function logApiEventReceived(args: {
  companyId: number
  slug: string
  event: string
  processed: boolean
  skipReason: string | null
  leadId: number | null
  rawBody: unknown
  headers: Record<string, string>
}): Promise<void> {
  try {
    await db.insert(webhookReceived).values({
      companyId: args.companyId,
      slug: args.slug,
      source: API_EVENT_SOURCE,
      event: args.event,
      processed: args.processed,
      skipReason: args.skipReason,
      leadId: args.leadId,
      rawBody: args.rawBody,
      headers: sanitizeHeadersForLog(args.headers),
    })
  } catch (error) {
    console.error('[api-eventos]', 'falha ao gravar webhook_received', safeErrorSummary(error))
  }
}
