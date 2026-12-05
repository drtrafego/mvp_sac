'use client'

import { useId, useState } from 'react'
import { AlertCircle, Clock, ShieldCheck } from 'lucide-react'
import { isRecoveryTrigger, type AutomationTrigger } from '@/lib/automations/catalog'
import { formatDurationPtBr } from '@/lib/automations/mapping'
import { getPaymentCheckSentence } from '@/lib/automations/payment-check-text'
import { MAX_TOTAL_DELAY_MINUTES } from '@/lib/automations/schemas'
import type { Problema } from '@/lib/automations/validate'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  minutesToUnitValue,
  type EditorStep,
  type WaitUnit,
} from './flow-reducer'

const WAIT_UNIT_ITEMS: Record<WaitUnit, string> = {
  min: 'Minutos',
  h: 'Horas',
  d: 'Dias',
}

export interface WaitPanelProps {
  step: EditorStep
  stepIndex: number
  evento: AutomationTrigger
  minutosDesdeEvento: number
  totalFlowMinutes: number
  problemas: readonly Problema[]
  somenteLeitura: boolean
  /** Opção visível "Parar quando a pessoa pagar" ligada (regras.pararQuando.pagamento). Padrão: desligada. */
  confereAoPagar?: boolean
  onChangeWait: (chave: string, valor: number, unidade: WaitUnit) => void
}

export function WaitPanel({
  step,
  stepIndex,
  evento,
  minutosDesdeEvento,
  totalFlowMinutes,
  problemas,
  somenteLeitura,
  confereAoPagar = false,
  onChangeWait,
}: WaitPanelProps) {
  const amountId = useId()
  const unitId = useId()
  const errorId = useId()
  const helperId = useId()

  const computedAmount = minutesToUnitValue(step.esperarMinutos, step.unidade)
  const [draft, setDraft] = useState<{ chave: string; text: string } | null>(null)
  const displayedAmount =
    draft && draft.chave === step.chave ? draft.text : String(computedAmount)

  const exceeds30Days = totalFlowMinutes > MAX_TOTAL_DELAY_MINUTES
  const waitErrors = problemas.filter(p => p.gravidade === 'erro')
  const hasInlineError = waitErrors.length > 0 || exceeds30Days
  const recovery = isRecoveryTrigger(evento)
  const paymentCheckSentence = confereAoPagar
    ? getPaymentCheckSentence(evento, minutosDesdeEvento)
    : null

  const blocoRotulo = step.tipo === 'verificar_compra' ? 'Esta verificação' : 'Esta mensagem'
  const blocoAcao = step.tipo === 'verificar_compra' ? 'acontece' : 'sai'
  const cumulativeSentence =
    minutosDesdeEvento === 0
      ? `${blocoRotulo} ${blocoAcao} logo depois do evento.`
      : `${blocoRotulo} ${blocoAcao} ${formatDurationPtBr(minutosDesdeEvento)} depois do evento.`

  function handleAmountChange(nextRaw: string) {
    setDraft({ chave: step.chave, text: nextRaw })
    if (nextRaw.trim() === '') {
      onChangeWait(step.chave, 0, step.unidade)
      return
    }
    const parsed = Number(nextRaw)
    if (!Number.isFinite(parsed) || parsed < 0) return
    onChangeWait(step.chave, Math.floor(parsed), step.unidade)
  }

  function handleUnitChange(nextUnit: WaitUnit) {
    const numeric = Number(displayedAmount)
    const safeAmount = Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : 0
    setDraft(null)
    onChangeWait(step.chave, safeAmount, nextUnit)
  }

  return (
    <div className="space-y-4">
      <p id={helperId} className="text-micro text-fg-muted leading-relaxed">
        {stepIndex === 0
          ? recovery
            ? 'Tempo de espera contado a partir do evento de compra. Pode ser 0 para sair na hora.'
            : 'Tempo de espera contado a partir do evento de compra aprovada. Pode ser 0 para sair na hora.'
          : 'Tempo de espera contado a partir do bloco anterior. Pode ser 0.'}
      </p>

      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor={amountId}>Esperar</Label>
          <Input
            id={amountId}
            type="number"
            min={0}
            step={1}
            inputMode="numeric"
            value={displayedAmount}
            disabled={somenteLeitura}
            onChange={e => handleAmountChange(e.target.value)}
            onBlur={() => setDraft(null)}
            aria-invalid={hasInlineError}
            aria-describedby={hasInlineError ? `${errorId} ${helperId}` : helperId}
            className="bg-surface-inset border-line-subtle h-11 md:h-9"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={unitId}>Unidade</Label>
          <Select
            value={step.unidade}
            onValueChange={value => {
              if (value === 'min' || value === 'h' || value === 'd') {
                handleUnitChange(value)
              }
            }}
            items={WAIT_UNIT_ITEMS}
            disabled={somenteLeitura}
          >
            <SelectTrigger
              id={unitId}
              className="w-full bg-surface-inset border-line-subtle h-11 md:h-9"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-surface-overlay border-line-subtle">
              {Object.entries(WAIT_UNIT_ITEMS).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Resumo acumulado */}
      <div className="flex items-center gap-2 rounded-xl border border-amber-500/20 bg-amber-500/10 px-3.5 py-2.5 text-micro text-amber-800 dark:text-amber-200">
        <Clock size={14} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
        <span>{cumulativeSentence}</span>
      </div>

      {/* Opção "Parar quando a pessoa pagar" ligada: só exibição; a regra roda no envio */}
      {paymentCheckSentence ? (
        <div className="flex items-center gap-2 rounded-xl border border-cyan-500/20 bg-cyan-500/10 px-3.5 py-2.5 text-micro text-cyan-800 dark:text-cyan-200">
          <ShieldCheck size={14} className="shrink-0 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
          <span>{paymentCheckSentence}</span>
        </div>
      ) : null}

      {hasInlineError ? (
        <div
          id={errorId}
          role="alert"
          className="space-y-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-800 dark:text-rose-200"
        >
          {waitErrors.map((err, index) => (
            <div key={`${err.codigo}-${index}`} className="flex items-start gap-2">
              <AlertCircle size={14} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
              <span>{err.mensagem}</span>
            </div>
          ))}
          {exceeds30Days ? (
            <div className="flex items-start gap-2">
              <AlertCircle size={14} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
              <span>
                O fluxo inteiro passa de 30 dias ({formatDurationPtBr(totalFlowMinutes)} no total).
                Diminua este intervalo para conseguir salvar.
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
