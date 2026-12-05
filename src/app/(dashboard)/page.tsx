export const dynamic = 'force-dynamic'

import { DashboardFocus } from '@/components/dashboard/dashboard-focus'
import { PageHeader } from '@/components/ui/page-header'
import Link from 'next/link'
import { db } from '@/lib/db'
import { appointmentMirror, recoveryLeads, messageJobs, gramadoReservations } from '@/lib/db/schema'
import { eq, count, and, desc, sql, gte, lte, isNull, isNotNull, inArray } from 'drizzle-orm'
import { requireCompany } from '@/lib/auth'
import {
  Users,
  MessageSquare,
  TrendingUp,
  CheckCircle2,
  Receipt,
  QrCode,
  ShoppingCart,
  CreditCard,
  PartyPopper,
  DollarSign,
  ArrowUpRight,
  ArrowUp,
  ArrowDown,
  Sparkles,
  Mail,
  Columns3,
  Clock,
  ThumbsUp,
  Activity,
  Globe,
  Radio,
  ExternalLink,
  Building2,
  Calendar,
  Briefcase,
  Utensils,
  Stethoscope,
  CheckCheck,
} from 'lucide-react'
import { Suspense } from 'react'
import { KanbanBoard, KanbanLead } from '@/components/pipeline/kanban-board'
import PeriodBar from '@/components/shared/PeriodBar'
import { resolvePeriod } from '@/lib/period'
import { cn } from '@/lib/utils'
import { dashboardLeadStatsSelect, gramadoDashboardCardCounts, resolveDashboardBusinessModel, dashboardBusinessWonSql } from '@/lib/dashboard/lead-stats'
import { GRAMADO_VALID_RESERVATION_STATUSES } from '@/lib/dashboard/gramado-reservations'
import { calculateConversionRate } from '@/lib/dashboard/conversion-rate'
import { gramadoInboundConversationInPeriodSql, gramadoMessageCountSql, gramadoReservationInPeriodSql } from '@/lib/dashboard/gramado-conversion'
import { hasDashboardOrigin, loadDashboardOriginPills } from '@/lib/dashboard/origin-pills'
import { inferPipelineStage } from '@/lib/pipeline-stage'
import { loadAgentMetrics } from '@/lib/agent-metrics'
import { HomeStart } from '@/components/dashboard/home/HomeStart'
import { loadHomeLayout, loadHomeStart } from '@/lib/dashboard/home-data'
import { backToStartHref } from '@/lib/dashboard/home-view'

function splitMoney(cents: number): { inteiro: string; centavos: string } {
  const [inteiro, centavos] = (cents / 100)
    .toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .split(',')
  return { inteiro, centavos: centavos ?? '00' }
}

