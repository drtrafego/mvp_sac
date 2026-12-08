import 'server-only'
import { and, asc, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import {
  agendaBlockedDates,
  automationRules,
  automationSteps,
  checkoutProducts,
  metaMessageTemplates,
  nativeAvailabilitySchedules,
  recoverySequences,
  settings,
} from '@/lib/db/schema'
import { cancelEnrollmentsOnStop } from '@/lib/automations/enroll'
import type { AutomationStatus, AutomationTrigger } from './catalog'
import {
  ENGINE_PLATFORMS,
  LEGACY_EVENT_TYPE_BY_TRIGGER,
  getPlatformsOnLegacyFlow,
  validateActivation,
  type ActivationRuleRef,
} from './activation-validate'
import { resolveCompanyDispatchSchedule, safeErrorSummary } from './dispatch'
import { getEngineStatusForCompany, type EngineStatus } from './engine-status'
import { AutomationError } from './http'
import {
  buildSnapshotsMapFromStepRows,
  flowViewToFlowSave,
  rowsToFlowView,
  templateMapKey,
  type AutomationRuleRow,
  type AutomationStepRow,
} from './mapping'
import {
  actorDisplayName,
  getAutomationById,
  getCompanyAutomationSettings,
  type AutomationActor,
} from './repository'
import type {
  ActivateAutomationInput,
  ArchiveAutomationInput,
  FlowSave,
  FlowView,
  PauseAutomationInput,
  ResumeAutomationInput,
} from './schemas'
import {
  buildActivationSummary,
  simulateActivation,
  type SimulationResult,
  type SummaryLine,
} from './simulation'
import { graphForView } from './graph-view'
import { simulateGraph, type GraphSimulationResult } from './graph-simulation'
import { validateGraphFlow } from './graph-validate'
import { validateFlow, type Problema, type ValidateFlowContext } from './validate'

const DAY_MS = 24 * 60 * 60_000
const REVISION_CONFLICT_MESSAGE =
  'Esta automação foi alterada em outra aba ou por outra pessoa. Recarregue para ver a versão atual.'

const SAO_PAULO_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export type LifecycleTransitionKind = 'ativar' | 'pausar' | 'retomar' | 'arquivar'

export interface EvaluateActivationParams {
  companyId: number
  companySlug: string | null | undefined
  ruleId: number
  env?: Record<string, string | undefined>
  now?: Date
}

export interface ActivationEvaluation {
  rule: AutomationRuleRow
  automacao: FlowView
  flow: FlowSave
  problemas: Problema[]
  bloqueios: Problema[]
  avisos: Problema[]
  resumo: SummaryLine[]
  simulacao: SimulationResult
  /** Fatia 12: simulação por caminhos (cada pergunta abre Sim e Não). Só em fluxo em grafo. */
  caminhos?: GraphSimulationResult
  motor: EngineStatus
}

export interface ActivationPreviewResult {
  revisao: number
  statusAtual: AutomationStatus
  acao: 'ativar' | 'retomar' | null
  podeAtivar: boolean
  bloqueios: Problema[]
  avisos: Problema[]
  resumo: SummaryLine[]
  simulacao: SimulationResult
  caminhos?: GraphSimulationResult
  motor: { estado: EngineStatus }
}

export interface TransitionResult {
  automacao: FlowView
  problemas: Problema[]
  somenteLeitura: boolean
  motor: { estado: EngineStatus }
  limpezaPendente?: true
  jobsCancelados?: number
}

export interface ExecuteActivationUpdateParams {
  companyId: number
  ruleId: number
  revisao: number
  actor: AutomationActor
  payload: Record<string, unknown>
  fromStatus?: 'rascunho' | 'pausada'
  auditType?: 'automation_activated' | 'automation_resumed'
}

export interface ActivationUpdateRow {
  id: number
  revision: number
  activated_at: Date | string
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

function formatSaoPauloDateKey(date: Date): string {
  return SAO_PAULO_DATE_FORMATTER.format(date)
}

function extractTemplateBodyFromStep(step: AutomationStepRow): string | null {
  const snapshot = step.templateSnapshot
  if (!snapshot) return null
  if (typeof snapshot.body === 'string' && snapshot.body.length > 0) {
    return snapshot.body
  }
  const bodyComponent = snapshot.components?.find(
    component => typeof component.type === 'string' && component.type.toUpperCase() === 'BODY',
  )
  return typeof bodyComponent?.text === 'string' && bodyComponent.text.length > 0
    ? bodyComponent.text
    : null
}

function logCleanupFailure(
  contextLabel: string,
  companyId: number,
  ruleId: number,
  error: unknown,
): void {
  const errObj = error as { code?: unknown; cause?: { code?: unknown } } | null
  const code =
    typeof errObj?.cause?.code === 'string'
      ? errObj.cause.code
      : typeof errObj?.code === 'string'
        ? errObj.code
        : 'sem_codigo'
  const name = error instanceof Error ? error.name : 'erro_desconhecido'
  console.error(contextLabel, {
    companyId,
    ruleId,
    name,
    code,
    resumo: safeErrorSummary(error),
  })
}

function invalidTransitionMessage(transition: LifecycleTransitionKind): string {
  switch (transition) {
    case 'ativar':
      return 'Só uma automação em rascunho pode ser ativada. Para uma pausada, use Retomar.'
    case 'pausar':
      return 'Só uma automação ativa pode ser pausada.'
    case 'retomar':
      return 'Só uma automação pausada pode ser retomada.'
    case 'arquivar':
      return 'O estado desta automação mudou antes de arquivar. Tente de novo.'
  }
}

/**
 * Confere se a regra pertence à empresa autenticada antes de validar regras específicas do corpo.
 * Garante 404 NAO_ENCONTRADA idêntico para regra inexistente e regra de outra empresa.
 */
export async function assertRuleOwnedByCompany(
  companyId: number,
  ruleId: number,
): Promise<void> {
  const [row] = await db
    .select({ id: automationRules.id })
    .from(automationRules)
    .where(and(eq(automationRules.id, ruleId), eq(automationRules.companyId, companyId)))
    .limit(1)

  if (!row) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }
}

/**
 * Reclassifica uma transição cujo UPDATE condicional não atingiu nenhuma linha.
 * Exportada para testes diretos da guarda de corrida (ACT-R4b).
 */
export async function classifyTransitionFailure(params: {
  companyId: number
  ruleId: number
  expectedRevision?: number
  validStatuses: readonly string[]
  transition: LifecycleTransitionKind
}): Promise<never> {
  const [current] = await db
    .select({
      id: automationRules.id,
      status: automationRules.status,
      revision: automationRules.revision,
    })
    .from(automationRules)
    .where(and(eq(automationRules.id, params.ruleId), eq(automationRules.companyId, params.companyId)))
    .limit(1)

  if (!current) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }

  if (params.transition === 'arquivar' && current.status === 'arquivada') {
    throw new AutomationError('NAO_EDITAVEL', 409, 'Esta automação já está arquivada.')
  }

  if (params.expectedRevision !== undefined && current.revision !== params.expectedRevision) {
    throw new AutomationError('REVISAO', 409, REVISION_CONFLICT_MESSAGE)
  }

  if (!params.validStatuses.includes(current.status)) {
    throw new AutomationError('TRANSICAO_INVALIDA', 409, invalidTransitionMessage(params.transition))
  }

  if (params.transition === 'ativar' || params.transition === 'retomar') {
    throw new AutomationError(
      'CONFLITO_ATIVACAO',
      409,
      'Outra automação ativa já cobre este gatilho e este produto.',
    )
  }

  throw new AutomationError('TRANSICAO_INVALIDA', 409, invalidTransitionMessage(params.transition))
}

