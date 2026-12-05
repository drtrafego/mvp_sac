'use client'

import { createContext, useContext, useEffect, useRef } from 'react'
import {
  BaseEdge,
  EdgeLabelRenderer,
  getSmoothStepPath,
  type EdgeProps,
} from '@xyflow/react'
import { BadgeCheck, Layers, MessageSquare, Plus } from 'lucide-react'
import type { AddBlockKind } from '@/lib/automations/flow-steps'
import { cn } from '@/lib/utils'
import type { AutomationFlowEdge } from './flow-reducer'

export interface FlowConnectorContextValue {
  openEdgeId: string | null
  setOpenEdgeId: (edgeId: string | null) => void
  onAddMessage: (depoisDe: string | null, tipo: AddBlockKind) => void
}

export const FlowConnectorContext = createContext<FlowConnectorContextValue>({
  openEdgeId: null,
  setOpenEdgeId: () => {},
  onAddMessage: () => {},
})

export function FlowConnectorEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps<AutomationFlowEdge>) {
  const { openEdgeId, setOpenEdgeId, onAddMessage } = useContext(FlowConnectorContext)
  const isOpen = openEdgeId === id
  const showAdd = Boolean(data?.showAdd)
  const depoisDe = data?.depoisDe ?? null
  const afterLabel = data?.afterLabel ?? 'bloco anterior'
  const podeMensagem = data?.podeMensagem ?? true
  const podeVerificar = data?.podeVerificar ?? false

  const menuContainerRef = useRef<HTMLDivElement>(null)
  const addButtonRef = useRef<HTMLButtonElement>(null)
  const firstOptionRef = useRef<HTMLButtonElement>(null)
  const wasOpenRef = useRef(false)

  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 0,
  })

  useEffect(() => {
    if (isOpen) {
      wasOpenRef.current = true
      firstOptionRef.current?.focus()

      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          setOpenEdgeId(null)
        }
      }

      const handlePointerDown = (event: PointerEvent) => {
        const target = event.target as Node | null
        if (menuContainerRef.current && target && !menuContainerRef.current.contains(target)) {
          setOpenEdgeId(null)
        }
      }

      document.addEventListener('keydown', handleKeyDown)
      document.addEventListener('pointerdown', handlePointerDown)
      return () => {
        document.removeEventListener('keydown', handleKeyDown)
        document.removeEventListener('pointerdown', handlePointerDown)
      }
    }

    if (wasOpenRef.current) {
      wasOpenRef.current = false
      addButtonRef.current?.focus()
    }
    return undefined
  }, [isOpen, setOpenEdgeId])

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: 'var(--line-strong, #52525b)',
          strokeWidth: 1.5,
        }}
      />
      <path
        d={`M ${targetX - 5} ${targetY - 6} L ${targetX} ${targetY} L ${targetX + 5} ${targetY - 6}`}
        fill="none"
        stroke="var(--line-strong, #52525b)"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      />

      {showAdd ? (
        <EdgeLabelRenderer>
          <div
            ref={menuContainerRef}
            style={{
              position: 'absolute',
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              zIndex: isOpen ? 40 : 10,
            }}
            className="nodrag nopan pointer-events-auto"
          >
            {isOpen ? (
              <div
                role="group"
                aria-label={`Escolher o que adicionar depois de ${afterLabel}`}
                className="flex w-[260px] max-w-[calc(100vw-3rem)] flex-col items-stretch gap-1.5 rounded-2xl border border-line-default bg-surface-overlay p-1.5 shadow-lg"
              >
                {podeMensagem ? (
                  <button
                    ref={firstOptionRef}
                    type="button"
                    onClick={() => {
                      wasOpenRef.current = false
                      setOpenEdgeId(null)
                      onAddMessage(depoisDe, 'modelo')
                    }}
                    className="focus-ring inline-flex items-center justify-center gap-1.5 min-h-11 md:min-h-8 px-3 py-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 text-micro font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 whitespace-nowrap transition-colors cursor-pointer"
                  >
                    <Layers size={13} aria-hidden="true" />
                    <span>Mensagem com modelo aprovado</span>
                  </button>
                ) : null}

                {podeMensagem ? (
                  <button
                    type="button"
                    onClick={() => {
                      wasOpenRef.current = false
                      setOpenEdgeId(null)
                      onAddMessage(depoisDe, 'texto')
                    }}
                    className="focus-ring inline-flex items-center justify-center gap-1.5 min-h-11 md:min-h-8 px-3 py-1.5 rounded-xl border border-cyan-500/25 bg-cyan-500/10 text-micro font-medium text-cyan-700 dark:text-cyan-300 hover:bg-cyan-500/20 whitespace-nowrap transition-colors cursor-pointer"
                  >
                    <MessageSquare size={13} aria-hidden="true" />
                    <span>Mensagem de texto</span>
                  </button>
                ) : null}

                {podeVerificar ? (
                  <button
                    ref={podeMensagem ? undefined : firstOptionRef}
                    type="button"
                    onClick={() => {
                      wasOpenRef.current = false
                      setOpenEdgeId(null)
                      onAddMessage(depoisDe, 'verificar')
                    }}
                    className="focus-ring inline-flex items-center justify-center gap-1.5 min-h-11 md:min-h-8 px-3 py-1.5 rounded-xl border border-teal-500/25 bg-teal-500/10 text-micro font-medium text-teal-800 dark:text-teal-300 hover:bg-teal-500/20 whitespace-nowrap transition-colors cursor-pointer"
                  >
                    <BadgeCheck size={13} aria-hidden="true" />
                    <span>Verificar compra</span>
                  </button>
                ) : null}
              </div>
            ) : (
              <button
                ref={addButtonRef}
                type="button"
                onClick={() => setOpenEdgeId(id)}
                aria-label={`Adicionar bloco depois de ${afterLabel}`}
                aria-expanded={false}
                title={`Adicionar bloco depois de ${afterLabel}`}
                className={cn(
                  'focus-ring flex items-center justify-center rounded-full border border-line-subtle bg-surface-raised text-fg-muted shadow-xs transition-all cursor-pointer',
                  'size-11 md:size-7 hover:border-cyan-400/60 hover:text-cyan-700 dark:hover:text-cyan-300 hover:bg-surface-overlay',
                )}
              >
                <Plus size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  )
}
