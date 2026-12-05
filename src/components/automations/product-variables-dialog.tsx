'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { AlertCircle, Check, Copy, Loader2, Plus, Trash2 } from 'lucide-react'
import {
  PRODUCT_VARIABLE_KEY_REGEX,
  getPlatformLabel,
} from '@/lib/automations/catalog'
import { ProductVariablesSchema } from '@/lib/automations/schemas'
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
import type { ApiErrorPayload, ClientCheckoutProduct } from './types'

const MAX_PRODUCT_VARIABLES = 20
const MAX_VALUE_LENGTH = 1000

interface VariableRowDraft {
  id: string
  key: string
  value: string
}

interface RowError {
  key?: string
  value?: string
}

function buildInitialRows(product: ClientCheckoutProduct): VariableRowDraft[] {
  const entries = Object.entries(product.variables ?? {})
  return entries.map(([key, value], index) => ({
    id: `init-${index}-${key}`,
    key,
    value,
  }))
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Segue para fallback com elemento temporário
  }

  try {
    if (typeof document === 'undefined') return false
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const copied = document.execCommand('copy')
    document.body.removeChild(textarea)
    return copied
  } catch {
    return false
  }
}

interface ProductVariablesFormProps {
  product: ClientCheckoutProduct
  onCancel: () => void
  onSaved: (updated: ClientCheckoutProduct) => void
}

