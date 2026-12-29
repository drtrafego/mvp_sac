// Funil automático "lead morno" (pedido do Gastão, 29/12/2026): promove pra
// 'qualificado' quem já trocou 3+ mensagens inbound e ainda está preso no
// início do pipeline. Cobre: limiar exato, não regressão, mensagens
// outbound não contam, e empresa com pipeline customizado fica de fora.
//
// Uso: npx tsx --experimental-test-module-mocks --test scripts/lead-funnel-stage-job.pglite.test.ts
import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

let harness: Awaited<ReturnType<typeof createSacTestDatabase>>
let runLeadFunnelStageJob: typeof import('../src/lib/lead-funnel-stage-job').runLeadFunnelStageJob

before(async () => {
  harness = await createSacTestDatabase([
    schema.companies, schema.settings, schema.recoveryLeads, schema.whatsappMessages,
  ])
  mock.module('@/lib/db', { namedExports: { db: harness.db } })
  ;({ runLeadFunnelStageJob } = await import('../src/lib/lead-funnel-stage-job'))

  await harness.db.insert(schema.companies).values([
    { id: 701, name: 'Empresa Padrão', slug: 'empresa-padrao-701' },
    { id: 702, name: 'Empresa Customizada', slug: 'empresa-custom-702' },
  ])
  await harness.db.insert(schema.settings).values([
    { companyId: 701, pipelineColumns: null },
    { companyId: 702, pipelineColumns: [{ id: 'fechado', label: 'Fechado', color: '#000' }] },
  ])
})

let nextLeadId = 1
async function makeLead(companyId: number, pipelineStage: string | null) {
  const id = 9000 + nextLeadId++
  await harness.db.insert(schema.recoveryLeads).values({
    id, companyId, pipelineStage, phone: `5511900000${id}`, eventType: 'teste_funil', contextVersion: 1,
  })
  return id
}

async function addInboundMessages(leadId: number, companyId: number, count: number) {
  for (let i = 0; i < count; i++) {
    await harness.db.insert(schema.whatsappMessages).values({
      companyId, leadId, phone: '5511900000000', direction: 'inbound', content: `msg ${i}`,
    })
  }
}

test('lead com 3 mensagens inbound e pipeline_stage nulo é promovido a qualificado', async () => {
  const leadId = await makeLead(701, null)
  await addInboundMessages(leadId, 701, 3)

  const result = await runLeadFunnelStageJob()

  const [lead] = await harness.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
  assert.equal(result.promoted >= 1, true)
  assert.equal(lead.pipelineStage, 'qualificado')
  assert.equal(lead.contextVersion, 2)
})

test('lead com só 2 mensagens inbound não é promovido', async () => {
  const leadId = await makeLead(701, null)
  await addInboundMessages(leadId, 701, 2)

  await runLeadFunnelStageJob()

  const [lead] = await harness.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
  assert.equal(lead.pipelineStage, null)
})

test('mensagens outbound não contam pro limiar', async () => {
  const leadId = await makeLead(701, 'em_atendimento')
  await addInboundMessages(leadId, 701, 1)
  for (let i = 0; i < 3; i++) {
    await harness.db.insert(schema.whatsappMessages).values({
      companyId: 701, leadId, phone: '5511900000000', direction: 'outbound', content: `resposta ${i}`,
    })
  }

  await runLeadFunnelStageJob()

  const [lead] = await harness.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
  assert.equal(lead.pipelineStage, 'em_atendimento')
})

test('lead já em estágio avançado nunca regride, mesmo com 3+ mensagens', async () => {
  const leadId = await makeLead(701, 'agendado')
  await addInboundMessages(leadId, 701, 5)

  await runLeadFunnelStageJob()

  const [lead] = await harness.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
  assert.equal(lead.pipelineStage, 'agendado')
})

test('empresa com pipeline customizado fica fora do job', async () => {
  const leadId = await makeLead(702, null)
  await addInboundMessages(leadId, 702, 5)

  await runLeadFunnelStageJob()

  const [lead] = await harness.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
  assert.equal(lead.pipelineStage, null)
})
