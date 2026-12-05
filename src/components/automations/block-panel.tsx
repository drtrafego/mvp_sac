'use client'

import {
  ArrowDown,
  ArrowUp,
  BadgeCheck,
  Clock,
  Flag,
  Layers,
  MessageSquare,
  MousePointerClick,
  ShieldCheck,
  Trash2,
  Zap,
} from 'lucide-react'
import { isRecoveryTrigger } from '@/lib/automations/catalog'
import { blockLabel, countMessages } from '@/lib/automations/flow-steps'
import { formatDurationPtBr } from '@/lib/automations/mapping'
import type { CheckedTemplateSummary, Rules, Trigger } from '@/lib/automations/schemas'
import type { Problema } from '@/lib/automations/validate'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import {
  computeCumulativeDelays,
  type EditorState,
  type StepPatch,
  type WaitUnit,
} from './flow-reducer'
import { MessagePanel } from './message-panel'
import { ProblemsList, isWaitProblem } from './problems-list'
import { RulesPanel } from './rules-panel'
import { TriggerPanel } from './trigger-panel'
import { VerifyPanel } from './verify-panel'
import type { ClientCheckoutProduct, MetaTemplateOption } from './types'
import type { UseAutomationPreviewResult } from './use-automation-preview'
import { WaitPanel } from './wait-panel'

export interface BlockPanelProps {
  state: EditorState
  problemas: readonly Problema[]
  produtosCatalogo: readonly ClientCheckoutProduct[]
  whatsappProvider: string
  metaConfigurada: boolean
  metaTemplates: readonly MetaTemplateOption[]
  metaTemplatesStatus: 'loaded' | 'not_configured' | 'error'
  savedSnapshotsByStepKey: ReadonlyMap<string, CheckedTemplateSummary | null>
  preview?: UseAutomationPreviewResult
  somenteLeitura: boolean
  onRename: (nome: string) => void
  onChangeTrigger: (parcial: Partial<Trigger>) => void
  onChangeRules: (
    parcial: Partial<Omit<Rules, 'pararQuando'>> & {
      pararQuando?: Partial<Rules['pararQuando']>
    },
  ) => void
  onChangeWait: (chave: string, valor: number, unidade: WaitUnit) => void
  onChangeStep: (chave: string, parcial: StepPatch) => void
  onMoveStep: (chave: string, direcao: -1 | 1) => void
  onRequestDeleteStep: (chave: string) => void
  onNavigateInternal: (href: string) => void
  hideTitleHeader?: boolean
  statusRotulo?: string
  /** Fatia 12: no quadro a ordem vem das linhas, então os botões de mover para cima e para baixo não existem. */
  modoGrafo?: boolean
}

export function getSelectedBlockTitle(state: EditorState): string {
  const { selecionado, etapas } = state
  if (selecionado === null) return 'Editor de bloco'
  if (selecionado === 'gatilho') return 'Gatilho'
  if (selecionado === 'regras') return 'Regras de envio'
  if (selecionado === 'fim') return 'Fim do fluxo'

  if (selecionado.startsWith('espera:')) {
    const key = selecionado.slice('espera:'.length)
    const idx = etapas.findIndex(s => s.chave === key)
    return idx >= 0 ? `Esperar · ${blockLabel(etapas, idx)}` : 'Tempo de espera'
  }

  if (selecionado.startsWith('mensagem:')) {
    const key = selecionado.slice('mensagem:'.length)
    const idx = etapas.findIndex(s => s.chave === key)
    return idx >= 0 ? blockLabel(etapas, idx) : 'Mensagem'
  }

  return 'Editor de bloco'
}

