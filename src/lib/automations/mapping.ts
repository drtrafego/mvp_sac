import {
  AUTOMATION_PLATFORMS,
  AUTOMATION_STATUSES,
  AUTOMATION_TRIGGERS,
  isRecoveryTrigger,
  type AutomationPlatform,
  type AutomationStatus,
  type AutomationTrigger,
} from './catalog'
import {
  MAX_FLOW_STEPS,
  MAX_TOTAL_DELAY_MINUTES,
  type AutomationTemplateSnapshot,
  type CheckedTemplateSummary,
  type FlowSave,
  type FlowStepView,
  type FlowView,
  type SendWindow,
  type Step,
  type StopOn,
} from './schemas'

export interface AutomationRuleRow {
  id: number
  companyId: number
  name: string
  platform: string | null
  triggerEvent: string
  productIds: number[] | null
  status: string
  sendWindow: SendWindow | null
  stopOn: StopOn | null
  maxPerContact24h: number
  version: number
  revision: number
  createdBy?: string | null
  updatedBy?: string | null
  activatedBy?: string | null
  activatedAt?: Date | string | null
  pausedBy?: string | null
  pausedAt?: Date | string | null
  archivedAt?: Date | string | null
  createdAt: Date | string
  updatedAt: Date | string
}

export interface AutomationStepRow {
  id?: number
  companyId?: number
  ruleId?: number
  stepKey: string
  position: number
  delayMinutes: number
  messageType: string
  templateName: string | null
  templateLanguage: string | null
  templateVariablesMap: Record<string, string> | null
  templateSnapshot: AutomationTemplateSnapshot | null
  content: string | null
  isActive: boolean
}

export interface AutomationStepDbPayload {
  step_key: string
  position: number
  delay_minutes: number
  message_type: 'template' | 'text' | 'verify'
  template_name: string | null
  template_language: string | null
  template_variables_map: Record<string, string>
  template_snapshot: AutomationTemplateSnapshot | null
  content: string | null
  is_active: boolean
}

export function templateMapKey(nome: string, idioma: string): string {
  return `${nome}|${idioma}`
}

export function defaultStopOnForTrigger(trigger: AutomationTrigger): StopOn {
  return {
    // Fatia 11: nada escondido. "Parar quando a pessoa pagar" é uma opção visível e começa DESLIGADA; quem confere é o bloco "Verificar compra".
    pagamento: false,
    reembolso: true,
    resposta: false,
  }
}

export function defaultFirstStepDelayForTrigger(trigger: AutomationTrigger): number {
  return isRecoveryTrigger(trigger) ? 30 : 0
}

/**
 * Converte intervalos relativos (como a pessoa configura na tela: "30 min, depois 1 dia")
 * em atrasos acumulados a partir do evento (como fica gravado em automation_steps.delay_minutes).
 */
export function relativeToCumulativeDelays(relativeDelays: readonly number[]): number[] {
  const result: number[] = []
  let accumulated = 0

  for (const minutes of relativeDelays) {
    if (!Number.isInteger(minutes) || minutes < 0) {
      throw new RangeError('Cada intervalo de espera precisa ser um número inteiro não negativo.')
    }
    accumulated += minutes
    if (accumulated > MAX_TOTAL_DELAY_MINUTES) {
      throw new RangeError('O atraso acumulado passa do limite de 30 dias (43200 minutos).')
    }
    result.push(accumulated)
  }

  return result
}

/**
 * Converte atrasos acumulados (a partir do evento) de volta para intervalos relativos
 * entre uma mensagem e a anterior.
 */
export function cumulativeToRelativeDelays(cumulativeDelays: readonly number[]): number[] {
  const result: number[] = []
  let previous = 0

  for (const cumulative of cumulativeDelays) {
    if (!Number.isInteger(cumulative) || cumulative < 0) {
      throw new RangeError('Cada atraso acumulado precisa ser um número inteiro não negativo.')
    }
    const delta = Math.max(0, cumulative - previous)
    result.push(delta)
    previous = cumulative
  }

  return result
}

