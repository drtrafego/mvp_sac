// Histórico de etapa do funil (fatia 3, F3 do CRM virar SAC).
// Mover o card no Kanban (PATCH /api/pipeline/:id) e mudar a etapa na conversa
// (PATCH /api/inbox/:id) gravam UM evento `pipeline_stage_changed` em
// sac_audit_events, a mesma tabela que o Histórico da fatia 1 já lê. Sem
// tabela nem coluna nova. O payload leva só de/para (id e rótulo da coluna),
// por onde veio e a versão gravada (contextVersion); autor e horário vão nas
// colunas próprias do evento. Nada de telefone, e-mail ou texto de conversa.
// Fatia 3.1: etapa e evento na mesma query (updateLeadWithStageAudit).
// Rotas que ainda NÃO gravam o evento: modal de Leads (PATCH /api/leads/:id),
// API v1, webhook do Hermes, sync-agents, ações do operador e mudança só de
// status (ver RELATORIO da fatia 3.1).
import { and, eq, getTableColumns, sql, type SQL } from 'drizzle-orm'
import { db } from '@/lib/db'
import { recoveryLeads, sacAuditEvents, settings } from '@/lib/db/schema'
import { sacSqlRows } from '@/lib/sac-pending-rules'
import { inferPipelineStage, type PipelineStageInput } from '@/lib/pipeline-stage'

export const PIPELINE_STAGE_EVENT = 'pipeline_stage_changed'
export type PipelineStageVia = 'kanban' | 'inbox'

const DEFAULT_LABELS: Record<string, string> = {
  novo_contato: 'Novo Contato', em_atendimento: 'Em Atendimento', qualificado: 'Qualificado', agendado: 'Agendado / Reserva',
  compareceu: 'Compareceu', fechado: 'Fechado / Ganho', perdido: 'Perdido',
}

/** De/para quando a gravação mudou a etapa EFETIVA (a mesma que o Kanban mostra); senão null. */
export function pipelineStageChange(before: PipelineStageInput, update: { pipelineStage?: unknown }): { from: string; to: string } | null {
  if (typeof update.pipelineStage !== 'string' || !update.pipelineStage) return null
  const from = inferPipelineStage(before)
  return from === update.pipelineStage ? null : { from, to: update.pipelineStage }
}

export function stageLabel(id: string, columns: unknown): string {
  if (Array.isArray(columns)) {
    const column = columns.find(c => c && typeof c === 'object' && (c as { id?: unknown }).id === id) as { label?: unknown } | undefined
    if (column && typeof column.label === 'string' && column.label.trim()) return column.label.trim().slice(0, 60)
  }
  return DEFAULT_LABELS[id] ?? id.slice(0, 60)
}

/** Nome de exibição do autor no evento: nunca o e-mail da conta (o id fica em actor_id). */
export function auditActorName(name: string | null | undefined): string {
  const text = typeof name === 'string' ? name.trim() : ''
  return !text || text.includes('@') ? 'Atendente' : text.slice(0, 120)
}

type LeadRow = typeof recoveryLeads.$inferSelect
type LeadSet = Parameters<ReturnType<typeof db.update<typeof recoveryLeads>>['set']>[0]

/**
 * Grava o lead e, se a etapa efetiva mudou, o evento de etapa na MESMA query
 * (CTE: o UPDATE e o INSERT do evento commitam ou falham juntos).
 * - A gravação só vale na versão esperada (`expectedVersion`); quem chama
 *   deve somar 1 em context_version no `set`, e o evento leva a versão
 *   gravada (expectedVersion + 1) para o Histórico correlacionar.
 * - Com mudança de etapa, o UPDATE também exige que os campos que definem a
 *   etapa de origem (pipeline_stage, status, event_type, priority) sejam os
 *   mesmos da leitura: o "de" do evento é o da própria gravação. Se outra
 *   rota (sem versão) mexeu na etapa entre a leitura e o UPDATE, nada é
 *   gravado e quem chama devolve 409.
 * Devolve lead null quando nada foi gravado (conflito).
 */
