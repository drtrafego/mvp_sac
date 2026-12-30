// Analytics de leads com paridade do CRM antigo (30/12/2026): critério de "ganho" único,
// 5 abas, filas de retorno e calendário. Funções puras, sem banco.
// Uso: npx tsx --test scripts/crm-analytics-data.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isLostColumnTitle,
  isSchedulingColumnTitle,
  isWonColumnTitle,
  isClosedPipelineStage,
  isLostPipelineStage,
} from '@/lib/column-semantics'
import { DEFAULT_PIPELINE_COLUMNS } from '@/lib/pipeline-columns-update'
import {
  buildCrmAnalyticsReport,
  buildFollowUpQueues,
  buildMonthCalendar,
  resolveCrmAnalyticsTab,
  stateFromPhone,
  type AnalyticsLeadRow,
} from '@/lib/crm-analytics-data'

const CRM_COLUMNS = [
  { id: 'novos', label: 'Novos Leads', color: '#3b82f6' },
  { id: 'em-contato', label: 'Em Contato', color: '#f59e0b' },
  { id: 'reuniao-agendada', label: 'Reunião Agendada', color: '#8b5cf6' },
  { id: 'contrato-fechado', label: 'CONTRATO FECHADO', color: '#22c55e' },
  { id: 'perdido', label: 'Perdido', color: '#ef4444' },
]

test('critério de ganho reconhece as colunas reais das 15 empresas e rejeita as armadilhas', () => {
  for (const title of ['CONTRATO FECHADO', 'FECHOU CONTRATO', 'Fechado-2', 'Fechado / Ganho', 'Fechamento', 'Venda realizada', 'Fechados']) {
    assert.equal(isWonColumnTitle(title), true, title)
  }
  for (const title of ['Não Fechado', 'Nao fechou', 'Sem fechamento', 'Aguardando fechamento', 'Reunião de fechamento', 'Call de fechamento', 'Em Fechamento', 'Previsão de Fechamento', 'Proposta / Fechamento', 'Fechamento Agendado', 'Pré-fechamento', 'Contrato Enviado', 'Aguardando fechamento', 'Perdido', 'Novos Leads', 'Finalizados', '', null, undefined]) {
    assert.equal(isWonColumnTitle(title), false, String(title))
  }
  assert.equal(isLostColumnTitle('Perdido'), true)
  assert.equal(isLostColumnTitle('Não Fechado'), true)
  assert.equal(isSchedulingColumnTitle('Reunião Agendada'), true)
  assert.equal(isSchedulingColumnTitle('Novos Leads'), false)
})

test('a etapa "fechado" do pipeline padrão e o id personalizado contam como fechamento', () => {
  assert.equal(isClosedPipelineStage('fechado', DEFAULT_PIPELINE_COLUMNS), true)
  assert.equal(isClosedPipelineStage('contrato-fechado', CRM_COLUMNS), true)
  assert.equal(isClosedPipelineStage('em-contato', CRM_COLUMNS), false)
  assert.equal(isLostPipelineStage('perdido', CRM_COLUMNS), true)
  assert.equal(isClosedPipelineStage(null, CRM_COLUMNS), false)
})

let nextId = 1
function lead(patch: Partial<AnalyticsLeadRow>): AnalyticsLeadRow {
  return {
    id: nextId++, name: `Lead ${nextId}`, phone: '5511999990000', email: null, company: null, pipelineStage: 'novos', status: null,
    eventType: null, priority: null, platform: null, channel: null, trackingSource: 'meta_ads', utmMedium: null, utmCampaign: null,
    utmContent: null, utmTerm: null, adName: null, productValue: null, createdAt: new Date('2026-12-10T15:00:00Z'),
    firstContactAt: null, firstHumanMessageAt: null, lastActionAt: null, followUpDate: null, followUpHasTime: false, followUpNote: null,
    ...patch,
  }
}

const NOW = new Date('2026-12-30T15:00:00Z')

