// Dados REAIS da tela Início. Consultas finas (poucas linhas, tudo filtrado por empresa) e sem nenhuma das consultas pesadas
// do Dashboard completo. Cada conceito reaproveita a definição que o resto do SAC já usa:
//  - "esperando resposta": a ÚLTIMA mensagem da conversa é do cliente (mesma leitura do Inbox, `lastDirection`), mais: o robô
//    está pausado, o caso foi passado a uma pessoa (sac_case_state transbordo/em_atendimento) ou já passou o tempo em que o
//    robô responderia (BOT_GRACE_MS). Caso resolvido e quem pediu para parar de receber ficam de fora. Resposta nossa que
//    falhou (send_state = failed) não conta como resposta.
//  - "lead novo": lead criado no período, que não é evento de checkout e em que a pessoa de fato mandou mensagem.
//  - "consulta": appointment_mirror pela mesma regra do Dashboard do Dr. Lucas (data da consulta no período, sem cancelada).
//  - "boleto esperando": recovery_leads de boleto não resolvido (BOLETO_CLOSED_LEAD_STATUSES em home-view.ts: pago, perdido,
//    cancelado...). 'completed' (fim da sequência de mensagens, "Sem conversão") e 'in_progress' (cron na 1ª mensagem) CONTINUAM
//    esperando enquanto o boleto estiver no prazo.
//
// Diferença conhecida em relação ao Inbox: aqui só contam mensagens ligadas ao lead (lead_id). O Inbox também mostra conversas
// cujas mensagens chegaram sem lead_id e são casadas pelo telefone (inbox-conversations.ts, latestMessageByPhone). Incluí-las
// aqui exigiria dirigir a consulta pelos leads da empresa inteira (ou juntar duas fontes) com o telefone normalizado dos dois
// lados; o índice funcional existe só do lado das mensagens. Por isso ficam de fora, e um teste fixa essa fronteira.
//  - "recuperado pelas mensagens": `recoveredLeadStatsSelect` (lead-stats.ts), a mesma expressão do Dashboard.
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, notInArray, or, sql } from 'drizzle-orm'
import type { db as productionDatabase } from '@/lib/db'
import { appointmentMirror, messageJobs, recoveryLeads, settings, whatsappMessages } from '@/lib/db/schema'
import { recoveredLeadStatsSelect } from './lead-stats'
import { homeLayoutFromRow, type HomeLayout } from './home-layout'
import {
  BOLETO_CLOSED_LEAD_STATUSES,
  BOLETO_NO_EXPIRY_DAYS,
  BOT_GRACE_MS,
  TIMELINE_LIMIT,
  WAITING_WINDOW_DAYS,
  brtDayKey,
  isAdOrigin,
  resolveHomePeriod,
  type HomePeriod,
  type HomePeriodParams,
  type TimelineEvent,
} from './home-view'

export type HomeDatabase = typeof productionDatabase

export const WAITING_LIST_LIMIT = 5
export const BOLETO_LIST_LIMIT = 5

/** Eventos que são compra ou tentativa de compra de um checkout: não são "alguém que chamou". */
const CHECKOUT_EVENT_TYPES = ['boleto', 'pix', 'carrinho_abandonado', 'cartao_recusado', 'compra_aprovada', 'disputa']

const CLOSED_PIPELINE_STAGES = ['perdido', 'cancelado', 'fechado', 'contrato_fechado']

export interface WaitingPerson {
  leadId: number
  name: string | null
  phone: string
  channel: string | null
  lastMessage: string | null
  lastMessageType: string | null
  waitingSince: Date
}

export interface AtendimentoHomeData {
  waitingTotal: number
  waiting: WaitingPerson[]
  newLeads: number
  /** true quando a empresa tem agenda (alguma consulta no espelho); senão o terceiro cartão mostra quem mandou mensagem. */
  hasAgenda: boolean
  appointments: number
  contacted: number
  timeline: TimelineEvent[]
}

