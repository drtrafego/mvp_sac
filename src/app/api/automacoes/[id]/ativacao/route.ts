import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import {
  automationErrorResponse,
  jsonNoStore,
  parseAutomationIdParam,
} from '@/lib/automations/http'
import { getActivationPreview } from '@/lib/automations/repository-activation'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ id: string }>
}

export async function GET(_request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const { id } = await context.params
    const ruleId = parseAutomationIdParam(id)
    const preview = await getActivationPreview({
      companyId: company.id,
      companySlug: company.slug,
      ruleId,
    })
    return jsonNoStore(preview, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/[id]/ativacao GET')
  }
}
