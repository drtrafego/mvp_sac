// Histórico por bloco e por pessoa no GRAFO (fatia 12). Só LEITURA. Nunca devolve telefone, nome, texto de mensagem nem e-mail.
// Funciona para fila (v1) e grafo (v2): a chave do bloco é automation_node_key quando existe e, nos envios antigos, o stepKey do snapshot.
import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { AUTOMATION_JOB_TYPE } from './constants'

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

export interface NodeCounter {
  chave: string
  /** Estados dos envios deste bloco. 'checked' = pergunta respondida. */
  pendentes: number
  enviados: number
  respondidos: number
  cancelados: number
  falhos: number
}

/** Quantas pessoas passaram por cada bloco, por estado. Uma consulta agrupada (índice message_jobs_automation_rule_created_idx). */
export async function getGraphNodeCounters(companyId: number, ruleId: number): Promise<NodeCounter[]> {
  const result = await db.execute<{ chave: string | null; status: string | null; total: number | string }>(sql`
    SELECT
      COALESCE(j.automation_node_key, j.message_snapshot ->> 'stepKey') AS chave,
      j.status AS status,
      count(*)::int AS total
    FROM message_jobs j
    JOIN automation_enrollments e ON e.id = j.automation_enrollment_id
    WHERE e.company_id = ${companyId}::int
      AND e.rule_id = ${ruleId}::int
      AND j.job_type = ${AUTOMATION_JOB_TYPE}::text
    GROUP BY 1, 2
  `)

  const porBloco = new Map<string, NodeCounter>()
  for (const linha of extractRows<{ chave: string | null; status: string | null; total: number | string }>(result)) {
    if (!linha.chave) continue
    const atual =
      porBloco.get(linha.chave) ??
      { chave: linha.chave, pendentes: 0, enviados: 0, respondidos: 0, cancelados: 0, falhos: 0 }
    const total = Number(linha.total)
    switch (linha.status) {
      case 'pending':
      case 'processing':
        atual.pendentes += total
        break
      case 'sent':
      case 'sent_unconfirmed':
        atual.enviados += total
        break
      case 'checked':
        atual.respondidos += total
        break
      case 'cancelled':
        atual.cancelados += total
        break
      default:
        atual.falhos += total
    }
    porBloco.set(linha.chave, atual)
  }
  return [...porBloco.values()]
}

export interface PersonPathStep {
  chave: string
  estado: 'pendente' | 'enviado' | 'respondido' | 'cancelado' | 'falho'
  /** Em pergunta respondida: 'sim' ou 'nao'. */
  ramo: 'sim' | 'nao' | null
  /** Código curto do motivo (por exemplo 'pagou'), sem texto livre. */
  motivo: string | null
  quando: string | null
}

const ESTADO_POR_STATUS: Record<string, PersonPathStep['estado']> = {
  pending: 'pendente',
  processing: 'pendente',
  sent: 'enviado',
  sent_unconfirmed: 'enviado',
  checked: 'respondido',
  cancelled: 'cancelado',
}

/** Caminho de UMA inscrição: os blocos por onde a pessoa passou, em ordem. */
export async function getEnrollmentPath(
  companyId: number,
  ruleId: number,
  enrollmentId: number,
): Promise<PersonPathStep[]> {
  const result = await db.execute<{
    chave: string | null
    status: string | null
    ramo: string | null
    erro: string | null
    quando: string | null
  }>(sql`
    SELECT
      COALESCE(j.automation_node_key, j.message_snapshot ->> 'stepKey') AS chave,
      j.status AS status,
      j.automation_branch AS ramo,
      j.error AS erro,
      to_char(COALESCE(j.sent_at, j.scheduled_for), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS quando
    FROM message_jobs j
    JOIN automation_enrollments e ON e.id = j.automation_enrollment_id
    WHERE e.company_id = ${companyId}::int
      AND e.rule_id = ${ruleId}::int
      AND e.id = ${enrollmentId}::int
      AND j.job_type = ${AUTOMATION_JOB_TYPE}::text
    ORDER BY j.id
  `)

  const passos: PersonPathStep[] = []
  for (const linha of extractRows<{
    chave: string | null
    status: string | null
    ramo: string | null
    erro: string | null
    quando: string | null
  }>(result)) {
    if (!linha.chave) continue
    const codigo = /^\[([a-z_0-9]+)\]/.exec(linha.erro ?? '')?.[1] ?? null
    passos.push({
      chave: linha.chave,
      estado: ESTADO_POR_STATUS[linha.status ?? ''] ?? 'falho',
      ramo: linha.ramo === 'sim' || linha.ramo === 'nao' ? linha.ramo : null,
      motivo: codigo,
      quando: linha.quando,
    })
  }
  return passos
}