function ProductVariablesFormContent({
  product,
  onCancel,
  onSaved,
}: ProductVariablesFormProps) {
  const formIdPrefix = useId()
  const rowCounterRef = useRef(0)
  const keyInputRefs = useRef<Map<string, HTMLInputElement | null>>(new Map())
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [rows, setRows] = useState<VariableRowDraft[]>(() => buildInitialRows(product))
  const [rowErrors, setRowErrors] = useState<Record<string, RowError>>({})
  const [serverError, setServerError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [copiedRowId, setCopiedRowId] = useState<string | null>(null)
  const [liveStatus, setLiveStatus] = useState('')

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  function handleAddRow() {
    if (rows.length >= MAX_PRODUCT_VARIABLES || saving) return
    rowCounterRef.current += 1
    const nextId = `row-${rowCounterRef.current}`
    setRows(current => [...current, { id: nextId, key: '', value: '' }])
    setServerError(null)
    requestAnimationFrame(() => {
      keyInputRefs.current.get(nextId)?.focus()
    })
  }

  function handleRemoveRow(rowId: string) {
    if (saving) return
    setRows(current => current.filter(row => row.id !== rowId))
    setRowErrors(current => {
      if (!current[rowId]) return current
      const next = { ...current }
      delete next[rowId]
      return next
    })
    setServerError(null)
  }

  function handleChangeRow(rowId: string, field: 'key' | 'value', nextValue: string) {
    setRows(current =>
      current.map(row => (row.id === rowId ? { ...row, [field]: nextValue } : row)),
    )
    setRowErrors(current => {
      const existing = current[rowId]
      if (!existing || !existing[field]) return current
      const nextRowErr: RowError = { ...existing }
      delete nextRowErr[field]
      const next = { ...current }
      if (!nextRowErr.key && !nextRowErr.value) delete next[rowId]
      else next[rowId] = nextRowErr
      return next
    })
    setServerError(null)
  }

  async function handleCopyToken(rowId: string, token: string) {
    const ok = await copyTextToClipboard(token)
    if (!ok) {
      setLiveStatus(`Não foi possível copiar automaticamente. Copie o token ${token}.`)
      return
    }
    setCopiedRowId(rowId)
    setLiveStatus(`Token ${token} copiado.`)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      setCopiedRowId(current => (current === rowId ? null : current))
    }, 1800)
  }

  function validateRows(): {
    valid: boolean
    errors: Record<string, RowError>
    variaveis: Record<string, string>
  } {
    const errors: Record<string, RowError> = {}
    const variaveis: Record<string, string> = {}
    const seenKeys = new Map<string, string>()

    for (const row of rows) {
      const key = row.key.trim()
      const value = row.value.trim()
      const currentError: RowError = {}

      if (!key) {
        currentError.key = 'Informe o nome da variável.'
      } else if (!PRODUCT_VARIABLE_KEY_REGEX.test(key)) {
        currentError.key =
          'Comece com letra minúscula e use só letras minúsculas, números e _ (até 40 caracteres).'
      } else if (seenKeys.has(key)) {
        currentError.key = `A variável "${key}" está repetida.`
      }

      if (!value) {
        currentError.value = 'Informe o valor da variável.'
      } else if (value.length > MAX_VALUE_LENGTH) {
        currentError.value = `O valor pode ter no máximo ${MAX_VALUE_LENGTH} caracteres.`
      }

      if (currentError.key || currentError.value) {
        errors[row.id] = currentError
      } else {
        seenKeys.set(key, row.id)
        variaveis[key] = value
      }
    }

    return {
      valid: Object.keys(errors).length === 0,
      errors,
      variaveis,
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return

    const { valid, errors, variaveis } = validateRows()
    if (!valid) {
      setRowErrors(errors)
      setServerError('Corrija os campos destacados antes de salvar.')
      return
    }

    const parsed = ProductVariablesSchema.safeParse({ variaveis })
    if (!parsed.success) {
      setServerError(
        parsed.error.issues[0]?.message || 'Dados inválidos. Revise as variáveis informadas.',
      )
      return
    }

    setSaving(true)
    setServerError(null)

    try {
      const response = await fetch(`/api/automacoes/produtos/${product.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed.data),
      })

      const payload = (await response.json().catch(() => ({}))) as {
        produto?: ClientCheckoutProduct
      } & ApiErrorPayload

      if (!response.ok || !payload.produto) {
        setServerError(payload.error || 'Não foi possível salvar as variáveis. Tente de novo.')
        setSaving(false)
        return
      }

      onSaved(payload.produto)
    } catch {
      setServerError('Erro de conexão ao salvar as variáveis. Tente de novo.')
      setSaving(false)
    }
  }

  const productTitle = product.name || product.externalId

  return (
    <DialogContent className="sm:max-w-2xl">
      <div role="status" aria-live="polite" className="sr-only">
        {liveStatus}
      </div>

      <DialogHeader>
        <DialogTitle>Variáveis do produto</DialogTitle>
        <DialogDescription>
          <span className="font-medium text-fg">{productTitle}</span> ·{' '}
          {getPlatformLabel(product.platform)} (código{' '}
          <span className="font-mono text-xs">{product.externalId}</span>). Use essas variáveis nas
          automações para preencher links de grupo, área de membros ou nome da turma.
        </DialogDescription>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        {serverError ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-800 dark:text-rose-200"
          >
            <AlertCircle size={15} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
            <span>{serverError}</span>
          </div>
        ) : null}

        {rows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line-subtle bg-surface-inset/50 p-5 text-center space-y-2">
            <p className="text-body text-fg-muted">
              Nenhuma variável cadastrada para este produto.
            </p>
            <p className="text-micro text-fg-subtle">
              Exemplo: nome <code className="font-mono text-fg-muted">link_grupo</code> e valor{' '}
              <code className="font-mono text-fg-muted">https://chat.whatsapp.com/...</code> para
              usar <code className="font-mono text-cyan-700 dark:text-cyan-300">{'{produto.link_grupo}'}</code> nas
              mensagens.
            </p>
          </div>
        ) : (
          <div className="space-y-3 max-h-[46vh] overflow-y-auto scroll-thin pr-1">
            {rows.map((row, index) => {
              const keyInputId = `${formIdPrefix}-${row.id}-key`
              const keyHintId = `${keyInputId}-hint`
              const keyErrId = `${keyInputId}-err`
              const valInputId = `${formIdPrefix}-${row.id}-val`
              const valErrId = `${valInputId}-err`
              const err = rowErrors[row.id]
              const trimmedKey = row.key.trim()
              const tokenValid = PRODUCT_VARIABLE_KEY_REGEX.test(trimmedKey)
              const token = tokenValid ? `{produto.${trimmedKey}}` : null
              const isCopied = copiedRowId === row.id

              return (
                <div
                  key={row.id}
                  className="rounded-xl border border-line-subtle bg-surface-panel p-3.5 space-y-3"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] gap-3 items-start">
                    <div className="space-y-1">
                      <Label htmlFor={keyInputId}>Nome da variável</Label>
                      <Input
                        ref={el => {
                          if (el) keyInputRefs.current.set(row.id, el)
                          else keyInputRefs.current.delete(row.id)
                        }}
                        id={keyInputId}
                        value={row.key}
                        disabled={saving}
                        maxLength={40}
                        placeholder="link_grupo"
                        onChange={e => handleChangeRow(row.id, 'key', e.target.value)}
                        aria-invalid={Boolean(err?.key)}
                        aria-describedby={err?.key ? `${keyErrId} ${keyHintId}` : keyHintId}
                        className="bg-surface-inset border-line-subtle font-mono text-sm h-11 md:h-9"
                      />
                      <p id={keyHintId} className="text-[11px] text-fg-subtle">
                        só letras minúsculas, números e _
                      </p>
                      {err?.key ? (
                        <p id={keyErrId} role="alert" className="text-[11px] text-rose-600 dark:text-rose-400">
                          {err.key}
                        </p>
                      ) : null}
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={valInputId}>Valor</Label>
                      <Input
                        id={valInputId}
                        value={row.value}
                        disabled={saving}
                        maxLength={MAX_VALUE_LENGTH}
                        placeholder="https://chat.whatsapp.com/..."
                        onChange={e => handleChangeRow(row.id, 'value', e.target.value)}
                        aria-invalid={Boolean(err?.value)}
                        aria-describedby={err?.value ? valErrId : undefined}
                        className="bg-surface-inset border-line-subtle h-11 md:h-9"
                      />
                      {err?.value ? (
                        <p id={valErrId} role="alert" className="text-[11px] text-rose-600 dark:text-rose-400">
                          {err.value}
                        </p>
                      ) : null}
                    </div>

                    <div className="sm:pt-5 flex justify-end">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        disabled={saving}
                        onClick={() => handleRemoveRow(row.id)}
                        aria-label={`Remover variável ${trimmedKey || index + 1}`}
                        className="text-fg-subtle hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                      >
                        <Trash2 size={16} aria-hidden="true" />
                      </Button>
                    </div>
                  </div>

                  {/* Token resultante + botão copiar */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line-subtle/70">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-[11px] text-fg-subtle shrink-0">Token para usar:</span>
                      {token ? (
                        <code className="rounded-md border border-violet-500/25 bg-violet-500/10 px-2 py-0.5 font-mono text-xs text-violet-800 dark:text-violet-200 truncate">
                          {token}
                        </code>
                      ) : (
                        <span className="text-[11px] text-fg-subtle italic">
                          digite um nome válido para ver o token
                        </span>
                      )}
                    </div>

                    {token ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={saving}
                        onClick={() => void handleCopyToken(row.id, token)}
                        aria-label={`Copiar ${token}`}
                        className="h-9 md:h-7 px-2.5 text-micro cursor-pointer"
                      >
                        {isCopied ? (
                          <>
                            <Check size={12} className="text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                            <span>Copiado</span>
                          </>
                        ) : (
                          <>
                            <Copy size={12} aria-hidden="true" />
                            <span>Copiar</span>
                          </>
                        )}
                      </Button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={saving || rows.length >= MAX_PRODUCT_VARIABLES}
            onClick={handleAddRow}
            className="focus-ring h-11 md:h-9 cursor-pointer"
          >
            <Plus size={14} aria-hidden="true" />
            <span>Adicionar variável</span>
          </Button>
          <span className="text-[11px] text-fg-subtle num">
            {rows.length} / {MAX_PRODUCT_VARIABLES} variáveis
          </span>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={onCancel}
            className="h-11 md:h-9 cursor-pointer"
          >
            Cancelar
          </Button>
          <Button
            type="submit"
            disabled={saving}
            className="h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
          >
            {saving ? (
              <>
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                <span>Salvando...</span>
              </>
            ) : (
              <span>Salvar variáveis</span>
            )}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  )
}

export interface ProductVariablesDialogProps {
  product: ClientCheckoutProduct | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved: (updated: ClientCheckoutProduct) => void
}

export function ProductVariablesDialog({
  product,
  open,
  onOpenChange,
  onSaved,
}: ProductVariablesDialogProps) {
  return (
    <Dialog open={open && product !== null} onOpenChange={onOpenChange}>
      {product ? (
        <ProductVariablesFormContent
          key={`${product.id}-${open ? 'open' : 'closed'}`}
          product={product}
          onCancel={() => onOpenChange(false)}
          onSaved={updated => {
            onSaved(updated)
            onOpenChange(false)
          }}
        />
      ) : null}
    </Dialog>
  )
}