/**
 * Executa o UPDATE atômico de ativação ou retomada em UMA única instrução SQL com CTE:
 * trava de empresa, revisão, status de origem, guarda NOT EXISTS de conflito e gravação
 * da linha de auditoria no mesmo comando. Exportada para os testes de corrida e paridade SQL.
 */
export async function executeActivationUpdate(
  params: ExecuteActivationUpdateParams,
): Promise<ActivationUpdateRow[]> {
  const fromStatus = params.fromStatus ?? 'rascunho'
  const auditType = params.auditType ?? 'automation_activated'
  const payloadJson = JSON.stringify(params.payload)
  const actorName = actorDisplayName(params.actor)

  const result = await db.execute(sql`
    WITH upd AS (
      UPDATE automation_rules r
      SET status = 'ativa',
          activated_at = now(),
          activated_by = ${params.actor.id},
          paused_at = NULL,
          paused_by = NULL,
          revision = r.revision + 1,
          updated_by = ${params.actor.id},
          updated_at = now()
      WHERE r.id = ${params.ruleId}
        AND r.company_id = ${params.companyId}
        AND r.revision = ${params.revisao}
        AND r.status = ${fromStatus}
        AND NOT EXISTS (
          SELECT 1
          FROM automation_rules o
          WHERE o.company_id = r.company_id
            AND o.id <> r.id
            AND o.status = 'ativa'
            AND o.trigger_event = r.trigger_event
            AND (
              (r.platform IS NULL AND o.platform IS NULL)
              OR (r.platform IS NOT NULL AND o.platform = r.platform)
            )
            AND (
              (jsonb_array_length(r.product_ids) = 0 AND jsonb_array_length(o.product_ids) = 0)
              OR (
                jsonb_array_length(r.product_ids) > 0
                AND jsonb_array_length(o.product_ids) > 0
                AND EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements_text(r.product_ids) AS a(value)
                  JOIN jsonb_array_elements_text(o.product_ids) AS b(value) ON a.value = b.value
                )
              )
            )
        )
      RETURNING r.id, r.revision, r.activated_at
    ),
    aud AS (
      INSERT INTO sac_audit_events
        (company_id, lead_id, type, actor_type, actor_id, actor_name, reference_type, reference_id, payload)
      SELECT
        ${params.companyId},
        NULL,
        ${auditType},
        'human',
        ${params.actor.id},
        ${actorName},
        'automation_rule',
        upd.id::text,
        ${payloadJson}::jsonb || jsonb_build_object('revisao', upd.revision)
      FROM upd
      RETURNING id
    )
    SELECT upd.id, upd.revision, upd.activated_at FROM upd
  `)

  return extractRows<ActivationUpdateRow>(result)
}

