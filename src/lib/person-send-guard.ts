// Trava de opt-out para os canais que não são WhatsApp (e-mail e Instagram Direct), fatia 11.
// O WhatsApp continua na trava central (outbound-opt-out-guard.ts, assertWhatsAppSendAllowed).
// Mesma regra para os três: quem pediu para parar não recebe, exceto o atendente humano respondendo
// dentro de 24 horas depois de uma mensagem que a PESSOA mandou.
import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { OPT_OUT_PAUSE_REASONS } from '@/lib/message-job-class'
import {
  decideOutboundOptOut,
  OptOutBlockedError,
  type WhatsAppSendOrigin,
} from '@/lib/outbound-opt-out-guard'
import { phoneIdentityVariants } from '@/lib/opt-out-tag'

export type PersonChannel = 'email' | 'instagram'

export interface PersonIdentity {
  companyId: number
  /** Identificador do canal: ig_<id>, email:<endereço> ou telefone. */
  phone?: string | null
  email?: string | null
}

function extractRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  if (result && typeof result === 'object' && 'rows' in result && Array.isArray((result as { rows: unknown }).rows)) {
    return (result as { rows: T[] }).rows
  }
  return []
}

function sqlList(values: readonly string[]) {
  return sql.join(values.map(value => sql`${value}`), sql`, `)
}

function identityCondition(input: PersonIdentity) {
  const phone = (input.phone ?? '').trim()
  const email = (input.email ?? '').trim().toLowerCase()
  const variants = phoneIdentityVariants(phone)
  const parts = [sql`false`]
  if (phone) parts.push(sql`l.phone = ${phone}`)
  if (variants.length > 0) parts.push(sql`regexp_replace(l.phone, '[^0-9]', '', 'g') IN (${sqlList(variants)})`)
  if (email) parts.push(sql`lower(l.email) = ${email}`)
  return sql`(${sql.join(parts, sql` OR `)})`
}

/**
 * A pessoa (mesmo identificador, telefone ou e-mail, na mesma empresa) pediu para parar? Falha do banco sobe como erro.
 * A conferência olha o consentimento e a pausa de opt-out, não a tabela de tags: todo caminho que grava a tag
 * "Não receber mais" chama applyOptOutForLead, que grava o consentimento junto. A tag é o que a pessoa vê; o consentimento é a trava.
 */
export async function isPersonOptedOut(input: PersonIdentity): Promise<boolean> {
  if (!(input.phone ?? '').trim() && !(input.email ?? '').trim()) return false
  const result = await db.execute<{ found: number }>(sql`
    SELECT 1 AS found
    FROM recovery_leads l
    WHERE l.company_id = ${input.companyId}::int
      AND ${identityCondition(input)}
      AND (
        l.whatsapp_consent_status = 'opted_out'
        OR (l.bot_paused = true AND l.bot_paused_by IN (${sqlList(Array.from(OPT_OUT_PAUSE_REASONS))}))
      )
    LIMIT 1
  `)
  return extractRows<{ found: number }>(result).length > 0
}

/** Última mensagem RECEBIDA da pessoa nesse identificador (qualquer canal da empresa), em UTC. */
async function lastInboundAt(input: PersonIdentity): Promise<Date | null> {
  const phone = (input.phone ?? '').trim()
  if (!phone) return null
  const variants = phoneIdentityVariants(phone)
  const variantsClause = variants.length > 0
    ? sql`OR regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN (${sqlList(variants)})`
    : sql``
  const result = await db.execute<{ last_at: string | null }>(sql`
    SELECT to_char(MAX(created_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_at
    FROM whatsapp_messages
    WHERE company_id = ${input.companyId}::int
      AND direction = 'inbound'
      AND (phone = ${phone} ${variantsClause})
  `)
  const raw = extractRows<{ last_at: string | null }>(result)[0]?.last_at
  if (!raw) return null
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * Lança OptOutBlockedError quando o envio por e-mail ou Instagram deve ser recusado.
 * Falha FECHADA: se o banco não responder, recusa. Origem 'internal' (aviso para a operação) passa direto.
 */
export async function assertPersonSendAllowed(
  input: PersonIdentity & { channel: PersonChannel; origin?: WhatsAppSendOrigin; now?: Date },
): Promise<void> {
  const origin = input.origin ?? 'automatic'
  if (origin === 'internal') return

  let optedOut: boolean
  try {
    optedOut = await isPersonOptedOut(input)
  } catch {
    throw new OptOutBlockedError('verificacao_falhou')
  }
  if (!optedOut) return

  let inboundAt: Date | null = null
  if (origin === 'human') {
    try {
      inboundAt = await lastInboundAt(input)
    } catch {
      throw new OptOutBlockedError('verificacao_falhou')
    }
  }

  const decision = decideOutboundOptOut({ origin, optedOut, lastInboundAt: inboundAt, now: input.now ?? new Date() })
  if (!decision.allowed) throw new OptOutBlockedError(decision.reason)
}
