// Rotas autenticadas de administração da chave da API de eventos (fatia 8).
// Todos os verbos exigem administrador da empresa e usam exclusivamente company.id da sessão.
import type { NextResponse } from 'next/server'
import { requireCompanyRole } from '@/lib/auth'
import {
  getApiEventTokenStatus,
  isUniqueViolation,
  revokeApiEventToken,
  rotateApiEventToken,
  writeTokenAudit,
} from '@/lib/automations/api-events/repository'
import { generateApiEventToken } from '@/lib/automations/api-events/token'
import { getEngineStatusForCompany } from '@/lib/automations/engine-status'
import { automationErrorResponse, jsonNoStore } from '@/lib/automations/http'

export const dynamic = 'force-dynamic'

export async function GET(): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const motor = getEngineStatusForCompany(company.id, company.slug)
    const status = await getApiEventTokenStatus(company.id)
    return jsonNoStore({ ...status, motor }, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/api-eventos GET')
  }
}

export async function POST(): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const motor = getEngineStatusForCompany(company.id, company.slug)
    if (motor === 'excluida') {
      return jsonNoStore(
        { error: 'Esta empresa não usa a API de eventos.', codigo: 'EMPRESA_FORA_DO_MOTOR' },
        403,
      )
    }

    const generated = generateApiEventToken()
    let created: { id: number; prefixo: string; criadaEm: string }
    try {
      created = await rotateApiEventToken({
        companyId: company.id,
        hash: generated.hash,
        prefix: generated.prefix,
        createdBy: user.id,
      })
    } catch (error) {
      if (isUniqueViolation(error)) {
        return jsonNoStore(
          {
            codigo: 'GERACAO_EM_ANDAMENTO',
            error: 'Já existe uma geração em andamento. Tente de novo.',
          },
          409,
        )
      }
      throw error
    }

    await writeTokenAudit({
      companyId: company.id,
      type: 'automation_api_token_created',
      actorId: user.id,
      actorName: user.displayName ?? user.primaryEmail ?? null,
      tokenId: created.id,
      prefixo: created.prefixo,
    })

    return jsonNoStore(
      {
        token: generated.token,
        prefixo: created.prefixo,
        criadaEm: created.criadaEm,
      },
      201,
    )
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/api-eventos POST')
  }
}

export async function DELETE(): Promise<NextResponse> {
  try {
    const { company, user } = await requireCompanyRole('admin')
    const { revogadas, revogados } = await revokeApiEventToken(company.id)

    for (const item of revogados) {
      await writeTokenAudit({
        companyId: company.id,
        type: 'automation_api_token_revoked',
        actorId: user.id,
        actorName: user.displayName ?? user.primaryEmail ?? null,
        tokenId: item.id,
        prefixo: item.prefixo,
      })
    }

    return jsonNoStore({ ok: true, revogadas }, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/api-eventos DELETE')
  }
}
