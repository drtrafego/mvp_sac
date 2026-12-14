import postgres from 'postgres'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql, type SQLWrapper } from 'drizzle-orm'
import { db } from '@/lib/db'
import { recoveryLeads, settings } from '@/lib/db/schema'
import {
  AD_ATTRIBUTION_REQUEST_TIMEOUT_MS,
  fetchAdAttribution,
  isNumericId,
  normalizeAdAccountId,
  redactAdAttributionTokens,
} from '@/lib/ads-attribution'
import { referralUrlUpdates } from '@/lib/whatsapp/ad-referral'
import {
  blankReferral, fillAdReferralBlanks, fillBlankText, legacyReferralAdId, nonBlankText,
  storedAdReferral, storedReferralAdId, withStoredAdReferral,
} from '@/lib/whatsapp/ad-referral-sql'

export const AD_ATTRIBUTION_BATCH_LIMIT = 20
// Teto aceito por rodada e lote usado pelo cron: leads do mesmo anúncio compartilham a consulta à Meta,
// então um lote maior não multiplica as chamadas (o prazo de 40 s continua limitando a rodada).
export const AD_ATTRIBUTION_MAX_BATCH_LIMIT = 300
export const AD_ATTRIBUTION_CRON_BATCH_LIMIT = 300
export const AD_ATTRIBUTION_MAX_ATTEMPTS = 3
export const AD_ATTRIBUTION_RUN_BUDGET_MS = 40_000
const ATTRIBUTION_REVIEW = 'revisão de atribuição: ID do anúncio ausente ou divergente no referral'
const ATTRIBUTION_ID_DIVERGENCE = 'divergência de IDs de campanha ou conjunto'
const AD_ATTRIBUTION_MIN_REMAINING_BUDGET_MS = 1_000
export const CRON_AD_ATTRIBUTION_ADVISORY_LOCK_KEY = 77422002

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

export interface AdAttributionJobResult {
  candidates: number
  resolved: number
  failedPermanent: number
  failedRetryable: number
  apiCalls: number
}

export interface RunAdAttributionJobOptions {
  limit?: number
  maxDurationMs?: number
  now?: () => Date
  fetchAttribution?: typeof fetchAdAttribution
  dbClient?: typeof db
}

type CandidateRow = {
  id: number
  companyId: number
  metaAdId: string | null
  metaAdsAccessToken: string | null
  metaAdsAccountId: string | null
}

type AdGroup = {
  companyId: number
  metaAdId: string
  metaAdsAccessToken: string
  metaAdsAccountId: string
  accountKey: string
  leadIds: number[]
}

function truncateCodePoints(value: string, max: number): string {
  const safe = value.replace(LONE_SURROGATE_RE, '')
  const chars = Array.from(safe)
  return chars.length > max ? chars.slice(0, max).join('') : safe
}

