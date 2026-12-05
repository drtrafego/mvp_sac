'use client'

import { useId, useMemo } from 'react'
import Link from 'next/link'
import { AlertCircle, AlertTriangle, ExternalLink } from 'lucide-react'
import {
  LEAD_VARIABLES_CATALOG,
  getPlatformVariableWarning,
  getVariableAvailability,
  parseProductVariableToken,
} from '@/lib/automations/catalog'
import { templateMapKey } from '@/lib/automations/mapping'
import type { CheckedTemplateSummary, Trigger } from '@/lib/automations/schemas'
import type { Problema } from '@/lib/automations/validate'
import {
  extractTemplateVariableKeys,
  isSupportedVariableSource,
  templateVariableMapKey,
} from '@/lib/lead-template-variables'
import { TemplateVariableMapping } from '@/components/leads/TemplateVariableMapping'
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
import type { EditorStep, StepPatch } from './flow-reducer'
import type { ClientCheckoutProduct, MetaTemplateOption } from './types'

const NO_TEMPLATE_VALUE = '__nenhum__'

export interface TemplateMessagePanelProps {
  step: Extract<EditorStep, { tipo: 'modelo' }>
  gatilho: Trigger
  produtosCatalogo: readonly ClientCheckoutProduct[]
  problemas: readonly Problema[]
  whatsappProvider: string
  metaConfigurada: boolean
  metaTemplates: readonly MetaTemplateOption[]
  metaTemplatesStatus: 'loaded' | 'not_configured' | 'error'
  savedTemplateSummary: CheckedTemplateSummary | null
  renderedText: string
  somenteLeitura: boolean
  onChangeStep: (chave: string, parcial: StepPatch) => void
  onNavigateInternal: (href: string) => void
}