/**
 * Avaliação completa somente leitura de uma regra para ativação ou retomada.
 * Não escreve no banco, não chama rede e não toca em message_jobs.
 */
export async function evaluateActivation(
  params: EvaluateActivationParams,
): Promise<ActivationEvaluation> {
  const { companyId, companySlug, ruleId } = params
  const env = params.env ?? process.env
  const now = params.now ?? new Date()

  const [rule] = await db
    .select()
    .from(automationRules)
    .where(and(eq(automationRules.id, ruleId), eq(automationRules.companyId, companyId)))
    .limit(1)

  if (!rule) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }

  const productIds = Array.isArray(rule.productIds) ? rule.productIds : []
  const trigger = rule.triggerEvent as AutomationTrigger
  // A API própria nunca roda o fluxo legado de recuperação (a rota não consulta recovery_sequences): não há exclusividade a respeitar.
  const legacyEventType =
    rule.platform === 'api_propria' ? undefined : LEGACY_EVENT_TYPE_BY_TRIGGER[trigger]
  const startDateKey = formatSaoPauloDateKey(new Date(now.getTime() - DAY_MS))
  const endDateKey = formatSaoPauloDateKey(new Date(now.getTime() + 9 * DAY_MS))

  const [
    steps,
    productRows,
    companySettings,
    scheduleSettingsRows,
    nativeScheduleRows,
    blockedDateRows,
    otherActiveRules,
    legacySequenceRows,
  ] = await Promise.all([
    db
      .select()
      .from(automationSteps)
      .where(and(eq(automationSteps.ruleId, rule.id), eq(automationSteps.companyId, companyId)))
      .orderBy(asc(automationSteps.position)),
    productIds.length > 0
      ? db
          .select({
            id: checkoutProducts.id,
            platform: checkoutProducts.platform,
            externalId: checkoutProducts.externalId,
            name: checkoutProducts.name,
            variables: checkoutProducts.variables,
          })
          .from(checkoutProducts)
          .where(
            and(
              eq(checkoutProducts.companyId, companyId),
              inArray(checkoutProducts.id, productIds),
            ),
          )
      : Promise.resolve([]),
    getCompanyAutomationSettings(companyId),
    db
      .select({
        availabilitySchedule: settings.availabilitySchedule,
        availabilityScheduleManual: settings.availabilityScheduleManual,
      })
      .from(settings)
      .where(eq(settings.companyId, companyId))
      .limit(1),
    db
      .select({ schedule: nativeAvailabilitySchedules.schedule })
      .from(nativeAvailabilitySchedules)
      .where(eq(nativeAvailabilitySchedules.companyId, companyId))
      .limit(1),
    db
      .select({ date: agendaBlockedDates.date })
      .from(agendaBlockedDates)
      .where(
        and(
          eq(agendaBlockedDates.companyId, companyId),
          gte(agendaBlockedDates.date, startDateKey),
          lte(agendaBlockedDates.date, endDateKey),
        ),
      ),
    db
      .select({
        id: automationRules.id,
        name: automationRules.name,
        platform: automationRules.platform,
        productIds: automationRules.productIds,
      })
      .from(automationRules)
      .where(
        and(
          eq(automationRules.companyId, companyId),
          eq(automationRules.status, 'ativa'),
          eq(automationRules.triggerEvent, rule.triggerEvent),
          ne(automationRules.id, rule.id),
        ),
      ),
    legacyEventType
      ? db
          .select({
            id: recoverySequences.id,
            eventType: recoverySequences.eventType,
            productFilter: recoverySequences.productFilter,
          })
          .from(recoverySequences)
          .where(
            and(
              eq(recoverySequences.companyId, companyId),
              eq(recoverySequences.isActive, true),
              eq(recoverySequences.eventType, legacyEventType),
            ),
          )
          .limit(1)
      : Promise.resolve([]),
  ])

  const providerNormalized = companySettings.whatsappProvider.trim().toLowerCase()
  const modelosLocaisAprovados = new Set<string>()
  if (providerNormalized === 'meta') {
    const localTemplates = await db
      .select({
        name: metaMessageTemplates.name,
        language: metaMessageTemplates.language,
      })
      .from(metaMessageTemplates)
      .where(
        and(
          eq(metaMessageTemplates.companyId, companyId),
          eq(metaMessageTemplates.status, 'APPROVED'),
        ),
      )

    for (const row of localTemplates) {
      modelosLocaisAprovados.add(templateMapKey(row.name, row.language))
    }
  }

  const productById = new Map(productRows.map(product => [product.id, product]))
  const orderedProducts = productIds
    .map(id => productById.get(id))
    .filter((product): product is (typeof productRows)[number] => Boolean(product))

  const automacao = rowsToFlowView(rule, steps)
  const flow = flowViewToFlowSave(automacao)

  const validationContext: ValidateFlowContext = {
    modelos: buildSnapshotsMapFromStepRows(steps),
    produtos: orderedProducts.map(product => ({
      id: product.id,
      platform: product.platform,
      name: product.name ?? product.externalId,
      variables: product.variables ?? {},
    })),
    whatsappProvider: companySettings.whatsappProvider,
  }
  // Fatia 12: fluxo em grafo (flow_schema_version = 2) é validado com as regras do quadro (bloco solto, pergunta sem saída, tag vazia).
  const quadro = graphForView(rule, automacao.etapas)
  const problemasEditor =
    quadro.versao === 2
      ? validateGraphFlow(quadro.grafo, flow, validationContext, 'ativacao')
      : validateFlow(flow, validationContext, 'ativacao')

  const motor = getEngineStatusForCompany(companyId, companySlug, env)
  const outrasRegrasRefs: ActivationRuleRef[] = otherActiveRules.map(other => ({
    id: other.id,
    nome: other.name,
    plataforma: other.platform,
    produtoIds: Array.isArray(other.productIds) ? other.productIds : [],
  }))
  const legacySequence = legacySequenceRows[0] ?? null

  const problemasAtivacao = validateActivation({
    flow,
    ruleId: rule.id,
    whatsappProvider: companySettings.whatsappProvider,
    modelosLocaisAprovados,
    outrasRegrasAtivas: outrasRegrasRefs,
    produtosDaRegra: orderedProducts.map(product => ({
      id: product.id,
      externalId: product.externalId,
      name: product.name,
    })),
    sequenciaAntiga: legacySequence
      ? {
          id: legacySequence.id,
          eventType: legacySequence.eventType,
          productFilter: legacySequence.productFilter ?? null,
        }
      : null,
    motor,
    empresaSlug: companySlug,
  })

  const seenKeys = new Set<string>()
  const problemas: Problema[] = []
  for (const problema of [...problemasEditor, ...problemasAtivacao]) {
    const dedupKey = `${problema.codigo}|${problema.bloco}|${problema.campo ?? ''}`
    if (seenKeys.has(dedupKey)) continue
    seenKeys.add(dedupKey)
    problemas.push(problema)
  }

  const bloqueios = problemas.filter(problema => problema.gravidade === 'erro')
  const avisos = problemas.filter(problema => problema.gravidade === 'aviso')

  const scheduleSettings = scheduleSettingsRows[0]
  const nativeSchedule = nativeScheduleRows[0]
  const companySchedule = resolveCompanyDispatchSchedule({
    companySlug: companySlug ?? '',
    availabilitySchedule: scheduleSettings?.availabilitySchedule ?? null,
    availabilityScheduleManual: scheduleSettings?.availabilityScheduleManual ?? false,
    nativeAvailabilitySchedule: nativeSchedule?.schedule ?? null,
  })
  const blockedDates = new Set<string>(blockedDateRows.map(row => row.date))

  const stepByKey = new Map(steps.map(step => [step.stepKey, step]))
  const templateBodies = new Map<string, string | null>()
  for (const etapa of automacao.etapas) {
    if (etapa.tipo !== 'modelo' || !etapa.modelo) continue
    const key = templateMapKey(etapa.modelo.nome, etapa.modelo.idioma)
    const corpoFromView = etapa.modeloConferido?.corpo ?? null
    const rawStep = stepByKey.get(etapa.chave)
    const corpo =
      corpoFromView && corpoFromView.length > 0
        ? corpoFromView
        : rawStep
          ? extractTemplateBodyFromStep(rawStep)
          : null
    if (!templateBodies.has(key) || corpo) {
      templateBodies.set(key, corpo)
    }
  }

  const firstProduct = orderedProducts[0] ?? null
  const simulacao = simulateActivation({
    flow,
    templateBodies,
    produto: firstProduct
      ? {
          nome: firstProduct.name ?? firstProduct.externalId,
          variaveis: firstProduct.variables ?? {},
        }
      : null,
    companySchedule,
    blockedDates,
    now,
  })
  const caminhos =
    quadro.versao === 2
      ? simulateGraph({
          grafo: quadro.grafo,
          fluxo: flow,
          templateBodies,
          produto: firstProduct
            ? { nome: firstProduct.name ?? firstProduct.externalId, variaveis: firstProduct.variables ?? {} }
            : null,
          now,
        })
      : undefined

  const plataformaTemMotor =
    flow.gatilho.plataforma === null ||
    (ENGINE_PLATFORMS as readonly string[]).includes(flow.gatilho.plataforma)

  const resumo = buildActivationSummary({
    flow,
    produtos: orderedProducts.map(product => ({
      nome: product.name ?? product.externalId,
    })),
    motor,
    plataformaTemMotor,
    plataformasNoFluxoAntigo: getPlatformsOnLegacyFlow(companySlug),
  })

  return {
    rule,
    automacao,
    flow,
    problemas,
    bloqueios,
    avisos,
    resumo,
    simulacao,
    ...(caminhos ? { caminhos } : {}),
    motor,
  }
}

