import { eq, sql, type SQL } from 'drizzle-orm'
import type { db as productionDatabase } from '../db'
import { recoveryLeads, settings, whatsappMessages } from '../db/schema'
import { isClosedPipelineStage } from '../column-semantics'

export type DashboardBusinessModel = 'gramado' | 'lucas' | 'agencia' | 'infoproduto'

export function gramadoDashboardCardCounts(stats: { fechadosTotal?: number | null } | null | undefined) {
  const businessWon = stats?.fechadosTotal ?? 0

  // O funil executivo do Gramado e cumulativo: uma reserva ganha continua
  // contando em Reserva Confirmada e em Compareceu. A origem historica so
  // consegue materializar esses registros como pipeline_stage='agendado',
  // portanto os dois cards devem consumir a metrica central de negocio ganho.
  return {
    reservaConfirmada: businessWon,
    compareceu: businessWon,
  }
}

const statusLower = sql`lower(coalesce(${recoveryLeads.status}, ''))`
const stageLower = sql`lower(coalesce(${recoveryLeads.pipelineStage}, ''))`
const eventLower = sql`lower(coalesce(${recoveryLeads.eventType}, ''))`

// Subqueries correlacionadas (uma linha por lead, sem join que multiplica
// contagem): usadas para reproduzir o funil de ENGAJAMENTO do painel nativo
// do Hermes ("Responderam", "Avançaram") a partir do historico real de
// mensagens em whatsapp_messages, nunca do status/pipeline_stage do CRM.
const leadRespondedExistsSql = sql`exists (
  select 1 from ${whatsappMessages}
  where ${whatsappMessages.leadId} = ${recoveryLeads.id}
    and ${whatsappMessages.companyId} = ${recoveryLeads.companyId}
    and ${whatsappMessages.direction} = 'inbound'
)`
const leadMessageCountSql = sql`(
  select count(*) from ${whatsappMessages}
  where ${whatsappMessages.leadId} = ${recoveryLeads.id}
    and ${whatsappMessages.companyId} = ${recoveryLeads.companyId}
)`

// Venda direta (modelo infoproduto/checkout): compra aprovada para a qual
// NAO existia, no mesmo telefone da mesma empresa, um evento de abandono
// (boleto pendente, pix, carrinho abandonado, cartao recusado) criado ATE a
// data desta aprovacao. O corte por created_at <= evita classificar como
// "recuperada" uma venda direta que so por coincidencia tem, no MESMO
// telefone, um abandono de carrinho de uma compra totalmente diferente
// acontecido DEPOIS dela (mesmo criterio por telefone que os webhooks
// zouti/hotmart/kiwify/greenn ja usam para marcar o lead pendente como
// convertido, ver `leadsToCancel` em src/app/api/webhooks/*\/[slug]/route.ts).
// Junto com "Receita Recuperada", os dois cobrem 100% das vendas aprovadas
// do periodo, sem sobrepor uma a outra.
const noRecoveryHistoryForPhoneSql = sql`not exists (
  select 1 from recovery_leads rl2
  where rl2.company_id = ${recoveryLeads.companyId}
    and rl2.phone = ${recoveryLeads.phone}
    and lower(coalesce(rl2.event_type, '')) in ('boleto', 'pix', 'carrinho_abandonado', 'cartao_recusado')
    and rl2.created_at <= ${recoveryLeads.createdAt}
)`

export function resolveDashboardBusinessModel(slug: string): DashboardBusinessModel {
  if (slug.includes('gramado')) return 'gramado'
  if (slug.includes('lucas')) return 'lucas'
  if (slug.includes('autonomia') || slug.includes('casal') || slug.includes('gastao')) return 'agencia'
  return 'infoproduto'
}

// Ids de coluna que o Pipeline da empresa trata como GANHO pelo TÍTULO (critério único do SAC, `column-semantics.ts`, o mesmo do
// Analytics e do evento de Fechamento). Existe porque o título da coluna é livre por empresa: nas empresas importadas do CRM antigo
// os ids são `contrato-fechado`, `fechou-contrato`, `fechado-2`, e a lista fixa ('fechado', 'contrato_fechado') contava 0 ganhos
// (Wagner, Cristina, Ernesto, Casal, Esmalteria, 30/12/2026). A lista SOMA à fixa, nunca a substitui, e só vale para os modelos
// 'agencia' e 'infoproduto': 'gramado' e 'lucas' têm funil próprio e seguem exatamente como eram.
export function dashboardWonStageIds(pipelineColumns: unknown): string[] {
  if (!Array.isArray(pipelineColumns)) return []
  const ids = new Set<string>()
  for (const column of pipelineColumns) {
    const id = column && typeof column === 'object' ? (column as { id?: unknown }).id : null
    if (typeof id !== 'string' || !id.trim()) continue
    if (isClosedPipelineStage(id, pipelineColumns)) ids.add(id.trim().toLowerCase())
  }
  return [...ids]
}

