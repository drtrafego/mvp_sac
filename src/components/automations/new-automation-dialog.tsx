'use client'

import { useEffect, useId, useMemo, useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { AlertCircle, Loader2 } from 'lucide-react'
import {
  AUTOMATION_PLATFORMS_CATALOG,
  getTriggerCatalogItem,
  isTriggerAvailableOnPlatform,
  type AutomationPlatform,
  type AutomationTrigger,
} from '@/lib/automations/catalog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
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
  buildFlowFromTemplate,
  getAutomationFlowTemplate,
  listAvailableFlowTemplates,
} from '@/lib/automations/flow-templates'
import {
  getTriggerSelectOptions,
  getUnavailableTriggerWarning,
} from './trigger-panel'
import type { ApiErrorPayload } from './types'

const ANY_PLATFORM_VALUE = '__qualquer__'

export const NEW_AUTOMATION_NAME_PLACEHOLDER = 'Ex.: Boleto gerado - Curso X'

export const BLANK_TEMPLATE_VALUE = 'em_branco'

const TEMPLATE_ITEMS: Record<string, string> = {
  [BLANK_TEMPLATE_VALUE]: 'Em branco (montar do zero)',
  ...Object.fromEntries(listAvailableFlowTemplates().map(template => [template.id, template.titulo])),
}

const PLATFORM_ITEMS: Record<string, string> = {
  [ANY_PLATFORM_VALUE]: 'Qualquer plataforma',
  ...Object.fromEntries(AUTOMATION_PLATFORMS_CATALOG.map(item => [item.valor, item.rotulo])),
}

export interface NewAutomationDialogBodyProps {
  nome: string
  plataformaValue: string
  evento: AutomationTrigger
  nameError: string | null
  serverError: string | null
  submitting: boolean
  onNomeChange: (value: string) => void
  onPlataformaValueChange: (value: string) => void
  onEventoChange: (value: AutomationTrigger) => void
  onCancel: () => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
  // Modelos prontos: só aparecem quando quem usa o corpo passa onModeloChange.
  modeloValue?: string
  onModeloChange?: (value: string) => void
  eventoFixo?: boolean
  // WhatsApp oficial: só aceita modelo aprovado pela Meta, então os modelos prontos (texto livre) não são oferecidos.
  modelosIndisponiveisNaApiOficial?: boolean
}

