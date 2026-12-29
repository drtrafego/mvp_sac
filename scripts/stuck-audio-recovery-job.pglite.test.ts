// Achado real da Luana (29/12/2026, lead 96997 AutonomIA): áudio que chega
// logo depois de outro perde a disputa do lock por lead (ai-reply.ts) e fica
// pra sempre com content NULL, sem transcrição nem resposta. Este job varre
// e reprocessa; cobre: só reage ao que ainda é o ÚLTIMO inbound do lead (não
// reabre conversa que já seguiu), respeita a janela mínima de idade, avisa
// (sem reprocessar) o caso de rajada que fica órfão, suporta erro parcial no
// lote e respeita o orçamento de tempo (achados do qa, 29/12/2026).
//
// Uso: npx tsx --experimental-test-module-mocks --test scripts/stuck-audio-recovery-job.pglite.test.ts
import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

let harness: Awaited<ReturnType<typeof createSacTestDatabase>>
let runStuckAudioRecoveryJob: typeof import('../src/lib/stuck-audio-recovery-job').runStuckAudioRecoveryJob
const reprocessedLeadIds: number[] = []
const notifiedOrphans: { leadId: number; telefone: string }[] = []
let failReprocessFor: Set<number> = new Set()
let delayReprocessMs = 0
let auditSeenBeforeNotify = false

before(async () => {
  harness = await createSacTestDatabase([
    schema.companies, schema.settings, schema.recoveryLeads, schema.whatsappMessages, schema.sacAuditEvents,
  ])
  mock.module('@/lib/db', { namedExports: { db: harness.db } })
  mock.module('@/lib/telegram-notify', {
    namedExports: {
      notifyGastaoAudioTravadoSemRecuperacao: async (opts: { leadId: number; telefone: string }) => {
        const audit = await harness.db.select().from(schema.sacAuditEvents)
        auditSeenBeforeNotify = audit.some(row => row.type === 'stuck_audio_orphan_notified' && row.leadId === opts.leadId)
        notifiedOrphans.push(opts)
      },
    },
  })
  mock.module('@/lib/ai-reply', {
    namedExports: {
      generateAndSendAiReply: async (leadId: number) => {
        if (delayReprocessMs > 0) await new Promise(resolve => setTimeout(resolve, delayReprocessMs))
        reprocessedLeadIds.push(leadId)
        if (failReprocessFor.has(leadId)) throw new Error('falha simulada na ponte de IA')
        // Simula o fluxo real transcrevendo a mensagem travada (sem isso o
        // job acharia o lead "ainda travado" numa recontagem pós-job).
        await harness.db.update(schema.whatsappMessages)
          .set({ content: 'transcrito pelo reprocesso' })
          .where(eq(schema.whatsappMessages.leadId, leadId))
      },
    },
  })
  ;({ runStuckAudioRecoveryJob } = await import('../src/lib/stuck-audio-recovery-job'))

  await harness.db.insert(schema.companies).values({ id: 801, name: 'Empresa Teste', slug: 'empresa-teste-801' })
  await harness.db.insert(schema.settings).values({
    companyId: 801,
    aiSystemPrompt: 'persona de teste',
    aiAgentKey: 'agente-de-teste',
  })
})

let nextLeadId = 1
async function makeLead() {
  const id = 9500 + nextLeadId++
  await harness.db.insert(schema.recoveryLeads).values({
    id, companyId: 801, phone: `5511988880${id}`, eventType: 'teste_recuperacao_audio', contextVersion: 1,
  })
  return id
}

function minutesAgo(n: number) {
  return new Date(Date.now() - n * 60_000)
}

test('áudio travado há mais de 5 min, ainda o último inbound: é reprocessado', async () => {
  reprocessedLeadIds.length = 0
  notifiedOrphans.length = 0
  auditSeenBeforeNotify = false
  const leadId = await makeLead()
  await harness.db.insert(schema.whatsappMessages).values([
    { companyId: 801, leadId, phone: '5511900000000', direction: 'inbound', messageType: 'audio', content: 'primeiro áudio, ok', createdAt: minutesAgo(15) },
    { companyId: 801, leadId, phone: '5511900000000', direction: 'outbound', content: 'resposta da Nina', createdAt: minutesAgo(14) },
    { companyId: 801, leadId, phone: '5511900000000', direction: 'inbound', messageType: 'audio', content: '', createdAt: minutesAgo(6) },
  ])

  const result = await runStuckAudioRecoveryJob()

  assert.deepEqual(reprocessedLeadIds, [leadId])
  assert.equal(result.found, 1)
  assert.equal(result.recovered, 1)
  assert.deepEqual(result.stillStuck, [])
  assert.deepEqual(result.orphaned, [])
  assert.deepEqual(notifiedOrphans, [])
})

test('áudio travado recente (menos de 5 min): não é tocado ainda', async () => {
  reprocessedLeadIds.length = 0
  const leadId = await makeLead()
  await harness.db.insert(schema.whatsappMessages).values({
    companyId: 801, leadId, phone: '5511900000001', direction: 'inbound', messageType: 'audio', content: '', createdAt: minutesAgo(2),
  })

  const result = await runStuckAudioRecoveryJob()

  assert.deepEqual(reprocessedLeadIds, [])
  assert.equal(result.found, 0)
})

