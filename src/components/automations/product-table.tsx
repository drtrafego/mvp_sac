'use client'

import { useRef, useState } from 'react'
import { Plus, SlidersHorizontal, Trash2 } from 'lucide-react'
import { getPlatformLabel } from '@/lib/automations/catalog'
import { Button } from '@/components/ui/button'
import { ProductRegisterDialog } from './product-register-dialog'
import { ProductRemoveDialog } from './product-remove-dialog'
import { ProductVariablesDialog } from './product-variables-dialog'
import type { ClientCheckoutProduct } from './types'

function formatDateBr(iso: string | null): string {
  if (!iso) return 'Ainda sem evento'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'short',
  })
}

export interface ProductTableProps {
  initialProducts: ClientCheckoutProduct[]
}

export function ProductTable({ initialProducts }: ProductTableProps) {
  const [products, setProducts] = useState<ClientCheckoutProduct[]>(initialProducts)
  const [editingProductId, setEditingProductId] = useState<number | null>(null)
  const [liveMessage, setLiveMessage] = useState('')
  const [registerOpen, setRegisterOpen] = useState(false)
  const [removingProduct, setRemovingProduct] = useState<ClientCheckoutProduct | null>(null)
  const triggerRefs = useRef<Map<number, HTMLElement | null>>(new Map())

  const editingProduct =
    editingProductId !== null
      ? products.find(product => product.id === editingProductId) ?? null
      : null

  function handleOpenChange(open: boolean) {
    if (!open) {
      const idToRestore = editingProductId
      setEditingProductId(null)
      if (idToRestore !== null) {
        requestAnimationFrame(() => {
          triggerRefs.current.get(idToRestore)?.focus()
        })
      }
    }
  }

  function handleSaved(updated: ClientCheckoutProduct) {
    setProducts(current =>
      current.map(product => (product.id === updated.id ? updated : product)),
    )
    const count = Object.keys(updated.variables ?? {}).length
    const productLabel = updated.name || updated.externalId
    setLiveMessage(
      count === 0
        ? `Variáveis de ${productLabel} limpas com sucesso.`
        : count === 1
          ? `1 variável salva para ${productLabel}.`
          : `${count} variáveis salvas para ${productLabel}.`,
    )
  }

  function handleCreated(created: ClientCheckoutProduct) {
    setProducts(current => [created, ...current])
    setLiveMessage(`Produto ${created.name || created.externalId} cadastrado.`)
  }

  function handleRemoved(removed: ClientCheckoutProduct) {
    setProducts(current => current.filter(product => product.id !== removed.id))
    setLiveMessage(`Produto ${removed.name || removed.externalId} removido.`)
  }

  const registerButton = (
    <Button
      type="button"
      onClick={() => setRegisterOpen(true)}
      className="focus-ring h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
    >
      <Plus size={15} aria-hidden="true" />
      <span>Cadastrar produto</span>
    </Button>
  )

  return (
    <>
      <div role="status" aria-live="polite" className="sr-only">
        {liveMessage}
      </div>

      {products.length === 0 ? (
        <div className="rounded-2xl border border-line-subtle bg-surface-raised p-6 space-y-4">
          <p className="text-body text-fg-muted">
            Nenhum produto ainda. Assim que uma plataforma de pagamento ou a sua API enviar um evento de
            compra, o produto aparece nesta lista automaticamente. Se você ainda não vendeu, pode
            cadastrar o produto agora.
          </p>
          <div>{registerButton}</div>
        </div>
      ) : (
        <>
          <div className="flex justify-end">{registerButton}</div>

          <div className="overflow-x-auto rounded-2xl border border-line-subtle bg-surface-raised">
            <table className="w-full text-sm">
              <thead className="bg-surface-inset/70 text-left text-label uppercase text-fg-subtle">
                <tr>
                  <th scope="col" className="px-4 py-3">
                    Plataforma
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Produto
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Código
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Variáveis
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Eventos em 30 dias
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Último evento
                  </th>
                  <th scope="col" className="px-4 py-3 text-right">
                    Ações
                  </th>
                </tr>
              </thead>
              <tbody>
                {products.map(product => {
                  const varKeys = Object.keys(product.variables ?? {}).sort()
                  const productName = product.name ?? 'Sem nome'

                  return (
                    <tr
                      key={product.id}
                      className="border-t border-line-subtle hover:bg-surface-inset/40 transition-colors"
                    >
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className="inline-flex items-center rounded-full border border-violet-500/20 bg-violet-500/10 px-2.5 py-0.5 text-[10px] font-bold uppercase text-violet-700 dark:text-violet-300">
                          {getPlatformLabel(product.platform)}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-medium text-fg">{productName}</td>
                      <td className="px-4 py-3 font-mono text-xs text-fg-muted">
                        {product.externalId}
                      </td>
                      <td className="px-4 py-3">
                        {varKeys.length === 0 ? (
                          <span className="text-micro text-fg-subtle">Nenhuma</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            {varKeys.slice(0, 3).map(key => (
                              <code
                                key={key}
                                className="rounded-md border border-line-subtle bg-surface-inset px-1.5 py-0.5 font-mono text-[11px] text-fg-muted"
                              >
                                {`{produto.${key}}`}
                              </code>
                            ))}
                            {varKeys.length > 3 ? (
                              <span className="text-[11px] text-fg-subtle self-center">
                                +{varKeys.length - 3}
                              </span>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-fg-muted num">{product.events30d}</td>
                      <td className="px-4 py-3 text-fg-muted whitespace-nowrap">
                        {formatDateBr(product.lastSeenAt)}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap space-x-2">
                        {product.lastSeenAt === null ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setRemovingProduct(product)}
                            aria-label={`Remover ${productName}`}
                            className="focus-ring h-11 md:h-8 cursor-pointer"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                            <span>Remover</span>
                          </Button>
                        ) : null}
                        <Button
                          ref={el => {
                            if (el) triggerRefs.current.set(product.id, el)
                            else triggerRefs.current.delete(product.id)
                          }}
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setEditingProductId(product.id)}
                          aria-label={`Editar variáveis de ${productName}`}
                          className="focus-ring h-11 md:h-8 cursor-pointer"
                        >
                          <SlidersHorizontal size={13} aria-hidden="true" />
                          <span>
                            {varKeys.length > 0 ? `Variáveis (${varKeys.length})` : 'Variáveis'}
                          </span>
                        </Button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

        </>
      )}

      <ProductRegisterDialog open={registerOpen} onOpenChange={setRegisterOpen} onCreated={handleCreated} />

      <ProductRemoveDialog
        product={removingProduct}
        onOpenChange={open => {
          if (!open) setRemovingProduct(null)
        }}
        onRemoved={handleRemoved}
      />

      <ProductVariablesDialog
        product={editingProduct}
        open={editingProduct !== null}
        onOpenChange={handleOpenChange}
        onSaved={handleSaved}
      />
    </>
  )
}
