import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import { getEngineStatusForCompany } from '@/lib/automations/engine-status'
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
    // "Pausar tudo" é só do bot de IA (ordem do dono, 10/12/2026): o motor de automações não lê essa chave e a tela não mostra aviso dela.
    const motor = { estado }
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
