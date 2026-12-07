'use client'

import { useState } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import type { ApiErrorPayload, ClientCheckoutProduct } from './types'

export interface ProductRemoveDialogProps {
  product: ClientCheckoutProduct | null
  onOpenChange: (open: boolean) => void
  onRemoved: (product: ClientCheckoutProduct) => void
}

export function ProductRemoveDialog({ product, onOpenChange, onRemoved }: ProductRemoveDialogProps) {
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  function handleOpenChange(open: boolean) {
    if (submitting) return
    if (!open) setError(null)
    onOpenChange(open)
  }

  async function handleRemove() {
    if (!product) return
    setError(null)
    setSubmitting(true)
    try {
      const response = await fetch(`/api/automacoes/produtos/${product.id}`, { method: 'DELETE' })
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as ApiErrorPayload
        setError(payload.error || 'Não foi possível remover o produto. Tente novamente.')
        setSubmitting(false)
        return
      }
      const removed = product
      setSubmitting(false)
      onRemoved(removed)
      onOpenChange(false)
    } catch {
      setError('Não foi possível falar com o servidor. Confira sua conexão e tente de novo.')
      setSubmitting(false)
    }
  }

  const label = product ? product.name || product.externalId : ''

  return (
    <Dialog open={product !== null} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Remover produto</DialogTitle>
          <DialogDescription>
            Remover &quot;{label}&quot; da lista? Isso só vale para produto cadastrado à mão que ainda não teve
            nenhuma venda e que nenhuma automação usa. Se você errou o código, remova e cadastre de novo.
          </DialogDescription>
        </DialogHeader>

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
            type="button"
            onClick={handleRemove}
            disabled={submitting}
            className="h-11 md:h-9 bg-rose-600 text-white hover:bg-rose-700 cursor-pointer"
          >
            {submitting ? (
              <>
                <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                Removendo...
              </>
            ) : (
              'Remover'
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