export async function updateLeadWithStageAudit(input: {
  companyId: number
  leadId: number
  before: PipelineStageInput
  set: LeadSet
  expectedVersion: number
  actorId: string | null
  actorName: string | null
  via: PipelineStageVia
}): Promise<{ lead: LeadRow | null; stageChange: { from: string; to: string } | null }> {
  const { companyId, leadId, before, expectedVersion } = input
  const stageChange = pipelineStageChange(before, input.set as { pipelineStage?: unknown })
  const sameVersion = and(
    eq(recoveryLeads.id, leadId),
    eq(recoveryLeads.companyId, companyId),
    sql`coalesce(${recoveryLeads.contextVersion}, 1) = ${expectedVersion}`,
  )
  if (!stageChange) {
    const [lead] = await db.update(recoveryLeads).set(input.set).where(sameVersion).returning()
    return { lead: lead ?? null, stageChange: null }
  }
  const sameStageInputs = and(
    sameVersion,
    sql`${recoveryLeads.pipelineStage} is not distinct from ${before.pipelineStage ?? null}::text`,
    sql`${recoveryLeads.status} is not distinct from ${before.status ?? null}::text`,
    sql`${recoveryLeads.eventType} is not distinct from ${before.eventType ?? null}::text`,
    sql`${recoveryLeads.priority} is not distinct from ${before.priority ?? null}::integer`,
  )
  const [setting] = await db.select({ columns: settings.pipelineColumns }).from(settings).where(eq(settings.companyId, companyId))
  const columns = setting?.columns ?? null
  const payload = {
    from: stageChange.from, to: stageChange.to,
    fromLabel: stageLabel(stageChange.from, columns), toLabel: stageLabel(stageChange.to, columns),
    via: input.via, contextVersion: expectedVersion + 1,
  }
  // O Drizzle já põe a subconsulta entre parênteses: `with upd as ${update}`.
  // A linha devolvida é a do próprio UPDATE...RETURNING (fatia 3.2): um SELECT
  // depois podia pegar a versão de outra gravação.
  const update = db.update(recoveryLeads).set(input.set).where(sameStageInputs).returning()
  const rows = sacSqlRows(await db.execute(sql`
    with upd as ${update},
    ev as (
      insert into ${sacAuditEvents} (company_id, lead_id, type, actor_type, actor_id, actor_name, payload)
      select ${companyId}::integer, upd.id, ${PIPELINE_STAGE_EVENT}::text, 'human', ${input.actorId}::text, ${auditActorName(input.actorName)}::text, ${JSON.stringify(payload)}::jsonb
      from upd
      returning id
    )
    select upd.* from upd
  `))
  if (!rows.length) return { lead: null, stageChange }
  return { lead: leadFromRawRow(rows[0]), stageChange }
}

/** Linha crua (nomes das colunas) do recovery_leads para o formato do Drizzle, com a mesma conversão de tipos. */
export function leadFromRawRow(row: Record<string, unknown>): LeadRow {
  const out: Record<string, unknown> = {}
  for (const [key, column] of Object.entries(getTableColumns(recoveryLeads))) {
    const value = row[column.name]
    if (value === null || value === undefined) out[key] = null
    else if (value instanceof Date) out[key] = value
    else out[key] = column.mapFromDriverValue(value)
  }
  return out as LeadRow
}

/**
 * Para escritores de etapa que não usam versão (Hermes, Leads, API v1,
 * sync-agents): soma 1 em context_version NA MESMA gravação quando a etapa
 * gravada ou o status mudam de fato. Assim um card aberto antes recebe 409 em
 * vez de sobrescrever. Gravação repetida com os mesmos valores não mexe na versão.
 * Devolve undefined quando a gravação não toca etapa nem status.
 */
export function contextVersionBumpOnStageChange(next: { pipelineStage?: unknown; status?: unknown }): SQL | undefined {
  const changes: SQL[] = []
  if (next.pipelineStage !== undefined) changes.push(sql`${recoveryLeads.pipelineStage} is distinct from ${next.pipelineStage === null ? null : String(next.pipelineStage)}::text`)
  if (next.status !== undefined) changes.push(sql`${recoveryLeads.status} is distinct from ${next.status === null ? null : String(next.status)}::text`)
  if (!changes.length) return undefined
  return sql`case when ${sql.join(changes, sql` or `)} then coalesce(${recoveryLeads.contextVersion}, 1) + 1 else ${recoveryLeads.contextVersion} end`
}