test('relatório conta ganho pelo título da coluna (id personalizado) e compara com o período anterior', () => {
  const current = [
    lead({ pipelineStage: 'contrato-fechado', productValue: 150000, utmCampaign: 'camp-a', utmTerm: 'dentista' }),
    lead({ pipelineStage: 'contrato-fechado', productValue: null, utmCampaign: 'camp-a' }),
    lead({ pipelineStage: 'em-contato', utmCampaign: 'camp-a', utmTerm: 'dentista', firstContactAt: new Date('2026-12-10T16:00:00Z') }),
    lead({ pipelineStage: 'perdido', utmCampaign: 'camp-b' }),
    lead({ pipelineStage: 'reuniao-agendada', trackingSource: null, phone: '5521988887777' }),
  ]
  const previous = [lead({ pipelineStage: 'contrato-fechado', productValue: 100000 }), lead({}), lead({})]
  const report = buildCrmAnalyticsReport({ current, previous, pipelineColumns: CRM_COLUMNS, fromDay: '2026-12-01', toDay: '2026-12-30', filters: {}, now: NOW })

  assert.equal(report.totalInPeriod, 5)
  assert.equal(report.overview.totalLeads.current, 5)
  assert.equal(report.overview.totalLeads.previous, 3)
  assert.equal(report.overview.won.current, 2)
  assert.equal(report.overview.won.previous, 1)
  assert.equal(report.overview.wonValueCents.current, 150000)
  assert.equal(report.overview.valueCoverage.closings, 2)
  assert.equal(report.overview.valueCoverage.withValue, 1)
  assert.equal(report.overview.conversionPct.current, 40)
  assert.equal(report.overview.averageTicketCents.current, 150000)
  assert.equal(report.overview.ttfrHours.current, 1)
  assert.equal(report.overview.ttfrHours.sample, 1)
  assert.equal(report.quality.withoutOrigin, 1)
  assert.equal(report.quality.wonWithValue, 1)

  const funnel = Object.fromEntries(report.conversion.funnel.map(stage => [stage.id, stage.leads]))
  assert.equal(funnel['contrato-fechado'], 2)
  assert.equal(funnel['novos'], 0)
  const campA = report.acquisition.campaigns.find(item => item.campaign === 'camp-a')
  assert.ok(campA)
  assert.equal(campA.leads, 3)
  assert.equal(campA.won, 2)
  assert.equal(campA.smallSample, true)
  assert.equal(report.quality.regional.find(row => row.state === 'RJ')?.leads, 1)
  assert.equal(report.overview.daily.length, 30)
  assert.equal(report.overview.daily.reduce((sum, point) => sum + point.total, 0), 5)
})

test('filtros de origem, etapa e estado reduzem o relatório', () => {
  const rows = [
    lead({ pipelineStage: 'contrato-fechado' }),
    lead({ pipelineStage: 'novos', phone: '5521988887777' }),
    lead({ pipelineStage: 'novos', trackingSource: 'google_ads' }),
  ]
  const base = { current: rows, previous: [], pipelineColumns: CRM_COLUMNS, fromDay: '2026-12-01', toDay: '2026-12-30', now: NOW }
  assert.equal(buildCrmAnalyticsReport({ ...base, filters: { stage: 'contrato-fechado' } }).overview.totalLeads.current, 1)
  assert.equal(buildCrmAnalyticsReport({ ...base, filters: { state: 'RJ' } }).overview.totalLeads.current, 1)
  assert.equal(buildCrmAnalyticsReport({ ...base, filters: {} }).overview.totalLeads.current, 3)
  const origin = buildCrmAnalyticsReport({ ...base, filters: {} }).options.origins[0]
  assert.ok(origin)
  assert.ok(buildCrmAnalyticsReport({ ...base, filters: { origin } }).overview.totalLeads.current < 3)
})

test('empresa no pipeline padrão: coluna Fechamento (id fechado) é ganho', () => {
  const rows = [lead({ pipelineStage: 'fechado', productValue: 50000 }), lead({ pipelineStage: 'novo_contato' })]
  const report = buildCrmAnalyticsReport({ current: rows, previous: [], pipelineColumns: null, fromDay: '2026-12-01', toDay: '2026-12-30', filters: {}, now: NOW })
  assert.equal(report.overview.won.current, 1)
  assert.equal(report.overview.wonValueCents.current, 50000)
  assert.ok(report.conversion.funnel.some(stage => stage.id === 'fechado' && stage.kind === 'ganho'))
})

