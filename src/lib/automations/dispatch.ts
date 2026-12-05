// Motor de avaliação e registro de envio pelo cron das Automações de venda (fatia 4).
// Mantido livre de travas exclusivas do Next e do cliente de transporte para ser testável fora do servidor web.
import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  DEFAULT_AVAILABILITY_SCHEDULE,
  isNativeAvailabilityCompany,
  normalizeAvailabilitySchedule,
  type AvailabilitySchedule,
} from '@/lib/agenda-schedule'
import { db } from '@/lib/db'
import {
  automationEnrollments,
  automationRules,
  checkoutProducts,
  messageJobs,
  metaMessageTemplates,
  recoveryLeads,
  sacAuditEvents,
  whatsappMessages,
} from '@/lib/db/schema'
import {
  hasAnyOpenRange,
  selectFollowupDispatchSchedule,
} from '@/lib/followup-dispatch-policy'
import { shouldSyncHermesAgenda } from '@/lib/hermes-control-panel'
import { markLeadContacted } from '@/lib/leads'
import { checkMetaWindowForJob } from '@/lib/message-jobs-policy'
import { renderMetaTemplate, renderMetaTemplateBody } from '@/lib/meta-template-utils'
import { isRecoveryTrigger, type AutomationTrigger } from './catalog'
import {
  AUTOMATION_STOP_SCOPE,
  AUTOMATION_CONDITION_STEP_TYPE,
  AUTOMATION_VERIFY_DONE_STATUS,
  AUTOMATION_VERIFY_STEP_TYPE,
  RECOVERY_TRIGGERS,
  STEP_ORDER_RETRY_MINUTES,
  type AutomationBlockCode,
  type AutomationStopReason,
} from './constants'
import { isAutomationEngineEnabledFor } from './engine-flag'
import {
  cancelEnrollmentsOnStop,
  finalizeEnrollmentIfDone,
  hasPhoneOptOut,
} from './enroll'
import { leadRowToTemplateLead } from './example-lead'
import { advanceGraphAfterDecision, evaluateGraphCondition } from './graph-engine'
import {
  AutomationJobSnapshotSchema,
  type AutomationJobSnapshot,
} from './job-snapshot'
import {
  buildSendSchedule,
  evaluateAutomationWindow,
  evaluateContactLimit,
  formatBlockError,
  getAutomationPhoneVariants,
} from './policy'
import { renderText, resolveTemplateParameters } from './render'
import { SendWindowSchema } from './schemas'

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
const MAX_MESSAGE_CONTENT_LENGTH = 4096

// Token sintático de variável (ex.: {boleto_url}, {produto.link_grupo}) — seguro para listar no motivo sem vazar valores.
const VARIABLE_TOKEN_REGEX = /^\{[a-z_]+(?:\.[a-z0-9_]+)?\}$/i

export type AutomationJobDecision =
  | {
      action: 'send'
      lead: typeof recoveryLeads.$inferSelect
      enrollmentId: number
      ruleId: number
      stepPosition?: number
      messageType: 'template' | 'text'
      message: {
        type: 'template' | 'text'
        content?: string
        templateName?: string
        templateLanguage?: string
        templateVariableValues?: string[]
        templateVariableNames?: string[]
      }
      historyContent: string
    }
  | { action: 'defer'; code: AutomationBlockCode; reason: string; retryAt: Date }
  | { action: 'cancel'; code: AutomationBlockCode; reason: string; stop?: AutomationStopReason }
  // Fatia 11: etapa "Verificar compra" conferida e a pessoa NÃO comprou. Nada é enviado; o job vira 'checked' e o fluxo segue.
  | { action: 'verified'; enrollmentId: number; ruleId: number; stepPosition?: number }
  // Fatia 12 (grafo): "Verificar compra" ou pergunta decidida. Nada é enviado; o job vira 'checked' e o avanço cria o bloco da saída escolhida.
  | {
      action: 'decided'
      enrollmentId: number
      ruleId: number
      leadId: number
      nodeKey: string
      ramo: 'sim' | 'nao'
    }

export interface EvaluateAutomationJobInput {
  job: typeof messageJobs.$inferSelect
  company: { id: number; slug: string }
  whatsappProvider: string | null
  availabilitySchedule: unknown
  availabilityScheduleManual: boolean | null
  nativeAvailabilitySchedule: unknown
  blockedDates: ReadonlySet<string>
  lastInboundAt: Date | null
  now: Date
  env?: Record<string, string | undefined>
  /** Injeção apenas para teste controlado; em produção prevalece AUTOMATION_STOP_SCOPE ('produto'). */
  stopScope?: 'produto' | 'telefone'
}

export interface ResolveCompanyDispatchScheduleInput {
  companySlug: string
  availabilitySchedule: unknown
  availabilityScheduleManual: boolean | null | undefined
  nativeAvailabilitySchedule: unknown
}

/**
 * Uniformiza o retorno de db.execute entre neon-http ({ rows }), PGlite ({ rows })
 * e postgres-js (array direto), no mesmo padrão de enroll.ts e pix-followup.ts.
 */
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
 * Converte valores de TIMESTAMP sem fuso (gravados como UTC em message_jobs) ou TIMESTAMPTZ
 * devolvidos por SQL cru (string no neon-http ou Date no PGlite) para Date em UTC explícito,
 * evitando deslocamento pelo fuso local do processo (risco R10).
 */
function parseUtcTimestamp(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null

  const normalized = trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T')
  const hasExplicitZone = /(?:[zZ]|[+-]\d{2}(?::?\d{2})?)$/.test(normalized)
  const date = new Date(hasExplicitZone ? normalized : `${normalized}Z`)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * Resume um erro para log sem expor a cláusula "params:" do Drizzle, que poderia carregar
 * telefone, nome, e-mail ou links do payload.
 */
export function safeErrorSummary(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause
    if (cause instanceof Error && cause.message) {
      return cause.message.split(/\bparams:/i)[0].trim().slice(0, 200)
    }
    return error.message.split(/\bparams:/i)[0].trim().slice(0, 200)
  }
  return String(error).split(/\bparams:/i)[0].trim().slice(0, 200)
}

