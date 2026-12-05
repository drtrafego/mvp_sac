// Estado do editor em GRAFO (fatia 12). Módulo PURO (sem React, sem @xyflow/react): testável em T1 e T3 sem a biblioteca do quadro.
// Compõe o flowReducer existente (nome, gatilho, regras e CONTEÚDO das mensagens) com o grafo (blocos soltos, posições e linhas).
import { canAddBlock } from '@/lib/automations/flow-steps'
import {
  GATILHO_KEY,
  LAYOUT,
  addNode,
  autoLayout,
  canAddKind,
  connect,
  disconnect,
  moveNode,
  nodeByKey,
  normalizeTagInput,
  removeNode,
  setCondition,
  setWait,
  type Graph,
  type GraphCondition,
  type GraphNode,
  type HandleId,
  type WaitUnit,
} from '@/lib/automations/flow-graph'
import { unitValueToMinutes } from './flow-reducer'
import {
  createEmptyEditorState,
  flowReducer,
  toApiFlow,
  type EditorState,
  type EditorStep,
  type FlowAction,
  type FlowSelection,
} from './flow-reducer'
import type { FlowSave, FlowView } from '@/lib/automations/schemas'
import type { FlowSaveV2 } from '@/lib/automations/graph-save'

export type AddGraphKind = 'modelo' | 'texto' | 'verificar' | 'espera' | 'respondeu' | 'tem_tag'

export interface GraphEditorState {
  base: EditorState
  grafo: Graph
  /** Frase curta sobre a última ligação recusada ou trocada. Some sozinha na tela. */
  aviso: string | null
}

export type GraphAction =
  | FlowAction
  | { type: 'GRAFO_CARREGAR'; view: FlowView; grafo: Graph; selecionar?: FlowSelection }
  | {
      type: 'GRAFO_ADICIONAR'
      tipo: AddGraphKind
      chave: string
      x: number
      y: number
      /** Quando a pessoa arrasta uma linha até o vazio ou toca em "+ depois deste", o bloco novo já nasce ligado a esta saída. */
      ligarDe?: { de: string; saida: HandleId }
    }
  | { type: 'GRAFO_MOVER'; chave: string; x: number; y: number }
  | { type: 'GRAFO_CONECTAR'; de: string; saida: HandleId; para: string }
  | { type: 'GRAFO_DESCONECTAR'; id: string }
  | { type: 'GRAFO_APAGAR'; chave: string }
  | { type: 'GRAFO_ESPERA'; chave: string; valor: number; unidade: WaitUnit }
  | { type: 'GRAFO_CONDICAO'; chave: string; condicao: GraphCondition }
  | { type: 'GRAFO_ORGANIZAR' }
  | { type: 'GRAFO_SALVO'; view: FlowView; grafo: Graph; enviado: FlowSave; grafoEnviado: Graph }
  | { type: 'GRAFO_AVISO_LIMPAR' }

export function emptyGraph(): Graph {
  return {
    v: 2,
    nos: [{ chave: GATILHO_KEY, tipo: 'gatilho', x: LAYOUT.margemX, y: LAYOUT.margemY }],
    arestas: [],
  }
}

export function createEmptyGraphState(id = 0): GraphEditorState {
  return { base: createEmptyEditorState(id), grafo: emptyGraph(), aviso: null }
}

function selectionFor(chave: string): FlowSelection {
  return `mensagem:${chave}`
}

function selectedKey(selecionado: FlowSelection): string | null {
  if (selecionado === null || selecionado === 'gatilho' || selecionado === 'regras' || selecionado === 'fim') return null
  return selecionado.startsWith('mensagem:')
    ? selecionado.slice('mensagem:'.length)
    : selecionado.startsWith('espera:')
      ? selecionado.slice('espera:'.length)
      : null
}

function touch(state: GraphEditorState, patch: Partial<GraphEditorState> & { selecionado?: FlowSelection }): GraphEditorState {
  const { selecionado, ...rest } = patch
  return {
    ...state,
    ...rest,
    base: {
      ...state.base,
      sujo: true,
      erroSalvar: null,
      ...(selecionado !== undefined ? { selecionado } : {}),
    },
  }
}

function newEditorStep(tipo: 'modelo' | 'texto' | 'verificar', chave: string): EditorStep {
  if (tipo === 'verificar') {
    return { chave, esperarMinutos: 0, ativo: true, tipo: 'verificar_compra', unidade: 'min' }
  }
  if (tipo === 'modelo') {
    return { chave, esperarMinutos: 0, ativo: true, tipo: 'modelo', modelo: null, unidade: 'min' }
  }
  return { chave, esperarMinutos: 0, ativo: true, tipo: 'texto', texto: '', unidade: 'min' }
}