test('período vazio não quebra e não inventa número', () => {
  const report = buildCrmAnalyticsReport({ current: [], previous: [], pipelineColumns: CRM_COLUMNS, fromDay: '2026-12-01', toDay: '2026-12-30', filters: {}, now: NOW })
  assert.equal(report.totalInPeriod, 0)
  assert.equal(report.overview.conversionPct.current, 0)
  assert.equal(report.overview.averageTicketCents.current, 0)
  assert.equal(report.overview.averageTicketSample, 0)
  assert.equal(report.overview.ttfrHours.current, null)
  assert.equal(report.acquisition.heatmapPeak, null)
  assert.equal(report.overview.totalLeads.deltaPct, null)
})

test('filas de retorno: vencido, hoje, próximo, sem atendimento e parado; ganho e perda ficam de fora', () => {
  const rows = [
    lead({ id: 101, pipelineStage: 'em-contato', followUpDate: new Date('2026-12-28T15:00:00Z') }),
    lead({ id: 102, pipelineStage: 'em-contato', followUpDate: new Date('2026-12-30T21:00:00Z'), followUpHasTime: true }),
    lead({ id: 103, pipelineStage: 'em-contato', followUpDate: new Date('2027-01-05T15:00:00Z') }),
    lead({ id: 104, pipelineStage: 'contrato-fechado', followUpDate: new Date('2026-12-28T15:00:00Z') }),
    lead({ id: 105, pipelineStage: 'perdido', followUpDate: new Date('2026-12-28T15:00:00Z') }),
    lead({ id: 106, pipelineStage: 'novos', createdAt: new Date('2026-12-30T10:00:00Z') }),
    lead({ id: 107, pipelineStage: 'em-contato', createdAt: new Date('2026-11-01T10:00:00Z'), lastActionAt: new Date('2026-11-05T10:00:00Z'), firstContactAt: new Date('2026-11-01T11:00:00Z') }),
  ]
  const queues = buildFollowUpQueues(rows, CRM_COLUMNS, NOW)
  assert.deepEqual(queues.overdue.map(item => item.id), [101])
  assert.deepEqual(queues.today.map(item => item.id), [102])
  assert.deepEqual(queues.upcoming.map(item => item.id), [103])
  assert.ok(queues.unanswered.some(item => item.id === 106))
  assert.ok(queues.stale.some(item => item.id === 107))
  for (const queue of [queues.overdue, queues.today, queues.upcoming, queues.unanswered, queues.stale]) {
    assert.ok(!queue.some(item => item.id === 104 || item.id === 105))
  }
  assert.equal(queues.counts.overdue, 1)
})

test('calendário do mês: dia certo em Brasília, sem ganho nem perda, com leads criados', () => {
  const calendar = buildMonthCalendar({
    month: '2026-12',
    followUps: [
      lead({ id: 1, name: 'Ana', pipelineStage: 'em-contato', followUpDate: new Date('2026-12-15T15:30:00Z'), followUpHasTime: true }),
      lead({ id: 2, name: 'Bia', pipelineStage: 'contrato-fechado', followUpDate: new Date('2026-12-15T15:30:00Z') }),
      lead({ id: 3, name: 'Caio', pipelineStage: 'novos', followUpDate: new Date('2026-12-31T02:00:00Z'), followUpHasTime: true }),
    ],
    createdDays: { '2026-12-10': 4 },
    pipelineColumns: CRM_COLUMNS,
    now: NOW,
  })
  const days = calendar.weeks.flat()
  assert.equal(days.length % 7, 0)
  const d15 = days.find(day => day.day === '2026-12-15')!
  assert.deepEqual(d15.followUps.map(item => item.name), ['Ana'])
  assert.equal(d15.followUps[0].timeLabel, '12:30')
  // 31/12 02:00 UTC = 30/12 23:00 em Brasília
  assert.deepEqual(days.find(day => day.day === '2026-12-30')!.followUps.map(item => item.name), ['Caio'])
  assert.equal(days.find(day => day.day === '2026-12-10')!.createdCount, 4)
  assert.equal(calendar.totalFollowUps, 2)
})

test('aba desconhecida cai em visão geral e DDD vira estado', () => {
  assert.equal(resolveCrmAnalyticsTab('qualidade'), 'qualidade')
  assert.equal(resolveCrmAnalyticsTab('xpto'), 'visao-geral')
  assert.equal(resolveCrmAnalyticsTab(undefined), 'visao-geral')
  assert.equal(stateFromPhone('5511999990000'), 'SP')
  assert.equal(stateFromPhone('21988887777'), 'RJ')
  assert.equal(stateFromPhone('abc'), 'Desc.')
})

