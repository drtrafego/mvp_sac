import { NextResponse } from 'next/server'
import { asc } from 'drizzle-orm'
import { requireAdmin } from '@/lib/auth'
import { db } from '@/lib/db'
import { companies } from '@/lib/db/schema'
import { getFollowupConfigReal } from '@/lib/followup-server'
import { loadFollowupActivity } from '@/lib/followup-activity-server'
import { resolveAgentSlugForCompany } from '@/lib/followup'

export const dynamic = 'force-dynamic'

export async function GET() {
  await requireAdmin()
  const allCompanies = await db
    .select({ id: companies.id, name: companies.name, slug: companies.slug })
    .from(companies)
    .orderBy(asc(companies.name))

  const rows = await Promise.all(allCompanies.map(async (company) => {
    const [{ config, agentSlug, isSharedDbConnected }, activity] = await Promise.all([
      getFollowupConfigReal(company.slug, company.id),
      loadFollowupActivity(company.id, resolveAgentSlugForCompany(company.slug)),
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
