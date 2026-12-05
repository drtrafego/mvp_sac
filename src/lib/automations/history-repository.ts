import 'server-only'
import { sql, type SQL } from 'drizzle-orm'
import { db } from '@/lib/db'
import type { AutomationStatus } from './catalog'
import { AUTOMATION_JOB_TYPE } from './constants'
import { getEngineStatusForCompany } from './engine-status'
import {
  buildFilterKey,
  decodeHistoryCursor,
  encodeHistoryCursor,
} from './history-cursor'
import { HISTORY_BLOCKED_CODES } from './history-labels'
import { mapHistoryRow, type HistoryDbRow } from './history-map'
import {
  computeSince,
  PERIODO_DIAS,
  type AutomationCounterDto,
  type AutomationCountersResponse,
  type AutomationHistoryAutomationDto,
  type AutomationHistoryResponse,
  type AutomationHistorySummaryDto,
  type HistoryPeriodo,
  type HistoryPeriodoContador,
  type HistorySituacao,
} from './history-types'
import { AutomationError } from './http'

const CURSOR_INVALIDO_MESSAGE =
  'Esta página do histórico não vale mais. Recarregue o histórico.'

interface CounterDbRow {
  automacao_id: number | string
  agendadas: number | string
  enviadas: number | string
  canceladas: number | string
  canceladas_pagou: number | string
  bloqueadas: number | string
  falhas: number | string
  inscricoes_ativas: number | string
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

/**
 * Fragmento SQL único para extrair o código estruturado "[codigo] ..." de message_jobs.error
 * (alias da tabela: j). Sem regex para nunca depender de escape dentro do template literal.
 */
export function buildErrorCodeSql(): SQL {
  return sql`(CASE WHEN left(j.error, 1) = '[' AND position(']' in j.error) > 2 THEN split_part(substr(j.error, 2), ']', 1) END)`
}

/**
 * Fragmento SQL único para particionar cada envio em exatamente um dos 5 grupos de situação
 * (alias da tabela: j). Compartilhado por listagem, filtro e contadores.
 */
export function buildGrupoSql(): SQL {
  const statusSql = sql`coalesce(j.status, 'pending')`
  const codigoSql = buildErrorCodeSql()
  const blockedListSql = sql.join(
    HISTORY_BLOCKED_CODES.map(code => sql`${code}`),
    sql`, `,
  )

  return sql`(CASE
    WHEN ${statusSql} IN ('sent', 'sent_unconfirmed') AND j.delivery_status IS DISTINCT FROM 'failed' THEN 'enviada'
    WHEN ${statusSql} = 'failed' OR (${statusSql} IN ('sent', 'sent_unconfirmed') AND j.delivery_status = 'failed') THEN 'falha'
    WHEN ${statusSql} = 'cancelled' AND ${codigoSql} IN (${blockedListSql}) THEN 'bloqueada'
    WHEN ${statusSql} = 'cancelled' THEN 'cancelada'
    ELSE 'agendada'
  END)`
}

/**
 * Confere posse da automação na empresa da sessão antes de qualquer leitura de histórico.
 * Regra de outra empresa devolve o mesmo 404 de uma regra inexistente.
 */
export async function assertAutomationOfCompany(
  companyId: number,
  ruleId: number,
): Promise<AutomationHistoryAutomationDto> {
  const result = await db.execute<{
    id: number | string
    name: string
    status: AutomationStatus
  }>(sql`
    SELECT id, name, status
    FROM automation_rules
    WHERE id = ${ruleId}
      AND company_id = ${companyId}
    LIMIT 1
  `)

  const [row] = extractRows<{
    id: number | string
    name: string
    status: AutomationStatus
  }>(result)

  if (!row) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }

  return {
    id: Number(row.id),
    nome: row.name,
    status: row.status,
  }
}

export interface BuildHistoryQueryArgs {
  companyId: number
  ruleId: number
  situacao: HistorySituacao
  desde: Date | null
  cursor: { c: string; i: number } | null
  limite: number
}

/**
 * Monta a consulta paginada do histórico (exportada para o teste de plano de execução EXPLAIN).
 * Usa o índice parcial message_jobs_automation_rule_created_idx e isola empresa em todas as junções.
 */