/** Lê as colunas do Pipeline da empresa e devolve os ids de ganho por título. Sem linha em settings: lista vazia (só os ids fixos). */
export async function loadDashboardWonStageIds(database: typeof productionDatabase, companyId: number): Promise<string[]> {
  const [row] = await database
    .select({ pipelineColumns: settings.pipelineColumns })
    .from(settings)
    .where(eq(settings.companyId, companyId))
    .limit(1)
  return dashboardWonStageIds(row?.pipelineColumns)
}

const NATIVE_WON_STAGE_IDS = ['fechado', 'contrato_fechado']

function stageInList(ids: readonly string[]): SQL {
  return sql`${stageLower} in (${sql.join(ids.map(id => sql`${id}`), sql`, `)})`
}

/** Ids nativos de ganho mais os de título (só 'agencia' e 'infoproduto'); sem repetir. */
function wonStageIdsFor(model: DashboardBusinessModel, extraWonStageIds: readonly string[]): string[] {
  if (model === 'gramado' || model === 'lucas') return NATIVE_WON_STAGE_IDS
  return [...new Set([...NATIVE_WON_STAGE_IDS, ...extraWonStageIds.map(id => id.toLowerCase())])]
}

export function dashboardFunnelStageSql(model: DashboardBusinessModel, extraWonStageIds: readonly string[] = []): SQL<string> {
  const wonStages = wonStageIdsFor(model, extraWonStageIds)
  if (model === 'gramado') {
    return sql<string>`case
      when ${stageLower} in ('compareceu', 'cliente_compareceu') or ${statusLower} in ('compareceu', 'cliente compareceu') or ${eventLower} in ('compareceu') then 'compareceu'
      when ${stageLower} in ('perdido', 'cancelado') or ${statusLower} in ('perdido', 'cancelado') then 'perdido'
      when ${statusLower} in ('reserva confirmada', 'reserva_confirmada', 'completed') or ${stageLower} in ('fechado', 'contrato_fechado', 'reserva_confirmada', 'reserva confirmada', 'reserva_agendada') or ${eventLower} in ('reserva_confirmada', 'reserva confirmada') then 'fechado'
      when ${stageLower} = 'agendado' or ${eventLower} = 'agendado' then 'agendado'
      when ${stageLower} in ('proposta', 'proposta_enviada', 'negociacao', 'cardapio', 'cardapio_pacote') or ${statusLower} in ('cardapio / pacote', 'cardápio / pacote', 'cardapio_pacote') then 'proposta'
      when ${stageLower} in ('qualificado', 'duvida', 'avaliacao', 'data_consultada') or ${statusLower} in ('data consultada', 'data_consultada') then 'qualificado'
      else 'novo_contato'
    end`
  }

  if (model === 'lucas') {
    // 'consulta-agendada' e o id real da coluna customizada do Dr. Lucas
    // (settings.pipelineColumns); 'agendado'/'consulta_agendada' sao os ids
    // legados gravados antes da correcao do sync (ver sync-agents.ts,
    // remapNativeStageToRealColumn). Mantidos os dois para nao perder a
    // metrica de agendamentos/vendas do painel com leads antigos.
    return sql<string>`case
      when ${stageLower} in ('procedimento_realizado', 'compareceu', 'fechado') or ${statusLower} in ('procedimento realizado', 'procedimento_realizado', 'compareceu') or ${eventLower} in ('procedimento_realizado', 'compareceu') then 'fechado'
      when ${stageLower} in ('perdido', 'cancelado') or ${statusLower} in ('perdido', 'cancelado') then 'perdido'
      when ${stageLower} in ('agendado', 'consulta_agendada', 'consulta-agendada', 'reuniao_agendada') or ${statusLower} in ('consulta agendada', 'consulta_agendada', 'agendado') or ${eventLower} in ('agendado', 'agendamento', 'consulta_agendada') then 'agendado'
      when ${stageLower} in ('horario_oferecido', 'horarios_oferecidos', 'proposta') or ${statusLower} in ('horarios oferecidos', 'horários oferecidos', 'horario_oferecido') then 'proposta'
      when ${stageLower} in ('qualificado', 'duvida', 'avaliacao', 'data_consultada') or ${statusLower} in ('duvida de procedimento', 'dúvida de procedimento', 'qualificado') then 'qualificado'
      else 'novo_contato'
    end`
  }

  if (model === 'agencia') {
    return sql<string>`case
      when ${stageLower} in ('perdido', 'cancelado') or ${statusLower} in ('perdido', 'cancelado') then 'perdido'
      when ${stageInList(wonStages)} or ${statusLower} in ('converted', 'completed', 'approved', 'contrato fechado') or ${eventLower} in ('compra_aprovada') then 'fechado'
      when ${stageLower} in ('agendado', 'reuniao_agendada', 'consulta_agendada') or ${eventLower} in ('agendado', 'agendamento') then 'agendado'
      when ${stageLower} in ('proposta', 'proposta_enviada', 'negociacao') then 'proposta'
      when ${stageLower} in ('qualificado', 'duvida', 'avaliacao', 'data_consultada', 'em_atendimento') then 'qualificado'
      else 'novo_contato'
    end`
  }

  return sql<string>`case
    when ${stageLower} in ('perdido', 'cancelado') or ${statusLower} in ('perdido', 'cancelado', 'refunded', 'chargedback') then 'perdido'
    when ${stageInList(wonStages)} or ${statusLower} in ('converted', 'completed', 'approved') or ${eventLower} in ('compra_aprovada') then 'fechado'
    when ${stageLower} in ('agendado', 'reuniao_agendada', 'consulta_agendada') or ${eventLower} in ('agendado', 'agendamento') then 'agendado'
    when ${stageLower} in ('proposta', 'proposta_enviada', 'negociacao') then 'proposta'
    when ${stageLower} in ('qualificado', 'duvida', 'avaliacao', 'data_consultada', 'em_atendimento') or ${eventLower} in ('pix', 'boleto') then 'qualificado'
    else 'novo_contato'
  end`
}