function cleanAdName(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const text = value.replace(LONE_SURROGATE_RE, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return text ? truncateCodePoints(text, 250) : null
}

function attributionIdsAgree(column: SQLWrapper, referralId: SQLWrapper, incomingId: SQLWrapper) {
  const columnId = nonBlankText(column)
  const storedId = nonBlankText(referralId)
  const metaId = nonBlankText(incomingId)
  return sql`(CASE WHEN ${metaId} IS NULL THEN ${columnId} IS NOT DISTINCT FROM ${storedId}
    ELSE COALESCE(${columnId}, ${metaId}) = ${metaId}
      AND COALESCE(${storedId}, ${metaId}) = ${metaId}
  END)`
}

function sanitizeErrorMessage(raw: string | null | undefined, token: string): string {
  const normalized = (raw || 'erro desconhecido na Marketing API')
    .replace(LONE_SURROGATE_RE, '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
  let msg = redactAdAttributionTokens(normalized, token)
  msg = msg.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
  msg = msg.replace(/\bEAA[A-Za-z0-9]{10,}\b/g, '[redacted]')
  msg = msg.replace(/access_token=[^&\s]+/gi, 'access_token=[redacted]')
  return truncateCodePoints(msg, 200) || 'erro desconhecido na Marketing API'
}

export async function tryAcquireAdAttributionLock(): Promise<ReturnType<typeof postgres> | null> {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) {
    throw new Error('DATABASE_URL não configurado para advisory lock')
  }
  const client = postgres(databaseUrl, { max: 1, idle_timeout: 60, prepare: false })
  try {
    const [row] = await client<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(${CRON_AD_ATTRIBUTION_ADVISORY_LOCK_KEY}) AS locked
    `
    if (row?.locked === true) return client
    await client.end({ timeout: 1 })
    return null
  } catch (err) {
    await client.end({ timeout: 1 }).catch(() => {})
    throw err
  }
}

export async function releaseAdAttributionLock(client: ReturnType<typeof postgres>): Promise<void> {
  try {
    await client`SELECT pg_advisory_unlock(${CRON_AD_ATTRIBUTION_ADVISORY_LOCK_KEY})`
  } catch (err) {
    console.error('[cron/resolve-ad-attribution] ALERTA: falha ao liberar advisory lock', err)
  } finally {
    await client.end({ timeout: 1 }).catch(() => {})
  }
}

/**
 * Resolve em lote (até 20 leads por rodada, leads mais novos primeiro) campanha,
 * conjunto e nome real do anúncio na Meta Marketing API para leads CTWA pendentes.
 *
 * - Seleciona somente empresas que já têm meta_ads_access_token e meta_ads_account_id
 *   configurados (não marca erro em empresas sem Marketing API ativa).
 * - Deduplica por (companyId, metaAdId) na mesma rodada para consultar a atribuição
 *   uma vez por anúncio distinto.
 * - Valida account_id === settings.metaAdsAccountId em fetchAdAttribution (isolamento
 *   cross-tenant).
 * - Em HTTP 429 interrompe o restante daquela conta de anúncios na rodada atual.
 */
export async function runAdAttributionJob(
  options: RunAdAttributionJobOptions = {},
): Promise<AdAttributionJobResult> {
  const dbClient = options.dbClient ?? db
  const fetchAttribution = options.fetchAttribution ?? fetchAdAttribution
  const now = options.now ?? (() => new Date())
  const requestedLimit = options.limit ?? AD_ATTRIBUTION_BATCH_LIMIT
  const batchLimit = Math.min(Math.max(1, Math.floor(requestedLimit)), AD_ATTRIBUTION_MAX_BATCH_LIMIT)
  const runBudgetMs = Math.max(1_000, Math.floor(options.maxDurationMs ?? AD_ATTRIBUTION_RUN_BUDGET_MS))
  const startedAtMs = now().getTime()
  const canRetryAttribution = sql`COALESCE(${recoveryLeads.adAttributionLastError}, '')
    NOT IN (${ATTRIBUTION_REVIEW}, ${ATTRIBUTION_ID_DIVERGENCE})`

  // Distribui o lote entre contas de anúncios (round-robin via ROW_NUMBER() por
  // conta normalizada) ANTES do limite global de 20 leads e rebaixa leads já
  // marcados com erro de token expirado/inválido, impedindo que uma conta com
  // token vencido ocupe todo o lote e bloqueie contas saudáveis.
  const normalizedAccountExpr = sql`CASE
    WHEN btrim(${settings.metaAdsAccountId}) LIKE 'act_%' THEN btrim(${settings.metaAdsAccountId})
    ELSE 'act_' || btrim(${settings.metaAdsAccountId})
  END`
  const rankedCandidates = dbClient
    .select({
      id: recoveryLeads.id,
      companyId: recoveryLeads.companyId,
      metaAdId: recoveryLeads.metaAdId,
      createdAt: recoveryLeads.createdAt,
      metaAdsAccessToken: settings.metaAdsAccessToken,
      metaAdsAccountId: settings.metaAdsAccountId,
      accountRank: sql<number>`ROW_NUMBER() OVER (PARTITION BY (${normalizedAccountExpr}) ORDER BY ${recoveryLeads.createdAt} DESC, ${recoveryLeads.id} DESC)`.as('account_rank'),
      accountHasAuthError: sql<number>`CASE WHEN ${recoveryLeads.adAttributionLastError} LIKE 'token Meta inválido ou expirado%' THEN 1 ELSE 0 END`.as('account_has_auth_error'),
    })
    .from(recoveryLeads)
    .innerJoin(settings, eq(settings.companyId, recoveryLeads.companyId))
    .where(and(
      isNotNull(recoveryLeads.metaAdId),
      isNull(recoveryLeads.adAttributionSyncedAt),
      lt(recoveryLeads.adAttributionAttempts, AD_ATTRIBUTION_MAX_ATTEMPTS),
      canRetryAttribution,
      isNotNull(settings.metaAdsAccessToken),
      sql`btrim(${settings.metaAdsAccessToken}) <> ''`,
      isNotNull(settings.metaAdsAccountId),
      sql`btrim(${settings.metaAdsAccountId}) <> ''`,
    ))
    .as('ranked_ad_attribution_candidates')

  const rows: CandidateRow[] = await dbClient
    .select({
      id: rankedCandidates.id,
      companyId: rankedCandidates.companyId,
      metaAdId: rankedCandidates.metaAdId,
      metaAdsAccessToken: rankedCandidates.metaAdsAccessToken,
      metaAdsAccountId: rankedCandidates.metaAdsAccountId,
    })
    .from(rankedCandidates)
    .orderBy(
      asc(rankedCandidates.accountHasAuthError),
      asc(rankedCandidates.accountRank),
      desc(rankedCandidates.createdAt),
      desc(rankedCandidates.id),
    )
    .limit(batchLimit)

  const candidates = rows.length
  if (candidates === 0) {
    return { candidates: 0, resolved: 0, failedPermanent: 0, failedRetryable: 0, apiCalls: 0 }
  }

  const groupsByKey = new Map<string, AdGroup>()
  for (const row of rows) {
    const adId = (row.metaAdId ?? '').trim()
    const token = (row.metaAdsAccessToken ?? '').trim()
    const accountId = (row.metaAdsAccountId ?? '').trim()
    const groupKey = `${row.companyId}:${adId}`
    const existing = groupsByKey.get(groupKey)
    if (existing) {
      existing.leadIds.push(row.id)
    } else {
      groupsByKey.set(groupKey, {
        companyId: row.companyId,
        metaAdId: adId,
        metaAdsAccessToken: token,
        metaAdsAccountId: accountId,
        accountKey: normalizeAdAccountId(accountId) ?? `company:${row.companyId}`,
        leadIds: [row.id],
      })
    }
  }

  let resolved = 0
  let failedPermanent = 0
  let failedRetryable = 0
  let apiCalls = 0
  const rateLimitedAccounts = new Set<string>()

  for (const group of groupsByKey.values()) {
    if (rateLimitedAccounts.has(group.accountKey)) {
      continue
    }

    // Prazo total da rodada (padrão 40 s dentro do maxDuration de 60 s da rota):
    // para de iniciar novas consultas quando resta menos que o mínimo útil e
    // limita o timeout de cada consulta ao tempo restante, evitando que uma
    // chamada perto do limite estoure o orçamento da rodada.
    const remainingMs = runBudgetMs - (now().getTime() - startedAtMs)
    if (remainingMs < Math.min(AD_ATTRIBUTION_MIN_REMAINING_BUDGET_MS, runBudgetMs)) {
      break
    }

    const adId = sql`CAST(${group.metaAdId} AS text)`
    const columnAdId = nonBlankText(recoveryLeads.metaAdId)
    const savedReferral = storedAdReferral(recoveryLeads.rawPayload)
    const legacyAdId = legacyReferralAdId(savedReferral)
    const referralMatchesColumn = sql`(${blankReferral(savedReferral)} OR (
      ${storedReferralAdId(savedReferral)} IS NOT DISTINCT FROM ${columnAdId}
      AND (${legacyAdId} IS NULL OR ${legacyAdId} = ${columnAdId})
    ))`
    // A conta, o ID e o referral são revalidados na gravação.
    const pending = and(
      eq(recoveryLeads.companyId, group.companyId),
      inArray(recoveryLeads.id, group.leadIds),
      isNull(recoveryLeads.adAttributionSyncedAt),
      lt(recoveryLeads.adAttributionAttempts, AD_ATTRIBUTION_MAX_ATTEMPTS),
      canRetryAttribution,
      sql`EXISTS (
        SELECT 1
          FROM settings s
         WHERE s.company_id = ${recoveryLeads.companyId}
           AND s.meta_ads_account_id IS NOT NULL
           AND (
             CASE
               WHEN btrim(s.meta_ads_account_id) LIKE 'act_%' THEN btrim(s.meta_ads_account_id)
               ELSE 'act_' || btrim(s.meta_ads_account_id)
             END
           ) = ${group.accountKey}
      )`,
    )
    const identityChanged = sql`(
      ${columnAdId} IS DISTINCT FROM ${adId} OR (${referralMatchesColumn}) IS NOT TRUE
    )`
    const updateCondition = and(pending, sql`NOT ${identityChanged}`)
    const markForReview = (condition: ReturnType<typeof and>) => dbClient
      .update(recoveryLeads)
      .set({ adAttributionLastError: ATTRIBUTION_REVIEW })
      .where(and(pending, condition))
      .returning({ id: recoveryLeads.id })

    // O prazo é conferido ANTES de qualquer gravação do grupo: sem tempo para a consulta,
    // o grupo inteiro fica pendente, sem erro e sem tentativa consumida.
    const callTimeoutMs = Math.min(AD_ATTRIBUTION_REQUEST_TIMEOUT_MS,
      runBudgetMs - (now().getTime() - startedAtMs))
    if (callTimeoutMs < AD_ATTRIBUTION_MIN_REMAINING_BUDGET_MS) break

    const reviewBeforeFetch = await markForReview(identityChanged)
    failedPermanent += reviewBeforeFetch.length
    if (reviewBeforeFetch.length === group.leadIds.length) continue

    // A pré-validação é SQL e pode ter consumido o prazo: confere de novo antes de chamar a Meta.
    const fetchTimeoutMs = Math.min(AD_ATTRIBUTION_REQUEST_TIMEOUT_MS,
      runBudgetMs - (now().getTime() - startedAtMs))
    if (fetchTimeoutMs < AD_ATTRIBUTION_MIN_REMAINING_BUDGET_MS) break

    const result = await fetchAttribution(
      group.metaAdsAccessToken,
      group.metaAdId,
      group.metaAdsAccountId,
      { companyId: group.companyId, timeoutMs: fetchTimeoutMs },
    )
    if (isNumericId(group.metaAdId)) apiCalls += 1

    const responseIdMismatch = result.ok ? result.adId !== group.metaAdId : result.adIdMismatch === true
    const reviewAfterFetch = await markForReview(responseIdMismatch ? sql`true` : identityChanged)
    failedPermanent += reviewAfterFetch.length
    if (responseIdMismatch) continue

    const syncedAt = now()
    const syncedAtIso = syncedAt.toISOString()
    if (result.ok) {
      const campaignId = sql`CAST(${result.campaignId} AS text)`
      const adsetId = sql`CAST(${result.adsetId} AS text)`
      // Confere as colunas e o referral da própria linha no momento do UPDATE.
      // Se a Meta omitir um ID, os dois lados já precisam concordar nesse campo.
      const idsAgree = and(
        attributionIdsAgree(recoveryLeads.metaCampaignId, sql`(${savedReferral}->>'campaign_id')`, campaignId),
        attributionIdsAgree(recoveryLeads.metaAdsetId, sql`(${savedReferral}->>'adset_id')`, adsetId),
      )
      const campaignName = cleanAdName(result.campaignName)
      const adsetName = cleanAdName(result.adsetName)
      const adName = sql`CAST(${cleanAdName(result.adName)} AS text)`
      const incomingReferral = sql`jsonb_build_object(
        'source_id', ${adId},
        'campaign_id', ${campaignId},
        'campaign_name', CAST(${campaignName} AS text),
        'adset_id', ${adsetId},
        'adset_name', CAST(${adsetName} AS text),
        'ad_name', ${adName},
        'resolved_at', CAST(${syncedAtIso} AS text)
      )`

      // Sanitiza as URLs do JSON que será enriquecido. A impressão do payload
      // evita aplicar os caminhos de uma versão anterior se o webhook gravar
      // um clique entre o SELECT e o UPDATE.
      const payload = recoveryLeads.rawPayload
      const fingerprint = sql<string | null>`encode(sha256(convert_to(${payload}::text, 'UTF8')), 'hex')`
      const eligible = and(updateCondition, idsAgree)
      const snapshots = await dbClient
        .select({ id: recoveryLeads.id, payload, fingerprint })
        .from(recoveryLeads)
        .where(eligible)
      const urlEdits = snapshots.flatMap(snapshot => {
        const updates = referralUrlUpdates(snapshot.payload)
        if (!updates.length) return []
        const safePayload = updates.reduce<SQLWrapper>((current, { path, url }) => {
          const keys = sql.join(path.map(key => sql`${key}`), sql`, `)
          return sql`jsonb_set(${current}, ARRAY[${keys}]::text[], ${JSON.stringify(url)}::jsonb, false)`
        }, payload)
        return [sql`WHEN ${snapshot.id} THEN ${safePayload}`]
      })
      const payloadForUpdate = urlEdits.length
        ? sql`CASE ${recoveryLeads.id} ${sql.join(urlEdits, sql` `)} ELSE ${payload} END`
        : payload
      const safePayload = sql`cleaned.payload`
      const enrichedReferral = fillAdReferralBlanks(storedAdReferral(safePayload), incomingReferral)
      const snapshotMatches = or(...snapshots.map(snapshot => and(
        eq(recoveryLeads.id, snapshot.id),
        sql`${fingerprint} IS NOT DISTINCT FROM ${snapshot.fingerprint}::text`,
      )))

      const updated = snapshots.length ? await dbClient
        .update(recoveryLeads)
        .set({
          metaCampaignId: fillBlankText(recoveryLeads.metaCampaignId, campaignId),
          metaAdsetId: fillBlankText(recoveryLeads.metaAdsetId, adsetId),
          adsetName: fillBlankText(recoveryLeads.adsetName, sql`CAST(${adsetName} AS text)`),
          adName: sql`CASE WHEN ${adName} IS NOT NULL AND (
            ${nonBlankText(recoveryLeads.adName)} IS NULL
            OR (${savedReferral}->'headline') = to_jsonb(${recoveryLeads.adName})
          ) THEN ${adName} ELSE ${recoveryLeads.adName} END`,
          rawPayload: sql`(
            SELECT ${withStoredAdReferral(safePayload, enrichedReferral)}
            FROM (SELECT ${payloadForUpdate} AS payload) AS cleaned
          )`,
          adAttributionSyncedAt: syncedAt,
          adAttributionLastError: null,
        })
        .where(and(eligible, snapshotMatches))
        .returning({ id: recoveryLeads.id }) : []

      resolved += updated.length
      if (updated.length < group.leadIds.length) {
        const divergent = await dbClient
          .update(recoveryLeads)
          .set({ adAttributionLastError: ATTRIBUTION_ID_DIVERGENCE })
          .where(and(updateCondition, sql`NOT (${idsAgree})`))
          .returning({ id: recoveryLeads.id })

        failedPermanent += divergent.length
      }
      continue
    }

    const safeError = sanitizeErrorMessage(result.error, group.metaAdsAccessToken)
    if (result.authInvalid === true) {
      // Token expirado / sessão inválida (códigos 190, 102, 463, 467):
      // interrompe a conta nesta rodada, mantém os leads PENDENTES sem consumir
      // tentativa e registra o erro sanitizado (sem token) para diagnóstico.
      const authError = sanitizeErrorMessage(
        `token Meta inválido ou expirado (${safeError})`,
        group.metaAdsAccessToken,
      )
      const updated = await dbClient
        .update(recoveryLeads)
        .set({
          adAttributionLastError: authError,
        })
        .where(updateCondition)
        .returning({ id: recoveryLeads.id })

      failedRetryable += updated.length
      rateLimitedAccounts.add(group.accountKey)
      console.error('[ad-attribution-job] token Meta inválido ou expirado; conta pausada nesta rodada', {
        companyId: group.companyId,
        accountId: group.accountKey,
        graphErrorCode: result.graphErrorCode ?? null,
      })
      continue
    }

    if (result.retryable === true && (result.rateLimited === true || result.statusCode === 429)) {
      // Limite de uso da Meta: a conta pausa nesta rodada e os leads seguem PENDENTES, sem consumir
      // tentativa (com lotes grandes, três respostas 429 esgotariam as tentativas de centenas de leads).
      const updated = await dbClient
        .update(recoveryLeads)
        .set({ adAttributionLastError: safeError })
        .where(updateCondition)
        .returning({ id: recoveryLeads.id })

      failedRetryable += updated.length
      rateLimitedAccounts.add(group.accountKey)
    } else if (result.retryable === true) {
      const updated = await dbClient
        .update(recoveryLeads)
        .set({
          adAttributionAttempts: sql`${recoveryLeads.adAttributionAttempts} + 1`,
          adAttributionSyncedAt: sql`CASE WHEN ${recoveryLeads.adAttributionAttempts} + 1 >= ${AD_ATTRIBUTION_MAX_ATTEMPTS} THEN CAST(${syncedAtIso} AS timestamp) ELSE ${recoveryLeads.adAttributionSyncedAt} END`,
          adAttributionLastError: safeError,
        })
        .where(updateCondition)
        .returning({ id: recoveryLeads.id })

      failedRetryable += updated.length
      if (result.rateLimited === true || result.statusCode === 429) {
        rateLimitedAccounts.add(group.accountKey)
      }
    } else {
      const updated = await dbClient
        .update(recoveryLeads)
        .set({
          adAttributionSyncedAt: syncedAt,
          adAttributionAttempts: sql`${recoveryLeads.adAttributionAttempts} + 1`,
          adAttributionLastError: safeError,
        })
        .where(updateCondition)
        .returning({ id: recoveryLeads.id })

      failedPermanent += updated.length
    }
  }

  return {
    candidates,
    resolved,
    failedPermanent,
    failedRetryable,
    apiCalls,
  }
}
