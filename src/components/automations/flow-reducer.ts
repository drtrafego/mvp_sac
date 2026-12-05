import type { Edge, Node } from '@xyflow/react'
import type { AutomationStatus, AutomationTrigger } from '@/lib/automations/catalog'
import {
  allowedBlockKinds,
  blockLabel,
  canAddBlock,
  countMessages,
  messageNumber,
  type AddBlockKind,
} from '@/lib/automations/flow-steps'
import { defaultFirstStepDelayForTrigger } from '@/lib/automations/mapping'
import type {
  FlowSave,
  FlowView,
  MessageStep,
  Rules,
  Step,
  TemplateSelection,
  Trigger,
} from '@/lib/automations/schemas'

export type WaitUnit = 'min' | 'h' | 'd'

export type FlowFocusTarget =
  | 'gatilho'
  | 'regras'
  | `espera:${string}`
  | `mensagem:${string}`
  | 'fim'

export type FlowSelection = FlowFocusTarget | null

export type EditorStep = Step & {
  unidade: WaitUnit
}

/** Só as etapas que mandam mensagem (modelo ou texto). "Verificar compra" não entra aqui. */
export type EditorMessageStep = MessageStep & {
  unidade: WaitUnit
}

export interface EditorState {
  id: number
  status: AutomationStatus
  revisao: number
  nome: string
  gatilho: Trigger
  regras: Rules
  etapas: EditorStep[]
  selecionado: FlowSelection
  sujo: boolean
  salvando: boolean
  erroSalvar: string | null
}

export interface CatalogProductPlatformRef {
  id: number
  platform: string
}

export type StepPatch =
  | {
      tipo?: undefined
      esperarMinutos?: number
      ativo?: boolean
      modelo?: TemplateSelection | null
      texto?: string
    }
  | {
      tipo: 'modelo'
      esperarMinutos?: number
      ativo?: boolean
      modelo?: TemplateSelection | null
    }
  | {
      tipo: 'texto'
      esperarMinutos?: number
      ativo?: boolean
      texto?: string
    }
  | {
      tipo: 'verificar_compra'
      esperarMinutos?: number
      ativo?: boolean
    }

export type FlowAction =
  | { type: 'CARREGAR'; view: FlowView; selecionar?: FlowSelection }
  | { type: 'RENOMEAR'; nome: string }
  | {
      type: 'MUDAR_GATILHO'
      parcial: Partial<Trigger>
      produtosCatalogo?: readonly CatalogProductPlatformRef[]
    }
  | {
      type: 'MUDAR_REGRAS'
      parcial: Partial<Omit<Rules, 'pararQuando'>> & {
        pararQuando?: Partial<Rules['pararQuando']>
      }
    }
  | {
      // Nome mantido por compatibilidade: adiciona qualquer bloco novo (mensagem com modelo, mensagem de texto ou "Verificar compra").
      type: 'ADICIONAR_MENSAGEM'
      depoisDe: string | null
      tipo: AddBlockKind
      chave?: string
    }
  | {
      // Arrastar bloco no canvas: leva o bloco (com a espera dele) para a posição `indice` (0 = primeiro).
      type: 'MOVER_PARA'
      chave: string
      indice: number
    }
  | {
      type: 'MUDAR_ESPERA'
      chave: string
      valor: number
      unidade: WaitUnit
    }
  | {
      type: 'MUDAR_ETAPA'
      chave: string
      parcial: StepPatch
    }
  | {
      type: 'MOVER'
      chave: string
      direcao: -1 | 1
    }
  | {
      type: 'APAGAR'
      chave: string
    }
  | {
      type: 'SELECIONAR'
      alvo: FlowSelection
    }
  | { type: 'SALVANDO' }
  | { type: 'SALVO'; view: FlowView; enviado?: FlowSave }
  | { type: 'ERRO_SALVAR'; mensagem: string | null }

export const UNIT_TO_MINUTES: Record<WaitUnit, number> = {
  min: 1,
  h: 60,
  d: 1440,
}