export function buildHistoryQuery(args: BuildHistoryQueryArgs): SQL {
  const grupoSql = buildGrupoSql()
  const codigoSql = buildErrorCodeSql()

  const sinceFilter =
    args.desde !== null
      ? sql`AND j.created_at >= ${args.desde.toISOString()}::timestamp`
      : sql``

  const situacaoFilter =
    args.situacao !== 'todas'
      ? sql`AND ${buildGrupoSql()} = ${args.situacao}::text`
      : sql``

  const cursorFilter =
    args.cursor !== null
      ? sql`AND (j.created_at < ${args.cursor.c}::timestamp OR (j.created_at = ${args.cursor.c}::timestamp AND j.id > ${args.cursor.i}))`
      : sql``

  return sql`
    SELECT
      j.id AS job_id,
      to_char(j.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US') AS created_key,
      ${grupoSql} AS grupo,
      j.status AS status,
      j.delivery_status AS delivery_status,
      ${codigoSql} AS error_code,
      (j.error IS NOT NULL) AS has_error,
      to_char(j.scheduled_for, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS scheduled_for_utc,
      to_char(j.sent_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sent_at_utc,
      CASE WHEN jsonb_typeof(j.message_snapshot) = 'object' AND (j.message_snapshot ->> 'position') ~ '^[0-9]{1,2}$'
           THEN (j.message_snapshot ->> 'position')::int END AS step_position,
      CASE WHEN jsonb_typeof(j.message_snapshot) = 'object' THEN j.message_snapshot ->> 'messageType' END AS message_type,
      CASE WHEN jsonb_typeof(j.message_snapshot) = 'object' THEN left(j.message_snapshot ->> 'templateName', 80) END AS template_name,
      e.id AS enrollment_id,
      e.stop_reason AS stop_reason,
      to_char(e.stopped_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS stopped_at_utc,
      to_char(e.event_occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS event_at_utc,
      coalesce(e.phone, l.phone) AS phone_digits,
      l.name AS lead_name,
      left(l.product_name, 80) AS product_name
    FROM message_jobs j
    JOIN automation_rules r ON r.id = j.automation_rule_id AND r.company_id = ${args.companyId}
    LEFT JOIN automation_enrollments e ON e.id = j.automation_enrollment_id AND e.company_id = ${args.companyId} AND e.rule_id = j.automation_rule_id
    LEFT JOIN recovery_leads l ON l.id = j.lead_id AND l.company_id = ${args.companyId}
    WHERE j.automation_rule_id = ${args.ruleId}
      AND j.automation_rule_id IS NOT NULL
      AND j.job_type = ${AUTOMATION_JOB_TYPE}
      AND coalesce(j.message_snapshot ->> 'messageType', '') <> 'verify'
      AND j.created_at IS NOT NULL
      ${sinceFilter}
      ${situacaoFilter}
      ${cursorFilter}
    ORDER BY j.created_at DESC, j.id ASC
    LIMIT ${args.limite + 1}
  `
}

export interface BuildCountersQueryArgs {
  companyId: number
  ruleId: number | null
  desde: Date | null
}

/**
 * Monta a consulta agregada única de contadores (lista de automações e resumo do histórico).
 */