export function formatDurationPtBr(totalMinutes: number): string {
  if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) return '0 min'
  const rounded = Math.round(totalMinutes)
  const days = Math.floor(rounded / 1440)
  const hours = Math.floor((rounded % 1440) / 60)
  const minutes = rounded % 60

  const parts: string[] = []
  if (days > 0) parts.push(`${days} ${days === 1 ? 'dia' : 'dias'}`)
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? 'hora' : 'horas'}`)
  if (minutes > 0) parts.push(`${minutes} min`)

  if (parts.length === 0) return '0 min'
  if (parts.length === 1) return parts[0]
  if (parts.length === 2) return `${parts[0]} e ${parts[1]}`
  return `${parts[0]}, ${parts[1]} e ${parts[2]}`
}

export function summarizeStepDelays(relativeDelays: readonly number[]): string {
  return relativeDelays.map(formatDurationPtBr).join(', ')
}

export function toCheckedTemplateSummary(
  snapshot: AutomationTemplateSnapshot | null | undefined,
): CheckedTemplateSummary | null {
  if (!snapshot) return null
  return {
    status: snapshot.status,
    categoria: snapshot.category ?? null,
    corpo: snapshot.body ?? null,
    rodape: snapshot.footer ?? null,
    conferidoEm: snapshot.checkedAt ?? null,
  }
}

export function stepsToDbPayload(
  etapas: readonly Step[],
  snapshotsByStepKey?: ReadonlyMap<string, AutomationTemplateSnapshot | null>,
): AutomationStepDbPayload[] {
  if (etapas.length > MAX_FLOW_STEPS) {
    throw new RangeError(`No máximo ${MAX_FLOW_STEPS} blocos por automação.`)
  }

  const cumulativeDelays = relativeToCumulativeDelays(etapas.map(step => step.esperarMinutos))

  return etapas.map((step, index) => {
    const base = {
      step_key: step.chave,
      position: index + 1,
      delay_minutes: cumulativeDelays[index],
      is_active: step.ativo,
    }

    if (step.tipo === 'verificar_compra') {
      return {
        ...base,
        message_type: 'verify',
        template_name: null,
        template_language: null,
        template_variables_map: {},
        template_snapshot: null,
        content: null,
      }
    }

    if (step.tipo === 'modelo') {
      return {
        ...base,
        message_type: 'template',
        template_name: step.modelo ? step.modelo.nome : null,
        template_language: step.modelo ? step.modelo.idioma : null,
        template_variables_map: step.modelo ? { ...step.modelo.variaveis } : {},
        template_snapshot: step.modelo
          ? (snapshotsByStepKey?.get(step.chave) ?? null)
          : null,
        content: null,
      }
    }

    return {
      ...base,
      message_type: 'text',
      template_name: null,
      template_language: null,
      template_variables_map: {},
      template_snapshot: null,
      content: step.texto,
    }
  })
}

function toIsoString(value: Date | string): string {
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString()
}

function normalizePlatform(value: string | null): AutomationPlatform | null {
  if (value === null) return null
  return (AUTOMATION_PLATFORMS as readonly string[]).includes(value)
    ? (value as AutomationPlatform)
    : null
}

function normalizeTrigger(value: string): AutomationTrigger {
  return (AUTOMATION_TRIGGERS as readonly string[]).includes(value)
    ? (value as AutomationTrigger)
    : 'boleto_gerado'
}

function normalizeStatus(value: string): AutomationStatus {
  return (AUTOMATION_STATUSES as readonly string[]).includes(value)
    ? (value as AutomationStatus)
    : 'rascunho'
}

export function sortStepRowsByPosition<T extends Pick<AutomationStepRow, 'position'>>(
  steps: readonly T[],
): T[] {
  return [...steps].sort((a, b) => a.position - b.position)
}

export function rowsToFlowView(
  rule: AutomationRuleRow,
  steps: readonly AutomationStepRow[],
): FlowView {
  if (steps.length > MAX_FLOW_STEPS) {
    throw new RangeError(`No máximo ${MAX_FLOW_STEPS} blocos por automação.`)
  }

  // Fatia 12: as linhas de pergunta (message_type 'condition') existem só para o motor de grafo. O fluxo que o resto do sistema lê
  // (validação, simulação, editor em fila) é o "espelho" sem elas.
  const orderedSteps = sortStepRowsByPosition(steps).filter(row => row.messageType !== 'condition')
  const relativeDelays = cumulativeToRelativeDelays(orderedSteps.map(step => step.delayMinutes))
  const triggerEvent = normalizeTrigger(rule.triggerEvent)

  const etapas: FlowStepView[] = orderedSteps.map((row, index) => {
    const esperarMinutos = relativeDelays[index]
    const ativo = Boolean(row.isActive)

    if (row.messageType === 'verify') {
      return {
        chave: row.stepKey,
        esperarMinutos,
        ativo,
        tipo: 'verificar_compra',
        minutosDesdeEvento: row.delayMinutes,
        modeloConferido: null,
      }
    }

    if (row.messageType === 'text') {
      return {
        chave: row.stepKey,
        esperarMinutos,
        ativo,
        tipo: 'texto',
        texto: row.content ?? '',
        minutosDesdeEvento: row.delayMinutes,
        modeloConferido: null,
      }
    }

    return {
      chave: row.stepKey,
      esperarMinutos,
      ativo,
      tipo: 'modelo',
      modelo:
        row.templateName && row.templateLanguage
          ? {
              nome: row.templateName,
              idioma: row.templateLanguage,
              variaveis: { ...(row.templateVariablesMap ?? {}) },
            }
          : null,
      minutosDesdeEvento: row.delayMinutes,
      modeloConferido: toCheckedTemplateSummary(row.templateSnapshot),
    }
  })

  return {
    id: rule.id,
    status: normalizeStatus(rule.status),
    revisao: rule.revision,
    nome: rule.name,
    gatilho: {
      plataforma: normalizePlatform(rule.platform),
      evento: triggerEvent,
      produtoIds: Array.isArray(rule.productIds) ? [...rule.productIds] : [],
    },
    regras: {
      janela: rule.sendWindow
        ? {
            dias: [...rule.sendWindow.dias],
            inicio: rule.sendWindow.inicio,
            fim: rule.sendWindow.fim,
          }
        : null,
      pararQuando: rule.stopOn
        ? {
            pagamento: Boolean(rule.stopOn.pagamento),
            reembolso: Boolean(rule.stopOn.reembolso),
            resposta: Boolean(rule.stopOn.resposta),
          }
        : defaultStopOnForTrigger(triggerEvent),
      maxPor24h: rule.maxPerContact24h,
    },
    etapas,
    criadoEm: toIsoString(rule.createdAt),
    atualizadoEm: toIsoString(rule.updatedAt),
  }
}

export function flowViewToFlowSave(view: FlowView): FlowSave {
  return {
    revisao: view.revisao,
    nome: view.nome,
    gatilho: {
      plataforma: view.gatilho.plataforma,
      evento: view.gatilho.evento,
      produtoIds: [...view.gatilho.produtoIds],
    },
    regras: {
      janela: view.regras.janela
        ? {
            dias: [...view.regras.janela.dias],
            inicio: view.regras.janela.inicio,
            fim: view.regras.janela.fim,
          }
        : null,
      pararQuando: { ...view.regras.pararQuando },
      maxPor24h: view.regras.maxPor24h,
    },
    etapas: view.etapas.map<Step>(step =>
      step.tipo === 'verificar_compra'
        ? {
            chave: step.chave,
            esperarMinutos: step.esperarMinutos,
            ativo: step.ativo,
            tipo: 'verificar_compra' as const,
          }
        : step.tipo === 'modelo'
        ? {
            chave: step.chave,
            esperarMinutos: step.esperarMinutos,
            ativo: step.ativo,
            tipo: 'modelo',
            modelo: step.modelo
              ? {
                  nome: step.modelo.nome,
                  idioma: step.modelo.idioma,
                  variaveis: { ...step.modelo.variaveis },
                }
              : null,
          }
        : {
            chave: step.chave,
            esperarMinutos: step.esperarMinutos,
            ativo: step.ativo,
            tipo: 'texto',
            texto: step.texto,
          },
    ),
  }
}

export function buildSnapshotsMapFromStepRows(
  steps: readonly Pick<
    AutomationStepRow,
    'messageType' | 'templateName' | 'templateLanguage' | 'templateSnapshot'
  >[],
): Map<string, AutomationTemplateSnapshot | null> {
  const snapshots = new Map<string, AutomationTemplateSnapshot | null>()

  for (const step of steps) {
    if (step.messageType !== 'template' || !step.templateName || !step.templateLanguage) continue
    const key = templateMapKey(step.templateName, step.templateLanguage)
    const current = snapshots.get(key)
    if (!current && step.templateSnapshot) {
      snapshots.set(key, step.templateSnapshot)
    } else if (!snapshots.has(key)) {
      snapshots.set(key, step.templateSnapshot ?? null)
    }
  }

  return snapshots
}
