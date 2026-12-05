// Conferência de opt-out por TELEFONE (fatia 10). Mora aqui, fora do motor de automações, porque a trava central
// de envio de WhatsApp (outbound-opt-out-guard.ts) e o motor usam exatamente a mesma regra.
import { sql } from 'drizzle-orm'
import { getAutomationPhoneVariants } from '@/lib/automations/policy'
import { db } from '@/lib/db'
import { OPT_OUT_PAUSE_REASONS } from '@/lib/message-job-class'

/**
 * Uniformiza o retorno de db.execute entre neon-http ({ rows }), PGlite ({ rows })
 * e postgres-js (array direto), no mesmo padrão de enroll.ts e dispatch.ts.
 */
function extractRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  if (
    result &&
    typeof result === 'object' &&
    'rows' in result &&
    Array.isArray((result as { rows: unknown }).rows)
  ) {
    return (result as { rows: T[] }).rows
  }
  return []
}

/**
 * Confere se QUALQUER lead do mesmo telefone (nas duas grafias com e sem o 9, mesmo com máscara)
 * nesta empresa pediu opt-out ou está em revisão de possível opt-out.
 * Cobre a lacuna do legado, onde um lead recém-criado nasce com consentimento 'unknown'.
 * Movida de enroll.ts sem alterar o SQL.
 */
export async function hasPhoneOptOut(companyId: number, phone: string): Promise<boolean> {
  const variants = getAutomationPhoneVariants(phone)
  if (variants.length === 0) return false

  const variantsSql = sql.join(
    variants.map(variant => sql`${variant}`),
    sql`, `,
  )
  const reasons = Array.from(OPT_OUT_PAUSE_REASONS)
  const reasonsSql = sql.join(
    reasons.map(reason => sql`${reason}`),
    sql`, `,
  )

  const result = await db.execute<{ found: number }>(sql`
    SELECT 1 AS found
    FROM recovery_leads
    WHERE company_id = ${companyId}
      AND regexp_replace(phone, '[^0-9]', '', 'g') IN (${variantsSql})
      AND (
        whatsapp_consent_status = 'opted_out'
        OR (bot_paused = true AND bot_paused_by IN (${reasonsSql}))
      )
    LIMIT 1
  `)

  return extractRows<{ found: number }>(result).length > 0
}

/**
 * Momento (UTC) da última mensagem RECEBIDA dessa pessoa em qualquer linha da empresa, nas duas grafias do telefone.
 * Serve à exceção do atendente humano (conversa aberta). created_at é TIMESTAMP sem fuso gravado em UTC: o to_char
 * com "Z" literal deixa o JavaScript ler como UTC.
 */
export async function getLastInboundAtForPhone(companyId: number, phone: string): Promise<Date | null> {
  const variants = getAutomationPhoneVariants(phone)
  if (variants.length === 0) return null

  const variantsSql = sql.join(
    variants.map(variant => sql`${variant}::text`),
    sql`, `,
  )
  const result = await db.execute<{ last_at: string | null }>(sql`
    SELECT to_char(MAX(created_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_at
    FROM whatsapp_messages
    WHERE company_id = ${companyId}::int
      AND direction = 'inbound'
      AND regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN (${variantsSql})
  `)

  const raw = extractRows<{ last_at: string | null }>(result)[0]?.last_at
  if (!raw) return null
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}
