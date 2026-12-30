// Leitura do Analytics, filas de retorno e Calendário contra Postgres de teste (PGlite).
// Prova: ganho por título de coluna personalizada, período em horário de Brasília, isolamento por empresa.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/crm-analytics-loader.pglite.test.ts
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { companies, recoveryLeads, settings } from '@/lib/db/schema'
import { loadCrmAnalytics, loadFollowUpQueues, loadMonthCalendar, previousPeriod, resolveCalendarMonth, shiftMonth } from '@/lib/dashboard/crm-analytics'

type Harness = { db: unknown; close: () => Promise<void> }
let harness: Harness
const database = () => harness.db as typeof import('@/lib/db').db
const NOW = new Date('2026-12-30T15:00:00Z')

const COLUMNS = [
  { id: 'novos', label: 'Novos Leads', color: '#111' },
  { id: 'em-contato', label: 'Em Contato', color: '#222' },
  { id: 'fechou-contrato', label: 'FECHOU CONTRATO', color: '#333' },
  { id: 'perdido', label: 'Perdido', color: '#444' },
]

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([companies, settings, recoveryLeads])) as unknown as Harness
  const db = database()
  await db.insert(companies).values([{ id: 1, name: 'Alfa', slug: 'alfa' }, { id: 2, name: 'Beta', slug: 'beta' }])
  await db.insert(settings).values([{ companyId: 1, pipelineColumns: COLUMNS }])
  const lead = (id: number, companyId: number, stage: string | null, createdAt: string, extra: Record<string, unknown> = {}) => ({
    id, companyId, phone: `55119${String(id).padStart(8, '0')}`, eventType: 'lead_form_submitted', platform: 'sac', name: `Lead ${id}`,
    pipelineStage: stage, createdAt: new Date(createdAt), trackingSource: 'meta_ads', ...extra,
  })
  await db.insert(recoveryLeads).values([
    lead(1, 1, 'fechou-contrato', '2026-12-10T15:00:00Z', { productValue: 200000, utmCampaign: 'camp-a' }),
    lead(2, 1, 'fechou-contrato', '2026-12-11T15:00:00Z', { utmCampaign: 'camp-a' }),
    lead(3, 1, 'em-contato', '2026-12-12T15:00:00Z', { utmCampaign: 'camp-a', followUpDate: new Date('2026-12-28T15:00:00Z'), followUpNote: 'ligar' }),
    lead(4, 1, 'perdido', '2026-12-13T15:00:00Z'),
    lead(5, 1, 'novos', '2026-12-14T15:00:00Z', { followUpDate: new Date('2026-12-30T21:00:00Z'), followUpHasTime: true }),
    // 01/12 02:30 UTC = 30/11 23:30 em Brasília: fora de dezembro
    lead(6, 1, 'novos', '2026-12-01T02:30:00Z'),
    // período anterior (30 dias antes de 01/12..30/12 = 01/11..30/11)
    lead(7, 1, 'fechou-contrato', '2026-11-15T15:00:00Z'),
    lead(8, 1, 'novos', '2026-11-16T15:00:00Z'),
    // outra empresa
    lead(9, 2, 'fechado', '2026-12-10T15:00:00Z', { productValue: 999900 }),
  ])
})

after(async () => { await harness.close() })

