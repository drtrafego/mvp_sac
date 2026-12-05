'use client'

import { useEffect } from 'react'
import { AlertCircle, AlertTriangle, CheckCircle2, X } from 'lucide-react'
import { cn } from '@/lib/utils'

export type LifecycleToastKind = 'sucesso' | 'aviso' | 'erro'

export interface LifecycleToastData {
  tipo: LifecycleToastKind
  texto: string
}

export interface LifecycleToastProps {
  toast: LifecycleToastData | null
  onDismiss: () => void
}

const TOAST_STYLES: Record<
  LifecycleToastKind,
  { container: string; icon: string; durationMs: number }
> = {
  sucesso: {
    container:
      'border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200',
    icon: 'text-emerald-600 dark:text-emerald-400',
    durationMs: 6_000,
  },
  aviso: {
    container: 'border-amber-500/25 bg-amber-500/10 text-amber-800 dark:text-amber-200',
    icon: 'text-amber-600 dark:text-amber-400',
    durationMs: 10_000,
  },
  erro: {
    container: 'border-rose-500/25 bg-rose-500/10 text-rose-800 dark:text-rose-200',
    icon: 'text-rose-600 dark:text-rose-400',
    durationMs: 6_000,
  },
}

export function LifecycleToast({ toast, onDismiss }: LifecycleToastProps) {
  useEffect(() => {
    if (!toast) return
    const { durationMs } = TOAST_STYLES[toast.tipo]
    const timer = setTimeout(onDismiss, durationMs)
    return () => clearTimeout(timer)
  }, [toast, onDismiss])

  if (!toast) return null

  const style = TOAST_STYLES[toast.tipo]
  const Icon =
    toast.tipo === 'sucesso'
      ? CheckCircle2
      : toast.tipo === 'aviso'
        ? AlertTriangle
        : AlertCircle

  return (
    <div
      role={toast.tipo === 'erro' ? 'alert' : 'status'}
      className="fixed inset-x-4 z-50 bottom-[calc(9rem+env(safe-area-inset-bottom))] lg:inset-x-auto lg:right-6 lg:bottom-6 lg:w-96 rounded-2xl bg-surface-overlay shadow-lg"
    >
      <div
        className={cn(
          'flex items-start gap-2.5 rounded-2xl border p-3.5 text-micro',
          style.container,
        )}
      >
        <Icon size={16} className={cn('shrink-0 mt-0.5', style.icon)} aria-hidden="true" />
        <p className="min-w-0 flex-1 leading-relaxed">{toast.texto}</p>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Fechar"
          className="focus-ring -mr-1.5 -mt-1.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition-colors hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
