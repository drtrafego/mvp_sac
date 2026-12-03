import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { count, eq, sql } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

/**
 * Integração local do caminho recordOnly/email.
 *
 * A base é PGlite efêmera; nenhum DATABASE_URL, Brevo, Meta ou fila é usado.
 * Os 50 IDs são sintéticos, mas os estados reproduzem o readback sanitizado.
 */
async function main() {
  const fixture = await createSacTestDatabase([
    schema.companies,
    schema.recoveryLeads,
    schema.whatsappMessages,
  ])
  const { db } = fixture
  let transportCalls = 0

  const [amanda] = await db.insert(schema.companies).values({ name: 'Amanda QA', slug: 'amanda-brevo-qa' }).returning()
  const [otherTenant] = await db.insert(schema.companies).values({ name: 'Outro QA', slug: 'outro-brevo-qa' }).returning()

  mock.module('@/lib/db', { namedExports: { db } })
  mock.module('@/lib/agent-auth', {
    namedExports: {
      authenticateAgentRequest: async () => ({ error: null, context: { company: amanda, agentName: 'QA' } }),
    },
  })
  mock.module('@/lib/outbound-send', {
    namedExports: {
      sendOutboundForLead: async () => {
        transportCalls++
        throw new Error('transporte proibido no teste de histórico')
      },
    },
  })

  const route = await import('../src/app/api/v1/companies/[idOrSlug]/conversations/[contact]/messages/route')

  const stateFor = (index: number) => {
    if (index === 1) return { state: 'delivered_soft_bounce', events: ['requests', 'delivered', 'softBounces'] }
    if (index <= 42) return { state: 'delivered', events: ['requests', 'delivered'] }
    if (index <= 46) return { state: 'soft_bounced', events: ['requests', 'softBounces'] }
    if (index <= 49) return { state: 'hard_bounced', events: ['requests', 'hardBounces'] }
    return { state: 'unsubscribed', events: ['requests', 'delivered', 'unsubscribed'] }
  }

  function request(index: number, overrides: Record<string, unknown> = {}) {
    const state = stateFor(index)
    const email = `qa-${String(index).padStart(3, '0')}@example.test`
    const body = {
      recordOnly: true,
      channel: 'email',
      messageType: 'text',
      content: `Mensagem histórica QA ${index}`,
      externalId: `brevo-qa-message-${index}`,
      clientRequestId: `brevo-qa-request-${index}`,
      createdAt: '2026-12-02T12:00:00.000Z',
      providerEvents: JSON.stringify(state.events),
      sendState: state.state,
      ...overrides,
    }
    return new NextRequest(`http://localhost/api/v1/companies/amanda/conversations/email:${email}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  try {
    await test('50 registros Brevo são somente histórico, idempotentes e isolados por tenant', async () => {
      const firstPass = []
      for (let index = 1; index <= 50; index++) {
        const response = await route.POST(request(index), { params: Promise.resolve({ idOrSlug: 'amanda', contact: `email:qa-${String(index).padStart(3, '0')}@example.test` }) })
        firstPass.push(response.status)
      }
      assert.equal(firstPass.filter(status => status === 201).length, 50)

      const replayPass = []
      for (let index = 1; index <= 50; index++) {
        const response = await route.POST(request(index), { params: Promise.resolve({ idOrSlug: 'amanda', contact: `email:qa-${String(index).padStart(3, '0')}@example.test` }) })
        const body = await response.json()
        replayPass.push({ status: response.status, replay: body.idempotentReplay })
      }
      assert.equal(replayPass.filter(result => result.status === 200 && result.replay === true).length, 50)
      assert.equal(transportCalls, 0)

      const [messageCount] = await db.select({ value: count() }).from(schema.whatsappMessages).where(eq(schema.whatsappMessages.companyId, amanda.id))
      const [leadCount] = await db.select({ value: count() }).from(schema.recoveryLeads).where(eq(schema.recoveryLeads.companyId, amanda.id))
      assert.equal(Number(messageCount.value), 50)
      assert.equal(Number(leadCount.value), 50)

      const rows = await db.select({ sendState: schema.whatsappMessages.sendState }).from(schema.whatsappMessages).where(eq(schema.whatsappMessages.companyId, amanda.id))
      const stateCounts = rows.reduce<Record<string, number>>((counts, row) => {
        counts[row.sendState || 'null'] = (counts[row.sendState || 'null'] || 0) + 1
        return counts
      }, {})
      assert.deepEqual(stateCounts, {
        delivered_soft_bounce: 1,
        delivered: 41,
        soft_bounced: 4,
        hard_bounced: 3,
        unsubscribed: 1,
      })

      const [otherCount] = await db.select({ value: count() }).from(schema.whatsappMessages).where(eq(schema.whatsappMessages.companyId, otherTenant.id))
      assert.equal(Number(otherCount.value), 0)
    })

    await test('validação e conflito de chave não deixam escrita parcial nem permitem troca de payload', async () => {
      const invalid = await route.POST(request(1, { content: '' }), { params: Promise.resolve({ idOrSlug: 'amanda', contact: 'email:qa-invalid@example.test' }) })
      assert.equal(invalid.status, 400)

      const conflict = await route.POST(request(1, { content: 'payload diferente' }), { params: Promise.resolve({ idOrSlug: 'amanda', contact: 'email:qa-001@example.test' }) })
      assert.equal(conflict.status, 409)

      const [messagesAfter] = await db.select({ value: count() }).from(schema.whatsappMessages).where(eq(schema.whatsappMessages.companyId, amanda.id))
      const [leadsAfter] = await db.select({ value: count() }).from(schema.recoveryLeads).where(eq(schema.recoveryLeads.companyId, amanda.id))
      assert.equal(Number(messagesAfter.value), 50)
      assert.equal(Number(leadsAfter.value), 50)
      assert.equal(transportCalls, 0)
    })

    await test('falha depois do lead faz rollback total; retry posterior é idempotente', async () => {
      await db.execute(sql`
        CREATE FUNCTION qa_fail_brevo_message() RETURNS trigger AS $$
        BEGIN
          IF NEW.content = 'falha injetada depois do lead' THEN
            RAISE EXCEPTION 'falha Brevo injetada após criação do lead';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
      `)
      await db.execute(sql`
        CREATE TRIGGER qa_fail_brevo_message_trigger
        BEFORE INSERT ON whatsapp_messages
        FOR EACH ROW EXECUTE FUNCTION qa_fail_brevo_message()
      `)

      try {
        const failed = await route.POST(
          request(51, {
            content: 'falha injetada depois do lead',
            externalId: 'brevo-qa-message-atomic-failure',
            clientRequestId: 'brevo-qa-request-atomic-failure',
          }),
          { params: Promise.resolve({ idOrSlug: 'amanda', contact: 'email:qa-atomic@example.test' }) },
        )
        assert.equal(failed.status, 500)

        const [leadsAfterFailure] = await db.select({ value: count() }).from(schema.recoveryLeads).where(eq(schema.recoveryLeads.companyId, amanda.id))
        const [messagesAfterFailure] = await db.select({ value: count() }).from(schema.whatsappMessages).where(eq(schema.whatsappMessages.companyId, amanda.id))
        assert.equal(Number(leadsAfterFailure.value), 50, 'lead criado antes da falha deve ser revertido')
        assert.equal(Number(messagesAfterFailure.value), 50, 'mensagem não pode existir após a falha')
        assert.equal(transportCalls, 0)
      } finally {
        await db.execute(sql`DROP TRIGGER qa_fail_brevo_message_trigger ON whatsapp_messages`)
        await db.execute(sql`DROP FUNCTION qa_fail_brevo_message()`)
      }

      const succeeded = await route.POST(
        request(51, {
          content: 'falha injetada depois do lead',
          externalId: 'brevo-qa-message-atomic-failure',
          clientRequestId: 'brevo-qa-request-atomic-failure',
        }),
        { params: Promise.resolve({ idOrSlug: 'amanda', contact: 'email:qa-atomic@example.test' }) },
      )
      assert.equal(succeeded.status, 201)

      const replay = await route.POST(
        request(51, {
          content: 'falha injetada depois do lead',
          externalId: 'brevo-qa-message-atomic-failure',
          clientRequestId: 'brevo-qa-request-atomic-failure',
        }),
        { params: Promise.resolve({ idOrSlug: 'amanda', contact: 'email:qa-atomic@example.test' }) },
      )
      const replayBody = await replay.json()
      assert.equal(replay.status, 200)
      assert.equal(replayBody.idempotentReplay, true)

      const [leadsAfterReplay] = await db.select({ value: count() }).from(schema.recoveryLeads).where(eq(schema.recoveryLeads.companyId, amanda.id))
      const [messagesAfterReplay] = await db.select({ value: count() }).from(schema.whatsappMessages).where(eq(schema.whatsappMessages.companyId, amanda.id))
      assert.equal(Number(leadsAfterReplay.value), 51)
      assert.equal(Number(messagesAfterReplay.value), 51)
      assert.equal(transportCalls, 0)
    })
  } finally {
    await fixture.close()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
