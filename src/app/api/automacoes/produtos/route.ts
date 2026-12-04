import { NextResponse } from 'next/server'
import { AuthError, ForbiddenError, forbiddenResponse, requireCompanyRole } from '@/lib/auth'
import { backfillCheckoutProductsFromLeads, listCheckoutProducts } from '@/lib/checkout-products'

export const dynamic = 'force-dynamic'

// Produtos de checkout (Hotmart, Kiwify, Greenn, Zouti) da PRÓPRIA empresa, só
// leitura. A lista se completa sozinha a cada evento recebido.
export async function GET(): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    // A carga a partir dos leads é complementar: se falhar, a lista salva ainda é mostrada.
    await backfillCheckoutProductsFromLeads(company.id).catch(error => {
      console.error('automacoes/produtos backfill', error instanceof Error ? error.message : 'erro')
    })
    return NextResponse.json({ products: await listCheckoutProducts(company.id) })
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
    if (error instanceof ForbiddenError) return forbiddenResponse('Apenas administradores da empresa veem os produtos.')
    console.error('automacoes/produtos GET', error instanceof Error ? error.message : 'erro')
    return NextResponse.json({ error: 'Não foi possível carregar os produtos.' }, { status: 500 })
  }
}
