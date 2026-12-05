// Modelo de GRAFO das Automações de venda (fatia 12). Módulo PURO: sem React, sem banco, sem rede.
// Quem usa: o motor (graph-engine.ts), a validação, a simulação, o salvamento (repository.ts) e o editor (graph-state.ts).
//
// Ideia (dono, 05/12/2026: "eu quero uma coisa estilo mini chat"): blocos soltos num quadro, cada bloco com posição livre, ligados por
// linhas que saem de uma saída e chegam em outro bloco. Cada SAÍDA liga em no máximo UM bloco (um "dedo" só anda pelo fluxo: nada em
// paralelo). Bloco de pergunta tem duas saídas, "Sim" e "Não". Saída sem linha significa "acaba aqui".
//
// Tipos de bloco:
//   gatilho           um só, fixo, chave 'gatilho'. Saída 'saida'.
//   espera            "esperar X minutos". Saída 'saida'. Não manda nada e não vira linha em automation_steps.
//   mensagem          modelo ou texto (conteúdo mora em automation_steps, o grafo guarda só a estrutura). Saída 'saida'.
//   verificar_compra  pergunta "a pessoa já comprou?". Saídas 'sim' e 'nao'.
//   condicao          pergunta "respondeu depois do evento?" ou "tem a tag X?". Saídas 'sim' e 'nao'.
import { z } from 'zod'
import { MAX_TAG_LENGTH } from '@/lib/lead-tags'

export const GRAPH_VERSION = 2 as const
export const GATILHO_KEY = 'gatilho'

export const GRAPH_LIMITS = {
  /** Todos os blocos do quadro, contando o gatilho e as esperas. */
  maxNos: 40,
  maxArestas: 60,
  /** Blocos que viram linha em automation_steps (mensagem, verificar compra e pergunta). Mesmo teto da fatia 11 (position 1 a 12). */
  maxBlocos: 12,
  maxMensagens: 8,
  maxEsperas: 16,
  maxCondicoes: 6,
  /** Teto de caminhos diferentes que a simulação enumera. Acima disso ela mostra os primeiros e avisa. */
  maxCaminhos: 64,
  /** Maior espera somada num caminho: 30 dias, igual ao v1. */
  maxMinutosPorCaminho: 43200,
  /** Mesmo limite das rotas de tags (normalizeTag corta em 50): uma tag maior nunca casaria com nenhuma tag salva. */
  maxTag: MAX_TAG_LENGTH,
  coordenadaMax: 20000,
} as const

export type NodeKind = 'gatilho' | 'espera' | 'mensagem' | 'verificar_compra' | 'condicao'
export type HandleId = 'saida' | 'sim' | 'nao'
export type ConditionKind = 'respondeu' | 'tem_tag'
export type WaitUnit = 'min' | 'h' | 'd'

export interface GraphCondition {
  tipo: ConditionKind
  tag: string | null
}

export interface GraphNode {
  chave: string
  tipo: NodeKind
  x: number
  y: number
  /** Só em 'espera'. */
  minutos?: number
  /** Só em 'espera': unidade que a pessoa escolheu na tela (a conta usa sempre minutos). */
  unidade?: WaitUnit
  /** Só em 'condicao'. */
  condicao?: GraphCondition
}

export interface GraphEdge {
  id: string
  de: string
  saida: HandleId
  para: string
}

export interface Graph {
  v: typeof GRAPH_VERSION
  nos: GraphNode[]
  arestas: GraphEdge[]
}

