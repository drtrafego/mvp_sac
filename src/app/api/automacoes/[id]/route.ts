import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import {
  automationErrorResponse,
  jsonNoStore,
  parseAutomationIdParam,
  readJson,
} from '@/lib/automations/http'
import { getAutomationById, saveAutomation } from '@/lib/automations/repository'
import { FlowSaveSchema } from '@/lib/automations/schemas'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ id: string }>
}

export async function GET(_request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const { id } = await context.params
    const ruleId = parseAutomationIdParam(id)
    const data = await getAutomationById(company.id, ruleId)
    return jsonNoStore(data, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/[id] GET')
  }
}

export async function PUT(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const { id } = await context.params
    const ruleId = parseAutomationIdParam(id)
    const body = await readJson(request, FlowSaveSchema)
    const saved = await saveAutomation(company.id, user, ruleId, body)
    return jsonNoStore(saved, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/[id] PUT')
  }
}
