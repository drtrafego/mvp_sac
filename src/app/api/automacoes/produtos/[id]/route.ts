import type { NextResponse } from 'next/server'
import { and, eq, sql } from 'drizzle-orm'
import { requireCompanyRole } from '@/lib/auth'
import { realLastSeenAt, type CheckoutProductRow } from '@/lib/checkout-products'
import { db } from '@/lib/db'
import { checkoutProducts, sacAuditEvents } from '@/lib/db/schema'
import {
  AutomationError,
  automationErrorResponse,
  jsonNoStore,
  readJson,
} from '@/lib/automations/http'
import { AutomationIdParamSchema, ProductVariablesSchema } from '@/lib/automations/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ id: string }>
}

function parseProductIdParam(rawId: string): number {
  if (!/^\d+$/.test(rawId)) {
    throw new AutomationError('NAO_ENCONTRADO', 404, 'Produto não encontrado.')
  }
  const parsed = AutomationIdParamSchema.safeParse(rawId)
  if (!parsed.success) {
    throw new AutomationError('NAO_ENCONTRADO', 404, 'Produto não encontrado.')
  }
  return parsed.data
}

export async function PATCH(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const { id } = await context.params
    const productId = parseProductIdParam(id)
    const body = await readJson(request, ProductVariablesSchema)

    const [updated] = await db
      .update(checkoutProducts)
      .set({ variables: body.variaveis })
      .where(and(eq(checkoutProducts.id, productId), eq(checkoutProducts.companyId, company.id)))
      .returning({
        id: checkoutProducts.id,
        platform: checkoutProducts.platform,
        externalId: checkoutProducts.externalId,
        name: checkoutProducts.name,
        variables: checkoutProducts.variables,
        lastSeenAt: checkoutProducts.lastSeenAt,
      })

    if (!updated) {
      throw new AutomationError('NAO_ENCONTRADO', 404, 'Produto não encontrado.')
    }

    const eventsResult = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n
      FROM recovery_leads
      WHERE company_id = ${company.id}
        AND platform = ${updated.platform}
        AND product_id = ${updated.externalId}
        AND created_at >= now() - interval '30 days'
    `)

    const produto: CheckoutProductRow = {
      id: updated.id,
      platform: updated.platform,
      externalId: updated.externalId,
      name: updated.name,
      variables: updated.variables ?? {},
      lastSeenAt: realLastSeenAt(updated.lastSeenAt),
      events30d: Number(eventsResult.rows[0]?.n ?? 0),
    }

    const chaves = Object.keys(body.variaveis).sort()
    await db.insert(sacAuditEvents).values({
      companyId: company.id,
      leadId: null,
      type: 'checkout_product_variables_updated',
      actorType: 'human',
      actorId: user.id,
      actorName: user.displayName?.trim() || user.primaryEmail?.trim() || null,
      referenceType: 'checkout_product',
      referenceId: String(updated.id),
      payload: { chaves },
    })

    return jsonNoStore({ produto }, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/produtos/[id] PATCH')
  }
}

// Remove um produto cadastrado à mão por engano. Só vale para produto que nunca teve evento real
// (data zero) e que nenhuma automação usa; produto com venda ou em uso fica, para não quebrar nada.
export async function DELETE(_request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const { id } = await context.params
    const productId = parseProductIdParam(id)

    const [found] = await db
      .select({
        id: checkoutProducts.id,
        platform: checkoutProducts.platform,
        externalId: checkoutProducts.externalId,
        lastSeenAt: checkoutProducts.lastSeenAt,
      })
      .from(checkoutProducts)
      .where(and(eq(checkoutProducts.id, productId), eq(checkoutProducts.companyId, company.id)))
      .limit(1)
    if (!found) {
      throw new AutomationError('NAO_ENCONTRADO', 404, 'Produto não encontrado.')
    }
    if (realLastSeenAt(found.lastSeenAt) !== null) {
      throw new AutomationError(
        'PRODUTO_COM_EVENTO',
        409,
        'Este produto já recebeu eventos de venda e não pode ser removido.',
      )
    }

    // Uma instrução só: apaga apenas se nenhuma automação da empresa usa o produto.
    const removed = await db.execute<{ id: number }>(sql`
      DELETE FROM checkout_products p
      WHERE p.id = ${productId}
        AND p.company_id = ${company.id}
        AND p.last_seen_at < '2000-01-01'::timestamp
        AND NOT EXISTS (
          SELECT 1 FROM automation_rules r
          WHERE r.company_id = ${company.id}
            AND r.product_ids @> ${JSON.stringify([productId])}::jsonb
        )
      RETURNING p.id
    `)
    if (removed.rows.length === 0) {
      // Outro pedido (duplo clique, duas abas) pode ter apagado o produto agora há pouco.
      const [still] = await db
        .select({ id: checkoutProducts.id })
        .from(checkoutProducts)
        .where(and(eq(checkoutProducts.id, productId), eq(checkoutProducts.companyId, company.id)))
        .limit(1)
      if (!still) throw new AutomationError('NAO_ENCONTRADO', 404, 'Produto não encontrado.')
      throw new AutomationError(
        'PRODUTO_EM_USO',
        409,
        'Uma automação usa este produto (inclusive uma arquivada), então ele fica na lista.',
      )
    }

    await db.insert(sacAuditEvents).values({
      companyId: company.id,
      leadId: null,
      type: 'checkout_product_removed',
      actorType: 'human',
      actorId: user.id,
      actorName: user.displayName?.trim() || user.primaryEmail?.trim() || null,
      referenceType: 'checkout_product',
      referenceId: String(productId),
      payload: { plataforma: found.platform },
    })

    return jsonNoStore({ ok: true }, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/produtos/[id] DELETE')
  }
}
