'use client'

import { useId, useState } from 'react'
import { Clock } from 'lucide-react'
import { isRecoveryTrigger, type AutomationTrigger } from '@/lib/automations/catalog'
import type { Rules, SendWindow } from '@/lib/automations/schemas'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

const WEEKDAYS = [
  { value: 0, short: 'D', full: 'Domingo' },
  { value: 1, short: 'S', full: 'Segunda-feira' },
  { value: 2, short: 'T', full: 'Terça-feira' },
  { value: 3, short: 'Q', full: 'Quarta-feira' },
  { value: 4, short: 'Q', full: 'Quinta-feira' },
  { value: 5, short: 'S', full: 'Sexta-feira' },
  { value: 6, short: 'S', full: 'Sábado' },
] as const

const DEFAULT_CUSTOM_WINDOW: SendWindow = {
  dias: [1, 2, 3, 4, 5, 6],
  inicio: '08:00',
  fim: '21:00',
}

const MAX_PER_24H_ITEMS: Record<string, string> = {
  '1': '1 mensagem por pessoa a cada 24 horas',
  '2': '2 mensagens por pessoa a cada 24 horas',
  '3': '3 mensagens por pessoa a cada 24 horas',
  '4': '4 mensagens por pessoa a cada 24 horas',
  '5': '5 mensagens por pessoa a cada 24 horas',
}

export interface RulesPanelProps {
  regras: Rules
  evento: AutomationTrigger
  somenteLeitura: boolean
  onChangeRules: (
    parcial: Partial<Omit<Rules, 'pararQuando'>> & {
      pararQuando?: Partial<Rules['pararQuando']>
    },
  ) => void
}