function formatBRL(cents: number): string {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

function tint(cssVar: string, pct: number): string {
  return `color-mix(in oklch, var(${cssVar}) ${pct}%, transparent)`
}

interface PageProps {
  searchParams: Promise<{ period?: string; from?: string; to?: string; source?: string; detalhes?: string }>
}

type DashboardParams = Awaited<PageProps['searchParams']>

export default async function DashboardPage({ searchParams }: PageProps) {
  const [company, params] = await Promise.all([requireCompany(), searchParams])

  // Tela inicial escolhida em Configurações (escolha MANUAL por empresa, ordem do Gastão em 05/12/2026; nunca por slug).
  // Sem escolha (nulo) ou com `?detalhes=1` renderiza exatamente a página completa de sempre, logo abaixo.
  if (params.detalhes !== '1') {
    // Se a leitura da escolha falhar (banco, coluna ainda não criada), o painel completo de sempre segue abrindo.
    const homeLayout = await loadHomeLayout(db, company.id).catch((error: unknown) => {
      console.error('[inicio] não consegui ler a tela inicial da empresa; abrindo o painel completo', error)
      return null
    })
    if (homeLayout) {
      const view = await loadHomeStart(db, { layout: homeLayout, companyId: company.id, params })
      return <HomeStart view={view} />
    }
  }

  return renderFullDashboard(company, params)
}

async function renderFullDashboard(company: Awaited<ReturnType<typeof requireCompany>>, params: DashboardParams) {
  const cid = company.id

  const { from, to } = resolvePeriod(params)
  const fromDate = new Date(`${from}T00:00:00-03:00`)
  const toDate = new Date(`${to}T23:59:59.999-03:00`)
  const fromDateIso = fromDate.toISOString()
  const toDateIso = toDate.toISOString()

  const currentSource = params.source?.trim() || null
  const sourceFilter = currentSource ? sql`(${recoveryLeads.trackingSource} ILIKE ${'%' + currentSource + '%'} OR ${recoveryLeads.platform} ILIKE ${'%' + currentSource + '%'})` : undefined

  const activityDateSql = sql`coalesce(${recoveryLeads.lastActionAt}, ${recoveryLeads.updatedAt}, ${recoveryLeads.createdAt})`
  const dateFilter = and(gte(activityDateSql, fromDate), lte(activityDateSql, toDate))
  const firstContactDateFilter = and(gte(recoveryLeads.firstContactAt, fromDate), lte(recoveryLeads.firstContactAt, toDate))
  const baseWhere = and(eq(recoveryLeads.companyId, cid), dateFilter, sourceFilter)

  // 1. Identificar modelo de negócio da empresa
  const businessModel = resolveDashboardBusinessModel(company.slug)
  const isGramado = businessModel === 'gramado'
  const isLucas = businessModel === 'lucas'
  const isAgencia = businessModel === 'agencia'
  const isInfoproduto = businessModel === 'infoproduto'

  const notContactedWhere = and(baseWhere, isNull(recoveryLeads.firstContactAt), sql`not ${dashboardBusinessWonSql(businessModel)}`)
  const rangeDurationMs = toDate.getTime() - fromDate.getTime()
  const prevFrom = new Date(fromDate.getTime() - rangeDurationMs)

  function getSourceHref(src: string) {
    const q = new URLSearchParams()
    if (params.from) q.set('from', params.from)
    if (params.to) q.set('to', params.to)
    if (params.period) q.set('period', params.period)
    if (currentSource !== src) q.set('source', src)
    if (params.detalhes === '1') q.set('detalhes', '1')
    const s = q.toString()
    return s ? `/?${s}` : '/'
  }

  function getInboxSourceHref(src: string) {
    const q = new URLSearchParams()
    q.set('source', src)
    return `/inbox?${q.toString()}`
  }

  const [[leadStats], [checkoutStats], [firstContactStats], [gramadoConversationStats], [jobStats], recentLeads, [prevStats], trafficBreakdown, gramadoTrafficBreakdown, checkoutTrafficBreakdown, [awaitingStats], originPills, [gramadoReservationStats], [lucasAppointmentStats], agentMetrics] = await Promise.all([
    db
      .select(dashboardLeadStatsSelect(businessModel))
      .from(recoveryLeads)
      .where(baseWhere),

    // Métricas de checkout/vendas devem seguir a data do evento de venda,
    // não a última atividade do lead. Usar lastActionAt aqui fazia compras
    // antigas entrarem no período quando eram tocadas por sync/importação.
    db
      .select(dashboardLeadStatsSelect(businessModel))
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, cid),
        gte(recoveryLeads.createdAt, fromDate),
        lte(recoveryLeads.createdAt, toDate),
        sourceFilter,
      )),

    // Conversas que de fato COMEÇARAM no período (baseada em firstContactAt),
    // desacoplada de baseWhere (que filtra atividade/toques e inflava o card "Conversas Iniciadas").
    db
      .select({ total: count() })
      .from(recoveryLeads)
      .where(
        and(
          eq(recoveryLeads.companyId, cid),
          gte(recoveryLeads.firstContactAt, fromDate),
          lte(recoveryLeads.firstContactAt, toDate),
          sourceFilter,
        ),
      ),

    // Gramado: "conversa iniciada" precisa vir do historico real de
    // mensagens. firstContactAt e atualizado por sync/backfill do CRM e ainda
    // contava leads tocados pelo sistema que nao abriram conversa real no
    // periodo, inflando exatamente o card reclamado pelo Gastao.
    isGramado
      ? db
          .select({
            total: sql<number>`cast(count(distinct ${recoveryLeads.id}) as int)`,
            respondeu: sql<number>`cast(count(distinct ${recoveryLeads.id}) as int)`,
            avancou: sql<number>`cast(count(distinct ${recoveryLeads.id}) filter (where ${gramadoMessageCountSql} >= 4) as int)`,
            converteu: sql<number>`cast(count(distinct ${recoveryLeads.id}) filter (where ${gramadoReservationInPeriodSql(from, to)}) as int)`,
          })
          .from(recoveryLeads)
          .where(
            and(
              eq(recoveryLeads.companyId, cid),
              gramadoInboundConversationInPeriodSql(fromDateIso, toDateIso),
              sourceFilter,
            ),
          )
      : Promise.resolve([{ total: 0, respondeu: 0, avancou: 0, converteu: 0 }]),

    db
      .select({
        pending: sql<number>`cast(count(*) filter (where ${messageJobs.status} = 'pending') as int)`,
        sent: sql<number>`cast(count(*) filter (where ${messageJobs.status} = 'sent') as int)`,
        failed: sql<number>`cast(count(*) filter (where ${messageJobs.status} = 'failed') as int)`,
        cancelled: sql<number>`cast(count(*) filter (where ${messageJobs.status} = 'cancelled') as int)`,
      })
      .from(messageJobs)
      .innerJoin(recoveryLeads, eq(messageJobs.leadId, recoveryLeads.id))
      .where(baseWhere),

    db
      .select()
      .from(recoveryLeads)
      .where(baseWhere)
      .orderBy(desc(recoveryLeads.createdAt))
      .limit(20),

    prevFrom && fromDate
      ? db
          .select({
            recoveredValueCents: sql<number>`cast(coalesce(sum(${recoveryLeads.productValue}) filter (where ${recoveryLeads.status} = 'converted'), 0) as bigint)`,
          })
          .from(recoveryLeads)
          .where(
            and(
              eq(recoveryLeads.companyId, cid),
              gte(recoveryLeads.createdAt, prevFrom),
              lte(recoveryLeads.createdAt, fromDate),
            ),
          )
      : Promise.resolve([{ recoveredValueCents: 0 }]),

    db
      .select({
        source: sql<string>`coalesce(nullif(${recoveryLeads.trackingSource}, ''), nullif(${recoveryLeads.platform}, ''), 'Direto / Orgânico')`,
        count: sql<number>`cast(count(*) as int)`,
      })
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, cid), firstContactDateFilter, sourceFilter))
      .groupBy(sql`coalesce(nullif(${recoveryLeads.trackingSource}, ''), nullif(${recoveryLeads.platform}, ''), 'Direto / Orgânico')`)
      .orderBy(desc(sql<number>`count(*)`))
      .limit(5),

    // Gramado: origem também segue a mesma régua de conversa real. Se usar
    // firstContactAt aqui, o total por origem volta a somar leads tocados por
    // sync/importação e diverge do card de conversas iniciadas.
    isGramado
      ? db
          .select({
            source: sql<string>`coalesce(nullif(${recoveryLeads.trackingSource}, ''), nullif(${recoveryLeads.platform}, ''), 'Direto / Orgânico')`,
            count: sql<number>`cast(count(*) as int)`,
          })
          .from(recoveryLeads)
          .where(and(
            eq(recoveryLeads.companyId, cid),
            gramadoInboundConversationInPeriodSql(fromDateIso, toDateIso),
            sourceFilter,
          ))
          .groupBy(sql`coalesce(nullif(${recoveryLeads.trackingSource}, ''), nullif(${recoveryLeads.platform}, ''), 'Direto / Orgânico')`)
          .orderBy(desc(sql<number>`count(*)`))
          .limit(5)
      : Promise.resolve([]),

    db
      .select({
        source: sql<string>`coalesce(nullif(${recoveryLeads.trackingSource}, ''), nullif(${recoveryLeads.platform}, ''), 'Direto / Orgânico')`,
        count: sql<number>`cast(count(*) as int)`,
      })
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, cid),
        eq(recoveryLeads.eventType, 'compra_aprovada'),
        gte(recoveryLeads.createdAt, fromDate),
        lte(recoveryLeads.createdAt, toDate),
        sourceFilter,
      ))
      .groupBy(sql`coalesce(nullif(${recoveryLeads.trackingSource}, ''), nullif(${recoveryLeads.platform}, ''), 'Direto / Orgânico')`)
      .orderBy(desc(sql<number>`count(*)`))
      .limit(5),

    // Leads que existem no banco mas nunca foram abordados de verdade (nenhuma
    // mensagem trocada ainda): aparecem aqui separado para saber a fila.
    db
      .select({ total: count() })
      .from(recoveryLeads)
      .where(notContactedWhere),

    loadDashboardOriginPills(db, cid),

    isGramado
      ? db
          .select({
            totalReservas: sql<number>`cast(count(*) as int)`,
            totalPessoas: sql<number>`cast(coalesce(sum(${gramadoReservations.pessoas}), 0) as int)`,
          })
          .from(gramadoReservations)
          .where(
            and(
              eq(gramadoReservations.companyId, cid),
              gte(gramadoReservations.data, from),
              lte(gramadoReservations.data, to),
              inArray(gramadoReservations.status, GRAMADO_VALID_RESERVATION_STATUSES),
            ),
          )
      : Promise.resolve([{ totalReservas: null, totalPessoas: null }]),

    // Dr. Lucas: o evento de conversão é a consulta na agenda nativa. Usar
    // recovery_leads.created_at perde consultas registradas em outra data;
    // o período deve usar a data operacional e o tenant autenticado.
    isLucas
      ? db
          .select({ totalAgendamentos: sql<number>`cast(count(*) as int)` })
          .from(appointmentMirror)
          .where(and(
            eq(appointmentMirror.companyId, cid),
            gte(appointmentMirror.consultationAt, fromDate),
            lte(appointmentMirror.consultationAt, toDate),
            isNull(appointmentMirror.cancelledAt),
            sql`lower(trim(${appointmentMirror.status})) not in ('cancelado', 'cancelada', 'cancelled')`,
          ))
      : Promise.resolve([{ totalAgendamentos: null }]),

    loadAgentMetrics(cid, fromDate, toDate),
  ])

  const total = Number(isGramado ? gramadoConversationStats?.total ?? 0 : firstContactStats?.total ?? 0)
  const awaitingContactCount = awaitingStats?.total ?? 0
  const checkoutApprovedCount = checkoutStats?.aprovada ?? 0
  const panelTotal = isInfoproduto ? checkoutApprovedCount : total
  const panelAwaitingCount = isInfoproduto ? 0 : awaitingContactCount
  const panelTrafficBreakdown = isInfoproduto ? checkoutTrafficBreakdown : isGramado ? gramadoTrafficBreakdown : trafficBreakdown
  const fechadosCount = leadStats?.fechadosTotal ?? 0
  const gramadoReservasCount = Number(gramadoReservationStats?.totalReservas ?? 0)
  const gramadoPessoasCount = Number(gramadoReservationStats?.totalPessoas ?? 0)
  const lucasAgendamentosCount = Number(lucasAppointmentStats?.totalAgendamentos ?? 0)
  const agendamentosCount = isGramado ? gramadoReservasCount : isLucas ? lucasAgendamentosCount : fechadosCount
  // The reservation card counts operational rows. The conversion rate keeps
  // the business rule "converted conversations / eligible conversations" and
  // therefore uses distinct inbound conversations with a valid reservation.
  const agendamentoConversionCount = isGramado
    ? Number(gramadoConversationStats?.converteu ?? 0)
    : agendamentosCount
  const fechadosValueCents = Number(leadStats?.valorFechadoCents ?? 0)
  const qualificadosCount = leadStats?.qualificadosTotal ?? 0
  const gramadoCardCounts = gramadoDashboardCardCounts(leadStats)
  const respondeuCount = isGramado ? Number(gramadoConversationStats?.respondeu ?? 0) : leadStats?.respondeuTotal ?? 0
  const avancouCount = isGramado ? Number(gramadoConversationStats?.avancou ?? 0) : leadStats?.avancouTotal ?? 0

  // Taxa de conversao "oficial" do negocio: mesma definicao do painel nativo
  // do Hermes (quem agendou/reservou dividido por quem iniciou conversa no
  // periodo). Uma unica formula, reutilizada no card de agendamento abaixo e
  // nos KPIs adaptativos, para nunca divergir do numero mostrado ao Gastao.
  const agendamentoConversionRate = calculateConversionRate(agendamentoConversionCount, total)

  const recoveredCount = checkoutStats?.recoveredCount ?? 0
  const recoveryTotal = (checkoutStats?.boleto ?? 0) + (checkoutStats?.pix ?? 0) + (checkoutStats?.carrinho ?? 0) + (checkoutStats?.cartao ?? 0)
  const conversionRate = calculateConversionRate(recoveredCount, recoveryTotal)

  // Venda direta: compra aprovada que nunca passou por um evento de
  // recuperacao (boleto pendente, pix, carrinho abandonado, cartao recusado)
  // para o mesmo telefone. Complementa "Receita Recuperada", que hoje e o
  // UNICO numero de venda mostrado no painel do modelo infoproduto/checkout.
  const recoveredValueCents = Number(checkoutStats?.recoveredValueCents ?? 0)
  const directCount = checkoutStats?.directCount ?? 0
  const directValueCents = Number(checkoutStats?.directValueCents ?? 0)
  const totalApprovedValueCents = recoveredValueCents + directValueCents

  const kanbanLeads: KanbanLead[] = recentLeads.map((l) => {
    const stage = inferPipelineStage(l)

    return {
      id: l.id,
      name: l.name,
      phone: l.phone,
      email: l.email,
      productName: l.productName,
      productValue: l.productValue,
      eventType: l.eventType,
      platform: l.platform,
      status: l.status,
      stage,
      channel: (l.rawPayload as any)?.channel || (l.channel as any) || 'whatsapp',
      trackingSource: l.trackingSource,
      utmCampaign: l.utmCampaign,
      utmContent: l.utmContent,
      followUpDate: l.followUpDate ? l.followUpDate.toISOString() : null,
      followUpNote: l.followUpNote,
      updatedAt: l.updatedAt,
    }
  })

  // 2. Definir conteúdo do HERO CARD adaptativo conforme a empresa
  let heroTag = 'SaaS Ativo'
  let heroTitle = 'Receita Recuperada'
  let heroValueDisplay = ''
  let heroSub = ''
  let heroIcon = DollarSign

  if (isGramado) {
    heroTag = 'Resto-Bar & Gastronomia'
    heroTitle = 'Reservas Confirmadas & Mesas'
    const estVal = fechadosValueCents > 0 ? fechadosValueCents : gramadoReservasCount * 18000 // R$ 180 por mesa média
    const money = splitMoney(estVal)
    heroValueDisplay = gramadoReservasCount > 0 ? `${gramadoReservasCount} Reservas` : '0 Reservas'
    heroSub = `${formatBRL(estVal)} em consumo estimado · ${gramadoPessoasCount} pessoas atendidas`
    heroIcon = Utensils
  } else if (isLucas) {
    heroTag = 'Saúde & Clínica Médica'
    heroTitle = 'Consultas & Agendamentos Fechados'
    heroValueDisplay = fechadosCount > 0 ? `${fechadosCount} Agendamentos` : '0 Agendamentos'
    heroSub = `${fechadosCount} pacientes confirmados na agenda da clínica`
    heroIcon = Stethoscope
  } else if (isAgencia) {
    heroTag = 'Agência B2B & AutonomIA'
    heroTitle = 'Fechamentos Comerciais & Contratos'
    const money = splitMoney(fechadosValueCents)
    heroValueDisplay = fechadosValueCents > 0 ? `R$ ${money.inteiro},${money.centavos}` : `${fechadosCount} Contratos`
    heroSub = `${fechadosCount} propostas fechadas e clientes ativos no período`
    heroIcon = Briefcase
  } else {
    // Infoproduto / Checkout tradicional
    heroTag = 'Recuperação de Checkout'
    heroTitle = 'Receita Recuperada'
    const recoveredCents = Number(checkoutStats?.recoveredValueCents ?? 0)
    const money = splitMoney(recoveredCents)
    heroValueDisplay = `R$ ${money.inteiro},${money.centavos}`
    heroSub = `${recoveredCount} vendas recuperadas de carrinhos e boletos pelo sistema`
    heroIcon = DollarSign
  }

  // 3. Definir os 4 KPIS de Apoio adaptativos
  let kpis = []
  if (isGramado) {
    kpis = [
      { label: 'Reservas Fechadas', value: String(gramadoReservasCount), icon: CheckCircle2, hint: 'mesas confirmadas' },
      { label: 'Pessoas / Lugares', value: String(gramadoPessoasCount), icon: Users, hint: 'pessoas nas reservas' },
      { label: 'Taxa de Fechamento', value: agendamentoConversionRate.label, icon: TrendingUp, hint: 'de conversas em reservas' },
      { label: 'Atendimentos', value: String(total), icon: MessageSquare, hint: 'contatos no WhatsApp' },
    ]
  } else if (isLucas) {
    kpis = [
      { label: 'Consultas Agendadas', value: String(fechadosCount), icon: Calendar, hint: 'procedimentos marcados' },
      { label: 'Aguardando Contato', value: String(leadStats?.aguardandoAbordagem ?? 0), icon: Clock, hint: 'fila de primeiro contato' },
      { label: 'Taxa de Agendamento', value: agendamentoConversionRate.label, icon: TrendingUp, hint: 'conversão de agendamentos' },
      { label: 'Atendimentos IA', value: String(jobStats?.sent || total), icon: MessageSquare, hint: 'mensagens da IA médica' },
    ]
  } else if (isAgencia) {
    kpis = [
      { label: 'Contratos Fechados', value: String(fechadosCount), icon: CheckCircle2, hint: 'clientes convertidos' },
      { label: 'Aguardando Abordagem', value: String(leadStats?.aguardandoAbordagem ?? 0), icon: Clock, hint: 'leads minerados/novos' },
      { label: 'Taxa Comercial', value: agendamentoConversionRate.label, icon: TrendingUp, hint: 'conversão do funil' },
      { label: 'Leads Captados', value: String(total), icon: Users, hint: 'mineração + tráfego' },
    ]
  } else {
    kpis = [
      { label: 'Receita Total', value: formatBRL(totalApprovedValueCents), icon: DollarSign, hint: 'direta + recuperada' },
      { label: 'Vendas', value: String(checkoutApprovedCount), icon: Users, hint: 'compras aprovadas no período' },
      { label: 'Conversão', value: conversionRate.label, icon: TrendingUp, hint: 'de leads recuperados' },
      { label: 'Mensagens', value: String(jobStats?.sent ?? 0), icon: MessageSquare, hint: 'WhatsApp enviadas' },
    ]
  }

  // 4. Definir os Cards de Etapas do Fechamento / Funil com CONTAGENS REAIS do banco
  let funnelCards: { label: string; count: number; icon: any; color: string; desc: string }[] = []
  if (isGramado) {
    funnelCards = [
      { label: 'Interesse em Reserva', count: total, icon: Utensils, color: '--ev-carrinho', desc: 'conversas reais iniciadas' },
      { label: 'Data Consultada', count: leadStats?.qualificado ?? 0, icon: Calendar, color: '--ev-pix', desc: 'Horário & disponibilidade' },
      { label: 'Cardápio / Pacote', count: leadStats?.proposta ?? 0, icon: Receipt, color: '--ev-boleto', desc: 'Valores informados' },
      { label: 'Reserva Confirmada', count: gramadoReservasCount, icon: CheckCircle2, color: '--st-positivo', desc: 'Mesa garantida' },
      { label: 'Compareceu', count: gramadoCardCounts.compareceu, icon: PartyPopper, color: '--brand', desc: 'Cliente no restaurante' },
    ]
  } else if (isLucas) {
    funnelCards = [
      { label: 'Primeiro Contato', count: leadStats?.novoContato ?? total, icon: Users, color: '--ev-carrinho', desc: 'Interessados na clínica' },
      { label: 'Dúvida de Procedimento', count: leadStats?.qualificado ?? 0, icon: MessageSquare, color: '--ev-pix', desc: 'Avaliação prévia' },
      { label: 'Horários Oferecidos', count: leadStats?.proposta ?? 0, icon: Clock, color: '--ev-boleto', desc: 'Opções de agenda' },
      { label: 'Consulta Agendada', count: leadStats?.agendado ?? fechadosCount, icon: Calendar, color: '--st-positivo', desc: 'Horário marcado' },
      { label: 'Procedimento Realizado', count: leadStats?.fechado ?? fechadosCount, icon: CheckCheck, color: '--brand', desc: 'Paciente atendido' },
    ]
  } else if (isAgencia) {
    funnelCards = [
      { label: 'Leads Captados', count: total, icon: Users, color: '--ev-carrinho', desc: 'Mineração e anúncios' },
      { label: 'Lead Qualificado', count: leadStats?.qualificado ?? 0, icon: CheckCircle2, color: '--ev-pix', desc: 'Fit comercial aprovado' },
      { label: 'Reunião Agendada', count: leadStats?.agendado ?? 0, icon: Calendar, color: '--ev-boleto', desc: 'Call de apresentação' },
      { label: 'Proposta Enviada', count: leadStats?.proposta ?? 0, icon: Receipt, color: '--ev-cartao', desc: 'Negociação de valores' },
      { label: 'Contrato Fechado', count: leadStats?.fechado ?? fechadosCount, icon: PartyPopper, color: '--st-positivo', desc: 'Cliente ativo' },
    ]
  } else {
    funnelCards = [
      { label: 'Boleto Gerado', count: checkoutStats?.boleto ?? 0, icon: Receipt, color: '--ev-boleto', desc: 'Aguardando compensação' },
      { label: 'Pix Gerado', count: checkoutStats?.pix ?? 0, icon: QrCode, color: '--ev-pix', desc: 'Pagamento instantâneo' },
      { label: 'Carrinho Abandonado', count: checkoutStats?.carrinho ?? 0, icon: ShoppingCart, color: '--ev-carrinho', desc: 'Não preencheu checkout' },
      { label: 'Cartão Recusado', count: checkoutStats?.cartao ?? 0, icon: CreditCard, color: '--ev-cartao', desc: 'Tentativa sem saldo' },
      { label: 'Compra Aprovada', count: checkoutStats?.aprovada ?? 0, icon: PartyPopper, color: '--ev-aprovada', desc: 'Venda confirmada' },
    ]
  }

  // 5. Funil de Conversao & Agendamento (equivalente ao painel nativo do
  // Hermes: Conversas iniciadas -> Responderam -> Avancaram -> Agendaram ->
  // Compareceram), vocabulario adaptado por modelo de negocio. So faz
  // sentido para os negocios com conversa 1:1 + agenda real (gramado, lucas,
  // agencia); infoproduto usa o funil de checkout que ja existe acima.
  const showAgendamentoFunnel = isGramado || isLucas || isAgencia
  let agendamentoLabel = 'Agendado'
  let compareceuLabel = 'Compareceu'
  let compareceuCount = fechadosCount
  if (isGramado) {
    agendamentoLabel = 'Reservaram'
    compareceuLabel = 'Compareceram'
    compareceuCount = gramadoCardCounts.compareceu
  } else if (isLucas) {
    agendamentoLabel = 'Agendaram Consulta'
    compareceuLabel = 'Compareceram (Procedimento)'
    compareceuCount = leadStats?.fechado ?? fechadosCount
  } else if (isAgencia) {
    agendamentoLabel = 'Reunião Agendada'
    compareceuLabel = 'Contrato Fechado'
    compareceuCount = leadStats?.fechado ?? fechadosCount
  }

  const agendamentoFunnelSteps = [
    { label: 'Conversas Iniciadas', count: total, icon: MessageSquare, desc: 'iniciaram atendimento no período' },
    { label: 'Responderam', count: respondeuCount, icon: ThumbsUp, desc: 'leads que enviaram ao menos 1 mensagem' },
    { label: 'Avançaram', count: avancouCount, icon: ArrowUpRight, desc: 'conversa com 4+ mensagens' },
    { label: agendamentoLabel, count: agendamentosCount, icon: Calendar, desc: 'chegaram a agendar/reservar' },
    { label: compareceuLabel, count: compareceuCount, icon: PartyPopper, desc: 'etapa final do funil' },
  ]

  const sentJobs = jobStats?.sent ?? 0
  const failedJobs = jobStats?.failed ?? 0
  const pendingJobs = jobStats?.pending ?? 0
  const deliveryRate = sentJobs + failedJobs > 0 ? (((sentJobs) / (sentJobs + failedJobs)) * 100).toFixed(1) : '100.0'

  const queue = [
    { label: 'Pendentes', value: jobStats?.pending ?? 0, cssVar: '--st-atencao' },
    { label: 'Enviadas', value: jobStats?.sent ?? 0, cssVar: '--st-positivo' },
    { label: 'Falhas', value: jobStats?.failed ?? 0, cssVar: '--st-negativo' },
    { label: 'Canceladas', value: jobStats?.cancelled ?? 0, cssVar: '--fg-faint' },
  ]
  const queueTotal = queue.reduce((acc, item) => acc + item.value, 0)

  return (
    <div className="dashboard-studio flex flex-col gap-[var(--space-section)]">
      {params.detalhes === '1' && (
        <Link href={backToStartHref(params)} className="focus-ring inline-flex h-11 w-fit items-center gap-1 text-sm font-semibold text-brand-ink hover:underline">
          ← Voltar ao Início
        </Link>
      )}
      {/* 1. Cabeçalho da Empresa Ativa & Filtro de Datas */}
      <div className="rise rise-1 flex flex-col gap-3">
        <PageHeader
          icon={<Building2 size={22} />}
          title="Seu atendimento, em perspectiva."
          description={<>
            {isGramado
              ? 'Painel de reservas de mesas, clientes confirmados e atendimento do restaurante.'
              : isLucas
              ? 'Painel de agendamentos de consultas médicas, procedimentos e pacientes da clínica.'
              : isAgencia
              ? 'Painel de fechamentos comerciais, propostas e prospecção de clientes AutonomIA.'
              : 'Visão geral multicanal integrada com checkouts, WhatsApp e atendimento automatizado.'}
          </>}
          eyebrow={<>
            <div className="flex flex-wrap items-center gap-2 mb-1">
              <span className="inline-flex items-center gap-1.5 text-[11px] uppercase font-bold tracking-wider text-brand-ink bg-brand-glow px-2.5 py-0.5 rounded-full border border-brand-solid/30">
                <Building2 size={12} />
                Empresa: {company.name}
              </span>
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-400 bg-emerald-500/10 px-2 py-0.5 rounded-full border border-emerald-500/20">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                {heroTag} · /{company.slug}
              </span>
            </div>
          </>}
          actions={<>
            <Suspense fallback={null}>
              <PeriodBar from={from} to={to} />
            </Suspense>
          </>}
          className="dashboard-heading shrink-0"
        />

        {/* Canais e Plataformas Conectadas (100% Clicáveis) */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-line-subtle text-micro text-fg-subtle">
          <Link href="/canais" className="font-semibold text-fg hover:text-brand-ink transition-colors flex items-center gap-1 cursor-pointer">
            Canais ativos das conversas:
          </Link>
          <Link href="/canais" className="inline-flex items-center gap-1 bg-surface-raised border border-line-subtle px-2 py-0.5 rounded text-fg-muted hover:text-fg hover:border-brand-solid/40 transition-colors cursor-pointer">
            <MessageSquare size={12} className="text-emerald-400" /> WhatsApp Oficial
          </Link>
          <Link href="/canais" className="inline-flex items-center gap-1 bg-surface-raised border border-line-subtle px-2 py-0.5 rounded text-fg-muted hover:text-fg hover:border-brand-solid/40 transition-colors cursor-pointer">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-pink-400">
              <rect width="20" height="20" x="2" y="2" rx="5" ry="5"/>
              <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"/>
              <line x1="17.5" x2="17.51" y1="6.5" y2="6.5"/>
            </svg>
            Instagram Direct
          </Link>
          <Link href="/canais" className="inline-flex items-center gap-1 bg-surface-raised border border-line-subtle px-2 py-0.5 rounded text-fg-muted hover:text-fg hover:border-brand-solid/40 transition-colors cursor-pointer">
            <Mail size={12} className="text-indigo-400" /> E-mail (Brevo)
          </Link>

          <span className="mx-1 text-fg-faint">•</span>

          <Link href="/origens" className="font-semibold text-fg hover:text-brand-ink transition-colors cursor-pointer">
            Origens:
          </Link>
          {hasDashboardOrigin(originPills, 'mineracao') && (
            <Link
              href={getSourceHref('mineracao')}
              className={cn(
                'inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded transition-all cursor-pointer border',
                currentSource === 'mineracao'
                  ? 'bg-cyan-500 text-white border-cyan-400 shadow-xs'
                  : 'text-cyan-400 bg-cyan-500/10 border-cyan-500/20 hover:bg-cyan-500/20'
              )}
            >
              <span>⛏️ Mineração</span>
            </Link>
          )}
          {hasDashboardOrigin(originPills, 'anuncio') && (
            <span className="inline-flex items-center gap-1 rounded border border-violet-500/25 bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-bold text-violet-300">
              <span>📣 Anúncio</span>
              {originPills.anuncioSubcategories.has('meta_ads') && (
                <Link
                  href={getSourceHref('meta_ads')}
                  className={cn(
                    'rounded border px-1.5 py-px transition-all cursor-pointer',
                    currentSource === 'meta_ads'
                      ? 'bg-blue-500 text-white border-blue-400 shadow-xs'
                      : 'text-blue-400 bg-blue-500/10 border-blue-500/20 hover:bg-blue-500/20'
                  )}
                >
                  Meta Ads
                </Link>
              )}
              {originPills.anuncioSubcategories.has('google_ads') && (
                <Link
                  href={getSourceHref('google_ads')}
                  className={cn(
                    'rounded border px-1.5 py-px transition-all cursor-pointer',
                    currentSource === 'google_ads'
                      ? 'bg-red-500 text-white border-red-400 shadow-xs'
                      : 'text-red-400 bg-red-500/10 border-red-500/20 hover:bg-red-500/20'
                  )}
                >
                  Google Ads
                </Link>
              )}
            </span>
          )}
          {hasDashboardOrigin(originPills, 'instagram') && (
            <Link
              href={getSourceHref('instagram')}
              className={cn(
                'text-[10px] font-bold px-2 py-0.5 rounded transition-all cursor-pointer border',
                currentSource === 'instagram'
                  ? 'bg-pink-500 text-white border-pink-400 shadow-xs'
                  : 'text-pink-400 bg-pink-500/10 border-pink-500/20 hover:bg-pink-500/20'
              )}
            >
              Instagram
            </Link>
          )}
          {hasDashboardOrigin(originPills, 'hotmart') && (
              <Link
                href={getSourceHref('hotmart')}
                className={cn(
                  'text-[10px] font-bold px-2 py-0.5 rounded transition-all cursor-pointer border',
                  currentSource === 'hotmart'
                    ? 'bg-orange-500 text-white border-orange-400 shadow-xs'
                    : 'text-orange-400 bg-orange-500/10 border-orange-500/20 hover:bg-orange-500/20'
                )}
              >
                Hotmart
              </Link>
          )}
          {hasDashboardOrigin(originPills, 'kiwify') && (
              <Link
                href={getSourceHref('kiwify')}
                className={cn(
                  'text-[10px] font-bold px-2 py-0.5 rounded transition-all cursor-pointer border',
                  currentSource === 'kiwify'
                    ? 'bg-emerald-500 text-white border-emerald-400 shadow-xs'
                    : 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20 hover:bg-emerald-500/20'
                )}
              >
                Kiwify
              </Link>
          )}
          {hasDashboardOrigin(originPills, 'greenn') && (
            <Link
              href={getSourceHref('greenn')}
              className={cn(
                'text-[10px] font-bold px-2 py-0.5 rounded transition-all cursor-pointer border',
                currentSource === 'greenn'
                  ? 'bg-emerald-500 text-white border-emerald-400 shadow-xs'
                  : 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20 hover:bg-emerald-500/20'
              )}
            >
              Greenn
            </Link>
          )}
          {hasDashboardOrigin(originPills, 'zouti') && (
            <Link
              href={getSourceHref('zouti')}
              className={cn(
                'text-[10px] font-bold px-2 py-0.5 rounded transition-all cursor-pointer border',
                currentSource === 'zouti'
                  ? 'bg-purple-500 text-white border-purple-400 shadow-xs'
                  : 'text-purple-400 bg-purple-500/10 border-purple-500/20 hover:bg-purple-500/20'
              )}
            >
              Zouti
            </Link>
          )}
        </div>
      </div>

      <DashboardFocus awaiting={panelAwaitingCount} pendingMessages={pendingJobs} checkout={isInfoproduto} />

      {/* 2. HERO CARD ADAPTATIVO & KPIS PRINCIPAIS */}
      <div className="rise rise-2 grid grid-cols-12 gap-[var(--space-gutter)]">
        <div
          className={cn(
            'dashboard-feature card-highlight col-span-12 flex flex-col justify-between p-[var(--space-card)]',
            isInfoproduto ? 'lg:col-span-3' : 'lg:col-span-5',
          )}
          style={{ minHeight: 'clamp(150px, 12vw, 210px)' }}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              <div
                className="flex h-7 w-7 items-center justify-center rounded-[var(--r-md)] border"
                style={{
                  background: tint('--brand', 14),
                  borderColor: tint('--brand', 24),
                }}
              >
                {/* Ícone adaptativo do negócio */}
                {isGramado ? (
                  <Utensils size={14} style={{ color: 'var(--brand-ink)' }} />
                ) : isLucas ? (
                  <Stethoscope size={14} style={{ color: 'var(--brand-ink)' }} />
                ) : isAgencia ? (
                  <Briefcase size={14} style={{ color: 'var(--brand-ink)' }} />
                ) : (
                  <DollarSign size={14} style={{ color: 'var(--brand-ink)' }} />
                )}
              </div>
              <p className="text-label uppercase text-fg-subtle">{heroTitle}</p>
            </div>
            <span className="text-[11px] font-bold uppercase tracking-wider text-brand-ink bg-brand-glow px-2 py-0.5 rounded border border-brand-solid/20">
              Fechamento Real
            </span>
          </div>

          <div className="mt-4">
            <p className="num text-display text-brand-ink">
              {heroValueDisplay}
            </p>
            <p className="text-micro text-fg-subtle mt-2 flex items-center gap-1.5">
              <CheckCircle2 size={13} className="text-emerald-400 shrink-0" />
              {heroSub}
            </p>
          </div>
        </div>

        {/* Vendas Diretas: compra aprovada de primeira, sem nunca ter passado
            por carrinho abandonado / boleto pendente / cartao recusado.
            Antes desta feature esse numero nao aparecia em lugar nenhum do
            painel, mesmo quando havia venda direta real acontecendo. */}
        {isInfoproduto && (
          <div
            className="card-highlight col-span-12 lg:col-span-3 flex flex-col justify-between p-[var(--space-card)]"
            style={{ minHeight: 'clamp(150px, 12vw, 210px)' }}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <div
                  className="flex h-7 w-7 items-center justify-center rounded-[var(--r-md)] border"
                  style={{ background: tint('--ev-aprovada', 14), borderColor: tint('--ev-aprovada', 24) }}
                >
                  <ThumbsUp size={14} style={{ color: 'var(--ev-aprovada)' }} />
                </div>
                <p className="text-label uppercase text-fg-subtle">Vendas Diretas</p>
              </div>
              <span className="text-[11px] font-bold uppercase tracking-wider text-fg-subtle bg-surface-raised px-2 py-0.5 rounded border border-line-subtle">
                Sem Recuperação
              </span>
            </div>

            <div className="mt-4">
              <p className="num text-display text-fg">
                {formatBRL(directValueCents)}
              </p>
              <p className="text-micro text-fg-subtle mt-2 flex items-center gap-1.5">
                <CheckCircle2 size={13} className="text-emerald-400 shrink-0" />
                {directCount} vendas aprovadas de primeira, sem passar pelo funil de recuperação
              </p>
            </div>
          </div>
        )}

        {/* Métricas de Apoio Adaptativas */}
        <div
          className={cn(
            'col-span-12 grid grid-cols-2 gap-[var(--space-gutter)]',
            isInfoproduto ? 'lg:col-span-6' : 'lg:col-span-7 lg:grid-cols-4',
          )}
        >
          {kpis.map(({ label, value, icon: Icon, hint }) => (
            <div
              key={label}
              className="dashboard-metric card flex flex-col justify-between p-[var(--space-card)]"
              style={{ minHeight: 'clamp(120px, 9vw, 150px)' }}
            >
              <div className="flex items-start justify-between gap-2">
                <p className="text-label uppercase text-fg-subtle leading-tight">{label}</p>
                <Icon size={13} className="text-fg-faint shrink-0" />
              </div>
              <div className="mt-3">
                <p className="num text-metric text-fg">{value}</p>
                <p className="text-micro text-fg-faint mt-1">{hint}</p>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* 2.5 Conversão & Agendamento (comparável ao painel nativo do Hermes) */}
      {showAgendamentoFunnel && (
        <div className="rise rise-2 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <p className="text-label uppercase text-fg-subtle font-bold flex items-center gap-1.5">
              <Sparkles size={13} className="text-brand-ink" />
              Conversão & Agendamento no Período
            </p>
            <span className="text-micro text-fg-subtle">Comparável ao painel nativo</span>
          </div>
          <div className="grid grid-cols-12 gap-[var(--space-gutter)]">
            <div
              className="card-highlight col-span-12 md:col-span-3 flex flex-col justify-between p-[var(--space-card)]"
              style={{ minHeight: 'clamp(120px, 9vw, 150px)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <p className="text-label uppercase text-fg-subtle">Taxa de Conversão</p>
                <TrendingUp size={13} className="text-brand-ink shrink-0" />
              </div>
              <div className="mt-3">
                <p className="num text-metric text-brand-ink">{agendamentoConversionRate.label}</p>
                <p className="text-micro text-fg-faint mt-1">
                  {isGramado ? `${agendamentoConversionCount} conversas convertidas de ${total} conversas iniciadas` : `${agendamentosCount} ${agendamentoLabel.toLowerCase()} de ${total} conversas iniciadas`}
                </p>
              </div>
            </div>

            <div className="col-span-12 md:col-span-9 grid grid-cols-2 gap-[var(--space-gutter)] sm:grid-cols-3 lg:grid-cols-5">
              {agendamentoFunnelSteps.map(({ label, count: stepCount, icon: Icon, desc }) => (
                <div
                  key={label}
                  className="card bg-surface-raised p-3.5 flex flex-col justify-between border border-line-subtle rounded-xl"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-micro uppercase text-fg-subtle font-semibold leading-tight">{label}</span>
                    <Icon size={13} className="text-fg-faint shrink-0" />
                  </div>
                  <div className="mt-2">
                    <span className="num text-metric-sm font-bold text-fg block">{stepCount}</span>
                    <span className="text-[10px] text-fg-faint mt-0.5 block">{desc}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 2.6 Auditoria dos agentes: mesma empresa e mesmo período do painel. */}
      <section className="rise rise-2 flex flex-col gap-2" aria-labelledby="agent-metrics-title">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 id="agent-metrics-title" className="text-label uppercase text-fg-subtle font-bold flex items-center gap-1.5">
              <Activity size={13} className="text-brand-ink" />
              Métricas dos Agentes
            </h2>
            <p className="text-micro text-fg-faint mt-1">Ações registradas no SAC para o período selecionado.</p>
          </div>
          <span className="num text-metric-sm text-fg">{agentMetrics.totalActions}</span>
        </div>

        {agentMetrics.agents.length === 0 ? (
          <div className="card bg-surface-raised border border-line-subtle rounded-xl p-[var(--space-card)] text-micro text-fg-subtle">
            Nenhuma ação de agente registrada neste período.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-[var(--space-gutter)] md:grid-cols-2 lg:grid-cols-3">
            {agentMetrics.agents.map((agent) => (
              <article key={agent.id ?? agent.name} className="card bg-surface-raised border border-line-subtle rounded-xl p-[var(--space-card)]">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-h3 text-fg font-bold">{agent.name}</p>
                    <p className="text-micro text-fg-faint mt-1">{agent.id ?? 'Agente sem identificador'}</p>
                  </div>
                  <span className="num text-metric-sm text-brand-ink">{agent.totalActions}</span>
                </div>
                <dl className="mt-4 flex flex-wrap gap-2">
                  {Object.entries(agent.actions).map(([action, total]) => (
                    <div key={action} className="rounded-md bg-surface-inset px-2 py-1 text-micro text-fg-muted">
                      <dt className="inline">{action.replaceAll('_', ' ')}</dt>
                      <dd className="num ml-1 inline text-fg">{total}</dd>
                    </div>
                  ))}
                </dl>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* 3. Etapas do Fechamento / Funil Adaptativo */}
      <div className="rise rise-3 flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <p className="text-label uppercase text-fg-subtle font-bold flex items-center gap-1.5">
            <TrendingUp size={13} className="text-brand-ink" />
            {isGramado
              ? 'Etapas do Funil de Reservas (Restaurante)'
              : isLucas
              ? 'Etapas do Funil de Atendimento Clínico'
              : isAgencia
              ? 'Etapas do Funil Comercial (AutonomIA & Casal do Tráfego)'
              : 'Eventos de Checkout & Recuperação'}
          </p>
          <Link href="/pipeline" className="text-micro font-semibold text-brand-ink hover:underline flex items-center gap-1">
            Ver no CRM <ExternalLink size={12} />
          </Link>
        </div>
        <div className="scroll-thin flex snap-x snap-mandatory gap-[var(--space-gutter)] overflow-x-auto pb-2 md:grid md:grid-cols-5 md:overflow-visible md:pb-0">
          {funnelCards.map(({ label, count: cCount, icon: Icon, color, desc }) => (
            <div
              key={label}
              className="card bg-surface-raised min-w-[150px] shrink-0 snap-start p-[var(--space-card)] md:min-w-0 md:shrink hover:border-brand-ink/50 transition-all group"
            >
              <span
                className="block h-[2px] w-8 rounded-full transition-all group-hover:w-12"
                style={{ background: tint(color, 70) }}
              />
              <div
                className="mt-3 flex h-7 w-7 items-center justify-center rounded-[var(--r-md)] border"
                style={{ background: tint(color, 10), borderColor: tint(color, 18) }}
              >
                <Icon size={14} style={{ color: `var(${color})` }} />
              </div>
              <p className="text-label uppercase text-fg-subtle mt-3 group-hover:text-fg transition-colors">{label}</p>
              <p className="num text-metric-sm text-fg mt-1">{cCount}</p>
              <p className="text-[10px] text-fg-faint mt-0.5">{desc}</p>
            </div>
          ))}
        </div>
      </div>

      {/* 4. SLA & Eficiência Operacional */}
      <div className="rise rise-3 flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h3 className="text-label uppercase text-fg-subtle flex items-center gap-1.5 font-bold">
            <Activity size={13} className="text-brand-ink" />
            Eficiência & SLA do Atendimento
          </h3>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-[var(--space-gutter)]">
          <div className="card bg-surface-raised p-3.5 flex flex-col justify-between border border-line-subtle rounded-xl">
            <div className="flex items-center justify-between">
              <span className="text-micro uppercase text-fg-subtle font-semibold flex items-center gap-1.5">
                <CheckCircle2 size={13} className="text-fg-muted" />
                Taxa de Entrega
              </span>
              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                WhatsApp
              </span>
            </div>
            <div className="mt-2">
              <span className="num text-metric-sm font-bold text-fg block">{deliveryRate}%</span>
              <span className="text-[11px] text-fg-faint mt-0.5 block">{sentJobs} disparos com sucesso</span>
            </div>
          </div>

          <div className="card bg-surface-raised p-3.5 flex flex-col justify-between border border-line-subtle rounded-xl">
            <div className="flex items-center justify-between">
              <span className="text-micro uppercase text-fg-subtle font-semibold flex items-center gap-1.5">
                <Clock size={13} className="text-fg-muted" />
                Fila de Mensagens
              </span>
              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-400 border border-blue-500/20">
                Outbox
              </span>
            </div>
            <div className="mt-2">
              <span className="num text-metric-sm font-bold text-fg block">{pendingJobs}</span>
              <span className="text-[11px] text-fg-faint mt-0.5 block">Mensagens em fila</span>
            </div>
          </div>

          <div className="card bg-surface-raised p-3.5 flex flex-col justify-between border border-line-subtle rounded-xl">
            <div className="flex items-center justify-between">
              <span className="text-micro uppercase text-fg-subtle font-semibold flex items-center gap-1.5">
                <TrendingUp size={13} className="text-fg-muted" />
                Conversão Geral
              </span>
              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/20">
                Fechamento
              </span>
            </div>
            <div className="mt-2">
              <span className="num text-metric-sm font-bold text-fg block">
                {isInfoproduto ? conversionRate.label : agendamentoConversionRate.label}
              </span>
              <span className="text-[11px] text-fg-faint mt-0.5 block">{isInfoproduto ? `${recoveredCount} recuperadas de ${recoveryTotal} oportunidades` : isGramado ? `${agendamentoConversionCount} conversas convertidas de ${total} contatos` : `${agendamentosCount} fechados de ${total} contatos`}</span>
            </div>
          </div>

          <div className="card bg-surface-raised p-3.5 flex flex-col justify-between border border-line-subtle rounded-xl">
            <div className="flex items-center justify-between">
              <span className="text-micro uppercase text-fg-subtle font-semibold flex items-center gap-1.5">
                <Users size={13} className="text-fg-muted" />
                Total de Contatos
              </span>
              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-purple-500/10 text-purple-400 border border-purple-500/20">
                Total
              </span>
            </div>
            <div className="mt-2">
              <span className="num text-metric-sm font-bold text-fg block">{panelTotal}</span>
              <span className="text-[11px] text-fg-faint mt-0.5 block">{isInfoproduto ? 'Compras aprovadas no período' : 'Interessados e leads no período'}</span>
            </div>
          </div>

          {!isInfoproduto && (
            <div className="card bg-surface-raised p-3.5 flex flex-col justify-between border border-line-subtle rounded-xl">
              <div className="flex items-center justify-between">
                <span className="text-micro uppercase text-fg-subtle font-semibold flex items-center gap-1.5">
                  <Clock size={13} className="text-fg-muted" />
                  Aguardando atendimento
                </span>
                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/20">
                  Fila
                </span>
              </div>
              <div className="mt-2">
                <span className="num text-metric-sm font-bold text-fg block">{panelAwaitingCount}</span>
                <span className="text-[11px] text-fg-faint mt-0.5 block">No banco, mas nenhuma mensagem enviada ainda</span>
              </div>
            </div>
          )}
        </div>
      </div>


      {/* 6. Gráficos de Canais & Origens de Tráfego */}
      <div className="rise rise-5 grid grid-cols-1 md:grid-cols-2 gap-[var(--space-gutter)]">
        {/* Canais */}
        <div className="card-section p-[var(--space-card)] flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-h3 text-fg flex items-center gap-1.5 font-bold">
                <Radio size={15} className="text-emerald-400" />
                Canais de Atendimento
              </h3>
              <span className="text-micro text-fg-subtle">Volume Real</span>
            </div>
            <div className="space-y-3">
              <div>
                <div className="flex items-center justify-between text-micro mb-1">
                  <span className="inline-flex items-center gap-1.5 text-fg font-medium">
                    <MessageSquare size={13} className="text-emerald-400" />
                    WhatsApp
                  </span>
                  <span className="num font-bold text-fg">
                    {panelTotal > 0 ? 100 : 0}% <span className="text-fg-faint font-normal">({panelTotal} {isInfoproduto ? 'vendas' : 'contatos'})</span>
                  </span>
                </div>
                <div className="h-2 w-full bg-surface-inset rounded-full overflow-hidden">
                  <div className="h-full bg-emerald-400 rounded-full" style={{ width: panelTotal > 0 ? '100%' : '0%' }} />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between text-micro mb-1">
                  <span className="inline-flex items-center gap-1.5 text-fg font-medium">
                    <CheckCircle2 size={13} className="text-blue-400" />
                    Mensagens Enviadas
                  </span>
                  <span className="num font-bold text-fg">
                    <span className="text-fg-faint font-normal">{sentJobs} disparos ({deliveryRate}% entrega)</span>
                  </span>
                </div>
                <div className="h-2 w-full bg-surface-inset rounded-full overflow-hidden">
                  <div className="h-full bg-blue-400 rounded-full" style={{ width: `${Math.min(Number(deliveryRate), 100)}%` }} />
                </div>
              </div>
            </div>
          </div>
          <p className="text-[11px] text-fg-subtle mt-4 pt-3 border-t border-line-subtle flex items-center justify-between">
            <span>Taxa de Entrega WhatsApp: <strong className="text-emerald-400">{deliveryRate}%</strong></span>
            <Link href="/canais" className="text-brand-ink hover:underline font-semibold">Ver canais</Link>
          </p>
        </div>

        {/* Origens de Tráfego */}
        <div className="card-section p-[var(--space-card)] flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-h3 text-fg flex items-center gap-1.5 font-bold">
                <Globe size={15} className="text-blue-400" />
                Origens de Aquisição
              </h3>
              <span className="text-micro text-fg-subtle">Campanhas & Prospecção</span>
            </div>

            {panelTrafficBreakdown.length === 0 ? (
              <div className="py-8 text-center text-micro text-fg-subtle">
                Nenhum lead registrado no período selecionado.
              </div>
            ) : (
              <div className="space-y-3">
                {panelTrafficBreakdown.map((item, idx) => {
                  const pct = panelTotal > 0 ? Math.round((item.count / panelTotal) * 100) : 0
                  const colors = ['bg-blue-500', 'bg-cyan-400', 'bg-emerald-400', 'bg-purple-400', 'bg-amber-400']
                  const color = colors[idx % colors.length]
                  return (
                    <Link
                      key={item.source}
                      href={getInboxSourceHref(item.source)}
                      className="group block rounded-lg transition-colors hover:bg-surface-raised/60 focus-ring cursor-pointer"
                      aria-label={`Ver conversas da origem ${item.source} no Inbox`}
                    >
                      <div className="flex items-center justify-between gap-3 text-micro mb-1 px-1">
                        <span className="text-fg font-medium truncate max-w-[200px] group-hover:text-brand-ink transition-colors" title={item.source}>
                          {item.source}
                        </span>
                        <span className="num font-bold text-fg shrink-0">
                          {pct}% <span className="text-fg-faint font-normal">({item.count})</span>
                        </span>
                      </div>
                      <div className="h-2 w-full bg-surface-inset rounded-full overflow-hidden">
                        <div className={`h-full ${color} rounded-full`} style={{ width: `${pct}%` }} />
                      </div>
                    </Link>
                  )
                })}
              </div>
            )}
          </div>
          <p className="text-[11px] text-fg-subtle mt-4 pt-3 border-t border-line-subtle flex items-center justify-between">
            <span>Rastreamento Ativo UTM: <strong className="text-brand-ink">100%</strong></span>
            <Link href="/origens" className="text-brand-ink hover:underline font-semibold">Ver origens</Link>
          </p>
        </div>
      </div>
    </div>
  )
}