export async function getActivationPreview(
  params: EvaluateActivationParams,
): Promise<ActivationPreviewResult> {
  const ev = await evaluateActivation(params)
  const statusAtual = ev.automacao.status
  const acao: 'ativar' | 'retomar' | null =
    statusAtual === 'rascunho' ? 'ativar' : statusAtual === 'pausada' ? 'retomar' : null

  return {
    revisao: ev.rule.revision,
    statusAtual,
    acao,
    podeAtivar: ev.bloqueios.length === 0,
    bloqueios: ev.bloqueios,
    avisos: ev.avisos,
    resumo: ev.resumo,
    simulacao: ev.simulacao,
    ...(ev.caminhos ? { caminhos: ev.caminhos } : {}),
    motor: { estado: ev.motor },
  }
}

export async function activateAutomation(params: {
  companyId: number
  companySlug: string | null | undefined
  actor: AutomationActor
  ruleId: number
  input: ActivateAutomationInput
  env?: Record<string, string | undefined>
  now?: Date
}): Promise<TransitionResult> {
  const ev = await evaluateActivation({
    companyId: params.companyId,
    companySlug: params.companySlug,
    ruleId: params.ruleId,
    env: params.env,
    now: params.now,
  })

  if (ev.rule.status !== 'rascunho') {
    throw new AutomationError(
      'TRANSICAO_INVALIDA',
      409,
      invalidTransitionMessage('ativar'),
    )
  }

  if (ev.rule.revision !== params.input.revisao) {
    throw new AutomationError('REVISAO', 409, REVISION_CONFLICT_MESSAGE)
  }

  if (ev.bloqueios.length > 0) {
    throw new AutomationError(
      'ATIVACAO_BLOQUEADA',
      422,
      'Corrija os bloqueios antes de ativar.',
      { bloqueios: ev.bloqueios, avisos: ev.avisos },
    )
  }

  const activeStepsCount = ev.flow.etapas.filter(etapa => etapa.ativo).length
  const auditPayload = {
    versao: ev.rule.version,
    etapas: activeStepsCount,
    plataforma: ev.rule.platform ?? null,
    evento: ev.rule.triggerEvent,
    qtdProdutos: ev.flow.gatilho.produtoIds.length,
    qtdBloqueios: 0,
    qtdAvisos: ev.avisos.length,
    motor: ev.motor,
  }

  const updated = await executeActivationUpdate({
    companyId: params.companyId,
    ruleId: params.ruleId,
    revisao: params.input.revisao,
    actor: params.actor,
    payload: auditPayload,
    fromStatus: 'rascunho',
    auditType: 'automation_activated',
  })

  if (updated.length === 0) {
    await classifyTransitionFailure({
      companyId: params.companyId,
      ruleId: params.ruleId,
      expectedRevision: params.input.revisao,
      validStatuses: ['rascunho'],
      transition: 'ativar',
    })
  }

  const detail = await getAutomationById(params.companyId, params.ruleId)
  return {
    ...detail,
    motor: { estado: ev.motor },
  }
}

