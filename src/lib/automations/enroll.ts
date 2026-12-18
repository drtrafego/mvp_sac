// Motor de inscrição e paradas das Automações de venda (fatia 4).
// Mantido livre de travas exclusivas do Next e do cliente de envio para ser testável fora do servidor web.
import { and, asc, eq, isNull, or, sql, type SQL } from 'drizzle-orm'
import { db } from '@/lib/db'
import {
  automationRules,
  automationSteps,
  checkoutProducts,
  recoveryLeads,
  sacAuditEvents,
} from '@/lib/db/schema'
import { hasPhoneOptOut } from '@/lib/phone-opt-out'
import { hasApprovedPurchaseForOrder } from '@/lib/order-paid-check'
import { formatBrazilianPhone } from '@/lib/phone'
import { isRecoveryTrigger, type AutomationPlatform, type AutomationTrigger } from './catalog'
import { PLATFORM_EVENT_TIME_SOURCE } from './platform-events'
import {
  isCartEnabledForCompany,
  AUTOMATION_IDEMPOTENCY_PREFIX,
  AUTOMATION_JOB_TYPE,
  AUTOMATION_STOP_SCOPE,
  AUTOMATION_VERIFY_STEP_TYPE,
  RECOVERY_TRIGGERS,
  type AutomationBlockCode,
  type AutomationStopReason,
} from './constants'
import { isAutomationEngineEnabledFor } from './engine-flag'
import {
  mapHotmartAutomationEvent,
  type HotmartAutomationEventInput,
} from './hotmart-triggers'
import { graphStartSteps } from './graph-engine'
import { buildJobSnapshot } from './job-snapshot'
import {
  buildEventKey,
  formatBlockError,
  getAutomationPhoneVariants,
  isEventBeforeActivation,
  pickBestRule,
  planStepSchedule,
} from './policy'

const FUTURE_EVENT_CLAMP_MS = 5 * 60_000
const MIN_PHONE_DIGITS = 10
const MAX_PHONE_DIGITS = 15

export type EnrollSkipReason =
  | 'motor_desligado'
  | 'evento_sem_gatilho'
  | 'fluxo_antigo_em_uso'
  | 'sem_regra_ativa'
  | 'regras_empatadas'
  | 'regra_sem_ativacao'
  | 'evento_sem_data'
  | 'evento_anterior_a_ativacao'
  | 'sem_etapas_ativas'
  | 'evento_antigo'
  | 'sem_telefone'
  | 'opt_out'
  | 'pedido_ja_pago'
  | 'carrinho_bloqueado'
  | 'cobranca_vencida'

export type EnrollOutcome =
  | {
      status: 'inscrito'
      ruleId: number
      enrollmentId: number
      jobsAgendados: number
      passosPulados: number
      substituidas: number
    }
  | { status: 'duplicado'; ruleId: number }
  | { status: 'ignorado'; reason: EnrollSkipReason }

export interface EnrollFromHotmartEventInput {
  company: { id: number; slug: string }
  lead: typeof recoveryLeads.$inferSelect
  trigger: AutomationTrigger
  legacySequenceMatched: boolean
  now?: Date
  env?: Record<string, string | undefined>
  /** Injeção apenas para teste controlado (ENR-23); em produção vale isCartEnabledForCompany(slug) (global false; liberado só para as empresas da lista). */
  cartEnabled?: boolean
}

export type EnrollFromPlatformEventInput = EnrollFromHotmartEventInput & {
  platform: AutomationPlatform
}

export interface CancelEnrollmentsOnStopInput {
  companyId: number
  companySlug?: string | null
  reason: AutomationStopReason
  match:
    | {
        kind: 'pagamento'
        platform: string
        transactionId: string | null
        phone: string
        productExternalId: string | null
      }
    | {
        kind: 'reembolso'
        platform: string
        transactionId: string | null
        phone: string
        productExternalId: string | null
      }
    | { kind: 'telefone'; phone: string }
    | { kind: 'inscricao'; enrollmentId: number }
    | { kind: 'regra'; ruleId: number }
  now?: Date
  /** Quando informado e o motor estiver desligado para a empresa, devolve zeros sem consultar o banco. */
  env?: Record<string, string | undefined>
  /** Injeção apenas para teste controlado (STP-2); em produção prevalece AUTOMATION_STOP_SCOPE ('produto'). */
  stopScope?: 'produto' | 'telefone'
}

export interface StopResult {
  enrollments: number
  jobsCancelled: number
  enrollmentIds: number[]
}

export interface HotmartEngineInput {
  company: { id: number; slug: string }
  lead: typeof recoveryLeads.$inferSelect
  legacySequenceMatched: boolean
  hotmart: HotmartAutomationEventInput
  now?: Date
  env?: Record<string, string | undefined>
}

