'use client'

// Painel do bloco selecionado no editor em GRAFO (fatia 12). Escolhe o painel certo:
//  - Esperar e perguntas ("Respondeu?" e "Tem a tag?"): painéis novos (graph-node-panel.tsx);
//  - gatilho, regras, mensagem e "Verificar compra": o BlockPanel de sempre, sem os botões de mover para cima e para baixo
//    (no quadro a ordem é pelas linhas, não por posição).
import { Clock, CircleHelp } from 'lucide-react'
import {
  nodeByKey,
  type Graph,
  type GraphCondition,
  type WaitUnit,
} from '@/lib/automations/flow-graph'
import { BlockPanel, getSelectedBlockTitle, type BlockPanelProps } from './block-panel'
import { GraphConditionPanel, GraphDeleteBar, GraphWaitPanel } from './graph-node-panel'
import type { GraphEditorState } from './graph-state'
import { ProblemsList } from './problems-list'

export function selectedGraphKey(selecionado: string | null): string | null {
  if (!selecionado) return null
  if (selecionado.startsWith('mensagem:')) return selecionado.slice('mensagem:'.length)
  if (selecionado.startsWith('espera:')) return selecionado.slice('espera:'.length)
  return null
}

export function getGraphSelectedTitle(state: GraphEditorState): string {
  const chave = selectedGraphKey(state.base.selecionado)
  const no = chave ? nodeByKey(state.grafo).get(chave) : undefined
  if (no?.tipo === 'espera') return 'Esperar'
  if (no?.tipo === 'condicao') return 'Pergunta'
  return getSelectedBlockTitle(state.base)
}

export interface GraphBlockPanelProps extends BlockPanelProps {
  grafo: Graph
  onChangeGraphWait: (chave: string, valor: number, unidade: WaitUnit) => void
  onChangeCondition: (chave: string, condicao: GraphCondition) => void
}

export function GraphBlockPanel(props: GraphBlockPanelProps) {
  const { grafo, onChangeGraphWait, onChangeCondition, ...blockPanelProps } = props
  const { state, problemas, somenteLeitura, onRequestDeleteStep, hideTitleHeader, statusRotulo } = blockPanelProps
  const chave = selectedGraphKey(state.selecionado)
  const no = chave ? nodeByKey(grafo).get(chave) : undefined

  if (no && (no.tipo === 'espera' || no.tipo === 'condicao')) {
    const Icone = no.tipo === 'espera' ? Clock : CircleHelp
    const doBloco = problemas.filter(problema => problema.bloco === no.chave)
    return (
      <div className="space-y-4 rounded-2xl border border-line-subtle bg-surface-raised p-5">
        {!hideTitleHeader ? (
          <div className="flex items-center gap-2.5">
            <div
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-line-subtle bg-surface-inset text-fg-subtle"
              aria-hidden="true"
            >
              <Icone size={17} />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-h3 font-semibold text-fg">{no.tipo === 'espera' ? 'Esperar' : 'Pergunta'}</h2>
              {somenteLeitura ? <p className="text-[11px] text-fg-subtle">Somente leitura ({statusRotulo})</p> : null}
            </div>
          </div>
        ) : null}
        {doBloco.length > 0 ? <ProblemsList problemas={doBloco} compact /> : null}
        {no.tipo === 'espera' ? (
          <GraphWaitPanel no={no} somenteLeitura={somenteLeitura} onChange={onChangeGraphWait} />
        ) : (
          <GraphConditionPanel no={no} somenteLeitura={somenteLeitura} onChange={onChangeCondition} />
        )}
        <GraphDeleteBar
          rotulo={no.tipo === 'espera' ? 'Apagar espera' : 'Apagar pergunta'}
          somenteLeitura={somenteLeitura}
          onDelete={() => onRequestDeleteStep(no.chave)}
        />
      </div>
    )
  }

  return <BlockPanel {...blockPanelProps} modoGrafo />
}
