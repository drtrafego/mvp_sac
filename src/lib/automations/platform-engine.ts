// Orquestrador multiplataforma do motor das Automações de venda (fatia 7).
// Chamado pelos webhooks da Kiwify, Greenn e Zouti DEPOIS do fluxo legado. Nunca lança.
import { and, eq } from 'drizzle-orm'
import { recordCheckoutProduct } from '@/lib/checkout-products'
import { db } from '@/lib/db'
import { recoveryLeads } from '@/lib/db/schema'
import type { AutomationPlatform, AutomationTrigger } from './catalog'
import { isAutomationEngineEnabledFor } from './engine-flag'
import {
  cancelEnrollmentsOnStop,
  enrollFromPlatformEvent,
  safeErrorSummary,
  type EnrollOutcome,
  type StopResult,
} from './enroll'
import { mapPlatformAutomationEvent } from './platform-events'

export interface PlatformEngineInput {
  platform: AutomationPlatform
  company: { id: number; slug: string }
  leadId: number
  legacySequenceMatched: boolean
  payload: unknown
  now?: Date
  env?: Record<string, string | undefined>
}

export interface PlatformStopsInput {
  platform: AutomationPlatform
  company: { id: number; slug: string }
  payload: unknown
  transactionId: string | null
  phone: string
  productId: string | null
  now?: Date
  env?: Record<string, string | undefined>
}

/**
 * Executa o motor de automações para um evento recém-inserido de qualquer plataforma.
 * Ordem garantida:
 * 1) checa a flag da empresa (síncrono; zero consultas quando desligado);
 * 2) mapeia o payload (puro; zero consultas quando sem gatilho e sem parada);
 * 3) recarrega a lead por (id, company_id);
 * 4) aplica parada (pagamento ou reembolso) com plataforma explícita;
 * 5) registra o produto no catálogo (melhor esforço, em try próprio);
 * 6) inscreve o gatilho se presente.
 * Nunca lança e nunca inclui dados pessoais ou parâmetros SQL em logs.
 */
export async function runAutomationEngineForPlatform(
  input: PlatformEngineInput,
): Promise<void> {
  try {
    const env = input.env ?? process.env
    if (!isAutomationEngineEnabledFor(input.company.id, input.company.slug, env)) {
      return
    }

    const mapped = mapPlatformAutomationEvent(input.platform, input.payload)
    if (!mapped.trigger && !mapped.stopSignal) {
      return
    }

    const [lead] = await db
      .select()
      .from(recoveryLeads)
      .where(
        and(
          eq(recoveryLeads.id, input.leadId),
          eq(recoveryLeads.companyId, input.company.id),
        ),
      )
      .limit(1)

    if (!lead) {
      return
    }

    if (mapped.stopSignal === 'pagamento') {
      await cancelEnrollmentsOnStop({
        companyId: input.company.id,
        companySlug: input.company.slug,
        reason: 'pagou',
        match: {
          kind: 'pagamento',
          platform: input.platform,
          transactionId: lead.transactionId ?? null,
          phone: lead.phone,
          productExternalId: lead.productId ?? null,
        },
        now: input.now,
        env,
      })
    } else if (mapped.stopSignal === 'reembolso') {
      await cancelEnrollmentsOnStop({
        companyId: input.company.id,
        companySlug: input.company.slug,
        reason: 'reembolso',
        match: {
          kind: 'reembolso',
          platform: input.platform,
          transactionId: lead.transactionId ?? null,
          phone: lead.phone,
          productExternalId: lead.productId ?? null,
        },
        now: input.now,
        env,
      })
    }

    try {
      await recordCheckoutProduct({
        companyId: input.company.id,
        platform: input.platform,
        externalId: lead.productId ?? null,
        name: lead.productName ?? null,
      })
    } catch (error) {
      console.error(`[automations] falha no catálogo ${input.platform}`, {
        companyId: input.company.id,
        leadId: input.leadId,
        error: safeErrorSummary(error),
      })
    }

    if (mapped.trigger) {
      await enrollFromPlatformEvent({
        platform: input.platform,
        company: input.company,
        lead,
        trigger: mapped.trigger,
        legacySequenceMatched: input.legacySequenceMatched,
        now: input.now,
        env,
      })
    }
  } catch (error) {
    console.error(`[automations] falha no motor ${input.platform}`, {
      companyId: input.company.id,
      leadId: input.leadId,
      error: safeErrorSummary(error),
    })
  }
}

