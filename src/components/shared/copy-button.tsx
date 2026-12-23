'use client'

// Botão Copiar com retorno visual (fatia 3: card do Kanban e lista de Leads).
import { useEffect, useRef, useState } from 'react'
import type { LucideIcon } from 'lucide-react'
import { Check, Copy, X } from 'lucide-react'
import { cn } from '@/lib/utils'

type ClipboardLike = { writeText: (text: string) => Promise<void> }

/** Copia sem lançar; devolve se deu certo. */
export async function copyToClipboard(text: string, clipboard: ClipboardLike | undefined = typeof navigator !== 'undefined' ? navigator.clipboard : undefined): Promise<boolean> {
  const value = text.trim()
  if (!value || !clipboard?.writeText) return false
  try {
    await clipboard.writeText(value)
    return true
  } catch {
    return false
  }
}

/**
 * Telefone para copiar: só dígitos (cola direto no WhatsApp ou na discagem).
 * Identificador de canal (ig_<IGSID>, letras) ou número fora de 10 a 15
 * dígitos devolve vazio, e o botão "Copiar WhatsApp" não aparece.
 */
export function phoneForCopy(phone: string | null | undefined): string {
  const raw = (phone ?? '').trim()
  if (!raw || !/^[+\d\s().-]+$/.test(raw)) return ''
  const digits = raw.replace(/\D/g, '')
  return digits.length >= 10 && digits.length <= 15 ? digits : ''
}

/**
 * `icon`: no modo `compact` (card do Kanban), 2-3 botões ficam lado a lado
 * sem texto, só o ícone de cópia genérico repetido — numa captura de tela
 * (não dá pra passar o mouse e ler o `title`) ficam indistinguíveis. Achado
 * do Gastão (23/12/2026, áudio): perguntou mais de uma vez "por que tem dois
 * desse botão" porque, pro olho dele, eram o mesmo ícone duas/três vezes.
 * Cada chamador passa um ícone diferente por campo (nome/WhatsApp/e-mail).
 */
export function CopyButton({ value, label, compact = false, className, icon: Icon }: { value: string | null | undefined; label: string; compact?: boolean; className?: string; icon?: LucideIcon }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle')
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  if (!value || !value.trim()) return null
  const feedback = state === 'ok' ? 'Copiado' : state === 'fail' ? 'Não foi possível copiar' : label
  return (
    <button
      type="button"
      aria-label={feedback}
      title={feedback}
      data-testid="copy-button"
      onClick={async event => {
        event.stopPropagation()
        event.preventDefault()
        const ok = await copyToClipboard(value)
        setState(ok ? 'ok' : 'fail')
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setState('idle'), 1500)
      }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center gap-1 rounded border border-line-subtle bg-surface-inset text-fg-subtle transition-colors hover:text-fg cursor-pointer',
        // Área de toque de 36 px (fatia 3.1), também no card do Kanban.
        compact ? 'h-9 w-9' : 'min-h-9 px-2.5 text-[11px] font-semibold',
        state === 'ok' && 'border-emerald-500/40 text-emerald-600 dark:text-emerald-300',
        state === 'fail' && 'border-red-500/40 text-red-600 dark:text-red-300',
        className,
      )}
    >
      {state === 'ok' ? <Check size={14} /> : state === 'fail' ? <X size={14} /> : Icon ? <Icon size={14} /> : <Copy size={14} />}
      {!compact && <span>{state === 'ok' ? 'Copiado' : state === 'fail' ? 'Falhou' : label}</span>}
      <span aria-live="polite" className="sr-only">{state === 'ok' ? 'Copiado' : state === 'fail' ? 'Não foi possível copiar' : ''}</span>
    </button>
  )
}