export interface HotmartStopsInput {
  company: { id: number; slug: string }
  hotmart: HotmartAutomationEventInput
  phone: string
  transactionId: string | null
  productId: string | null
  now?: Date
  env?: Record<string, string | undefined>
}

const STOP_CANCEL_MESSAGE_BY_REASON: Record<
  AutomationStopReason,
  { code: AutomationBlockCode; message: string }
> = {
  pagou: { code: 'pagou', message: 'a pessoa já pagou' },
  reembolso: { code: 'reembolso', message: 'houve reembolso ou disputa' },
  opt_out: { code: 'opt_out', message: 'a pessoa pediu para não receber mensagens' },
  opt_out_revisao: {
    code: 'opt_out_revisao',
    message: 'possível pedido de parar aguardando revisão',
  },
  respondeu: { code: 'respondeu', message: 'a pessoa respondeu' },
  substituida: { code: 'substituida', message: 'um evento mais novo substituiu este' },
  regra_inativa: { code: 'regra_inativa', message: 'a regra não está mais ativa' },
  cancelado_fora_do_motor: {
    code: 'inscricao_encerrada',
    message: 'inscrição cancelada fora do motor',
  },
  descartada_pela_pausa: {
    code: 'inscricao_encerrada',
    message: 'o que estava atrasado foi descartado ao reativar tudo',
  },
}

/**
 * Uniformiza o retorno de db.execute entre neon-http ({ rows }), PGlite ({ rows })
 * e postgres-js (array direto), no mesmo padrão de pix-followup.ts.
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
 * Resume um erro para log sem nunca expor parâmetros SQL ("params: ...") que poderiam
 * carregar telefone, nome, e-mail ou links do payload.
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

async function auditAutomationEvent(args: {
  companyId: number
  leadId?: number | null
  type: 'automation_enrolled' | 'automation_enroll_skipped'
  referenceType?: string | null
  referenceId?: string | null
  payload: Record<string, unknown>
}): Promise<void> {
  try {
    await db.insert(sacAuditEvents).values({
      companyId: args.companyId,
      leadId: args.leadId ?? null,
      type: args.type,
      actorType: 'system',
      actorId: 'automation_engine',
      actorName: 'Motor de Automações',
      referenceType: args.referenceType ?? null,
      referenceId: args.referenceId ?? null,
      payload: args.payload,
    })
  } catch (error) {
    // Falha de auditoria não deve derrubar o webhook nem reverter a inscrição já gravada.
    console.error('[automations] falha ao gravar auditoria', {
      companyId: args.companyId,
      leadId: args.leadId ?? null,
      type: args.type,
      error: safeErrorSummary(error),
    })
  }
}

async function recordEnrollSkipped(args: {
  companyId: number
  leadId: number
  reason: EnrollSkipReason
  trigger: AutomationTrigger
  ruleId?: number
  ruleIds?: number[]
}): Promise<EnrollOutcome> {
  const payload: Record<string, unknown> = {
    reason: args.reason,
    trigger: args.trigger,
  }
  if (args.ruleId !== undefined) payload.ruleId = args.ruleId
  if (args.ruleIds !== undefined) payload.ruleIds = args.ruleIds

  await auditAutomationEvent({
    companyId: args.companyId,
    leadId: args.leadId,
    type: 'automation_enroll_skipped',
    referenceType: args.ruleId !== undefined ? 'automation_rule' : 'recovery_lead',
    referenceId: String(args.ruleId ?? args.leadId),
    payload,
  })
  return { status: 'ignorado', reason: args.reason }
}

// Fatia 10: a conferência de opt-out por telefone mora em src/lib/phone-opt-out.ts, porque a trava central de envio
// (outbound-opt-out-guard.ts) também usa. Reexportada aqui para os chamadores e testes antigos continuarem iguais.
export { hasPhoneOptOut }

/**
 * Inscreve um evento da Hotmart na regra ativa mais específica da empresa e agenda todos
 * os jobs em uma única instrução SQL com CTE (atômica no neon-http e no PGlite, D-B3).
 */
