import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import {
  automationErrorResponse,
  jsonNoStore,
  parseAutomationIdParam,
  readJson,
} from '@/lib/automations/http'
import {
  activateAutomation,
  assertRuleOwnedByCompany,
} from '@/lib/automations/repository-activation'
import { ActivateAutomationSchema } from '@/lib/automations/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ id: string }>
}

export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const { id } = await context.params
    const ruleId = parseAutomationIdParam(id)
    const rawBody = await readJson(request)
    await assertRuleOwnedByCompany(company.id, ruleId)
    const input = ActivateAutomationSchema.parse(rawBody)
    const result = await activateAutomation({
      companyId: company.id,
      companySlug: company.slug,
      actor: user,
      ruleId,
      input,
    })
    return jsonNoStore(result, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/[id]/ativar POST')
  }
}
