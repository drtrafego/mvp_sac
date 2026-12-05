'use client'

import { useId, useState } from 'react'
import { AlertCircle, Loader2 } from 'lucide-react'
import type { AutomationStatus } from '@/lib/automations/catalog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

export interface LifecycleConfirmDialogProps {
  kind: 'pausar' | 'arquivar'
  statusAtual: AutomationStatus
  open: boolean
  busy: boolean
  erro: string | null
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}

export interface LifecycleConfirmContentProps {
  kind: 'pausar' | 'arquivar'
  statusAtual: AutomationStatus
  busy: boolean
  erro: string | null
  acknowledged: boolean
  onAcknowledgedChange: (value: boolean) => void
  onCancel: () => void
  onConfirm: () => void
}

export function getLifecycleConfirmCopy(
  kind: 'pausar' | 'arquivar',
  statusAtual: AutomationStatus,
): {
  title: string
  description: string
  requiresAck: boolean
  confirmLabel: string
  busyLabel: string
} {
  if (kind === 'pausar') {
    return {
      title: 'Pausar automação?',
      description:
        'Novos eventos deixam de entrar e as mensagens que ainda estavam agendadas por esta automação serão canceladas. Você pode retomar depois, mas a retomada só vale para eventos novos.',
      requiresAck: false,
      confirmLabel: 'Pausar',
      busyLabel: 'Pausando...',
    }
  }

  if (statusAtual === 'ativa' || statusAtual === 'pausada') {
    return {
      title: 'Arquivar automação?',
      description:
        'A automação sai da lista principal e as mensagens agendadas por ela serão canceladas. Não é possível desarquivar.',
      requiresAck: true,
      confirmLabel: 'Arquivar',
      busyLabel: 'Arquivando...',
    }
  }

  return {
    title: 'Arquivar automação?',
    description:
      'Esta automação sairá da lista principal e ficará aberta apenas para leitura. Nesta versão ainda não é possível desarquivar.',
    requiresAck: false,
    confirmLabel: 'Arquivar',
    busyLabel: 'Arquivando...',
  }
}

function LifecycleConfirmFields({
  requiresAck,
  acknowledged,
  busy,
  erro,
  onAcknowledgedChange,
}: {
  requiresAck: boolean
  acknowledged: boolean
  busy: boolean
  erro: string | null
  onAcknowledgedChange: (value: boolean) => void
}) {
  const ackCheckboxId = useId()

  return (
    <>
      {requiresAck ? (
        <label
          htmlFor={ackCheckboxId}
          className="flex items-start gap-3 min-h-11 rounded-xl border border-line-subtle bg-surface-inset p-3 text-micro text-fg select-none cursor-pointer"
        >
          <input
            id={ackCheckboxId}
            type="checkbox"
            checked={acknowledged}
            disabled={busy}
            onChange={event => onAcknowledgedChange(event.target.checked)}
            className="mt-0.5 h-5 w-5 shrink-0 rounded border-line-default text-brand-solid focus:ring-brand-solid cursor-pointer disabled:cursor-not-allowed"
          />
          <span>Entendi que não dá para desfazer</span>
        </label>
      ) : null}

      {erro ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-800 dark:text-rose-200"
        >
          <AlertCircle
            size={15}
            className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5"
            aria-hidden="true"
          />
          <span>{erro}</span>
        </div>
      ) : null}
    </>
  )
}

function LifecycleConfirmButtons({
  kind,
  busy,
  confirmDisabled,
  confirmLabel,
  busyLabel,
  onCancel,
  onConfirm,
}: {
  kind: 'pausar' | 'arquivar'
  busy: boolean
  confirmDisabled: boolean
  confirmLabel: string
  busyLabel: string
  onCancel: () => void
  onConfirm: () => void
}) {
  const confirmClassName =
    kind === 'pausar'
      ? 'focus-ring h-11 md:h-9 bg-amber-700 text-white hover:bg-amber-600 cursor-pointer'
      : 'focus-ring h-11 md:h-9 bg-rose-600 text-white hover:bg-rose-500 cursor-pointer'

  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={onCancel}
        disabled={busy}
        className="focus-ring h-11 md:h-9 cursor-pointer"
      >
        Cancelar
      </Button>
      <Button
        type="button"
        onClick={onConfirm}
        disabled={confirmDisabled}
        className={confirmClassName}
      >
        {busy ? (
          <>
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            <span>{busyLabel}</span>
          </>
        ) : (
          <span>{confirmLabel}</span>
        )}
      </Button>
    </>
  )
}

