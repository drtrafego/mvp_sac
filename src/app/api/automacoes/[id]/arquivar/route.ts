import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import {
  automationErrorResponse,
  jsonNoStore,
  parseAutomationIdParam,
  readJson,
} from '@/lib/automations/http'
import { archiveAutomation } from '@/lib/automations/repository'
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
    await readJson(request, ArchiveAutomationSchema)
    const result = await archiveAutomation(company.id, user, ruleId)
    return jsonNoStore(result, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/[id]/arquivar POST')
  }
}
