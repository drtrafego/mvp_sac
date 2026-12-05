import type { NextResponse } from 'next/server'
import { and, eq, sql } from 'drizzle-orm'
import { requireCompanyRole } from '@/lib/auth'
import type { CheckoutProductRow } from '@/lib/checkout-products'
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
      lastSeenAt: updated.lastSeenAt ? new Date(updated.lastSeenAt).toISOString() : null,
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