export const DEFAULT_NODE_WIDTH = 380
export const TRIGGER_NODE_HEIGHT = 116
export const RULES_NODE_HEIGHT = 116
export const STEP_NODE_HEIGHT = 204
/** Faixa com a alça de arrastar e o botão de apagar, acima da espera. Só existe quando o fluxo é editável. */
export const STEP_TOOLBAR_HEIGHT = 44
/** As duas saídas "Sim: encerra" e "Não: segue" do bloco Verificar compra. */
export const VERIFY_EXTRA_HEIGHT = 56

export function stepNodeHeight(etapa: { tipo: Step['tipo'] }, readOnly: boolean): number {
  return (
    STEP_NODE_HEIGHT +
    (readOnly ? 0 : STEP_TOOLBAR_HEIGHT) +
    (etapa.tipo === 'verificar_compra' ? VERIFY_EXTRA_HEIGHT : 0)
  )
}
export const END_NODE_HEIGHT = 90
export const SIMPLE_EDGE_GAP = 48
export const ADD_EDGE_GAP = 80
export const READONLY_EDGE_GAP = 54
export const CANVAS_PADDING_TOP = 24
export const CANVAS_PADDING_BOTTOM = 48

export type TriggerNodeData = {
  kind: 'trigger'
  nome: string
  gatilho: Trigger
}

export type RulesNodeData = {
  kind: 'rules'
  regras: Rules
  evento: AutomationTrigger
}

export type StepNodeData = {
  kind: 'step'
  step: EditorStep
  index: number
  total: number
  minutosDesdeEvento: number
  /** "Mensagem 2", "Verificar compra" (ver blockLabel). */
  rotulo: string
  /** Número entre as mensagens; null no bloco Verificar compra. */
  numeroMensagem: number | null
  /** Altura reservada no desenho (usada também pela conta do arrastar). */
  altura: number
  /** Fluxo editável: mostra a alça de arrastar e o botão de apagar. */
  editavel: boolean
}

export type EndNodeData = {
  kind: 'end'
  /** Quantidade de MENSAGENS (Verificar compra não conta). */
  totalEtapas: number
  totalBlocos: number
  totalMinutos: number
}

export type TriggerFlowNode = Node<TriggerNodeData, 'trigger'>
export type RulesFlowNode = Node<RulesNodeData, 'rules'>
export type StepFlowNode = Node<StepNodeData, 'step'>
export type EndFlowNode = Node<EndNodeData, 'end'>

export type AutomationFlowNode =
  | TriggerFlowNode
  | RulesFlowNode
  | StepFlowNode
  | EndFlowNode

export type ConnectorEdgeData = {
  showAdd: boolean
  depoisDe: string | null
  afterLabel: string
  /** O que o "+" desta aresta pode oferecer agora (limites e gatilho). */
  podeMensagem: boolean
  podeVerificar: boolean
}

export type AutomationFlowEdge = Edge<ConnectorEdgeData, 'connector'>

export interface FlowLayoutResult {
  nodes: AutomationFlowNode[]
  edges: AutomationFlowEdge[]
  canvasHeight: number
  nodeWidth: number
  focusOrder: FlowFocusTarget[]
  cumulativeDelays: number[]
}

export function inferWaitUnit(minutes: number): WaitUnit {
  if (!Number.isFinite(minutes) || minutes <= 0) return 'min'
  if (minutes % 1440 === 0) return 'd'
  if (minutes % 60 === 0) return 'h'
  return 'min'
}

export function minutesToUnitValue(minutes: number, unit: WaitUnit): number {
  if (!Number.isFinite(minutes) || minutes <= 0) return 0
  return Math.round(minutes / UNIT_TO_MINUTES[unit])
}

export function unitValueToMinutes(value: number, unit: WaitUnit): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.max(0, Math.round(value) * UNIT_TO_MINUTES[unit])
}

export function computeCumulativeDelays(
  etapas: readonly Pick<Step, 'esperarMinutos'>[],
): number[] {
  const result: number[] = []
  let accumulated = 0
  for (const step of etapas) {
    accumulated += Math.max(0, Math.round(step.esperarMinutos))
    result.push(accumulated)
  }
  return result
}

