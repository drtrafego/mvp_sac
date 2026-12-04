export const dynamic = 'force-dynamic'

import { PageHeader } from '@/components/ui/page-header'
import { ForbiddenError, requireCompanyRole } from '@/lib/auth'
import { backfillCheckoutProductsFromLeads, listCheckoutProducts } from '@/lib/checkout-products'

const PLATFORM_LABEL: Record<string, string> = {
  hotmart: 'Hotmart',
  kiwify: 'Kiwify',
  greenn: 'Greenn',
  zouti: 'Zouti',
}

function formatDate(iso: string | null): string {
  if (!iso) return '-'
  return new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' })
}

export default async function ProdutosAutomacoesPage() {
  let company
  try {
    ;({ company } = await requireCompanyRole('admin'))
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return (
        <div className="p-6">
          <PageHeader title="Produtos e variáveis" description="Apenas administradores da empresa veem esta página." />
        </div>
      )
    }
    throw error
  }

  await backfillCheckoutProductsFromLeads(company.id).catch(error => {
    console.error('automacoes/produtos backfill', error instanceof Error ? error.message : 'erro')
  })
  const products = await listCheckoutProducts(company.id)

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="Produtos e variáveis"
        description="Os produtos aparecem aqui sozinhos, na primeira vez que a plataforma de vendas manda um evento deles."
      />
      {products.length === 0 ? (
        <div className="rounded-lg border border-border p-6 text-sm text-muted-foreground">
          Nenhum produto ainda. Assim que a Hotmart, a Kiwify, a Greenn ou a Zouti enviar um evento de compra, o produto aparece nesta lista.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-3">Plataforma</th>
                <th className="px-4 py-3">Produto</th>
                <th className="px-4 py-3">Código</th>
                <th className="px-4 py-3">Eventos em 30 dias</th>
                <th className="px-4 py-3">Último evento</th>
              </tr>
            </thead>
            <tbody>
              {products.map(product => (
                <tr key={product.id} className="border-t border-border">
                  <td className="px-4 py-3">{PLATFORM_LABEL[product.platform] ?? product.platform}</td>
                  <td className="px-4 py-3 font-medium">{product.name ?? 'Sem nome'}</td>
                  <td className="px-4 py-3 font-mono text-xs">{product.externalId}</td>
                  <td className="px-4 py-3">{product.events30d}</td>
                  <td className="px-4 py-3">{formatDate(product.lastSeenAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