export function NewAutomationDialogBody({
  nome,
  plataformaValue,
  evento,
  nameError,
  serverError,
  submitting,
  onNomeChange,
  onPlataformaValueChange,
  onEventoChange,
  onCancel,
  onSubmit,
  modeloValue = BLANK_TEMPLATE_VALUE,
  onModeloChange,
  eventoFixo = false,
  modelosIndisponiveisNaApiOficial = false,
}: NewAutomationDialogBodyProps) {
  const modeloId = useId()
  const modeloDescId = useId()
  const modeloSelecionado = getAutomationFlowTemplate(modeloValue)
  const nameId = useId()
  const nameErrorId = useId()
  const platformId = useId()
  const triggerId = useId()
  const triggerDescId = useId()
  const triggerWarningId = useId()

  const selectedPlatform: AutomationPlatform | null =
    plataformaValue === ANY_PLATFORM_VALUE
      ? null
      : (plataformaValue as AutomationPlatform)

  const selectedTrigger = getTriggerCatalogItem(evento)
  const triggerOptions = useMemo(
    () => getTriggerSelectOptions(selectedPlatform),
    [selectedPlatform],
  )
  const triggerItems = useMemo<Record<string, string>>(
    () => Object.fromEntries(triggerOptions.map(option => [option.valor, option.label])),
    [triggerOptions],
  )
  const unavailableTriggerWarning = getUnavailableTriggerWarning(evento, selectedPlatform)

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      {onModeloChange ? (
        <div className="space-y-1.5">
          <Label htmlFor={modeloId}>Começar de</Label>
          <Select
            value={modeloValue}
            onValueChange={value => {
              if (typeof value === 'string') onModeloChange(value)
            }}
            items={TEMPLATE_ITEMS}
            disabled={submitting}
          >
            <SelectTrigger
              id={modeloId}
              aria-describedby={modeloDescId}
              className="w-full bg-surface-inset border-line-subtle h-11 md:h-9"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-surface-overlay border-line-subtle">
              {Object.entries(TEMPLATE_ITEMS).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p id={modeloDescId} className="text-micro text-fg-subtle leading-relaxed">
            {modeloSelecionado
              ? `${modeloSelecionado.descricao} Você pode mudar tudo depois no editor.`
              : 'A automação nasce com os blocos básicos do evento e você monta o resto no editor.'}
          </p>
        </div>
      ) : modelosIndisponiveisNaApiOficial ? (
        <p className="rounded-xl border border-line-subtle bg-surface-inset/60 p-3 text-micro text-fg-subtle leading-relaxed">
          Os modelos prontos usam mensagem de texto. No WhatsApp oficial a Meta só deixa enviar modelo
          aprovado, então esta automação começa em branco e você escolhe o modelo aprovado no editor.
        </p>
      ) : null}

      <div className="space-y-1.5">
        <Label htmlFor={nameId}>Nome da automação</Label>
        <Input
          id={nameId}
          value={nome}
          onChange={e => onNomeChange(e.target.value)}
          maxLength={120}
          placeholder={modeloSelecionado?.nomeSugerido ?? NEW_AUTOMATION_NAME_PLACEHOLDER}
          autoFocus
          disabled={submitting}
          aria-invalid={Boolean(nameError)}
          aria-describedby={nameError ? nameErrorId : undefined}
          className="bg-surface-inset border-line-subtle h-11 md:h-9"
        />
        {nameError ? (
          <p id={nameErrorId} role="alert" className="text-micro text-rose-800 dark:text-rose-200">
            {nameError}
          </p>
        ) : null}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={platformId}>Plataforma de pagamento</Label>
        <Select
          value={plataformaValue}
          onValueChange={value => {
            if (typeof value === 'string') onPlataformaValueChange(value)
          }}
          items={PLATFORM_ITEMS}
          disabled={submitting}
        >
          <SelectTrigger
            id={platformId}
            className="w-full bg-surface-inset border-line-subtle h-11 md:h-9"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-surface-overlay border-line-subtle">
            {Object.entries(PLATFORM_ITEMS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={triggerId}>Quando disparar (evento)</Label>
        <Select
          value={evento}
          onValueChange={value => {
            if (typeof value !== 'string') return
            const nextEvent = value as AutomationTrigger
            if (!isTriggerAvailableOnPlatform(nextEvent, selectedPlatform)) return
            onEventoChange(nextEvent)
          }}
          items={triggerItems}
          disabled={submitting || eventoFixo}
        >
          <SelectTrigger
            id={triggerId}
            aria-describedby={
              unavailableTriggerWarning ? `${triggerDescId} ${triggerWarningId}` : triggerDescId
            }
            className="w-full bg-surface-inset border-line-subtle h-11 md:h-9"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-surface-overlay border-line-subtle">
            {triggerOptions.map(option => (
              <SelectItem key={option.valor} value={option.valor} disabled={option.disabled}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p id={triggerDescId} className="text-micro text-fg-subtle">
          {eventoFixo ? 'O modelo escolhido define o evento. ' : ''}
          {selectedTrigger.descricao}
        </p>
        {unavailableTriggerWarning ? (
          <p
            id={triggerWarningId}
            role="status"
            className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-micro text-amber-800 dark:text-amber-200 leading-relaxed"
          >
            {unavailableTriggerWarning}
          </p>
        ) : null}
      </div>

      {serverError ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-800 dark:text-rose-200"
        >
          <AlertCircle size={15} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
          <span>{serverError}</span>
        </div>
      ) : null}

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={submitting}
          className="h-11 md:h-9"
        >
          Cancelar
        </Button>
        <Button
          type="submit"
          disabled={submitting}
          className="h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
        >
          {submitting ? (
            <>
              <Loader2 size={15} className="animate-spin" aria-hidden="true" />
              Criando...
            </>
          ) : (
            'Criar e abrir'
          )}
        </Button>
      </DialogFooter>
    </form>
  )
}

export interface NewAutomationDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function NewAutomationDialog({ open, onOpenChange }: NewAutomationDialogProps) {
  const router = useRouter()

  const [nome, setNome] = useState('')
  const [plataformaValue, setPlataformaValue] = useState<string>('hotmart')
  const [evento, setEvento] = useState<AutomationTrigger>('boleto_gerado')
  const [modeloValue, setModeloValue] = useState<string>(BLANK_TEMPLATE_VALUE)
  const [provedor, setProvedor] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  // O provedor de WhatsApp da empresa decide se os modelos prontos (texto livre) podem ser oferecidos.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    fetch('/api/automacoes/provedor', { headers: { Accept: 'application/json' } })
      .then(response => (response.ok ? response.json() : null))
      .then((data: { whatsappProvider?: unknown } | null) => {
        if (cancelled) return
        setProvedor(typeof data?.whatsappProvider === 'string' ? data.whatsappProvider.trim().toLowerCase() : null)
      })
      .catch(() => {
        if (!cancelled) setProvedor(null)
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const apiOficial = provedor === 'meta'
  const podeModelos = provedor === 'uazapi'

  function resetForm() {
    setNome('')
    setPlataformaValue('hotmart')
    setEvento('boleto_gerado')
    setModeloValue(BLANK_TEMPLATE_VALUE)
    setNameError(null)
    setServerError(null)
    setSubmitting(false)
  }

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      resetForm()
    }
    onOpenChange(nextOpen)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setNameError(null)
    setServerError(null)

    const modelo = podeModelos ? getAutomationFlowTemplate(modeloValue) : null
    const trimmedName = nome.trim() || modelo?.nomeSugerido || ''
    if (!trimmedName) {
      setNameError('Digite um nome para identificar esta automação.')
      return
    }
    if (trimmedName.length > 120) {
      setNameError('O nome pode ter no máximo 120 caracteres.')
      return
    }

    const plataforma: AutomationPlatform | null =
      plataformaValue === ANY_PLATFORM_VALUE
        ? null
        : (plataformaValue as AutomationPlatform)

    setSubmitting(true)
    try {
      const response = await fetch('/api/automacoes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nome: trimmedName,
          gatilho: {
            plataforma,
            evento: modelo ? modelo.evento : evento,
            produtoIds: [],
          },
        }),
      })

      const payload = (await response.json().catch(() => ({}))) as ApiErrorPayload & {
        id?: number
        revisao?: number
      }

      if (!response.ok || typeof payload.id !== 'number') {
        setServerError(
          payload.error || 'Não foi possível criar a automação. Tente novamente.',
        )
        setSubmitting(false)
        return
      }

      if (modelo) {
        // Com modelo, a automação nasce em branco e o fluxo do modelo entra logo em seguida, pelo mesmo caminho do editor.
        const flow = buildFlowFromTemplate(modelo, {
          revisao: typeof payload.revisao === 'number' ? payload.revisao : 1,
          nome: trimmedName,
          plataforma,
          makeKey: () => crypto.randomUUID(),
        })
        const putResponse = await fetch(`/api/automacoes/${payload.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(flow),
        }).catch(() => null)
        if (!putResponse || !putResponse.ok) {
          setServerError(
            'A automação foi criada, mas o modelo não carregou. Vou abrir o editor para você montar o fluxo.',
          )
          await new Promise(resolve => setTimeout(resolve, 2500))
        }
      }

      resetForm()
      onOpenChange(false)
      router.push(`/automacoes/${payload.id}`)
    } catch {
      setServerError('Não foi possível falar com o servidor. Confira sua conexão e tente de novo.')
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent className="sm:max-w-md max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Nova automação de venda</DialogTitle>
          <DialogDescription>
            Ela nasce como rascunho e não envia nenhuma mensagem até você ativar. Depois de criar,
            você ajusta tudo no editor visual.
          </DialogDescription>
        </DialogHeader>

        <NewAutomationDialogBody
          nome={nome}
          plataformaValue={plataformaValue}
          evento={evento}
          nameError={nameError}
          serverError={serverError}
          submitting={submitting}
          onNomeChange={value => {
            setNome(value)
            if (nameError) setNameError(null)
          }}
          onPlataformaValueChange={setPlataformaValue}
          onEventoChange={setEvento}
          onCancel={() => handleDialogOpenChange(false)}
          onSubmit={handleSubmit}
          modeloValue={modeloValue}
          onModeloChange={
            podeModelos
              ? value => {
                  setModeloValue(value)
                  const escolhido = getAutomationFlowTemplate(value)
                  setEvento(escolhido ? escolhido.evento : 'boleto_gerado')
                }
              : undefined
          }
          modelosIndisponiveisNaApiOficial={apiOficial}
          eventoFixo={podeModelos && getAutomationFlowTemplate(modeloValue) !== null}
        />
      </DialogContent>
    </Dialog>
  )
}