export interface BoletoItem {
  leadId: number
  name: string | null
  phone: string
  productName: string | null
  valueCents: number | null
  createdAt: Date
  expiry: Date | null
}

export interface VendasHomeData {
  boletosTotal: number
  boletos: BoletoItem[]
  purchases: number
  recoveredCents: number
  timeline: TimelineEvent[]
}

export type HomeStartData =
  | { layout: 'atendimento'; period: HomePeriod; now: Date; data: AtendimentoHomeData }
  | { layout: 'vendas'; period: HomePeriod; now: Date; data: VendasHomeData }

/** Limites do período em horário de Brasília, o mesmo corte que o Dashboard usa. */
export function periodBounds(period: { from: string; to: string }): { fromDate: Date; toDate: Date } {
  return {
    fromDate: new Date(`${period.from}T00:00:00-03:00`),
    toDate: new Date(`${period.to}T23:59:59.999-03:00`),
  }
}

/** Lê só a escolha de tela inicial da empresa (uma consulta pequena). Nulo = tela de sempre. */
export async function loadHomeLayout(database: HomeDatabase, companyId: number): Promise<HomeLayout | null> {
  const [row] = await database
    .select({ homeLayout: settings.homeLayout })
    .from(settings)
    .where(eq(settings.companyId, companyId))
    .limit(1)
  return homeLayoutFromRow(row?.homeLayout)
}

// ───────────────────────── Atendimento ─────────────────────────