function nodeFor(tipo: AddGraphKind, chave: string, x: number, y: number): GraphNode {
  switch (tipo) {
    case 'modelo':
    case 'texto':
      return { chave, tipo: 'mensagem', x, y }
    case 'verificar':
      return { chave, tipo: 'verificar_compra', x, y }
    case 'espera':
      return { chave, tipo: 'espera', x, y, minutos: 30, unidade: 'min' }
    case 'respondeu':
      return { chave, tipo: 'condicao', x, y, condicao: { tipo: 'respondeu', tag: null } }
    case 'tem_tag':
      return { chave, tipo: 'condicao', x, y, condicao: { tipo: 'tem_tag', tag: '' } }
  }
}

/** Por que um bloco deste tipo não pode ser criado agora (null = pode). Texto em português para a tela. */
export function whyCannotAdd(state: GraphEditorState, tipo: AddGraphKind): string | null {
  if (state.base.status !== 'rascunho') return 'Só rascunho pode ser editado.'
  const tipoGrafo = tipo === 'modelo' || tipo === 'texto' ? 'mensagem' : tipo === 'verificar' ? 'verificar_compra' : tipo === 'espera' ? 'espera' : 'condicao'
  const motivoGrafo = canAddKind(state.grafo, tipoGrafo)
  if (motivoGrafo) return motivoGrafo
  if (tipo === 'verificar' && !canAddBlock(state.base.etapas, 'verificar', state.base.gatilho.evento)) {
    return 'Verificar compra só serve em lembretes de pagamento.'
  }
  return null
}

export function graphReducer(state: GraphEditorState, action: GraphAction): GraphEditorState {
  switch (action.type) {
    case 'GRAFO_CARREGAR': {
      return { base: flowReducer(state.base, { type: 'CARREGAR', view: action.view, selecionar: action.selecionar }), grafo: action.grafo, aviso: null }
    }

    case 'GRAFO_ADICIONAR': {
      const motivo = whyCannotAdd(state, action.tipo)
      if (motivo) return { ...state, aviso: motivo }

      const origem = action.ligarDe ? nodeByKey(state.grafo).get(action.ligarDe.de) : undefined
      let x = action.x
      let y = action.y
      if (origem && action.ligarDe) {
        x = origem.x + (action.ligarDe.saida === 'sim' ? -LAYOUT.colunaLargura / 2 : action.ligarDe.saida === 'nao' ? LAYOUT.colunaLargura / 2 : 0)
        y = origem.y + LAYOUT.linhaAltura
      }

      const adicionado = addNode(state.grafo, nodeFor(action.tipo, action.chave, x, y))
      if (!adicionado.ok) return { ...state, aviso: adicionado.motivo }
      let grafo = adicionado.grafo
      let aviso: string | null = null
      if (action.ligarDe) {
        const ligado = connect(grafo, { de: action.ligarDe.de, saida: action.ligarDe.saida, para: action.chave })
        if (ligado.ok) grafo = ligado.grafo
        else aviso = ligado.motivo
      }

      const etapas =
        action.tipo === 'modelo' || action.tipo === 'texto' || action.tipo === 'verificar'
          ? [...state.base.etapas, newEditorStep(action.tipo, action.chave)]
          : state.base.etapas

      return {
        ...touch(state, { grafo, selecionado: selectionFor(action.chave) }),
        base: {
          ...state.base,
          etapas,
          selecionado: selectionFor(action.chave),
          sujo: true,
          erroSalvar: null,
        },
        grafo,
        aviso,
      }
    }

    case 'GRAFO_MOVER': {
      const grafo = moveNode(state.grafo, action.chave, action.x, action.y)
      if (grafo === state.grafo) return state
      return touch(state, { grafo, aviso: null })
    }

    case 'GRAFO_CONECTAR': {
      const resultado = connect(state.grafo, { de: action.de, saida: action.saida, para: action.para })
      if (!resultado.ok) return { ...state, aviso: resultado.motivo }
      return touch(state, {
        grafo: resultado.grafo,
        aviso: resultado.substituiu ? 'A linha antiga desta saída foi trocada pela nova.' : null,
      })
    }

    case 'GRAFO_DESCONECTAR': {
      const grafo = disconnect(state.grafo, action.id)
      if (grafo === state.grafo || grafo.arestas.length === state.grafo.arestas.length) return state
      return touch(state, { grafo, aviso: null })
    }

    case 'GRAFO_APAGAR': {
      if (action.chave === GATILHO_KEY) return { ...state, aviso: 'O gatilho não pode ser apagado.' }
      if (!nodeByKey(state.grafo).has(action.chave)) return state
      const grafo = removeNode(state.grafo, action.chave)
      const etapas = state.base.etapas.filter(etapa => etapa.chave !== action.chave)
      return {
        ...touch(state, { grafo, selecionado: null }),
        base: { ...state.base, etapas, selecionado: null, sujo: true, erroSalvar: null },
        grafo,
        aviso: null,
      }
    }

    case 'GRAFO_ESPERA': {
      const minutos = unitValueToMinutes(action.valor, action.unidade)
      return touch(state, { grafo: setWait(state.grafo, action.chave, minutos, action.unidade), aviso: null })
    }

    case 'GRAFO_CONDICAO': {
      return touch(state, { grafo: setCondition(state.grafo, action.chave, action.condicao), aviso: null })
    }

    case 'GRAFO_ORGANIZAR': {
      return touch(state, { grafo: autoLayout(state.grafo), aviso: null })
    }

    case 'GRAFO_SALVO': {
      const baseDepois = flowReducer(state.base, { type: 'SALVO', view: action.view, enviado: action.enviado })
      const grafoMudouEnquantoSalvava = JSON.stringify(state.grafo) !== JSON.stringify(action.grafoEnviado)
      const chave = selectedKey(state.base.selecionado)
      const selecionado: FlowSelection =
        state.base.selecionado === 'gatilho' || state.base.selecionado === 'regras'
          ? state.base.selecionado
          : chave && nodeByKey(grafoMudouEnquantoSalvava ? state.grafo : action.grafo).has(chave)
            ? selectionFor(chave)
            : null
      return {
        base: { ...baseDepois, selecionado, sujo: baseDepois.sujo || grafoMudouEnquantoSalvava },
        grafo: grafoMudouEnquantoSalvava ? state.grafo : action.grafo,
        aviso: null,
      }
    }

    case 'GRAFO_AVISO_LIMPAR': {
      return state.aviso === null ? state : { ...state, aviso: null }
    }

    default: {
      // Qualquer ação do editor antigo (renomear, trocar gatilho, regras, conteúdo da mensagem, selecionar, salvando, erro) continua igual.
      const base = flowReducer(state.base, action)
      return base === state.base ? state : { ...state, base }
    }
  }
}

