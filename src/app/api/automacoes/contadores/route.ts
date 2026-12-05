import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import { getAutomationCounters } from '@/lib/automations/history-repository'
import {
  CountersQuerySchema,
  searchParamsToObject,
} from '@/lib/automations/history-schemas'
import { automationErrorResponse, jsonNoStore } from '@/lib/automations/http'

export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('membro')
    const query = CountersQuerySchema.parse(
      searchParamsToObject(new URL(request.url).searchParams),
    )
    const data = await getAutomationCounters({
      companyId: company.id,
      periodo: query.periodo,
    })
    return jsonNoStore(data, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/contadores GET')
  }
}
