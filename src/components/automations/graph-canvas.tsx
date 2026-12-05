'use client'

// Quadro do fluxo em GRAFO (fatia 12). É o comportamento NATIVO do React Flow, no estilo "mini chat":
//  - blocos soltos, posição livre (arrastar de qualquer ponto do bloco), posição salva ao soltar;
//  - ligar = puxar a linha da bolinha de saída de um bloco até outro bloco (ou tocar na bolinha e depois no destino, no celular);
//  - soltar a linha no vazio abre a escolha do próximo bloco, já ligado;
//  - apagar linha = tocar na linha e no X (ou Delete); apagar bloco = botão no painel ou Delete com o bloco selecionado;
//  - pergunta (Verificar compra, "respondeu?", "tem a tag?") com duas saídas rotuladas "Sim" e "Não".
// Sem minimapa. Zoom por botões, Ctrl + roda ou pinça. A roda sozinha rola a página (preventScrolling desligado).
//
// Versão da biblioteca: @xyflow/react 13.0.3. Nós controlados: este componente mantém os nós em useState e aplica
// `changes.applyTo(nodes)` (NodeChangeset); NÃO existe applyNodeChanges nesta versão. Nenhum teste automático importa este arquivo
// (a biblioteca não está instalada na árvore de teste): a lógica de ligar, validar e posicionar está em flow-graph.ts e graph-state.ts.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getBezierPath,
  useReactFlow,
  useReactFlowStoreApi,
  type Connection,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type FinalConnectionState,
  type Node,
  type NodeProps,
  type NodeTypes,
  type OnNodesChange,
} from '@xyflow/react'
import {
  BadgeCheck,
  CircleHelp,
  Clock,
  Layers,
  LayoutGrid,
  Maximize2,
  MessageSquare,
  Minus,
  Pencil,
  Plus,
  ShieldCheck,
  Tag,
  X,
  Zap,
} from 'lucide-react'
import { getTriggerLabel, type AutomationTrigger } from '@/lib/automations/catalog'
import { blockLabel } from '@/lib/automations/flow-steps'
import {
  GATILHO_KEY,
  connect,
  describeCondition,
  describeWait,
  handlesOf,
  waitMinutes,
  type Graph,
  type GraphNode,
  type HandleId,
  type NodeKind,
} from '@/lib/automations/flow-graph'
import type { NodeCounter } from '@/lib/automations/graph-history'
import type { Problema } from '@/lib/automations/validate'
import { cn } from '@/lib/utils'
import type { EditorStep, FlowSelection } from './flow-reducer'
import { nodeAtPoint, type AddGraphKind, type NodeRect } from './graph-state'

const NODE_WIDTH = 260
/** Altura usada só quando o quadro ainda não mediu o bloco. */
const NODE_HEIGHT_FALLBACK = 96

interface BlockSummary {
  erros: number
  avisos: number
}

interface GraphNodeData extends Record<string, unknown> {
  chave: string
  tipo: NodeKind
  titulo: string
  resumo: string
  rotuloTipo: string
  selecionado: boolean
  erros: number
  avisos: number
  contador: NodeCounter | null
  somenteLeitura: boolean
  saidas: ReadonlyArray<{ id: HandleId; rotulo: string; ligada: boolean }>
}

type GraphRfNode = Node<GraphNodeData, 'bloco'>

interface GraphEdgeData extends Record<string, unknown> {
  tom: 'neutro' | 'sim' | 'nao'
  somenteLeitura: boolean
}

type GraphRfEdge = Edge<GraphEdgeData, 'linha'>

interface CanvasContextValue {
  onSelect: (chave: string) => void
  onDeleteEdge: (id: string) => void
}

const CanvasContext = createContext<CanvasContextValue>({
  onSelect: () => undefined,
  onDeleteEdge: () => undefined,
})