export async function enrollFromPlatformEvent(
  input: EnrollFromPlatformEventInput,
): Promise<EnrollOutcome> {
  const env = input.env ?? process.env

  // 1. Interruptor do motor: primeira linha para garantir ZERO consultas quando desligado.
  if (!isAutomationEngineEnabledFor(input.company.id, input.company.slug, env)) {
    return { status: 'ignorado', reason: 'motor_desligado' }
  }

  // "Pausar tudo" (company_pause_switches) é só do bot de IA (ordem do dono, 10/12/2026): a inscrição
  // não consulta essa chave. Não reintroduzir checagem de pausa do bot aqui.

  // 2. Carrinho abandonado nasce bloqueado por padrão (S2).
  const cartEnabled = input.cartEnabled ?? isCartEnabledForCompany(input.company.slug)
  if (input.trigger === 'carrinho_abandonado' && !cartEnabled) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'carrinho_bloqueado',
      trigger: input.trigger,
    })
  }

  // 3. Regra de exclusividade (D.3): se o legado tem sequência ativa para o evento, o motor se abstém.
  if (input.legacySequenceMatched) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'fluxo_antigo_em_uso',
      trigger: input.trigger,
    })
  }

  // 4. Data de ocorrência do evento (S7): sem data falha fechado; > 5 min no futuro vira now.
  // Carrinho abandonado nunca vira pedido, então plataforma de payload pode não trazer orderDate:
  // usa o recebimento do webhook como data do evento (achado real em 18/12/2026 — todo carrinho_
  // abandonado da Hotmart caía em "evento_sem_data" e nunca disparava, mesmo com o motor ligado
  // para a empresa). Fica dentro do ramo 'payload': plataforma 'recebimento' (Greenn) sempre usa
  // createdAt, nunca confia em data vinda do payload, gatilho novo ou não.
  const now = input.now ?? new Date()
  const rawEventAt =
    PLATFORM_EVENT_TIME_SOURCE[input.platform] === 'recebimento'
      ? input.lead.createdAt
      : input.trigger === 'carrinho_abandonado'
        ? (input.lead.orderDate ?? input.lead.createdAt)
        : input.trigger === 'compra_aprovada'
          ? (input.lead.approvedDate ?? input.lead.orderDate)
          : input.lead.orderDate
  const parsedEventAt =
    rawEventAt instanceof Date ? rawEventAt : rawEventAt ? new Date(rawEventAt) : null

  if (!parsedEventAt || Number.isNaN(parsedEventAt.getTime())) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'evento_sem_data',
      trigger: input.trigger,
    })
  }

  const eventAt =
    parsedEventAt.getTime() > now.getTime() + FUTURE_EVENT_CLAMP_MS
      ? new Date(now.getTime())
      : parsedEventAt

  // Proteção contra replay de boleto ou Pix já vencido no recebimento (T6).
  const rawExpiry =
    input.trigger === 'boleto_gerado'
      ? input.lead.boletoExpiry
      : input.trigger === 'pix_gerado'
        ? input.lead.pixExpiry
        : null
  const parsedExpiry =
    rawExpiry instanceof Date ? rawExpiry : rawExpiry ? new Date(rawExpiry) : null
  if (
    parsedExpiry &&
    !Number.isNaN(parsedExpiry.getTime()) &&
    parsedExpiry.getTime() <= now.getTime()
  ) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'cobranca_vencida',
      trigger: input.trigger,
    })
  }

  // 5. Telefone válido (10 a 15 dígitos) normalizado para a forma canônica.
  const rawDigits = (input.lead.phone ?? '').replace(/\D/g, '')
  if (rawDigits.length < MIN_PHONE_DIGITS || rawDigits.length > MAX_PHONE_DIGITS) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'sem_telefone',
      trigger: input.trigger,
    })
  }
  const phone = formatBrazilianPhone(input.lead.phone).replace(/\D/g, '')
  if (phone.length < MIN_PHONE_DIGITS || phone.length > MAX_PHONE_DIGITS) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'sem_telefone',
      trigger: input.trigger,
    })
  }

  // 6. Busca regras ativas desta empresa para o gatilho/plataforma e resolve produto no catálogo.
  const candidateRules = await db
    .select()
    .from(automationRules)
    .where(
      and(
        eq(automationRules.companyId, input.company.id),
        eq(automationRules.status, 'ativa'),
        eq(automationRules.triggerEvent, input.trigger),
        or(isNull(automationRules.platform), eq(automationRules.platform, input.platform)),
      ),
    )

  if (candidateRules.length === 0) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'sem_regra_ativa',
      trigger: input.trigger,
    })
  }

  const productExternalId = input.lead.productId?.trim() || null
  let productRowId: number | null = null
  if (productExternalId) {
    const [productRow] = await db
      .select({ id: checkoutProducts.id, variables: checkoutProducts.variables })
      .from(checkoutProducts)
      .where(
        and(
          eq(checkoutProducts.companyId, input.company.id),
          eq(checkoutProducts.platform, input.platform),
          eq(checkoutProducts.externalId, productExternalId),
        ),
      )
      .limit(1)
    productRowId = productRow?.id ?? null
  }

  const picked = pickBestRule(candidateRules, { platform: input.platform, productRowId })
  if (picked.kind === 'none') {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'sem_regra_ativa',
      trigger: input.trigger,
    })
  }
  if (picked.kind === 'tie') {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'regras_empatadas',
      trigger: input.trigger,
      ruleIds: picked.ruleIds,
    })
  }

  const rule = picked.rule

  // 7. Nada retroativo (S15): regra precisa ter activated_at e o evento não pode ser anterior.
  const activationCheck = isEventBeforeActivation(eventAt, rule.activatedAt)
  if (activationCheck === 'sem_data') {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'evento_sem_data',
      trigger: input.trigger,
      ruleId: rule.id,
    })
  }
  if (activationCheck === 'sem_ativacao') {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'regra_sem_ativacao',
      trigger: input.trigger,
      ruleId: rule.id,
    })
  }
  if (activationCheck === 'anterior') {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'evento_anterior_a_ativacao',
      trigger: input.trigger,
      ruleId: rule.id,
    })
  }

  // 8. Etapas ativas da regra, ordenadas por posição.
  const activeStepRows = await db
    .select()
    .from(automationSteps)
    .where(
      and(
        eq(automationSteps.ruleId, rule.id),
        eq(automationSteps.companyId, input.company.id),
        eq(automationSteps.isActive, true),
      ),
    )
    .orderBy(asc(automationSteps.position))
  // Fatia 12: em fluxo em grafo (flow_schema_version = 2) só o PRIMEIRO bloco ligado ao gatilho vira envio agora, com a espera até ele
  // contada desde o evento. Os blocos seguintes nascem quando o anterior for decidido (graph-engine.ts). Em fila nada muda.
  const activeSteps =
    rule.flowSchemaVersion === 2 ? graphStartSteps(rule.flowGraph, activeStepRows) : activeStepRows

  if (activeSteps.length === 0) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'sem_etapas_ativas',
      trigger: input.trigger,
      ruleId: rule.id,
    })
  }

  // 9. Bloqueio de opt-out por telefone (12 e 13 dígitos) em toda a empresa.
  // Confere o opt-out pelos dígitos como o lead os tem E pela forma canônica (número de outro país nunca ganha 55 à força).
  if ((await hasPhoneOptOut(input.company.id, rawDigits)) || (await hasPhoneOptOut(input.company.id, phone))) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'opt_out',
      trigger: input.trigger,
      ruleId: rule.id,
    })
  }

  // 10. Em recuperação, nunca inscreve um pedido que já tem compra aprovada registrada.
  const recovery = isRecoveryTrigger(input.trigger)
  // Fatia 11: "pedido já pago" só barra a inscrição quando o dono deixou LIGADA a opção visível "Parar quando a pessoa pagar".
  // Sem ela, quem decide é o bloco "Verificar compra" do fluxo. Nada escondido.
  if (
    recovery &&
    Boolean(rule.stopOn?.pagamento) &&
    (await hasApprovedPurchaseForOrder(input.company.id, input.lead.transactionId))
  ) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'pedido_ja_pago',
      trigger: input.trigger,
      ruleId: rule.id,
    })
  }

  // 11. Planeja o horário de cada etapa ativa e descarta passos atrasados além da janela de tolerância.
  const planned = planStepSchedule({
    steps: activeSteps.map(step => ({
      id: step.id,
      stepKey: step.stepKey,
      position: step.position,
      delayMinutes: step.delayMinutes,
      isActive: step.isActive,
    })),
    eventAt,
    now,
    recovery,
  })

  // Fatia 11: se o evento chegou tão atrasado que a "Verificar compra" ficou velha mas ainda sobra uma mensagem futura, a verificação
  // roda AGORA (nunca é pulada), senão a mensagem sairia sem conferir se a pessoa já pagou.
  const typeByStepId = new Map(activeSteps.map(step => [step.id, step.messageType]))
  const hasLaterMessage = (position: number) =>
    planned.some(
      other =>
        other.position > position &&
        other.skipped === null &&
        typeByStepId.get(other.stepId) !== AUTOMATION_VERIFY_STEP_TYPE,
    )
  const plannedFixed = planned.map(step =>
    step.skipped === 'evento_antigo' &&
    typeByStepId.get(step.stepId) === AUTOMATION_VERIFY_STEP_TYPE &&
    hasLaterMessage(step.position)
      ? { ...step, skipped: null, scheduledFor: new Date(now.getTime()) }
      : step,
  )
  const stepsToSchedule = plannedFixed.filter(
    (step): step is typeof step & { scheduledFor: Date } =>
      step.skipped === null && step.scheduledFor !== null,
  )
  const passosPulados = plannedFixed.length - stepsToSchedule.length

  if (stepsToSchedule.length === 0) {
    return await recordEnrollSkipped({
      companyId: input.company.id,
      leadId: input.lead.id,
      reason: 'evento_antigo',
      trigger: input.trigger,
      ruleId: rule.id,
    })
  }

  const stepById = new Map(activeSteps.map(step => [step.id, step]))
  const stepsPayload = stepsToSchedule.map(plannedStep => {
    const step = stepById.get(plannedStep.stepId)!
    const snapshot = buildJobSnapshot({
      rule: {
        id: rule.id,
        version: rule.version,
        triggerEvent: input.trigger,
      },
      step: {
        id: step.id,
        stepKey: step.stepKey,
        position: step.position,
        delayMinutes: step.delayMinutes,
        messageType: step.messageType,
        templateName: step.templateName,
        templateLanguage: step.templateLanguage,
        templateVariablesMap: step.templateVariablesMap ?? {},
        templateSnapshot: step.templateSnapshot ?? null,
        content: step.content,
      },
      totalSteps: Math.max(1, Math.min(12, activeStepRows.length)),
      eventOccurredAt: eventAt,
      graph: rule.flowSchemaVersion === 2,
    })

    return {
      step_key: plannedStep.stepKey,
      step_id: plannedStep.stepId,
      node_key: rule.flowSchemaVersion === 2 ? plannedStep.stepKey : null,
      scheduled_for: plannedStep.scheduledFor.toISOString(),
      snapshot,
    }
  })

  const transactionId = input.lead.transactionId?.trim() || null
  const eventKey = buildEventKey({
    transactionId,
    productExternalId,
    eventAt,
  })
  const eventAtIso = eventAt.toISOString()
  const nowIso = now.toISOString()
  const stepsJson = JSON.stringify(stepsPayload)
  const substitutedError = formatBlockError(
    STOP_CANCEL_MESSAGE_BY_REASON.substituida.code,
    STOP_CANCEL_MESSAGE_BY_REASON.substituida.message,
  )

  // 12. Gravação atômica em UMA instrução SQL com CTE (inscrição + substituição + jobs).
  const result = await db.execute<{
    enrollment_id: number | null
    jobs: number
    substituidas: number
  }>(sql`
    WITH enr AS (
      INSERT INTO automation_enrollments
        (company_id, rule_id, rule_version, lead_id, platform, trigger_event, phone, transaction_id,
         product_external_id, event_key, event_occurred_at, status)
      VALUES (
        ${input.company.id},
        ${rule.id},
        ${rule.version},
        ${input.lead.id},
        ${input.platform},
        ${input.trigger},
        ${phone},
        ${transactionId},
        ${productExternalId},
        ${eventKey},
        ${eventAtIso}::timestamptz,
        'ativa'
      )
      ON CONFLICT (rule_id, phone, event_key) DO NOTHING
      RETURNING id, company_id
    ),
    sup AS (
      UPDATE automation_enrollments o
      SET status = 'interrompida',
          stop_reason = 'substituida',
          stopped_at = ${nowIso}::timestamptz
      FROM enr
      WHERE ${recovery}::boolean
        AND o.rule_id = ${rule.id}
        AND o.company_id = enr.company_id
        AND o.phone = ${phone}
        AND o.product_external_id IS NOT DISTINCT FROM ${productExternalId}::text
        AND o.status = 'ativa'
        AND o.id <> enr.id
      RETURNING o.id
    ),
    supj AS (
      UPDATE message_jobs j
      SET status = 'cancelled',
          error = ${substitutedError},
          processing_started_at = NULL
      FROM sup
      WHERE j.automation_enrollment_id = sup.id
        AND j.status IN ('pending', 'processing')
      RETURNING j.id
    ),
    ins AS (
      INSERT INTO message_jobs
        (lead_id, scheduled_for, status, check_before_send, job_type, idempotency_key,
         message_snapshot, automation_rule_id, automation_step_id, automation_enrollment_id, automation_node_key)
      SELECT
        ${input.lead.id},
        (v.scheduled_for)::timestamp,
        'pending',
        false,
        ${AUTOMATION_JOB_TYPE},
        ${AUTOMATION_IDEMPOTENCY_PREFIX} || ${rule.id}::text || ':' || enr.id::text || ':' || v.step_key,
        v.snapshot,
        ${rule.id},
        v.step_id,
        enr.id,
        v.node_key
      FROM enr
      CROSS JOIN jsonb_to_recordset(${stepsJson}::jsonb)
        AS v(step_key text, step_id int, scheduled_for text, snapshot jsonb, node_key text)
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id
    )
    SELECT
      (SELECT id FROM enr) AS enrollment_id,
      (SELECT count(*) FROM ins)::int AS jobs,
      (SELECT count(*) FROM sup)::int AS substituidas
  `)

  const [row] = extractRows<{
    enrollment_id: number | null
    jobs: number
    substituidas: number
  }>(result)

  if (!row || row.enrollment_id === null || row.enrollment_id === undefined) {
    return { status: 'duplicado', ruleId: rule.id }
  }

  const enrollmentId = Number(row.enrollment_id)
  const jobsAgendados = Number(row.jobs ?? 0)
  const substituidas = Number(row.substituidas ?? 0)

  // 13. Auditoria sem PII.
  await auditAutomationEvent({
    companyId: input.company.id,
    leadId: input.lead.id,
    type: 'automation_enrolled',
    referenceType: 'automation_enrollment',
    referenceId: String(enrollmentId),
    payload: {
      ruleId: rule.id,
      enrollmentId,
      trigger: input.trigger,
      jobs: jobsAgendados,
      passosPulados,
      substituidas,
    },
  })

  return {
    status: 'inscrito',
    ruleId: rule.id,
    enrollmentId,
    jobsAgendados,
    passosPulados,
    substituidas,
  }
}

