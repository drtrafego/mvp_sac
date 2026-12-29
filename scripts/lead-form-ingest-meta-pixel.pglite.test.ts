// Achado real do Gastão (29/12/2026, áudio): "nem os leads das campanhas de
// formulário geram leads no pixel. Só gera leads no pixel através da
// campanha do site." Confirmado por grep: ingestLeadFormSubmission nunca
// disparava evento 'Lead' pra Meta Conversions API quando um lead novo
// chegava via formulário nativo da Meta (Lead Ads/Instant Forms) — só o
// webhook de WhatsApp API oficial fazia isso (src/app/api/webhooks/
// whatsapp/route.ts). Este teste cobre a correção em
// src/lib/lead-form-ingest.ts: dispara Lead só quando source='meta_leadgen'
// e o lead é CRIADO agora (nunca pra 'google_sheets', que não vem de
// anúncio da Meta, nem pra lead que já existia).
//
// O disparo usa after() do next/server (achado bloqueante do qa,
// 29/12/2026: `void` solto arrisca perder o evento se a função serverless
// do cron for congelada assim que a resposta HTTP sai) — por isso next/server
// é mockado aqui, no mesmo formato de scripts/meta-leadforms-sync.pglite.test.ts.
//
// Uso: npx tsx --experimental-test-module-mocks --test scripts/lead-form-ingest-meta-pixel.pglite.test.ts
import assert from 'node:assert/strict'
import { after as afterAll, before, beforeEach, mock, test } from 'node:test'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'
import type { SendConversionEventParams } from '../src/lib/meta-conversions-api'

let harness: Awaited<ReturnType<typeof createSacTestDatabase>>
let ingestLeadFormSubmission: typeof import('../src/lib/lead-form-ingest').ingestLeadFormSubmission
const sendConversionEvent = mock.fn((_params: SendConversionEventParams) => Promise.resolve({ ok: true as const }))
const afterTasks: (() => Promise<void>)[] = []

before(async () => {
  harness = await createSacTestDatabase([
    schema.companies, schema.settings, schema.companyPauseSwitches,
    schema.recoveryLeads, schema.sacAuditEvents, schema.whatsappMessages,
  ])
  mock.module('@/lib/db', { namedExports: { db: harness.db } })
  mock.module('next/server', { namedExports: { after: (task: () => Promise<void>) => { afterTasks.push(task) } } })
  mock.module('@/lib/meta-conversions-api', {
    namedExports: {
      META_EVENT_NAMES: { purchase: 'Purchase', schedule: 'Schedule', lead: 'Lead' },
      leadEventId: (companyId: number, leadId: number) => `lead_${companyId}_${leadId}`,
      sendConversionEvent,
    },
  })
  ;({ ingestLeadFormSubmission } = await import('../src/lib/lead-form-ingest'))
  await harness.db.insert(schema.companies).values({ id: 601, name: 'Empresa Teste Pixel', slug: 'empresa-teste-pixel-601' })
})

beforeEach(() => { sendConversionEvent.mock.resetCalls(); afterTasks.length = 0 })

afterAll(async () => { await harness.pg.close() })

async function runScheduledAfterTasks() {
  const tasks = afterTasks.splice(0, afterTasks.length)
  for (const task of tasks) await task()
}

test('lead novo via meta_leadgen agenda evento Lead pro Meta CAPI via after()', async () => {
  const result = await ingestLeadFormSubmission({
    companyId: 601,
    source: 'meta_leadgen',
    platform: 'sac',
    name: 'Fulano de Tal',
    phoneRaw: '+55 11 98888-7001',
    email: 'fulano@exemplo.invalid',
    leadgenId: 'leadgen-601-1',
    formId: 'form-601',
    pageId: 'page-601',
    submittedAt: '2026-12-29T12:00:00+0000',
    answers: [],
  }, false)

  assert.equal(result.status, 'created')
  // Ainda não disparou de verdade: after() só agenda, não executa na hora
  // (achado do qa — é exatamente o ponto de ter mudado pra after()).
  assert.equal(sendConversionEvent.mock.calls.length, 0)
  assert.equal(afterTasks.length, 1)

  await runScheduledAfterTasks()
  assert.equal(sendConversionEvent.mock.calls.length, 1)
  const [payload] = sendConversionEvent.mock.calls[0].arguments
  assert.equal(payload.eventName, 'Lead')
  assert.equal(payload.companyId, 601)
  assert.equal(payload.phone, '5511988887001')
  assert.equal(payload.email, 'fulano@exemplo.invalid')
})

test('lead novo via google_sheets NÃO agenda evento Lead (não vem de anúncio da Meta)', async () => {
  const result = await ingestLeadFormSubmission({
    companyId: 601,
    source: 'google_sheets',
    platform: 'import_planilha',
    name: 'Ciclana da Silva',
    phoneRaw: '+55 11 98888-7002',
    email: 'ciclana@exemplo.invalid',
    sheetName: 'Planilha Teste',
    submittedAt: '2026-12-29T12:05:00+0000',
    answers: [],
  }, false)

  assert.equal(result.status, 'created')
  assert.equal(afterTasks.length, 0)
  await runScheduledAfterTasks()
  assert.equal(sendConversionEvent.mock.calls.length, 0)
})

test('lead que já existia (duplicata/enriquecimento) não agenda Lead de novo', async () => {
  await ingestLeadFormSubmission({
    companyId: 601,
    source: 'meta_leadgen',
    platform: 'sac',
    name: 'Beltrano Souza',
    phoneRaw: '+55 11 98888-7003',
    leadgenId: 'leadgen-601-3',
    formId: 'form-601',
    pageId: 'page-601',
    submittedAt: '2026-12-29T12:10:00+0000',
    answers: [],
  }, false)
  await runScheduledAfterTasks()
  sendConversionEvent.mock.resetCalls()
  afterTasks.length = 0

  const second = await ingestLeadFormSubmission({
    companyId: 601,
    source: 'meta_leadgen',
    platform: 'sac',
    name: 'Beltrano Souza',
    phoneRaw: '+55 11 98888-7003',
    leadgenId: 'leadgen-601-3-reenvio',
    formId: 'form-601',
    pageId: 'page-601',
    submittedAt: '2026-12-29T12:11:00+0000',
    answers: [],
  }, false)

  assert.notEqual(second.status, 'created')
  assert.equal(afterTasks.length, 0)
  await runScheduledAfterTasks()
  assert.equal(sendConversionEvent.mock.calls.length, 0)
})