export async function pauseAutomation(params: {
  companyId: number
  companySlug: string | null | undefined
  actor: AutomationActor
  ruleId: number
  input: PauseAutomationInput
  env?: Record<string, string | undefined>
  now?: Date
}): Promise<TransitionResult> {
  const actorName = actorDisplayName(params.actor)
  const result = await db.execute<{ id: number; revision: number }>(sql`
    WITH upd AS (
      UPDATE automation_rules r
      SET status = 'pausada',
          paused_at = now(),
          paused_by = ${params.actor.id},
          revision = r.revision + 1,
          updated_by = ${params.actor.id},
          updated_at = now()
      WHERE r.id = ${params.ruleId}
        AND r.company_id = ${params.companyId}
        AND r.revision = ${params.input.revisao}
        AND r.status = 'ativa'
      RETURNING r.id, r.company_id, r.revision, r.trigger_event
    ),
    aud AS (
      INSERT INTO sac_audit_events
        (company_id, lead_id, type, actor_type, actor_id, actor_name, reference_type, reference_id, payload)
      SELECT
        ${params.companyId},
        NULL,
        'automation_paused',
        'human',
        ${params.actor.id},
        ${actorName},
        'automation_rule',
        upd.id::text,
        jsonb_build_object(
          'statusAnterior', 'ativa',
          'revisao', upd.revision,
          'etapas', (
            SELECT count(*)::int
            FROM automation_steps s
            WHERE s.rule_id = upd.id
              AND s.company_id = upd.company_id
              AND s.is_active = true
          ),
          'evento', upd.trigger_event
        )
      FROM upd
      RETURNING id
    )
    SELECT upd.id, upd.revision FROM upd
  `)

  const updated = extractRows<{ id: number; revision: number }>(result)
  if (updated.length === 0) {
    await classifyTransitionFailure({
      companyId: params.companyId,
      ruleId: params.ruleId,
      expectedRevision: params.input.revisao,
      validStatuses: ['ativa'],
      transition: 'pausar',
    })
  }

  let limpezaPendente = false
  let jobsCancelados: number | undefined
  try {
    // Sem passar env: a limpeza precisa cancelar jobs pendentes mesmo se o motor estiver desligado.
    const stopResult = await cancelEnrollmentsOnStop({
      companyId: params.companyId,
      companySlug: params.companySlug,
      reason: 'regra_inativa',
      match: { kind: 'regra', ruleId: params.ruleId },
      now: params.now,
    })
    jobsCancelados = stopResult.jobsCancelled
  } catch (error) {
    limpezaPendente = true
    logCleanupFailure(
      'automacoes/pausar limpeza de pendentes falhou',
      params.companyId,
      params.ruleId,
      error,
    )
  }

  const detail = await getAutomationById(params.companyId, params.ruleId)
  const motor = getEngineStatusForCompany(
    params.companyId,
    params.companySlug,
    params.env ?? process.env,
  )

  return {
    ...detail,
    motor: { estado: motor },
    ...(limpezaPendente ? { limpezaPendente: true as const } : { jobsCancelados }),
  }
}