export function edgeId(de: string, saida: HandleId): string {
  return `${de}:${saida}`
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Esquema Zod (forma). A estrutura (ciclo, saída repetida, limites) é conferida por checkStructure.
// ---------------------------------------------------------------------------------------------------------------------------------

const KeySchema = z.union([z.literal(GATILHO_KEY), z.string().uuid('Chave de bloco inválida.')])
const HandleSchema = z.enum(['saida', 'sim', 'nao'])
const CoordSchema = z.number().finite().min(-GRAPH_LIMITS.coordenadaMax).max(GRAPH_LIMITS.coordenadaMax)

export const GraphConditionSchema = z
  .object({
    tipo: z.enum(['respondeu', 'tem_tag']),
    tag: z
      .string()
      .max(GRAPH_LIMITS.maxTag, `O nome da tag aceita até ${GRAPH_LIMITS.maxTag} caracteres.`)
      .refine(value => !value.includes('\u0000'), 'Texto inválido.')
      .nullable(),
  })
  .strict()

export const GraphNodeSchema = z
  .object({
    chave: KeySchema,
    tipo: z.enum(['gatilho', 'espera', 'mensagem', 'verificar_compra', 'condicao']),
    x: CoordSchema,
    y: CoordSchema,
    minutos: z.number().int().min(0).max(GRAPH_LIMITS.maxMinutosPorCaminho).optional(),
    unidade: z.enum(['min', 'h', 'd']).optional(),
    condicao: GraphConditionSchema.optional(),
  })
  .strict()

export const GraphEdgeSchema = z
  .object({
    id: z.string().min(3).max(80),
    de: KeySchema,
    saida: HandleSchema,
    para: KeySchema,
  })
  .strict()

export const GraphSchema = z
  .object({
    v: z.literal(GRAPH_VERSION),
    nos: z.array(GraphNodeSchema).min(1).max(GRAPH_LIMITS.maxNos),
    arestas: z.array(GraphEdgeSchema).max(GRAPH_LIMITS.maxArestas),
  })
  .strict()

// ---------------------------------------------------------------------------------------------------------------------------------
// Consultas simples
// ---------------------------------------------------------------------------------------------------------------------------------

export function handlesOf(tipo: NodeKind): readonly HandleId[] {
  return tipo === 'verificar_compra' || tipo === 'condicao' ? ['sim', 'nao'] : ['saida']
}

/** Bloco que vira linha em automation_steps (guarda conteúdo ou configuração). */
export function isBlockKind(tipo: NodeKind): boolean {
  return tipo === 'mensagem' || tipo === 'verificar_compra' || tipo === 'condicao'
}

export function nodeByKey(grafo: Graph): Map<string, GraphNode> {
  return new Map(grafo.nos.map(no => [no.chave, no]))
}

export function outgoing(grafo: Graph, chave: string, saida: HandleId): GraphEdge | undefined {
  return grafo.arestas.find(aresta => aresta.de === chave && aresta.saida === saida)
}

export function incoming(grafo: Graph, chave: string): GraphEdge[] {
  return grafo.arestas.filter(aresta => aresta.para === chave)
}

export function countKinds(grafo: Graph): Record<NodeKind, number> {
  const contagem: Record<NodeKind, number> = {
    gatilho: 0,
    espera: 0,
    mensagem: 0,
    verificar_compra: 0,
    condicao: 0,
  }
  for (const no of grafo.nos) contagem[no.tipo] += 1
  return contagem
}

export function waitMinutes(no: GraphNode): number {
  return no.tipo === 'espera' && Number.isInteger(no.minutos) ? Math.max(0, no.minutos ?? 0) : 0
}

/** Chaves alcançáveis a partir do gatilho. */
export function reachableKeys(grafo: Graph): Set<string> {
  const visitados = new Set<string>([GATILHO_KEY])
  const fila = [GATILHO_KEY]
  while (fila.length > 0) {
    const atual = fila.shift() as string
    for (const aresta of grafo.arestas) {
      if (aresta.de === atual && !visitados.has(aresta.para)) {
        visitados.add(aresta.para)
        fila.push(aresta.para)
      }
    }
  }
  return visitados
}

/** Ordem topológica estável (Kahn). Desempate por y, depois x, depois chave. Devolve null se houver ciclo. */
export function topoOrder(grafo: Graph): string[] | null {
  const grau = new Map<string, number>(grafo.nos.map(no => [no.chave, 0]))
  for (const aresta of grafo.arestas) grau.set(aresta.para, (grau.get(aresta.para) ?? 0) + 1)
  const porChave = nodeByKey(grafo)
  const comparar = (a: string, b: string) => {
    const na = porChave.get(a)
    const nb = porChave.get(b)
    if (!na || !nb) return a < b ? -1 : 1
    return na.y - nb.y || na.x - nb.x || (a < b ? -1 : a > b ? 1 : 0)
  }
  const prontos = [...grau.entries()].filter(([, g]) => g === 0).map(([k]) => k).sort(comparar)
  const ordem: string[] = []
  while (prontos.length > 0) {
    const atual = prontos.shift() as string
    ordem.push(atual)
    for (const aresta of grafo.arestas) {
      if (aresta.de !== atual) continue
      const novo = (grau.get(aresta.para) ?? 0) - 1
      grau.set(aresta.para, novo)
      if (novo === 0) {
        prontos.push(aresta.para)
        prontos.sort(comparar)
      }
    }
  }
  return ordem.length === grafo.nos.length ? ordem : null
}

/** `para` consegue chegar em `de`? Se sim, ligar de -> para fecharia um círculo. */
export function wouldCreateCycle(grafo: Graph, de: string, para: string): boolean {
  if (de === para) return true
  const visitados = new Set<string>([para])
  const fila = [para]
  while (fila.length > 0) {
    const atual = fila.shift() as string
    if (atual === de) return true
    for (const aresta of grafo.arestas) {
      if (aresta.de === atual && !visitados.has(aresta.para)) {
        visitados.add(aresta.para)
        fila.push(aresta.para)
      }
    }
  }
  return false
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Estrutura (erros que impedem SALVAR: o grafo não pode ser gravado assim)
// ---------------------------------------------------------------------------------------------------------------------------------

export interface StructureIssue {
  codigo:
    | 'GRAFO_LIMITE'
    | 'GRAFO_GATILHO'
    | 'GRAFO_CHAVE_REPETIDA'
    | 'GRAFO_LIGACAO_INVALIDA'
    | 'GRAFO_SAIDA_REPETIDA'
    | 'GRAFO_CICLO'
    | 'GRAFO_BLOCO_INVALIDO'
  mensagem: string
  bloco?: string
}

export function checkStructure(grafo: Graph): StructureIssue[] {
  const problemas: StructureIssue[] = []
  const contagem = countKinds(grafo)
  const blocos = contagem.mensagem + contagem.verificar_compra + contagem.condicao

  if (grafo.nos.length > GRAPH_LIMITS.maxNos) {
    problemas.push({ codigo: 'GRAFO_LIMITE', mensagem: `O quadro aceita até ${GRAPH_LIMITS.maxNos} blocos.` })
  }
  if (blocos > GRAPH_LIMITS.maxBlocos) {
    problemas.push({ codigo: 'GRAFO_LIMITE', mensagem: `No máximo ${GRAPH_LIMITS.maxBlocos} blocos de mensagem, verificação ou pergunta.` })
  }
  if (contagem.mensagem > GRAPH_LIMITS.maxMensagens) {
    problemas.push({ codigo: 'GRAFO_LIMITE', mensagem: `No máximo ${GRAPH_LIMITS.maxMensagens} mensagens por automação.` })
  }
  if (contagem.espera > GRAPH_LIMITS.maxEsperas) {
    problemas.push({ codigo: 'GRAFO_LIMITE', mensagem: `No máximo ${GRAPH_LIMITS.maxEsperas} esperas por automação.` })
  }
  if (contagem.condicao > GRAPH_LIMITS.maxCondicoes) {
    problemas.push({ codigo: 'GRAFO_LIMITE', mensagem: `No máximo ${GRAPH_LIMITS.maxCondicoes} perguntas por automação.` })
  }
  if (grafo.arestas.length > GRAPH_LIMITS.maxArestas) {
    problemas.push({ codigo: 'GRAFO_LIMITE', mensagem: `O quadro aceita até ${GRAPH_LIMITS.maxArestas} linhas.` })
  }

  if (contagem.gatilho !== 1 || grafo.nos.filter(no => no.tipo === 'gatilho' && no.chave !== GATILHO_KEY).length > 0) {
    problemas.push({ codigo: 'GRAFO_GATILHO', mensagem: 'O quadro precisa ter um único gatilho.' })
  }

  const vistos = new Set<string>()
  for (const no of grafo.nos) {
    if (vistos.has(no.chave)) {
      problemas.push({ codigo: 'GRAFO_CHAVE_REPETIDA', mensagem: 'Há dois blocos com a mesma identidade.', bloco: no.chave })
    }
    vistos.add(no.chave)
    if (no.tipo === 'gatilho' && no.chave !== GATILHO_KEY) {
      problemas.push({ codigo: 'GRAFO_BLOCO_INVALIDO', mensagem: 'Gatilho com identidade inválida.', bloco: no.chave })
    }
    if (no.tipo !== 'gatilho' && no.chave === GATILHO_KEY) {
      problemas.push({ codigo: 'GRAFO_BLOCO_INVALIDO', mensagem: 'Identidade reservada ao gatilho.', bloco: no.chave })
    }
    if (no.tipo === 'espera' && (no.minutos === undefined || !Number.isInteger(no.minutos))) {
      problemas.push({ codigo: 'GRAFO_BLOCO_INVALIDO', mensagem: 'Espera sem tempo definido.', bloco: no.chave })
    }
    if (no.tipo === 'condicao' && !no.condicao) {
      problemas.push({ codigo: 'GRAFO_BLOCO_INVALIDO', mensagem: 'Pergunta sem tipo definido.', bloco: no.chave })
    }
    if (no.tipo !== 'espera' && (no.minutos !== undefined || no.unidade !== undefined)) {
      problemas.push({ codigo: 'GRAFO_BLOCO_INVALIDO', mensagem: 'Só a espera tem tempo.', bloco: no.chave })
    }
    if (no.tipo !== 'condicao' && no.condicao !== undefined) {
      problemas.push({ codigo: 'GRAFO_BLOCO_INVALIDO', mensagem: 'Só a pergunta tem condição.', bloco: no.chave })
    }
  }

  const porChave = nodeByKey(grafo)
  const saidasUsadas = new Set<string>()
  for (const aresta of grafo.arestas) {
    const origem = porChave.get(aresta.de)
    const destino = porChave.get(aresta.para)
    if (!origem || !destino) {
      problemas.push({ codigo: 'GRAFO_LIGACAO_INVALIDA', mensagem: 'Há uma linha ligada a um bloco que não existe.' })
      continue
    }
    if (!handlesOf(origem.tipo).includes(aresta.saida)) {
      problemas.push({ codigo: 'GRAFO_LIGACAO_INVALIDA', mensagem: 'Há uma linha saindo de um lugar que o bloco não tem.', bloco: aresta.de })
    }
    if (destino.tipo === 'gatilho') {
      problemas.push({ codigo: 'GRAFO_LIGACAO_INVALIDA', mensagem: 'Nada pode voltar para o gatilho.', bloco: aresta.para })
    }
    if (aresta.de === aresta.para) {
      problemas.push({ codigo: 'GRAFO_LIGACAO_INVALIDA', mensagem: 'Um bloco não pode ligar nele mesmo.', bloco: aresta.de })
    }
    if (aresta.id !== edgeId(aresta.de, aresta.saida)) {
      problemas.push({ codigo: 'GRAFO_LIGACAO_INVALIDA', mensagem: 'Identidade da linha inconsistente.', bloco: aresta.de })
    }
    const marca = `${aresta.de}|${aresta.saida}`
    if (saidasUsadas.has(marca)) {
      problemas.push({ codigo: 'GRAFO_SAIDA_REPETIDA', mensagem: 'Uma saída só pode ter uma linha.', bloco: aresta.de })
    }
    saidasUsadas.add(marca)
  }

  if (problemas.length === 0 && topoOrder(grafo) === null) {
    problemas.push({ codigo: 'GRAFO_CICLO', mensagem: 'O fluxo não pode voltar para um bloco que já passou. Tire a linha que fecha o círculo.' })
  }
  return problemas
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Edição (funções puras usadas pelo editor e pelo teste). Sempre devolvem um grafo NOVO.
// ---------------------------------------------------------------------------------------------------------------------------------

export type ConnectResult = { ok: true; grafo: Graph; substituiu: boolean } | { ok: false; motivo: string }

/** Liga a saída `saida` de `de` ao bloco `para`. Se a saída já tinha linha, a nova substitui a antiga. */
export function connect(
  grafo: Graph,
  ligacao: { de: string; saida: HandleId; para: string },
): ConnectResult {
  const porChave = nodeByKey(grafo)
  const origem = porChave.get(ligacao.de)
  const destino = porChave.get(ligacao.para)
  if (!origem || !destino) return { ok: false, motivo: 'Esse bloco não existe mais.' }
  if (ligacao.de === ligacao.para) return { ok: false, motivo: 'Um bloco não pode ligar nele mesmo.' }
  if (!handlesOf(origem.tipo).includes(ligacao.saida)) return { ok: false, motivo: 'Esse bloco não tem essa saída.' }
  if (destino.tipo === 'gatilho') return { ok: false, motivo: 'Nada pode voltar para o gatilho.' }
  const existente = outgoing(grafo, ligacao.de, ligacao.saida)
  if (existente && existente.para === ligacao.para) return { ok: false, motivo: 'Essa linha já existe.' }
  const sem = existente ? grafo.arestas.filter(aresta => aresta.id !== existente.id) : grafo.arestas
  if (wouldCreateCycle({ ...grafo, arestas: sem }, ligacao.de, ligacao.para)) {
    return { ok: false, motivo: 'O fluxo não pode voltar para um bloco que já passou.' }
  }
  if (sem.length + 1 > GRAPH_LIMITS.maxArestas) {
    return { ok: false, motivo: `O quadro aceita até ${GRAPH_LIMITS.maxArestas} linhas.` }
  }
  const nova: GraphEdge = { id: edgeId(ligacao.de, ligacao.saida), de: ligacao.de, saida: ligacao.saida, para: ligacao.para }
  return { ok: true, grafo: { ...grafo, arestas: [...sem, nova] }, substituiu: Boolean(existente) }
}

export function disconnect(grafo: Graph, id: string): Graph {
  return { ...grafo, arestas: grafo.arestas.filter(aresta => aresta.id !== id) }
}

export function moveNode(grafo: Graph, chave: string, x: number, y: number): Graph {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return grafo
  const limite = GRAPH_LIMITS.coordenadaMax
  const nx = Math.max(-limite, Math.min(limite, Math.round(x)))
  const ny = Math.max(-limite, Math.min(limite, Math.round(y)))
  return { ...grafo, nos: grafo.nos.map(no => (no.chave === chave ? { ...no, x: nx, y: ny } : no)) }
}

export type AddNodeResult = { ok: true; grafo: Graph } | { ok: false; motivo: string }

export function canAddKind(grafo: Graph, tipo: Exclude<NodeKind, 'gatilho'>): string | null {
  const contagem = countKinds(grafo)
  const blocos = contagem.mensagem + contagem.verificar_compra + contagem.condicao
  if (grafo.nos.length >= GRAPH_LIMITS.maxNos) return `O quadro aceita até ${GRAPH_LIMITS.maxNos} blocos.`
  if (tipo === 'espera') {
    return contagem.espera >= GRAPH_LIMITS.maxEsperas ? `No máximo ${GRAPH_LIMITS.maxEsperas} esperas.` : null
  }
  if (blocos >= GRAPH_LIMITS.maxBlocos) return `No máximo ${GRAPH_LIMITS.maxBlocos} blocos de mensagem, verificação ou pergunta.`
  if (tipo === 'mensagem' && contagem.mensagem >= GRAPH_LIMITS.maxMensagens) return `No máximo ${GRAPH_LIMITS.maxMensagens} mensagens.`
  if (tipo === 'condicao' && contagem.condicao >= GRAPH_LIMITS.maxCondicoes) return `No máximo ${GRAPH_LIMITS.maxCondicoes} perguntas.`
  return null
}

export function addNode(grafo: Graph, no: GraphNode): AddNodeResult {
  if (no.tipo === 'gatilho') return { ok: false, motivo: 'O quadro já tem o gatilho.' }
  if (grafo.nos.some(existente => existente.chave === no.chave)) return { ok: false, motivo: 'Esse bloco já existe.' }
  const motivo = canAddKind(grafo, no.tipo)
  if (motivo) return { ok: false, motivo }
  return { ok: true, grafo: { ...grafo, nos: [...grafo.nos, no] } }
}

/**
 * Apaga um bloco e as linhas dele. Se o bloco tinha UMA linha entrando e UMA saída 'saida' ligada, a linha de entrada passa a ir direto
 * para o bloco seguinte (apagar do meio de uma fila mantém a fila). Nos outros casos só as linhas do bloco somem.
 */
export function removeNode(grafo: Graph, chave: string): Graph {
  if (chave === GATILHO_KEY) return grafo
  const no = nodeByKey(grafo).get(chave)
  if (!no) return grafo
  const entradas = incoming(grafo, chave)
  const saidaUnica = no.tipo !== 'verificar_compra' && no.tipo !== 'condicao' ? outgoing(grafo, chave, 'saida') : undefined
  const restantes = grafo.arestas.filter(aresta => aresta.de !== chave && aresta.para !== chave)
  let arestas = restantes
  if (entradas.length === 1 && saidaUnica) {
    const entrada = entradas[0]
    const ponte: GraphEdge = { id: edgeId(entrada.de, entrada.saida), de: entrada.de, saida: entrada.saida, para: saidaUnica.para }
    arestas = [...restantes, ponte]
  }
  return { ...grafo, nos: grafo.nos.filter(item => item.chave !== chave), arestas }
}

export function setWait(grafo: Graph, chave: string, minutos: number, unidade: WaitUnit): Graph {
  const seguro = Number.isFinite(minutos) ? Math.max(0, Math.min(GRAPH_LIMITS.maxMinutosPorCaminho, Math.floor(minutos))) : 0
  return {
    ...grafo,
    nos: grafo.nos.map(no => (no.chave === chave && no.tipo === 'espera' ? { ...no, minutos: seguro, unidade } : no)),
  }
}

/** Mesma limpeza das rotas de tags (trim). A comparação no banco usa lower(btrim(tag)), então maiúscula e minúscula são a mesma tag. */
export function normalizeTagInput(raw: string): string {
  return raw.trim().slice(0, GRAPH_LIMITS.maxTag)
}

export function setCondition(grafo: Graph, chave: string, condicao: GraphCondition): Graph {
  const tag = condicao.tipo === 'tem_tag' ? (condicao.tag === null ? '' : normalizeTagInput(condicao.tag)) : null
  return {
    ...grafo,
    nos: grafo.nos.map(no => (no.chave === chave && no.tipo === 'condicao' ? { ...no, condicao: { tipo: condicao.tipo, tag } } : no)),
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Percurso (motor, simulação e projeção)
// ---------------------------------------------------------------------------------------------------------------------------------

export type NextStep = { tipo: 'fim' } | { tipo: 'no'; chave: string; esperaMinutos: number }

/**
 * De onde a pessoa está, seguindo a saída `saida` de `chave`: qual é o PRÓXIMO bloco que faz algo, e quanto tempo de espera passa
 * pelo caminho. Esperas em fila somam. Espera que não leva a bloco nenhum não faz nada: o caminho acaba.
 */
export function nextFrom(grafo: Graph, chave: string, saida: HandleId): NextStep {
  const porChave = nodeByKey(grafo)
  let atual = outgoing(grafo, chave, saida)
  let soma = 0
  let guarda = 0
  while (atual && guarda < GRAPH_LIMITS.maxNos + 2) {
    guarda += 1
    const destino = porChave.get(atual.para)
    if (!destino) return { tipo: 'fim' }
    if (destino.tipo !== 'espera') {
      return { tipo: 'no', chave: destino.chave, esperaMinutos: Math.min(soma, GRAPH_LIMITS.maxMinutosPorCaminho) }
    }
    soma += waitMinutes(destino)
    atual = outgoing(grafo, destino.chave, 'saida')
  }
  return { tipo: 'fim' }
}

export function firstStep(grafo: Graph): NextStep {
  return nextFrom(grafo, GATILHO_KEY, 'saida')
}

export interface PathStep {
  chave: string
  tipo: Exclude<NodeKind, 'gatilho' | 'espera'>
  /** Minutos de espera entre o passo anterior (ou o gatilho) e este. */
  esperaMinutos: number
  /** Em pergunta: por qual saída este caminho continua. Ausente nos outros blocos. */
  ramo?: 'sim' | 'nao'
}

export interface GraphPath {
  passos: PathStep[]
  /** Minutos de espera de uma espera final que não leva a nada (não conta nos passos). */
  totalMinutos: number
}

export interface EnumeratedPaths {
  caminhos: GraphPath[]
  truncado: boolean
}

/** Todos os caminhos possíveis de uma pessoa, do gatilho até onde acaba. Para na quantidade `limite`. */
export function enumeratePaths(grafo: Graph, limite: number = GRAPH_LIMITS.maxCaminhos): EnumeratedPaths {
  const porChave = nodeByKey(grafo)
  const caminhos: GraphPath[] = []
  let truncado = false

  const andar = (proximo: NextStep, passos: PathStep[], acumulado: number): void => {
    if (caminhos.length >= limite) {
      truncado = true
      return
    }
    if (proximo.tipo === 'fim') {
      caminhos.push({ passos, totalMinutos: acumulado })
      return
    }
    const no = porChave.get(proximo.chave)
    if (!no || no.tipo === 'gatilho' || no.tipo === 'espera') {
      caminhos.push({ passos, totalMinutos: acumulado })
      return
    }
    const total = acumulado + proximo.esperaMinutos
    if (no.tipo === 'mensagem') {
      const passo: PathStep = { chave: no.chave, tipo: 'mensagem', esperaMinutos: proximo.esperaMinutos }
      andar(nextFrom(grafo, no.chave, 'saida'), [...passos, passo], total)
      return
    }
    for (const ramo of ['sim', 'nao'] as const) {
      const passo: PathStep = { chave: no.chave, tipo: no.tipo, esperaMinutos: proximo.esperaMinutos, ramo }
      andar(nextFrom(grafo, no.chave, ramo), [...passos, passo], total)
      if (truncado) return
    }
  }

  andar(firstStep(grafo), [], 0)
  return { caminhos, truncado }
}

/** Maior espera somada em qualquer caminho (minutos). */
export function longestPathMinutes(grafo: Graph): number {
  const ordem = topoOrder(grafo)
  if (!ordem) return 0
  const porChave = nodeByKey(grafo)
  const melhor = new Map<string, number>([[GATILHO_KEY, 0]])
  let maior = 0
  for (const chave of ordem) {
    const base = melhor.get(chave)
    if (base === undefined) continue
    const no = porChave.get(chave)
    const aqui = base + (no ? waitMinutes(no) : 0)
    if (aqui > maior) maior = aqui
    for (const aresta of grafo.arestas) {
      if (aresta.de !== chave) continue
      const atual = melhor.get(aresta.para)
      if (atual === undefined || aqui > atual) melhor.set(aresta.para, aqui)
    }
  }
  return maior
}

/** Menor espera somada até cada bloco alcançável (minutos desde o evento). Blocos soltos ficam com 0. */
export function earliestDelays(grafo: Graph): Map<string, number> {
  const ordem = topoOrder(grafo)
  const resultado = new Map<string, number>()
  for (const no of grafo.nos) resultado.set(no.chave, 0)
  if (!ordem) return resultado
  const porChave = nodeByKey(grafo)
  const menor = new Map<string, number>([[GATILHO_KEY, 0]])
  for (const chave of ordem) {
    const base = menor.get(chave)
    if (base === undefined) continue
    const no = porChave.get(chave)
    const aqui = base + (no ? waitMinutes(no) : 0)
    resultado.set(chave, Math.min(base, GRAPH_LIMITS.maxMinutosPorCaminho))
    for (const aresta of grafo.arestas) {
      if (aresta.de !== chave) continue
      const atual = menor.get(aresta.para)
      if (atual === undefined || aqui < atual) menor.set(aresta.para, aqui)
    }
  }
  return resultado
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Projeção em linhas de automation_steps (o espelho): bloco a bloco, na ordem em que cada um pode acontecer primeiro.
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ProjectedBlock {
  chave: string
  tipo: 'mensagem' | 'verificar_compra' | 'condicao'
  /** Menor espera somada até este bloco (minutos desde o evento): vira delay_minutes. */
  atrasoMinutos: number
}

export function projectBlocks(grafo: Graph): ProjectedBlock[] {
  const ordem = topoOrder(grafo) ?? grafo.nos.map(no => no.chave)
  const posicao = new Map(ordem.map((chave, indice) => [chave, indice]))
  const atrasos = earliestDelays(grafo)
  const blocos: ProjectedBlock[] = []
  for (const no of grafo.nos) {
    if (no.tipo === 'mensagem' || no.tipo === 'verificar_compra' || no.tipo === 'condicao') {
      blocos.push({ chave: no.chave, tipo: no.tipo, atrasoMinutos: atrasos.get(no.chave) ?? 0 })
    }
  }
  return blocos.sort(
    (a, b) => a.atrasoMinutos - b.atrasoMinutos || (posicao.get(a.chave) ?? 0) - (posicao.get(b.chave) ?? 0),
  )
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Cadeia (fluxo em fila, como o v1): reconhecer, converter nos dois sentidos
// ---------------------------------------------------------------------------------------------------------------------------------

export interface ChainStep {
  chave: string
  tipo: 'mensagem' | 'verificar_compra'
  esperarMinutos: number
}

/**
 * O grafo é uma FILA que o motor v1 sabe rodar? Fila = gatilho, depois blocos um atrás do outro; cada "Verificar compra" liga o "Não" ao
 * seguinte e deixa o "Sim" vazio (Sim encerra); não há perguntas, blocos soltos nem espera no fim.
 * Devolve os passos em ordem, ou null.
 */
export function asChain(grafo: Graph): ChainStep[] | null {
  if (checkStructure(grafo).length > 0) return null
  const porChave = nodeByKey(grafo)
  const passos: ChainStep[] = []
  const vistos = new Set<string>([GATILHO_KEY])
  let atual = GATILHO_KEY
  let saida: HandleId = 'saida'
  let espera = 0
  let guarda = 0
  for (;;) {
    guarda += 1
    if (guarda > GRAPH_LIMITS.maxNos + 2) return null
    const aresta = outgoing(grafo, atual, saida)
    if (!aresta) break
    const no = porChave.get(aresta.para)
    if (!no || vistos.has(no.chave)) return null
    vistos.add(no.chave)
    if (no.tipo === 'espera') {
      espera += waitMinutes(no)
      atual = no.chave
      saida = 'saida'
      continue
    }
    if (no.tipo === 'mensagem') {
      passos.push({ chave: no.chave, tipo: 'mensagem', esperarMinutos: espera })
      espera = 0
      atual = no.chave
      saida = 'saida'
      continue
    }
    if (no.tipo === 'verificar_compra') {
      if (outgoing(grafo, no.chave, 'sim')) return null
      passos.push({ chave: no.chave, tipo: 'verificar_compra', esperarMinutos: espera })
      espera = 0
      atual = no.chave
      saida = 'nao'
      continue
    }
    return null
  }
  if (espera > 0) return null
  if (vistos.size !== grafo.nos.length) return null
  const total = passos.reduce((soma, passo) => soma + passo.esperarMinutos, 0)
  if (total > GRAPH_LIMITS.maxMinutosPorCaminho) return null
  return passos
}

export const LAYOUT = {
  colunaLargura: 320,
  linhaAltura: 190,
  margemX: 40,
  margemY: 40,
} as const

function turnWaitIntoUnit(minutos: number): { minutos: number; unidade: WaitUnit } {
  if (minutos > 0 && minutos % 1440 === 0) return { minutos, unidade: 'd' }
  if (minutos > 0 && minutos % 60 === 0) return { minutos, unidade: 'h' }
  return { minutos, unidade: 'min' }
}

/** Chave derivada e estável da espera que antecede um passo do v1 (muda o último dígito hexadecimal; nunca colide com o próprio passo). */
export function deriveWaitKey(stepKey: string, usadas: ReadonlySet<string>): string {
  const base = stepKey.slice(0, -1)
  let digito = (parseInt(stepKey.slice(-1), 16) + 1) % 16
  for (let i = 0; i < 16; i++) {
    const candidata = base + digito.toString(16)
    if (candidata !== stepKey && !usadas.has(candidata)) return candidata
    digito = (digito + 1) % 16
  }
  return base + '0'
}

/**
 * Abre um fluxo em FILA (v1) como grafo, posicionado em coluna (x fixo, y crescente). Passo desligado (ativo = false) some da fila.
 * Espera maior que 0 vira um bloco de espera com chave derivada; "Verificar compra" liga o "Não" ao seguinte (o "Sim" fica vazio = encerra).
 */
export function chainToGraph(
  passos: ReadonlyArray<{ chave: string; tipo: 'mensagem' | 'verificar_compra'; esperarMinutos: number; ativo?: boolean }>,
): Graph {
  const nos: GraphNode[] = [{ chave: GATILHO_KEY, tipo: 'gatilho', x: LAYOUT.margemX, y: LAYOUT.margemY }]
  const arestas: GraphEdge[] = []
  const usadas = new Set<string>(passos.map(passo => passo.chave))
  let anterior = GATILHO_KEY
  let saidaAnterior: HandleId = 'saida'
  let linha = 1
  const ligar = (para: string) => {
    arestas.push({ id: edgeId(anterior, saidaAnterior), de: anterior, saida: saidaAnterior, para })
  }
  for (const passo of passos) {
    if (passo.ativo === false) continue
    if (passo.esperarMinutos > 0) {
      const chaveEspera = deriveWaitKey(passo.chave, usadas)
      usadas.add(chaveEspera)
      const conv = turnWaitIntoUnit(passo.esperarMinutos)
      nos.push({
        chave: chaveEspera,
        tipo: 'espera',
        x: LAYOUT.margemX,
        y: LAYOUT.margemY + linha * LAYOUT.linhaAltura,
        minutos: conv.minutos,
        unidade: conv.unidade,
      })
      ligar(chaveEspera)
      anterior = chaveEspera
      saidaAnterior = 'saida'
      linha += 1
    }
    nos.push({ chave: passo.chave, tipo: passo.tipo, x: LAYOUT.margemX, y: LAYOUT.margemY + linha * LAYOUT.linhaAltura })
    ligar(passo.chave)
    anterior = passo.chave
    saidaAnterior = passo.tipo === 'verificar_compra' ? 'nao' : 'saida'
    linha += 1
  }
  return { v: GRAPH_VERSION, nos, arestas }
}

/**
 * Posiciona automaticamente: uma camada por profundidade (de cima para baixo), colunas lado a lado, "Sim" à esquerda e "Não" à direita.
 * Blocos soltos (sem caminho desde o gatilho) vão para uma faixa embaixo. Só muda x e y.
 */
export function autoLayout(grafo: Graph): Graph {
  const porChave = nodeByKey(grafo)
  const ordem = topoOrder(grafo) ?? grafo.nos.map(no => no.chave)
  const alcancaveis = reachableKeys(grafo)
  const profundidade = new Map<string, number>([[GATILHO_KEY, 0]])
  for (const chave of ordem) {
    const base = profundidade.get(chave)
    if (base === undefined) continue
    for (const aresta of grafo.arestas) {
      if (aresta.de !== chave) continue
      const atual = profundidade.get(aresta.para) ?? -1
      if (base + 1 > atual) profundidade.set(aresta.para, base + 1)
    }
  }
  const camadas = new Map<number, string[]>()
  const soltos: string[] = []
  for (const chave of ordem) {
    if (!alcancaveis.has(chave)) {
      soltos.push(chave)
      continue
    }
    const nivel = profundidade.get(chave) ?? 0
    const lista = camadas.get(nivel) ?? []
    lista.push(chave)
    camadas.set(nivel, lista)
  }
  const ordemSaida = (chave: string): number => {
    const entrada = grafo.arestas.find(aresta => aresta.para === chave)
    if (!entrada) return 0
    return entrada.saida === 'sim' ? 0 : entrada.saida === 'nao' ? 2 : 1
  }
  const posicoes = new Map<string, { x: number; y: number }>()
  let ultimaLinha = 0
  for (const [nivel, chaves] of [...camadas.entries()].sort((a, b) => a[0] - b[0])) {
    const ordenadas = [...chaves].sort((a, b) => {
      const xa = posicoes.get(grafo.arestas.find(e => e.para === a)?.de ?? '')?.x ?? 0
      const xb = posicoes.get(grafo.arestas.find(e => e.para === b)?.de ?? '')?.x ?? 0
      return xa - xb || ordemSaida(a) - ordemSaida(b) || (a < b ? -1 : 1)
    })
    ordenadas.forEach((chave, indice) => {
      const pai = grafo.arestas.find(e => e.para === chave)?.de
      const xPai = pai ? (posicoes.get(pai)?.x ?? LAYOUT.margemX) : LAYOUT.margemX
      const desloc = ordenadas.length === 1 ? 0 : indice * LAYOUT.colunaLargura
      const x = ordenadas.length === 1 ? xPai : LAYOUT.margemX + desloc
      posicoes.set(chave, { x, y: LAYOUT.margemY + nivel * LAYOUT.linhaAltura })
    })
    ultimaLinha = nivel
  }
  soltos.forEach((chave, indice) => {
    posicoes.set(chave, {
      x: LAYOUT.margemX + (indice % 3) * LAYOUT.colunaLargura,
      y: LAYOUT.margemY + (ultimaLinha + 2 + Math.floor(indice / 3)) * LAYOUT.linhaAltura,
    })
  })
  return {
    ...grafo,
    nos: grafo.nos.map(no => {
      const p = posicoes.get(no.chave)
      return p && porChave.has(no.chave) ? { ...no, x: p.x, y: p.y } : no
    }),
  }
}

/** O grafo guardado ainda descreve a mesma fila que o fluxo v1 (mesmas chaves, mesma ordem, mesmas esperas)? */
export function graphMatchesChain(
  grafo: Graph,
  passos: ReadonlyArray<{ chave: string; tipo: 'mensagem' | 'verificar_compra'; esperarMinutos: number; ativo?: boolean }>,
): boolean {
  const cadeia = asChain(grafo)
  if (!cadeia) return false
  const esperados = passos.filter(passo => passo.ativo !== false)
  if (cadeia.length !== esperados.length) return false
  return cadeia.every((passo, i) => {
    const esperado = esperados[i]
    return passo.chave === esperado.chave && passo.tipo === esperado.tipo && passo.esperarMinutos === esperado.esperarMinutos
  })
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Rótulos em português (tela, histórico e simulação)
// ---------------------------------------------------------------------------------------------------------------------------------

export function describeCondition(condicao: GraphCondition | undefined, tipo: NodeKind = 'condicao'): string {
  if (tipo === 'verificar_compra') return 'A pessoa já comprou?'
  if (!condicao) return 'Pergunta'
  if (condicao.tipo === 'respondeu') return 'A pessoa respondeu depois do evento?'
  return condicao.tag ? `A pessoa tem a tag "${condicao.tag}"?` : 'A pessoa tem a tag...?'
}

export function branchLabel(no: GraphNode | undefined, ramo: 'sim' | 'nao'): string {
  if (!no) return ramo === 'sim' ? 'Sim' : 'Não'
  if (no.tipo === 'verificar_compra') return ramo === 'sim' ? 'Já comprou' : 'Ainda não comprou'
  if (no.condicao?.tipo === 'respondeu') return ramo === 'sim' ? 'Respondeu' : 'Não respondeu'
  if (no.condicao?.tipo === 'tem_tag') {
    const tag = no.condicao.tag ? `"${no.condicao.tag}"` : 'a tag'
    return ramo === 'sim' ? `Tem ${tag}` : `Não tem ${tag}`
  }
  return ramo === 'sim' ? 'Sim' : 'Não'
}

export function describeWait(minutos: number): string {
  if (minutos <= 0) return 'sem espera'
  const dias = Math.floor(minutos / 1440)
  const horas = Math.floor((minutos % 1440) / 60)
  const resto = minutos % 60
  const partes: string[] = []
  if (dias > 0) partes.push(`${dias} ${dias === 1 ? 'dia' : 'dias'}`)
  if (horas > 0) partes.push(`${horas} ${horas === 1 ? 'hora' : 'horas'}`)
  if (resto > 0) partes.push(`${resto} min`)
  return partes.length <= 1 ? partes[0] : `${partes.slice(0, -1).join(', ')} e ${partes[partes.length - 1]}`
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Validação de conteúdo do grafo (avisos e erros que a pessoa lê). Estrutura inválida já foi barrada em checkStructure.
// ---------------------------------------------------------------------------------------------------------------------------------

export type GraphProblemaCodigo =
  | 'GRAFO_ESTRUTURA'
  | 'GRAFO_GATILHO_SOLTO'
  | 'GRAFO_BLOCO_SOLTO'
  | 'GRAFO_ESPERA_SEM_DESTINO'
  | 'GRAFO_PERGUNTA_SEM_SAIDAS'
  | 'GRAFO_TAG_VAZIA'
  | 'GRAFO_TAG_LONGA'
  | 'GRAFO_CAMINHO_LONGO'
  | 'GRAFO_MUITOS_CAMINHOS'
  | 'GRAFO_SEM_MENSAGEM_ALCANCAVEL'
  | 'GRAFO_PERGUNTA_FORA_DO_GATILHO'
  | 'GRAFO_RESPOSTA_ENCERRA'
  | 'GRAFO_PAGOU_ENCERRA'

export interface GraphProblema {
  codigo: GraphProblemaCodigo
  gravidade: 'erro' | 'aviso'
  bloco: string
  campo?: string
  mensagem: string
}

export function validateGraphContent(grafo: Graph, ctx: { recuperacao: boolean; pararAoResponder?: boolean; pararAoPagar?: boolean }): GraphProblema[] {
  const problemas: GraphProblema[] = []
  const alcancaveis = reachableKeys(grafo)
  const entradas = new Map<string, number>()
  for (const aresta of grafo.arestas) entradas.set(aresta.para, (entradas.get(aresta.para) ?? 0) + 1)

  const primeira = outgoing(grafo, GATILHO_KEY, 'saida')
  if (!primeira) {
    problemas.push({
      codigo: 'GRAFO_GATILHO_SOLTO',
      gravidade: 'erro',
      bloco: 'gatilho',
      mensagem: 'Ligue o gatilho ao primeiro bloco. Puxe a linha da bolinha do gatilho até o bloco.',
    })
  }

  for (const no of grafo.nos) {
    if (no.tipo === 'gatilho') continue
    if (!alcancaveis.has(no.chave)) {
      problemas.push({
        codigo: 'GRAFO_BLOCO_SOLTO',
        gravidade: 'aviso',
        bloco: no.chave,
        mensagem: 'Este bloco está solto: nenhuma linha leva até ele, então ele nunca acontece.',
      })
      continue
    }
    if (no.tipo === 'espera' && !outgoing(grafo, no.chave, 'saida')) {
      problemas.push({
        codigo: 'GRAFO_ESPERA_SEM_DESTINO',
        gravidade: 'aviso',
        bloco: no.chave,
        mensagem: 'Esta espera não leva a nenhum bloco. Ligue a saída dela ao próximo passo.',
      })
    }
    if (no.tipo === 'condicao' || no.tipo === 'verificar_compra') {
      const sim = outgoing(grafo, no.chave, 'sim')
      const nao = outgoing(grafo, no.chave, 'nao')
      if (!sim && !nao) {
        problemas.push({
          codigo: 'GRAFO_PERGUNTA_SEM_SAIDAS',
          gravidade: 'aviso',
          bloco: no.chave,
          mensagem: 'Esta pergunta não leva a lugar nenhum. Ligue o "Sim" ou o "Não" a um bloco (saída sem linha encerra o fluxo daquela pessoa).',
        })
      }
    }
    if (no.tipo === 'condicao' && no.condicao?.tipo === 'tem_tag' && (no.condicao.tag ?? '').trim().length > GRAPH_LIMITS.maxTag) {
      problemas.push({
        codigo: 'GRAFO_TAG_LONGA',
        gravidade: 'erro',
        bloco: no.chave,
        campo: 'tag',
        mensagem: `O nome da tag aceita até ${GRAPH_LIMITS.maxTag} caracteres.`,
      })
    }
    if (no.tipo === 'condicao' && no.condicao?.tipo === 'tem_tag' && !(no.condicao.tag ?? '').trim()) {
      problemas.push({
        codigo: 'GRAFO_TAG_VAZIA',
        gravidade: 'erro',
        bloco: no.chave,
        campo: 'tag',
        mensagem: 'Escolha qual tag esta pergunta confere.',
      })
    }
    if (no.tipo === 'condicao' && no.condicao?.tipo === 'respondeu' && ctx.pararAoResponder === true) {
      problemas.push({
        codigo: 'GRAFO_RESPOSTA_ENCERRA',
        gravidade: 'aviso',
        bloco: no.chave,
        mensagem:
          'A opção "Parar quando a pessoa responder" está ligada: quem responde sai da automação antes desta pergunta, então o "Sim" nunca acontece. Desligue essa opção em Regras de envio para a pergunta separar quem respondeu.',
      })
    }
    if (no.tipo === 'verificar_compra' && ctx.pararAoPagar === true && outgoing(grafo, no.chave, 'sim')) {
      problemas.push({
        codigo: 'GRAFO_PAGOU_ENCERRA',
        gravidade: 'aviso',
        bloco: no.chave,
        mensagem:
          'A opção "Parar quando a pessoa pagar" está ligada: o aviso de compra encerra a automação antes desta verificação, então o que está ligado ao "Sim" pode não acontecer. Desligue essa opção em Regras de envio se quiser que o "Sim" siga.',
      })
    }
    if (no.tipo === 'verificar_compra' && !ctx.recuperacao) {
      problemas.push({
        codigo: 'GRAFO_PERGUNTA_FORA_DO_GATILHO',
        gravidade: 'aviso',
        bloco: no.chave,
        mensagem: 'Em compra aprovada a pessoa já pagou: esta verificação sempre segue pelo "Não".',
      })
    }
  }

  const alcancaMensagem = grafo.nos.some(no => no.tipo === 'mensagem' && alcancaveis.has(no.chave))
  if (primeira && !alcancaMensagem) {
    problemas.push({
      codigo: 'GRAFO_SEM_MENSAGEM_ALCANCAVEL',
      gravidade: 'erro',
      bloco: 'gatilho',
      mensagem: 'Nenhuma mensagem está ligada ao gatilho. Ligue pelo menos uma mensagem.',
    })
  }

  if (longestPathMinutes(grafo) > GRAPH_LIMITS.maxMinutosPorCaminho) {
    problemas.push({
      codigo: 'GRAFO_CAMINHO_LONGO',
      gravidade: 'erro',
      bloco: 'gatilho',
      mensagem: 'Um dos caminhos passa de 30 dias de espera. Diminua alguma espera.',
    })
  }

  const { truncado } = enumeratePaths(grafo, GRAPH_LIMITS.maxCaminhos)
  if (truncado) {
    problemas.push({
      codigo: 'GRAFO_MUITOS_CAMINHOS',
      gravidade: 'aviso',
      bloco: 'gatilho',
      mensagem: `O fluxo tem mais de ${GRAPH_LIMITS.maxCaminhos} caminhos diferentes. A simulação mostra só os primeiros.`,
    })
  }
  return problemas
}