/** Regra única do botão Confirmar de pausar/arquivar: ocupado ou sem a caixa quando ela é exigida. */
export function isLifecycleConfirmDisabled(
  requiresAck: boolean,
  busy: boolean,
  acknowledged: boolean,
): boolean {
  return busy || (requiresAck && !acknowledged)
}

export function LifecycleConfirmContent({
  kind,
  statusAtual,
  busy,
  erro,
  acknowledged,
  onAcknowledgedChange,
  onCancel,
  onConfirm,
}: LifecycleConfirmContentProps) {
  const copy = getLifecycleConfirmCopy(kind, statusAtual)
  const confirmDisabled = isLifecycleConfirmDisabled(copy.requiresAck, busy, acknowledged)

  return (
    <div className="space-y-4">
      <DialogHeader>
        <h2 className="font-heading text-h2 text-fg">{copy.title}</h2>
        <p className="text-sm text-muted-foreground leading-relaxed">{copy.description}</p>
      </DialogHeader>

      <LifecycleConfirmFields
        requiresAck={copy.requiresAck}
        acknowledged={acknowledged}
        busy={busy}
        erro={erro}
        onAcknowledgedChange={onAcknowledgedChange}
      />

      <DialogFooter>
        <LifecycleConfirmButtons
          kind={kind}
          busy={busy}
          confirmDisabled={confirmDisabled}
          confirmLabel={copy.confirmLabel}
          busyLabel={copy.busyLabel}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </DialogFooter>
    </div>
  )
}

interface LifecycleConfirmSessionProps {
  kind: 'pausar' | 'arquivar'
  statusAtual: AutomationStatus
  busy: boolean
  erro: string | null
  onCancel: () => void
  onConfirm: () => void
}

function LifecycleConfirmSession({
  kind,
  statusAtual,
  busy,
  erro,
  onCancel,
  onConfirm,
}: LifecycleConfirmSessionProps) {
  const [acknowledged, setAcknowledged] = useState(false)
  const copy = getLifecycleConfirmCopy(kind, statusAtual)
  const confirmDisabled = isLifecycleConfirmDisabled(copy.requiresAck, busy, acknowledged)

  return (
    <DialogContent
      className="sm:max-w-md"
      aria-busy={busy}
      showCloseButton={!busy}
    >
      <DialogHeader>
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogDescription>{copy.description}</DialogDescription>
      </DialogHeader>

      <LifecycleConfirmFields
        requiresAck={copy.requiresAck}
        acknowledged={acknowledged}
        busy={busy}
        erro={erro}
        onAcknowledgedChange={setAcknowledged}
      />

      <DialogFooter>
        <LifecycleConfirmButtons
          kind={kind}
          busy={busy}
          confirmDisabled={confirmDisabled}
          confirmLabel={copy.confirmLabel}
          busyLabel={copy.busyLabel}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </DialogFooter>
    </DialogContent>
  )
}

export function LifecycleConfirmDialog({
  kind,
  statusAtual,
  open,
  busy,
  erro,
  onOpenChange,
  onConfirm,
}: LifecycleConfirmDialogProps) {
  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && busy) return
    onOpenChange(nextOpen)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {open ? (
        <LifecycleConfirmSession
          key={`${kind}-${statusAtual}`}
          kind={kind}
          statusAtual={statusAtual}
          busy={busy}
          erro={erro}
          onCancel={() => handleOpenChange(false)}
          onConfirm={onConfirm}
        />
      ) : null}
    </Dialog>
  )
}