/**
 * Espelha exatamente as linhas 684-692 do cron legado para resolver a grade semanal da empresa
 * (incluindo o override manual e as agendas nativas de Dr. Lucas e Gramado Plaza).
 */
export function resolveCompanyDispatchSchedule(
  input: ResolveCompanyDispatchScheduleInput,
): AvailabilitySchedule {
  const storedSchedule = normalizeAvailabilitySchedule(input.availabilitySchedule)
  const nativeSchedule = normalizeAvailabilitySchedule(input.nativeAvailabilitySchedule)
  const nativeCompany = isNativeAvailabilityCompany(input.companySlug)
  return (
    selectFollowupDispatchSchedule({
      storedSchedule,
      nativeSchedule,
      manualOverride: Boolean(input.availabilityScheduleManual),
      manualWriteThroughAvailable: !nativeCompany || shouldSyncHermesAgenda(input.companySlug),
    }) ?? DEFAULT_AVAILABILITY_SCHEDULE
  )
}

/**
 * Valida o message_snapshot imutável do job.
 *
 * Observação de contrato: AutomationJobSnapshotSchema (pedaço 1) recusa content composto só por
 * espaços via superRefine, mas o portão 15 (DSP-7) classifica texto só com espaços como 'texto_vazio'
 * (e não 'snapshot_invalido'). Quando a estrutura inteira é válida e a única pendência é um texto
 * em branco (string <= 4096), deixamos seguir para que os portões 3..14 rodem na ordem e o portão 15
 * cancele com 'texto_vazio'.
 */
function parseJobSnapshotForDispatch(raw: unknown): AutomationJobSnapshot | null {
  const strict = AutomationJobSnapshotSchema.safeParse(raw)
  if (strict.success) return strict.data

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (
    record.messageType === 'text' &&
    typeof record.content === 'string' &&
    record.content.trim().length === 0 &&
    record.content.length <= MAX_MESSAGE_CONTENT_LENGTH
  ) {
    const probe = AutomationJobSnapshotSchema.safeParse({ ...record, content: 'x' })
    if (probe.success) {
      return { ...probe.data, content: record.content }
    }
  }

  return null
}

function extractComponentsArray(source: unknown): unknown[] | null {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null
  const components = (source as { components?: unknown }).components
  return Array.isArray(components) ? components : null
}

function extractBodyFromComponents(components: unknown[] | null): string {
  if (!components) return ''
  for (const item of components) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (
      typeof record.type === 'string' &&
      record.type.toUpperCase() === 'BODY' &&
      typeof record.text === 'string' &&
      record.text.trim().length > 0
    ) {
      return record.text
    }
  }
  return ''
}

function extractTemplateBody(
  templateSnapshot: unknown,
  liveComponents: unknown[] | null,
): string {
  if (templateSnapshot && typeof templateSnapshot === 'object' && !Array.isArray(templateSnapshot)) {
    const record = templateSnapshot as Record<string, unknown>
    if (typeof record.body === 'string' && record.body.trim().length > 0) {
      return record.body
    }
    if (typeof record.bodyText === 'string' && record.bodyText.trim().length > 0) {
      return record.bodyText
    }
    const fromSnapshotComponents = extractBodyFromComponents(extractComponentsArray(record))
    if (fromSnapshotComponents) return fromSnapshotComponents
  }

  return extractBodyFromComponents(liveComponents)
}

function normalizeProductVariables(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') {
      result[key] = value
    }
  }
  return result
}

function describeMissingTemplateVariables(
  missingPlaceholders: readonly string[],
  variablesMap: Readonly<Record<string, string>>,
): string[] {
  const labels: string[] = []
  for (const placeholder of missingPlaceholders) {
    const match = /^\{\{([^}]+)\}\}$/.exec(placeholder)
    const mapKey = match?.[1]?.trim()
    const mappedRaw = mapKey
      ? (variablesMap[mapKey] ?? variablesMap[`variavel_${mapKey}`])
      : undefined
    const mappedTrimmed = typeof mappedRaw === 'string' ? mappedRaw.trim() : ''

    // Lista o token de origem somente se for nome sintático de variável ({boleto_url}, {produto.x}),
    // nunca um valor livre que pudesse vazar conteúdo sensível no erro.
    if (mappedTrimmed && VARIABLE_TOKEN_REGEX.test(mappedTrimmed)) {
      labels.push(`${placeholder} (${mappedTrimmed})`)
    } else {
      labels.push(placeholder)
    }
  }
  return labels
}

/**
 * Avalia um job do motor de Automações de venda aplicando os 16 portões de segurança
 * na ordem exata da seção E.2 (falha fechada).
 *
 * Não altera o banco, EXCETO via cancelEnrollmentsOnStop nos motivos de parada definitiva
 * (opt_out, pagou, reembolso, respondeu), fechando a inscrição e cancelando todos os jobs
 * pendentes dela antes de devolver a decisão.
 */
