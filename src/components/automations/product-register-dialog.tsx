'use client'

import { useId, useState, type FormEvent } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { AUTOMATION_PLATFORMS_CATALOG } from '@/lib/automations/catalog'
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
import type { ApiErrorPayload, ClientCheckoutProduct } from './types'

const PLATFORM_ITEMS: Record<string, string> = Object.fromEntries(
  AUTOMATION_PLATFORMS_CATALOG.map(item => [item.valor, item.rotulo]),
)

export interface ProductRegisterDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (product: ClientCheckoutProduct) => void
}

export function ProductRegisterDialog({ open, onOpenChange, onCreated }: ProductRegisterDialogProps) {
  const nameId = useId()
  const codeId = useId()
  const codeHelpId = useId()
  const platformId = useId()

  const [plataforma, setPlataforma] = useState<string>('hotmart')
  const [nome, setNome] = useState('')
  const [codigo, setCodigo] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  function resetForm() {
    setPlataforma('hotmart')
    setNome('')
    setCodigo('')
    setError(null)
    setSubmitting(false)
  }

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) resetForm()
    onOpenChange(nextOpen)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    if (!nome.trim()) {
      setError('Digite o nome do produto.')
      return
    }
    if (!codigo.trim()) {
      setError('Digite o código do produto na plataforma.')
      return
    }

    setSubmitting(true)
    try {
      const response = await fetch('/api/automacoes/produtos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plataforma, nome: nome.trim(), codigo: codigo.trim() }),
      })
      const payload = (await response.json().catch(() => ({}))) as ApiErrorPayload & {
        product?: ClientCheckoutProduct
      }
      if (!response.ok || !payload.product) {
        setError(payload.error || 'Não foi possível cadastrar o produto. Tente novamente.')
        setSubmitting(false)
        return
      }
      onCreated(payload.product)
      resetForm()
      onOpenChange(false)
    } catch {
      setError('Não foi possível falar com o servidor. Confira sua conexão e tente de novo.')
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Cadastrar produto</DialogTitle>
          <DialogDescription>
            Use quando você ainda não vendeu e quer escolher o produto numa automação. Quando a primeira
            venda chegar, o produto continua o mesmo.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div className="space-y-1.5">
            <Label htmlFor={platformId}>Plataforma de pagamento</Label>
            <Select
              value={plataforma}
              onValueChange={value => {
                if (typeof value === 'string') setPlataforma(value)
              }}
              items={PLATFORM_ITEMS}
              disabled={submitting}
            >
              <SelectTrigger id={platformId} className="w-full bg-surface-inset border-line-subtle h-11 md:h-9">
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
            <Label htmlFor={nameId}>Nome do produto</Label>
            <Input
              id={nameId}
              value={nome}
              onChange={e => setNome(e.target.value)}
              maxLength={300}
              placeholder="Ex.: Curso Despertar"
              autoFocus
              disabled={submitting}
              className="bg-surface-inset border-line-subtle h-11 md:h-9"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={codeId}>Código do produto na plataforma</Label>
            <Input
              id={codeId}
              value={codigo}
              onChange={e => setCodigo(e.target.value)}
              maxLength={200}
              aria-describedby={codeHelpId}
              placeholder="Ex.: 1234567"
              disabled={submitting}
              className="bg-surface-inset border-line-subtle h-11 md:h-9 font-mono"
            />
            <p id={codeHelpId} className="text-micro text-fg-subtle leading-relaxed">
              É o código que a plataforma usa para identificar o produto. Ele precisa ser igual ao que
              vem na venda; se for diferente, a automação não reconhece o produto.
            </p>
          </div>

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-800 dark:text-rose-200"
            >
              <AlertCircle size={15} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
              <span>{error}</span>
            </div>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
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
                  Cadastrando...
                </>
              ) : (
                'Cadastrar'
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