export function RulesPanel({
  regras,
  evento,
  somenteLeitura,
  onChangeRules,
}: RulesPanelProps) {
  const companyHoursId = useId()
  const customHoursId = useId()
  const startTimeId = useId()
  const endTimeId = useId()
  const timeErrorId = useId()
  const daysErrorId = useId()
  const stopPayId = useId()
  const stopRefundId = useId()
  const stopReplyId = useId()
  const max24hId = useId()

  const [daysHint, setDaysHint] = useState<string | null>(null)

  const recovery = isRecoveryTrigger(evento)
  const useCustomWindow = regras.janela !== null
  const windowError =
    regras.janela && regras.janela.fim <= regras.janela.inicio
      ? 'O horário de fim precisa ser depois do horário de início.'
      : null

  function handleSelectWindowMode(custom: boolean) {
    if (somenteLeitura) return
    setDaysHint(null)
    if (!custom) {
      onChangeRules({ janela: null })
    } else {
      onChangeRules({
        janela: regras.janela ?? { ...DEFAULT_CUSTOM_WINDOW, dias: [...DEFAULT_CUSTOM_WINDOW.dias] },
      })
    }
  }

  function handleToggleDay(dayValue: number) {
    if (somenteLeitura || !regras.janela) return
    const exists = regras.janela.dias.includes(dayValue)
    if (exists && regras.janela.dias.length <= 1) {
      setDaysHint('Deixe pelo menos um dia da semana selecionado.')
      return
    }
    setDaysHint(null)
    const nextDias = exists
      ? regras.janela.dias.filter(d => d !== dayValue)
      : [...regras.janela.dias, dayValue].sort((a, b) => a - b)

    onChangeRules({
      janela: {
        ...regras.janela,
        dias: nextDias,
      },
    })
  }

  function handleTimeChange(field: 'inicio' | 'fim', value: string) {
    if (somenteLeitura || !regras.janela) return
    onChangeRules({
      janela: {
        ...regras.janela,
        [field]: value,
      },
    })
  }

  return (
    <div className="space-y-5">
      {/* Horário de envio */}
      <fieldset className="space-y-3">
        <legend className="text-label uppercase text-fg-subtle font-semibold">
          Horário de envio
        </legend>

        <div className="space-y-2">
          <label
            htmlFor={companyHoursId}
            className="flex items-start gap-2.5 min-h-11 md:min-h-0 rounded-xl border border-line-subtle bg-surface-inset px-3 py-2.5 cursor-pointer"
          >
            <input
              id={companyHoursId}
              type="radio"
              name="send-window-mode"
              checked={!useCustomWindow}
              disabled={somenteLeitura}
              onChange={() => handleSelectWindowMode(false)}
              className="mt-0.5 h-4 w-4 text-brand-solid focus:ring-brand-solid cursor-pointer disabled:cursor-not-allowed"
            />
            <div className="space-y-0.5">
              <span className="block text-body font-medium text-fg">
                Sem restrição de horário
              </span>
              <span className="block text-micro text-fg-subtle">
                Cada mensagem sai no momento previsto, de dia ou de noite.
              </span>
            </div>
          </label>

          <label
            htmlFor={customHoursId}
            className="flex items-start gap-2.5 min-h-11 md:min-h-0 rounded-xl border border-line-subtle bg-surface-inset px-3 py-2.5 cursor-pointer"
          >
            <input
              id={customHoursId}
              type="radio"
              name="send-window-mode"
              checked={useCustomWindow}
              disabled={somenteLeitura}
              onChange={() => handleSelectWindowMode(true)}
              className="mt-0.5 h-4 w-4 text-brand-solid focus:ring-brand-solid cursor-pointer disabled:cursor-not-allowed"
            />
            <div className="space-y-0.5">
              <span className="block text-body font-medium text-fg">Só neste horário</span>
              <span className="block text-micro text-fg-subtle">
                Fuso fixo de Brasília (America/Sao_Paulo). Fora do horário, a mensagem espera a próxima abertura.
              </span>
            </div>
          </label>
        </div>

        {regras.janela ? (
          <div className="rounded-xl border border-line-subtle bg-surface-inset/60 p-3.5 space-y-3.5">
            <div className="space-y-1.5">
              <span className="block text-micro font-medium text-fg-muted">Dias da semana</span>
              <div
                role="group"
                aria-label="Dias da semana permitidos para envio"
                aria-describedby={daysHint ? daysErrorId : undefined}
                className="grid grid-cols-7 gap-1.5"
              >
                {WEEKDAYS.map(day => {
                  const pressed = regras.janela!.dias.includes(day.value)
                  return (
                    <button
                      key={day.value}
                      type="button"
                      disabled={somenteLeitura}
                      aria-pressed={pressed}
                      aria-label={day.full}
                      title={day.full}
                      onClick={() => handleToggleDay(day.value)}
                      className={cn(
                        'focus-ring flex items-center justify-center min-h-11 md:min-h-9 rounded-lg border text-micro font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed',
                        pressed
                          ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-800 dark:text-cyan-200'
                          : 'border-line-subtle bg-surface-raised text-fg-subtle hover:text-fg',
                      )}
                    >
                      {day.short}
                    </button>
                  )
                })}
              </div>
              {daysHint ? (
                <p id={daysErrorId} role="alert" className="text-micro text-amber-700 dark:text-amber-300">
                  {daysHint}
                </p>
              ) : null}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor={startTimeId}>Início</Label>
                <Input
                  id={startTimeId}
                  type="time"
                  value={regras.janela.inicio}
                  disabled={somenteLeitura}
                  onChange={e => handleTimeChange('inicio', e.target.value)}
                  aria-invalid={Boolean(windowError)}
                  aria-describedby={windowError ? timeErrorId : undefined}
                  className="bg-surface-raised border-line-subtle h-11 md:h-9"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={endTimeId}>Fim</Label>
                <Input
                  id={endTimeId}
                  type="time"
                  value={regras.janela.fim}
                  disabled={somenteLeitura}
                  onChange={e => handleTimeChange('fim', e.target.value)}
                  aria-invalid={Boolean(windowError)}
                  aria-describedby={windowError ? timeErrorId : undefined}
                  className="bg-surface-raised border-line-subtle h-11 md:h-9"
                />
              </div>
            </div>

            {windowError ? (
              <p id={timeErrorId} role="alert" className="text-micro text-rose-600 dark:text-rose-400">
                {windowError}
              </p>
            ) : null}
          </div>
        ) : null}
      </fieldset>

      {/* Parar quando */}
      <fieldset className="space-y-3 pt-3 border-t border-line-subtle">
        <legend className="text-label uppercase text-fg-subtle font-semibold">
          Parar automaticamente quando
        </legend>

        <div className="space-y-2.5">
          {recovery ? (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-line-subtle bg-surface-inset p-3">
              <div className="space-y-0.5">
                <Label htmlFor={stopPayId} className="text-body font-medium text-fg">
                  A pessoa pagar
                </Label>
                <p className="text-micro text-fg-subtle leading-relaxed">
                  Encerra o fluxo assim que a compra da pessoa chegar. Para conferir na hora de cada
                  envio, use o bloco Verificar compra.
                </p>
              </div>
              <Switch
                id={stopPayId}
                checked={regras.pararQuando.pagamento}
                disabled={somenteLeitura}
                onCheckedChange={checked =>
                  onChangeRules({ pararQuando: { pagamento: checked } })
                }
              />
            </div>
          ) : null}

          <div className="flex items-start justify-between gap-3 rounded-xl border border-line-subtle bg-surface-inset p-3">
            <div className="space-y-0.5">
              <Label htmlFor={stopRefundId} className="text-body font-medium text-fg">
                Pedir reembolso ou chargeback
              </Label>
              <p className="text-micro text-fg-subtle">
                Interrompe as próximas mensagens deste fluxo se houver cancelamento ou estorno.
              </p>
            </div>
            <Switch
              id={stopRefundId}
              checked={regras.pararQuando.reembolso}
              disabled={somenteLeitura}
              onCheckedChange={checked =>
                onChangeRules({ pararQuando: { reembolso: checked } })
              }
            />
          </div>

          <div className="flex items-start justify-between gap-3 rounded-xl border border-line-subtle bg-surface-inset p-3">
            <div className="space-y-0.5">
              <Label htmlFor={stopReplyId} className="text-body font-medium text-fg">
                Responder a mensagem
              </Label>
              <p className="text-micro text-fg-subtle">
                Para o fluxo assim que o cliente enviar uma resposta no WhatsApp.
              </p>
            </div>
            <Switch
              id={stopReplyId}
              checked={regras.pararQuando.resposta}
              disabled={somenteLeitura}
              onCheckedChange={checked =>
                onChangeRules({ pararQuando: { resposta: checked } })
              }
            />
          </div>
        </div>
      </fieldset>

      {/* Limite por 24h: só lembretes de pagamento (compra aprovada sai na hora e não entra na conta) */}
      {recovery ? (
      <div className="space-y-1.5 pt-3 border-t border-line-subtle">
        <Label htmlFor={max24hId}>Limite de lembretes de pagamento por pessoa</Label>
        <Select
          value={String(regras.maxPor24h)}
          onValueChange={value => {
            if (typeof value !== 'string') return
            const parsed = Number(value)
            if (parsed >= 1 && parsed <= 5) {
              onChangeRules({ maxPor24h: parsed })
            }
          }}
          items={MAX_PER_24H_ITEMS}
          disabled={somenteLeitura}
        >
          <SelectTrigger
            id={max24hId}
            className="w-full bg-surface-inset border-line-subtle h-11 md:h-9"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-surface-overlay border-line-subtle">
            {Object.entries(MAX_PER_24H_ITEMS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      ) : (
        <p className="pt-3 border-t border-line-subtle text-micro text-fg-muted">
          Compra aprovada sai na hora e não entra no limite de mensagens por pessoa.
        </p>
      )}

      {/* Aviso fixo */}
      <div className="flex items-center gap-2 rounded-xl border border-line-subtle bg-surface-inset/70 px-3 py-2.5 text-micro text-fg-muted">
        <Clock size={14} className="shrink-0 text-fg-subtle" aria-hidden="true" />
        <span>O envio pode atrasar até 10 minutos.</span>
      </div>
    </div>
  )
}
