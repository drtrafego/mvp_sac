// Orquestração do evento recebido pela API pública das Automações de venda (fatia 8).
// Ordem fixa (Seção D.2): lead -> catálogo -> conversão -> paradas -> gatilho (com consentimento) -> log.
// Erros de banco nos passos 1 a 5 sobem para a rota devolver 500 e o reenvio curar a inscrição.
import { recordCheckoutProduct } from '@/lib/checkout-products'
import { isAutomationEngineEnabledFor } from '../engine-flag'
import { safeErrorSummary, type EnrollSkipReason } from '../enroll'
import { applyPlatformStopSignal, enrollPlatformTrigger } from '../platform-engine'
import { API_EVENT_PLATFORM } from './constants'
import type { ApiEventInput } from './contract'
import type { ApiEventName } from './fields'
import { buildLeadValues, stopSignalFor, triggerFor } from './map-lead'
import {
  findApiLead,
  insertApiLead,
  logApiEventReceived,
  markApiLeadsConverted,
  writeConsentSkipAudit,
} from './repository'

export type ApiAutomationOutcome =
  | { status: 'inscrito'; automacao_id: number; envios_agendados: number }
  | { status: 'duplicado'; automacao_id: number }
  | { status: 'ignorado'; motivo: EnrollSkipReason | 'sem_consentimento' }
  | { status: 'nao_aplicavel' }

export interface ApiEventResponsePayload {
  ok: true
  duplicado: boolean
  evento: ApiEventName
  transacao: string
  lead_id: number
  automacao: ApiAutomationOutcome
  paradas: {
    inscricoes_encerradas: number
    envios_cancelados: number
  }
}

export interface ProcessApiEventArgs {
  company: { id: number; slug: string }
  input: ApiEventInput
  exigeConsentimento: boolean
  safeHeaders: Record<string, string>
  now?: Date
  env?: Record<string, string | undefined>
}

export async function processApiEvent(
  args: ProcessApiEventArgs,
): Promise<ApiEventResponsePayload> {
  const now = args.now ?? new Date()
  const env = args.env ?? process.env
  const { company, input } = args

  // 1. Grava ou reaproveita o lead de forma idempotente pelo índice único da transação.
  const leadValues = buildLeadValues(input, { companyId: company.id, now })
  const insertedLead = await insertApiLead(leadValues)

  let duplicado = false
  let lead = insertedLead
  if (!lead) {
    duplicado = true
    lead = await findApiLead({
      companyId: company.id,
      transactionId: input.transacao,
      eventType: leadValues.eventType,
    })
    if (!lead) {
      throw new Error('Lead duplicado não encontrado após conflito de idempotência.')
    }
  }

  // 2. Registra o produto no catálogo (melhor esforço; nunca derruba o evento).
  try {
    await recordCheckoutProduct({
      companyId: company.id,
      platform: API_EVENT_PLATFORM,
      externalId: input.produto.id,
      name: input.produto.nome ?? null,
    })
  } catch (error) {
    console.error('[api-eventos]', 'falha ao registrar produto no catálogo', safeErrorSummary(error))
  }

  // 3. Em compra_aprovada marca leads de recuperação anteriores da API como convertidos.
  // Roda também no reenvio (duplicado): é idempotente e cura a falha de uma tentativa anterior.
  if (input.evento === 'compra_aprovada') {
    await markApiLeadsConverted({
      companyId: company.id,
      transactionId: input.transacao,
      phone: lead.phone,
      productId: input.produto.id,
      excludeLeadId: lead.id,
    })
  }

  // 4. Paradas (sempre idempotentes; nunca dependem de consentimento; respeitam a flag do motor).
  const stopSignal = stopSignalFor(input.evento)
  let paradas = { inscricoes_encerradas: 0, envios_cancelados: 0 }
  if (stopSignal !== null) {
    const stopResult = await applyPlatformStopSignal({
      platform: API_EVENT_PLATFORM,
      company,
      stopSignal,
      transactionId: input.transacao,
      phone: lead.phone,
      productId: input.produto.id,
      now,
      env,
    })
    paradas = {
      inscricoes_encerradas: stopResult.enrollments,
      envios_cancelados: stopResult.jobsCancelled,
    }
  }

  // 5. Gatilho (reprocessa mesmo em duplicado para curar falha anterior; flag do motor checada primeiro).
  const trigger = triggerFor(input.evento)
  let automacao: ApiAutomationOutcome

  if (trigger === null) {
    automacao = { status: 'nao_aplicavel' }
  } else if (!isAutomationEngineEnabledFor(company.id, company.slug, env)) {
    automacao = { status: 'ignorado', motivo: 'motor_desligado' }
  } else {
    const hasConsent =
      input.cliente.consentimento_whatsapp === true ||
      lead.whatsappConsentStatus === 'opted_in' ||
      !args.exigeConsentimento

    if (!hasConsent) {
      await writeConsentSkipAudit({
        companyId: company.id,
        leadId: lead.id,
        trigger,
      })
      automacao = { status: 'ignorado', motivo: 'sem_consentimento' }
    } else {
      const outcome = await enrollPlatformTrigger({
        platform: API_EVENT_PLATFORM,
        company,
        lead,
        trigger,
        legacySequenceMatched: false,
        now,
        env,
      })

      if (outcome.status === 'inscrito') {
        automacao = {
          status: 'inscrito',
          automacao_id: outcome.ruleId,
          envios_agendados: outcome.jobsAgendados,
        }
      } else if (outcome.status === 'duplicado') {
        automacao = {
          status: 'duplicado',
          automacao_id: outcome.ruleId,
        }
      } else {
        automacao = {
          status: 'ignorado',
          motivo: outcome.reason,
        }
      }
    }
  }

  // 6. Log do recebimento em webhook_received (melhor esforço; headers filtrados).
  await logApiEventReceived({
    companyId: company.id,
    slug: company.slug,
    event: input.evento,
    processed: !duplicado,
    skipReason: duplicado ? 'duplicate_transaction' : null,
    leadId: lead.id,
    rawBody: input,
    headers: args.safeHeaders,
  })

  return {
    ok: true,
    duplicado,
    evento: input.evento,
    transacao: input.transacao,
    lead_id: lead.id,
    automacao,
    paradas,
  }
}
