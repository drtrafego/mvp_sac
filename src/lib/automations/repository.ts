import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import {
  automationRules,
  automationSteps,
  checkoutProducts,
  recoverySequences,
  sacAuditEvents,
  sequenceMessages,
  settings,
} from '@/lib/db/schema'
import {
  backfillCheckoutProductsFromLeads,
  listCheckoutProducts,
  type CheckoutProductRow,
} from '@/lib/checkout-products'
import { listAllMetaTemplates } from '@/lib/whatsapp/meta'
import {
  AUTOMATION_PLATFORMS_CATALOG,
  AUTOMATION_TRIGGERS_CATALOG,
  LEAD_VARIABLES_CATALOG,
  PLATFORM_VARIABLE_WARNINGS,
  VARIABLE_AVAILABILITY,
  getLegacySequenceHref,
  getPlatformLabel,
  getTriggerLabel,
  isRecoveryTrigger,
  type AutomationPlatform,
  type AutomationStatus,
  type AutomationTrigger,
} from './catalog'
import { AutomationError } from './http'
import {
  buildSnapshotsMapFromStepRows,
  defaultFirstStepDelayForTrigger,
  defaultStopOnForTrigger,
  flowViewToFlowSave,
  rowsToFlowView,
  stepsToDbPayload,
  summarizeStepDelays,
  templateMapKey,
  type AutomationRuleRow,
  type AutomationStepRow,
} from './mapping'
import type {
  AutomationTemplateComponent,
  AutomationTemplateSnapshot,
  CreateAutomationInput,
  FlowSave,
  FlowView,
  TemplateStep,
} from './schemas'
import type { Graph } from './flow-graph'
import type { GraphSaveExtra } from './graph-save'
import { validateGraphFlow } from './graph-validate'
import { graphForView } from './graph-view'
import { countProblems, validateFlow, type Problema, type ValidateFlowProduct } from './validate'

export interface AutomationActor {
  id: string
  displayName?: string | null
  primaryEmail?: string | null
}

export interface AutomationListItem {
  id: number
  nome: string
  status: AutomationStatus
  plataforma: AutomationPlatform | null
  evento: AutomationTrigger
  eventoRotulo: string
  produtos: Array<{ id: number; nome: string }>
  etapas: number
  resumoTempos: string
  erros: number
  avisos: number
  atualizadoEm: string
}

export interface LegacySequenceSummary {
  tipo: string
  nome: string
  mensagens: number
  filtroProduto: string | null
  href: string | null
}

export interface AutomationListResult {
  automacoes: AutomationListItem[]
  fluxosAntigos: LegacySequenceSummary[]
}

export interface AutomationDetailResult {
  automacao: FlowView
  problemas: Problema[]
  somenteLeitura: boolean
  /** Fatia 12: o quadro (blocos soltos, posições e linhas). Toda automação abre no quadro, em fila ou em grafo. */
  grafo: Graph
}

export interface AutomationSaveResult {
  automacao: FlowView
  problemas: Problema[]
  avisos: string[]
  grafo: Graph
}

export interface AutomationCatalogResult {
  plataformas: typeof AUTOMATION_PLATFORMS_CATALOG
  gatilhos: typeof AUTOMATION_TRIGGERS_CATALOG
  variaveisLead: typeof LEAD_VARIABLES_CATALOG
  disponibilidade: typeof VARIABLE_AVAILABILITY
  avisosPlataforma: typeof PLATFORM_VARIABLE_WARNINGS
  produtos: CheckoutProductRow[]
  whatsappProvider: string
  metaConfigurada: boolean
}

export interface CompanyAutomationSettings {
  whatsappProvider: string
  metaWabaId: string | null
  metaAccessToken: string | null
  metaConfigurada: boolean
}

interface NormalizedMetaTemplate {
  name: string
  language: string
  category: string | null
  status: string
  body: string | null
  footer: string | null
  components: AutomationTemplateComponent[]
}

export function actorDisplayName(actor: AutomationActor): string | null {
  return actor.displayName?.trim() || actor.primaryEmail?.trim() || null
}

async function writeAutomationAuditEvent(
  companyId: number,
  actor: AutomationActor,
  ruleId: number,
  type:
    | 'automation_created'
    | 'automation_saved'
    | 'automation_archived'
    | 'automation_activated'
    | 'automation_paused'
    | 'automation_resumed',
  payload: Record<string, unknown>,
): Promise<void> {
  await db.insert(sacAuditEvents).values({
    companyId,
    leadId: null,
    type,
    actorType: 'human',
    actorId: actor.id,
    actorName: actorDisplayName(actor),
    referenceType: 'automation_rule',
    referenceId: String(ruleId),
    payload,
  })
}

