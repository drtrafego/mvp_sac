// Pausa geral ("Pausar tudo") aplicada às automações de venda (fatia 10, decisão do dono em 05/12/2026:
// "o botão pausar tudo, pausa tudo. O bot pausa o bot, automação é outra coisa").
// Só a chave de escopo 'all' vale aqui. A pausa do bot (por conversa ou por canal) NÃO afeta automação.
// Este arquivo não importa enroll.ts: o enroll.ts importa este (evita ciclo).
import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import {
  AUTOMATION_JOB_TYPE,
  AUTOMATION_UNPAUSE_DISCARD_TOLERANCE_MINUTES,
  AUTOMATION_VERIFY_STEP_TYPE,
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

export interface DiscardResult {
  /** Envios pendentes e atrasados que foram apagados. */
  discarded: number
  /** Inscrições que ficaram sem nada futuro e foram encerradas com o motivo 'descartada_pela_pausa'. */
  closed: number
}

/**
 * Ao "Reativar tudo" (fatia 11, dono em 05/12/2026: "nada para trás, o que for para trás elimina do histórico, deleta, tira da programação"):
 * todo envio de automação ainda PENDENTE e atrasado além da tolerância curta (10 minutos) é DESCARTADO. Nunca é reenviado nem reespalhado.
 * - Só job_type 'automation_step', só status 'pending', só da empresa (pelo vínculo com a inscrição). Enviado, falho e cancelado nunca são apagados.
 * - Uma verificação ("Verificar compra") vencida só é apagada quando não protege uma mensagem futura da mesma inscrição.
 * - Inscrição 'ativa' que fica sem nenhum envio pendente ou em processamento é encerrada: status 'interrompida', stop_reason 'descartada_pela_pausa'.
 * UMA instrução SQL (CTEs com DELETE e UPDATE): atômica no neon-http, que não tem transação. Idempotente: depois de apagar, nada mais está atrasado.
 * scheduled_for é TIMESTAMP sem fuso gravado em UTC: converter explicitamente (risco R10 da fatia 4).
 */
export async function discardOverdueAutomationJobsAfterUnpause(input: {
  companyId: number
  now?: Date
}): Promise<DiscardResult> {
  const now = input.now ?? new Date()
  const nowIso = now.toISOString()
  const cutoffIso = new Date(
    now.getTime() - AUTOMATION_UNPAUSE_DISCARD_TOLERANCE_MINUTES * MINUTE_MS,
  ).toISOString()

  const result = await db.execute<{ discarded: number; closed: number }>(sql`
    WITH overdue AS (
      SELECT
        j.id,
        j.automation_enrollment_id AS enrollment_id,
        coalesce(j.message_snapshot ->> 'messageType', '') AS message_type,
        coalesce((j.message_snapshot ->> 'position')::int, 0) AS pos
      FROM message_jobs j
      JOIN automation_enrollments e ON e.id = j.automation_enrollment_id
      WHERE e.company_id = ${input.companyId}::int
        AND j.job_type = ${AUTOMATION_JOB_TYPE}::text
        AND j.status = 'pending'
        AND j.scheduled_for < (${cutoffIso}::timestamptz AT TIME ZONE 'UTC')
    ), protecting_verify AS (
      SELECT o.id
      FROM overdue o
      WHERE o.message_type = ${AUTOMATION_VERIFY_STEP_TYPE}::text
        AND EXISTS (
          SELECT 1
          FROM message_jobs f
          WHERE f.automation_enrollment_id = o.enrollment_id
            AND f.job_type = ${AUTOMATION_JOB_TYPE}::text
            AND f.status = 'pending'
            AND f.scheduled_for >= (${cutoffIso}::timestamptz AT TIME ZONE 'UTC')
            AND coalesce(f.message_snapshot ->> 'messageType', '') <> ${AUTOMATION_VERIFY_STEP_TYPE}::text
            AND coalesce((f.message_snapshot ->> 'position')::int, 0) > o.pos
        )
    ), deleted AS (
      DELETE FROM message_jobs d
      USING overdue o
      WHERE d.id = o.id
        AND d.status = 'pending'
        AND o.id NOT IN (SELECT id FROM protecting_verify)
      RETURNING d.id, d.automation_enrollment_id
    ), closed AS (
      UPDATE automation_enrollments en
      SET status = 'interrompida',
          stop_reason = 'descartada_pela_pausa',
          stopped_at = ${nowIso}::timestamptz
      WHERE en.company_id = ${input.companyId}::int
        AND en.status = 'ativa'
        AND en.id IN (SELECT automation_enrollment_id FROM deleted)
        AND NOT EXISTS (
          SELECT 1
          FROM message_jobs rest
          WHERE rest.automation_enrollment_id = en.id
            AND rest.status IN ('pending', 'processing')
            AND rest.id NOT IN (SELECT id FROM deleted)
        )
      RETURNING en.id
    )
    SELECT
      (SELECT count(*) FROM deleted)::int AS discarded,
      (SELECT count(*) FROM closed)::int AS closed
  `)

  const row = extractRows<{ discarded: number | string; closed: number | string }>(result)[0]
  return { discarded: Number(row?.discarded ?? 0), closed: Number(row?.closed ?? 0) }
}