export async function loadAtendimentoHome(
  database: HomeDatabase,
  input: { companyId: number; period: { from: string; to: string }; now: Date },
): Promise<AtendimentoHomeData> {
  const { companyId, now } = input
  const { fromDate, toDate } = periodBounds(input.period)
  const since = new Date(now.getTime() - WAITING_WINDOW_DAYS * 24 * 60 * 60 * 1000)
  const graceCutoff = new Date(now.getTime() - BOT_GRACE_MS)

  // Última mensagem de cada conversa (só as que contam como histórico: do cliente, ou nossas que não falharam).
  const lastMessage = database
    .selectDistinctOn([whatsappMessages.leadId], {
      leadId: whatsappMessages.leadId,
      direction: whatsappMessages.direction,
      content: whatsappMessages.content,
      messageType: whatsappMessages.messageType,
      at: whatsappMessages.createdAt,
    })
    .from(whatsappMessages)
    .where(and(
      eq(whatsappMessages.companyId, companyId),
      isNotNull(whatsappMessages.leadId),
      gte(whatsappMessages.createdAt, since),
      or(
        eq(whatsappMessages.direction, 'inbound'),
        and(eq(whatsappMessages.direction, 'outbound'), sql`coalesce(${whatsappMessages.sendState}, '') <> 'failed'`),
      ),
    ))
    .orderBy(whatsappMessages.leadId, desc(whatsappMessages.createdAt), desc(whatsappMessages.id))
    .as('home_last_message')

  const personReachedOut = sql`exists (
    select 1 from ${whatsappMessages}
    where ${whatsappMessages.leadId} = ${recoveryLeads.id}
      and ${whatsappMessages.companyId} = ${recoveryLeads.companyId}
      and ${whatsappMessages.direction} = 'inbound'
  )`
  const newLeadsWhere = and(
    eq(recoveryLeads.companyId, companyId),
    gte(recoveryLeads.createdAt, fromDate),
    lte(recoveryLeads.createdAt, toDate),
    notInArray(sql`lower(coalesce(${recoveryLeads.eventType}, ''))`, CHECKOUT_EVENT_TYPES),
    personReachedOut,
  )

  const [waitingRows, newLeadRows, [agenda], [contactedRow], purchaseRows, sentRows] = await Promise.all([
    database
      .select({
        leadId: recoveryLeads.id,
        name: recoveryLeads.name,
        phone: recoveryLeads.phone,
        channel: recoveryLeads.channel,
        content: lastMessage.content,
        messageType: lastMessage.messageType,
        at: lastMessage.at,
        total: sql<number>`cast(count(*) over () as int)`,
      })
      .from(lastMessage)
      .innerJoin(recoveryLeads, and(eq(recoveryLeads.id, lastMessage.leadId), eq(recoveryLeads.companyId, companyId)))
      .where(and(
        eq(lastMessage.direction, 'inbound'),
        sql`coalesce(${recoveryLeads.sacCaseState}, 'aberto') <> 'resolvido'`,
        sql`coalesce(${recoveryLeads.whatsappConsentStatus}, 'unknown') <> 'opted_out'`,
        or(
          eq(recoveryLeads.botPaused, true),
          inArray(recoveryLeads.sacCaseState, ['transbordo', 'em_atendimento']),
          lte(lastMessage.at, graceCutoff),
        ),
      ))
      .orderBy(asc(lastMessage.at), asc(recoveryLeads.id))
      .limit(WAITING_LIST_LIMIT),

    database
      .select({
        leadId: recoveryLeads.id,
        name: recoveryLeads.name,
        phone: recoveryLeads.phone,
        channel: recoveryLeads.channel,
        trackingSource: recoveryLeads.trackingSource,
        utmMedium: recoveryLeads.utmMedium,
        platform: recoveryLeads.platform,
        eventType: recoveryLeads.eventType,
        at: recoveryLeads.createdAt,
        total: sql<number>`cast(count(*) over () as int)`,
      })
      .from(recoveryLeads)
      .where(newLeadsWhere)
      .orderBy(desc(recoveryLeads.createdAt), desc(recoveryLeads.id))
      .limit(TIMELINE_LIMIT),

    database
      .select({
        total: sql<number>`cast(count(*) as int)`,
        inPeriod: sql<number>`cast(count(*) filter (where ${and(
          gte(appointmentMirror.consultationAt, fromDate),
          lte(appointmentMirror.consultationAt, toDate),
          isNull(appointmentMirror.cancelledAt),
          sql`lower(trim(${appointmentMirror.status})) not in ('cancelado', 'cancelada', 'cancelled')`,
        )}) as int)`,
      })
      .from(appointmentMirror)
      .where(eq(appointmentMirror.companyId, companyId)),

    database
      .select({ total: sql<number>`cast(count(distinct ${whatsappMessages.leadId}) as int)` })
      .from(whatsappMessages)
      .where(and(
        eq(whatsappMessages.companyId, companyId),
        eq(whatsappMessages.direction, 'inbound'),
        isNotNull(whatsappMessages.leadId),
        gte(whatsappMessages.createdAt, fromDate),
        lte(whatsappMessages.createdAt, toDate),
      )),

    loadPurchaseEvents(database, companyId, fromDate, toDate),
    loadSentMessageEvents(database, companyId, fromDate, toDate),
  ])

  const timeline: TimelineEvent[] = [
    ...newLeadRows.flatMap((row): TimelineEvent[] => row.at
      ? [{
          kind: 'lead_new', at: row.at, leadId: row.leadId, name: row.name, phone: row.phone, channel: row.channel,
          fromAd: isAdOrigin({ trackingSource: row.trackingSource, utmMedium: row.utmMedium, platform: row.platform, eventType: row.eventType, channel: row.channel }),
        }]
      : []),
    ...purchaseRows,
    ...sentRows,
  ]

  return {
    waitingTotal: Number(waitingRows[0]?.total ?? 0),
    waiting: waitingRows.flatMap((row): WaitingPerson[] => row.at
      ? [{ leadId: row.leadId, name: row.name, phone: row.phone, channel: row.channel, lastMessage: row.content, lastMessageType: row.messageType, waitingSince: row.at }]
      : []),
    newLeads: Number(newLeadRows[0]?.total ?? 0),
    hasAgenda: Number(agenda?.total ?? 0) > 0,
    appointments: Number(agenda?.inPeriod ?? 0),
    contacted: Number(contactedRow?.total ?? 0),
    timeline,
  }
}

