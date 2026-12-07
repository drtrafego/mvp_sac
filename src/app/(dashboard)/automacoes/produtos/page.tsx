import Link from 'next/link'
import { redirect } from 'next/navigation'
import { ArrowLeft, Package, ShieldAlert } from 'lucide-react'
import { AuthError, ForbiddenError, requireCompanyRole } from '@/lib/auth'
import { backfillCheckoutProductsFromLeads, listCheckoutProducts } from '@/lib/checkout-products'
import { ProductTable } from '@/components/automations/product-table'
import { PageHeader } from '@/components/ui/page-header'

export const dynamic = 'force-dynamic'

export default async function ProdutosAutomacoesPage() {
  let company
  try {
    ;({ company } = await requireCompanyRole('admin'))
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return (
        <div className="space-y-6 p-6">
          <PageHeader
            eyebrow="Automações"
            title="Produtos e variáveis"
            description="Apenas administradores da empresa configuram automações."
            icon={<Package size={18} />}
          />
          <section className="rounded-2xl border border-line-subtle bg-surface-raised p-6 flex items-start gap-3">
            <ShieldAlert size={20} className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <h2 className="text-h3 text-fg font-semibold">Permissão necessária</h2>
              <p className="text-body text-fg-muted">
                Apenas administradores da empresa configuram automações e variáveis de produto.
              </p>
            </div>
          </section>
        </div>
      )
    }

    if (error instanceof AuthError) {
      redirect('/handler/sign-in')
    }

    throw error
  }

  await backfillCheckoutProductsFromLeads(company.id).catch(error => {
    console.error('automacoes/produtos backfill', error instanceof Error ? error.message : 'erro')
  })
  const products = await listCheckoutProducts(company.id)

  return (
    <div className="space-y-6 p-6">
      <div>
        <Link
          href="/automacoes"
          className="focus-ring inline-flex items-center gap-1.5 text-micro font-medium text-fg-muted hover:text-fg rounded-md py-1"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Voltar para Automações de venda</span>
        </Link>
      </div>

      <PageHeader
        eyebrow="Automações"
        title="Produtos e variáveis"
        description="Os produtos aparecem aqui sozinhos na primeira vez que a plataforma de vendas manda um evento, ou você cadastra o seu antes da primeira venda. Cadastre variáveis por produto (como link do grupo) para preencher automaticamente nas mensagens."
        icon={<Package size={18} />}
      />

      <ProductTable initialProducts={products} />
    </div>
  )
}
