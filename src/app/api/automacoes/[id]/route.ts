import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import {
  AutomationError,
  automationErrorResponse,
  jsonNoStore,
  parseAutomationIdParam,
  readJson,
} from '@/lib/automations/http'
import { FlowSaveV2Schema, planGraphSave } from '@/lib/automations/graph-save'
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
    const raw = await readJson(request)
    // Fatia 12: o editor novo manda o quadro junto (campo "grafo"). Sem ele, o corpo é o de sempre e grava como fila.
    if (raw !== null && typeof raw === 'object' && 'grafo' in raw) {
      const plan = planGraphSave(FlowSaveV2Schema.parse(raw))
      if (!plan.ok) {
        throw new AutomationError('GRAFO_INVALIDO', 400, plan.erros[0] ?? 'O desenho do fluxo não está válido.')
      }
      const saved = await saveAutomation(company.id, user, ruleId, plan.flow, plan.extra)
      return jsonNoStore(saved, 200)
    }
    const body = FlowSaveSchema.parse(raw)
    const saved = await saveAutomation(company.id, user, ruleId, body)
    return jsonNoStore(saved, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/[id] PUT')
  }
}