export function BlockPanel({
  state,
  problemas,
  produtosCatalogo,
  whatsappProvider,
  metaConfigurada,
  metaTemplates,
  metaTemplatesStatus,
  savedSnapshotsByStepKey,
  preview,
  somenteLeitura,
  onRename,
  onChangeTrigger,
  onChangeRules,
  onChangeWait,
  onChangeStep,
  onMoveStep,
  onRequestDeleteStep,
  onNavigateInternal,
  hideTitleHeader = false,
  statusRotulo = 'arquivada',
  modoGrafo = false,
}: BlockPanelProps) {
  const { selecionado, etapas } = state
  const cumulativeDelays = computeCumulativeDelays(etapas)
  const totalFlowMinutes =
    cumulativeDelays.length > 0 ? cumulativeDelays[cumulativeDelays.length - 1] : 0

  if (selecionado === null) {
    return (
      <div className="rounded-2xl border border-line-subtle bg-surface-raised p-6 text-center space-y-2.5">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-line-subtle bg-surface-inset text-fg-subtle">
          <MousePointerClick size={20} aria-hidden="true" />
        </div>
        <h2 className="text-h3 text-fg font-semibold">Clique em um bloco para editar</h2>
        <p className="text-micro text-fg-muted leading-relaxed">
          Selecione o Gatilho, as Regras de envio, qualquer Esperar ou Mensagem no fluxo ao lado
          para ajustar as configurações aqui.
        </p>
      </div>
    )
  }

  const title = getSelectedBlockTitle(state)

  let stepIndex = -1
  let stepKey: string | null = null
  let isWait = false
  let isMessage = false

  if (selecionado.startsWith('espera:')) {
    stepKey = selecionado.slice('espera:'.length)
    stepIndex = etapas.findIndex(s => s.chave === stepKey)
    isWait = true
  } else if (selecionado.startsWith('mensagem:')) {
    stepKey = selecionado.slice('mensagem:'.length)
    stepIndex = etapas.findIndex(s => s.chave === stepKey)
    isMessage = true
  }

  const selectedStep = stepIndex >= 0 ? etapas[stepIndex] : null

  const blockProblems = problemas.filter(problema => {
    if (selecionado === 'gatilho') return problema.bloco === 'gatilho'
    if (selecionado === 'regras') return problema.bloco === 'regras'
    if (isWait && stepKey) return problema.bloco === stepKey && isWaitProblem(problema)
    if (isMessage && stepKey) return problema.bloco === stepKey && !isWaitProblem(problema)
    return false
  })

  const HeaderIcon =
    selecionado === 'gatilho'
      ? Zap
      : selecionado === 'regras'
        ? ShieldCheck
        : selecionado === 'fim'
          ? Flag
          : isWait
            ? Clock
            : selectedStep?.tipo === 'verificar_compra'
              ? BadgeCheck
              : selectedStep?.tipo === 'texto'
                ? MessageSquare
                : Layers

  const headerIconClass =
    selecionado === 'gatilho'
      ? 'bg-violet-500/10 text-violet-600 dark:text-violet-400 border-violet-500/20'
      : selecionado === 'regras'
        ? 'bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20'
        : selecionado === 'fim'
          ? 'bg-surface-inset text-fg-subtle border-line-subtle'
          : isWait
            ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20'
            : selectedStep?.tipo === 'verificar_compra'
              ? 'bg-teal-500/10 text-teal-700 dark:text-teal-400 border-teal-500/20'
              : selectedStep?.tipo === 'texto'
                ? 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border-cyan-500/20'
                : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'

  return (
    <div className="rounded-2xl border border-line-subtle bg-surface-raised p-5 space-y-4">
      {!hideTitleHeader ? (
        <div className="space-y-3">
          <div className="flex items-center gap-2.5">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${headerIconClass}`}
              aria-hidden="true"
            >
              <HeaderIcon size={17} />
            </div>
            <div className="min-w-0">
              <h2 className="text-h3 font-semibold text-fg truncate">{title}</h2>
              {somenteLeitura ? (
                <p className="text-[11px] text-fg-subtle">Somente leitura ({statusRotulo})</p>
              ) : null}
            </div>
          </div>
          <Separator className="bg-line-subtle" />
        </div>
      ) : null}

      {blockProblems.length > 0 ? (
        <ProblemsList problemas={blockProblems} etapas={etapas} compact />
      ) : null}

      {selecionado === 'gatilho' ? (
        <TriggerPanel
          nome={state.nome}
          gatilho={state.gatilho}
          produtosCatalogo={produtosCatalogo}
          somenteLeitura={somenteLeitura}
          onRename={onRename}
          onChangeTrigger={onChangeTrigger}
          onNavigateInternal={onNavigateInternal}
        />
      ) : null}

      {selecionado === 'regras' ? (
        <RulesPanel
          regras={state.regras}
          evento={state.gatilho.evento}
          somenteLeitura={somenteLeitura}
          onChangeRules={onChangeRules}
        />
      ) : null}

      {isWait && selectedStep ? (
        <WaitPanel
          step={selectedStep}
          stepIndex={stepIndex}
          evento={state.gatilho.evento}
          minutosDesdeEvento={cumulativeDelays[stepIndex] ?? 0}
          totalFlowMinutes={totalFlowMinutes}
          problemas={blockProblems}
          somenteLeitura={somenteLeitura}
          confereAoPagar={
            state.regras.pararQuando.pagamento && isRecoveryTrigger(state.gatilho.evento)
          }
          onChangeWait={onChangeWait}
        />
      ) : null}

      {isMessage && selectedStep && selectedStep.tipo === 'verificar_compra' ? (
        <VerifyPanel
          step={selectedStep}
          evento={state.gatilho.evento}
          somenteLeitura={somenteLeitura}
          onChangeStep={onChangeStep}
        />
      ) : null}

      {isMessage && selectedStep && selectedStep.tipo !== 'verificar_compra' ? (
        <MessagePanel
          step={selectedStep}
          gatilho={state.gatilho}
          produtosCatalogo={produtosCatalogo}
          preview={preview}
          problemas={blockProblems}
          whatsappProvider={whatsappProvider}
          metaConfigurada={metaConfigurada}
          metaTemplates={metaTemplates}
          metaTemplatesStatus={metaTemplatesStatus}
          savedTemplateSummary={savedSnapshotsByStepKey.get(selectedStep.chave) ?? null}
          somenteLeitura={somenteLeitura}
          onChangeStep={onChangeStep}
          onNavigateInternal={onNavigateInternal}
        />
      ) : null}

      {selecionado === 'fim' ? (
        <div className="space-y-3 text-body text-fg-muted">
          <p>
            Quando o contato termina todas as mensagens configuradas — ou quando alguma condição de
            parada das Regras de envio é atingida — esta automação encerra para essa compra.
          </p>
          <div className="rounded-xl border border-line-subtle bg-surface-inset p-3.5 space-y-1.5 text-micro">
            <p>
              <span className="font-semibold text-fg">Total de mensagens:</span>{' '}
              {countMessages(etapas)}
            </p>
            <p>
              <span className="font-semibold text-fg">Duração total do fluxo:</span>{' '}
              {etapas.length === 0 ? '—' : formatDurationPtBr(totalFlowMinutes)}
            </p>
          </div>
        </div>
      ) : null}

      {/* Rodapé de ações da etapa (mover / apagar) */}
      {(isMessage || isWait) && selectedStep && !somenteLeitura ? (
        <div className="pt-4 border-t border-line-subtle space-y-2">
          <div className={modoGrafo ? 'hidden' : 'grid grid-cols-2 gap-2'}>
            <Button
              type="button"
              variant="outline"
              disabled={stepIndex <= 0}
              onClick={() => onMoveStep(selectedStep.chave, -1)}
              className="focus-ring h-11 md:h-9 cursor-pointer"
            >
              <ArrowUp size={14} aria-hidden="true" />
              <span>Mover para cima</span>
            </Button>

            <Button
              type="button"
              variant="outline"
              disabled={stepIndex >= etapas.length - 1}
              onClick={() => onMoveStep(selectedStep.chave, 1)}
              className="focus-ring h-11 md:h-9 cursor-pointer"
            >
              <ArrowDown size={14} aria-hidden="true" />
              <span>Mover para baixo</span>
            </Button>
          </div>

          <Button
            type="button"
            variant="outline"
            onClick={() => onRequestDeleteStep(selectedStep.chave)}
            className="focus-ring w-full h-11 md:h-9 border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300 hover:bg-rose-500/20 hover:text-rose-800 dark:hover:text-rose-200 cursor-pointer"
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>{selectedStep.tipo === 'verificar_compra' ? 'Apagar Verificar compra' : 'Apagar mensagem'}</span>
          </Button>
        </div>
      ) : null}
    </div>
  )
}
