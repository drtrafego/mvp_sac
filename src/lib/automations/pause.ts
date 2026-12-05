// Pausa geral ("Pausar tudo") aplicada às automações de venda (fatia 10, decisão do dono em 05/12/2026:
// "o botão pausar tudo, pausa tudo. O bot pausa o bot, automação é outra coisa").
// Só a chave de escopo 'all' vale aqui. A pausa do bot (por conversa ou por canal) NÃO afeta automação.
// Este arquivo não importa enroll.ts: o enroll.ts importa este (evita ciclo).
import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import {
  AUTOMATION_JOB_TYPE,
  AUTOMATION_UNPAUSE_SPREAD_MINUTES,
  AUTOMATION_UNPAUSE_TOLERANCE_MINUTES,
} from './constants'

const MINUTE_MS = 60_000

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

/** A chave 'all' está ligada para a empresa? Lança em erro de banco: quem inscreve decide (o webhook engole e loga). */
export async function isAutomationPausedForCompany(companyId: number): Promise<boolean> {
  const result = await db.execute<{ found: number }>(sql`
    SELECT 1 AS found
    FROM company_pause_switches
    WHERE company_id = ${companyId}::int
      AND scope = 'all'
      AND active = true
    LIMIT 1
  `)
  return extractRows<{ found: number }>(result).length > 0
}

/** Leitura para a TELA: nunca lança. Devolve undefined quando não deu para ler (a tela só não mostra o aviso). */
export async function readPauseAllFlag(companyId: number): Promise<boolean | undefined> {
  try {
    return await isAutomationPausedForCompany(companyId)
  } catch {
    return undefined
  }
}

export interface RespreadResult {
  rescheduled: number
}

/**
 * Ao "Reativar tudo": envio de automação ainda pendente e atrasado por MAIS que a tolerância (60 minutos) é espalhado.
 * O mais atrasado vai para agora; os seguintes, um a cada 2 minutos, na ordem em que já estavam (scheduled_for, id).
 * Nunca rajada. Envio atrasado até a tolerância fica como está (o cron escoa 20 por rodada).
 * UMA instrução SQL (CTE com UPDATE): atômica no neon-http, que não tem transação. Só job_type 'automation_step',
 * só status 'pending', só da empresa (pelo vínculo com a inscrição). Idempotente: depois de mover, nada mais está
 * atrasado além da tolerância.
 * scheduled_for é TIMESTAMP sem fuso gravado em UTC: converter explicitamente (risco R10 da fatia 4).
 */
export async function respreadOverdueAutomationJobsAfterUnpause(input: {
  companyId: number
  now?: Date
}): Promise<RespreadResult> {
  const now = input.now ?? new Date()
  const nowIso = now.toISOString()
  const cutoffIso = new Date(now.getTime() - AUTOMATION_UNPAUSE_TOLERANCE_MINUTES * MINUTE_MS).toISOString()

  const result = await db.execute<{ moved: number }>(sql`
    WITH overdue AS (
      SELECT j.id, row_number() OVER (ORDER BY j.scheduled_for ASC, j.id ASC) AS rn
      FROM message_jobs j
      JOIN automation_enrollments e ON e.id = j.automation_enrollment_id
      WHERE e.company_id = ${input.companyId}::int
        AND j.job_type = ${AUTOMATION_JOB_TYPE}::text
        AND j.status = 'pending'
        AND j.scheduled_for < (${cutoffIso}::timestamptz AT TIME ZONE 'UTC')
    ), moved AS (
      UPDATE message_jobs m
      SET scheduled_for = (${nowIso}::timestamptz AT TIME ZONE 'UTC')
        + ((o.rn - 1)::int * ${AUTOMATION_UNPAUSE_SPREAD_MINUTES}::int * interval '1 minute')
      FROM overdue o
      WHERE m.id = o.id
        AND m.status = 'pending'
      RETURNING m.id
    )
    SELECT count(*)::int AS moved FROM moved
  `)

  const row = extractRows<{ moved: number | string }>(result)[0]
  return { rescheduled: Number(row?.moved ?? 0) }
}
