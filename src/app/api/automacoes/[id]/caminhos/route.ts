import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import { getEnrollmentPath, getGraphNodeCounters } from '@/lib/automations/graph-history'
import {
  AutomationError,
  automationErrorResponse,
  jsonNoStore,
  parseAutomationIdParam,
} from '@/lib/automations/http'
import { AutomationIdParamSchema } from '@/lib/automations/schemas'
import { assertRuleOwnedByCompany } from '@/lib/automations/repository-activation'

export const dynamic = 'force-dynamic'

type RouteContext = {
  params: Promise<{ id: string }>
}

/**
 * Fatia 12. Sem `?inscricao=`: contadores por bloco (quantas pessoas passaram, por estado).
 * Com `?inscricao=<id>`: o caminho de uma pessoa, bloco a bloco. Só leitura, sem telefone nem nome.
 */
export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const { id } = await context.params
    const ruleId = parseAutomationIdParam(id)
    // Confere que a automação é desta empresa (404 igual ao das outras rotas).
    await assertRuleOwnedByCompany(company.id, ruleId)

    const inscricaoBruta = new URL(request.url).searchParams.get('inscricao')
    if (inscricaoBruta !== null) {
      const inscricao = AutomationIdParamSchema.safeParse(inscricaoBruta)
      if (!inscricao.success) {
        throw new AutomationError('INSCRICAO_INVALIDA', 400, 'Inscrição inválida.')
      }
      const caminho = await getEnrollmentPath(company.id, ruleId, inscricao.data)
      return jsonNoStore({ caminho }, 200)
    }

    const contadores = await getGraphNodeCounters(company.id, ruleId)
    return jsonNoStore({ contadores }, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/[id]/caminhos GET')
  }
}