export async function resumeAutomation(params: {
  companyId: number
  companySlug: string | null | undefined
  actor: AutomationActor
  ruleId: number
  input: ResumeAutomationInput
  env?: Record<string, string | undefined>
  now?: Date
}): Promise<TransitionResult> {
  const ev = await evaluateActivation({
    companyId: params.companyId,
    companySlug: params.companySlug,
    ruleId: params.ruleId,
    env: params.env,
    now: params.now,
  })

  if (ev.rule.status !== 'pausada') {
    throw new AutomationError(
      'TRANSICAO_INVALIDA',
      409,
      invalidTransitionMessage('retomar'),
    )
  }

  if (ev.rule.revision !== params.input.revisao) {
    throw new AutomationError('REVISAO', 409, REVISION_CONFLICT_MESSAGE)
  }

  if (ev.bloqueios.length > 0) {
    throw new AutomationError(
      'ATIVACAO_BLOQUEADA',
      422,
      'Corrija os bloqueios antes de ativar.',
      { bloqueios: ev.bloqueios, avisos: ev.avisos },
    )
  }

  let jobsCancelados = 0
  try {
    // Limpa eventuais pendências remanescentes da pausa ANTES de voltar para 'ativa'.
    const stopResult = await cancelEnrollmentsOnStop({
      companyId: params.companyId,
      companySlug: params.companySlug,
      reason: 'regra_inativa',
      match: { kind: 'regra', ruleId: params.ruleId },
      now: params.now,
    })
    jobsCancelados = stopResult.jobsCancelled
  } catch (error) {
    logCleanupFailure(
      'automacoes/retomar limpeza previa falhou',
      params.companyId,
      params.ruleId,
      error,
    )
    throw new AutomationError(
      'LIMPEZA_FALHOU',
      502,
      'Não foi possível limpar as mensagens pendentes. Tente de novo.',
    )
  }

  const activeStepsCount = ev.flow.etapas.filter(etapa => etapa.ativo).length
  const auditPayload = {
    versao: ev.rule.version,
    etapas: activeStepsCount,
    plataforma: ev.rule.platform ?? null,
    evento: ev.rule.triggerEvent,
    qtdProdutos: ev.flow.gatilho.produtoIds.length,
    qtdBloqueios: 0,
    qtdAvisos: ev.avisos.length,
    motor: ev.motor,
    statusAnterior: 'pausada',
  }

  const updated = await executeActivationUpdate({
    companyId: params.companyId,
    ruleId: params.ruleId,
    revisao: params.input.revisao,
    actor: params.actor,
    payload: auditPayload,
    fromStatus: 'pausada',
    auditType: 'automation_resumed',
  })

  if (updated.length === 0) {
    await classifyTransitionFailure({
      companyId: params.companyId,
      ruleId: params.ruleId,
      expectedRevision: params.input.revisao,
      validStatuses: ['pausada'],
      transition: 'retomar',
    })
  }

  const detail = await getAutomationById(params.companyId, params.ruleId)
  return {
    ...detail,
    motor: { estado: ev.motor },
    jobsCancelados,
  }
}

