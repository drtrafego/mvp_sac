// Motor do GRAFO das Automações de venda (fatia 12). Roda só para regras com flow_schema_version = 2.
// Regra de ouro (dono, 05/12/2026: "eu não quero nada travado ... analisa, deu compra elimina, não deu continua"): o PRÓXIMO envio só
// nasce DEPOIS que o bloco atual foi decidido (mensagem enviada, pergunta respondida). Uma pessoa = um "dedo" andando pelo quadro.
//
// Neon-http não tem transação. Por isso cada avanço é UMA instrução SQL com CTE: decide o bloco atual, cria o job seguinte e, se não
// houver seguinte, fecha a inscrição. O índice único (automation_enrollment_id, automation_node_key) faz o avanço ser idempotente: repetir
// o mesmo avanço (reconciliador do cron, reentrada) nunca duplica envio.
//
// Com o motor desligado (AUTOMATION_ENGINE_COMPANY_IDS vazia) nada daqui consulta o banco: reconcileGraphEnrollments sai na primeira linha
// e os outros pontos só são alcançados por jobs que o motor ligado criou.
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { automationSteps } from '@/lib/db/schema'
import {
  AUTOMATION_ENGINE_COMPANIES_ENV,
  AUTOMATION_IDEMPOTENCY_PREFIX,
  AUTOMATION_JOB_TYPE,
  AUTOMATION_VERIFY_DONE_STATUS,
} from './constants'
import { isAutomationEngineEnabledFor, parseAutomationEngineCompanyIds } from './engine-flag'
import {
  GraphSchema,
  checkStructure,
  countKinds,
  firstStep,
  nextFrom,
  type Graph,
  type GraphCondition,
  type HandleId,
  type NextStep,
} from './flow-graph'
import { buildJobSnapshot } from './job-snapshot'
import type { AutomationTrigger } from './catalog'
import { foldOptOutTag } from '@/lib/opt-out-tag'

const MINUTE_MS = 60_000
/** Um avanço que parou no meio (processo morreu depois de enviar) só é refeito depois deste intervalo, para não correr com o cron vivo. */
export const GRAPH_RECONCILE_GRACE_MINUTES = 3
/** Máximo de inscrições refeitas por execução do cron (o cron tem 60 s). */
export const GRAPH_RECONCILE_BATCH = 20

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

