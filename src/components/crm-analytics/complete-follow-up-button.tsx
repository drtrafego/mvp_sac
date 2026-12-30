'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Check } from 'lucide-react'

/** "Concluir" do CRM antigo: zera o retorno marcado do lead (data, hora e motivo). */
export function CompleteFollowUpButton({ leadId, leadName }: { leadId: number; leadName: string }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState('')

  function complete() {
    setError('')
    startTransition(async () => {
      try {
        const response = await fetch(`/api/leads/${leadId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ followUpDate: null, followUpHasTime: false, followUpNote: null }),
        })
        if (!response.ok) throw new Error('falha')
        router.refresh()
      } catch {
        setError('Não foi possível concluir. Tente de novo.')
      }
    })
  }

  return (
    <span className="inline-flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={complete}
        disabled={pending}
        aria-label={`Concluir retorno de ${leadName}`}
        className="focus-ring inline-flex h-9 items-center gap-1 rounded-lg border border-line-default px-3 text-sm font-semibold text-fg disabled:opacity-60"
      >
        <Check size={14} aria-hidden="true" />
        {pending ? 'Salvando' : 'Concluir'}
      </button>
      {error ? <span role="alert" className="text-micro text-st-negativo">{error}</span> : null}
    </span>
  )
}
