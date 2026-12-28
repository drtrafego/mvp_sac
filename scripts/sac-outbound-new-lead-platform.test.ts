// Incidente real (28/12/2026, abordagem diária da AutonomIA, companyId 292):
// o endpoint POST /api/v1/companies/:idOrSlug/conversations/:contact/messages
// cria um lead novo (eventType 'api_outbound') quando o contato ainda não
// existe, mas nunca setava `platform`. Isso deixava o lead fora do índice
// parcial recovery_leads_chat_company_phone_unique (WHERE platform in
// ('instagram','sac','hermes','import_planilha')): quando o contato
// respondia no WhatsApp minutos depois, o upsert do webhook não via conflito
// e criava um SEGUNDO lead pro mesmo telefone — a resposta real do cliente
// caía num chat diferente do que recebeu a abordagem ("respostas ficando em
// chats diferentes", relatado pelo Gastão com print da Inbox).
// Uso: node --experimental-test-module-mocks --import tsx --test scripts/sac-outbound-new-lead-platform.test.ts
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'
import { and, eq, sql } from 'drizzle-orm'
import { createSacTestDatabase } from './sac-test-pglite'
import * as schema from '../src/lib/db/schema'

const tables = [schema.companies, schema.settings, schema.recoveryLeads, schema.whatsappMessages, schema.agentActivityLogs]

function request(idOrSlug: string, contact: string, body: Record<string, unknown>, apiKey: string) {
  return new NextRequest(`https://sac.example.test/api/v1/companies/${idOrSlug}/conversations/${contact}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify(body),
  })
}

async function main() {
  const database = await createSacTestDatabase(tables)
  const dbProxy = new Proxy({}, { get: (_target, key) => {
    const value = Reflect.get(database.db, key)
    return typeof value === 'function' ? value.bind(database.db) : value
  } })
  mock.module('@/lib/db', { namedExports: { db: dbProxy } })
  mock.module('@/lib/auth', { namedExports: { getCurrentUser: async () => null, getCurrentCompany: async () => null } })
  mock.module('@/lib/outbound-send', { namedExports: {
    sendOutboundForLead: async () => ({ ok: true, status: 200, message: { id: 1, sendState: 'accepted' } }),
  } })
  const route = await import('../src/app/api/v1/companies/[idOrSlug]/conversations/[contact]/messages/route')
  const params = (idOrSlug: string, contact: string) => ({ params: Promise.resolve({ idOrSlug, contact }) })

  await database.db.insert(schema.companies).values({ id: 292, name: 'AutonomIA', slug: 'autonomia' })
  await database.db.insert(schema.settings).values({ companyId: 292, agentLuanaApiKey: 'autonomia-key' })

  await test('lead de abordagem nasce com platform sac e sobrevive à resposta real do cliente', async (suite) => {
    suite.after(async () => { await database.close() })

    await suite.test('POST a um contato novo cria lead com platform sac (fecha a lacuna do índice de deduplicação)', async () => {
      const phone = '5565998042374'
      const response = await route.POST(
        request('autonomia', phone, { content: 'Olá equipe Dourado Restaurante tudo bem?', messageType: 'text', senderName: 'Gastão', leadName: 'Dourado Restaurante' }, 'autonomia-key'),
        params('autonomia', phone),
      )
      assert.equal(response.status, 201, await response.clone().text())

      const rows = await database.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.phone, phone))
      assert.equal(rows.length, 1)
      assert.equal(rows[0].platform, 'sac', 'lead de abordagem precisa nascer com platform sac, senão fica fora do índice anti-duplicata')
      assert.equal(rows[0].eventType, 'api_outbound')
    })

    await suite.test('cliente responde minutos depois pelo WhatsApp: upsert do webhook reaproveita o MESMO lead, não cria um segundo', async () => {
      // Mesmo insert/onConflictDoUpdate real do webhook (src/app/api/webhooks/
      // whatsapp/route.ts), reproduzido aqui pra provar contra o índice de
      // verdade, sem precisar simular o webhook inteiro (assinatura Meta etc.).
      const phone = '5565998042374'
      await database.db
        .insert(schema.recoveryLeads)
        .values({
          companyId: 292,
          phone,
          name: 'Dourado Restaurante e Marmitaria',
          platform: 'sac',
          channel: 'whatsapp',
          eventType: 'atendimento',
          status: 'in_conversation',
          trackingSource: 'whatsapp_direto',
        })
        .onConflictDoUpdate({
          target: [schema.recoveryLeads.companyId, schema.recoveryLeads.phone],
          targetWhere: sql`${schema.recoveryLeads.platform} in ('instagram', 'sac', 'hermes', 'import_planilha')`,
          set: { updatedAt: new Date(), lastActionAt: new Date(), status: 'in_conversation' },
        })

      const rows = await database.db.select().from(schema.recoveryLeads).where(and(eq(schema.recoveryLeads.companyId, 292), eq(schema.recoveryLeads.phone, phone)))
      assert.equal(rows.length, 1, 'tem que continuar sendo UM lead só (a resposta real não pode cair num chat diferente do que recebeu a abordagem)')
    })
  })
}

main()
