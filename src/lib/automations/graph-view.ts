// Leitura do GRAFO para a tela (fatia 12). Módulo PURO.
// Toda automação abre no quadro: a de grafo (flow_schema_version = 2) com o desenho salvo; a em fila (v1) com o desenho salvo SE ele
// ainda descreve a mesma fila, senão posicionada em coluna (gatilho em cima, cada passo embaixo do anterior).
import {
  GraphSchema,
  checkStructure,
  chainToGraph,
  graphMatchesChain,
  type Graph,
} from './flow-graph'

export interface ViewStep {
  chave: string
  tipo: 'modelo' | 'texto' | 'verificar_compra'
  esperarMinutos: number
  ativo: boolean
}

export interface RuleGraphColumns {
  flowSchemaVersion?: number | null
  flowGraph?: unknown
}

export type GraphOrigin =
  /** Desenho que a pessoa salvou. */
  | 'salvo'
  /** Fila antiga (v1) posicionada em coluna agora (nada foi gravado). */
  | 'fila'
  /** Regra de grafo cujo desenho gravado está inválido: reconstruído como fila só para não abrir em branco. */
  | 'reconstruido'

export interface GraphForView {
  grafo: Graph
  origem: GraphOrigin
  versao: 1 | 2
}

function toChainSteps(etapas: readonly ViewStep[]) {
  return etapas.map(etapa => ({
    chave: etapa.chave,
    tipo: etapa.tipo === 'verificar_compra' ? ('verificar_compra' as const) : ('mensagem' as const),
    esperarMinutos: etapa.esperarMinutos,
    ativo: etapa.ativo,
  }))
}

export function parseStoredGraph(raw: unknown): Graph | null {
  const parsed = GraphSchema.safeParse(raw)
  if (!parsed.success) return null
  return checkStructure(parsed.data).length === 0 ? parsed.data : null
}

export function graphForView(rule: RuleGraphColumns, etapas: readonly ViewStep[]): GraphForView {
  const versao: 1 | 2 = Number(rule.flowSchemaVersion) === 2 ? 2 : 1
  const salvo = parseStoredGraph(rule.flowGraph)
  const passos = toChainSteps(etapas)

  if (versao === 2) {
    if (salvo) return { grafo: salvo, origem: 'salvo', versao }
    return { grafo: chainToGraph(passos), origem: 'reconstruido', versao }
  }
  if (salvo && graphMatchesChain(salvo, passos)) return { grafo: salvo, origem: 'salvo', versao }
  return { grafo: chainToGraph(passos), origem: 'fila', versao }
}