describe('loadCrmAnalytics', () => {
  test('conta ganho pelo título da coluna personalizada, só da empresa, no período em horário de Brasília', async () => {
    const data = await loadCrmAnalytics(database(), 1, { from: '2026-12-01', to: '2026-12-30' }, {}, NOW)
    assert.equal(data.period.from, '2026-12-01')
    assert.equal(data.report.overview.totalLeads.current, 5)
    assert.equal(data.report.overview.won.current, 2)
    assert.equal(data.report.overview.wonValueCents.current, 200000)
    // o lead 6 entrou 23:30 de 30/11 em Brasília: pertence ao período anterior
    assert.equal(data.report.overview.totalLeads.previous, 3)
    assert.equal(data.report.overview.won.previous, 1)
    const funnel = Object.fromEntries(data.report.conversion.funnel.map(stage => [stage.id, stage.leads]))
    assert.equal(funnel['fechou-contrato'], 2)
    assert.equal(funnel['perdido'], 1)
    assert.equal(data.truncated, false)
  })

  test('outra empresa não aparece e usa o pipeline padrão (Fechamento)', async () => {
    const data = await loadCrmAnalytics(database(), 2, { from: '2026-12-01', to: '2026-12-30' }, {}, NOW)
    assert.equal(data.report.overview.totalLeads.current, 1)
    assert.equal(data.report.overview.won.current, 1)
    assert.equal(data.report.overview.wonValueCents.current, 999900)
  })

  test('filtro por etapa e abertura padrão em 30 dias', async () => {
    const filtered = await loadCrmAnalytics(database(), 1, { from: '2026-12-01', to: '2026-12-30' }, { stage: 'fechou-contrato' }, NOW)
    assert.equal(filtered.report.overview.totalLeads.current, 2)
    const fallback = await loadCrmAnalytics(database(), 1, {}, {}, NOW)
    assert.equal(fallback.period.key, '30d')
  })

  test('período inválido cai em 30 dias e "todo o período" abre desde o início, sem período anterior', async () => {
    const invalid = await loadCrmAnalytics(database(), 1, { period: 'lixo' }, {}, NOW)
    assert.equal(invalid.period.key, '30d')
    const impossible = await loadCrmAnalytics(database(), 1, { from: '2026-02-30', to: '2026-03-01' }, {}, NOW)
    assert.equal(impossible.period.key, '30d')
    const all = await loadCrmAnalytics(database(), 1, { period: 'all' }, {}, NOW)
    assert.equal(all.period.from, '2000-01-01')
    assert.equal(all.report.overview.totalLeads.current, 8)
    assert.equal(all.report.overview.totalLeads.previous, 0)
  })

  test('período anterior tem a mesma duração', () => {
    assert.deepEqual(previousPeriod({ from: '2026-12-01', to: '2026-12-30' }), { from: '2026-11-01', to: '2026-11-30' })
    assert.deepEqual(previousPeriod({ from: '2026-12-30', to: '2026-12-30' }), { from: '2026-12-29', to: '2026-12-29' })
  })
})

describe('filas de retorno e calendário', () => {
  test('filas: vencido e hoje da empresa, sem ganho nem perda', async () => {
    const queues = await loadFollowUpQueues(database(), 1, NOW)
    assert.deepEqual(queues.overdue.map(item => item.id), [3])
    assert.deepEqual(queues.today.map(item => item.id), [5])
    assert.equal(queues.overdue[0].note, 'ligar')
  })

  test('calendário de dezembro: retornos no dia certo e leads criados por dia', async () => {
    const calendar = await loadMonthCalendar(database(), 1, '2026-12', NOW)
    const days = calendar.weeks.flat()
    assert.deepEqual(days.find(day => day.day === '2026-12-28')?.followUps.map(item => item.name), ['Lead 3'])
    assert.deepEqual(days.find(day => day.day === '2026-12-30')?.followUps.map(item => item.name), ['Lead 5'])
    assert.equal(days.find(day => day.day === '2026-12-10')?.createdCount, 1)
    // lead 6 entrou 23:30 de 30/11 em Brasília
    assert.equal(days.find(day => day.day === '2026-11-30')?.createdCount, 1)
    assert.equal(calendar.totalFollowUps, 2)
  })

  test('mês inválido cai no mês de hoje e a navegação anda certo', () => {
    assert.equal(resolveCalendarMonth('lixo', NOW), '2026-12')
    assert.equal(resolveCalendarMonth('2027-02', NOW), '2027-02')
    assert.equal(resolveCalendarMonth('9999-12', NOW), '2026-12')
    assert.equal(shiftMonth('2026-12', 1), '2027-01')
    assert.equal(shiftMonth('2026-01', -1), '2025-12')
  })
})