const KIND_STYLE: Record<NodeKind, { icone: typeof Zap; caixa: string; rotulo: string }> = {
  gatilho: {
    icone: Zap,
    caixa: 'bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/20',
    rotulo: 'Gatilho',
  },
  espera: {
    icone: Clock,
    caixa: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20',
    rotulo: 'Esperar',
  },
  mensagem: {
    icone: Layers,
    caixa: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20',
    rotulo: 'Mensagem',
  },
  verificar_compra: {
    icone: BadgeCheck,
    caixa: 'bg-teal-500/10 text-teal-700 dark:text-teal-400 border-teal-500/20',
    rotulo: 'Pergunta',
  },
  condicao: {
    icone: CircleHelp,
    caixa: 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20',
    rotulo: 'Pergunta',
  },
}

const HANDLE_BASE =
  '!h-4 !w-4 !border-2 !border-surface-raised before:absolute before:-inset-3 before:content-[""] max-md:!h-6 max-md:!w-6'

function BlocoNode({ data }: NodeProps<GraphRfNode>) {
  const { onSelect } = useContext(CanvasContext)
  const estilo = KIND_STYLE[data.tipo]
  const Icone = data.tipo === 'mensagem' && data.rotuloTipo === 'texto' ? MessageSquare : estilo.icone
  const temPergunta = data.saidas.length > 1

  return (
    <div
      className={cn(
        'relative rounded-2xl border bg-surface-raised p-3.5 shadow-xs transition-colors',
        data.erros > 0 ? 'border-rose-500/50' : 'border-line-subtle',
        data.selecionado && 'ring-2 ring-cyan-400/60 border-cyan-400/60',
      )}
      style={{ width: NODE_WIDTH }}
    >
      {data.tipo !== 'gatilho' ? (
        <Handle
          type="target"
          position={Position.Top}
          isConnectableStart={false}
          isConnectable={!data.somenteLeitura}
          aria-label={`Receber uma linha em ${data.titulo}`}
          className={cn(HANDLE_BASE, '!bg-slate-500')}
        />
      ) : null}

      <div className="flex items-start gap-2.5">
        <div
          className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border', estilo.caixa)}
          aria-hidden="true"
        >
          <Icone size={17} />
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-body font-semibold leading-snug text-fg">{data.titulo}</p>
          <p className="text-micro leading-relaxed text-fg-muted line-clamp-2">{data.resumo}</p>
        </div>
        <button
          type="button"
          onClick={() => onSelect(data.chave)}
          aria-label={`Editar ${data.titulo}`}
          className="nodrag nopan focus-ring flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-line-subtle bg-surface-inset text-fg-muted hover:text-fg md:h-8 md:w-8"
        >
          <Pencil size={14} aria-hidden="true" />
        </button>
      </div>

      {data.erros > 0 || data.avisos > 0 || data.contador ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {data.erros > 0 ? (
            <span className="inline-flex items-center rounded-full border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
              {data.erros === 1 ? '1 erro' : `${data.erros} erros`}
            </span>
          ) : null}
          {data.avisos > 0 ? (
            <span className="inline-flex items-center rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
              {data.avisos === 1 ? '1 aviso' : `${data.avisos} avisos`}
            </span>
          ) : null}
          {data.contador ? (
            <span className="inline-flex items-center rounded-full border border-line-subtle bg-surface-inset px-2 py-0.5 text-[10px] font-semibold text-fg-muted">
              {data.contador.enviados + data.contador.respondidos} pessoas passaram
            </span>
          ) : null}
        </div>
      ) : null}

      {data.saidas.map((saida, indice) => {
        const esquerda = data.saidas.length === 1 ? 50 : indice === 0 ? 27 : 73
        return (
          <div key={saida.id}>
            <Handle
              id={saida.id}
              type="source"
              position={Position.Bottom}
              isConnectableEnd={false}
              isConnectable={!data.somenteLeitura}
              aria-label={temPergunta ? `Saída ${saida.rotulo} de ${data.titulo}` : `Saída de ${data.titulo}`}
              style={{ left: `${esquerda}%` }}
              className={cn(
                HANDLE_BASE,
                saida.id === 'sim' ? '!bg-emerald-500' : saida.id === 'nao' ? '!bg-rose-500' : '!bg-cyan-500',
                !saida.ligada && 'ring-2 ring-cyan-400/40',
              )}
            />
            {temPergunta ? (
              <span
                className={cn(
                  'pointer-events-none absolute -bottom-6 -translate-x-1/2 text-[11px] font-semibold',
                  saida.id === 'sim' ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300',
                )}
                style={{ left: `${esquerda}%` }}
              >
                {saida.rotulo}
              </span>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function LinhaEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  selected,
  data,
}: EdgeProps<GraphRfEdge>) {
  const { onDeleteEdge } = useContext(CanvasContext)
  const [caminho, meioX, meioY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  })
  const cor =
    data?.tom === 'sim' ? 'var(--color-emerald-500, #10b981)' : data?.tom === 'nao' ? 'var(--color-rose-500, #f43f5e)' : 'var(--color-cyan-500, #06b6d4)'
  return (
    <>
      <BaseEdge
        id={id}
        path={caminho}
        markerEnd={markerEnd}
        interactionWidth={32}
        style={{ stroke: cor, strokeWidth: selected ? 3.5 : 2 }}
      />
      {selected && !data?.somenteLeitura ? (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan absolute"
            style={{ transform: `translate(-50%, -50%) translate(${meioX}px, ${meioY}px)`, pointerEvents: 'all' }}
          >
            <button
              type="button"
              onClick={() => onDeleteEdge(id)}
              aria-label="Apagar esta linha"
              className="focus-ring flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border border-rose-500/40 bg-surface-raised text-rose-700 shadow-sm hover:bg-rose-500/10 dark:text-rose-300 md:h-8 md:w-8"
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  )
}

const NODE_TYPES: NodeTypes = { bloco: BlocoNode }
const EDGE_TYPES: EdgeTypes = { linha: LinhaEdge }

export interface GraphCanvasProps {
  grafo: Graph
  etapas: readonly EditorStep[]
  evento: AutomationTrigger
  problemas: readonly Problema[]
  selecionado: FlowSelection
  somenteLeitura: boolean
  contadores?: ReadonlyMap<string, NodeCounter>
  aviso: string | null
  /** Por que um tipo de bloco não pode ser criado agora (null = pode). */
  motivoNaoAdicionar: (tipo: AddGraphKind) => string | null
  onSelect: (alvo: FlowSelection) => void
  onMove: (chave: string, x: number, y: number) => void
  onConnect: (de: string, saida: HandleId, para: string) => void
  onDisconnect: (id: string) => void
  onAdd: (tipo: AddGraphKind, posicao: { x: number; y: number }, ligarDe?: { de: string; saida: HandleId }) => void
  onRequestDelete: (chave: string) => void
  onOrganizar: () => void
  onAviso: (mensagem: string) => void
  onAvisoLimpar: () => void
}

const PALETA: ReadonlyArray<{ tipo: AddGraphKind; rotulo: string; icone: typeof Zap }> = [
  { tipo: 'modelo', rotulo: 'Mensagem de modelo', icone: Layers },
  { tipo: 'texto', rotulo: 'Mensagem de texto', icone: MessageSquare },
  { tipo: 'espera', rotulo: 'Esperar', icone: Clock },
  { tipo: 'verificar', rotulo: 'Verificar compra', icone: BadgeCheck },
  { tipo: 'respondeu', rotulo: 'Respondeu?', icone: CircleHelp },
  { tipo: 'tem_tag', rotulo: 'Tem a tag?', icone: Tag },
]

function newKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => {
    const rand = Math.floor(Math.random() * 16)
    return (char === 'x' ? rand : (rand & 0x3) | 0x8).toString(16)
  })
}

function summarizeProblems(problemas: readonly Problema[]): Map<string, BlockSummary> {
  const mapa = new Map<string, BlockSummary>()
  for (const problema of problemas) {
    const atual = mapa.get(problema.bloco) ?? { erros: 0, avisos: 0 }
    if (problema.gravidade === 'erro') atual.erros += 1
    else atual.avisos += 1
    mapa.set(problema.bloco, atual)
  }
  return mapa
}

function describeNode(
  no: GraphNode,
  etapas: readonly EditorStep[],
  evento: AutomationTrigger,
): { titulo: string; resumo: string; rotuloTipo: string } {
  if (no.tipo === 'gatilho') {
    return { titulo: 'Gatilho', resumo: getTriggerLabel(evento), rotuloTipo: 'gatilho' }
  }
  if (no.tipo === 'espera') {
    return { titulo: 'Esperar', resumo: describeWait(waitMinutes(no)), rotuloTipo: 'espera' }
  }
  if (no.tipo === 'condicao') {
    return { titulo: 'Pergunta', resumo: describeCondition(no.condicao), rotuloTipo: no.condicao?.tipo ?? 'condicao' }
  }
  // Mensagem e Verificar compra usam o MESMO rótulo do painel e da lista de pontos a resolver ("Mensagem 2", "Verificar compra").
  // A numeração é a da ordem de criação: o bloco guarda o nome mesmo se a pessoa mudar as linhas de lugar.
  const indice = etapas.findIndex(etapa => etapa.chave === no.chave)
  const etapa = indice >= 0 ? etapas[indice] : undefined
  const titulo = indice >= 0 ? blockLabel(etapas, indice) : 'Mensagem'
  if (no.tipo === 'verificar_compra') {
    return { titulo, resumo: 'A pessoa já comprou? Sim segue a saída verde, Não a vermelha.', rotuloTipo: 'verificar' }
  }
  if (etapa?.tipo === 'texto') {
    const texto = etapa.texto.trim()
    return { titulo, resumo: texto ? texto.slice(0, 90) : 'Escreva o texto desta mensagem.', rotuloTipo: 'texto' }
  }
  if (etapa?.tipo === 'modelo') {
    return { titulo, resumo: etapa.modelo ? etapa.modelo.nome : 'Escolha um modelo aprovado.', rotuloTipo: 'modelo' }
  }
  return { titulo, resumo: 'Mensagem', rotuloTipo: 'modelo' }
}

function buildNodes(props: GraphCanvasProps): GraphRfNode[] {
  const resumoProblemas = summarizeProblems(props.problemas)
  const selecionadoChave =
    props.selecionado === 'gatilho'
      ? GATILHO_KEY
      : props.selecionado && props.selecionado.startsWith('mensagem:')
        ? props.selecionado.slice('mensagem:'.length)
        : null

  return props.grafo.nos.map<GraphRfNode>(no => {
    const descricao = describeNode(no, props.etapas, props.evento)
    const resumo = resumoProblemas.get(no.chave) ?? { erros: 0, avisos: 0 }
    const saidas = handlesOf(no.tipo).map(id => ({
      id,
      rotulo: id === 'sim' ? 'Sim' : id === 'nao' ? 'Não' : 'Saída',
      ligada: props.grafo.arestas.some(aresta => aresta.de === no.chave && aresta.saida === id),
    }))
    return {
      id: no.chave,
      type: 'bloco',
      position: { x: no.x, y: no.y },
      draggable: !props.somenteLeitura,
      deletable: false,
      selected: selecionadoChave === no.chave,
      data: {
        chave: no.chave,
        tipo: no.tipo,
        titulo: descricao.titulo,
        resumo: descricao.resumo,
        rotuloTipo: descricao.rotuloTipo,
        selecionado: selecionadoChave === no.chave,
        erros: resumo.erros,
        avisos: resumo.avisos,
        contador: props.contadores?.get(no.chave) ?? null,
        somenteLeitura: props.somenteLeitura,
        saidas,
      },
    }
  })
}

function buildEdges(grafo: Graph, somenteLeitura: boolean, selecionada: string | null): GraphRfEdge[] {
  return grafo.arestas.map<GraphRfEdge>(aresta => ({
    id: aresta.id,
    type: 'linha',
    source: aresta.de,
    sourceHandle: aresta.saida,
    target: aresta.para,
    selected: selecionada === aresta.id,
    markerEnd: { type: MarkerType.ArrowClosed },
    data: { tom: aresta.saida === 'sim' ? 'sim' : aresta.saida === 'nao' ? 'nao' : 'neutro', somenteLeitura },
  }))
}

function mergeNodes(anteriores: GraphRfNode[], novos: GraphRfNode[]): GraphRfNode[] {
  const porId = new Map(anteriores.map(no => [no.id, no]))
  return novos.map(no => {
    const anterior = porId.get(no.id)
    if (!anterior) return no
    return {
      ...anterior,
      position: anterior.dragging ? anterior.position : no.position,
      data: no.data,
      selected: no.selected,
      draggable: no.draggable,
      deletable: no.deletable,
    }
  })
}

function isTypingTarget(alvo: EventTarget | null): boolean {
  if (!(alvo instanceof HTMLElement)) return false
  const tag = alvo.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || alvo.isContentEditable
}

interface PendingDrop {
  de: string
  saida: HandleId
  x: number
  y: number
}

function GraphCanvasInner(props: GraphCanvasProps) {
  const { grafo, somenteLeitura, aviso, onAvisoLimpar } = props
  const { screenToFlowPosition, zoomIn, zoomOut, fitView } = useReactFlow<GraphRfNode, GraphRfEdge>()
  const { connectionStore } = useReactFlowStoreApi()
  const areaRef = useRef<HTMLDivElement | null>(null)
  const [linhaSelecionada, setLinhaSelecionada] = useState<string | null>(null)
  const [pendente, setPendente] = useState<PendingDrop | null>(null)

  const desejados = useMemo(() => buildNodes(props), [props])
  const [nos, setNos] = useState<GraphRfNode[]>(desejados)
  useEffect(() => {
    setNos(anteriores => mergeNodes(anteriores, desejados))
  }, [desejados])

  const onNodesChange: OnNodesChange<GraphRfNode> = useCallback(mudancas => {
    setNos(anteriores => mudancas.applyTo(anteriores))
  }, [])

  const linhas = useMemo(
    () => buildEdges(grafo, somenteLeitura, linhaSelecionada),
    [grafo, somenteLeitura, linhaSelecionada],
  )

  useEffect(() => {
    if (!aviso) return
    const id = window.setTimeout(onAvisoLimpar, 6000)
    return () => window.clearTimeout(id)
  }, [aviso, onAvisoLimpar])

  const handleSelect = useCallback(
    (chave: string) => {
      setLinhaSelecionada(null)
      props.onSelect(chave === GATILHO_KEY ? 'gatilho' : `mensagem:${chave}`)
    },
    [props],
  )

  const handleDeleteEdge = useCallback(
    (id: string) => {
      setLinhaSelecionada(null)
      props.onDisconnect(id)
    },
    [props],
  )

  const contexto = useMemo<CanvasContextValue>(
    () => ({ onSelect: handleSelect, onDeleteEdge: handleDeleteEdge }),
    [handleSelect, handleDeleteEdge],
  )

  const onConnect = useCallback(
    (ligacao: Connection) => {
      const saida = ligacao.sourceHandle
      if (!ligacao.source || !ligacao.target) return
      if (saida !== 'saida' && saida !== 'sim' && saida !== 'nao') return
      props.onConnect(ligacao.source, saida, ligacao.target)
    },
    [props],
  )

  const isValidConnection = useCallback(
    (ligacao: Edge | Connection) => {
      const saida = ligacao.sourceHandle
      if (!ligacao.source || !ligacao.target) return false
      if (saida !== 'saida' && saida !== 'sim' && saida !== 'nao') return false
      return connect(grafo, { de: ligacao.source, saida, para: ligacao.target }).ok
    },
    [grafo],
  )

  // Caminho ÚNICO de ligar: a bolinha de destino (onConnect), o corpo do bloco (soltar a linha em cima dele) e o toque no bloco passam
  // todos por props.onConnect, que cai no reducer (GRAFO_CONECTAR). As validações e as mensagens em português são as mesmas.
  const ligarAoBloco = useCallback(
    (de: string, saida: HandleId, para: string) => {
      props.onConnect(de, saida, para)
    },
    [props],
  )

  const retangulos = useCallback(
    (): NodeRect[] =>
      nos.map(no => ({
        id: no.id,
        x: no.position.x,
        y: no.position.y,
        width: no.measured?.width ?? no.width ?? NODE_WIDTH,
        height: no.measured?.height ?? no.height ?? NODE_HEIGHT_FALLBACK,
      })),
    [nos],
  )

  const onConnectEnd = useCallback(
    (evento: MouseEvent | TouchEvent, estado: FinalConnectionState) => {
      if (somenteLeitura) return
      const saida = estado.fromHandle?.id
      const de = estado.fromNode?.id
      if (!de || (saida !== 'saida' && saida !== 'sim' && saida !== 'nao')) return
      // Soltou em cima de uma bolinha de destino: o onConnect do quadro já cuida do que é válido; aqui só explica a recusa.
      if (estado.toNode) {
        if (estado.isValid === false) {
          const resultado = connect(grafo, { de, saida, para: estado.toNode.id })
          if (!resultado.ok) props.onAviso(resultado.motivo)
          // A ligação é boa, mas o quadro achou a bolinha errada do bloco (a de saída, perto do centro): liga ao bloco mesmo assim.
          else ligarAoBloco(de, saida, estado.toNode.id)
        }
        return
      }
      // Soltou fora de qualquer bolinha: onde caiu? O ponto vem do dedo ou do mouse (tela) e é convertido para o quadro.
      const toque = 'changedTouches' in evento ? evento.changedTouches[0] : null
      const ponteiro = toque ?? (evento as MouseEvent)
      const ponto =
        typeof ponteiro?.clientX === 'number' && typeof ponteiro?.clientY === 'number'
          ? screenToFlowPosition({ x: ponteiro.clientX, y: ponteiro.clientY })
          : estado.to
      if (!ponto) return
      const destino = nodeAtPoint(retangulos(), ponto)
      if (destino) {
        ligarAoBloco(de, saida, destino)
        return
      }
      setPendente({ de, saida, x: ponto.x, y: ponto.y })
    },
    [grafo, ligarAoBloco, props, retangulos, screenToFlowPosition, somenteLeitura],
  )

  // Modo toque (connectOnClick): toca na bolinha de saída (o quadro guarda a origem) e depois em QUALQUER ponto do bloco de destino.
  const tocarNoBloco = useCallback(
    (chave: string) => {
      const inicio = connectionStore.getState().connectionClickStartHandle
      if (!somenteLeitura && inicio && inicio.type === 'source' && inicio.nodeId !== chave) {
        const saida = inicio.id
        connectionStore.setState({ connectionClickStartHandle: null })
        if (saida === 'saida' || saida === 'sim' || saida === 'nao') {
          ligarAoBloco(inicio.nodeId, saida, chave)
          return
        }
      }
      // Tocar na bolinha de saída também dispara o clique do bloco: com a ligação em andamento nesse mesmo bloco, não abre o painel por cima.
      if (!somenteLeitura && inicio && inicio.type === 'source' && inicio.nodeId === chave) return
      handleSelect(chave)
      areaRef.current?.focus({ preventScroll: true })
    },
    [connectionStore, handleSelect, ligarAoBloco, somenteLeitura],
  )

  const adicionarNoCentro = useCallback(
    (tipo: AddGraphKind) => {
      const area = areaRef.current?.getBoundingClientRect()
      const centro = area
        ? screenToFlowPosition({ x: area.left + area.width / 2, y: area.top + area.height / 2 })
        : { x: 120, y: 120 }
      props.onAdd(tipo, { x: Math.round(centro.x - NODE_WIDTH / 2), y: Math.round(centro.y - 40) })
    },
    [props, screenToFlowPosition],
  )

  const escolherDoPendente = useCallback(
    (tipo: AddGraphKind) => {
      if (!pendente) return
      props.onAdd(tipo, { x: pendente.x, y: pendente.y }, { de: pendente.de, saida: pendente.saida })
      setPendente(null)
    },
    [pendente, props],
  )

  const onKeyDown = useCallback(
    (evento: KeyboardEvent<HTMLDivElement>) => {
      if (somenteLeitura || isTypingTarget(evento.target)) return
      if (evento.key === 'Escape') {
        setPendente(null)
        setLinhaSelecionada(null)
        return
      }
      if (evento.key !== 'Delete' && evento.key !== 'Backspace') return
      // Apagar só vale com o foco no próprio quadro (onde o clique em um bloco ou linha deixa o foco), nunca em um botão ou painel dentro dele.
      if (evento.target !== evento.currentTarget) return
      if (linhaSelecionada) {
        evento.preventDefault()
        handleDeleteEdge(linhaSelecionada)
        return
      }
      const selecionado = props.selecionado
      if (selecionado && selecionado.startsWith('mensagem:')) {
        evento.preventDefault()
        props.onRequestDelete(selecionado.slice('mensagem:'.length))
      }
    },
    [handleDeleteEdge, linhaSelecionada, props, somenteLeitura],
  )

  // O enquadramento inicial roda antes de os blocos terem tamanho: refaz quando a quantidade de blocos muda.
  // fitView fica numa ref para o efeito rodar só quando a quantidade muda, nunca a cada arrasto.
  const totalDeBlocos = nos.length
  const fitViewRef = useRef(fitView)
  useEffect(() => {
    fitViewRef.current = fitView
  }, [fitView])
  useEffect(() => {
    const espera = setTimeout(() => void fitViewRef.current({ padding: '10%', maxZoom: 1 }), 150)
    return () => clearTimeout(espera)
  }, [totalDeBlocos])

  const botaoBase =
    'focus-ring inline-flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-line-subtle bg-surface-raised px-3 text-micro font-semibold text-fg shadow-xs hover:bg-surface-inset disabled:cursor-not-allowed disabled:opacity-50 md:h-9'

  return (
    <CanvasContext.Provider value={contexto}>
    <div className="flex flex-col gap-2">
    <div
      className="flex gap-1.5 overflow-x-auto p-0.5 md:flex-wrap md:overflow-visible"
      role="toolbar"
      aria-label="Adicionar bloco ao quadro"
    >
      {!somenteLeitura
        ? PALETA.map(item => {
            const motivo = props.motivoNaoAdicionar(item.tipo)
            const Icone = item.icone
            return (
              <button
                key={item.tipo}
                type="button"
                disabled={motivo !== null}
                title={motivo ?? undefined}
                onClick={() => adicionarNoCentro(item.tipo)}
                className={botaoBase}
              >
                <Plus size={14} aria-hidden="true" />
                <Icone size={14} aria-hidden="true" />
                <span>{item.rotulo}</span>
              </button>
            )
          })
        : null}
      <button type="button" onClick={() => props.onSelect('regras')} className={cn(botaoBase, 'md:ml-auto')}>
        <ShieldCheck size={14} aria-hidden="true" />
        <span>Regras de envio</span>
      </button>
    </div>
      <div
        ref={areaRef}
        onKeyDown={onKeyDown}
        // tabIndex faz o clique em um bloco ou linha deixar o foco no quadro, e é daí que Delete/Backspace apagam o selecionado.
        // (Os blocos do quadro não são focáveis: nodesFocusable={false}.)
        tabIndex={0}
        role="group"
        className="relative outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60 h-[68vh] min-h-[440px] overflow-hidden rounded-2xl border border-line-subtle bg-surface-inset md:h-[640px]"
        aria-label="Quadro do fluxo: blocos soltos ligados por linhas"
      >
        <ReactFlow<GraphRfNode, GraphRfEdge>
          nodes={nos}
          edges={linhas}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onNodesChange={onNodesChange}
          onConnect={onConnect}
          onConnectEnd={onConnectEnd}
          isValidConnection={isValidConnection}
          onNodeDragStop={(_evento, no) => props.onMove(no.id, no.position.x, no.position.y)}
          onNodeClick={(_evento, no) => tocarNoBloco(no.id)}
          onEdgeClick={(_evento, linha) => {
            setLinhaSelecionada(linha.id)
            areaRef.current?.focus({ preventScroll: true })
          }}
          onPaneClick={() => {
            connectionStore.setState({ connectionClickStartHandle: null })
            setLinhaSelecionada(null)
            setPendente(null)
            props.onSelect(null)
          }}
          nodesDraggable={!somenteLeitura}
          nodesConnectable={!somenteLeitura}
          nodesFocusable={false}
          elementsSelectable
          connectOnClick
          connectionRadius={36}
          deleteKeyCode={null}
          preventScrolling={false}
          zoomOnScroll={false}
          zoomActivationKeyCode={['Control', 'Meta']}
          zoomOnPinch
          zoomOnDoubleClick={false}
          panOnDrag
          minZoom={0.3}
          maxZoom={1.5}
          fitView
          fitViewOptions={{ padding: '10%', maxZoom: 1 }}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} />

          <Panel position="bottom-right" className="!m-2">
            <div className="flex gap-1.5">
              {!somenteLeitura ? (
                <button type="button" onClick={props.onOrganizar} className={botaoBase}>
                  <LayoutGrid size={14} aria-hidden="true" />
                  <span>Organizar</span>
                </button>
              ) : null}
              <button type="button" onClick={() => void zoomOut()} aria-label="Diminuir o zoom" className={botaoBase}>
                <Minus size={14} aria-hidden="true" />
              </button>
              <button type="button" onClick={() => void zoomIn()} aria-label="Aumentar o zoom" className={botaoBase}>
                <Plus size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => void fitView({ padding: '10%', maxZoom: 1 })}
                aria-label="Ajustar o quadro na tela"
                className={botaoBase}
              >
                <Maximize2 size={14} aria-hidden="true" />
              </button>
            </div>
          </Panel>

          {aviso ? (
            <Panel position="bottom-center" className="!mb-14 max-w-[90%]">
              <p
                role="status"
                className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-micro text-amber-800 dark:text-amber-200"
              >
                {aviso}
              </p>
            </Panel>
          ) : null}
        </ReactFlow>

        {pendente ? (
          <div
            role="dialog"
            aria-label="Escolha o próximo bloco"
            className="absolute inset-x-3 bottom-3 z-10 rounded-2xl border border-line-subtle bg-surface-raised p-3 shadow-lg md:inset-x-auto md:right-3 md:w-72"
          >
            <p className="mb-2 text-micro font-semibold text-fg">Qual bloco vem depois?</p>
            <div className="grid grid-cols-2 gap-1.5">
              {PALETA.map(item => {
                const motivo = props.motivoNaoAdicionar(item.tipo)
                return (
                  <button
                    key={item.tipo}
                    type="button"
                    disabled={motivo !== null}
                    title={motivo ?? undefined}
                    onClick={() => escolherDoPendente(item.tipo)}
                    className={cn(botaoBase, 'justify-start')}
                  >
                    {item.rotulo}
                  </button>
                )
              })}
            </div>
            <button type="button" onClick={() => setPendente(null)} className={cn(botaoBase, 'mt-2 w-full justify-center')}>
              Cancelar
            </button>
          </div>
        ) : null}
      </div>
    {!somenteLeitura ? (
      <p className="text-micro text-fg-muted">
        <span className="hidden md:inline">Puxe a linha da bolinha até outro bloco. Solte no espaço vazio para criar um bloco novo.</span>
        <span className="md:hidden">Toque na bolinha de saída e depois no bloco de destino.</span>
      </p>
    ) : null}
    </div>
    </CanvasContext.Provider>
  )
}

export function GraphCanvas(props: GraphCanvasProps) {
  return (
    <ReactFlowProvider>
      <GraphCanvasInner {...props} />
    </ReactFlowProvider>
  )
}

export { newKey as newGraphKey }
