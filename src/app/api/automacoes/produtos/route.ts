import { NextResponse } from 'next/server'
import { AuthError, ForbiddenError, forbiddenResponse, requireCompanyRole } from '@/lib/auth'
import { db } from '@/lib/db'
import { sacAuditEvents } from '@/lib/db/schema'
import {
  CHECKOUT_PLATFORMS,
  backfillCheckoutProductsFromLeads,
  listCheckoutProducts,
  normalizeProductKey,
  normalizeProductName,
  registerManualCheckoutProduct,
  type CheckoutPlatform,
} from '@/lib/checkout-products'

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

// Cadastro de produto à mão (antes da primeira venda). Corpo: { plataforma, codigo, nome }.
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const raw: unknown = await request.json().catch(() => null)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return NextResponse.json({ error: 'Envie os dados do produto.' }, { status: 400 })
    }
    const body = raw as Record<string, unknown>

    const plataforma = body.plataforma
    if (typeof plataforma !== 'string' || !(CHECKOUT_PLATFORMS as readonly string[]).includes(plataforma)) {
      return NextResponse.json({ error: 'Escolha a plataforma do produto.' }, { status: 400 })
    }
    const nome = normalizeProductName(body.nome)
    if (!nome) {
      return NextResponse.json({ error: 'Digite o nome do produto.' }, { status: 400 })
    }
    const codigo = normalizeProductKey(body.codigo)
    if (!codigo) {
      return NextResponse.json({ error: 'Digite o código do produto na plataforma (até 200 caracteres).' }, { status: 400 })
    }

    const result = await registerManualCheckoutProduct({
      companyId: company.id,
      platform: plataforma as CheckoutPlatform,
      externalId: codigo,
      name: nome,
    })
    if (result.status === 'exists') {
      return NextResponse.json({ error: 'Esse código já está na lista de produtos desta plataforma.' }, { status: 409 })
    }
    if (result.status === 'limit') {
      return NextResponse.json({ error: 'A lista chegou ao limite de 500 produtos.' }, { status: 422 })
    }
    await db
      .insert(sacAuditEvents)
      .values({
        companyId: company.id,
        leadId: null,
        type: 'checkout_product_registered',
        actorType: 'human',
        actorId: user.id,
        actorName: user.displayName?.trim() || user.primaryEmail?.trim() || null,
        referenceType: 'checkout_product',
        referenceId: String(result.product.id),
        payload: { plataforma, codigo },
      })
      .catch(error => {
        console.error('automacoes/produtos POST auditoria', error instanceof Error ? error.message : 'erro')
      })
    return NextResponse.json({ product: result.product }, { status: 201 })
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: 'Não autenticado.' }, { status: 401 })
    if (error instanceof ForbiddenError) return forbiddenResponse('Apenas administradores da empresa cadastram produtos.')
    console.error('automacoes/produtos POST', error instanceof Error ? error.message : 'erro')
    return NextResponse.json({ error: 'Não foi possível cadastrar o produto.' }, { status: 500 })
  }
}
