// SQL da ordenação da lista de Leads (fatias 3 e 3.1). Só colunas de uma lista
// fechada, sempre com desempate por id.
// "Último contato" = a última mensagem do lead com a MESMA regra do Histórico
// (lead-origin-loader.ts): recebida, ou enviada sem send_state ou com estado
// que prova aceite (envio que falhou não conta); vínculo por lead_id ou
// legado pelo telefone (sem lead_id, telefone de 10 a 15 dígitos, mesmo
// canal). Só conta mensagem até `asOf` (início da listagem), o que mantém a
// paginação estável. Sai em ISO UTC ("...Z"): a coluna é timestamp sem fuso
// gravado em UTC e, sem o Z, o navegador lia como hora local. Editar o card não
// conta como contato. Lead sem mensagem fica por último.
import { sql, type SQL } from 'drizzle-orm'
import { recoveryLeads } from '@/lib/db/schema'
import { OUTBOUND_EVIDENCE_STATES } from '@/lib/email/brevo-history'
import type { LeadSort, LeadSortField } from '@/lib/lead-list-sort'

/** Nome da coluna de "Último contato" no SELECT; o ORDER BY usa o mesmo nome (calcula uma vez por linha). */
export const LAST_CONTACT_ALIAS = 'last_contact_at'

// Colunas da tabela externa com nome qualificado À MÃO: no SELECT o Drizzle
// escreve "company_id" sem tabela e, dentro da subconsulta, isso viraria
// m.company_id (comparação consigo mesma). Pego pelo teste PGlite.
const R = {
  companyId: sql.raw('"recovery_leads"."company_id"'),
  id: sql.raw('"recovery_leads"."id"'),
  phone: sql.raw('"recovery_leads"."phone"'),
  channel: sql.raw('"recovery_leads"."channel"'),
}
const SENT_EVIDENCE = sql.join(OUTBOUND_EVIDENCE_STATES.map(state => sql`${state}`), sql`, `)
const COUNTS = sql`(m.direction = 'inbound' or (m.direction = 'outbound' and (m.send_state is null or m.send_state in (${SENT_EVIDENCE}))))`
const LEGACY = sql`m.lead_id is null and length(regexp_replace(coalesce(${R.phone}, ''), '\\D', '', 'g')) between 10 and 15 and coalesce(m.channel, 'whatsapp') = coalesce(${R.channel}, 'whatsapp')`

/** Último contato até `asOf`, em ISO UTC. Cada ramo usa índice existente ((company_id, lead_id) e (company_id, phone)). */
export function lastContactAtSql(asOf: Date): SQL<string | null> {
  const until = sql`(${asOf.toISOString()}::timestamptz at time zone 'UTC')`
  const branch = (link: SQL) => sql`select max(m.created_at) as at from whatsapp_messages m where m.company_id = ${R.companyId} and ${link} and ${COUNTS} and m.created_at <= ${until}`
  return sql<string | null>`(select to_char(max(x.at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') from (
    ${branch(sql`m.lead_id = ${R.id}`)}
    union all ${branch(sql`m.phone = ${R.phone} and ${LEGACY}`)}
    union all ${branch(sql`m.phone = regexp_replace(${R.phone}, '\\D', '', 'g') and ${LEGACY}`)}
  ) x)`
}

function expressionFor(field: Exclude<LeadSortField, 'last_contact'>): SQL {
  switch (field) {
    case 'name': return sql`lower(nullif(btrim(${recoveryLeads.name}), ''))`
    case 'value': return sql`${recoveryLeads.productValue}`
    case 'status': return sql`${recoveryLeads.status}`
    default: return sql`${recoveryLeads.createdAt}`
  }
}

/**
 * ORDER BY da lista: vazio sempre por último, desempate por id na mesma direção.
 * Para "Último contato" o SELECT precisa trazer lastContactAtSql(...).as(LAST_CONTACT_ALIAS);
 * o texto ISO de formato fixo ordena igual à data.
 */
export function leadOrderBy(sort: LeadSort): SQL[] {
  // Padrão de antes (created_at desc, nulos primeiro como o Postgres faz) + desempate.
  if (sort.field === 'created' && sort.dir === 'desc') return [sql`${recoveryLeads.createdAt} desc`, sql`${recoveryLeads.id} desc`]
  const dir = sort.dir === 'asc' ? sql`asc` : sql`desc`
  const expression = sort.field === 'last_contact' ? sql.raw(`"${LAST_CONTACT_ALIAS}"`) : expressionFor(sort.field)
  return [sql`${expression} ${dir} nulls last`, sql`${recoveryLeads.id} ${dir}`]
}
