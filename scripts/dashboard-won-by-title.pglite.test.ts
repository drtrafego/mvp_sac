// Início/Dashboard: ganho pelo TÍTULO da coluna (critério único de column-semantics.ts), contra PostgreSQL descartável (PGlite).
// Reproduz o defeito de 30/12/2026: empresa importada do CRM antigo (ids contrato-fechado, fechou-contrato, fechado-2) mostrava
// 0 ganhos porque a conta usava só os ids fixos 'fechado' e 'contrato_fechado'. Prova também que Gramado e Dr. Lucas (funil próprio)
// e as empresas de checkout seguem exatamente como eram, e que o "aguardando abordagem" não soma leads de outra empresa.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/dashboard-won-by-title.pglite.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { companies, recoveryLeads, settings, whatsappMessages } from '../src/lib/db/schema'
import {
  dashboardBusinessWonSql,
  dashboardLeadStatsSelect,
  dashboardWonStageIds,
  loadDashboardWonStageIds,
  resolveDashboardBusinessModel,
} from '../src/lib/dashboard/lead-stats'

type Harness = { db: unknown; close: () => Promise<void> }
let harness: Harness
const database = () => harness.db as typeof import('../src/lib/db').db

const WAGNER = 1 // CRM importado, modelo infoproduto, ids de título
const CASAL = 2 // CRM importado, modelo agencia (agendado + fechado contam como ganho)
const GRAMADO = 3 // funil próprio: 'fechado' = reserva
const LUCAS = 4 // funil próprio: 'consulta-agendada'
const LOJA = 5 // checkout, colunas padrão, compra aprovada
const SEM_COLUNAS = 6 // sem linha em settings

const WAGNER_COLUMNS = [
  { id: 'novos-leads', label: 'Novos Leads' },
  { id: 'em-contato', label: 'Em Contato' },
  { id: 'contrato-enviado', label: 'Contrato Enviado' },
  { id: 'contrato-fechado', label: 'CONTRATO FECHADO' },
  { id: 'atendimento-finalizado-sem-sucesso', label: 'ATENDIMENTO FINALIZADO SEM SUCESSO' },
  { id: 'perdido-2', label: 'Perdido' },
]
const CASAL_COLUMNS = [
  { id: 'novos-leads', label: 'Novos Leads' },
  { id: 'contrato-fechado', label: 'Contrato Fechado' },
  { id: 'nao-tem-interesse', label: 'Não tem interesse' },
]
const GRAMADO_COLUMNS = [{ id: 'novos-leads', label: 'Novos Leads' }, { id: 'fechado', label: 'Fechado' }]
const LUCAS_COLUMNS = [{ id: 'novos-leads', label: 'Novos Leads' }, { id: 'consulta-agendada', label: 'Consulta Agendada' }, { id: 'contrato-fechado', label: 'Contrato Fechado' }]
const LOJA_COLUMNS = [{ id: 'novo_contato', label: 'Novo Contato' }, { id: 'fechado', label: 'Fechado / Ganho' }, { id: 'perdido', label: 'Perdido' }]