test('áudio travado órfão (rajada): lead já tem inbound mais novo por cima — avisa, não reabre', async () => {
  reprocessedLeadIds.length = 0
  notifiedOrphans.length = 0
  const leadId = await makeLead()
  await harness.db.insert(schema.whatsappMessages).values([
    { companyId: 801, leadId, phone: '5511900000002', direction: 'inbound', messageType: 'audio', content: '', createdAt: minutesAgo(20) },
    { companyId: 801, leadId, phone: '5511900000002', direction: 'inbound', content: 'na real esquece, já resolvi por texto', createdAt: minutesAgo(10) },
  ])

  const result = await runStuckAudioRecoveryJob()

  assert.deepEqual(reprocessedLeadIds, [])
  assert.equal(result.found, 1)
  assert.deepEqual(result.orphaned, [leadId])
  assert.equal(notifiedOrphans.length, 0, 'o alerta de órfão fica desabilitado para cessar o spam')
  assert.equal(auditSeenBeforeNotify, false)

  const secondRun = await runStuckAudioRecoveryJob()
  assert.equal(secondRun.orphaned.includes(leadId), true)
  assert.equal(secondRun.found, 1)
  assert.equal(notifiedOrphans.length, 0, 'rodadas seguintes também não podem avisar')
})

test('lead sem nenhum áudio travado não aparece', async () => {
  reprocessedLeadIds.length = 0
  const otherLeadId = await makeLead()
  await harness.db.insert(schema.whatsappMessages).values({
    companyId: 801, leadId: otherLeadId, phone: '5511900000003', direction: 'inbound', content: 'oi, tudo bem?', createdAt: minutesAgo(10),
  })

  const result = await runStuckAudioRecoveryJob()

  // Harness compartilhado entre testes (sem reset): não afirma `found === 0`
  // globalmente, só que ESTE lead novo, sem áudio travado, não aparece.
  assert.ok(!reprocessedLeadIds.includes(otherLeadId))
  assert.ok(!result.orphaned.includes(otherLeadId))
  assert.ok(!result.stillStuck.includes(otherLeadId))
})

test('áudio de tenant sem persona/configuração de agente é legado e fica fora da seleção', async () => {
  reprocessedLeadIds.length = 0
  const cases: Array<{ companyId: number; prompt?: string; agentKey?: string }> = [
    { companyId: 802, agentKey: 'agente-de-teste' },
    { companyId: 803, prompt: 'persona de teste' },
    { companyId: 804, prompt: '', agentKey: 'agente-de-teste' },
    { companyId: 805, prompt: 'persona de teste', agentKey: '' },
    { companyId: 806, prompt: '   ', agentKey: 'agente-de-teste' },
    { companyId: 807, prompt: 'persona de teste', agentKey: '  ' },
  ]

  for (const [index, item] of cases.entries()) {
    const leadId = 9801 + index
    const phone = `551190000000${8 + index}`
    await harness.db.insert(schema.companies).values({ id: item.companyId, name: `Tenant sem agente ${item.companyId}`, slug: `tenant-sem-agente-${item.companyId}` })
    await harness.db.insert(schema.settings).values({
      companyId: item.companyId,
      ...(item.prompt !== undefined ? { aiSystemPrompt: item.prompt } : {}),
      ...(item.agentKey !== undefined ? { aiAgentKey: item.agentKey } : {}),
    })
    await harness.db.insert(schema.recoveryLeads).values({
      id: leadId, companyId: item.companyId, phone, eventType: 'teste_tenant_incompativel', contextVersion: 1,
    })
    await harness.db.insert(schema.whatsappMessages).values({
      companyId: item.companyId, leadId, phone, direction: 'inbound', messageType: 'audio', content: '', createdAt: minutesAgo(10),
    })
  }

  const result = await runStuckAudioRecoveryJob()

  for (const index of cases.keys()) {
    const leadId = 9801 + index
    assert.ok(!reprocessedLeadIds.includes(leadId))
    assert.ok(!result.orphaned.includes(leadId))
    assert.ok(!result.stillStuck.includes(leadId))
  }
})

test('generateAndSendAiReply falha para um lead: ele vai pra stillStuck, sem derrubar o lote', async () => {
  reprocessedLeadIds.length = 0
  const leadId = await makeLead()
  failReprocessFor = new Set([leadId])
  await harness.db.insert(schema.whatsappMessages).values({
    companyId: 801, leadId, phone: '5511900000004', direction: 'inbound', messageType: 'audio', content: '', createdAt: minutesAgo(10),
  })

  const result = await runStuckAudioRecoveryJob()

  failReprocessFor = new Set()
  assert.deepEqual(reprocessedLeadIds, [leadId])
  assert.deepEqual(result.stillStuck, [leadId])
  assert.equal(result.recovered, 0)
})

test('orçamento de tempo estourado: processa o que dá e para o resto pra próxima corrida', async () => {
  reprocessedLeadIds.length = 0
  delayReprocessMs = 80
  const leadA = await makeLead()
  const leadB = await makeLead()
  await harness.db.insert(schema.whatsappMessages).values([
    { companyId: 801, leadId: leadA, phone: '5511900000006', direction: 'inbound', messageType: 'audio', content: '', createdAt: minutesAgo(10) },
    { companyId: 801, leadId: leadB, phone: '5511900000007', direction: 'inbound', messageType: 'audio', content: '', createdAt: minutesAgo(9) },
  ])

  // Orçamento cabe 1 lead lento (80ms) mas não os 2: o 2º fica pra próxima corrida.
  // (Harness compartilhado: outro lead "zumbi" de um teste anterior pode
  // também ter sido tentado aqui — por isso confere presença, não a lista inteira.)
  const result = await runStuckAudioRecoveryJob(120)

  delayReprocessMs = 0
  assert.ok(reprocessedLeadIds.includes(leadA))
  assert.ok(!reprocessedLeadIds.includes(leadB))
  assert.equal(result.budgetExceeded, true)
})