/**
 * Wrapper de compatibilidade para a rota e os testes da Hotmart (fatia 4).
 */
export async function enrollFromHotmartEvent(
  input: EnrollFromHotmartEventInput,
): Promise<EnrollOutcome> {
  return enrollFromPlatformEvent({ ...input, platform: 'hotmart' })
}

/**
 * Interrompe inscrições ativas da empresa e cancela seus jobs pendentes/em processamento
 * em uma única instrução SQL com CTE (3 estágios). Nunca toca jobs já enviados/falhos nem legados.
 */
export async function cancelEnrollmentsOnStop(
  input: CancelEnrollmentsOnStopInput,
): Promise<StopResult> {
  if (
    input.env !== undefined &&
    !isAutomationEngineEnabledFor(input.companyId, input.companySlug ?? null, input.env)
  ) {
    return { enrollments: 0, jobsCancelled: 0, enrollmentIds: [] }
  }

  const now = input.now ?? new Date()
  const nowIso = now.toISOString()
  const stopScope = input.stopScope ?? AUTOMATION_STOP_SCOPE
  const stopMessage = STOP_CANCEL_MESSAGE_BY_REASON[input.reason]
  const cancelError = formatBlockError(stopMessage.code, stopMessage.message)

  let joinClause: SQL = sql``
  let whereClause: SQL

  switch (input.match.kind) {
    case 'pagamento': {
      const tx = input.match.transactionId?.trim() || null
      const product = input.match.productExternalId?.trim() || null
      const variants = getAutomationPhoneVariants(input.match.phone)

      const matchConditions: SQL[] = []
      if (tx) {
        matchConditions.push(sql`(e.platform = ${input.match.platform} AND e.transaction_id = ${tx})`)
      }
      if (variants.length > 0) {
        const variantsSql = sql.join(
          variants.map(variant => sql`${variant}`),
          sql`, `,
        )
        if (stopScope === 'produto') {
          matchConditions.push(
            sql`(e.platform = ${input.match.platform} AND e.phone IN (${variantsSql}) AND e.product_external_id IS NOT DISTINCT FROM ${product}::text)`,
          )
        } else {
          matchConditions.push(
            sql`(e.platform = ${input.match.platform} AND e.phone IN (${variantsSql}))`,
          )
        }
      }

      if (matchConditions.length === 0) {
        return { enrollments: 0, jobsCancelled: 0, enrollmentIds: [] }
      }

      const recoveryTriggersSql = sql.join(
        RECOVERY_TRIGGERS.map(trigger => sql`${trigger}`),
        sql`, `,
      )
      const combinedMatch =
        matchConditions.length === 1
          ? matchConditions[0]
          : sql`(${sql.join(matchConditions, sql` OR `)})`

      joinClause = sql`JOIN automation_rules r ON r.id = e.rule_id AND r.company_id = e.company_id`
      whereClause = sql`
        e.trigger_event IN (${recoveryTriggersSql})
        AND (r.stop_on ->> 'pagamento') = 'true'
        AND ${combinedMatch}
      `
      break
    }

    case 'reembolso': {
      const tx = input.match.transactionId?.trim() || null
      const product = input.match.productExternalId?.trim() || null
      const variants = getAutomationPhoneVariants(input.match.phone)

      let matchCondition: SQL
      if (tx) {
        // Quando há transação, reembolso para somente a inscrição daquela transação na mesma plataforma (STP-5 / T9).
        matchCondition = sql`(e.platform = ${input.match.platform} AND e.transaction_id = ${tx})`
      } else if (variants.length > 0) {
        const variantsSql = sql.join(
          variants.map(variant => sql`${variant}`),
          sql`, `,
        )
        matchCondition = sql`(e.platform = ${input.match.platform} AND e.phone IN (${variantsSql}) AND e.product_external_id IS NOT DISTINCT FROM ${product}::text)`
      } else {
        return { enrollments: 0, jobsCancelled: 0, enrollmentIds: [] }
      }

      joinClause = sql`JOIN automation_rules r ON r.id = e.rule_id AND r.company_id = e.company_id`
      whereClause = sql`
        (r.stop_on ->> 'reembolso') = 'true'
        AND ${matchCondition}
      `
      break
    }

    case 'telefone': {
      const variants = getAutomationPhoneVariants(input.match.phone)
      if (variants.length === 0) {
        return { enrollments: 0, jobsCancelled: 0, enrollmentIds: [] }
      }
      const variantsSql = sql.join(
        variants.map(variant => sql`${variant}`),
        sql`, `,
      )
      // Opt-out por telefone ignora stop_on da regra: sempre interrompe.
      whereClause = sql`e.phone IN (${variantsSql})`
      break
    }

    case 'inscricao': {
      whereClause = sql`e.id = ${input.match.enrollmentId}`
      break
    }

    case 'regra': {
      whereClause = sql`e.rule_id = ${input.match.ruleId}`
      break
    }
  }

  const result = await db.execute<{
    enrollment_ids: number[] | string | null
    enrollments: number
    jobs_cancelled: number
  }>(sql`
    WITH target AS (
      SELECT e.id
      FROM automation_enrollments e
      ${joinClause}
      WHERE e.company_id = ${input.companyId}
        AND e.status = 'ativa'
        AND ${whereClause}
    ),
    stopped AS (
      UPDATE automation_enrollments e
      SET status = 'interrompida',
          stop_reason = ${input.reason},
          stopped_at = ${nowIso}::timestamptz
      FROM target
      WHERE e.id = target.id
        AND e.company_id = ${input.companyId}
        AND e.status = 'ativa'
      RETURNING e.id
    ),
    cancelled_jobs AS (
      UPDATE message_jobs j
      SET status = 'cancelled',
          error = ${cancelError},
          processing_started_at = NULL
      FROM stopped
      WHERE j.automation_enrollment_id = stopped.id
        AND j.status IN ('pending', 'processing')
      RETURNING j.id
    )
    SELECT
      COALESCE((SELECT json_agg(id ORDER BY id) FROM stopped), '[]'::json) AS enrollment_ids,
      (SELECT count(*) FROM stopped)::int AS enrollments,
      (SELECT count(*) FROM cancelled_jobs)::int AS jobs_cancelled
  `)

  const [row] = extractRows<{
    enrollment_ids: number[] | string | null
    enrollments: number
    jobs_cancelled: number
  }>(result)

  if (!row) {
    return { enrollments: 0, jobsCancelled: 0, enrollmentIds: [] }
  }

  let enrollmentIds: number[] = []
  if (Array.isArray(row.enrollment_ids)) {
    enrollmentIds = row.enrollment_ids.map(id => Number(id))
  } else if (typeof row.enrollment_ids === 'string') {
    try {
      const parsed = JSON.parse(row.enrollment_ids)
      if (Array.isArray(parsed)) {
        enrollmentIds = parsed.map(id => Number(id))
      }
    } catch {
      enrollmentIds = []
    }
  }

  return {
    enrollments: Number(row.enrollments ?? 0),
    jobsCancelled: Number(row.jobs_cancelled ?? 0),
    enrollmentIds,
  }
}

