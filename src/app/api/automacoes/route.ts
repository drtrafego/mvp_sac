import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import { getEngineStatusForCompany } from '@/lib/automations/engine-status'
import { readPauseAllFlag } from '@/lib/automations/pause'
import { automationErrorResponse, jsonNoStore, readJson } from '@/lib/automations/http'
import { createAutomation, listAutomations } from '@/lib/automations/repository'
import { CreateAutomationSchema } from '@/lib/automations/schemas'

export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const url = new URL(request.url)
    const incluirArquivadas = url.searchParams.get('arquivadas') === '1'
    const data = await listAutomations(company.id, { incluirArquivadas })
    const estado = getEngineStatusForCompany(company.id, company.slug)
    // O aviso de "Pausar tudo" só existe com o motor ligado: desligado, não há consulta nem chave nova na resposta.
    const pausaGeral = estado === 'ligado' ? await readPauseAllFlag(company.id) : undefined
    const motor = {
      estado,
      ...(pausaGeral === undefined ? {} : { pausaGeral }),
    }
    return jsonNoStore({ ...data, motor }, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes GET')
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const body = await readJson(request, CreateAutomationSchema)
    const created = await createAutomation(company.id, user, body)
    return jsonNoStore(created, 201)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes POST')
  }
}