// ───────────────────────── Vendas por checkout ─────────────────────────

export async function loadVendasHome(
  database: HomeDatabase,
  /** `listLimit` só existe para os testes conferirem a regra inteira; a tela usa BOLETO_LIST_LIMIT. */
  input: { companyId: number; period: { from: string; to: string }; now: Date; listLimit?: number },
): Promise<VendasHomeData> {
  const { companyId, now } = input
  const { fromDate, toDate } = periodBounds(input.period)
  const todayKey = brtDayKey(now)
  const noExpirySince = new Date(now.getTime() - BOLETO_NO_EXPIRY_DAYS * 24 * 60 * 60 * 1000)

  // Boleto ainda esperando pagamento. Com vencimento no banco: vale até o fim do dia do vencimento (horário de Brasília).
  // Sem vencimento: só os gerados há pouco tempo, para um boleto antigo e esquecido não inflar o número.
  const boletoWaitingWhere = and(
    eq(recoveryLeads.companyId, companyId),
    sql`lower(coalesce(${recoveryLeads.eventType}, '')) = 'boleto'`,
    sql`lower(coalesce(${recoveryLeads.status}, 'pending')) not in (${sql.join(BOLETO_CLOSED_LEAD_STATUSES.map(value => sql`${value}`), sql`, `)})`,
    sql`lower(coalesce(${recoveryLeads.pipelineStage}, '')) not in (${sql.join(CLOSED_PIPELINE_STAGES.map(value => sql`${value}`), sql`, `)})`,
    or(
      and(isNotNull(recoveryLeads.boletoExpiry), sql`(${recoveryLeads.boletoExpiry} at time zone 'UTC' at time zone 'America/Sao_Paulo')::date >= ${todayKey}::date`),
      and(isNull(recoveryLeads.boletoExpiry), gte(recoveryLeads.createdAt, noExpirySince)),
    ),
    // Quem já comprou (mesmo telefone, compra depois do boleto) não está mais esperando: a mesma regra dos webhooks de checkout.
    sql`not exists (
      select 1 from recovery_leads paid
      where paid.company_id = ${recoveryLeads.companyId}
        and paid.phone = ${recoveryLeads.phone}
        and lower(coalesce(paid.event_type, '')) = 'compra_aprovada'
        and paid.created_at >= ${recoveryLeads.createdAt}
    )`,
  )

  const [boletoRows, [purchaseCount], [recovered], purchaseEvents, sentEvents] = await Promise.all([
    database
      .select({
        leadId: recoveryLeads.id,
        name: recoveryLeads.name,
        phone: recoveryLeads.phone,
        productName: recoveryLeads.productName,
        valueCents: recoveryLeads.productValue,
        createdAt: recoveryLeads.createdAt,
        expiry: recoveryLeads.boletoExpiry,
        total: sql<number>`cast(count(*) over () as int)`,
      })
      .from(recoveryLeads)
      .where(boletoWaitingWhere)
      .orderBy(asc(recoveryLeads.boletoExpiry), desc(recoveryLeads.createdAt), desc(recoveryLeads.id))
      .limit(input.listLimit ?? BOLETO_LIST_LIMIT),

    database
      .select({ total: sql<number>`cast(count(*) as int)` })
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        sql`lower(coalesce(${recoveryLeads.eventType}, '')) = 'compra_aprovada'`,
        gte(recoveryLeads.createdAt, fromDate),
        lte(recoveryLeads.createdAt, toDate),
      )),

    // Mesma janela do Dashboard (data de criação do evento) e mesma expressão de "recuperado".
    database
      .select(recoveredLeadStatsSelect())
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        gte(recoveryLeads.createdAt, fromDate),
        lte(recoveryLeads.createdAt, toDate),
      )),

    loadPurchaseEvents(database, companyId, fromDate, toDate),
    loadSentMessageEvents(database, companyId, fromDate, toDate),
  ])

  return {
    boletosTotal: Number(boletoRows[0]?.total ?? 0),
    boletos: boletoRows.flatMap((row): BoletoItem[] => row.createdAt
      ? [{ leadId: row.leadId, name: row.name, phone: row.phone, productName: row.productName, valueCents: row.valueCents, createdAt: row.createdAt, expiry: row.expiry }]
      : []),
    purchases: Number(purchaseCount?.total ?? 0),
    recoveredCents: Number(recovered?.recoveredValueCents ?? 0),
    timeline: [...purchaseEvents, ...sentEvents],
  }
}