/**
 * Atalho chamado pelo webhook do WhatsApp no opt-out confirmado ou em revisão.
 * Com o motor desligado devolve zeros sem consultar nenhuma tabela do motor (STP-10).
 * Nunca lança.
 */
export async function stopAutomationEnrollmentsForPhone(input: {
  companyId: number
  companySlug?: string | null
  phone: string
  reason: 'opt_out' | 'opt_out_revisao'
  now?: Date
  env?: Record<string, string | undefined>
}): Promise<StopResult> {
  try {
    const env = input.env ?? process.env
    if (!isAutomationEngineEnabledFor(input.companyId, input.companySlug ?? null, env)) {
      return { enrollments: 0, jobsCancelled: 0, enrollmentIds: [] }
    }

    return await cancelEnrollmentsOnStop({
      companyId: input.companyId,
      companySlug: input.companySlug,
      reason: input.reason,
      match: { kind: 'telefone', phone: input.phone },
      now: input.now,
      env,
    })
  } catch (error) {
    console.error('[automations] falha ao parar automações por telefone', {
      companyId: input.companyId,
      reason: input.reason,
      error: safeErrorSummary(error),
    })
    return { enrollments: 0, jobsCancelled: 0, enrollmentIds: [] }
  }
}

/**
 * Fecha uma inscrição ativa quando não resta nenhum job pendente ou em processamento.
 * Se algum job foi cancelado fora do motor (sem prefixo "[codigo]"), marca 'interrompida'
 * com 'cancelado_fora_do_motor'; caso contrário marca 'concluida'.
 */
