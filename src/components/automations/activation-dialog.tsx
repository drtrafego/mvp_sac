'use client'

import { useId, useRef } from 'react'
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { ActivationSummary } from './activation-summary'
import { EngineBanner } from './engine-banner'
import { GraphSimulationList } from './graph-simulation-list'
import { PauseBanner } from './pause-banner'
import { ProblemsList } from './problems-list'
import { SimulationTable } from './simulation-table'
import type { ActivationPreviewDto, AutomationTransitionResponseDto } from './types'
import {
  useAutomationActivation,
  type ActivationAction,
  type ActivationPhase,
} from './use-automation-activation'

export interface ActivationDialogProps {
  open: boolean
  acao: ActivationAction
  automacaoId: number
  pausaGeral?: boolean
  onOpenChange: (open: boolean) => void
  onDone: (resultado: AutomationTransitionResponseDto) => void
}

export interface ActivationDialogBodyProps {
  pausaGeral?: boolean
  acao: ActivationAction
  fase: ActivationPhase
  previa: ActivationPreviewDto | null
  erro: string | null
  confirmado: boolean
  onConfirmadoChange: (value: boolean) => void
  onRecarregar: () => void
  onCancel: () => void
  onConfirm: () => void
}

function ActivationLoadingSkeleton() {
  return (
    <div role="status" className="space-y-4 py-2 animate-pulse">
      <span className="sr-only">Carregando o resumo</span>
      <div className="h-14 rounded-2xl bg-surface-inset" />
      <div className="space-y-2">
        <div className="h-4 w-44 rounded bg-surface-inset" />
        <div className="h-3.5 w-full rounded bg-surface-inset" />
        <div className="h-3.5 w-5/6 rounded bg-surface-inset" />
      </div>
      <div className="space-y-2">
        <div className="h-4 w-52 rounded bg-surface-inset" />
        <div className="h-28 w-full rounded-xl bg-surface-inset" />
      </div>
    </div>
  )
}

export function ActivationDialogBody({
  pausaGeral = false,
  acao,
  fase,
  previa,
  erro,
  confirmado,
  onConfirmadoChange,
  onRecarregar,
  onCancel,
  onConfirm,
}: ActivationDialogBodyProps) {
  const checkboxId = useId()
  const isLoading = fase === 'carregando' || fase === 'fechado'
  const isSubmitting = fase === 'enviando'
  const hasBlockers = (previa?.bloqueios.length ?? 0) > 0
  const hasWarnings = (previa?.avisos.length ?? 0) > 0
  const confirmDisabled =
    fase !== 'pronto' || !previa || !previa.podeAtivar || hasBlockers || !confirmado

  const checkboxLabel =
    acao === 'retomar'
      ? 'Confirmo que quero retomar esta automação'
      : 'Confirmo que quero ativar esta automação'

  return (
    <>
      {isLoading ? (
        <ActivationLoadingSkeleton />
      ) : fase === 'erro' ? (
        <div
          role="alert"
          className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-micro text-rose-800 dark:text-rose-200"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle
              size={16}
              className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5"
              aria-hidden="true"
            />
            <span>{erro || 'Não foi possível carregar o resumo. Tente de novo.'}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={onRecarregar}
            className="focus-ring h-11 md:h-9 shrink-0 cursor-pointer"
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>Tentar de novo</span>
          </Button>
        </div>
      ) : previa ? (
        <div className="space-y-5">
          {erro ? (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-micro text-rose-800 dark:text-rose-200"
            >
              <AlertCircle
                size={16}
                className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5"
                aria-hidden="true"
              />
              <span>{erro}</span>
            </div>
          ) : null}

          <EngineBanner estado={previa.motor.estado} variant="dialog" />
          {pausaGeral ? <PauseBanner variant="dialog" /> : null}

          {hasBlockers ? (
            <section className="space-y-2">
              <h3 className="text-h3 font-semibold text-fg">O que impede de ativar</h3>
              <ProblemsList problemas={previa.bloqueios} />
            </section>
          ) : null}

          {hasWarnings ? (
            <section className="space-y-2">
              <h3 className="text-h3 font-semibold text-fg">Avisos (não impedem)</h3>
              <ProblemsList problemas={previa.avisos} />
            </section>
          ) : null}

          <section className="space-y-2.5">
            <h3 className="text-h3 font-semibold text-fg">O que vai acontecer</h3>
            <ActivationSummary linhas={previa.resumo} />
          </section>

          <section className="space-y-2.5">
            <h3 className="text-h3 font-semibold text-fg">
              {previa.caminhos ? 'Simulação por caminhos' : 'Simulação dos próximos 7 dias'}
            </h3>
            {previa.caminhos ? (
              <GraphSimulationList caminhos={previa.caminhos} />
            ) : (
              <SimulationTable simulacao={previa.simulacao} />
            )}
          </section>

          <label
            htmlFor={checkboxId}
            className="flex items-start gap-3 min-h-11 rounded-xl border border-line-subtle bg-surface-inset p-3.5 text-body text-fg select-none cursor-pointer"
          >
            <input
              id={checkboxId}
              type="checkbox"
              checked={confirmado}
              disabled={isSubmitting}
              onChange={event => onConfirmadoChange(event.target.checked)}
              className="mt-1 h-5 w-5 shrink-0 rounded border-line-default text-brand-solid focus:ring-brand-solid cursor-pointer disabled:cursor-not-allowed"
            />
            <span>{checkboxLabel}</span>
          </label>
        </div>
      ) : null}

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={isSubmitting}
          className="focus-ring h-11 md:h-9 cursor-pointer"
        >
          Cancelar
        </Button>
        <Button
          type="button"
          onClick={onConfirm}
          disabled={confirmDisabled}
          className="focus-ring h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
        >
          {isSubmitting ? (
            <>
              <Loader2 size={15} className="animate-spin" aria-hidden="true" />
              <span>{acao === 'retomar' ? 'Retomando...' : 'Ativando...'}</span>
            </>
          ) : (
            <span>Confirmar</span>
          )}
        </Button>
      </DialogFooter>
    </>
  )
}

