import { NextResponse } from 'next/server'
import { asc } from 'drizzle-orm'
import { eq } from 'drizzle-orm'
import { requireAdmin } from '@/lib/auth'
import { db } from '@/lib/db'
import { companies } from '@/lib/db/schema'
import { getFollowupConfigReal } from '@/lib/followup-server'
import { loadFollowupActivity } from '@/lib/followup-activity-server'
import { resolveAgentSlugForCompany } from '@/lib/followup'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  await requireAdmin()
  const url = new URL(request.url)
  const companyIdParam = url.searchParams.get('companyId')
  const legacyCursor = url.searchParams.get('legacyCursor')
  const companyId = companyIdParam ? Number(companyIdParam) : null
  if (companyId !== null && (!Number.isSafeInteger(companyId) || companyId <= 0)) {
    return NextResponse.json({ error: 'companyId inválido' }, { status: 400 })
  }

  const companyQuery = db
    .select({ id: companies.id, name: companies.name, slug: companies.slug })
    .from(companies)
  const allCompanies = await (companyId !== null
    ? companyQuery.where(eq(companies.id, companyId)).limit(1)
    : companyQuery.orderBy(asc(companies.name)))
  if (companyId && allCompanies.length === 0) {
    return NextResponse.json({ error: 'Empresa não encontrada' }, { status: 404 })
  }

  const rows = await Promise.all(allCompanies.map(async (company) => {
    const [{ config, agentSlug, isSharedDbConnected }, activity] = await Promise.all([
      getFollowupConfigReal(company.slug, company.id),
      loadFollowupActivity(company.id, resolveAgentSlugForCompany(company.slug), new Date(), { legacyCursor }),
    ])
    return {
      company,
      agentSlug,
      enabled: config.enabled,
      isSharedDbConnected,
      activity,
    }
  }))

  return NextResponse.json({ ok: true, rows }, { headers: { 'Cache-Control': 'no-store' } })
}
