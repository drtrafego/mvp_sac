'use client'

import { useMemo } from 'react'
import { Layers, MessageSquare } from 'lucide-react'
import { templateMapKey } from '@/lib/automations/mapping'
import type { CheckedTemplateSummary, Trigger } from '@/lib/automations/schemas'
import type { Problema } from '@/lib/automations/validate'
import { cn } from '@/lib/utils'
import type { EditorMessageStep, StepPatch } from './flow-reducer'
import { TemplateMessagePanel } from './template-message-panel'
import { TextMessagePanel } from './text-message-panel'
import type { ClientCheckoutProduct, MetaTemplateOption } from './types'
import {
  useAutomationPreview,
  type UseAutomationPreviewResult,
} from './use-automation-preview'
import { WhatsAppPreview } from './whatsapp-preview'

const DEFAULT_TRIGGER: Trigger = {
  plataforma: null,
  evento: 'boleto_gerado',
  produtoIds: [],
}

const EMPTY_PRODUCTS: readonly ClientCheckoutProduct[] = []

export interface MessagePanelProps {
  step: EditorMessageStep
  gatilho?: Trigger
  produtosCatalogo?: readonly ClientCheckoutProduct[]
  preview?: UseAutomationPreviewResult
  problemas: readonly Problema[]
  whatsappProvider: string
  metaConfigurada: boolean
  metaTemplates: readonly MetaTemplateOption[]
  metaTemplatesStatus: 'loaded' | 'not_configured' | 'error'
  savedTemplateSummary: CheckedTemplateSummary | null
  somenteLeitura: boolean
  onChangeStep: (chave: string, parcial: StepPatch) => void
  onNavigateInternal: (href: string) => void
}

export function MessagePanel({
  step,
  gatilho = DEFAULT_TRIGGER,
  produtosCatalogo = EMPTY_PRODUCTS,
  preview: externalPreview,
  problemas,
  whatsappProvider,
  metaConfigurada,
  metaTemplates,
  metaTemplatesStatus,
  savedTemplateSummary,
  somenteLeitura,
  onChangeStep,
  onNavigateInternal,
}: MessagePanelProps) {
  const localPreview = useAutomationPreview({
    gatilho,
    produtosCatalogo,
    enabled: !externalPreview,
  })
  const preview = externalPreview ?? localPreview

  const matchedTemplate = useMemo(() => {
    if (step.tipo !== 'modelo' || !step.modelo) return null
    const key = templateMapKey(step.modelo.nome, step.modelo.idioma)
    return metaTemplates.find(tpl => templateMapKey(tpl.name, tpl.language) === key) ?? null
  }, [metaTemplates, step])

  const templateBody = matchedTemplate?.body ?? savedTemplateSummary?.corpo ?? null
  const templateFooter = matchedTemplate?.footer ?? savedTemplateSummary?.rodape ?? null

  const rendered = useMemo(
    () => preview.render(step, templateBody),
    [preview, step, templateBody],
  )

  const previewEmptyMessage =
    step.tipo === 'modelo'
      ? step.modelo
        ? 'O corpo deste modelo não pôde ser carregado para prévia.'
        : 'Escolha um modelo aprovado acima para ver como a mensagem chega no WhatsApp.'
      : 'Escreva o texto da mensagem acima para ver a prévia no WhatsApp.'

  return (
    <div className="space-y-5">
      {/* Escolha de tipo */}
      <fieldset className="space-y-2">
        <legend className="text-label uppercase text-fg-subtle font-semibold">
          Tipo de mensagem
        </legend>

        <div className="grid grid-cols-2 gap-2" role="group" aria-label="Tipo de mensagem">
          <button
            type="button"
            disabled={somenteLeitura}
            aria-pressed={step.tipo === 'modelo'}
            onClick={() => onChangeStep(step.chave, { tipo: 'modelo' })}
            className={cn(
              'focus-ring flex items-center justify-center gap-1.5 min-h-11 md:min-h-9 px-3 rounded-xl border text-micro font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed',
              step.tipo === 'modelo'
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-800 dark:text-emerald-200'
                : 'border-line-subtle bg-surface-inset text-fg-muted hover:text-fg',
            )}
          >
            <Layers size={14} aria-hidden="true" />
            <span>Modelo aprovado</span>
          </button>

          <button
            type="button"
            disabled={somenteLeitura}
            aria-pressed={step.tipo === 'texto'}
            onClick={() => onChangeStep(step.chave, { tipo: 'texto' })}
            className={cn(
              'focus-ring flex items-center justify-center gap-1.5 min-h-11 md:min-h-9 px-3 rounded-xl border text-micro font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed',
              step.tipo === 'texto'
                ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-800 dark:text-cyan-200'
                : 'border-line-subtle bg-surface-inset text-fg-muted hover:text-fg',
            )}
          >
            <MessageSquare size={14} aria-hidden="true" />
            <span>Texto livre</span>
          </button>
        </div>
      </fieldset>

      {step.tipo === 'modelo' ? (
        <TemplateMessagePanel
          step={step}
          gatilho={gatilho}
          produtosCatalogo={produtosCatalogo}
          problemas={problemas}
          whatsappProvider={whatsappProvider}
          metaConfigurada={metaConfigurada}
          metaTemplates={metaTemplates}
          metaTemplatesStatus={metaTemplatesStatus}
          savedTemplateSummary={savedTemplateSummary}
          renderedText={rendered.texto}
          somenteLeitura={somenteLeitura}
          onChangeStep={onChangeStep}
          onNavigateInternal={onNavigateInternal}
        />
      ) : (
        <TextMessagePanel
          step={step}
          gatilho={gatilho}
          produtosCatalogo={produtosCatalogo}
          problemas={problemas}
          whatsappProvider={whatsappProvider}
          somenteLeitura={somenteLeitura}
          onChangeStep={onChangeStep}
          onNavigateInternal={onNavigateInternal}
        />
      )}

      {/* Prévia estilo WhatsApp abaixo do formulário (desktop e celular) */}
      <div className="pt-4 border-t border-line-subtle">
        <WhatsAppPreview
          result={rendered}
          rodape={step.tipo === 'modelo' ? templateFooter : null}
          exemplo={preview.exemplo}
          fonte={preview.fonte}
          onChangeFonte={preview.setFonte}
          loading={preview.loading}
          error={preview.error}
          onReload={preview.reload}
          emptyMessage={previewEmptyMessage}
        />
      </div>
    </div>
  )
}