/**
 * Reaplica apenas as paradas (idempotentes) sem precisar de lead no banco.
 * Usada em eventos duplicados, no ramo de merge da Zouti e no ramo antecipado
 * de reembolso da Greenn. Nunca lança.
 */
export async function runAutomationStopsForPlatform(
  input: PlatformStopsInput,
): Promise<void> {
  try {
    const env = input.env ?? process.env
    if (!isAutomationEngineEnabledFor(input.company.id, input.company.slug, env)) {
      return
    }

    const mapped = mapPlatformAutomationEvent(input.platform, input.payload)
    if (mapped.stopSignal === 'pagamento') {
      await cancelEnrollmentsOnStop({
        companyId: input.company.id,
        companySlug: input.company.slug,
        reason: 'pagou',
        match: {
          kind: 'pagamento',
          platform: input.platform,
          transactionId: input.transactionId,
          phone: input.phone,
          productExternalId: input.productId,
        },
        now: input.now,
        env,
      })
    } else if (mapped.stopSignal === 'reembolso') {
      await cancelEnrollmentsOnStop({
        companyId: input.company.id,
        companySlug: input.company.slug,
        reason: 'reembolso',
        match: {
          kind: 'reembolso',
          platform: input.platform,
          transactionId: input.transactionId,
          phone: input.phone,
          productExternalId: input.productId,
        },
        now: input.now,
        env,
      })
    }
  } catch (error) {
    console.error(`[automations] falha ao reaplicar paradas ${input.platform}`, {
      companyId: input.company.id,
      error: safeErrorSummary(error),
    })
  }
}

export interface StrictPlatformStopInput {
  platform: AutomationPlatform
  company: { id: number; slug: string }
  stopSignal: 'pagamento' | 'reembolso'
  transactionId: string | null
  phone: string
  productId: string | null
  now?: Date
  env?: Record<string, string | undefined>
}

/**
 * Aplica a parada do motor para uma plataforma e devolve os contadores,
 * propagando erros de banco (usada pela API própria de eventos, fatia 8).
 */
export async function applyPlatformStopSignal(
  input: StrictPlatformStopInput,
): Promise<StopResult> {
  const env = input.env ?? process.env
  if (!isAutomationEngineEnabledFor(input.company.id, input.company.slug, env)) {
    return { enrollments: 0, jobsCancelled: 0, enrollmentIds: [] }
  }
  return cancelEnrollmentsOnStop({
    companyId: input.company.id,
    companySlug: input.company.slug,
    reason: input.stopSignal === 'pagamento' ? 'pagou' : 'reembolso',
    match: {
      kind: input.stopSignal,
      platform: input.platform,
      transactionId: input.transactionId,
      phone: input.phone,
      productExternalId: input.productId,
    },
    now: input.now,
    env,
  })
}

export interface StrictPlatformEnrollInput {
  platform: AutomationPlatform
  company: { id: number; slug: string }
  lead: typeof recoveryLeads.$inferSelect
  trigger: AutomationTrigger
  legacySequenceMatched: boolean
  now?: Date
  env?: Record<string, string | undefined>
}

/**
 * Inscreve um evento no motor para uma plataforma e devolve o desfecho estruturado,
 * propagando erros de banco (usada pela API própria de eventos, fatia 8).
 */
export async function enrollPlatformTrigger(
  input: StrictPlatformEnrollInput,
): Promise<EnrollOutcome> {
  return enrollFromPlatformEvent({
    platform: input.platform,
    company: input.company,
    lead: input.lead,
    trigger: input.trigger,
    legacySequenceMatched: input.legacySequenceMatched,
    now: input.now,
    env: input.env ?? process.env,
  })
}