export async function getCompanyAutomationSettings(companyId: number): Promise<CompanyAutomationSettings> {
  const [row] = await db
    .select({
      whatsappProvider: settings.whatsappProvider,
      metaWabaId: settings.metaWabaId,
      metaAccessToken: settings.metaAccessToken,
    })
    .from(settings)
    .where(eq(settings.companyId, companyId))
    .limit(1)

  const metaWabaId = row?.metaWabaId?.trim() || null
  const metaAccessToken = row?.metaAccessToken?.trim() || null

  return {
    whatsappProvider: row?.whatsappProvider?.trim() || 'meta',
    metaWabaId,
    metaAccessToken,
    metaConfigurada: Boolean(metaWabaId && metaAccessToken),
  }
}

async function validateSelectedProducts(
  companyId: number,
  plataforma: AutomationPlatform | null,
  produtoIds: readonly number[],
): Promise<ValidateFlowProduct[]> {
  if (produtoIds.length === 0) return []

  const rows = await db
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
        inArray(checkoutProducts.id, [...produtoIds]),
      ),
    )

  const byId = new Map(rows.map(row => [row.id, row]))

  for (const productId of produtoIds) {
    if (!byId.has(productId)) {
      throw new AutomationError(
        'PRODUTO_INVALIDO',
        422,
        'Produto não encontrado nesta empresa.',
      )
    }
  }

  if (plataforma !== null) {
    for (const productId of produtoIds) {
      const product = byId.get(productId)!
      if (product.platform !== plataforma) {
        const productName = product.name || product.externalId || `#${product.id}`
        throw new AutomationError(
          'PRODUTO_OUTRA_PLATAFORMA',
          422,
          `O produto ${productName} é da ${getPlatformLabel(product.platform)}; esta automação é da ${getPlatformLabel(plataforma)}.`,
        )
      }
    }
  }

  return rows.map(row => ({
    id: row.id,
    platform: row.platform,
    name: row.name ?? row.externalId,
    variables: row.variables ?? {},
  }))
}

function normalizeMetaComponents(raw: unknown): AutomationTemplateComponent[] {
  if (!Array.isArray(raw)) return []
  const components: AutomationTemplateComponent[] = []

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (typeof record.type !== 'string') continue

    const buttons = Array.isArray(record.buttons)
      ? record.buttons
          .filter((button): button is Record<string, unknown> => Boolean(button && typeof button === 'object'))
          .filter(button => typeof button.type === 'string')
          .map(button => ({
            type: button.type as string,
            ...(typeof button.text === 'string' ? { text: button.text } : {}),
            ...(typeof button.url === 'string' ? { url: button.url } : {}),
            ...(button.example !== undefined ? { example: button.example } : {}),
          }))
      : undefined

    components.push({
      type: record.type,
      ...(typeof record.format === 'string' ? { format: record.format } : {}),
      ...(typeof record.text === 'string' ? { text: record.text } : {}),
      ...(buttons ? { buttons } : {}),
      ...(record.example !== undefined ? { example: record.example } : {}),
    })
  }

  return components
}

function normalizeMetaTemplateList(raw: unknown): NormalizedMetaTemplate[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown }).data)
      ? (raw as { data: unknown[] }).data
      : raw && typeof raw === 'object' && Array.isArray((raw as { templates?: unknown }).templates)
        ? (raw as { templates: unknown[] }).templates
        : []

  const normalized: NormalizedMetaTemplate[] = []

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name : null
    const language =
      typeof record.language === 'string'
        ? record.language
        : record.language &&
            typeof record.language === 'object' &&
            typeof (record.language as { code?: unknown }).code === 'string'
          ? (record.language as { code: string }).code
          : null

    if (!name || !language) continue

    const components = normalizeMetaComponents(record.components)
    const bodyFromComponent =
      components.find(component => component.type.toUpperCase() === 'BODY')?.text ?? null
    const footerFromComponent =
      components.find(component => component.type.toUpperCase() === 'FOOTER')?.text ?? null

    normalized.push({
      name,
      language,
      category: typeof record.category === 'string' ? record.category : null,
      status: typeof record.status === 'string' ? record.status : 'UNKNOWN',
      body: typeof record.body === 'string' ? record.body : bodyFromComponent,
      footer: typeof record.footer === 'string' ? record.footer : footerFromComponent,
      components,
    })
  }

  return normalized
}

