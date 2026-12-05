// Simulação do GRAFO por caminhos (fatia 12). Módulo PURO: nenhuma mensagem é criada nem enviada.
// "Caminho" = uma pessoa andando pelo quadro: cada pergunta (Verificar compra, "respondeu?", "tem a tag?") abre dois caminhos, Sim e Não.
// Cada caminho vira um fluxo em fila e passa pela MESMA simulação do v1 (simulateActivation), então o horário, a janela, o limite de
// 2 mensagens por 24 h e as variáveis respondem igual ao que o motor faz. Até GRAPH_LIMITS.maxCaminhos caminhos.
import {
  GRAPH_LIMITS,
  branchLabel,
  enumeratePaths,
  nodeByKey,
  type Graph,
  type GraphPath,
} from './flow-graph'
import { simulateActivation, type SimulationInput, type SimulationResult } from './simulation'
import type { FlowSave, Step } from './schemas'

export interface SimulatedPathBlock {
  chave: string
  tipo: 'mensagem' | 'verificar_compra' | 'condicao'
  /** Só em pergunta: qual saída este caminho segue. */
  ramo?: 'sim' | 'nao'
  rotuloRamo?: string
}

export interface GraphPathSimulation {
  id: string
  /** Texto para a pessoa: "Ainda não comprou" ou "Já comprou, Respondeu" ou "Caminho único". */
  rotulo: string
  blocos: SimulatedPathBlock[]
  /** Quantas mensagens saem neste caminho. */
  mensagens: number
  simulacao: SimulationResult | null
  /** Quando o caminho não pôde ser simulado (por exemplo, passa de 30 dias). */
  erro: string | null
}

export interface GraphSimulationResult {
  caminhos: GraphPathSimulation[]
  truncado: boolean
  notas: string[]
}

export interface GraphSimulationInput {
  grafo: Graph
  /** Fluxo de espelho (as mensagens e verificações com o conteúdo). A ordem e o esperarMinutos dele são ignorados aqui. */
  fluxo: FlowSave
  templateBodies: SimulationInput['templateBodies']
  produto: SimulationInput['produto']
  now: Date
  limiteCaminhos?: number
}

/** Fluxo em fila equivalente a UM caminho, pronto para a simulação do v1. Exportada para teste. */
export function pathToLinearFlow(
  caminho: GraphPath,
  fluxo: FlowSave,
  grafo: Graph,
): { fluxo: FlowSave; erro: string | null } {
  const porChave = new Map<string, Step>(fluxo.etapas.map(etapa => [etapa.chave, etapa]))
  const nos = nodeByKey(grafo)
  const etapas: Step[] = []
  let acumulado = 0
  let total = 0
  for (const passo of caminho.passos) {
    acumulado += passo.esperaMinutos
    total += passo.esperaMinutos
    if (passo.tipo === 'condicao') continue
    if (passo.tipo === 'verificar_compra') {
      // Seguiu pelo "Não": a próxima mensagem sai depois de conferir. Seguiu pelo "Sim": só o tempo conta.
      if (passo.ramo === 'nao') {
        const etapa = porChave.get(passo.chave)
        if (etapa && etapa.tipo === 'verificar_compra') {
          etapas.push({ ...etapa, esperarMinutos: acumulado, ativo: true })
          acumulado = 0
        }
      }
      continue
    }
    const etapa = porChave.get(passo.chave)
    if (!etapa || nos.get(passo.chave)?.tipo !== 'mensagem') continue
    etapas.push({ ...etapa, esperarMinutos: acumulado, ativo: true })
    acumulado = 0
  }
  if (total > GRAPH_LIMITS.maxMinutosPorCaminho) {
    return { fluxo: { ...fluxo, etapas: [] }, erro: 'Este caminho passa de 30 dias de espera.' }
  }
  return { fluxo: { ...fluxo, etapas }, erro: null }
}

export function describePath(caminho: GraphPath, grafo: Graph): { rotulo: string; blocos: SimulatedPathBlock[] } {
  const nos = nodeByKey(grafo)
  const blocos: SimulatedPathBlock[] = []
  const rotulos: string[] = []
  for (const passo of caminho.passos) {
    const no = nos.get(passo.chave)
    if (passo.tipo === 'mensagem') {
      blocos.push({ chave: passo.chave, tipo: 'mensagem' })
      continue
    }
    const rotuloRamo = branchLabel(no, passo.ramo ?? 'nao')
    blocos.push({ chave: passo.chave, tipo: passo.tipo, ramo: passo.ramo, rotuloRamo })
    rotulos.push(rotuloRamo)
  }
  return { rotulo: rotulos.length === 0 ? 'Caminho único' : rotulos.join(', '), blocos }
}

export function simulateGraph(input: GraphSimulationInput): GraphSimulationResult {
  const limite = Math.max(1, Math.min(GRAPH_LIMITS.maxCaminhos, input.limiteCaminhos ?? GRAPH_LIMITS.maxCaminhos))
  const { caminhos, truncado } = enumeratePaths(input.grafo, limite)
  const resultado: GraphPathSimulation[] = caminhos.map((caminho, indice) => {
    const descricao = describePath(caminho, input.grafo)
    const linear = pathToLinearFlow(caminho, input.fluxo, input.grafo)
    const mensagens = linear.fluxo.etapas.filter(etapa => etapa.tipo !== 'verificar_compra').length
    if (linear.erro) {
      return { id: `c${indice + 1}`, rotulo: descricao.rotulo, blocos: descricao.blocos, mensagens, simulacao: null, erro: linear.erro }
    }
    let simulacao: SimulationResult | null = null
    let erro: string | null = null
    try {
      simulacao = simulateActivation({
        flow: linear.fluxo,
        templateBodies: input.templateBodies,
        produto: input.produto,
        now: input.now,
      })
    } catch {
      erro = 'Não foi possível simular este caminho.'
    }
    return { id: `c${indice + 1}`, rotulo: descricao.rotulo, blocos: descricao.blocos, mensagens, simulacao, erro }
  })

  const notas = [
    'Simulação com uma venda de exemplo. Nenhuma mensagem real é criada nem enviada.',
    'Cada pergunta abre dois caminhos. Aqui aparece o que acontece com a pessoa em cada um.',
    'O tempo de cada espera conta a partir do bloco anterior.',
  ]
  if (truncado) notas.push(`O fluxo tem mais de ${limite} caminhos diferentes. Estão listados os primeiros ${limite}.`)
  return { caminhos: resultado, truncado, notas }
}