/** Lê flow_graph de uma regra. null = regra v1, sem grafo ou grafo inválido (o motor trata como "acaba aqui", falha fechada). */
export function graphFromRule(raw: unknown): Graph | null {
  const parsed = GraphSchema.safeParse(raw)
  if (!parsed.success) return null
  if (checkStructure(parsed.data).length > 0) return null
  return parsed.data
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Início da inscrição (enroll.ts): só o PRIMEIRO bloco do grafo vira job. O resto nasce quando este for decidido.
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * Recebe as linhas de automation_steps da regra e devolve só a do primeiro bloco do grafo, com `delayMinutes` = espera até ele
 * (minutos desde o evento). Lista vazia = o gatilho não leva a nenhum bloco (a inscrição vira "sem_etapas_ativas").
 * Genérica no tipo da linha para o enroll.ts continuar usando as colunas do Drizzle como estão.
 */
export function graphStartSteps<R extends { stepKey: string; delayMinutes: number }>(
  rawGraph: unknown,
  rows: readonly R[],
): R[] {
  const grafo = graphFromRule(rawGraph)
  if (!grafo) return []
  const inicio = firstStep(grafo)
  if (inicio.tipo !== 'no') return []
  const linha = rows.find(row => row.stepKey === inicio.chave)
  if (!linha) return []
  return [{ ...linha, delayMinutes: inicio.esperaMinutos }]
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Perguntas do grafo ("respondeu depois do evento?" e "tem a tag X?")
// ---------------------------------------------------------------------------------------------------------------------------------

export interface EvaluateConditionInput {
  companyId: number
  leadId: number
  condicao: GraphCondition
  /** Variações do telefone da inscrição (com e sem o 9), como o portão 9 do despacho usa. */
  phoneVariants: readonly string[]
  /** Momento do evento da inscrição (ISO). A pergunta "respondeu" olha só mensagens recebidas DEPOIS dele. */
  eventIso: string
}

/** Uma consulta por pergunta. Nunca lança por dado ruim: pergunta que não dá para responder vira 'nao' (o fluxo segue pelo "Não"). */
export async function evaluateGraphCondition(input: EvaluateConditionInput): Promise<'sim' | 'nao'> {
  if (input.condicao.tipo === 'respondeu') {
    if (input.phoneVariants.length === 0) return 'nao'
    const variantsSql = sql.join(
      input.phoneVariants.map(variant => sql`${variant}::text`),
      sql`, `,
    )
    const result = await db.execute<{ found: number }>(sql`
      SELECT 1 AS found
      FROM whatsapp_messages wm
      WHERE wm.company_id = ${input.companyId}::int
        AND wm.direction = 'inbound'
        AND regexp_replace(COALESCE(wm.phone, ''), '[^0-9]', '', 'g') IN (${variantsSql})
        AND wm.created_at > (${input.eventIso}::timestamptz AT TIME ZONE 'UTC')
      LIMIT 1
    `)
    return extractRows<{ found: number }>(result).length > 0 ? 'sim' : 'nao'
  }

  // "Tem a tag?" olha o GRUPO DA PESSOA, o mesmo conceito do opt-out (src/lib/opt-out-tag.ts): leads da MESMA empresa com o mesmo telefone
  // (com e sem o 9, com ou sem máscara) ou o mesmo e-mail. A comparação é feita em JavaScript com foldOptOutTag dos dois lados
  // (sem acento, sem maiúscula, sem pontuação no fim), a mesma dobra do opt-out: nada de lower() do Postgres contra toLowerCase do JS.
  const procurada = foldOptOutTag(input.condicao.tag ?? '')
  if (!procurada) return 'nao'
  const variantes = input.phoneVariants.filter(variant => variant.length > 0)
  const porDigitos =
    variantes.length > 0
      ? sql`OR regexp_replace(COALESCE(l.phone, ''), '[^0-9]', '', 'g') IN (${sql.join(variantes.map(variant => sql`${variant}::text`), sql`, `)})`
      : sql``
  const result = await db.execute<{ tag: string | null }>(sql`
    SELECT lt.tag AS tag
    FROM recovery_leads t
    JOIN recovery_leads l
      ON l.company_id = t.company_id
     AND (
       l.id = t.id
       OR (t.phone IS NOT NULL AND t.phone <> '' AND l.phone = t.phone)
       ${porDigitos}
       OR (t.email IS NOT NULL AND t.email <> '' AND lower(l.email) = lower(t.email))
     )
    JOIN lead_tags lt ON lt.lead_id = l.id
    WHERE t.id = ${input.leadId}::int
      AND t.company_id = ${input.companyId}::int
    LIMIT 500
  `)
  return extractRows<{ tag: string | null }>(result).some(linha => foldOptOutTag(linha.tag ?? '') === procurada) ? 'sim' : 'nao'
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Avanço: decide o bloco atual e cria o seguinte, numa instrução só
// ---------------------------------------------------------------------------------------------------------------------------------

export type AdvanceMode =
  /** Pergunta decidida agora: o job está 'processing' e passa a 'checked' junto com a criação do seguinte. */
  | 'condicao'
  /** Mensagem já enviada (status sent ou sent_unconfirmed): só cria o seguinte. */
  | 'envio'
  /** Reconciliador: o job já está num estado final (sent, sent_unconfirmed ou checked); refaz o avanço que ficou pela metade. */
  | 'retomada'

export interface AdvanceInput {
  companyId: number
  enrollmentId: number
  ruleId: number
  leadId: number
  jobId: number
  /** Chave do bloco que acabou de ser decidido (é o step_key do snapshot). */
  nodeKey: string
  /** Saída que a pessoa segue: 'saida' (mensagem), 'sim' ou 'nao' (pergunta). */
  ramo: HandleId
  modo: AdvanceMode
  now: Date
}

export interface AdvanceResult {
  /** Jobs de bloco decididos nesta chamada (0 = outro processo já tinha decidido). */
  decididos: number
  /** Jobs seguintes criados (0 ou 1). */
  criados: number
  /** Inscrições fechadas por não haver mais nada pela frente. */
  encerradas: number
  /** Chave do bloco seguinte, ou null quando o caminho acabou. */
  proximo: string | null
}

const SEM_AVANCO: AdvanceResult = { decididos: 0, criados: 0, encerradas: 0, proximo: null }

type AdvanceContextRow = {
  flow_graph: unknown
  flow_schema_version: number | string
  status: string
  version: number | string
  trigger_event: string
  event_occurred_at: string | Date
}

export async function advanceGraphAfterDecision(input: AdvanceInput): Promise<AdvanceResult> {
  const nowIso = input.now.toISOString()

  // 1. Regra e inscrição (uma leitura só).
  const contextResult = await db.execute<AdvanceContextRow>(sql`
    SELECT r.flow_graph, r.flow_schema_version, r.status, r.version, e.trigger_event, e.event_occurred_at
    FROM automation_enrollments e
    JOIN automation_rules r ON r.id = e.rule_id AND r.company_id = e.company_id
    WHERE e.id = ${input.enrollmentId}::int
      AND e.company_id = ${input.companyId}::int
      AND e.rule_id = ${input.ruleId}::int
    LIMIT 1
  `)
  const contexto = extractRows<AdvanceContextRow>(contextResult)[0]
  if (!contexto) return SEM_AVANCO

  const grafo = Number(contexto.flow_schema_version) === 2 ? graphFromRule(contexto.flow_graph) : null
  let seguinte: NextStep = { tipo: 'fim' }
  if (grafo && contexto.status === 'ativa') seguinte = nextFrom(grafo, input.nodeKey, input.ramo)

  // 2. Conteúdo do bloco seguinte (linha de automation_steps com o mesmo step_key).
  let criar: {
    chave: string
    stepId: number
    agendadoParaIso: string
    snapshotJson: string
  } | null = null

  if (seguinte.tipo === 'no' && grafo) {
    const [linha] = await db
      .select()
      .from(automationSteps)
      .where(
        and(
          eq(automationSteps.ruleId, input.ruleId),
          eq(automationSteps.companyId, input.companyId),
          eq(automationSteps.stepKey, seguinte.chave),
        ),
      )
      .limit(1)

    if (linha) {
      // "Nada para trás": o atraso conta A PARTIR DA DECISÃO (agora), nunca do evento. O horário nunca fica no passado.
      const agendadoPara = new Date(input.now.getTime() + seguinte.esperaMinutos * MINUTE_MS)
      const eventoMs = new Date(contexto.event_occurred_at).getTime()
      const minutosDesdeEvento = Number.isFinite(eventoMs)
        ? Math.max(0, Math.min(43200, Math.round((agendadoPara.getTime() - eventoMs) / MINUTE_MS)))
        : 0
      const contagem = countKinds(grafo)
      const totalBlocos = Math.max(
        1,
        Math.min(12, contagem.mensagem + contagem.verificar_compra + contagem.condicao),
      )
      const snapshot = buildJobSnapshot({
        rule: {
          id: input.ruleId,
          version: Number(contexto.version),
          triggerEvent: contexto.trigger_event as AutomationTrigger,
        },
        step: {
          id: linha.id,
          stepKey: linha.stepKey,
          position: linha.position,
          delayMinutes: minutosDesdeEvento,
          messageType: linha.messageType,
          templateName: linha.templateName,
          templateLanguage: linha.templateLanguage,
          templateVariablesMap: linha.templateVariablesMap ?? {},
          templateSnapshot: linha.templateSnapshot ?? null,
          content: linha.content,
        },
        totalSteps: totalBlocos,
        eventOccurredAt: new Date(contexto.event_occurred_at),
        graph: true,
      })
      criar = {
        chave: seguinte.chave,
        stepId: linha.id,
        agendadoParaIso: agendadoPara.toISOString(),
        snapshotJson: JSON.stringify(snapshot),
      }
    } else {
      // O grafo aponta para um bloco sem linha em automation_steps (dado inconsistente): falha fechada, o caminho acaba aqui.
      seguinte = { tipo: 'fim' }
    }
  }

  const temSeguinte = criar !== null
  const chaveSeguinte = criar?.chave ?? ''
  const stepIdSeguinte = criar?.stepId ?? 0
  const agendadoIso = criar?.agendadoParaIso ?? nowIso
  const snapshotJson = criar?.snapshotJson ?? '{}'
  const prefixo = `${AUTOMATION_IDEMPOTENCY_PREFIX}${input.ruleId}:`

  // 3. UMA instrução: decide o bloco atual, cria o seguinte, fecha a inscrição se acabou.
  const result = await db.execute<{ decididos: number | string; criados: number | string; encerradas: number | string }>(sql`
    WITH dec AS (
      UPDATE message_jobs j
      SET automation_branch = ${input.ramo}::text,
          status = CASE WHEN ${input.modo}::text = 'condicao' THEN ${AUTOMATION_VERIFY_DONE_STATUS}::text ELSE j.status END,
          error = CASE WHEN ${input.modo}::text = 'condicao' THEN NULL ELSE j.error END,
          processing_started_at = CASE WHEN ${input.modo}::text = 'condicao' THEN NULL ELSE j.processing_started_at END
      WHERE j.id = ${input.jobId}::int
        AND j.automation_enrollment_id = ${input.enrollmentId}::int
        AND j.job_type = ${AUTOMATION_JOB_TYPE}::text
        AND (
          (${input.modo}::text = 'condicao' AND j.status = 'processing')
          OR (${input.modo}::text IN ('envio', 'retomada') AND j.status IN ('sent', 'sent_unconfirmed', ${AUTOMATION_VERIFY_DONE_STATUS}::text))
        )
      RETURNING j.id, j.automation_enrollment_id AS enrollment_id
    ),
    nxt AS (
      INSERT INTO message_jobs
        (lead_id, scheduled_for, status, check_before_send, job_type, idempotency_key, message_snapshot,
         automation_rule_id, automation_step_id, automation_enrollment_id, automation_node_key)
      SELECT
        ${input.leadId}::int,
        (${agendadoIso}::text)::timestamp,
        'pending',
        false,
        ${AUTOMATION_JOB_TYPE}::text,
        ${prefixo}::text || dec.enrollment_id::text || ':' || ${chaveSeguinte}::text,
        ${snapshotJson}::jsonb,
        ${input.ruleId}::int,
        ${stepIdSeguinte}::int,
        dec.enrollment_id,
        ${chaveSeguinte}::text
      FROM dec
      JOIN automation_enrollments e ON e.id = dec.enrollment_id AND e.company_id = ${input.companyId}::int AND e.status = 'ativa'
      JOIN automation_rules r ON r.id = e.rule_id AND r.company_id = e.company_id AND r.status = 'ativa'
      WHERE ${temSeguinte}::boolean
      ON CONFLICT (automation_enrollment_id, automation_node_key) WHERE automation_node_key IS NOT NULL DO NOTHING
      RETURNING id
    ),
    fin AS (
      UPDATE automation_enrollments en
      SET status = 'concluida',
          stopped_at = ${nowIso}::timestamptz
      WHERE en.id IN (SELECT enrollment_id FROM dec)
        AND en.company_id = ${input.companyId}::int
        AND en.status = 'ativa'
        AND NOT EXISTS (SELECT 1 FROM nxt)
        AND NOT EXISTS (
          SELECT 1
          FROM message_jobs p
          WHERE p.automation_enrollment_id = en.id
            AND p.status IN ('pending', 'processing')
            AND p.id <> ${input.jobId}::int
        )
      RETURNING en.id
    )
    SELECT
      (SELECT count(*) FROM dec)::int AS decididos,
      (SELECT count(*) FROM nxt)::int AS criados,
      (SELECT count(*) FROM fin)::int AS encerradas
  `)

  const linhaResultado = extractRows<{ decididos: number | string; criados: number | string; encerradas: number | string }>(result)[0]
  const decididos = Number(linhaResultado?.decididos ?? 0)
  const criados = Number(linhaResultado?.criados ?? 0)
  const encerradas = Number(linhaResultado?.encerradas ?? 0)
  return { decididos, criados, encerradas, proximo: criados > 0 ? chaveSeguinte : null }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Reconciliador (cron): conserta o que ficou pela metade e encerra inscrição sem futuro
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ReconcileResult {
  examinadas: number
  avancadas: number
  encerradas: number
}

export interface ReconcileInput {
  now?: Date
  env?: Record<string, string | undefined>
  limit?: number
  /** Fecha uma inscrição sem futuro (o cron passa finalizeEnrollmentIfDone, do enroll.ts; recebido por parâmetro para não criar ciclo de import). */
  finalize: (enrollmentId: number, now: Date, companyId: number) => Promise<unknown>
}

type StalledRow = {
  enrollment_id: number | string
  company_id: number | string
  rule_id: number | string
  lead_id: number | string
  slug: string | null
  job_id: number | string
  job_status: string | null
  node_key: string | null
  branch: string | null
}

/**
 * Procura inscrição ATIVA de regra v2 cujo ÚLTIMO job já terminou (enviado, verificado, falho ou cancelado) e que não tem nada pendente.
 * - último job enviado ou verificado: o processo morreu entre o envio e a criação do seguinte. Refaz o avanço (idempotente).
 * - último job falho ou cancelado: o caminho acabou ("mensagem que não saiu encerra o caminho"). Fecha a inscrição.
 * Com a variável de empresas vazia devolve zeros SEM consultar o banco.
 */
export async function reconcileGraphEnrollments(input: ReconcileInput): Promise<ReconcileResult> {
  const env = input.env ?? process.env
  const vazio: ReconcileResult = { examinadas: 0, avancadas: 0, encerradas: 0 }
  const ids = parseAutomationEngineCompanyIds(env[AUTOMATION_ENGINE_COMPANIES_ENV])
  if (!ids || ids.size === 0) return vazio

  const now = input.now ?? new Date()
  const limite = Math.max(1, Math.min(GRAPH_RECONCILE_BATCH, input.limit ?? GRAPH_RECONCILE_BATCH))
  const corteIso = new Date(now.getTime() - GRAPH_RECONCILE_GRACE_MINUTES * MINUTE_MS).toISOString()
  const empresas = sql.join(
    [...ids].slice(0, 50).map(id => sql`${id}::int`),
    sql`, `,
  )

  const result = await db.execute<StalledRow>(sql`
    SELECT
      e.id AS enrollment_id,
      e.company_id,
      e.rule_id,
      e.lead_id,
      c.slug,
      lj.id AS job_id,
      lj.status AS job_status,
      lj.automation_node_key AS node_key,
      lj.automation_branch AS branch
    FROM automation_enrollments e
    JOIN companies c ON c.id = e.company_id
    JOIN automation_rules r ON r.id = e.rule_id AND r.company_id = e.company_id AND r.flow_schema_version = 2
    JOIN LATERAL (
      SELECT j.id, j.status, j.automation_node_key, j.automation_branch, j.sent_at, j.scheduled_for
      FROM message_jobs j
      WHERE j.automation_enrollment_id = e.id
      ORDER BY j.id DESC
      LIMIT 1
    ) lj ON true
    WHERE e.company_id IN (${empresas})
      AND e.status = 'ativa'
      AND lj.status NOT IN ('pending', 'processing')
      AND COALESCE(lj.sent_at, lj.scheduled_for) < (${corteIso}::timestamptz AT TIME ZONE 'UTC')
    ORDER BY e.id
    LIMIT ${limite}::int
  `)

  const linhas = extractRows<StalledRow>(result)
  let avancadas = 0
  let encerradas = 0

  for (const linha of linhas) {
    const companyId = Number(linha.company_id)
    // Empresa fora da variável, ou isolada em código (AUTOMATION_EXCLUDED_COMPANY_SLUGS), nunca é mexida.
    if (!isAutomationEngineEnabledFor(companyId, linha.slug, env)) continue

    const decidido =
      linha.job_status === 'sent' || linha.job_status === 'sent_unconfirmed' || linha.job_status === AUTOMATION_VERIFY_DONE_STATUS
    const ramo: HandleId | null =
      linha.branch === 'sim' || linha.branch === 'nao' || linha.branch === 'saida'
        ? linha.branch
        : linha.job_status === AUTOMATION_VERIFY_DONE_STATUS
          ? null
          : 'saida'

    if (decidido && linha.node_key && ramo) {
      const avanco = await advanceGraphAfterDecision({
        companyId,
        enrollmentId: Number(linha.enrollment_id),
        ruleId: Number(linha.rule_id),
        leadId: Number(linha.lead_id),
        jobId: Number(linha.job_id),
        nodeKey: linha.node_key,
        ramo,
        modo: 'retomada',
        now,
      })
      if (avanco.criados > 0) avancadas += 1
      if (avanco.encerradas > 0) encerradas += 1
      continue
    }

    const situacao = await input.finalize(Number(linha.enrollment_id), now, companyId)
    if (situacao === 'concluida' || situacao === 'interrompida') encerradas += 1
  }

  return { examinadas: linhas.length, avancadas, encerradas }
}
