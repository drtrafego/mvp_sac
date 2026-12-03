import { NextResponse } from 'next/server'
import { requireCompany } from '@/lib/auth'
import { getFollowupConfigReal } from '@/lib/followup-server'
import { loadFollowupActivity } from '@/lib/followup-activity-server'
import { resolveAgentSlugForCompany } from '@/lib/followup'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const company = await requireCompany()
  const legacyCursor = new URL(request.url).searchParams.get('legacyCursor')
  const [{ config, agentSlug, isSharedDbConnected }, activity] = await Promise.all([
    getFollowupConfigReal(company.slug, company.id),
    loadFollowupActivity(company.id, resolveAgentSlugForCompany(company.slug), new Date(), { legacyCursor }),
  ])
  return NextResponse.json({
    ok: true,
    company: { id: company.id, name: company.name, slug: company.slug },
    agentSlug,
    enabled: config.enabled,
    isSharedDbConnected,
    activity,
  }, { headers: { 'Cache-Control': 'no-store' } })
}