/** Corpo do PUT em modo grafo: o fluxo de sempre mais o quadro. */
export function toApiGraphFlow(state: GraphEditorState): FlowSaveV2 {
  const fluxo = toApiFlow(state.base)
  // Etapa desligada (ativo: false) de uma fila antiga não tem bloco no quadro (chainToGraph a deixa de fora), então o conteúdo dela também
  // não vai no corpo: senão o salvar recusaria "conteúdo de um bloco que não está no quadro". Ao salvar, a etapa desligada deixa de existir.
  return { ...fluxo, etapas: fluxo.etapas.filter(etapa => etapa.ativo !== false), grafo: state.grafo }
}

/**
 * Texto do campo "Nome da tag". Enquanto a pessoa digita, o estado do quadro guarda a tag APARADA; o campo mantém o texto como foi digitado
 * (inclusive o espaço do fim, que ainda vai ser seguido de outra palavra). O texto local só é trocado quando o estado deixou de bater
 * com ele aparado, por exemplo quando outra pergunta foi selecionada.
 */
export function reconcileTagDraft(rascunho: string, tagSalva: string): string {
  return normalizeTagInput(rascunho) === tagSalva ? rascunho : tagSalva
}

export interface NodeRect {
  id: string
  x: number
  y: number
  width: number
  height: number
}

/**
 * Qual bloco está debaixo de um ponto do quadro (coordenadas do quadro, não da tela)? Serve para soltar a linha NO CORPO do bloco de destino,
 * e não só em cima da bolinha. Com blocos sobrepostos vale o último da lista, o que o quadro desenha por cima. Nenhum bloco: null (espaço vazio).
 */
export function nodeAtPoint(retangulos: readonly NodeRect[], ponto: { x: number; y: number }): string | null {
  let achado: string | null = null
  for (const r of retangulos) {
    if (ponto.x >= r.x && ponto.x <= r.x + r.width && ponto.y >= r.y && ponto.y <= r.y + r.height) achado = r.id
  }
  return achado
}