export function buildCountersQuery(args: BuildCountersQueryArgs): SQL {
  const grupoSql = buildGrupoSql()
  const codigoSql = buildErrorCodeSql()

  const scopeFilter =
    args.ruleId !== null
      ? sql`AND r.id = ${args.ruleId}`
      : sql`AND r.status <> 'rascunho'`

  const sinceFilter =
    args.desde !== null
      ? sql`AND j.created_at >= ${args.desde.toISOString()}::timestamp`
      : sql``

  return sql`
    WITH rules_scope AS (
      SELECT r.id
      FROM automation_rules r
      WHERE r.company_id = ${args.companyId}
        ${scopeFilter}
    ),
    classified AS (
      SELECT
        j.automation_rule_id AS rule_id,
        ${grupoSql} AS grupo,
        (${codigoSql} = 'pagou') AS pagou
      FROM message_jobs j
      JOIN rules_scope rs ON rs.id = j.automation_rule_id
      WHERE j.automation_rule_id IS NOT NULL
        AND j.job_type = ${AUTOMATION_JOB_TYPE}
        AND coalesce(j.message_snapshot ->> 'messageType', '') <> 'verify'
        AND j.created_at IS NOT NULL
        ${sinceFilter}
    ),
    job_counts AS (
      SELECT
        rule_id,
        count(*) FILTER (WHERE grupo = 'agendada')::int AS agendadas,
        count(*) FILTER (WHERE grupo = 'enviada')::int AS enviadas,
        count(*) FILTER (WHERE grupo = 'cancelada')::int AS canceladas,
        count(*) FILTER (WHERE grupo = 'cancelada' AND pagou)::int AS canceladas_pagou,
        count(*) FILTER (WHERE grupo = 'bloqueada')::int AS bloqueadas,
        count(*) FILTER (WHERE grupo = 'falha')::int AS falhas
      FROM classified
      GROUP BY rule_id
    ),
    enr_counts AS (
      SELECT
        e.rule_id,
        count(*)::int AS ativas
      FROM automation_enrollments e
      JOIN rules_scope rs ON rs.id = e.rule_id
      WHERE e.company_id = ${args.companyId}
        AND e.status = 'ativa'
      GROUP BY e.rule_id
    )
    SELECT
      rs.id AS automacao_id,
      coalesce(jc.agendadas, 0) AS agendadas,
      coalesce(jc.enviadas, 0) AS enviadas,
      coalesce(jc.canceladas, 0) AS canceladas,
      coalesce(jc.canceladas_pagou, 0) AS canceladas_pagou,
      coalesce(jc.bloqueadas, 0) AS bloqueadas,
      coalesce(jc.falhas, 0) AS falhas,
      coalesce(ec.ativas, 0) AS inscricoes_ativas
    FROM rules_scope rs
    LEFT JOIN job_counts jc ON jc.rule_id = rs.id
    LEFT JOIN enr_counts ec ON ec.rule_id = rs.id
    ORDER BY rs.id
  `
}

function mapCounterRow(row: CounterDbRow): AutomationCounterDto {
  return {
    automacaoId: Number(row.automacao_id),
    agendadas: Number(row.agendadas ?? 0),
    enviadas: Number(row.enviadas ?? 0),
    canceladas: Number(row.canceladas ?? 0),
    canceladasPagou: Number(row.canceladas_pagou ?? 0),
    bloqueadas: Number(row.bloqueadas ?? 0),
    falhas: Number(row.falhas ?? 0),
    inscricoesAtivas: Number(row.inscricoes_ativas ?? 0),
  }
}

function counterToSummary(counter: AutomationCounterDto | undefined): AutomationHistorySummaryDto {
  const agendadas = counter?.agendadas ?? 0
  const enviadas = counter?.enviadas ?? 0
  const canceladas = counter?.canceladas ?? 0
  const canceladasPagou = counter?.canceladasPagou ?? 0
  const bloqueadas = counter?.bloqueadas ?? 0
  const falhas = counter?.falhas ?? 0
  const inscricoesAtivas = counter?.inscricoesAtivas ?? 0

  return {
    agendadas,
    enviadas,
    canceladas,
    canceladasPagou,
    bloqueadas,
    falhas,
    total: agendadas + enviadas + canceladas + bloqueadas + falhas,
    inscricoesAtivas,
  }
}

export interface GetAutomationCountersParams {
  companyId: number
  periodo: HistoryPeriodoContador
  ruleId?: number
  now?: Date
}

export interface GetAutomationCountersInternalParams {
  companyId: number
  periodo: HistoryPeriodo
  ruleId?: number
  now?: Date
}

