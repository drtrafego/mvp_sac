'use client'

import { useId, useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { AlertCircle, Loader2 } from 'lucide-react'
import {
  AUTOMATION_PLATFORMS_CATALOG,
  AUTOMATION_TRIGGERS_CATALOG,
  getTriggerCatalogItem,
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
import type { ApiErrorPayload } from './types'

const ANY_PLATFORM_VALUE = '__qualquer__'

const PLATFORM_ITEMS: Record<string, string> = {
  [ANY_PLATFORM_VALUE]: 'Qualquer plataforma',
  ...Object.fromEntries(AUTOMATION_PLATFORMS_CATALOG.map(item => [item.valor, item.rotulo])),
}

const TRIGGER_ITEMS: Record<string, string> = Object.fromEntries(
  AUTOMATION_TRIGGERS_CATALOG.map(item => [item.valor, item.rotulo]),
)

export interface NewAutomationDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function NewAutomationDialog({ open, onOpenChange }: NewAutomationDialogProps) {
  const router = useRouter()
  const nameId = useId()
  const nameErrorId = useId()
  const platformId = useId()
  const triggerId = useId()
  const triggerDescId = useId()

  const [nome, setNome] = useState('')
  const [plataformaValue, setPlataformaValue] = useState<string>('hotmart')
  const [evento, setEvento] = useState<AutomationTrigger>('boleto_gerado')
  const [nameError, setNameError] = useState<string | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  function resetForm() {
    setNome('')
    setPlataformaValue('hotmart')
    setEvento('boleto_gerado')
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

  const selectedTrigger = getTriggerCatalogItem(evento)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setNameError(null)
    setServerError(null)

    const trimmedName = nome.trim()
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
            evento,
            produtoIds: [],
          },
        }),
      })

      const payload = (await response.json().catch(() => ({}))) as ApiErrorPayload & {
        id?: number
      }

      if (!response.ok || typeof payload.id !== 'number') {
        setServerError(
          payload.error || 'Não foi possível criar a automação. Tente novamente.',
        )
        setSubmitting(false)
        return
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
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Nova automação de venda</DialogTitle>
          <DialogDescription>
            Ela nasce como rascunho e não envia nenhuma mensagem até você ativar. Depois de criar,
            você monta o fluxo completo no editor visual.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor={nameId}>Nome da automação</Label>
            <Input
              id={nameId}
              value={nome}
              onChange={e => {
                setNome(e.target.value)
                if (nameError) setNameError(null)
              }}
              maxLength={120}
              placeholder="Ex.: Boleto Hotmart — Curso X"
              autoFocus
              disabled={submitting}
              aria-invalid={Boolean(nameError)}
              aria-describedby={nameError ? nameErrorId : undefined}
              className="bg-surface-inset border-line-subtle h-11 md:h-9"
            />
            {nameError ? (
              <p id={nameErrorId} role="alert" className="text-micro text-rose-600 dark:text-rose-400">
                {nameError}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={platformId}>Plataforma de pagamento</Label>
            <Select
              value={plataformaValue}
              onValueChange={value => {
                if (typeof value === 'string') setPlataformaValue(value)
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
                if (typeof value === 'string') {
                  setEvento(value as AutomationTrigger)
                }
              }}
              items={TRIGGER_ITEMS}
              disabled={submitting}
            >
              <SelectTrigger
                id={triggerId}
                aria-describedby={triggerDescId}
                className="w-full bg-surface-inset border-line-subtle h-11 md:h-9"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="bg-surface-overlay border-line-subtle">
                {AUTOMATION_TRIGGERS_CATALOG.map(item => (
                  <SelectItem key={item.valor} value={item.valor}>
                    {item.rotulo}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={triggerDescId} className="text-micro text-fg-subtle">
              {selectedTrigger.descricao}
            </p>
          </div>

          {serverError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-700 dark:text-rose-300"
            >
              <AlertCircle size={15} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
              <span>{serverError}</span>
            </div>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleDialogOpenChange(false)}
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
      </DialogContent>
    </Dialog>
  )
}
