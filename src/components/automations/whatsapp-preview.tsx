'use client'

import { useId } from 'react'
import { AlertCircle, CheckCircle2, Loader2, RefreshCw } from 'lucide-react'
import type { RenderResult } from '@/lib/automations/render'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import type { PreviewExample, PreviewSource } from './use-automation-preview'

const PREVIEW_SOURCE_ITEMS: Record<PreviewSource, string> = {
  auto: 'Lead real mascarado',
  ficticio: 'Dados de exemplo',
}

export interface WhatsAppPreviewProps {
  result: RenderResult
  rodape?: string | null
  exemplo: PreviewExample
  fonte: PreviewSource
  onChangeFonte: (fonte: PreviewSource) => void
  loading?: boolean
  error?: string | null
  onReload?: () => void
  emptyMessage?: string
}

export function WhatsAppPreview({
  result,
  rodape,
  exemplo,
  fonte,
  onChangeFonte,
  loading = false,
  error = null,
  onReload,
  emptyMessage = 'Escolha um modelo ou escreva a mensagem para ver a prévia aqui.',
}: WhatsAppPreviewProps) {
  const sourceSelectId = useId()

  const missingCount = result.faltando.length
  const unknownCount = result.desconhecidas.length
  const hasContent = result.partes.length > 0

  const summaryParts: string[] = []
  if (missingCount > 0) {
    summaryParts.push(
      missingCount === 1 ? '1 variável sem valor' : `${missingCount} variáveis sem valor`,
    )
  }
  if (unknownCount > 0) {
    summaryParts.push(
      unknownCount === 1 ? '1 variável desconhecida' : `${unknownCount} variáveis desconhecidas`,
    )
  }

  return (
    <section aria-label="Prévia da mensagem no WhatsApp" className="space-y-3">
      {/* Cabeçalho da prévia + seletor de dados */}
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <p className="text-micro text-fg-muted leading-snug">
            <span className="font-semibold text-fg">Prévia com</span> {exemplo.descricao}
          </p>
          {loading ? (
            <Loader2
              size={14}
              className="shrink-0 animate-spin text-fg-subtle mt-0.5"
              aria-hidden="true"
            />
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <Label htmlFor={sourceSelectId} className="shrink-0 text-[11px] text-fg-subtle">
            Dados:
          </Label>
          <Select
            value={fonte}
            onValueChange={value => {
              if (value === 'auto' || value === 'ficticio') {
                onChangeFonte(value)
              }
            }}
            items={PREVIEW_SOURCE_ITEMS}
          >
            <SelectTrigger
              id={sourceSelectId}
              size="sm"
              className="w-full bg-surface-inset border-line-subtle h-11 md:h-8 text-micro"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-surface-overlay border-line-subtle">
              <SelectItem value="auto">Lead real mascarado</SelectItem>
              <SelectItem value="ficticio">Dados de exemplo</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {error ? (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
            <span>{error} Mostrando dados de exemplo.</span>
            {onReload ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={onReload}
                className="shrink-0 text-amber-100 hover:bg-amber-500/20 cursor-pointer"
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>Tentar de novo</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Balão estilo WhatsApp */}
      <div className="rounded-2xl border border-line-subtle bg-surface-inset/70 p-3.5">
        <div className="max-w-[320px] rounded-2xl rounded-tl-sm border border-emerald-500/20 bg-emerald-500/10 dark:bg-emerald-950/40 px-3.5 py-2.5 text-body text-fg leading-relaxed whitespace-pre-wrap break-words">
          {hasContent ? (
            <>
              <div>
                {result.partes.map((parte, index) => {
                  if (parte.tipo === 'texto') {
                    return <span key={index}>{parte.valor}</span>
                  }
                  if (parte.tipo === 'variavel') {
                    return (
                      <strong
                        key={index}
                        className="font-semibold text-fg"
                        title={`Preenchido por ${parte.token}`}
                      >
                        {parte.valor}
                      </strong>
                    )
                  }
                  return (
                    <mark
                      key={index}
                      title="Sem valor para este contato"
                      className="rounded px-1 py-0.5 bg-rose-500/20 text-rose-700 dark:text-rose-300 border border-rose-500/30 font-medium"
                    >
                      {parte.token}
                    </mark>
                  )
                })}
              </div>

              {rodape && rodape.trim() ? (
                <p className="mt-2 pt-2 border-t border-emerald-500/15 text-[11px] text-fg-subtle whitespace-pre-wrap">
                  {rodape}
                </p>
              ) : null}
            </>
          ) : (
            <span className="text-micro text-fg-subtle">{emptyMessage}</span>
          )}
        </div>
      </div>

      {/* Resumo acessível (aria-live somente no resumo, nunca no corpo inteiro) */}
      <div role="status" aria-live="polite" className="min-h-5 text-micro">
        {!hasContent ? null : summaryParts.length > 0 ? (
          <p className="inline-flex items-center gap-1.5 text-rose-700 dark:text-rose-300 font-medium">
            <AlertCircle size={14} className="shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
            <span>{summaryParts.join(' · ')}</span>
          </p>
        ) : (
          <p className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 size={14} className="shrink-0" aria-hidden="true" />
            <span>Prévia pronta com todas as variáveis preenchidas.</span>
          </p>
        )}
      </div>
    </section>
  )
}