async function resolveTemplateSnapshots(
  templateSteps: readonly TemplateStep[],
  companySettings: CompanyAutomationSettings,
): Promise<{
  snapshotsByStepKey: Map<string, AutomationTemplateSnapshot | null>
  avisos: string[]
}> {
  const snapshotsByStepKey = new Map<string, AutomationTemplateSnapshot | null>()
  const avisos: string[] = []

  if (templateSteps.length === 0) {
    return { snapshotsByStepKey, avisos }
  }

  if (!companySettings.metaWabaId || !companySettings.metaAccessToken) {
    avisos.push('modelos_nao_conferidos')
    for (const step of templateSteps) {
      snapshotsByStepKey.set(step.chave, null)
    }
    return { snapshotsByStepKey, avisos }
  }

  try {
    // A Meta lenta não pode travar o salvamento do rascunho: passou de 8 s, segue sem conferir.
    let timer: ReturnType<typeof setTimeout> | undefined
    const rawTemplates: unknown = await Promise.race([
      listAllMetaTemplates(companySettings.metaWabaId, companySettings.metaAccessToken),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('A Meta demorou mais de 8 segundos para responder.')), 8000)
      }),
    ]).finally(() => { if (timer) clearTimeout(timer) })
    const templates = normalizeMetaTemplateList(rawTemplates)
    const metaByKey = new Map<string, NormalizedMetaTemplate>(
      templates.map(template => [templateMapKey(template.name, template.language), template]),
    )
    const checkedAt = new Date().toISOString()

    for (const step of templateSteps) {
      if (!step.modelo) {
        snapshotsByStepKey.set(step.chave, null)
        continue
      }

      const found = metaByKey.get(templateMapKey(step.modelo.nome, step.modelo.idioma))
      if (found) {
        snapshotsByStepKey.set(step.chave, {
          name: found.name,
          language: found.language,
          category: found.category,
          status: found.status,
          body: found.body,
          footer: found.footer,
          components: found.components,
          checkedAt,
        })
      } else {
        snapshotsByStepKey.set(step.chave, {
          name: step.modelo.nome,
          language: step.modelo.idioma,
          category: null,
          status: 'NAO_ENCONTRADO',
          body: null,
          footer: null,
          components: [],
          checkedAt,
        })
      }
    }
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : 'erro desconhecido'
    const safeMessage = companySettings.metaAccessToken
      ? rawMessage.replaceAll(companySettings.metaAccessToken, '[oculto]')
      : rawMessage
    console.error('automacoes: falha ao conferir modelos na Meta', safeMessage)

    avisos.push('modelos_nao_conferidos')
    snapshotsByStepKey.clear()
    for (const step of templateSteps) {
      snapshotsByStepKey.set(step.chave, null)
    }
  }

  return { snapshotsByStepKey, avisos }
}

function computeChangedFields(
  previousRule: AutomationRuleRow,
  previousSteps: readonly AutomationStepRow[],
  nextFlow: FlowSave,
): string[] {
  const previousView = rowsToFlowView(previousRule, previousSteps)
  const previousFlow = flowViewToFlowSave(previousView)
  const changed: string[] = []

  if (previousFlow.nome !== nextFlow.nome) changed.push('nome')
  if (previousFlow.gatilho.plataforma !== nextFlow.gatilho.plataforma) changed.push('plataforma')
  if (previousFlow.gatilho.evento !== nextFlow.gatilho.evento) changed.push('evento')
  if (
    JSON.stringify(previousFlow.gatilho.produtoIds) !==
    JSON.stringify(nextFlow.gatilho.produtoIds)
  ) {
    changed.push('produtoIds')
  }
  if (JSON.stringify(previousFlow.regras.janela) !== JSON.stringify(nextFlow.regras.janela)) {
    changed.push('janela')
  }
  if (
    JSON.stringify(previousFlow.regras.pararQuando) !==
    JSON.stringify(nextFlow.regras.pararQuando)
  ) {
    changed.push('pararQuando')
  }
  if (previousFlow.regras.maxPor24h !== nextFlow.regras.maxPor24h) changed.push('maxPor24h')
  if (JSON.stringify(previousFlow.etapas) !== JSON.stringify(nextFlow.etapas)) {
    changed.push('etapas')
  }

  return changed
}