function cloneStepAsEditorStep(
  step: Step,
  preservedUnit?: WaitUnit,
): EditorStep {
  const unidade = preservedUnit ?? inferWaitUnit(step.esperarMinutos)
  if (step.tipo === 'verificar_compra') {
    return {
      chave: step.chave,
      esperarMinutos: step.esperarMinutos,
      ativo: step.ativo,
      tipo: 'verificar_compra',
      unidade,
    }
  }
  if (step.tipo === 'modelo') {
    return {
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
      unidade,
    }
  }
  return {
    chave: step.chave,
    esperarMinutos: step.esperarMinutos,
    ativo: step.ativo,
    tipo: 'texto',
    texto: step.texto,
    unidade,
  }
}

export function fromApiFlow(
  view: FlowView,
  selecionar: FlowSelection = null,
): EditorState {
  return {
    id: view.id,
    status: view.status,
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
      pararQuando: {
        pagamento: view.regras.pararQuando.pagamento,
        reembolso: view.regras.pararQuando.reembolso,
        resposta: view.regras.pararQuando.resposta,
      },
      maxPor24h: view.regras.maxPor24h,
    },
    etapas: view.etapas.map(step => cloneStepAsEditorStep(step)),
    selecionado: selecionar,
    sujo: false,
    salvando: false,
    erroSalvar: null,
  }
}

