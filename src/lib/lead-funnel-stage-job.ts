// Funil automático "lead morno" (pedido do Gastão por áudio, 29/12/2026:
// "o lead chegou... fez três ou quatro perguntas, ele já é uma pessoa morna,
// sobe lá: agendamento de call e fechamento"). Até esta correção, nenhum
// lead era promovido a 'qualificado' por volume de conversa — "qualificado"
// só nascia de eventType pix/boleto (pipeline-stage.ts) ou de mexida manual
// no Kanban. Achado real: 279 leads da AutonomIA já tinham 3+ mensagens
// inbound sem nunca ter avançado do estágio inicial.
//
// Escopo: só empresas SEM pipeline_columns customizado (settings.pipeline_
// columns IS NULL), que usam o pipeline padrão (DEFAULT_PIPELINE_COLUMNS,
// ver pipeline-columns-update.ts) — ele tem o id 'qualificado' garantido.
// Gramado e Dr. Lucas (customizados) ficam de fora: não há garantia de que
// o id 'qualificado' exista no pipeline deles.
//
// Nunca regride: só promove leads em pipeline_stage NULL, 'novo_contato' ou
// 'em_atendimento' — um lead já 'qualificado'/'agendado'/'compareceu'/
// 'fechado'/'perdido' nunca é tocado por este job.
import postgres from 'postgres'
import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'

export const CRON_LEAD_FUNNEL_STAGE_ADVISORY_LOCK_KEY = 77422004
export const LEAD_FUNNEL_WARM_MIN_INBOUND_MESSAGES = 3
// Roda a cada 10 min (vercel.json): 500 candidatos por execução dá folga
// de sobra (achado real: 258 leads represados na AutonomIA no dia da
// criação) sem varrer whatsapp_messages inteira a cada disparo.
export const LEAD_FUNNEL_STAGE_BATCH_LIMIT = 500

export interface LeadFunnelStageJobResult {
  promoted: number
}

// db.execute(sql`...`) devolve formato diferente por driver (neon-http dá
// `.rows`; postgres-js, usado nos testes, dá a lista direto) — mesmo padrão
// de instagram-comment-processor.ts:unwrapExecRows.
function unwrapExecRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows
  }
  return []
}

export async function tryAcquireLeadFunnelStageLock(): Promise<ReturnType<typeof postgres> | null> {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) {
    throw new Error('DATABASE_URL não configurado para advisory lock')
  }
  const client = postgres(databaseUrl, { max: 1, idle_timeout: 60, prepare: false })
  try {
    const [row] = await client<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(${CRON_LEAD_FUNNEL_STAGE_ADVISORY_LOCK_KEY}) AS locked
    `
    if (row?.locked === true) return client
    await client.end({ timeout: 1 })
    return null
  } catch (err) {
    await client.end({ timeout: 1 }).catch(() => {})
    throw err
  }
}

export async function releaseLeadFunnelStageLock(client: ReturnType<typeof postgres>): Promise<void> {
  try {
    await client`SELECT pg_advisory_unlock(${CRON_LEAD_FUNNEL_STAGE_ADVISORY_LOCK_KEY})`
  } catch (err) {
    console.error('[cron/lead-funnel-stage] ALERTA: falha ao liberar advisory lock', err)
  } finally {
    await client.end({ timeout: 1 }).catch(() => {})
  }
}

export async function runLeadFunnelStageJob(): Promise<LeadFunnelStageJobResult> {
  const result = await db.execute(sql`
    with candidate_leads as (
      select rl.id
      from recovery_leads rl
      left join settings s on s.company_id = rl.company_id
      where (rl.pipeline_stage is null or rl.pipeline_stage in ('novo_contato', 'em_atendimento'))
        and s.pipeline_columns is null
      order by rl.id
      limit ${LEAD_FUNNEL_STAGE_BATCH_LIMIT}
    ),
    warm_leads as (
      select wm.lead_id
      from whatsapp_messages wm
      join candidate_leads cl on cl.id = wm.lead_id
      where wm.direction = 'inbound'
      group by wm.lead_id
      having count(*) >= ${LEAD_FUNNEL_WARM_MIN_INBOUND_MESSAGES}
    )
    update recovery_leads
    set pipeline_stage = 'qualificado',
        context_version = coalesce(context_version, 1) + 1,
        updated_at = now()
    where id in (select lead_id from warm_leads)
    returning id
  `)
  return { promoted: unwrapExecRows<{ id: number }>(result).length }
}