// ───────────────────────── Eventos da linha do tempo (comuns às duas telas) ─────────────────────────

async function loadPurchaseEvents(database: HomeDatabase, companyId: number, fromDate: Date, toDate: Date): Promise<TimelineEvent[]> {
  const rows = await database
    .select({
      leadId: recoveryLeads.id,
      name: recoveryLeads.name,
      phone: recoveryLeads.phone,
      productName: recoveryLeads.productName,
      at: recoveryLeads.createdAt,
    })
    .from(recoveryLeads)
    .where(and(
      eq(recoveryLeads.companyId, companyId),
      sql`lower(coalesce(${recoveryLeads.eventType}, '')) = 'compra_aprovada'`,
      gte(recoveryLeads.createdAt, fromDate),
      lte(recoveryLeads.createdAt, toDate),
    ))
    .orderBy(desc(recoveryLeads.createdAt), desc(recoveryLeads.id))
    .limit(TIMELINE_LIMIT)
  return rows.flatMap((row): TimelineEvent[] => row.at
    ? [{ kind: 'purchase', at: row.at, leadId: row.leadId, name: row.name, phone: row.phone, productName: row.productName }]
    : [])
}

/** Mensagens de venda enviadas pelo sistema (sequências e automações). Disparo em massa fica de fora: seriam centenas de linhas iguais. */
async function loadSentMessageEvents(database: HomeDatabase, companyId: number, fromDate: Date, toDate: Date): Promise<TimelineEvent[]> {
  const rows = await database
    .select({
      leadId: recoveryLeads.id,
      name: recoveryLeads.name,
      phone: recoveryLeads.phone,
      leadEvent: recoveryLeads.eventType,
      at: messageJobs.sentAt,
    })
    .from(messageJobs)
    .innerJoin(recoveryLeads, and(eq(messageJobs.leadId, recoveryLeads.id), eq(recoveryLeads.companyId, companyId)))
    .where(and(
      eq(messageJobs.status, 'sent'),
      isNull(messageJobs.massDispatchBatchId),
      gte(messageJobs.sentAt, fromDate),
      lte(messageJobs.sentAt, toDate),
    ))
    .orderBy(desc(messageJobs.sentAt), desc(messageJobs.id))
    .limit(TIMELINE_LIMIT)
  return rows.flatMap((row): TimelineEvent[] => row.at
    ? [{ kind: 'message_sent', at: row.at, leadId: row.leadId, name: row.name, phone: row.phone, leadEvent: row.leadEvent }]
    : [])
}

// ───────────────────────── Ponto de entrada da página ─────────────────────────

export async function loadHomeStart(
  database: HomeDatabase,
  input: { layout: HomeLayout; companyId: number; params: HomePeriodParams; now?: Date },
): Promise<HomeStartData> {
  const now = input.now ?? new Date()
  const period = resolveHomePeriod(input.params, now)
  if (input.layout === 'vendas') {
    return { layout: 'vendas', period, now, data: await loadVendasHome(database, { companyId: input.companyId, period, now }) }
  }
  return { layout: 'atendimento', period, now, data: await loadAtendimentoHome(database, { companyId: input.companyId, period, now }) }
}
