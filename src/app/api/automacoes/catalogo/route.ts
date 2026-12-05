import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import { automationErrorResponse, jsonNoStore } from '@/lib/automations/http'
import { getAutomationCatalog } from '@/lib/automations/repository'

export const dynamic = 'force-dynamic'

export async function GET(): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const catalog = await getAutomationCatalog(company.id)
    return jsonNoStore(catalog, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/catalogo GET')
  }
}
