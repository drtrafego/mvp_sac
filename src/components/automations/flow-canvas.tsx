'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
} from 'react'
import {
  Background,
  BackgroundVariant,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type EdgeTypes,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react'
import { Lock, Maximize2, Minus, Plus, Unlock } from 'lucide-react'
import {
  getPlatformLabel,
  getTriggerLabel,
  isRecoveryTrigger,
} from '@/lib/automations/catalog'
import { formatDurationPtBr } from '@/lib/automations/mapping'
import { MAX_AUTOMATION_STEPS } from '@/lib/automations/schemas'
import type { Problema } from '@/lib/automations/validate'
import { cn } from '@/lib/utils'
import { FlowConnectorContext, FlowConnectorEdge } from './connector'
import { FlowBlock } from './flow-block'
import {
  CANVAS_PADDING_TOP,
  DEFAULT_NODE_WIDTH,
  computeFlowLayout,
  type AutomationFlowEdge,
  type AutomationFlowNode,
  type EditorState,
  type EndFlowNode,
  type FlowFocusTarget,
  type FlowSelection,
  type RulesFlowNode,
  type StepFlowNode,
  type TriggerFlowNode,
} from './flow-reducer'
import type { ClientCheckoutProduct } from './types'
import { WaitPill } from './wait-pill'

const DAY_SHORT_LABELS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'] as const

const HIDDEN_HANDLE_CLASS =
  '!w-2 !h-2 !min-w-0 !min-h-0 !border-0 !bg-transparent !opacity-0 pointer-events-none'

interface BlockProblemsSummary {
  erros: number
  avisos: number
}

interface FlowNodeContextValue {
  selecionado: FlowSelection
  activeTabTarget: FlowFocusTarget
  produtosCatalogo: readonly ClientCheckoutProduct[]
  problemasPorAlvo: ReadonlyMap<string, BlockProblemsSummary>
  onSelect: (target: FlowFocusTarget) => void
  onTargetFocus: (target: FlowFocusTarget) => void
  onTargetKeyDown: (target: FlowFocusTarget, event: KeyboardEvent<HTMLButtonElement>) => void
  registerRef: (target: FlowFocusTarget, element: HTMLButtonElement | null) => void
}

const EMPTY_PROBLEM_COUNT: BlockProblemsSummary = { erros: 0, avisos: 0 }

const FlowNodeContext = createContext<FlowNodeContextValue>({
  selecionado: null,
  activeTabTarget: 'gatilho',
  produtosCatalogo: [],
  problemasPorAlvo: new Map(),
  onSelect: () => {},
  onTargetFocus: () => {},
  onTargetKeyDown: () => {},
  registerRef: () => {},
})

function formatTriggerProducts(
  productIds: readonly number[],
  catalog: readonly ClientCheckoutProduct[],
): string {
  if (productIds.length === 0) return 'Todos os produtos'
  const byId = new Map(catalog.map(product => [product.id, product]))
  const names = productIds.map(id => {
    const found = byId.get(id)
    return found?.name || found?.externalId || `Produto #${id}`
  })
  if (names.length === 1) return names[0]
  if (names.length === 2) return `${names[0]} e ${names[1]}`
  return `${names[0]}, ${names[1]} e +${names.length - 2}`
}

function formatRulesSummary(data: RulesFlowNode['data']): string {
  const windowText = data.regras.janela
    ? `${data.regras.janela.dias
        .slice()
        .sort((a, b) => a - b)
        .map(day => DAY_SHORT_LABELS[day] ?? '')
        .filter(Boolean)
        .join(', ')} · ${data.regras.janela.inicio}–${data.regras.janela.fim}`
    : 'Sem restrição de horário'

  const stopReasons: string[] = []
  if (isRecoveryTrigger(data.evento) && data.regras.pararQuando.pagamento) {
    stopReasons.push('pagar')
  }
  if (data.regras.pararQuando.reembolso) stopReasons.push('reembolso')
  if (data.regras.pararQuando.resposta) stopReasons.push('responder')

  const stopText =
    stopReasons.length > 0 ? `Para se ${stopReasons.join(', ')}` : 'Sem parada automática'
  const limitText = isRecoveryTrigger(data.evento)
    ? `Máx. ${data.regras.maxPor24h}/24h`
    : 'Sem limite por contato'

  return `${windowText} · ${stopText} · ${limitText}`
}

function TriggerFlowNodeView({ data }: NodeProps<TriggerFlowNode>) {
  const ctx = useContext(FlowNodeContext)
  const triggerLabel = getTriggerLabel(data.gatilho.evento)
  const platformLabel = getPlatformLabel(data.gatilho.plataforma)
  const productsLabel = formatTriggerProducts(data.gatilho.produtoIds, ctx.produtosCatalogo)
  const resumo = `${triggerLabel} · ${platformLabel} · ${productsLabel}`
  const problemas = ctx.problemasPorAlvo.get('gatilho') ?? EMPTY_PROBLEM_COUNT

  return (
    <div className="relative">
      <FlowBlock
        tipo="gatilho"
        titulo="Gatilho"
        resumo={resumo}
        ariaLabel={`Gatilho: ${triggerLabel} na ${platformLabel}, ${productsLabel}`}
        problemas={problemas}
        selecionado={ctx.selecionado === 'gatilho'}
        tabIndex={ctx.activeTabTarget === 'gatilho' ? 0 : -1}
        onSelect={() => ctx.onSelect('gatilho')}
        onFocus={() => ctx.onTargetFocus('gatilho')}
        onKeyDown={e => ctx.onTargetKeyDown('gatilho', e)}
        refCallback={el => ctx.registerRef('gatilho', el)}
      />
      <Handle
        type="source"
        position={Position.Bottom}
        isConnectable={false}
        className={HIDDEN_HANDLE_CLASS}
      />
    </div>
  )
}

function RulesFlowNodeView({ data }: NodeProps<RulesFlowNode>) {
  const ctx = useContext(FlowNodeContext)
  const resumo = formatRulesSummary(data)
  const problemas = ctx.problemasPorAlvo.get('regras') ?? EMPTY_PROBLEM_COUNT

  return (
    <div className="relative">
      <Handle
        type="target"
        position={Position.Top}
        isConnectable={false}
        className={HIDDEN_HANDLE_CLASS}
      />
      <FlowBlock
        tipo="regras"
        titulo="Regras de envio"
        resumo={resumo}
        ariaLabel={`Regras de envio: ${resumo}`}
        problemas={problemas}
        selecionado={ctx.selecionado === 'regras'}
        tabIndex={ctx.activeTabTarget === 'regras' ? 0 : -1}
        onSelect={() => ctx.onSelect('regras')}
        onFocus={() => ctx.onTargetFocus('regras')}
        onKeyDown={e => ctx.onTargetKeyDown('regras', e)}
        refCallback={el => ctx.registerRef('regras', el)}
      />
      <Handle
        type="source"
        position={Position.Bottom}
        isConnectable={false}
        className={HIDDEN_HANDLE_CLASS}
      />
    </div>
  )
}

function StepFlowNodeView({ data }: NodeProps<StepFlowNode>) {
  const ctx = useContext(FlowNodeContext)
  const { step, index, minutosDesdeEvento } = data
  const stepNumber = index + 1
  const waitTarget: FlowFocusTarget = `espera:${step.chave}`
  const messageTarget: FlowFocusTarget = `mensagem:${step.chave}`

  const waitProblemas = ctx.problemasPorAlvo.get(waitTarget) ?? EMPTY_PROBLEM_COUNT
  const messageProblemas = ctx.problemasPorAlvo.get(messageTarget) ?? EMPTY_PROBLEM_COUNT

  const titulo =
    step.tipo === 'modelo'
      ? `Mensagem ${stepNumber} · Modelo`
      : `Mensagem ${stepNumber} · Texto`

  const resumo =
    step.tipo === 'modelo'
      ? step.modelo
        ? `Modelo: ${step.modelo.nome} (${step.modelo.idioma})`
        : 'Nenhum modelo escolhido ainda. Clique para selecionar.'
      : step.texto.trim()
        ? step.texto.trim()
        : 'Texto em branco. Clique para escrever a mensagem.'

  const ariaLabel =
    step.tipo === 'modelo'
      ? `Mensagem ${stepNumber}: ${step.modelo ? `modelo ${step.modelo.nome}` : 'modelo não escolhido'}${step.ativo ? '' : ', desligada'}`
      : `Mensagem ${stepNumber}: texto livre${step.ativo ? '' : ', desligada'}`

  return (
    <div className="relative flex flex-col items-center">
      <Handle
        type="target"
        position={Position.Top}
        isConnectable={false}
        className={HIDDEN_HANDLE_CLASS}
      />

      <WaitPill
        esperarMinutos={step.esperarMinutos}
        minutosDesdeEvento={minutosDesdeEvento}
        stepNumber={stepNumber}
        problemas={waitProblemas}
        selecionado={ctx.selecionado === waitTarget}
        inativo={!step.ativo}
        tabIndex={ctx.activeTabTarget === waitTarget ? 0 : -1}
        onSelect={() => ctx.onSelect(waitTarget)}
        onFocus={() => ctx.onTargetFocus(waitTarget)}
        onKeyDown={e => ctx.onTargetKeyDown(waitTarget, e)}
        refCallback={el => ctx.registerRef(waitTarget, el)}
      />

      {/* Haste que liga visualmente a espera à mensagem que sai depois dela */}
      <div className="flex flex-col items-center py-0.5" aria-hidden="true">
        <div className="w-px h-3.5 bg-line-strong/80" />
        <svg width="8" height="5" viewBox="0 0 8 5" className="text-line-strong">
          <path
            d="M0.75 0.75L4 4.25L7.25 0.75"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </svg>
      </div>

      <div className="w-full">
        <FlowBlock
          tipo={step.tipo}
          titulo={titulo}
          resumo={resumo}
          ariaLabel={ariaLabel}
          problemas={messageProblemas}
          selecionado={ctx.selecionado === messageTarget}
          inativo={!step.ativo}
          tabIndex={ctx.activeTabTarget === messageTarget ? 0 : -1}
          onSelect={() => ctx.onSelect(messageTarget)}
          onFocus={() => ctx.onTargetFocus(messageTarget)}
          onKeyDown={e => ctx.onTargetKeyDown(messageTarget, e)}
          refCallback={el => ctx.registerRef(messageTarget, el)}
        />
      </div>

      <Handle
        type="source"
        position={Position.Bottom}
        isConnectable={false}
        className={HIDDEN_HANDLE_CLASS}
      />
    </div>
  )
}

function EndFlowNodeView({ data }: NodeProps<EndFlowNode>) {
  const ctx = useContext(FlowNodeContext)
  const resumo =
    data.totalEtapas === 0
      ? 'Nenhuma mensagem adicionada ainda. Use o botão "+" acima.'
      : data.totalEtapas === 1
        ? `Fluxo encerra após 1 mensagem (${data.totalMinutos === 0 ? 'envio imediato' : formatDurationPtBr(data.totalMinutos) + ' após o evento'}).`
        : `Fluxo encerra após ${data.totalEtapas} mensagens (última sai ${formatDurationPtBr(data.totalMinutos)} após o evento).`

  return (
    <div className="relative">
      <Handle
        type="target"
        position={Position.Top}
        isConnectable={false}
        className={HIDDEN_HANDLE_CLASS}
      />
      <FlowBlock
        tipo="fim"
        titulo="Fim do fluxo"
        resumo={resumo}
        ariaLabel={`Fim do fluxo: ${resumo}`}
        problemas={EMPTY_PROBLEM_COUNT}
        selecionado={ctx.selecionado === 'fim'}
        tabIndex={ctx.activeTabTarget === 'fim' ? 0 : -1}
        onSelect={() => ctx.onSelect('fim')}
        onFocus={() => ctx.onTargetFocus('fim')}
        onKeyDown={e => ctx.onTargetKeyDown('fim', e)}
        refCallback={el => ctx.registerRef('fim', el)}
      />
    </div>
  )
}

// Constantes fora do componente para o React Flow nunca remontar os nós e preservar o foco.
const NODE_TYPES: NodeTypes = {
  trigger: TriggerFlowNodeView,
  rules: RulesFlowNodeView,
  step: StepFlowNodeView,
  end: EndFlowNodeView,
}

const EDGE_TYPES: EdgeTypes = {
  connector: FlowConnectorEdge,
}

function CanvasViewportController({
  containerWidth,
  nodeWidth,
  zoomUnlocked,
  onToggleZoom,
}: {
  containerWidth: number
  nodeWidth: number
  zoomUnlocked: boolean
  onToggleZoom: () => void
}) {
  const { setViewport, zoomIn, zoomOut } = useReactFlow()

  const centerFlow = useCallback(() => {
    if (containerWidth <= 0) return
    const horizontalPadding = 16
    const maxUsableWidth = Math.max(240, containerWidth - horizontalPadding * 2)
    const zoom = nodeWidth > maxUsableWidth ? maxUsableWidth / nodeWidth : 1
    const scaledWidth = nodeWidth * zoom
    const x = Math.max(horizontalPadding, Math.round((containerWidth - scaledWidth) / 2))
    void setViewport({ x, y: CANVAS_PADDING_TOP, zoom }, { duration: 0 })
  }, [containerWidth, nodeWidth, setViewport])

  useEffect(() => {
    if (!zoomUnlocked) {
      centerFlow()
    }
  }, [centerFlow, zoomUnlocked])

  return (
    <div className="absolute top-3 right-3 z-20 flex items-center gap-1.5">
      {zoomUnlocked ? (
        <div className="flex items-center gap-1 rounded-xl border border-line-subtle bg-surface-overlay/95 p-1 shadow-sm backdrop-blur-xs">
          <button
            type="button"
            onClick={() => void zoomOut({ duration: 150 })}
            aria-label="Diminuir zoom do fluxo"
            title="Diminuir zoom"
            className="focus-ring flex h-8 w-8 items-center justify-center rounded-lg text-fg-muted hover:text-fg hover:bg-surface-inset transition-colors cursor-pointer"
          >
            <Minus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => void zoomIn({ duration: 150 })}
            aria-label="Aumentar zoom do fluxo"
            title="Aumentar zoom"
            className="focus-ring flex h-8 w-8 items-center justify-center rounded-lg text-fg-muted hover:text-fg hover:bg-surface-inset transition-colors cursor-pointer"
          >
            <Plus size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={centerFlow}
            aria-label="Centralizar fluxo"
            title="Centralizar fluxo"
            className="focus-ring flex h-8 w-8 items-center justify-center rounded-lg text-fg-muted hover:text-fg hover:bg-surface-inset transition-colors cursor-pointer"
          >
            <Maximize2 size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      <button
        type="button"
        onClick={() => {
          if (zoomUnlocked) {
            centerFlow()
          }
          onToggleZoom()
        }}
        aria-pressed={zoomUnlocked}
        title={
          zoomUnlocked
            ? 'Travar tela na visualização vertical padrão'
            : 'Destravar zoom e arraste da visualização'
        }
        className={cn(
          'focus-ring inline-flex items-center gap-1.5 h-9 md:h-8 px-2.5 rounded-xl border text-[11px] font-medium transition-colors cursor-pointer backdrop-blur-xs',
          zoomUnlocked
            ? 'border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300'
            : 'border-line-subtle bg-surface-overlay/90 text-fg-subtle hover:text-fg',
        )}
      >
        {zoomUnlocked ? (
          <Unlock size={12} aria-hidden="true" />
        ) : (
          <Lock size={12} aria-hidden="true" />
        )}
        <span className="hidden sm:inline">{zoomUnlocked ? 'Zoom livre' : 'Zoom travado'}</span>
      </button>
    </div>
  )
}

const ignoreNodeClick = () => {}

export interface FlowCanvasProps {
  state: EditorState
  problemas: readonly Problema[]
  produtosCatalogo: readonly ClientCheckoutProduct[]
  somenteLeitura: boolean
  onSelect: (alvo: FlowFocusTarget) => void
  onAdd: (depoisDe: string | null, tipo: 'modelo' | 'texto') => void
  onMove: (chave: string, direcao: -1 | 1) => void
  onRequestDelete: (chave: string) => void
  focusTargetRef?: MutableRefObject<((target: FlowFocusTarget) => void) | null>
}

export function FlowCanvas({
  state,
  problemas,
  produtosCatalogo,
  somenteLeitura,
  onSelect,
  onAdd,
  onMove,
  onRequestDelete,
  focusTargetRef,
}: FlowCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const buttonRefs = useRef<Map<FlowFocusTarget, HTMLButtonElement>>(new Map())

  const [containerWidth, setContainerWidth] = useState(0)
  const [openEdgeId, setOpenEdgeId] = useState<string | null>(null)
  const [focusedTarget, setFocusedTarget] = useState<FlowFocusTarget>('gatilho')
  const [zoomUnlocked, setZoomUnlocked] = useState(false)
  const pendingFocusRef = useRef<FlowFocusTarget | null>(null)

  useEffect(() => {
    const element = containerRef.current
    if (!element) return

    if (typeof ResizeObserver === 'undefined') {
      const frame = requestAnimationFrame(() => {
        setContainerWidth(element.clientWidth)
      })
      return () => cancelAnimationFrame(frame)
    }

    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width ?? element.clientWidth
      setContainerWidth(Math.round(width))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const nodeWidth = useMemo(() => {
    if (containerWidth <= 0) return DEFAULT_NODE_WIDTH
    if (containerWidth < 420) return Math.max(272, containerWidth - 32)
    return DEFAULT_NODE_WIDTH
  }, [containerWidth])

  const layout = useMemo(
    () => computeFlowLayout(state, { nodeWidth, readOnly: somenteLeitura }),
    [state, nodeWidth, somenteLeitura],
  )

  const activeTabTarget: FlowFocusTarget = useMemo(() => {
    if (layout.focusOrder.includes(focusedTarget)) return focusedTarget
    if (state.selecionado && layout.focusOrder.includes(state.selecionado)) {
      return state.selecionado
    }
    return 'gatilho'
  }, [focusedTarget, layout.focusOrder, state.selecionado])

  const problemasPorAlvo = useMemo(() => {
    const map = new Map<string, BlockProblemsSummary>()
    const addCount = (key: string, gravidade: Problema['gravidade']) => {
      const current = map.get(key) ?? { erros: 0, avisos: 0 }
      if (gravidade === 'erro') current.erros += 1
      else current.avisos += 1
      map.set(key, current)
    }

    for (const problema of problemas) {
      if (problema.bloco === 'gatilho' || problema.bloco === 'regras') {
        addCount(problema.bloco, problema.gravidade)
      } else if (
        problema.campo === 'esperarMinutos' ||
        problema.codigo === 'PRIMEIRA_ESPERA_CURTA' ||
        problema.codigo === 'ESPERA_CURTA'
      ) {
        addCount(`espera:${problema.bloco}`, problema.gravidade)
      } else {
        addCount(`mensagem:${problema.bloco}`, problema.gravidade)
      }
    }

    return map
  }, [problemas])

  const focusTarget = useCallback((target: FlowFocusTarget) => {
    setFocusedTarget(target)
    const button = buttonRefs.current.get(target)
    if (button) {
      button.focus()
    } else {
      pendingFocusRef.current = target
    }
  }, [])

  useEffect(() => {
    if (!focusTargetRef) return
    focusTargetRef.current = focusTarget
    return () => {
      focusTargetRef.current = null
    }
  }, [focusTarget, focusTargetRef])

  useEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending) return
    const button = buttonRefs.current.get(pending)
    if (button) {
      pendingFocusRef.current = null
      button.focus()
    }
  }, [layout.nodes])

  const registerRef = useCallback(
    (target: FlowFocusTarget, element: HTMLButtonElement | null) => {
      if (element) {
        buttonRefs.current.set(target, element)
      } else {
        buttonRefs.current.delete(target)
      }
    },
    [],
  )

  const handleTargetKeyDown = useCallback(
    (target: FlowFocusTarget, event: KeyboardEvent<HTMLButtonElement>) => {
      const currentIndex = layout.focusOrder.indexOf(target)
      if (currentIndex === -1) return

      const isStepWait = target.startsWith('espera:')
      const isStepMessage = target.startsWith('mensagem:')
      const stepKey = isStepWait
        ? target.slice('espera:'.length)
        : isStepMessage
          ? target.slice('mensagem:'.length)
          : null

      if (event.altKey && stepKey && !somenteLeitura) {
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          pendingFocusRef.current = target
          onMove(stepKey, -1)
          return
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          pendingFocusRef.current = target
          onMove(stepKey, 1)
          return
        }
      }

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        const next = layout.focusOrder[Math.min(layout.focusOrder.length - 1, currentIndex + 1)]
        if (next) focusTarget(next)
        return
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault()
        const prev = layout.focusOrder[Math.max(0, currentIndex - 1)]
        if (prev) focusTarget(prev)
        return
      }

      if (event.key === 'Home') {
        event.preventDefault()
        const first = layout.focusOrder[0]
        if (first) focusTarget(first)
        return
      }

      if (event.key === 'End') {
        event.preventDefault()
        const last = layout.focusOrder[layout.focusOrder.length - 1]
        if (last) focusTarget(last)
        return
      }

      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect(target)
        return
      }

      if (event.key === 'Delete' && isStepMessage && stepKey && !somenteLeitura) {
        event.preventDefault()
        onRequestDelete(stepKey)
      }
    },
    [focusTarget, layout.focusOrder, onMove, onRequestDelete, onSelect, somenteLeitura],
  )

  const nodeContextValue = useMemo<FlowNodeContextValue>(
    () => ({
      selecionado: state.selecionado,
      activeTabTarget,
      produtosCatalogo,
      problemasPorAlvo,
      onSelect,
      onTargetFocus: setFocusedTarget,
      onTargetKeyDown: handleTargetKeyDown,
      registerRef,
    }),
    [
      activeTabTarget,
      handleTargetKeyDown,
      onSelect,
      problemasPorAlvo,
      produtosCatalogo,
      registerRef,
      state.selecionado,
    ],
  )

  const connectorContextValue = useMemo(
    () => ({
      openEdgeId,
      setOpenEdgeId,
      onAddMessage: onAdd,
    }),
    [onAdd, openEdgeId],
  )

  return (
    <section
      aria-label="Fluxo da automação"
      className="space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <p className="text-micro text-fg-subtle">
          {state.etapas.length} de {MAX_AUTOMATION_STEPS}{' '}
          {state.etapas.length === 1 ? 'mensagem' : 'mensagens'} no fluxo
          {!somenteLeitura && state.etapas.length >= MAX_AUTOMATION_STEPS
            ? ' (limite máximo atingido)'
            : ''}
        </p>
        <p className="hidden lg:block text-[11px] text-fg-subtle">
          Teclado: setas navegam · Enter edita · Alt+setas movem · Delete apaga · Ctrl+S salva
        </p>
      </div>

      <div
        ref={containerRef}
        style={{ height: layout.canvasHeight }}
        className="relative w-full overflow-hidden rounded-2xl border border-line-subtle bg-surface-inset/50"
      >
        <ReactFlowProvider>
          <FlowNodeContext.Provider value={nodeContextValue}>
            <FlowConnectorContext.Provider value={connectorContextValue}>
              <ReactFlow<AutomationFlowNode, AutomationFlowEdge>
                nodes={layout.nodes}
                edges={layout.edges}
                nodeTypes={NODE_TYPES}
                edgeTypes={EDGE_TYPES}
                nodesDraggable={false}
                nodesConnectable={false}
                elementsSelectable={false}
                nodesFocusable={false}
                edgesFocusable={false}
                zoomOnScroll={false}
                zoomOnDoubleClick={false}
                zoomOnPinch={zoomUnlocked}
                panOnDrag={zoomUnlocked}
                panOnScroll={zoomUnlocked}
                preventScrolling={zoomUnlocked}
                minZoom={0.6}
                maxZoom={1.35}
                // Sem arrastar/selecionar/conectar o React Flow põe pointer-events: none nos blocos; um onNodeClick
                // (mesmo vazio) faz a biblioteca deixar o clique passar para o conteúdo do bloco.
                onNodeClick={ignoreNodeClick}
                className="bg-transparent [&_.react-flow__node]:pointer-events-auto!"
              >
                <Background
                  variant={BackgroundVariant.Dots}
                  gap={20}
                  size={1}
                  color="var(--line-subtle, rgba(161, 161, 170, 0.25))"
                />
                <CanvasViewportController
                  containerWidth={containerWidth}
                  nodeWidth={nodeWidth}
                  zoomUnlocked={zoomUnlocked}
                  onToggleZoom={() => setZoomUnlocked(current => !current)}
                />
              </ReactFlow>
            </FlowConnectorContext.Provider>
          </FlowNodeContext.Provider>
        </ReactFlowProvider>
      </div>
    </section>
  )
}