export async function archiveAutomationLifecycle(params: {
  companyId: number
  companySlug: string | null | undefined
  actor: AutomationActor
  ruleId: number
  input: ArchiveAutomationInput
  env?: Record<string, string | undefined>
  now?: Date
}): Promise<TransitionResult> {
  const [existing] = await db
    .select({
      id: automationRules.id,
      status: automationRules.status,
      revision: automationRules.revision,
    })
    .from(automationRules)
    .where(and(eq(automationRules.id, params.ruleId), eq(automationRules.companyId, params.companyId)))
    .limit(1)

  if (!existing) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }

  if (existing.status === 'arquivada') {
    throw new AutomationError('NAO_EDITAVEL', 409, 'Esta automação já está arquivada.')
  }

  if (params.input.revisao !== undefined && existing.revision !== params.input.revisao) {
    throw new AutomationError('REVISAO', 409, REVISION_CONFLICT_MESSAGE)
  }

  const revisionCondition =
    params.input.revisao !== undefined
      ? sql`AND r.revision = ${params.input.revisao}`
      : sql``
  const actorName = actorDisplayName(params.actor)

  const result = await db.execute<{ id: number; revision: number }>(sql`
    WITH upd AS (
      UPDATE automation_rules r
      SET status = 'arquivada',
          archived_at = now(),
          revision = r.revision + 1,
          updated_by = ${params.actor.id},
          updated_at = now()
      WHERE r.id = ${params.ruleId}
        AND r.company_id = ${params.companyId}
        AND r.status = ${existing.status}
        AND r.status IN ('rascunho', 'ativa', 'pausada')
        ${revisionCondition}
      RETURNING r.id, r.revision
    ),
    aud AS (
      INSERT INTO sac_audit_events
        (company_id, lead_id, type, actor_type, actor_id, actor_name, reference_type, reference_id, payload)
      SELECT
        ${params.companyId},
        NULL,
        'automation_archived',
        'human',
        ${params.actor.id},
        ${actorName},
        'automation_rule',
        upd.id::text,
        jsonb_build_object(
          'statusAnterior', ${existing.status}::text,
          'revisao', upd.revision
        )
      FROM upd
      RETURNING id
    )
    SELECT upd.id, upd.revision FROM upd
  `)

  const updated = extractRows<{ id: number; revision: number }>(result)
  if (updated.length === 0) {
    await classifyTransitionFailure({
      companyId: params.companyId,
      ruleId: params.ruleId,
      expectedRevision: params.input.revisao,
      validStatuses: [existing.status],
      transition: 'arquivar',
    })
  }

  let limpezaPendente = false
  let jobsCancelados: number | undefined
  if (existing.status === 'ativa' || existing.status === 'pausada') {
    try {
      const stopResult = await cancelEnrollmentsOnStop({
        companyId: params.companyId,
        companySlug: params.companySlug,
        reason: 'regra_inativa',
        match: { kind: 'regra', ruleId: params.ruleId },
        now: params.now,
      })
      jobsCancelados = stopResult.jobsCancelled
    } catch (error) {
      limpezaPendente = true
      logCleanupFailure(
        'automacoes/arquivar limpeza de pendentes falhou',
        params.companyId,
        params.ruleId,
        error,
      )
    }
  }

  const detail = await getAutomationById(params.companyId, params.ruleId)
  const motor = getEngineStatusForCompany(
    params.companyId,
    params.companySlug,
    params.env ?? process.env,
  )

  return {
    ...detail,
    motor: { estado: motor },
    ...(limpezaPendente
      ? { limpezaPendente: true as const }
      : jobsCancelados !== undefined
        ? { jobsCancelados }
        : {}),
  }
}