export async function getAutomationCounters(
  params: GetAutomationCountersParams,
): Promise<AutomationCountersResponse>
export async function getAutomationCounters(
  params: GetAutomationCountersInternalParams,
): Promise<{
  janela: {
    periodo: HistoryPeriodo
    dias: number | null
    desde: string | null
    ate: string
  }
  contadores: AutomationCounterDto[]
}>
export async function getAutomationCounters(
  params: GetAutomationCountersInternalParams,
): Promise<{
  janela: {
    periodo: HistoryPeriodo
    dias: number | null
    desde: string | null
    ate: string
  }
  contadores: AutomationCounterDto[]
}> {
  const ref = params.now ?? new Date()
  const desde = computeSince(params.periodo, ref)
  const query = buildCountersQuery({
    companyId: params.companyId,
    ruleId: params.ruleId ?? null,
    desde,
  })
  const result = await db.execute(query)
  const rows = extractRows<CounterDbRow>(result)
  const contadores = rows.map(mapCounterRow)

  if (params.periodo === 'tudo') {
    return {
      janela: {
        periodo: 'tudo',
        dias: null,
        desde: null,
        ate: ref.toISOString(),
      },
      contadores,
    }
  }

  return {
    janela: {
      periodo: params.periodo,
      dias: PERIODO_DIAS[params.periodo],
      desde: desde ? desde.toISOString() : ref.toISOString(),
      ate: ref.toISOString(),
    },
    contadores,
  }
}

export interface GetAutomationHistoryParams {
  companyId: number
  companySlug: string | null | undefined
  ruleId: number
  situacao: HistorySituacao
  periodo: HistoryPeriodo
  limite: number
  cursor: string | null
  now?: Date
  env?: Record<string, string | undefined>
}

/**
 * Carrega uma página do histórico de uma automação com cursor estável em microssegundos,
 * janela congelada no primeiro instante de consulta e resumo na primeira página.
 */
export async function getAutomationHistory(
  params: GetAutomationHistoryParams,
): Promise<AutomationHistoryResponse> {
  const automacao = await assertAutomationOfCompany(params.companyId, params.ruleId)

  const expectedFilterKey = buildFilterKey(params.ruleId, params.situacao, params.periodo)
  let ref: Date
  let cursorAnchor: { c: string; i: number } | null = null

  if (params.cursor !== null) {
    const decoded = decodeHistoryCursor(params.cursor)
    if (!decoded || decoded.f !== expectedFilterKey) {
      throw new AutomationError('CURSOR_INVALIDO', 400, CURSOR_INVALIDO_MESSAGE)
    }
    const parsedRef = new Date(decoded.r)
    if (Number.isNaN(parsedRef.getTime())) {
      throw new AutomationError('CURSOR_INVALIDO', 400, CURSOR_INVALIDO_MESSAGE)
    }
    ref = parsedRef
    cursorAnchor = { c: decoded.c, i: decoded.i }
  } else {
    ref = params.now ?? new Date()
  }

  const desde = computeSince(params.periodo, ref)
  const historySql = buildHistoryQuery({
    companyId: params.companyId,
    ruleId: params.ruleId,
    situacao: params.situacao,
    desde,
    cursor: cursorAnchor,
    limite: params.limite,
  })

  let rawHistoryResult: unknown
  let resumo: AutomationHistorySummaryDto | null = null

  if (cursorAnchor === null) {
    const [historyResult, countersResult] = await Promise.all([
      db.execute(historySql),
      getAutomationCounters({
        companyId: params.companyId,
        periodo: params.periodo,
        ruleId: params.ruleId,
        now: ref,
      }),
    ])
    rawHistoryResult = historyResult
    resumo = counterToSummary(countersResult.contadores[0])
  } else {
    rawHistoryResult = await db.execute(historySql)
  }

  const rows = extractRows<HistoryDbRow>(rawHistoryResult)
  const hasMore = rows.length > params.limite
  const kept = hasMore ? rows.slice(0, params.limite) : rows
  const itens = kept.map(mapHistoryRow)
  const last = kept.length > 0 ? kept[kept.length - 1] : null
  const consultadoEm = ref.toISOString()

  const proximoCursor =
    hasMore && last
      ? encodeHistoryCursor({
          c: last.created_key,
          i: Number(last.job_id),
          f: expectedFilterKey,
          r: consultadoEm,
        })
      : null

  return {
    automacao,
    motor: { estado: getEngineStatusForCompany(params.companyId, params.companySlug, params.env) },
    filtros: {
      situacao: params.situacao,
      periodo: params.periodo,
    },
    consultadoEm,
    itens,
    temMais: hasMore,
    proximoCursor,
    resumo,
  }
}
