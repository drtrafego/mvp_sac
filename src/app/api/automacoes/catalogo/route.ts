import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import { getEngineStatusForCompany } from '@/lib/automations/engine-status'
import { automationErrorResponse, jsonNoStore } from '@/lib/automations/http'
import { getAutomationCatalog } from '@/lib/automations/repository'

export const dynamic = 'force-dynamic'

export async function GET(): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const catalog = await getAutomationCatalog(company.id)
    const motor = { estado: getEngineStatusForCompany(company.id, company.slug) }
    return jsonNoStore({ ...catalog, motor }, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/catalogo GET')
  }
}