export async function listAutomations(
  companyId: number,
  options?: { incluirArquivadas?: boolean },
): Promise<AutomationListResult> {
  const ruleFilter = options?.incluirArquivadas
    ? eq(automationRules.companyId, companyId)
    : and(eq(automationRules.companyId, companyId), ne(automationRules.status, 'arquivada'))

  const [rules, products, companySettings, activeSequences] = await Promise.all([
    db
      .select()
      .from(automationRules)
      .where(ruleFilter)
      .orderBy(desc(automationRules.updatedAt), desc(automationRules.id)),
    db
      .select({
        id: checkoutProducts.id,
        platform: checkoutProducts.platform,
        externalId: checkoutProducts.externalId,
        name: checkoutProducts.name,
        variables: checkoutProducts.variables,
      })
      .from(checkoutProducts)
      .where(eq(checkoutProducts.companyId, companyId)),
    getCompanyAutomationSettings(companyId),
    db
      .select({
        id: recoverySequences.id,
        eventType: recoverySequences.eventType,
        name: recoverySequences.name,
        productFilter: recoverySequences.productFilter,
      })
      .from(recoverySequences)
      .where(and(eq(recoverySequences.companyId, companyId), eq(recoverySequences.isActive, true)))
      .orderBy(asc(recoverySequences.id)),
  ])

  const ruleIds = rules.map(rule => rule.id)
  const sequenceIds = activeSequences.map(seq => seq.id)

  const [steps, activeSequenceMessages] = await Promise.all([
    ruleIds.length > 0
      ? db
          .select()
          .from(automationSteps)
          .where(
            and(eq(automationSteps.companyId, companyId), inArray(automationSteps.ruleId, ruleIds)),
          )
          .orderBy(asc(automationSteps.position))
      : Promise.resolve([]),
    sequenceIds.length > 0
      ? db
          .select({ sequenceId: sequenceMessages.sequenceId })
          .from(sequenceMessages)
          .where(
            and(
              inArray(sequenceMessages.sequenceId, sequenceIds),
              eq(sequenceMessages.isActive, true),
            ),
          )
      : Promise.resolve([]),
  ])

  const stepsByRuleId = new Map<number, AutomationStepRow[]>()
  for (const step of steps) {
    const list = stepsByRuleId.get(step.ruleId) ?? []
    list.push(step)
    stepsByRuleId.set(step.ruleId, list)
  }

  const productById = new Map(products.map(product => [product.id, product]))
  const productsForValidation: ValidateFlowProduct[] = products.map(product => ({
    id: product.id,
    platform: product.platform,
    name: product.name ?? product.externalId,
    variables: product.variables ?? {},
  }))

  const automacoes: AutomationListItem[] = rules.map(rule => {
    const ruleSteps = stepsByRuleId.get(rule.id) ?? []
    const view = rowsToFlowView(rule, ruleSteps)
    const problemas = validateFlow(flowViewToFlowSave(view), {
      modelos: buildSnapshotsMapFromStepRows(ruleSteps),
      produtos: productsForValidation,
      whatsappProvider: companySettings.whatsappProvider,
    })
    const { erros, avisos } = countProblems(problemas)

    return {
      id: view.id,
      nome: view.nome,
      status: view.status,
      plataforma: view.gatilho.plataforma,
      evento: view.gatilho.evento,
      eventoRotulo: getTriggerLabel(view.gatilho.evento),
      produtos: view.gatilho.produtoIds.map(productId => {
        const product = productById.get(productId)
        return {
          id: productId,
          nome: product?.name || product?.externalId || `Produto #${productId}`,
        }
      }),
      etapas: view.etapas.length,
      resumoTempos: summarizeStepDelays(view.etapas.map(step => step.esperarMinutos)),
      erros,
      avisos,
      atualizadoEm: view.atualizadoEm,
    }
  })

  const messageCountBySequenceId = new Map<number, number>()
  for (const row of activeSequenceMessages) {
    if (row.sequenceId === null) continue
    messageCountBySequenceId.set(
      row.sequenceId,
      (messageCountBySequenceId.get(row.sequenceId) ?? 0) + 1,
    )
  }

  const fluxosAntigos: LegacySequenceSummary[] = activeSequences.map(sequence => ({
    tipo: sequence.eventType,
    nome: sequence.name,
    mensagens: messageCountBySequenceId.get(sequence.id) ?? 0,
    filtroProduto: sequence.productFilter ?? null,
    href: getLegacySequenceHref(sequence.eventType),
  }))

  return { automacoes, fluxosAntigos }
}

