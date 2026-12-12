// A lista de conversas passa a informar o tipo da última mensagem (prévia "📷 Imagem" quando não há texto).
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { recoveryLeads, whatsappMessages } from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

test('loadInboxPage devolve lastMessageType junto do texto da última mensagem', async () => {
  const fixture = await createSacTestDatabase([recoveryLeads, whatsappMessages])
  try {
    mock.module('@/lib/db', { namedExports: { db: fixture.db } })
    const { loadInboxPage } = await import('../src/lib/inbox-conversations')
    await fixture.pg.exec(`
      INSERT INTO recovery_leads (id, company_id, phone, event_type)
      SELECT n, 1, n::text, 'test' FROM generate_series(1, 3) AS n;
      INSERT INTO whatsapp_messages (lead_id, company_id, direction, content, message_type, media_url, created_at) VALUES
        (1, 1, 'inbound', NULL, 'image', 'wa-file:1234567890', '2026-01-01 00:00:03'),
        (2, 1, 'inbound', 'Olha isso', 'image', 'wa-file:2234567890', '2026-01-01 00:00:02'),
        (3, 1, 'inbound', 'oi', 'text', NULL, '2026-01-01 00:00:01');
    `)
    const page = await loadInboxPage({ companyId: 1, limit: 10 })
    const byId = new Map(page.conversations.map(c => [c.id, c]))
    assert.deepEqual([byId.get(1)?.lastMessage, byId.get(1)?.lastMessageType], [null, 'image'])
    assert.deepEqual([byId.get(2)?.lastMessage, byId.get(2)?.lastMessageType], ['Olha isso', 'image'])
    assert.deepEqual([byId.get(3)?.lastMessage, byId.get(3)?.lastMessageType], ['oi', 'text'])
  } finally {
    await fixture.close()
  }
})