export function dashboardBusinessWonSql(model: DashboardBusinessModel, extraWonStageIds: readonly string[] = []): SQL {
  const stage = dashboardFunnelStageSql(model, extraWonStageIds)

  if (model === 'gramado') return sql`${stage} in ('fechado', 'compareceu')`
  if (model === 'lucas') return sql`${stage} in ('agendado', 'fechado')`
  if (model === 'agencia') return sql`${stage} in ('agendado', 'fechado')`

  // Entre parênteses: quem usa `not ${won}` dentro de um `and(...)` não pode deixar o `or` vazar para fora (antes, o "aguardando
  // abordagem" do infoproduto somava compras aprovadas de OUTRAS empresas, porque `not a or b or c` lê `(not a) or b or c`).
  return sql`(${statusLower} in ('converted', 'completed', 'approved') or ${eventLower} = 'compra_aprovada' or ${stageInList(wonStageIdsFor(model, extraWonStageIds))})`
}

// Definição ÚNICA de "recuperado pelas mensagens": a compra converteu um evento de abandono (boleto, pix, carrinho,
// cartão) DEPOIS de uma mensagem nossa (`converted_from` = "msg_N"). `converted_from` = "webhook" ou nulo é venda que
// aconteceu sem mensagem nossa. O Dashboard e a tela Início usam esta mesma expressão (valor em centavos de product_value).
export function recoveredLeadStatsSelect() {
  return {
    recoveredCount: sql<number>`cast(count(*) filter (where ${statusLower} = 'converted' and ${recoveryLeads.convertedFrom} like 'msg_%' and ${eventLower} in ('boleto','pix','carrinho_abandonado','cartao_recusado')) as int)`,
    recoveredValueCents: sql<number>`cast(coalesce(sum(${recoveryLeads.productValue}) filter (where ${statusLower} = 'converted' and ${recoveryLeads.convertedFrom} like 'msg_%' and ${eventLower} in ('boleto','pix','carrinho_abandonado','cartao_recusado')), 0) as bigint)`,
  }
}