interface ActivationDialogSessionProps {
  pausaGeral?: boolean
  acao: ActivationAction
  automacaoId: number
  onSubmittingChange: (submitting: boolean) => void
  onRequestClose: () => void
  onDone: (resultado: AutomationTransitionResponseDto) => void
}

function ActivationDialogSession({
  pausaGeral,
  acao,
  automacaoId,
  onSubmittingChange,
  onRequestClose,
  onDone,
}: ActivationDialogSessionProps) {
  const {
    fase,
    previa,
    erro,
    confirmado,
    setConfirmado,
    recarregar,
    confirmar,
  } = useAutomationActivation({
    automacaoId,
    acao,
    autoOpen: true,
  })

  const startedRef = useRef(false)

  async function handleConfirm() {
    if (startedRef.current) return
    startedRef.current = true
    onSubmittingChange(true)
    try {
      const resultado = await confirmar()
      if (resultado) {
        onSubmittingChange(false)
        onDone(resultado)
        onRequestClose()
      }
    } finally {
      startedRef.current = false
      onSubmittingChange(false)
    }
  }

  return (
    <DialogContent
      className="sm:max-w-3xl max-h-[88dvh] overflow-y-auto"
      aria-busy={fase === 'carregando' || fase === 'enviando'}
      showCloseButton={fase !== 'enviando'}
    >
      <DialogHeader>
        <DialogTitle>
          {acao === 'retomar' ? 'Retomar automação' : 'Ativar automação'}
        </DialogTitle>
        <DialogDescription>
          Confira o resumo e a simulação. Nada é enviado até você confirmar.
        </DialogDescription>
      </DialogHeader>

      <ActivationDialogBody
        pausaGeral={pausaGeral}
        acao={acao}
        fase={fase}
        previa={previa}
        erro={erro}
        confirmado={confirmado}
        onConfirmadoChange={setConfirmado}
        onRecarregar={recarregar}
        onCancel={onRequestClose}
        onConfirm={() => void handleConfirm()}
      />
    </DialogContent>
  )
}

export function ActivationDialog({
  open,
  acao,
  automacaoId,
  pausaGeral,
  onOpenChange,
  onDone,
}: ActivationDialogProps) {
  const submittingRef = useRef(false)

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && submittingRef.current) return
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {open ? (
        <ActivationDialogSession
          key={`${automacaoId}-${acao}`}
          pausaGeral={pausaGeral}
          acao={acao}
          automacaoId={automacaoId}
          onSubmittingChange={busy => {
            submittingRef.current = busy
          }}
          onRequestClose={() => handleOpenChange(false)}
          onDone={onDone}
        />
      ) : null}
    </Dialog>
  )
}
