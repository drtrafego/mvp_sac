import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { checkoutProducts } from '@/lib/db/schema'

export const CHECKOUT_PLATFORMS = ['hotmart', 'kiwify', 'greenn', 'zouti', 'api_propria'] as const
export type CheckoutPlatform = (typeof CHECKOUT_PLATFORMS)[number]

export function normalizeProductKey(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).trim()
  return text && text.length <= 200 ? text : null
}

export function normalizeProductName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.replace(/\s+/g, ' ').trim().slice(0, 300)
  return text || null
}

// Registra (ou atualiza) um produto visto em um evento de checkout. É melhor
// esforço: falha de catálogo nunca pode derrubar o webhook de compra.
export async function recordCheckoutProduct(input: {
  companyId: number
  platform: CheckoutPlatform
  externalId: unknown
  name: unknown
}): Promise<void> {
  const externalId = normalizeProductKey(input.externalId)
  if (!externalId) return
  const name = normalizeProductName(input.name)
  try {
    await db
      .insert(checkoutProducts)
      .values({ companyId: input.companyId, platform: input.platform, externalId, name })
      .onConflictDoUpdate({
        target: [checkoutProducts.companyId, checkoutProducts.platform, checkoutProducts.externalId],
        set: {
          lastSeenAt: new Date(),
          ...(name ? { name } : {}),
        },
      })
  } catch (error) {
    console.error('checkout-products: falha ao registrar produto', error instanceof Error ? error.message : 'erro')
  }
}

// Carga inicial e atualização a partir dos leads que a empresa já recebeu (Kiwify, Greenn
// e Zouti ainda não gravam o catálogo direto). Idempotente; nunca sobrescreve nome já
// definido nem as variáveis do produto, só avança o último evento visto.
export async function backfillCheckoutProductsFromLeads(companyId: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO checkout_products (company_id, platform, external_id, name, first_seen_at, last_seen_at)
    SELECT company_id, platform, product_id, max(product_name),
      COALESCE(min(created_at), now()), COALESCE(max(created_at), now())
    FROM recovery_leads
    WHERE company_id = ${companyId}
      AND platform IN ('hotmart', 'kiwify', 'greenn', 'zouti', 'api_propria')
      AND product_id IS NOT NULL AND product_id <> '' AND length(product_id) <= 200
    GROUP BY company_id, platform, product_id
    ON CONFLICT (company_id, platform, external_id) DO UPDATE SET
      last_seen_at = GREATEST(checkout_products.last_seen_at, EXCLUDED.last_seen_at),
      name = COALESCE(checkout_products.name, EXCLUDED.name)
    WHERE checkout_products.last_seen_at < EXCLUDED.last_seen_at
      OR (checkout_products.name IS NULL AND EXCLUDED.name IS NOT NULL)
  `)
}

// Produto cadastrado à mão ainda não teve nenhum evento: guardamos a data "zero" em last_seen_at e ela
// aparece como "sem evento" (null). O primeiro evento real (ou a carga a partir dos leads) a substitui sozinho.
const MANUAL_PRODUCT_NEVER_SEEN = new Date(0)
const FIRST_REAL_EVENT_YEAR_START = Date.UTC(2000, 0, 1)
export const MAX_CHECKOUT_PRODUCTS = 500

export function realLastSeenAt(value: Date | string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime()) || date.getTime() < FIRST_REAL_EVENT_YEAR_START) return null
  return date.toISOString()
}

export type CheckoutProductRow = {
  id: number
  platform: string
  externalId: string
  name: string | null
  variables: Record<string, string>
  lastSeenAt: string | null
  events30d: number
}

export async function listCheckoutProducts(companyId: number): Promise<CheckoutProductRow[]> {
  const result = await db.execute<{
    id: number
    platform: string
    external_id: string
    name: string | null
    variables: Record<string, string> | null
    last_seen_at: Date | string | null
    events_30d: number
  }>(sql`
    SELECT p.id, p.platform, p.external_id, p.name, p.variables, p.last_seen_at,
      COALESCE(e.n, 0)::int AS events_30d
    FROM checkout_products p
    LEFT JOIN (
      SELECT platform, product_id, count(*) AS n
      FROM recovery_leads
      WHERE company_id = ${companyId} AND created_at >= now() - interval '30 days'
      GROUP BY platform, product_id
    ) e ON e.platform = p.platform AND e.product_id = p.external_id
    WHERE p.company_id = ${companyId}
    ORDER BY GREATEST(p.last_seen_at, p.first_seen_at) DESC, p.id DESC
    LIMIT 500
  `)
  return result.rows.map(row => ({
    id: row.id,
    platform: row.platform,
    externalId: row.external_id,
    name: row.name,
    variables: row.variables ?? {},
    lastSeenAt: realLastSeenAt(row.last_seen_at),
    events30d: row.events_30d,
  }))
}

export type ManualProductResult =
  | { status: 'created'; product: CheckoutProductRow }
  | { status: 'exists' }
  | { status: 'limit' }

// Cadastro à mão: serve para a pessoa escolher o produto numa automação antes da primeira venda.
// O código precisa ser o mesmo que a plataforma manda nos eventos; é por ele que a venda reconhece o produto.
export async function registerManualCheckoutProduct(input: {
  companyId: number
  platform: CheckoutPlatform
  externalId: string
  name: string
}): Promise<ManualProductResult> {
  const counted = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM checkout_products WHERE company_id = ${input.companyId}
  `)
  if ((counted.rows[0]?.n ?? 0) >= MAX_CHECKOUT_PRODUCTS) return { status: 'limit' }

  const inserted = await db
    .insert(checkoutProducts)
    .values({
      companyId: input.companyId,
      platform: input.platform,
      externalId: input.externalId,
      name: input.name,
      lastSeenAt: MANUAL_PRODUCT_NEVER_SEEN,
    })
    .onConflictDoNothing({
      target: [checkoutProducts.companyId, checkoutProducts.platform, checkoutProducts.externalId],
    })
    .returning({ id: checkoutProducts.id })

  const created = inserted[0]
  if (!created) return { status: 'exists' }
  return {
    status: 'created',
    product: {
      id: created.id,
      platform: input.platform,
      externalId: input.externalId,
      name: input.name,
      variables: {},
      lastSeenAt: null,
      events30d: 0,
    },
  }
}