export async function createAutomation(
  companyId: number,
  actor: AutomationActor,
  input: CreateAutomationInput,
): Promise<{ id: number; revisao: number }> {
  await validateSelectedProducts(companyId, input.gatilho.plataforma, input.gatilho.produtoIds)

  const stopOn = defaultStopOnForTrigger(input.gatilho.evento)
  const initialDelay = defaultFirstStepDelayForTrigger(input.gatilho.evento)
  const initialStepKey = randomUUID()

  const [createdRule] = await db
    .insert(automationRules)
    .values({
      companyId,
      name: input.nome,
      platform: input.gatilho.plataforma,
      triggerEvent: input.gatilho.evento,
      productIds: input.gatilho.produtoIds,
      status: 'rascunho',
      sendWindow: null,
      stopOn,
      maxPerContact24h: 2,
      version: 1,
      revision: 1,
      createdBy: actor.id,
      updatedBy: actor.id,
    })
    .returning({ id: automationRules.id, revision: automationRules.revision })

  if (!createdRule) {
    throw new Error('Falha ao criar a automação.')
  }

  try {
    // Fatia 11: lembrete de pagamento nasce com "Esperar 30 minutos, Verificar compra, Mensagem": um bloco de verificação mais uma
    // mensagem (o atraso da mensagem é cumulativo, igual ao da verificação, então ela sai logo depois de conferir). Compra aprovada
    // nasce só com a mensagem, saindo na hora.
    const baseStep = {
      companyId,
      ruleId: createdRule.id,
      templateName: null,
      templateLanguage: null,
      templateVariablesMap: {},
      templateSnapshot: null,
      content: null,
      isActive: true,
    }
    const initialSteps = isRecoveryTrigger(input.gatilho.evento)
      ? [
          { ...baseStep, stepKey: randomUUID(), position: 1, delayMinutes: initialDelay, messageType: 'verify' },
          { ...baseStep, stepKey: initialStepKey, position: 2, delayMinutes: initialDelay, messageType: 'template' },
        ]
      : [
          { ...baseStep, stepKey: initialStepKey, position: 1, delayMinutes: initialDelay, messageType: 'template' },
        ]
    await db.insert(automationSteps).values(initialSteps)
  } catch (stepError) {
    await db
      .delete(automationRules)
      .where(and(eq(automationRules.id, createdRule.id), eq(automationRules.companyId, companyId)))
      .catch(() => {})
    throw stepError
  }

  await writeAutomationAuditEvent(companyId, actor, createdRule.id, 'automation_created', {
    revisao: createdRule.revision,
    plataforma: input.gatilho.plataforma,
    evento: input.gatilho.evento,
    produtos: input.gatilho.produtoIds.length,
  })

  return { id: createdRule.id, revisao: createdRule.revision }
}

export async function getAutomationById(
  companyId: number,
  ruleId: number,
): Promise<AutomationDetailResult> {
  const [rule] = await db
    .select()
    .from(automationRules)
    .where(and(eq(automationRules.id, ruleId), eq(automationRules.companyId, companyId)))
    .limit(1)

  if (!rule) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }

  const productIds = Array.isArray(rule.productIds) ? rule.productIds : []

  const [steps, products, companySettings] = await Promise.all([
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
  ])

  const automacao = rowsToFlowView(rule, steps)
  const quadro = graphForView(rule, automacao.etapas)
  const validationContext = {
    modelos: buildSnapshotsMapFromStepRows(steps),
    produtos: products.map(product => ({
      id: product.id,
      platform: product.platform,
      name: product.name ?? product.externalId,
      variables: product.variables ?? {},
    })),
    whatsappProvider: companySettings.whatsappProvider,
  }
  // Fluxo em grafo (flow_schema_version = 2) é validado com as regras do quadro; fila, exatamente como antes.
  const problemas =
    quadro.versao === 2
      ? validateGraphFlow(quadro.grafo, flowViewToFlowSave(automacao), validationContext)
      : validateFlow(flowViewToFlowSave(automacao), validationContext)

  return {
    automacao,
    problemas,
    somenteLeitura: automacao.status !== 'rascunho',
    grafo: quadro.grafo,
  }
}

