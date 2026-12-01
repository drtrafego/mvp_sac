// Contrato local do cadastro manual: não usa DATABASE_URL nem chama serviços externos.
// Uso: node --experimental-test-module-mocks --import tsx --test scripts/manual-lead-route.test.ts
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { and, eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

async function main() {
  const fixture = await createSacTestDatabase([
    schema.companies,
    schema.companyPauseSwitches,
    schema.recoveryLeads,
    schema.leadTags,
    schema.sacAuditEvents,
    schema.recoverySequences,
    schema.sequenceMessages,
    schema.messageJobs,
  ])
  const dbProxy = new Proxy({}, {
    get: (_target, key) => {
      const value = Reflect.get(fixture.db, key)
      return typeof value === 'function' ? value.bind(fixture.db) : value
    },
  })
  mock.module('@/lib/db', { namedExports: { db: dbProxy } })
  mock.module('@/lib/auth', { namedExports: { requireCompany: async () => ({ id: 1, name: 'Empresa A', slug: 'empresa-a' }) } })
  const { POST } = await import('../src/app/api/leads/route')
  await fixture.db.insert(schema.companies).values([
    { id: 1, name: 'Empresa A', slug: 'empresa-a' },
    { id: 2, name: 'Empresa B', slug: 'empresa-b' },
  ])

  const post = (body: unknown) => POST(new NextRequest('https://sac.test/api/leads', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))

  try {
    await test('normaliza BR sem 55 e cria o telefone canônico', async () => {
      const response = await post({ phone: '48 99682-6323', email: 'ana@example.com' })
      const json = await response.json()
      assert.equal(response.status, 200)
      assert.equal(json.lead.phone, '5548996826323')
      assert.equal(json.lead.email, 'ana@example.com')
    })

    await test('segundo cadastro do mesmo telefone atualiza somente o lead da empresa autenticada', async () => {
      await fixture.db.insert(schema.recoveryLeads).values({
        companyId: 2, phone: '5548996826323', eventType: 'prospeccao', name: 'Não tocar', email: 'outra@empresa.test', status: 'pending',
      })
      const response = await post({ phone: '48996826323', name: 'Ana Atualizada', email: 'ana@novo.test' })
      const json = await response.json()
      assert.equal(response.status, 200)
      assert.equal(json.lead.name, 'Ana Atualizada')
      const own = await fixture.db.select().from(schema.recoveryLeads)
        .where(and(eq(schema.recoveryLeads.companyId, 1), eq(schema.recoveryLeads.phone, '5548996826323')))
      const other = await fixture.db.select().from(schema.recoveryLeads)
        .where(and(eq(schema.recoveryLeads.companyId, 2), eq(schema.recoveryLeads.phone, '5548996826323')))
      assert.equal(own.length, 1)
      assert.equal(own[0].email, 'ana@novo.test')
      assert.equal(other[0].name, 'Não tocar')
      assert.equal(other[0].email, 'outra@empresa.test')
    })

    await test('rejeita e-mail malformado com erro acionável', async () => {
      const response = await post({ phone: '11999998888', email: 'nao-e-email' })
      const json = await response.json()
      assert.equal(response.status, 400)
      assert.match(json.error, /e-mail/i)
    })

    await test('salva tags sem transação incompatível e retorna o lead visível', async () => {
      const response = await post({
        phone: '48996826323',
        name: 'Carol Frequettia',
        tags: ['Prospecção', 'Instagram'],
      })
      const json = await response.json()
      assert.equal(response.status, 200)
      assert.deepEqual(json.lead.tags.sort(), ['instagram', 'prospecção'])
      const storedTags = await fixture.db.select().from(schema.leadTags)
        .where(eq(schema.leadTags.leadId, json.lead.id))
      assert.equal(storedTags.length, 2)
      const audit = await fixture.db.select().from(schema.sacAuditEvents)
        .where(and(eq(schema.sacAuditEvents.leadId, json.lead.id), eq(schema.sacAuditEvents.type, 'lead_tags_created_with_lead')))
      assert.equal(audit.length, 1)
    })

    await test('não duplica jobs ao repetir o cadastro com sequência', async () => {
      const [sequence] = await fixture.db.insert(schema.recoverySequences).values({
        companyId: 1,
        eventType: 'carrinho_abandonado',
        isActive: true,
        name: 'Teste manual',
      }).returning()
      const [message] = await fixture.db.insert(schema.sequenceMessages).values({
        sequenceId: sequence.id,
        order: 1,
        delayMinutes: 0,
        content: 'Mensagem de teste',
        isActive: true,
      }).returning()
      await post({ phone: '48996826323', triggerSequence: true })
      await post({ phone: '48996826323', triggerSequence: true })
      const jobs = await fixture.db.select().from(schema.messageJobs)
        .where(and(eq(schema.messageJobs.leadId, 1), eq(schema.messageJobs.messageId, message.id)))
      assert.equal(jobs.length, 1)
      assert.equal(jobs[0].idempotencyKey, `manual_lead_sequence:1:1:${message.id}`)
    })

    await test('duas tentativas simultâneas não criam dois leads na mesma empresa', async () => {
      const responses = await Promise.all([
        post({ phone: '48999990000', name: 'Concorrente A' }),
        post({ phone: '48999990000', name: 'Concorrente B' }),
      ])
      assert.deepEqual(responses.map(response => response.status).sort(), [200, 200])
      const rows = await fixture.db.select().from(schema.recoveryLeads)
        .where(and(eq(schema.recoveryLeads.companyId, 1), eq(schema.recoveryLeads.phone, '5548999990000')))
      assert.equal(rows.length, 1)
    })

    await test('erros de telefone seguem explícitos', async () => {
      const missing = await post({ email: 'ana@example.com' })
      assert.equal(missing.status, 400)
      assert.match((await missing.json()).error, /obrigatório/i)
      const invalid = await post({ phone: '123' })
      assert.equal(invalid.status, 400)
      assert.match((await invalid.json()).error, /inválido/i)
    })
  } finally {
    await fixture.close()
  }
}

main()