export function toApiFlow(state: EditorState): FlowSave {
  return {
    revisao: state.revisao,
    nome: state.nome,
    gatilho: {
      plataforma: state.gatilho.plataforma,
      evento: state.gatilho.evento,
      produtoIds: [...state.gatilho.produtoIds],
    },
    regras: {
      janela: state.regras.janela
        ? {
            dias: [...state.regras.janela.dias],
            inicio: state.regras.janela.inicio,
            fim: state.regras.janela.fim,
          }
        : null,
      pararQuando: {
        pagamento: state.regras.pararQuando.pagamento,
        reembolso: state.regras.pararQuando.reembolso,
        resposta: state.regras.pararQuando.resposta,
      },
      maxPor24h: state.regras.maxPor24h,
    },
    etapas: state.etapas.map<Step>(step =>
      step.tipo === 'verificar_compra'
        ? {
            chave: step.chave,
            esperarMinutos: step.esperarMinutos,
            ativo: step.ativo,
            tipo: 'verificar_compra',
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

export function createEmptyEditorState(id = 0): EditorState {
  return {
    id,
    status: 'rascunho',
    revisao: 1,
    nome: '',
    gatilho: {
      plataforma: null,
      evento: 'boleto_gerado',
      produtoIds: [],
    },
    regras: {
      janela: null,
      pararQuando: {
        pagamento: false,
        reembolso: true,
        resposta: false,
      },
      maxPor24h: 2,
    },
    etapas: [],
    selecionado: null,
    sujo: false,
    salvando: false,
    erroSalvar: null,
  }
}

function isSelectionValidForSteps(
  selecionado: FlowSelection,
  etapas: readonly EditorStep[],
): boolean {
  if (
    selecionado === null ||
    selecionado === 'gatilho' ||
    selecionado === 'regras' ||
    selecionado === 'fim'
  ) {
    return true
  }
  const key = selecionado.startsWith('espera:')
    ? selecionado.slice('espera:'.length)
    : selecionado.startsWith('mensagem:')
      ? selecionado.slice('mensagem:'.length)
      : ''
  return etapas.some(step => step.chave === key)
}

function generateStepKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  // Fallback RFC 4122 v4 apenas se crypto.randomUUID não existir no ambiente
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => {
    const rand = Math.floor(Math.random() * 16)
    const value = char === 'x' ? rand : (rand & 0x3) | 0x8
    return value.toString(16)
  })
}

export function flowReducer(state: EditorState, action: FlowAction): EditorState {
  switch (action.type) {
    case 'CARREGAR': {
      return fromApiFlow(action.view, action.selecionar ?? null)
    }

    case 'RENOMEAR': {
      if (action.nome === state.nome) return state
      return {
        ...state,
        nome: action.nome,
        sujo: true,
        erroSalvar: null,
      }
    }

    case 'MUDAR_GATILHO': {
      const nextPlatform =
        action.parcial.plataforma !== undefined
          ? action.parcial.plataforma
          : state.gatilho.plataforma
      const nextEvent =
        action.parcial.evento !== undefined
          ? action.parcial.evento
          : state.gatilho.evento
      let nextProductIds =
        action.parcial.produtoIds !== undefined
          ? [...action.parcial.produtoIds]
          : [...state.gatilho.produtoIds]

      const platformChanged =
        action.parcial.plataforma !== undefined &&
        action.parcial.plataforma !== state.gatilho.plataforma

      if (platformChanged && nextPlatform !== null && nextProductIds.length > 0) {
        if (action.produtosCatalogo) {
          const platformByProductId = new Map(
            action.produtosCatalogo.map(product => [product.id, product.platform]),
          )
          nextProductIds = nextProductIds.filter(
            productId => platformByProductId.get(productId) === nextPlatform,
          )
        } else if (action.parcial.produtoIds === undefined) {
          nextProductIds = []
        }
      }

      // Fatia 11: trocar o evento NÃO muda mais "A pessoa pagar". A opção é da pessoa e o aviso de
      // "Sem Verificar compra" cobre o resto. (Antes o evento ligava e desligava a opção sozinho.)
      return {
        ...state,
        gatilho: {
          plataforma: nextPlatform,
          evento: nextEvent,
          produtoIds: nextProductIds,
        },
        sujo: true,
        erroSalvar: null,
      }
    }

    case 'MUDAR_REGRAS': {
      const nextJanela =
        action.parcial.janela !== undefined
          ? action.parcial.janela
            ? {
                dias: [...action.parcial.janela.dias],
                inicio: action.parcial.janela.inicio,
                fim: action.parcial.janela.fim,
              }
            : null
          : state.regras.janela

      const nextPararQuando = action.parcial.pararQuando
        ? {
            ...state.regras.pararQuando,
            ...action.parcial.pararQuando,
          }
        : state.regras.pararQuando

      const nextMax =
        action.parcial.maxPor24h !== undefined
          ? action.parcial.maxPor24h
          : state.regras.maxPor24h

      return {
        ...state,
        regras: {
          janela: nextJanela,
          pararQuando: nextPararQuando,
          maxPor24h: nextMax,
        },
        sujo: true,
        erroSalvar: null,
      }
    }

    case 'ADICIONAR_MENSAGEM': {
      if (!canAddBlock(state.etapas, action.tipo, state.gatilho.evento)) return state

      const chave = action.chave ?? generateStepKey()
      let insertIndex = 0
      if (action.depoisDe !== null) {
        const foundIndex = state.etapas.findIndex(step => step.chave === action.depoisDe)
        insertIndex = foundIndex >= 0 ? foundIndex + 1 : state.etapas.length
      }

      const isFirstPosition = insertIndex === 0
      // Mensagem logo depois de "Verificar compra" nasce com espera 0: confere e, se não comprou, segue na hora.
      const depoisDeVerificar =
        insertIndex > 0 && state.etapas[insertIndex - 1]?.tipo === 'verificar_compra'
      const esperarMinutos = isFirstPosition
        ? defaultFirstStepDelayForTrigger(state.gatilho.evento)
        : action.tipo !== 'verificar' && depoisDeVerificar
          ? 0
          : 1440
      const unidade: WaitUnit = isFirstPosition || esperarMinutos === 0 ? 'min' : 'd'

      const newStep: EditorStep =
        action.tipo === 'verificar'
          ? {
              chave,
              esperarMinutos,
              ativo: true,
              tipo: 'verificar_compra',
              unidade,
            }
          : action.tipo === 'modelo'
          ? {
              chave,
              esperarMinutos,
              ativo: true,
              tipo: 'modelo',
              modelo: null,
              unidade,
            }
          : {
              chave,
              esperarMinutos,
              ativo: true,
              tipo: 'texto',
              texto: '',
              unidade,
            }

      const nextEtapas = [
        ...state.etapas.slice(0, insertIndex),
        newStep,
        ...state.etapas.slice(insertIndex),
      ]

      return {
        ...state,
        etapas: nextEtapas,
        selecionado: `mensagem:${chave}`,
        sujo: true,
        erroSalvar: null,
      }
    }

    case 'MUDAR_ESPERA': {
      const index = state.etapas.findIndex(step => step.chave === action.chave)
      if (index === -1) return state

      const esperarMinutos = unitValueToMinutes(action.valor, action.unidade)
      const current = state.etapas[index]
      if (
        current.esperarMinutos === esperarMinutos &&
        current.unidade === action.unidade
      ) {
        return state
      }

      const nextEtapas = state.etapas.map((step, i) =>
        i === index
          ? {
              ...step,
              esperarMinutos,
              unidade: action.unidade,
            }
          : step,
      )

      return {
        ...state,
        etapas: nextEtapas,
        sujo: true,
        erroSalvar: null,
      }
    }

    case 'MUDAR_ETAPA': {
      const index = state.etapas.findIndex(step => step.chave === action.chave)
      if (index === -1) return state

      const current = state.etapas[index]
      // O tipo do bloco não muda por edição: Verificar compra continua Verificar compra e mensagem continua mensagem.
      if (
        action.parcial.tipo !== undefined &&
        (action.parcial.tipo === 'verificar_compra') !== (current.tipo === 'verificar_compra')
      ) {
        return state
      }
      const nextAtivo =
        action.parcial.ativo !== undefined ? action.parcial.ativo : current.ativo
      const nextEsperarMinutos =
        action.parcial.esperarMinutos !== undefined
          ? Math.max(0, Math.round(action.parcial.esperarMinutos))
          : current.esperarMinutos

      let updated: EditorStep

      if (current.tipo === 'verificar_compra') {
        updated = {
          ...current,
          esperarMinutos: nextEsperarMinutos,
          ativo: nextAtivo,
        }
      } else if (action.parcial.tipo === 'modelo') {
        const nextModelo =
          action.parcial.modelo !== undefined
            ? action.parcial.modelo
            : current.tipo === 'modelo'
              ? current.modelo
              : null
        updated = {
          chave: current.chave,
          esperarMinutos: nextEsperarMinutos,
          ativo: nextAtivo,
          unidade: current.unidade,
          tipo: 'modelo',
          modelo: nextModelo
            ? {
                nome: nextModelo.nome,
                idioma: nextModelo.idioma,
                variaveis: { ...nextModelo.variaveis },
              }
            : null,
        }
      } else if (action.parcial.tipo === 'texto') {
        const nextTexto =
          action.parcial.texto !== undefined
            ? action.parcial.texto
            : current.tipo === 'texto'
              ? current.texto
              : ''
        updated = {
          chave: current.chave,
          esperarMinutos: nextEsperarMinutos,
          ativo: nextAtivo,
          unidade: current.unidade,
          tipo: 'texto',
          texto: nextTexto,
        }
      } else if (current.tipo === 'modelo') {
        const nextModelo =
          'modelo' in action.parcial && action.parcial.modelo !== undefined
            ? action.parcial.modelo
            : current.modelo
        updated = {
          ...current,
          esperarMinutos: nextEsperarMinutos,
          ativo: nextAtivo,
          modelo: nextModelo
            ? {
                nome: nextModelo.nome,
                idioma: nextModelo.idioma,
                variaveis: { ...nextModelo.variaveis },
              }
            : null,
        }
      } else {
        updated = {
          ...current,
          esperarMinutos: nextEsperarMinutos,
          ativo: nextAtivo,
          texto:
            'texto' in action.parcial && action.parcial.texto !== undefined
              ? action.parcial.texto
              : current.texto,
        }
      }

      const nextEtapas = state.etapas.map((step, i) => (i === index ? updated : step))

      return {
        ...state,
        etapas: nextEtapas,
        sujo: true,
        erroSalvar: null,
      }
    }

    case 'MOVER': {
      const index = state.etapas.findIndex(step => step.chave === action.chave)
      if (index === -1) return state

      const targetIndex = index + action.direcao
      if (targetIndex < 0 || targetIndex >= state.etapas.length) return state

      const nextEtapas = [...state.etapas]
      const [moved] = nextEtapas.splice(index, 1)
      nextEtapas.splice(targetIndex, 0, moved)

      return {
        ...state,
        etapas: nextEtapas,
        sujo: true,
        erroSalvar: null,
      }
    }

    case 'MOVER_PARA': {
      const index = state.etapas.findIndex(step => step.chave === action.chave)
      if (index === -1 || !Number.isFinite(action.indice)) return state

      const alvo = Math.max(0, Math.min(state.etapas.length - 1, Math.trunc(action.indice)))
      if (alvo === index) return state

      const nextEtapas = [...state.etapas]
      const [moved] = nextEtapas.splice(index, 1)
      nextEtapas.splice(alvo, 0, moved)

      return {
        ...state,
        etapas: nextEtapas,
        sujo: true,
        erroSalvar: null,
      }
    }

    case 'APAGAR': {
      const index = state.etapas.findIndex(step => step.chave === action.chave)
      if (index === -1) return state

      const nextEtapas = state.etapas.filter(step => step.chave !== action.chave)
      let nextSelecionado = state.selecionado

      if (
        state.selecionado === `mensagem:${action.chave}` ||
        state.selecionado === `espera:${action.chave}`
      ) {
        if (nextEtapas.length === 0) {
          nextSelecionado = 'regras'
        } else {
          const neighbor = nextEtapas[Math.min(index, nextEtapas.length - 1)]
          nextSelecionado = `mensagem:${neighbor.chave}`
        }
      }

      return {
        ...state,
        etapas: nextEtapas,
        selecionado: nextSelecionado,
        sujo: true,
        erroSalvar: null,
      }
    }

    case 'SELECIONAR': {
      if (state.selecionado === action.alvo) return state
      return {
        ...state,
        selecionado: action.alvo,
      }
    }

    case 'SALVANDO': {
      return {
        ...state,
        salvando: true,
        erroSalvar: null,
      }
    }

    case 'SALVO': {
      // Se a pessoa editou enquanto o salvamento rodava, o que está na tela é mais novo que o que foi
      // enviado: mantém as edições, só atualiza a revisão e continua com "alterações não salvas".
      if (action.enviado) {
        const sentNow = JSON.stringify({ ...toApiFlow(state), revisao: 0 })
        const sentBefore = JSON.stringify({ ...action.enviado, revisao: 0 })
        if (sentNow !== sentBefore) {
          return {
            ...state,
            revisao: action.view.revisao,
            status: action.view.status,
            sujo: true,
            salvando: false,
            erroSalvar: null,
          }
        }
      }
      const existingUnits = new Map(
        state.etapas.map(step => [
          step.chave,
          { unidade: step.unidade, esperarMinutos: step.esperarMinutos },
        ]),
      )

      const fresh = fromApiFlow(action.view, state.selecionado)
      const etapasWithPreservedUnits = fresh.etapas.map(step => {
        const previous = existingUnits.get(step.chave)
        if (previous && previous.esperarMinutos === step.esperarMinutos) {
          return { ...step, unidade: previous.unidade }
        }
        return step
      })

      return {
        ...fresh,
        etapas: etapasWithPreservedUnits,
        selecionado: isSelectionValidForSteps(state.selecionado, etapasWithPreservedUnits)
          ? state.selecionado
          : null,
        sujo: false,
        salvando: false,
        erroSalvar: null,
      }
    }

    case 'ERRO_SALVAR': {
      return {
        ...state,
        salvando: false,
        erroSalvar: action.mensagem,
      }
    }

    default:
      return state
  }
}

/**
 * Calcula posições verticais determinísticas de todos os nós (Gatilho, Regras de envio,
 * Esperar+Mensagem × N, Fim), arestas com o botão "+", altura do canvas e ordem de foco
 * por teclado para o canvas do @xyflow/react.
 */
export function computeFlowLayout(
  state: EditorState,
  options?: {
    nodeWidth?: number
    readOnly?: boolean
  },
): FlowLayoutResult {
  const nodeWidth = options?.nodeWidth ?? DEFAULT_NODE_WIDTH
  const readOnly = options?.readOnly ?? state.status !== 'rascunho'
  const permitidos = allowedBlockKinds(state.etapas, state.gatilho.evento)
  const canAddStep = !readOnly && (permitidos.mensagem || permitidos.verificar)
  const edgeGap = canAddStep ? ADD_EDGE_GAP : READONLY_EDGE_GAP
  const cumulativeDelays = computeCumulativeDelays(state.etapas)
  const totalMinutos =
    cumulativeDelays.length > 0 ? cumulativeDelays[cumulativeDelays.length - 1] : 0

  const nodes: AutomationFlowNode[] = []
  const edges: AutomationFlowEdge[] = []
  const focusOrder: FlowFocusTarget[] = ['gatilho', 'regras']

  let cursorY = 0

  // 1. Gatilho
  nodes.push({
    id: 'gatilho',
    type: 'trigger',
    position: { x: 0, y: cursorY },
    style: { width: nodeWidth },
    draggable: false,
    selectable: false,
    connectable: false,
    data: {
      kind: 'trigger',
      nome: state.nome,
      gatilho: state.gatilho,
    },
  })
  cursorY += TRIGGER_NODE_HEIGHT + SIMPLE_EDGE_GAP

  // 2. Regras de envio
  nodes.push({
    id: 'regras',
    type: 'rules',
    position: { x: 0, y: cursorY },
    style: { width: nodeWidth },
    draggable: false,
    selectable: false,
    connectable: false,
    data: {
      kind: 'rules',
      regras: state.regras,
      evento: state.gatilho.evento,
    },
  })

  edges.push({
    id: 'edge:gatilho->regras',
    source: 'gatilho',
    target: 'regras',
    type: 'connector',
    focusable: false,
    selectable: false,
    data: {
      showAdd: false,
      depoisDe: null,
      afterLabel: 'Gatilho',
      podeMensagem: false,
      podeVerificar: false,
    },
  })

  cursorY += RULES_NODE_HEIGHT + edgeGap

  let previousNodeId = 'regras'
  let previousStepKey: string | null = null
  let previousLabel = 'Regras de envio'

  // 3. Blocos (Esperar + Mensagem, ou Esperar + Verificar compra)
  for (let index = 0; index < state.etapas.length; index++) {
    const step = state.etapas[index]
    const nodeId = `step:${step.chave}`
    const altura = stepNodeHeight(step, readOnly)
    const rotulo = blockLabel(state.etapas, index)

    nodes.push({
      id: nodeId,
      type: 'step',
      position: { x: 0, y: cursorY },
      style: { width: nodeWidth },
      // Só a alça (.flow-drag-handle) arrasta: o resto do bloco continua clicável e a página rola no celular.
      draggable: !readOnly,
      dragHandle: '.flow-drag-handle',
      selectable: false,
      connectable: false,
      data: {
        kind: 'step',
        step,
        index,
        total: state.etapas.length,
        minutosDesdeEvento: cumulativeDelays[index],
        rotulo,
        numeroMensagem: messageNumber(state.etapas, index),
        altura,
        editavel: !readOnly,
      },
    })

    edges.push({
      id: `edge:${previousNodeId}->${nodeId}`,
      source: previousNodeId,
      target: nodeId,
      type: 'connector',
      focusable: false,
      selectable: false,
      data: {
        showAdd: canAddStep,
        depoisDe: previousStepKey,
        afterLabel: previousLabel,
        podeMensagem: canAddStep && permitidos.mensagem,
        podeVerificar: canAddStep && permitidos.verificar,
      },
    })

    focusOrder.push(`espera:${step.chave}`, `mensagem:${step.chave}`)

    cursorY += altura + edgeGap
    previousNodeId = nodeId
    previousStepKey = step.chave
    previousLabel = rotulo
  }

  // 4. Fim
  nodes.push({
    id: 'fim',
    type: 'end',
    position: { x: 0, y: cursorY },
    style: { width: nodeWidth },
    draggable: false,
    selectable: false,
    connectable: false,
    data: {
      kind: 'end',
      totalEtapas: countMessages(state.etapas),
      totalBlocos: state.etapas.length,
      totalMinutos,
    },
  })

  edges.push({
    id: `edge:${previousNodeId}->fim`,
    source: previousNodeId,
    target: 'fim',
    type: 'connector',
    focusable: false,
    selectable: false,
    data: {
      showAdd: canAddStep,
      depoisDe: previousStepKey,
      afterLabel: previousLabel,
      podeMensagem: canAddStep && permitidos.mensagem,
      podeVerificar: canAddStep && permitidos.verificar,
    },
  })

  focusOrder.push('fim')

  const canvasHeight = Math.max(
    520,
    CANVAS_PADDING_TOP + cursorY + END_NODE_HEIGHT + CANVAS_PADDING_BOTTOM,
  )

  return {
    nodes,
    edges,
    canvasHeight,
    nodeWidth,
    focusOrder,
    cumulativeDelays,
  }
}