export async function evaluateAutomationJob(
  input: EvaluateAutomationJobInput,
): Promise<AutomationJobDecision> {
  const env = input.env ?? process.env

  // Portão 1: interruptor do motor (primeira linha — zero consultas quando desligado).
  if (!isAutomationEngineEnabledFor(input.company.id, input.company.slug, env)) {
    return {
      action: 'cancel',
      code: 'motor_desligado',
      reason: 'motor de automações desligado para esta empresa',
    }
  }

  // Portão 2: validação estrita do snapshot imutável gravado na inscrição.
  const snapshot = parseJobSnapshotForDispatch(input.job.messageSnapshot)
  if (!snapshot) {
    return {
      action: 'cancel',
      code: 'snapshot_invalido',
      reason: 'snapshot da etapa inválido ou incompleto',
    }
  }

  // Portão 3: vínculos entre job, inscrição, regra e empresa.
  const enrollmentId = input.job.automationEnrollmentId
  const ruleId = input.job.automationRuleId
  if (enrollmentId == null || ruleId == null) {
    return {
      action: 'cancel',
      code: 'inscricao_inexistente',
      reason: 'inscrição ou regra da automação não vinculada ao envio',
    }
  }

  const [enrollment] = await db
    .select()
    .from(automationEnrollments)
    .where(eq(automationEnrollments.id, enrollmentId))
    .limit(1)

  if (!enrollment) {
    return {
      action: 'cancel',
      code: 'inscricao_inexistente',
      reason: 'inscrição da automação não encontrada',
    }
  }

  if (enrollment.companyId !== input.company.id) {
    return {
      action: 'cancel',
      code: 'empresa_divergente',
      reason: 'inscrição pertence a outra empresa',
    }
  }

  if (enrollment.ruleId !== ruleId || snapshot.ruleId !== enrollment.ruleId) {
    return {
      action: 'cancel',
      code: 'inscricao_inexistente',
      reason: 'vínculo divergente entre envio, inscrição e regra',
    }
  }

  if (enrollment.status !== 'ativa') {
    const detail = enrollment.stopReason ?? enrollment.status
    return {
      action: 'cancel',
      code: 'inscricao_encerrada',
      reason: `inscrição encerrada (${detail})`,
    }
  }

  // Portão 4: releitura da regra — precisa continuar 'ativa' e ter activated_at preenchido (S15).
  const [rule] = await db
    .select()
    .from(automationRules)
    .where(
      and(
        eq(automationRules.id, enrollment.ruleId),
        eq(automationRules.companyId, input.company.id),
      ),
    )
    .limit(1)

  if (!rule || rule.status !== 'ativa' || !rule.activatedAt) {
    return {
      action: 'cancel',
      code: 'regra_inativa',
      reason: !rule
        ? 'regra não encontrada nesta empresa'
        : rule.status !== 'ativa'
          ? `regra não está ativa (status: ${rule.status})`
          : 'regra ativa sem data de ativação',
    }
  }

  // Fatia 11 ("não existe automação para trás"): se a regra foi ativada ou retomada DEPOIS do evento desta inscrição, a inscrição é do
  // passado e nunca envia. Mesma releitura da regra, nenhuma consulta nova.
  if (enrollment.eventOccurredAt.getTime() < rule.activatedAt.getTime()) {
    return {
      action: 'cancel',
      code: 'regra_inativa',
      reason: 'o evento é anterior à ativação desta automação',
    }
  }

  // Portão 5: releitura do lead na mesma empresa.
  if (input.job.leadId == null) {
    return {
      action: 'cancel',
      code: 'lead_inexistente',
      reason: 'lead não vinculado ao envio',
    }
  }

  const [lead] = await db
    .select()
    .from(recoveryLeads)
    .where(
      and(
        eq(recoveryLeads.id, input.job.leadId),
        eq(recoveryLeads.companyId, input.company.id),
      ),
    )
    .limit(1)

  if (!lead) {
    return {
      action: 'cancel',
      code: 'lead_inexistente',
      reason: 'lead não encontrado nesta empresa',
    }
  }

  // Portão 6: opt-out do telefone em toda a empresa (nas duas grafias com e sem o 9).
  const optedOut =
    (await hasPhoneOptOut(input.company.id, enrollment.phone)) ||
    (lead.phone !== enrollment.phone && (await hasPhoneOptOut(input.company.id, lead.phone)))

  if (optedOut) {
    await cancelEnrollmentsOnStop({
      companyId: input.company.id,
      companySlug: input.company.slug,
      reason: 'opt_out',
      match: { kind: 'inscricao', enrollmentId: enrollment.id },
      now: input.now,
    })
    return {
      action: 'cancel',
      code: 'opt_out',
      reason: 'a pessoa pediu para não receber mensagens',
      stop: 'opt_out',
    }
  }

  const phoneVariants = getAutomationPhoneVariants(enrollment.phone)
  const eventOccurredAtDate = parseUtcTimestamp(enrollment.eventOccurredAt)
  const eventOccurredAtIso = (eventOccurredAtDate ?? input.now).toISOString()

  // Portão 7: pagamento. Dois caminhos, nenhum escondido (fatia 11, "eu não quero nada travado"):
  //  (a) etapa "Verificar compra" (snapshot.messageType = 'verify'): confere SEMPRE, sem depender de chave nenhuma;
  //  (b) opção visível "Parar quando a pessoa pagar" (stop_on.pagamento): só se o dono deixou ligada.
  // As duas só valem em gatilho de lembrete de pagamento (em compra_aprovada a verificação passa direto: não há o que conferir).
  const triggerEvent = enrollment.triggerEvent as AutomationTrigger
  const isVerifyStep = snapshot.messageType === AUTOMATION_VERIFY_STEP_TYPE
  if ((isVerifyStep || Boolean(rule.stopOn?.pagamento)) && isRecoveryTrigger(triggerEvent)) {
    const tx = enrollment.transactionId?.trim() || null
    const stopScope = input.stopScope ?? AUTOMATION_STOP_SCOPE
    const paidConditions = []

    if (tx) {
      paidConditions.push(sql`rl.transaction_id = ${tx}`)
    }

    if (phoneVariants.length > 0) {
      const variantsSql = sql.join(
        phoneVariants.map(variant => sql`${variant}`),
        sql`, `,
      )
      if (stopScope === 'produto') {
        paidConditions.push(sql`(
          rl.platform = ${enrollment.platform}
          AND regexp_replace(COALESCE(rl.phone, ''), '[^0-9]', '', 'g') IN (${variantsSql})
          AND rl.product_id IS NOT DISTINCT FROM ${enrollment.productExternalId ?? null}::text
          AND rl.created_at > (${eventOccurredAtIso}::timestamptz AT TIME ZONE 'UTC')
        )`)
      } else {
        paidConditions.push(sql`(
          rl.platform = ${enrollment.platform}
          AND regexp_replace(COALESCE(rl.phone, ''), '[^0-9]', '', 'g') IN (${variantsSql})
          AND rl.created_at > (${eventOccurredAtIso}::timestamptz AT TIME ZONE 'UTC')
        )`)
      }
    }

    if (paidConditions.length > 0) {
      const combinedPaid =
        paidConditions.length === 1
          ? paidConditions[0]
          : sql`(${sql.join(paidConditions, sql` OR `)})`

      const paidResult = await db.execute<{ found: number }>(sql`
        SELECT 1 AS found
        FROM recovery_leads rl
        WHERE rl.company_id = ${input.company.id}
          AND rl.event_type = 'compra_aprovada'
          AND ${combinedPaid}
        LIMIT 1
      `)

      if (extractRows<{ found: number }>(paidResult).length > 0) {
        // Fatia 12: em fluxo em grafo a resposta SIM de "Verificar compra" segue a saída "Sim" (que pode levar a outro bloco ou acabar).
        // Nada é cancelado aqui. A opção visível "Parar quando a pessoa pagar" (stop_on.pagamento) continua valendo como sempre
        // para os blocos de mensagem.
        if (snapshot.graph === true && isVerifyStep) {
          return {
            action: 'decided',
            enrollmentId: enrollment.id,
            ruleId: rule.id,
            leadId: lead.id,
            nodeKey: snapshot.stepKey,
            ramo: 'sim',
          }
        }
        await cancelEnrollmentsOnStop({
          companyId: input.company.id,
          companySlug: input.company.slug,
          reason: 'pagou',
          match: { kind: 'inscricao', enrollmentId: enrollment.id },
          now: input.now,
        })
        return {
          action: 'cancel',
          code: 'pagou',
          reason: 'a pessoa já pagou',
          stop: 'pagou',
        }
      }
    }
  }

  // Portão 8: reembolso ou disputa (stop_on.reembolso = true; vale para qualquer gatilho).
  if (Boolean(rule.stopOn?.reembolso)) {
    const tx = enrollment.transactionId?.trim() || null
    if (tx) {
      const refundResult = await db.execute<{ found: number }>(sql`
        SELECT 1 AS found
        FROM recovery_leads rl
        WHERE rl.company_id = ${input.company.id}
          AND rl.event_type = 'disputa'
          AND rl.transaction_id = ${tx}
        LIMIT 1
      `)

      if (extractRows<{ found: number }>(refundResult).length > 0) {
        await cancelEnrollmentsOnStop({
          companyId: input.company.id,
          companySlug: input.company.slug,
          reason: 'reembolso',
          match: { kind: 'inscricao', enrollmentId: enrollment.id },
          now: input.now,
        })
        return {
          action: 'cancel',
          code: 'reembolso',
          reason: 'houve reembolso ou disputa',
          stop: 'reembolso',
        }
      }
    }
  }

  // Portão 9: resposta inbound do contato depois do evento (stop_on.resposta = true).
  if (Boolean(rule.stopOn?.resposta) && phoneVariants.length > 0) {
    const variantsSql = sql.join(
      phoneVariants.map(variant => sql`${variant}`),
      sql`, `,
    )
    const replyResult = await db.execute<{ found: number }>(sql`
      SELECT 1 AS found
      FROM whatsapp_messages wm
      WHERE wm.company_id = ${input.company.id}
        AND wm.direction = 'inbound'
        AND regexp_replace(COALESCE(wm.phone, ''), '[^0-9]', '', 'g') IN (${variantsSql})
        AND wm.created_at > (${eventOccurredAtIso}::timestamptz AT TIME ZONE 'UTC')
      LIMIT 1
    `)

    if (extractRows<{ found: number }>(replyResult).length > 0) {
      await cancelEnrollmentsOnStop({
        companyId: input.company.id,
        companySlug: input.company.slug,
        reason: 'respondeu',
        match: { kind: 'inscricao', enrollmentId: enrollment.id },
        now: input.now,
      })
      return {
        action: 'cancel',
        code: 'respondeu',
        reason: 'a pessoa respondeu',
        stop: 'respondeu',
      }
    }
  }

  // Portões 10 e 11: ordem dos passos e espaçamento mínimo de 5 min em relação a passos anteriores.
  // position é a posição no editor (pode ser 3 com a 2 desligada); comparamos sempre position menor.
  const siblingsResult = snapshot.graph === true ? [] : await db.execute<{
    id: number
    status: string | null
    step_position: number | null
    sent_at_utc: string | null
    message_type: string | null
  }>(sql`
    SELECT
      j.id,
      j.status,
      j.message_snapshot ->> 'messageType' AS message_type,
      CASE
        WHEN (j.message_snapshot ->> 'position') ~ '^[0-9]+$'
        THEN (j.message_snapshot ->> 'position')::int
        ELSE NULL
      END AS step_position,
      to_char(j.sent_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sent_at_utc
    FROM message_jobs j
    JOIN automation_enrollments e ON e.id = j.automation_enrollment_id
    WHERE e.company_id = ${input.company.id}
      AND j.automation_enrollment_id = ${enrollment.id}
      AND j.id <> ${input.job.id}
  `)

  const earlierSiblings = extractRows<{
    id: number
    status: string | null
    step_position: number | null
    sent_at_utc: string | null
    message_type: string | null
  }>(siblingsResult).filter(
    row => row.step_position !== null && Number(row.step_position) < snapshot.position,
  )

  // Portão 10: algum passo anterior ainda pendente ou em processamento -> adia. É só ORDEM: o passo seguinte nunca sai antes do anterior.
  // Fatia 11: o antigo portão 11 (esperar 5 minutos depois do passo anterior) foi REMOVIDO. Não existe espera escondida entre mensagens.
  // Verificação anterior que FALHOU (erro de banco, por exemplo): ninguém sabe se a pessoa pagou. A mensagem seguinte NÃO sai
  // (sairia cobrança para quem já comprou). Cancela com código próprio; o dono vê o motivo no histórico.
  // Vale para qualquer estado final da verificação que NÃO seja 'checked' (failed, cancelled...): só 'checked' libera a mensagem.
  // Em compra_aprovada a verificação passa direto (não há o que conferir), então ali não bloqueia.
  if (
    isRecoveryTrigger(triggerEvent) &&
    earlierSiblings.some(
      row =>
        row.message_type === AUTOMATION_VERIFY_STEP_TYPE &&
        row.status !== AUTOMATION_VERIFY_DONE_STATUS &&
        row.status !== 'pending' &&
        row.status !== 'processing',
    )
  ) {
    return {
      action: 'cancel',
      code: 'verificacao_falhou',
      reason: 'não deu para conferir se a pessoa comprou, então a mensagem não saiu',
    }
  }

  const hasPendingEarlier = earlierSiblings.some(
    row => row.status === 'pending' || row.status === 'processing',
  )
  if (hasPendingEarlier) {
    return {
      action: 'defer',
      code: 'aguardando_passo_anterior',
      reason: 'aguardando envio do passo anterior da automação',
      retryAt: new Date(input.now.getTime() + STEP_ORDER_RETRY_MINUTES * MINUTE_MS),
    }
  }

  // Portão 12: horário de envio. Vale SÓ a janela própria da automação (send_window).
  // Sem janela, sem restrição: sai na hora prevista, de dia ou de noite (decisão do dono, 05/12/2026).
  // Janela inválida ou sem nenhum dia aberto NUNCA adia para sempre: cancela (risco R2).
  let parsedSendWindow = null
  if (rule.sendWindow !== null && rule.sendWindow !== undefined) {
    const validatedWindow = SendWindowSchema.safeParse(rule.sendWindow)
    if (!validatedWindow.success) {
      return {
        action: 'cancel',
        code: 'fora_da_janela',
        reason: 'janela de envio da regra é inválida',
      }
    }
    parsedSendWindow = validatedWindow.data
  }

  const effectiveSchedule = buildSendSchedule({ sendWindow: parsedSendWindow })
  if (effectiveSchedule !== null) {
    if (!hasAnyOpenRange(effectiveSchedule)) {
      return {
        action: 'cancel',
        code: 'fora_da_janela',
        reason: 'janela de envio sem nenhuma faixa válida dentro do horário permitido',
      }
    }

    const windowDecision = evaluateAutomationWindow({
      schedule: effectiveSchedule,
      now: input.now,
    })
    if (!windowDecision.allowed) {
      return {
        action: 'defer',
        code: 'fora_da_janela',
        reason: windowDecision.reason,
        retryAt: windowDecision.retryAt,
      }
    }
  }

  // Fatia 12 (grafo): chegar aqui significa que nenhuma parada vale e a janela da automação está aberta.
  //  - "Verificar compra": a pessoa NÃO comprou (portão 7), segue a saída "Não".
  //  - Pergunta ("respondeu depois do evento?" e "tem a tag?"): uma consulta decide Sim ou Não.
  // Nada é enviado nem conta no limite por contato. O avanço (graph-engine.ts) cria o bloco da saída escolhida na mesma instrução SQL.
  if (
    snapshot.graph === true &&
    (snapshot.messageType === AUTOMATION_VERIFY_STEP_TYPE || snapshot.messageType === AUTOMATION_CONDITION_STEP_TYPE)
  ) {
    const ramo: 'sim' | 'nao' =
      snapshot.messageType === AUTOMATION_VERIFY_STEP_TYPE || !snapshot.condition
        ? 'nao'
        : await evaluateGraphCondition({
            companyId: input.company.id,
            leadId: lead.id,
            condicao: snapshot.condition,
            phoneVariants,
            eventIso: eventOccurredAtIso,
          })
    return {
      action: 'decided',
      enrollmentId: enrollment.id,
      ruleId: rule.id,
      leadId: lead.id,
      nodeKey: snapshot.stepKey,
      ramo,
    }
  }

  // Etapa "Verificar compra" (fatia 11): chegar aqui significa que a pessoa NÃO comprou (portão 7), nenhuma parada vale e a janela da
  // automação está aberta. Não manda nada, não conta no limite por contato: o job vira 'checked' e o fluxo segue para o passo seguinte.
  if (snapshot.messageType === AUTOMATION_VERIFY_STEP_TYPE) {
    return {
      action: 'verified',
      enrollmentId: enrollment.id,
      ruleId: rule.id,
      stepPosition: snapshot.position,
    }
  }

  // Portão 13: limite de envios do próprio motor por telefone nas últimas 24h (S6).
  // Fatia 10: vale SÓ para gatilhos de recuperação (boleto, Pix, carrinho, cartão recusado, compra cancelada) e conta
  // SÓ envios anteriores de recuperação. Compra aprovada não conta e não é barrada: sai na hora.
  // sent_at é TIMESTAMP sem fuso gravado em UTC: convertemos explicitamente para UTC (risco R10).
  if (isRecoveryTrigger(triggerEvent) && phoneVariants.length > 0) {
    const recoveryTriggersSql = sql.join(
      RECOVERY_TRIGGERS.map(trigger => sql`${trigger}::text`),
      sql`, `,
    )
    const variantsSql = sql.join(
      phoneVariants.map(variant => sql`${variant}`),
      sql`, `,
    )
    const cutoff24hIso = new Date(input.now.getTime() - DAY_MS).toISOString()

    const recentSentResult = await db.execute<{ sent_at_utc: string | null }>(sql`
      SELECT to_char(j.sent_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sent_at_utc
      FROM message_jobs j
      JOIN automation_enrollments e ON e.id = j.automation_enrollment_id
      WHERE e.company_id = ${input.company.id}
        AND e.phone IN (${variantsSql})
        AND e.trigger_event IN (${recoveryTriggersSql})
        AND j.status IN ('sent', 'sent_unconfirmed')
        AND j.sent_at IS NOT NULL
        AND j.sent_at > (${cutoff24hIso}::timestamptz AT TIME ZONE 'UTC')
      ORDER BY j.sent_at DESC
      LIMIT 10
    `)

    const sentAtDesc: Date[] = []
    for (const row of extractRows<{ sent_at_utc: string | null }>(recentSentResult)) {
      const parsed = parseUtcTimestamp(row.sent_at_utc)
      if (parsed) sentAtDesc.push(parsed)
    }

    const limitDecision = evaluateContactLimit({
      sentAtDesc,
      max: rule.maxPerContact24h,
      now: input.now,
    })
    if (!limitDecision.allowed) {
      return {
        action: 'defer',
        code: 'limite_24h',
        reason: 'limite de mensagens por contato em 24 horas atingido',
        retryAt: limitDecision.retryAt,
      }
    }
  }

  // Portão 14: compatibilidade com provedor, aprovação live do modelo Meta e janela de 24h da Meta.
  const provider =
    input.whatsappProvider === null || input.whatsappProvider === undefined
      ? 'meta'
      : input.whatsappProvider.trim().toLowerCase()

  if (provider !== 'meta' && provider !== 'uazapi') {
    return {
      action: 'cancel',
      code: 'provedor_desconhecido',
      reason: 'provedor de WhatsApp desconhecido',
    }
  }

  if (provider === 'uazapi' && snapshot.messageType === 'template') {
    return {
      action: 'cancel',
      code: 'provedor_sem_modelo',
      reason: 'provedor UazAPI não suporta modelos aprovados da Meta',
    }
  }

  let liveTemplate:
    | {
        name: string
        language: string
        status: string
        components: unknown[]
      }
    | undefined

  if (provider === 'meta') {
    if (snapshot.messageType === 'template') {
      const templateName = snapshot.templateName?.trim() ?? ''
      const templateLanguage = snapshot.templateLanguage?.trim() ?? ''
      if (!templateName || !templateLanguage) {
        return {
          action: 'cancel',
          code: 'modelo_nao_aprovado',
          reason: 'modelo sem nome ou idioma definidos',
        }
      }

      const [foundTemplate] = await db
        .select({
          name: metaMessageTemplates.name,
          language: metaMessageTemplates.language,
          status: metaMessageTemplates.status,
          components: metaMessageTemplates.components,
        })
        .from(metaMessageTemplates)
        .where(
          and(
            eq(metaMessageTemplates.companyId, input.company.id),
            eq(metaMessageTemplates.name, templateName),
            eq(metaMessageTemplates.language, templateLanguage),
          ),
        )
        .limit(1)

      if (!foundTemplate || foundTemplate.status.trim().toUpperCase() !== 'APPROVED') {
        return {
          action: 'cancel',
          code: 'modelo_nao_aprovado',
          reason: 'modelo não está aprovado na Meta',
        }
      }
      liveTemplate = foundTemplate
    } else {
      // checkMetaWindowForJob delega a getMetaWindowInfo, que compara contra Date.now().
      // Ajustamos o instante relativo a input.now para que avaliações com relógio injetado
      // respeitem exatamente as 24h a partir de input.now sem alterar o código legado.
      const effectiveLastInboundAt =
        input.lastInboundAt && !Number.isNaN(input.lastInboundAt.getTime())
          ? new Date(Date.now() - (input.now.getTime() - input.lastInboundAt.getTime()))
          : null

      const metaWindow = checkMetaWindowForJob({
        messageType: 'text',
        lastInboundAt: effectiveLastInboundAt,
      })
      if (!metaWindow.allowed) {
        return {
          action: 'cancel',
          code: 'janela_24h_meta',
          reason: metaWindow.error,
        }
      }
    }
  }

  // Portão 15: renderização única (mesma função da prévia) com variáveis de produto lidas agora.
  const templateLead = leadRowToTemplateLead(lead)
  const productExternalId = lead.productId?.trim() || null
  let produtoVars: Record<string, string> = {}

  if (productExternalId) {
    const [productRow] = await db
      .select({ variables: checkoutProducts.variables })
      .from(checkoutProducts)
      .where(
        and(
          eq(checkoutProducts.companyId, input.company.id),
          eq(checkoutProducts.platform, enrollment.platform),
          eq(checkoutProducts.externalId, productExternalId),
        ),
      )
      .limit(1)
    produtoVars = normalizeProductVariables(productRow?.variables)
  }

  // Portão 16: montagem da mensagem e do historyContent final.
  if (snapshot.messageType === 'text') {
    const rendered = renderText(snapshot.content ?? '', templateLead, produtoVars)
    if (rendered.faltando.length > 0 || rendered.desconhecidas.length > 0) {
      const missingNames = [...new Set([...rendered.faltando, ...rendered.desconhecidas])]
      return {
        action: 'cancel',
        code: 'variavel_sem_valor',
        reason: `variável sem valor ou desconhecida: ${missingNames.join(', ')}`,
      }
    }

    const finalContent = rendered.texto
    if (!finalContent.trim() || finalContent.length > MAX_MESSAGE_CONTENT_LENGTH) {
      return {
        action: 'cancel',
        code: 'texto_vazio',
        reason: 'mensagem de texto vazia ou acima do limite de 4096 caracteres',
      }
    }

    return {
      action: 'send',
      lead,
      enrollmentId: enrollment.id,
      ruleId: rule.id,
      stepPosition: snapshot.position,
      messageType: 'text',
      message: {
        type: 'text',
        content: finalContent,
      },
      historyContent: finalContent,
    }
  }

  const templateName = snapshot.templateName!.trim()
  const templateLanguage = snapshot.templateLanguage!.trim()
  const snapshotComponents = extractComponentsArray(snapshot.templateSnapshot)
  const liveComponents = Array.isArray(liveTemplate?.components) ? liveTemplate.components : null
  const templateBody = extractTemplateBody(snapshot.templateSnapshot, liveComponents)

  if (!templateBody.trim()) {
    return {
      action: 'cancel',
      code: 'texto_vazio',
      reason: 'modelo sem corpo de texto disponível',
    }
  }

  const params = resolveTemplateParameters(
    templateBody,
    snapshot.templateVariablesMap,
    templateLead,
    produtoVars,
  )

  if (params.faltando.length > 0) {
    const missingNames = describeMissingTemplateVariables(
      params.faltando,
      snapshot.templateVariablesMap,
    )
    return {
      action: 'cancel',
      code: 'variavel_sem_valor',
      reason: `variável do modelo sem valor: ${missingNames.join(', ')}`,
    }
  }

  const templateVariableNames = params.nomes
    ? params.nomes.filter((name): name is string => typeof name === 'string')
    : undefined

  let renderedHistory = renderMetaTemplate(
    snapshotComponents,
    params.valores,
    templateVariableNames,
  )
  if (!renderedHistory.complete && liveComponents) {
    renderedHistory = renderMetaTemplate(
      liveComponents,
      params.valores,
      templateVariableNames,
    )
  }

  const historyContent = renderedHistory.complete
    ? renderedHistory.content
    : renderMetaTemplateBody(templateBody, params.valores, templateVariableNames)

  if (!historyContent.trim() || historyContent.length > MAX_MESSAGE_CONTENT_LENGTH) {
    return {
      action: 'cancel',
      code: 'texto_vazio',
      reason: 'conteúdo final do modelo vazio ou acima do limite de 4096 caracteres',
    }
  }

  return {
    action: 'send',
    lead,
    enrollmentId: enrollment.id,
    ruleId: rule.id,
    stepPosition: snapshot.position,
    messageType: 'template',
    message: {
      type: 'template',
      templateName,
      templateLanguage,
      templateVariableValues: params.valores,
      templateVariableNames,
    },
    historyContent,
  }
}