export async function finalizeEnrollmentIfDone(
  enrollmentId: number,
  now: Date = new Date(),
  companyId?: number,
): Promise<'ativa' | 'concluida' | 'interrompida' | null> {
  const nowIso = now.toISOString()
  const companyFilter =
    companyId !== undefined ? sql`AND e.company_id = ${companyId}` : sql``

  const result = await db.execute<{ status: 'ativa' | 'concluida' | 'interrompida' }>(sql`
    UPDATE automation_enrollments e
    SET status = CASE
          WHEN EXISTS (
            SELECT 1
            FROM message_jobs j
            WHERE j.automation_enrollment_id = e.id
              AND j.status = 'cancelled'
              AND (j.error IS NULL OR left(j.error, 1) <> '[')
          ) THEN 'interrompida'
          ELSE 'concluida'
        END,
        stop_reason = CASE
          WHEN EXISTS (
            SELECT 1
            FROM message_jobs j
            WHERE j.automation_enrollment_id = e.id
              AND j.status = 'cancelled'
              AND (j.error IS NULL OR left(j.error, 1) <> '[')
          ) THEN 'cancelado_fora_do_motor'
          ELSE NULL
        END,
        stopped_at = ${nowIso}::timestamptz
    WHERE e.id = ${enrollmentId}
      ${companyFilter}
      AND e.status = 'ativa'
      AND NOT EXISTS (
        SELECT 1
        FROM message_jobs j
        WHERE j.automation_enrollment_id = e.id
          AND j.status IN ('pending', 'processing')
      )
    RETURNING e.status
  `)

  const [row] = extractRows<{ status: 'ativa' | 'concluida' | 'interrompida' }>(result)
  return row?.status ?? null
}

