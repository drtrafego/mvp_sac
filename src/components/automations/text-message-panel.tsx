'use client'

import { useId, useRef } from 'react'
import { AlertCircle, AlertTriangle } from 'lucide-react'
import type { Trigger } from '@/lib/automations/schemas'
import type { Problema } from '@/lib/automations/validate'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import type { EditorStep, StepPatch } from './flow-reducer'
import type { ClientCheckoutProduct } from './types'
import { VariablePicker } from './variable-picker'

const MAX_TEXT_LENGTH = 4096

export interface TextMessagePanelProps {
  step: Extract<EditorStep, { tipo: 'texto' }>
  gatilho: Trigger
  produtosCatalogo: readonly ClientCheckoutProduct[]
  problemas: readonly Problema[]
  whatsappProvider: string
  somenteLeitura: boolean
  onChangeStep: (chave: string, parcial: StepPatch) => void
  onNavigateInternal: (href: string) => void
}

export function TextMessagePanel({
  step,
  gatilho,
  produtosCatalogo,
  problemas,
  whatsappProvider,
  somenteLeitura,
  onChangeStep,
  onNavigateInternal,
}: TextMessagePanelProps) {
  const activeSwitchId = useId()
  const textAreaId = useId()
  const textErrorId = useId()

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const selectionRef = useRef<{ start: number; end: number } | null>(null)

  const isOfficialMetaProvider = whatsappProvider.trim().toLowerCase() === 'meta'
  const textProblems = problemas.filter(p => p.campo === 'texto')
  const hasTextError = textProblems.some(p => p.gravidade === 'erro')

  function captureSelection(element: HTMLTextAreaElement) {
    selectionRef.current = {
      start: element.selectionStart ?? element.value.length,
      end: element.selectionEnd ?? element.value.length,
    }
  }

  function handleInsertToken(token: string) {
    if (somenteLeitura) return

    const el = textareaRef.current
    const currentText = step.texto
    const start =
      el && typeof el.selectionStart === 'number'
        ? el.selectionStart
        : selectionRef.current?.start ?? currentText.length
    const end =
      el && typeof el.selectionEnd === 'number'
        ? el.selectionEnd
        : selectionRef.current?.end ?? start

    const safeStart = Math.max(0, Math.min(start, currentText.length))
    const safeEnd = Math.max(safeStart, Math.min(end, currentText.length))
    const nextText = `${currentText.slice(0, safeStart)}${token}${currentText.slice(safeEnd)}`

    if (nextText.length > MAX_TEXT_LENGTH) return

    const nextCaret = safeStart + token.length
    selectionRef.current = { start: nextCaret, end: nextCaret }
    onChangeStep(step.chave, { texto: nextText })

    requestAnimationFrame(() => {
      const target = textareaRef.current
      if (!target) return
      target.focus()
      target.setSelectionRange(nextCaret, nextCaret)
    })
  }

  return (
    <div className="space-y-4">
      {/* No provedor 'meta' mostra o erro TEXTO_NA_API_OFICIAL no topo */}
      {isOfficialMetaProvider ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-800 dark:text-rose-200"
        >
          <AlertCircle size={15} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
          <span>
            No WhatsApp oficial, quem só gerou um boleto nunca conversou com vocês, então a Meta só
            deixa enviar modelo aprovado.
          </span>
        </div>
      ) : null}

      {/* Mensagem ligada/desligada */}
      <div className="flex items-start justify-between gap-3 rounded-xl border border-line-subtle bg-surface-inset p-3">
        <div className="space-y-0.5">
          <Label htmlFor={activeSwitchId} className="text-body font-medium text-fg">
            Mensagem ligada
          </Label>
          <p className="text-micro text-fg-subtle">
            {step.ativo
              ? 'Esta mensagem faz parte do envio normal do fluxo.'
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

      {/* Campo de texto livre + contador */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={textAreaId}>Texto da mensagem</Label>
          <span className="text-[11px] text-fg-subtle num">
            {step.texto.length} / {MAX_TEXT_LENGTH}
          </span>
        </div>
        <Textarea
          ref={textareaRef}
          id={textAreaId}
          value={step.texto}
          disabled={somenteLeitura}
          maxLength={MAX_TEXT_LENGTH}
          rows={6}
          onChange={event => {
            captureSelection(event.currentTarget)
            onChangeStep(step.chave, { texto: event.target.value })
          }}
          onSelect={event => captureSelection(event.currentTarget)}
          onKeyUp={event => captureSelection(event.currentTarget)}
          onClick={event => captureSelection(event.currentTarget)}
          onBlur={event => captureSelection(event.currentTarget)}
          placeholder="Ex.: Oi {primeiro_nome}, vi que você gerou o boleto de {produto}. Segue o link: {boleto_url}"
          aria-invalid={hasTextError}
          aria-describedby={textProblems.length > 0 ? textErrorId : undefined}
          className="bg-surface-inset border-line-subtle resize-y"
        />

        {textProblems.length > 0 ? (
          <div id={textErrorId} className="space-y-1">
            {textProblems.map((prob, index) => (
              <p
                key={`${prob.codigo}-${index}`}
                role={prob.gravidade === 'erro' ? 'alert' : undefined}
                className={cn(
                  'flex items-start gap-1.5 text-micro leading-snug',
                  prob.gravidade === 'erro' ? 'text-rose-600 dark:text-rose-400' : 'text-amber-700 dark:text-amber-300',
                )}
              >
                {prob.gravidade === 'erro' ? (
                  <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                ) : (
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                )}
                <span>{prob.mensagem}</span>
              </p>
            ))}
          </div>
        ) : null}
      </div>

      {/* Seletor de chips de variáveis agrupadas */}
      <VariablePicker
        gatilho={gatilho}
        produtosCatalogo={produtosCatalogo}
        disabled={somenteLeitura}
        onInsert={handleInsertToken}
        onNavigateInternal={onNavigateInternal}
      />
    </div>
  )
}