/**
 * Usada pelo cron: qualquer exceção do motor vira erro SEM parâmetros do SQL (telefone, texto e
 * transação nunca vão para message_jobs.error nem para o log), antes de chegar ao catch geral.
 */
export function raiseSafeAutomationError(error: unknown): never {
  throw new Error(safeErrorSummary(error))
}

/**
 * Aplica no banco uma decisão de adiamento ou cancelamento, sempre tirando o job de 'processing'
 * para nunca cair no timeout de lease de 5 min do cron.
 */
export async function applyAutomationDecision(
  job: {
    id: number
    leadId?: number | null
    automationEnrollmentId: number | null
    automationRuleId?: number | null
  },
  decision: Exclude<AutomationJobDecision, { action: 'send' }>,
  now: Date,
  // Empresa do laço do cron: o fechamento da inscrição só vale dentro dela (nunca cruza empresas).
  companyId: number,
): Promise<void> {
  // Fatia 12 (grafo): pergunta decidida. UMA instrução SQL marca o job como 'checked' (só se ainda 'processing'), cria o bloco da saída
  // escolhida e, se o caminho acabou, fecha a inscrição. Um cancelamento concorrente (por exemplo "pagou" vindo do webhook) vence.
  if (decision.action === 'decided') {
    await advanceGraphAfterDecision({
      companyId,
      enrollmentId: decision.enrollmentId,
      ruleId: decision.ruleId,
      leadId: decision.leadId,
      jobId: job.id,
      nodeKey: decision.nodeKey,
      ramo: decision.ramo,
      modo: 'condicao',
      now,
    })
    return
  }

  // Fatia 11: verificação concluída sem compra. Não é envio nem cancelamento: status próprio 'checked'. O UPDATE só vale se o job
  // ainda está em 'processing' (um cancelamento concorrente, por exemplo "pagou" vindo do webhook, vence).
  if (decision.action === 'verified') {
    await db
      .update(messageJobs)
      .set({ status: AUTOMATION_VERIFY_DONE_STATUS, error: null, processingStartedAt: null })
      .where(and(eq(messageJobs.id, job.id), eq(messageJobs.status, 'processing')))
    if (job.automationEnrollmentId != null) {
      await finalizeEnrollmentIfDone(job.automationEnrollmentId, now, companyId)
    }
    return
  }

  const formattedError = formatBlockError(decision.code, decision.reason)

  if (decision.action === 'defer') {
    await db
      .update(messageJobs)
      .set({
        status: 'pending',
        scheduledFor: decision.retryAt,
        error: formattedError,
        processingStartedAt: null,
      })
      .where(and(eq(messageJobs.id, job.id), eq(messageJobs.status, 'processing')))
    return
  }

  await db
    .update(messageJobs)
    .set({
      status: 'cancelled',
      error: formattedError,
      processingStartedAt: null,
    })
    .where(
      and(
        eq(messageJobs.id, job.id),
        inArray(messageJobs.status, ['processing', 'pending']),
      ),
    )

  // motor_desligado cancela o job sem fechar a inscrição (E.2 portão 1).
  // empresa_divergente também não fecha: o job aponta para inscrição de outra empresa.
  if (job.automationEnrollmentId != null && decision.code !== 'motor_desligado' && decision.code !== 'empresa_divergente') {
    await finalizeEnrollmentIfDone(job.automationEnrollmentId, now, companyId)
  }

  // Auditoria sem PII (apenas código e ids). Falha na auditoria não pode reverter o cancelamento.
  try {
    let auditCompanyId: number | null = null
    if (job.leadId != null) {
      const [leadRow] = await db
        .select({ companyId: recoveryLeads.companyId })
        .from(recoveryLeads)
        .where(eq(recoveryLeads.id, job.leadId))
        .limit(1)
      auditCompanyId = leadRow?.companyId ?? null
    }
    if (auditCompanyId == null && job.automationEnrollmentId != null) {
      const [enrRow] = await db
        .select({ companyId: automationEnrollments.companyId })
        .from(automationEnrollments)
        .where(eq(automationEnrollments.id, job.automationEnrollmentId))
        .limit(1)
      auditCompanyId = enrRow?.companyId ?? null
    }

    if (auditCompanyId != null) {
      await db.insert(sacAuditEvents).values({
        companyId: auditCompanyId,
        leadId: job.leadId ?? null,
        type: 'automation_job_blocked',
        actorType: 'system',
        actorId: 'automation_engine',
        actorName: 'Motor de Automações',
        referenceType: 'message_job',
        referenceId: String(job.id),
        payload: {
          code: decision.code,
          jobId: job.id,
          ...(job.automationRuleId != null ? { ruleId: job.automationRuleId } : {}),
          ...(job.automationEnrollmentId != null
            ? { enrollmentId: job.automationEnrollmentId }
            : {}),
          ...(decision.stop ? { stop: decision.stop } : {}),
        },
      })
    }
  } catch (error) {
    console.error('[automations] falha ao auditar bloqueio de envio', {
      jobId: job.id,
      code: decision.code,
      error: safeErrorSummary(error),
    })
  }
}