export function TemplateMessagePanel({
  step,
  gatilho,
  produtosCatalogo,
  problemas,
  whatsappProvider,
  metaConfigurada,
  metaTemplates,
  metaTemplatesStatus,
  savedTemplateSummary,
  renderedText,
  somenteLeitura,
  onChangeStep,
  onNavigateInternal,
}: TemplateMessagePanelProps) {
  const activeSwitchId = useId()
  const templateSelectId = useId()
  const mappingIdPrefix = useId()

  const approvedTemplates = useMemo(
    () => metaTemplates.filter(tpl => tpl.status.toUpperCase() === 'APPROVED'),
    [metaTemplates],
  )

  const templateItems = useMemo(() => {
    const items: Record<string, string> = {
      [NO_TEMPLATE_VALUE]: 'Selecione um modelo aprovado',
    }

    for (const tpl of approvedTemplates) {
      const key = templateMapKey(tpl.name, tpl.language)
      const categoryPart = tpl.category ? ` · ${tpl.category}` : ''
      items[key] = `${tpl.name} · ${tpl.language}${categoryPart}`
    }

    if (step.modelo) {
      const currentKey = templateMapKey(step.modelo.nome, step.modelo.idioma)
      if (!items[currentKey]) {
        const matchedAnyStatus = metaTemplates.find(
          tpl => templateMapKey(tpl.name, tpl.language) === currentKey,
        )
        const suffix = matchedAnyStatus
          ? ` · ${matchedAnyStatus.status}`
          : metaTemplatesStatus === 'loaded'
            ? ' · não encontrado na Meta'
            : ' · salvo no rascunho'
        items[currentKey] = `${step.modelo.nome} · ${step.modelo.idioma}${suffix}`
      }
    }

    return items
  }, [approvedTemplates, metaTemplates, metaTemplatesStatus, step.modelo])

  const selectedTemplateKey = step.modelo
    ? templateMapKey(step.modelo.nome, step.modelo.idioma)
    : NO_TEMPLATE_VALUE

  const matchedTemplate = useMemo(() => {
    if (!step.modelo) return null
    const key = templateMapKey(step.modelo.nome, step.modelo.idioma)
    return metaTemplates.find(tpl => templateMapKey(tpl.name, tpl.language) === key) ?? null
  }, [metaTemplates, step.modelo])

  const templateBody = matchedTemplate?.body ?? savedTemplateSummary?.corpo ?? null

  const templateVariables = useMemo(() => {
    if (!step.modelo) return []
    if (templateBody && templateBody.trim().length > 0) {
      return extractTemplateVariableKeys(templateBody)
    }
    return Object.keys(step.modelo.variaveis)
  }, [step.modelo, templateBody])

  // Fontes disponíveis para o gatilho + {produto.X} dos produtos escolhidos
  const mappingSources = useMemo(() => {
    const sources: Array<{ token: string; label: string }> = []
    const addedTokens = new Set<string>()

    for (const item of LEAD_VARIABLES_CATALOG) {
      const availability = getVariableAvailability(gatilho.evento, item.token)
      if (availability === 'indisponivel') continue
      const platformWarning = getPlatformVariableWarning(gatilho.plataforma, item.token)
      const suffix =
        availability === 'pode_faltar' || platformWarning ? ' (pode faltar)' : ''
      sources.push({ token: item.token, label: `${item.rotulo}${suffix}` })
      addedTokens.add(item.token)
    }

    if (gatilho.produtoIds.length > 0) {
      const byId = new Map(produtosCatalogo.map(product => [product.id, product]))
      const selectedProducts = gatilho.produtoIds
        .map(id => byId.get(id))
        .filter((product): product is ClientCheckoutProduct => Boolean(product))

      const productKeySet = new Set<string>()
      for (const product of selectedProducts) {
        for (const [key, value] of Object.entries(product.variables ?? {})) {
          if (typeof value === 'string' && value.trim()) {
            productKeySet.add(key)
          }
        }
      }

      for (const key of Array.from(productKeySet).sort()) {
        const token = `{produto.${key}}`
        const missingCount = selectedProducts.filter(product => {
          const val = product.variables?.[key]
          return typeof val !== 'string' || !val.trim()
        }).length
        const suffix = missingCount > 0 ? ' (falta em algum produto)' : ''
        sources.push({ token, label: `Produto: ${key}${suffix}` })
        addedTokens.add(token)
      }
    }

    // Preserva tokens já mapeados (ex.: após trocar de evento ou apagar uma variável de produto)
    // para não serem confundidos com texto fixo no select.
    if (step.modelo) {
      for (const rawValue of Object.values(step.modelo.variaveis)) {
        const trimmed = rawValue.trim()
        if (!trimmed || addedTokens.has(trimmed)) continue
        const productKey = parseProductVariableToken(trimmed)
        if (productKey !== null) {
          sources.push({ token: trimmed, label: `Produto: ${productKey} (sem valor)` })
          addedTokens.add(trimmed)
        } else if (isSupportedVariableSource(trimmed)) {
          const item = LEAD_VARIABLES_CATALOG.find(v => v.token === trimmed)
          sources.push({
            token: trimmed,
            label: `${item?.rotulo ?? trimmed} (indisponível neste evento)`,
          })
          addedTokens.add(trimmed)
        }
      }
    }

    return sources
  }, [gatilho.evento, gatilho.plataforma, gatilho.produtoIds, produtosCatalogo, step.modelo])

  // Problemas ligados às chaves de variável do modelo (para feedback próximo ao mapeamento)
  const variableProblems = useMemo(() => {
    const keysSet = new Set(templateVariables.map(variable => templateVariableMapKey(variable)))
    return problemas.filter(prob => prob.campo && keysSet.has(prob.campo))
  }, [problemas, templateVariables])

  function handleSelectTemplate(value: string) {
    if (somenteLeitura) return
    if (value === NO_TEMPLATE_VALUE) {
      onChangeStep(step.chave, { tipo: 'modelo', modelo: null })
      return
    }

    const separatorIdx = value.lastIndexOf('|')
    if (separatorIdx <= 0) return
    const nome = value.slice(0, separatorIdx)
    const idioma = value.slice(separatorIdx + 1)

    const previousVars =
      step.modelo && step.modelo.nome === nome && step.modelo.idioma === idioma
        ? { ...step.modelo.variaveis }
        : {}

    onChangeStep(step.chave, {
      tipo: 'modelo',
      modelo: {
        nome,
        idioma,
        variaveis: previousVars,
      },
    })
  }

  function handleVariablesChange(nextValues: Record<string, string>) {
    if (somenteLeitura || !step.modelo) return
    onChangeStep(step.chave, {
      modelo: {
        ...step.modelo,
        variaveis: nextValues,
      },
    })
  }

  return (
    <div className="space-y-4">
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

      {/* Aviso quando Meta não está configurada ou falhou ao listar */}
      {!metaConfigurada || metaTemplatesStatus === 'not_configured' ? (
        <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-3.5 space-y-2 text-micro text-amber-800 dark:text-amber-200">
          <div className="flex items-start gap-2">
            <AlertTriangle size={15} className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" aria-hidden="true" />
            <p className="leading-relaxed">
              O WhatsApp oficial (Meta) não está configurado nesta empresa.
              {whatsappProvider.trim().toLowerCase() === 'uazapi'
                ? ' Como esta empresa usa UazAPI, você pode trocar acima para "Texto livre".'
                : ' Configure o WABA ID e o Access Token para carregar os modelos aprovados.'}
            </p>
          </div>
          <Link
            href="/configuracoes"
            onClick={event => {
              event.preventDefault()
              onNavigateInternal('/configuracoes')
            }}
            className="focus-ring inline-flex items-center gap-1.5 font-semibold text-amber-100 underline underline-offset-2 rounded-md py-0.5"
          >
            <span>Abrir Configurações</span>
            <ExternalLink size={12} aria-hidden="true" />
          </Link>
        </div>
      ) : metaTemplatesStatus === 'error' ? (
        <div className="flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-micro text-amber-800 dark:text-amber-200">
          <AlertTriangle size={15} className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" aria-hidden="true" />
          <span>
            Não foi possível buscar os modelos na Meta agora. Você ainda pode editar o rascunho e
            salvar normalmente.
          </span>
        </div>
      ) : null}

      {/* Select de modelos aprovados */}
      <div className="space-y-1.5">
        <Label htmlFor={templateSelectId}>Modelo aprovado da Meta</Label>
        <Select
          value={selectedTemplateKey}
          onValueChange={value => {
            if (typeof value === 'string') handleSelectTemplate(value)
          }}
          items={templateItems}
          disabled={somenteLeitura}
        >
          <SelectTrigger
            id={templateSelectId}
            className="w-full bg-surface-inset border-line-subtle h-11 md:h-9"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-surface-overlay border-line-subtle">
            {Object.entries(templateItems).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {metaTemplatesStatus === 'loaded' && approvedTemplates.length === 0 ? (
          <p className="text-micro text-fg-subtle">
            Nenhum modelo com status aprovado foi encontrado nesta conta da Meta.
          </p>
        ) : null}
      </div>

      {/* Mapeamento de variáveis usando o componente existente TemplateVariableMapping (seção 3.6) */}
      {step.modelo ? (
        templateVariables.length > 0 ? (
          <div className="space-y-3 pt-2 border-t border-line-subtle">
            <div className="flex items-center justify-between gap-2">
              <span className="text-label uppercase text-fg-subtle font-semibold">
                Variáveis do modelo
              </span>
              <Link
                href="/automacoes/produtos"
                onClick={event => {
                  event.preventDefault()
                  onNavigateInternal('/automacoes/produtos')
                }}
                className="focus-ring inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-600 dark:text-cyan-400 hover:text-cyan-700 dark:hover:text-cyan-300 rounded-md py-0.5"
              >
                <span>Produtos e variáveis</span>
                <ExternalLink size={11} aria-hidden="true" />
              </Link>
            </div>

            <TemplateVariableMapping
              variables={templateVariables}
              values={step.modelo.variaveis}
              onChange={handleVariablesChange}
              preview={renderedText}
              idPrefix={mappingIdPrefix}
              sources={mappingSources}
              hidePreview
              disabled={somenteLeitura}
            />

            {variableProblems.length > 0 ? (
              <div className="space-y-1.5">
                {variableProblems.map((prob, index) => (
                  <p
                    key={`${prob.codigo}-${prob.campo ?? ''}-${index}`}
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
        ) : templateBody ? (
          <p className="text-micro text-fg-subtle">
            Este modelo não tem variáveis para preencher. Confira o texto na prévia abaixo.
          </p>
        ) : null
      ) : null}
    </div>
  )
}