let seq = 0
const NOW = new Date('2026-12-10T15:00:00Z')
function lead(companyId: number, values: Partial<typeof recoveryLeads.$inferInsert>) {
  seq += 1
  return {
    companyId, phone: `55119000${String(seq).padStart(5, '0')}`, platform: 'import_crm_antigo', eventType: 'lead_form_submitted',
    status: 'pending', createdAt: NOW, updatedAt: NOW, ...values,
  }
}

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([companies, settings, recoveryLeads, whatsappMessages])) as unknown as Harness
  const db = database()
  await db.insert(companies).values([
    { id: WAGNER, name: 'Wagner', slug: 'wagner-rocha' },
    { id: CASAL, name: 'Casal', slug: 'casal-do-trafego' },
    { id: GRAMADO, name: 'Gramado', slug: 'gramado-plaza' },
    { id: LUCAS, name: 'Lucas', slug: 'drlucas' },
    { id: LOJA, name: 'Loja', slug: 'isabela-fanini' },
    { id: SEM_COLUNAS, name: 'Sem colunas', slug: 'sem-colunas' },
  ])
  await db.insert(settings).values([
    { companyId: WAGNER, pipelineColumns: WAGNER_COLUMNS },
    { companyId: CASAL, pipelineColumns: CASAL_COLUMNS },
    { companyId: GRAMADO, pipelineColumns: GRAMADO_COLUMNS },
    { companyId: LUCAS, pipelineColumns: LUCAS_COLUMNS },
    { companyId: LOJA, pipelineColumns: LOJA_COLUMNS },
  ])
  await db.insert(recoveryLeads).values([
    // Wagner: 3 ganhos por título (um com valor), 1 enviado (espera), 1 sem sucesso, 2 novos, 1 já contatado
    lead(WAGNER, { pipelineStage: 'contrato-fechado', productValue: 500000 }),
    lead(WAGNER, { pipelineStage: 'contrato-fechado', productValue: 120000 }),
    lead(WAGNER, { pipelineStage: 'contrato-fechado' }),
    lead(WAGNER, { pipelineStage: 'contrato-enviado' }),
    lead(WAGNER, { pipelineStage: 'atendimento-finalizado-sem-sucesso' }),
    lead(WAGNER, { pipelineStage: 'novos-leads' }),
    lead(WAGNER, { pipelineStage: 'novos-leads' }),
    lead(WAGNER, { pipelineStage: 'em-contato', firstContactAt: NOW }),
    // Casal (agencia): 2 ganhos por título + 1 agendado nativo (conta como ganho no modelo agencia)
    lead(CASAL, { pipelineStage: 'contrato-fechado', productValue: 700000 }),
    lead(CASAL, { pipelineStage: 'contrato-fechado' }),
    lead(CASAL, { pipelineStage: 'agendado' }),
    lead(CASAL, { pipelineStage: 'nao-tem-interesse' }),
    // Gramado: 'fechado' é reserva; um lead com id de título que NÃO pode virar ganho no funil do Gramado
    lead(GRAMADO, { pipelineStage: 'fechado', firstContactAt: NOW }),
    lead(GRAMADO, { pipelineStage: 'contrato-fechado', firstContactAt: NOW }),
    // Dr. Lucas: 'fechado' = procedimento realizado; 'contrato-fechado' não é ganho do funil dele
    lead(LUCAS, { pipelineStage: 'fechado', firstContactAt: NOW }),
    lead(LUCAS, { pipelineStage: 'consulta-agendada', firstContactAt: NOW }),
    lead(LUCAS, { pipelineStage: 'contrato-fechado', firstContactAt: NOW }),
    // Loja (checkout): compra aprovada, ganho nativo 'fechado' e um id de título que a loja não tem como coluna
    lead(LOJA, { platform: 'kiwify', eventType: 'compra_aprovada', status: 'approved', productValue: 9700 }),
    lead(LOJA, { platform: 'kiwify', eventType: 'compra_aprovada', status: 'approved', productValue: 9700 }),
    lead(LOJA, { pipelineStage: 'fechado' }),
    lead(LOJA, { pipelineStage: 'novo_contato', eventType: 'boleto' }),
    lead(SEM_COLUNAS, { pipelineStage: 'contrato-fechado' }),
    lead(SEM_COLUNAS, { pipelineStage: 'fechado' }),
  ])
})

after(async () => { await harness.close() })

async function stats(companyId: number, slug: string, extras?: readonly string[]) {
  const model = resolveDashboardBusinessModel(slug)
  const [row] = await database().select(dashboardLeadStatsSelect(model, extras)).from(recoveryLeads).where(eq(recoveryLeads.companyId, companyId))
  return row!
}

describe('dashboardWonStageIds (ids de ganho pelo título)', () => {
  test('pega os títulos de ganho de empresa importada do CRM e ignora espera, perda e "sem sucesso"', () => {
    assert.deepEqual(dashboardWonStageIds(WAGNER_COLUMNS), ['contrato-fechado'])
    assert.deepEqual(dashboardWonStageIds([
      { id: 'fechou-contrato', label: 'FECHOU CONTRATO' },
      { id: 'fechado-2', label: 'Fechado' },
      { id: 'fechamento', label: 'Fechamento' },
      { id: 'agendamento-de-visita', label: 'AGENDAMENTO DE VISITA' },
      { id: 'aguardando-contrato', label: 'Aguardando Contrato' },
      { id: 'pos-venda', label: 'Pós-venda' },
      { id: 'reuniao-de-fechamento', label: 'Reunião de fechamento' },
      { id: 'perdido', label: 'Perdido' },
    ]).sort(), ['fechado-2', 'fechamento', 'fechou-contrato'])
  })

  test('entrada inválida vira lista vazia, sem estourar', () => {
    for (const bad of [null, undefined, 'x', 3, {}, [], [null], [{}], [{ id: 5, label: 'Fechado' }], [{ id: '  ', label: 'Fechado' }]]) {
      assert.deepEqual(dashboardWonStageIds(bad), [])
    }
  })

  test('id em maiúsculas sai em minúsculas (a conta compara lower(pipeline_stage))', () => {
    assert.deepEqual(dashboardWonStageIds([{ id: 'Contrato-Fechado', label: 'Contrato Fechado' }]), ['contrato-fechado'])
  })
})

describe('Dashboard: ganho por título nas empresas importadas do CRM', () => {
  test('ANTES (só ids fixos): Wagner e Casal mostram 0 ganhos, o defeito reproduzido', async () => {
    assert.equal((await stats(WAGNER, 'wagner-rocha')).fechadosTotal, 0)
    assert.equal((await stats(CASAL, 'casal-do-trafego')).fechadosTotal, 1) // só o 'agendado' nativo
  })

  test('DEPOIS: Wagner conta os 3 contratos fechados, com valor, e sai da fila de abordagem', async () => {
    const extras = await loadDashboardWonStageIds(database(), WAGNER)
    assert.deepEqual(extras, ['contrato-fechado'])
    const row = await stats(WAGNER, 'wagner-rocha', extras)
    assert.equal(row.fechadosTotal, 3)
    assert.equal(Number(row.valorFechadoCents), 620000)
    assert.equal(row.fechado, 3)
    assert.equal(row.qualificadosTotal, 3)
    // Wagner tem 8 leads, 1 já contatado: 7 sem contato, menos os 3 ganhos = 4
    assert.equal(row.aguardandoAbordagem, 4)
  })

  test('DEPOIS: Casal (modelo agencia) soma os 2 contratos aos agendados que já contava', async () => {
    const extras = await loadDashboardWonStageIds(database(), CASAL)
    const row = await stats(CASAL, 'casal-do-trafego', extras)
    assert.equal(row.fechadosTotal, 3)
    assert.equal(Number(row.valorFechadoCents), 700000)
    assert.equal(row.fechado, 2)
    assert.equal(row.agendado, 1)
  })
})

