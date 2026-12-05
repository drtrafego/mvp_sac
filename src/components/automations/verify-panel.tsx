'use client'

import { useId } from 'react'
import { ArrowRight, Flag, ShieldCheck } from 'lucide-react'
import { isRecoveryTrigger, type AutomationTrigger } from '@/lib/automations/catalog'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import type { EditorStep, StepPatch } from './flow-reducer'

export interface VerifyPanelProps {
  step: Extract<EditorStep, { tipo: 'verificar_compra' }>
  evento: AutomationTrigger
  somenteLeitura: boolean
  onChangeStep: (chave: string, parcial: StepPatch) => void
}

export function VerifyPanel({ step, evento, somenteLeitura, onChangeStep }: VerifyPanelProps) {
  const activeSwitchId = useId()
  const recovery = isRecoveryTrigger(evento)

  return (
    <div className="space-y-4">
      <p className="text-micro text-fg-muted leading-relaxed">
        Quando chega a hora deste bloco, o sistema confere se a pessoa já comprou depois do evento.
        Este bloco não envia nada.
      </p>

      <div className="space-y-2">
        <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3">
          <Flag
            size={15}
            className="mt-0.5 shrink-0 text-emerald-700 dark:text-emerald-300"
            aria-hidden="true"
          />
          <div className="space-y-0.5">
            <p className="text-body font-medium text-emerald-800 dark:text-emerald-200">
              Sim: encerra
            </p>
            <p className="text-micro text-fg-muted">
              Se já comprou, a automação termina para essa pessoa e nenhuma mensagem seguinte sai.
            </p>
          </div>
        </div>

        <div className="flex items-start gap-2.5 rounded-xl border border-line-subtle bg-surface-inset p-3">
          <ArrowRight size={15} className="mt-0.5 shrink-0 text-fg-subtle" aria-hidden="true" />
          <div className="space-y-0.5">
            <p className="text-body font-medium text-fg">Não: segue</p>
            <p className="text-micro text-fg-muted">
              Se não comprou, o fluxo continua no próximo bloco.
            </p>
          </div>
        </div>
      </div>

      {!recovery ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-micro text-amber-800 dark:text-amber-200"
        >
          <ShieldCheck
            size={14}
            className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <span>
            Neste gatilho a pessoa já comprou. O bloco passa direto e não encerra nada.
          </span>
        </div>
      ) : null}

      <div className="flex items-start justify-between gap-3 rounded-xl border border-line-subtle bg-surface-inset p-3">
        <div className="space-y-0.5">
          <Label htmlFor={activeSwitchId} className="text-body font-medium text-fg">
            Verificação ligada
          </Label>
          <p className="text-micro text-fg-subtle">
            {step.ativo
              ? 'Este bloco confere a compra no momento certo.'
              : 'Desligada: fica salva no fluxo, mas será pulada quando a automação rodar.'}
          </p>
        </div>
        <Switch
          id={activeSwitchId}
          checked={step.ativo}
          disabled={somenteLeitura}
          onCheckedChange={checked => onChangeStep(step.chave, { ativo: checked })}
        />
      </div>
    </div>
  )
}
