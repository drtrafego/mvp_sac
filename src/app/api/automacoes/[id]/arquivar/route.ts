import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import {
  automationErrorResponse,
  jsonNoStore,
  parseAutomationIdParam,
  readJson,
} from '@/lib/automations/http'
import { archiveAutomationLifecycle } from '@/lib/automations/repository-activation'
import { ArchiveAutomationSchema } from '@/lib/automations/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ id: string }>
}

export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const { id } = await context.params
    const ruleId = parseAutomationIdParam(id)
    const input = await readJson(request, ArchiveAutomationSchema)
    const result = await archiveAutomationLifecycle({
      companyId: company.id,
      companySlug: company.slug,
      actor: user,
      ruleId,
      input,
    })
    return jsonNoStore(result, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/[id]/arquivar POST')
  }
}