describe('regressão: quem tem funil próprio ou checkout não muda', () => {
  test('Gramado: a lista de título é ignorada, o número é o do funil de reserva', async () => {
    const sem = await stats(GRAMADO, 'gramado-plaza')
    const com = await stats(GRAMADO, 'gramado-plaza', ['contrato-fechado', 'fechado-2'])
    assert.equal(sem.fechadosTotal, 1)
    assert.deepEqual(com, sem)
  })

  test('Dr. Lucas: idem, "contrato-fechado" não vira procedimento realizado', async () => {
    const sem = await stats(LUCAS, 'drlucas')
    const com = await stats(LUCAS, 'drlucas', await loadDashboardWonStageIds(database(), LUCAS))
    assert.equal(sem.fechadosTotal, 2) // 'fechado' + 'consulta-agendada'
    assert.deepEqual(com, sem)
  })

  test('Checkout com colunas padrão: compra aprovada e "Fechado / Ganho" dão o mesmo número de antes', async () => {
    const sem = await stats(LOJA, 'isabela-fanini')
    const extras = await loadDashboardWonStageIds(database(), LOJA)
    assert.deepEqual(extras, ['fechado'])
    const com = await stats(LOJA, 'isabela-fanini', extras)
    assert.equal(sem.fechadosTotal, 3)
    assert.equal(sem.aprovada, 2)
    assert.deepEqual(com, sem)
  })

  test('Empresa sem linha em settings: lista vazia e o número de sempre', async () => {
    assert.deepEqual(await loadDashboardWonStageIds(database(), SEM_COLUNAS), [])
    assert.equal((await stats(SEM_COLUNAS, 'sem-colunas')).fechadosTotal, 1) // só o 'fechado' nativo
  })
})

describe('"aguardando abordagem" (Origens e Dashboard) não soma leads de outra empresa', () => {
  async function awaiting(companyId: number, slug: string, extras: readonly string[]) {
    const model = resolveDashboardBusinessModel(slug)
    const [row] = await database()
      .select({ total: sql<number>`cast(count(*) as int)` })
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.companyId, companyId), isNull(recoveryLeads.firstContactAt), sql`not ${dashboardBusinessWonSql(model, extras)}`))
    return row!.total
  }

  test('Wagner: 4 aguardando, e não 4 mais as compras aprovadas e os ganhos das outras empresas', async () => {
    assert.equal(await awaiting(WAGNER, 'wagner-rocha', ['contrato-fechado']), 4)
  })

  test('Loja de checkout: compra aprovada não conta como aguardando e nada de outra empresa entra', async () => {
    // 4 leads da loja: 2 compras aprovadas (ganho), 'fechado' (ganho) e 1 boleto sem contato
    assert.equal(await awaiting(LOJA, 'isabela-fanini', []), 1)
  })
})

describe('ligação: as telas que contam ganho passam a lista de títulos', () => {
  const read = (relative: string) => fs.readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8')

  test('Dashboard, Origens e API v1 leem os ids de ganho da empresa e os passam às três contas', () => {
    const page = read('src/app/(dashboard)/page.tsx')
    assert.match(page, /const wonStageIds = await loadDashboardWonStageIds\(db, cid\)/)
    assert.equal((page.match(/dashboardLeadStatsSelect\(businessModel, wonStageIds\)/g) ?? []).length, 2)
    assert.match(page, /dashboardBusinessWonSql\(businessModel, wonStageIds\)/)
    assert.doesNotMatch(page, /dashboardLeadStatsSelect\(businessModel\)/)
    assert.doesNotMatch(page, /dashboardBusinessWonSql\(businessModel\)/)

    const origens = read('src/app/(dashboard)/origens/page.tsx')
    assert.match(origens, /const wonStageIds = await loadDashboardWonStageIds\(db, cid\)/)
    assert.match(origens, /dashboardBusinessWonSql\(businessModel, wonStageIds\)/)
    assert.doesNotMatch(origens, /dashboardBusinessWonSql\(businessModel\)/)

    const api = read('src/app/api/v1/companies/[idOrSlug]/analytics/route.ts')
    assert.match(api, /const wonStageIds = await loadDashboardWonStageIds\(db, cid\)/)
    assert.match(api, /dashboardLeadStatsSelect\(businessModel, wonStageIds\)/)
    assert.doesNotMatch(api, /dashboardLeadStatsSelect\(businessModel\)/)
  })
})