export async function saveAutomation(
  companyId: number,
  actor: AutomationActor,
  ruleId: number,
  input: FlowSave,
  // Fatia 12: quando vem do editor em grafo, o plano calculado por planGraphSave (o quadro, a versão 1 ou 2 e as linhas de pergunta).
  // Ausente (API antiga, editor antigo): grava como fila, exatamente como antes, e o desenho salvo é apagado.
  extra?: GraphSaveExtra,
): Promise<AutomationSaveResult> {
  // a) Carrega a regra da empresa e bloqueia edição fora de rascunho
  const [existingRule] = await db
    .select()
    .from(automationRules)
    .where(and(eq(automationRules.id, ruleId), eq(automationRules.companyId, companyId)))
    .limit(1)

  if (!existingRule) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }

  if (existingRule.status !== 'rascunho') {
    throw new AutomationError(
      'NAO_EDITAVEL',
      409,
      'Só rascunho pode ser editado nesta versão.',
    )
  }

  // Fatia 12: automação montada no quadro (versão 2) só é salva com o quadro junto. Um corpo sem "grafo" (aba aberta com a versão antiga
  // da tela) gravaria uma fila por cima e perderia perguntas e linhas em silêncio: recusa, sem gravar nada.
  if (extra === undefined && Number(existingRule.flowSchemaVersion) === 2) {
    throw new AutomationError(
      'QUADRO_NOVO',
      409,
      'Esta automação foi montada no quadro novo. Recarregue a página para editar.',
    )
  }

  const [existingSteps, selectedProducts, companySettings] = await Promise.all([
    db
      .select()
      .from(automationSteps)
      .where(and(eq(automationSteps.ruleId, ruleId), eq(automationSteps.companyId, companyId)))
      .orderBy(asc(automationSteps.position)),
    // b) Confere produtos da empresa e da plataforma escolhida
    validateSelectedProducts(companyId, input.gatilho.plataforma, input.gatilho.produtoIds),
    getCompanyAutomationSettings(companyId),
  ])

  // c) Confere modelos na Meta UMA vez (sem nunca impedir o salvamento do rascunho)
  const templateStepsWithModel = input.etapas.filter(
    (step): step is TemplateStep => step.tipo === 'modelo' && step.modelo !== null,
  )
  const { snapshotsByStepKey, avisos } = await resolveTemplateSnapshots(
    templateStepsWithModel,
    companySettings,
  )

  // Se a Meta não respondeu, mantém a conferência anterior da mesma etapa e do mesmo modelo (com a hora
  // em que foi feita), em vez de apagar um "reprovado" ou "aprovado" já conhecido.
  if (avisos.includes('modelos_nao_conferidos')) {
    for (const step of templateStepsWithModel) {
      const previous = existingSteps.find(row =>
        row.stepKey === step.chave
        && row.templateSnapshot
        && row.templateName === step.modelo?.nome
        && row.templateLanguage === step.modelo?.idioma)
      if (previous?.templateSnapshot) snapshotsByStepKey.set(step.chave, previous.templateSnapshot)
    }
  }

  // d) Converte etapas para formato persistido (position = i + 1, delay acumulado)
  const stepPayloads = [
    ...stepsToDbPayload(input.etapas, snapshotsByStepKey),
    ...(extra?.linhasCondicao ?? []),
  ]

  // e) Grava regra + substituição completa das etapas numa única instrução SQL com trava de revisão
  const sendWindowSql = input.regras.janela
    ? sql`${JSON.stringify(input.regras.janela)}::jsonb`
    : sql`NULL`

  const saveResult = await db.execute<{ revision: number; etapas: number }>(sql`
    WITH upd AS (
      UPDATE automation_rules
      SET
        name = ${input.nome},
        platform = ${input.gatilho.plataforma},
        trigger_event = ${input.gatilho.evento},
        product_ids = ${JSON.stringify(input.gatilho.produtoIds)}::jsonb,
        send_window = ${sendWindowSql},
        stop_on = ${JSON.stringify(input.regras.pararQuando)}::jsonb,
        max_per_contact_24h = ${input.regras.maxPor24h},
        flow_schema_version = ${extra ? extra.schemaVersion : 1}::int,
        flow_graph = ${extra ? JSON.stringify(extra.grafo) : null}::jsonb,
        revision = revision + 1,
        updated_by = ${actor.id},
        updated_at = now()
      WHERE id = ${ruleId}
        AND company_id = ${companyId}
        AND revision = ${input.revisao}
        AND status = 'rascunho'
      RETURNING id, company_id, revision
    ),
    del AS (
      DELETE FROM automation_steps s
      USING upd
      WHERE s.rule_id = upd.id AND s.company_id = upd.company_id
      RETURNING s.id
    ),
    ins AS (
      INSERT INTO automation_steps (
        company_id, rule_id, step_key, position, delay_minutes,
        message_type, template_name, template_language, template_variables_map,
        template_snapshot, content, is_active
      )
      SELECT
        upd.company_id, upd.id, v.step_key, v.position, v.delay_minutes, v.message_type,
        v.template_name, v.template_language, coalesce(v.template_variables_map, '{}'::jsonb),
        v.template_snapshot, v.content, v.is_active
      FROM upd
      CROSS JOIN jsonb_to_recordset(${JSON.stringify(stepPayloads)}::jsonb) AS v(
        step_key uuid,
        position int,
        delay_minutes int,
        message_type text,
        template_name text,
        template_language text,
        template_variables_map jsonb,
        template_snapshot jsonb,
        content text,
        is_active boolean
      )
      RETURNING id
    )
    SELECT upd.revision, (SELECT count(*) FROM ins)::int AS etapas FROM upd
  `)

  const updatedRow = saveResult.rows[0]
  if (!updatedRow) {
    throw new AutomationError(
      'REVISAO',
      409,
      'Esta automação foi alterada em outra aba ou por outra pessoa. Recarregue para ver a versão atual.',
    )
  }

  // f) Recarrega do banco, calcula problemas com os snapshots salvos e audita
  const [[freshRule], freshSteps] = await Promise.all([
    db
      .select()
      .from(automationRules)
      .where(and(eq(automationRules.id, ruleId), eq(automationRules.companyId, companyId)))
      .limit(1),
    db
      .select()
      .from(automationSteps)
      .where(and(eq(automationSteps.ruleId, ruleId), eq(automationSteps.companyId, companyId)))
      .orderBy(asc(automationSteps.position)),
  ])

  if (!freshRule) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }

  const automacao = rowsToFlowView(freshRule, freshSteps)
  const quadro = graphForView(freshRule, automacao.etapas)
  const validationContext = {
    modelos: buildSnapshotsMapFromStepRows(freshSteps),
    produtos: selectedProducts,
    whatsappProvider: companySettings.whatsappProvider,
  }
  const problemas =
    quadro.versao === 2
      ? validateGraphFlow(quadro.grafo, flowViewToFlowSave(automacao), validationContext)
      : validateFlow(flowViewToFlowSave(automacao), validationContext)

  const changedFields = computeChangedFields(existingRule, existingSteps, input)
  if (extra && JSON.stringify(existingRule.flowGraph ?? null) !== JSON.stringify(extra.grafo)) changedFields.push('quadro')
  await writeAutomationAuditEvent(companyId, actor, ruleId, 'automation_saved', {
    revisao: Number(updatedRow.revision),
    campos: changedFields,
    etapas: Number(updatedRow.etapas),
  })

  return { automacao, problemas, avisos, grafo: quadro.grafo }
}

export async function getAutomationCatalog(companyId: number): Promise<AutomationCatalogResult> {
  // A carga a partir dos leads é complementar: se falhar, os produtos já salvos ainda são mostrados.
  await backfillCheckoutProductsFromLeads(companyId).catch(error => {
    console.error(
      'automacoes/catalogo backfill',
      error instanceof Error ? error.message : 'erro desconhecido',
    )
  })

  const [produtos, companySettings] = await Promise.all([
    listCheckoutProducts(companyId),
    getCompanyAutomationSettings(companyId),
  ])

  return {
    plataformas: AUTOMATION_PLATFORMS_CATALOG,
    gatilhos: AUTOMATION_TRIGGERS_CATALOG,
    variaveisLead: LEAD_VARIABLES_CATALOG,
    disponibilidade: VARIABLE_AVAILABILITY,
    avisosPlataforma: PLATFORM_VARIABLE_WARNINGS,
    produtos,
    whatsappProvider: companySettings.whatsappProvider,
    metaConfigurada: companySettings.metaConfigurada,
  }
}