export function dashboardLeadStatsSelect(model: DashboardBusinessModel, extraWonStageIds: readonly string[] = []) {
  const stage = dashboardFunnelStageSql(model, extraWonStageIds)
  const won = dashboardBusinessWonSql(model, extraWonStageIds)
  // Para os modelos conversacionais, "Leads Totais" e o funil de
  // engajamento só podem contar quem foi realmente abordado. Eventos de
  // checkout do infoproduto não passam por first_contact_at e continuam
  // entrando no total mesmo sem conversa.
  const conversationTotalGate = model === 'infoproduto'
    ? sql`true`
    : sql`${recoveryLeads.firstContactAt} is not null`

  return {
    total: sql<number>`cast(count(*) filter (where ${conversationTotalGate}) as int)`,
    aguardandoAbordagem: sql<number>`cast(count(*) filter (where ${recoveryLeads.firstContactAt} is null and not ${won}) as int)`,

    // Funil de engajamento equivalente ao painel nativo do Hermes: conta pelo
    // historico REAL de mensagens (whatsapp_messages), independente do
    // pipeline_stage do CRM. "Avancou" = 4+ mensagens trocadas na conversa.
    respondeuTotal: sql<number>`cast(count(*) filter (where ${conversationTotalGate} and ${leadRespondedExistsSql}) as int)`,
    avancouTotal: sql<number>`cast(count(*) filter (where ${conversationTotalGate} and ${leadMessageCountSql} >= 4) as int)`,
    fechadosTotal: sql<number>`cast(count(*) filter (where ${won}) as int)`,
    valorFechadoCents: sql<number>`cast(coalesce(sum(${recoveryLeads.productValue}) filter (where ${won}), 0) as bigint)`,
    qualificadosTotal: sql<number>`cast(count(*) filter (where ${stage} in ('qualificado', 'agendado', 'proposta', 'fechado', 'compareceu')) as int)`,

    novoContato: sql<number>`cast(count(*) filter (where ${stage} = 'novo_contato') as int)`,
    qualificado: sql<number>`cast(count(*) filter (where ${stage} = 'qualificado') as int)`,
    agendado: sql<number>`cast(count(*) filter (where ${stage} = 'agendado') as int)`,
    proposta: sql<number>`cast(count(*) filter (where ${stage} = 'proposta') as int)`,
    fechado: sql<number>`cast(count(*) filter (where ${stage} = 'fechado') as int)`,
    compareceu: sql<number>`cast(count(*) filter (where ${stage} = 'compareceu') as int)`,
    perdido: sql<number>`cast(count(*) filter (where ${stage} = 'perdido') as int)`,

    // SEM o filtro de firstContactAt: evento de checkout (boleto, pix,
    // carrinho abandonado, cartao recusado, compra aprovada) e um webhook
    // real de pagamento, nao uma conversa. Causa raiz encontrada ao provar
    // esta feature contra producao (Isabela Fanini, company_id=2): NENHUMA
    // linha de compra_aprovada dela tem first_contact_at preenchido (esse
    // campo so e gravado por markLeadContacted, chamado pelos webhooks de
    // WhatsApp/Instagram e pelo envio de mensagem de recuperacao, nunca
    // pelos webhooks de checkout). Com o filtro antigo, TODO o dinheiro do
    // funil de checkout (inclusive o card "Compra Aprovada" que ja existia)
    // ficava zerado sempre que a empresa nao tinha conversa de WhatsApp
    // associada ao evento, mesmo com vendas reais aprovadas na plataforma.
    ...recoveredLeadStatsSelect(),
    boleto: sql<number>`cast(count(*) filter (where ${eventLower} = 'boleto') as int)`,
    pix: sql<number>`cast(count(*) filter (where ${eventLower} = 'pix') as int)`,
    carrinho: sql<number>`cast(count(*) filter (where ${eventLower} = 'carrinho_abandonado') as int)`,
    cartao: sql<number>`cast(count(*) filter (where ${eventLower} = 'cartao_recusado') as int)`,
    aprovada: sql<number>`cast(count(*) filter (where ${eventLower} = 'compra_aprovada') as int)`,
    aprovadaValueCents: sql<number>`cast(coalesce(sum(${recoveryLeads.productValue}) filter (where ${eventLower} = 'compra_aprovada'), 0) as bigint)`,

    directCount: sql<number>`cast(count(*) filter (where ${eventLower} = 'compra_aprovada' and ${noRecoveryHistoryForPhoneSql}) as int)`,
    directValueCents: sql<number>`cast(coalesce(sum(${recoveryLeads.productValue}) filter (where ${eventLower} = 'compra_aprovada' and ${noRecoveryHistoryForPhoneSql}), 0) as bigint)`,
  }
}