/**
 * Ponto de entrada principal chamado pelo webhook da Hotmart DEPOIS do fluxo legado.
 * Aplica primeiro as paradas (pagamento/reembolso) e depois tenta a inscrição do gatilho.
 * Nunca lança: qualquer erro é registrado sem dados pessoais para nunca derrubar o webhook.
 */
export async function runAutomationEngineForHotmart(input: HotmartEngineInput): Promise<void> {
  try {
    const env = input.env ?? process.env
    if (!isAutomationEngineEnabledFor(input.company.id, input.company.slug, env)) {
      return
    }

    const mapped = mapHotmartAutomationEvent(input.hotmart)

    if (mapped.stopSignal === 'pagamento') {
      await cancelEnrollmentsOnStop({
        companyId: input.company.id,
        companySlug: input.company.slug,
        reason: 'pagou',
        match: {
          kind: 'pagamento',
          platform: 'hotmart',
          transactionId: input.lead.transactionId ?? null,
          phone: input.lead.phone,
          productExternalId: input.lead.productId ?? null,
        },
        now: input.now,
        env,
      })
    } else if (mapped.stopSignal === 'reembolso') {
      await cancelEnrollmentsOnStop({
        companyId: input.company.id,
        companySlug: input.company.slug,
        reason: 'reembolso',
        match: {
          kind: 'reembolso',
          platform: 'hotmart',
          transactionId: input.lead.transactionId ?? null,
          phone: input.lead.phone,
          productExternalId: input.lead.productId ?? null,
        },
        now: input.now,
        env,
      })
    }

    if (mapped.trigger) {
      await enrollFromHotmartEvent({
        company: input.company,
        lead: input.lead,
        trigger: mapped.trigger,
        legacySequenceMatched: input.legacySequenceMatched,
        now: input.now,
        env,
      })
    }
  } catch (error) {
    console.error('[automations] falha no motor Hotmart', {
      companyId: input.company.id,
      leadId: input.lead.id,
      error: safeErrorSummary(error),
    })
  }
}