/**
 * Registra os efeitos pós-envio de um job do motor aceito pelo provedor:
 * (1) histórico em whatsapp_messages (também para texto livre, S11),
 * (2) atualização de recovery_leads + markLeadContacted,
 * (3) finalização da inscrição se era o último job,
 * (4) auditoria 'automation_job_sent' sem PII.
 *
 * Qualquer erro aqui propaga propositalmente para o catch do cron marcar 'sent_unconfirmed'.
 */
export async function recordAutomationSent(args: {
  job: {
    id: number
    leadId: number | null
    automationEnrollmentId: number | null
    messageSnapshot?: unknown
  }
  decision: Extract<AutomationJobDecision, { action: 'send' }>
  outcome: { status: 'sent' | 'sent_unconfirmed'; externalWamid: string | null; sentAt: Date }
}): Promise<void> {
  const { job, decision, outcome } = args

  // 1. Grava o histórico da mensagem enviada (texto e modelo).
  await db.insert(whatsappMessages).values({
    companyId: decision.lead.companyId,
    leadId: decision.lead.id,
    phone: decision.lead.phone,
    channel: 'whatsapp',
    direction: 'outbound',
    content: decision.historyContent,
    messageType: decision.messageType,
    sentBy: 'system',
    externalId: outcome.externalWamid,
    sendState: 'accepted',
    createdAt: outcome.sentAt,
  })

  // 2. Atualiza status do lead e marca a primeira abordagem real (igual ao legado).
  await db
    .update(recoveryLeads)
    .set({
      status: 'in_progress',
      updatedAt: outcome.sentAt,
      lastActionAt: outcome.sentAt,
    })
    .where(
      and(
        eq(recoveryLeads.id, decision.lead.id),
        eq(recoveryLeads.companyId, decision.lead.companyId),
      ),
    )
  await markLeadContacted(decision.lead.id, outcome.sentAt)

  // 3. Fila: fecha a inscrição como 'concluida' quando não restam jobs pendentes/em processamento.
  //    Grafo (fatia 12): o próximo bloco só nasce agora. O avanço cria o seguinte (com a espera contada a partir do envio) ou fecha a
  //    inscrição se o caminho acabou. Se este passo falhar depois do envio, o job já está 'sent' e o reconciliador do cron refaz o avanço.
  const enrollmentId = job.automationEnrollmentId ?? decision.enrollmentId
  const graphSnapshot = job.messageSnapshot !== undefined ? parseJobSnapshotForDispatch(job.messageSnapshot) : null
  if (enrollmentId != null) {
    if (graphSnapshot?.graph === true) {
      await advanceGraphAfterDecision({
        companyId: decision.lead.companyId,
        enrollmentId,
        ruleId: decision.ruleId,
        leadId: decision.lead.id,
        jobId: job.id,
        nodeKey: graphSnapshot.stepKey,
        ramo: 'saida',
        modo: 'envio',
        now: outcome.sentAt,
      })
    } else {
      await finalizeEnrollmentIfDone(enrollmentId, outcome.sentAt, decision.lead.companyId)
    }
  }

  // 4. Auditoria sem PII (apenas ids, posição da etapa e tipo de mensagem).
  let stepPosition: number | null = decision.stepPosition ?? null
  if (stepPosition === null && job.messageSnapshot !== undefined) {
    const parsed = parseJobSnapshotForDispatch(job.messageSnapshot)
    stepPosition = parsed?.position ?? null
  }

  await db.insert(sacAuditEvents).values({
    companyId: decision.lead.companyId,
    leadId: decision.lead.id,
    type: 'automation_job_sent',
    actorType: 'system',
    actorId: 'automation_engine',
    actorName: 'Motor de Automações',
    referenceType: 'message_job',
    referenceId: String(job.id),
    payload: {
      jobId: job.id,
      ruleId: decision.ruleId,
      enrollmentId: decision.enrollmentId,
      position: stepPosition,
      messageType: decision.messageType,
      status: outcome.status,
    },
  })
}
