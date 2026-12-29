// Teste do remapeamento 'agendado' -> id real da coluna de sucesso da
// empresa (remapNativeStageToRealColumn, src/lib/sync-agents.ts), exportado
// desde 29/12/2026 pra ser reaproveitado pelo webhook de conversão do Hermes
// (src/app/api/webhooks/hermes/[slug]/conversion/route.ts). Achado real:
// esse webhook gravava 'agendado' cru, sem passar pelo mesmo remapeamento
// que o sync-agents.ts já aplicava — 124 reservas confirmadas do Gramado
// ficaram presas em "Agendado" em vez de "Fechado" no Kanban.
//
// Uso: node --experimental-test-module-mocks --import tsx --test scripts/sync-agents-remap-stage.pglite.test.ts
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mock } from 'node:test'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

let harness: Awaited<ReturnType<typeof createSacTestDatabase>>
let remapNativeStageToRealColumn: typeof import('../src/lib/sync-agents').remapNativeStageToRealColumn
let __resetSyncAgentsStageCacheForTests: typeof import('../src/lib/sync-agents').__resetSyncAgentsStageCacheForTests
let pipelineStagesProtectedFromRegression: typeof import('../src/app/api/webhooks/hermes/[slug]/conversion/route').pipelineStagesProtectedFromRegression

before(async () => {
  harness = await createSacTestDatabase([schema.companies, schema.settings])
  mock.module('@/lib/db', { namedExports: { db: harness.db } })
  ;({ remapNativeStageToRealColumn, __resetSyncAgentsStageCacheForTests } = await import('../src/lib/sync-agents'))
  ;({ pipelineStagesProtectedFromRegression } = await import('../src/app/api/webhooks/hermes/[slug]/conversion/route'))
})

after(async () => {
  await harness.pg.close()
})

test('gramado-plaza: agendado vira fechado (id customizado), igual ao sync', async () => {
  __resetSyncAgentsStageCacheForTests()
  await harness.db.insert(schema.companies).values({ id: 901, name: 'Gramado Teste', slug: 'gramado-plaza-teste-901' })
  await harness.db.insert(schema.settings).values({
    companyId: 901,
    pipelineColumns: [
      { id: 'novos-leads', label: 'Novos Leads', color: '#000000' },
      { id: 'em-contato', label: 'Em Contato', color: '#000000' },
      { id: 'fechado', label: 'Fechado', color: '#000000' },
      { id: 'perdido', label: 'Perdido', color: '#000000' },
    ],
  })
  const resultado = await remapNativeStageToRealColumn('gramado-plaza', 901, 'agendado')
  assert.equal(resultado, 'fechado')
})

test('empresa sem pipeline_columns customizado: agendado fica agendado (sem remapeamento)', async () => {
  __resetSyncAgentsStageCacheForTests()
  await harness.db.insert(schema.companies).values({ id: 902, name: 'Sem Customização', slug: 'generica-902' })
  await harness.db.insert(schema.settings).values({ companyId: 902, pipelineColumns: null })
  const resultado = await remapNativeStageToRealColumn('gramado-plaza', 902, 'agendado')
  assert.equal(resultado, 'agendado')
})

test('slug sem entrada no CUSTOM_PIPELINE_STAGE_MAP: agendado fica agendado mesmo com customização', async () => {
  __resetSyncAgentsStageCacheForTests()
  await harness.db.insert(schema.companies).values({ id: 903, name: 'Outra Empresa', slug: 'outra-empresa-903' })
  await harness.db.insert(schema.settings).values({
    companyId: 903,
    pipelineColumns: [{ id: 'fechado', label: 'Fechado', color: '#000000' }],
  })
  const resultado = await remapNativeStageToRealColumn('outra-empresa-903', 903, 'agendado')
  assert.equal(resultado, 'agendado')
})

// Achado real do qa (29/12/2026): a 1ª versão do fix do webhook trocou a
// proteção do WHERE pra "<> successStage" sozinho, o que reabria um card que
// um humano tinha fechado manualmente no Kanban, pra toda empresa sem
// remapeamento (Gramado e Dr. Lucas continuavam protegidos, as outras não).
test('protecao contra regressao: empresa sem remapeamento ainda bloqueia "fechado" virar "agendado"', () => {
  assert.deepEqual(pipelineStagesProtectedFromRegression('agendado'), ['fechado'])
})

test('protecao contra regressao: empresa com id de sucesso customizado bloqueia os dois', () => {
  assert.deepEqual(pipelineStagesProtectedFromRegression('consulta-agendada'), ['fechado', 'consulta-agendada'])
  // Gramado: successStage já é 'fechado', a lista sai com duplicata
  // ('fechado' repetido) — inofensivo pro NOT IN, não precisa deduplicar.
  assert.deepEqual(pipelineStagesProtectedFromRegression('fechado'), ['fechado', 'fechado'])
})