/**
 * Ponto de entrada chamado no caminho de evento duplicado do webhook da Hotmart:
 * reaplica apenas as paradas (idempotentes) sem tentar nova inscrição. Nunca lança.
 */
export async function runAutomationStopsForHotmart(input: HotmartStopsInput): Promise<void> {
  try {
    const env = input.env ?? process.env
    if (!isAutomationEngineEnabledFor(input.company.id, input.company.slug, env)) {
      return
    }

    const mapped = mapHotmartAutomationEvent(input.hotmart)

    if (mapped.stopSignal === 'pagamento') {
      await cancelEnrollmentsOnStop({
        companyId: input.company.id,
        companySlug: input.company.slug,
        reason: 'pagou',
        match: {
          kind: 'pagamento',
          platform: 'hotmart',
          transactionId: input.transactionId,
          phone: input.phone,
          productExternalId: input.productId,
        },
        now: input.now,
        env,
      })
    } else if (mapped.stopSignal === 'reembolso') {
      await cancelEnrollmentsOnStop({
        companyId: input.company.id,
        companySlug: input.company.slug,
        reason: 'reembolso',
        match: {
          kind: 'reembolso',
          platform: 'hotmart',
          transactionId: input.transactionId,
          phone: input.phone,
          productExternalId: input.productId,
        },
        now: input.now,
        env,
      })
    }
  } catch (error) {
    console.error('[automations] falha ao reaplicar paradas Hotmart', {
      companyId: input.company.id,
      error: safeErrorSummary(error),
    })
  }
}
