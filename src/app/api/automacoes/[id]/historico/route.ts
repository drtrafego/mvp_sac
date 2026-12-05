import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import { getAutomationHistory } from '@/lib/automations/history-repository'
import {
  HistoryQuerySchema,
  searchParamsToObject,
} from '@/lib/automations/history-schemas'
import {
  automationErrorResponse,
  jsonNoStore,
  parseAutomationIdParam,
} from '@/lib/automations/http'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ id: string }>
}

export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('membro')
    const { id } = await context.params
    const ruleId = parseAutomationIdParam(id)
    const query = HistoryQuerySchema.parse(
      searchParamsToObject(new URL(request.url).searchParams),
    )
    const data = await getAutomationHistory({
      companyId: company.id,
      companySlug: company.slug,
      ruleId,
      situacao: query.situacao,
      periodo: query.periodo,
      limite: query.limite,
      cursor: query.cursor ?? null,
    })
    return jsonNoStore(data, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/[id]/historico GET')
  }
}