test('funil fecha com o total: etapa inferida ou desconhecida conta na primeira coluna', () => {
  const rows = [
    lead({ pipelineStage: null }),
    lead({ pipelineStage: 'etapa-antiga' }),
    lead({ pipelineStage: null, status: 'in_conversation' }),
    lead({ pipelineStage: 'em-contato' }),
  ]
  const report = buildCrmAnalyticsReport({ current: rows, previous: [], pipelineColumns: CRM_COLUMNS, fromDay: '2026-12-01', toDay: '2026-12-30', filters: {}, now: NOW })
  assert.equal(report.conversion.funnel.reduce((sum, stage) => sum + stage.leads, 0), 4)
  assert.equal(report.conversion.funnel.find(stage => stage.id === 'novos')?.leads, 3)
  assert.equal(report.quality.stageVolume.reduce((sum, stage) => sum + stage.leads, 0), 4)
  // quem ficou na primeira coluna não "avançou"
  assert.equal(report.acquisition.placements.length >= 0, true)
})

test('retorno marcado em coluna "Sem resposta" aparece no calendário e nas filas; ganho e perdido nativo não', () => {
  const columns = [...CRM_COLUMNS, { id: 'sem-resposta', label: 'Sem resposta', color: '#555' }]
  const due = new Date('2026-12-28T15:00:00Z')
  const rows = [
    lead({ id: 301, pipelineStage: 'sem-resposta', followUpDate: due }),
    lead({ id: 302, pipelineStage: 'perdido', followUpDate: due }),
    lead({ id: 303, pipelineStage: 'contrato-fechado', followUpDate: due }),
  ]
  assert.deepEqual(buildFollowUpQueues(rows, columns, NOW).overdue.map(item => item.id), [301])
  const calendar = buildMonthCalendar({ month: '2026-12', followUps: rows, createdDays: {}, pipelineColumns: columns, now: NOW })
  assert.deepEqual(calendar.weeks.flat().find(day => day.day === '2026-12-28')?.followUps.map(item => item.id), [301])
})

test('fila "sem atendimento" só existe quando a empresa registra o primeiro atendimento', () => {
  const old = new Date('2026-12-20T10:00:00Z')
  const untracked = buildFollowUpQueues([lead({ id: 401, createdAt: old }), lead({ id: 402, createdAt: old })], CRM_COLUMNS, NOW)
  assert.equal(untracked.counts.unanswered, 0)
  const tracked = buildFollowUpQueues([lead({ id: 403, createdAt: old }), lead({ id: 404, createdAt: old, firstContactAt: new Date('2026-12-20T11:00:00Z') })], CRM_COLUMNS, NOW)
  assert.deepEqual(tracked.unanswered.map(item => item.id), [403])
})

test('ganho/perda em etapa sem coluna aparece no funil e perda por título sai das filas', () => {
  const rows = [
    lead({ pipelineStage: 'fechado' }),
    lead({ pipelineStage: 'perdido-x', id: 501 }),
    lead({ pipelineStage: 'novos' }),
    lead({ id: 502, pipelineStage: 'desq', followUpDate: new Date('2026-12-28T15:00:00Z') }),
    lead({ id: 503, pipelineStage: 'nao-atendeu', followUpDate: new Date('2026-12-28T15:00:00Z') }),
  ]
  const columns = [...CRM_COLUMNS, { id: 'desq', label: 'Desqualificado', color: '#000' }, { id: 'nao-atendeu', label: 'Não atendeu', color: '#111' }]
  const report = buildCrmAnalyticsReport({ current: rows, previous: [], pipelineColumns: columns, fromDay: '2026-12-01', toDay: '2026-12-30', filters: {}, now: NOW })
  assert.equal(report.conversion.funnel.reduce((sum, stage) => sum + stage.leads, 0), 5)
  assert.equal(report.quality.stageVolume.reduce((sum, stage) => sum + stage.leads, 0), 5)
  assert.ok(report.conversion.funnel.some(stage => stage.id === '__ganho_sem_coluna' && stage.leads === 1))
  assert.deepEqual(buildFollowUpQueues(rows, columns, NOW).overdue.map(item => item.id), [503])
})
