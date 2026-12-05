import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import { getEngineStatusForCompany } from '@/lib/automations/engine-status'
import { readPauseAllFlag } from '@/lib/automations/pause'
import { automationErrorResponse, jsonNoStore } from '@/lib/automations/http'
import { getAutomationCatalog } from '@/lib/automations/repository'

export const dynamic = 'force-dynamic'

export async function GET(): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const catalog = await getAutomationCatalog(company.id)
    const estado = getEngineStatusForCompany(company.id, company.slug)
    // O aviso de "Pausar tudo" só existe com o motor ligado: desligado, não há consulta nem chave nova na resposta.
    const pausaGeral = estado === 'ligado' ? await readPauseAllFlag(company.id) : undefined
    const motor = {
      estado,
      ...(pausaGeral === undefined ? {} : { pausaGeral }),
    }
    return jsonNoStore({ ...catalog, motor }, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/catalogo GET')
  }
}
