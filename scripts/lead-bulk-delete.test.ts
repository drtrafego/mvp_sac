// QA da exclusão em lote em PGlite descartável; nenhum lead real é tocado.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

async function main() {
  const fixture = await createSacTestDatabase([schema.companies, schema.recoveryLeads, schema.leadTags, schema.sacAuditEvents])
  const dbProxy = new Proxy({}, {
    get: (_target, key) => {
      const value = Reflect.get(fixture.db, key)
      return typeof value === 'function' ? value.bind(fixture.db) : value
    },
  })
  let role: 'admin' | 'membro' = 'admin'
  mock.module('@/lib/db', { namedExports: { db: dbProxy } })
  mock.module('@/lib/auth', {
    namedExports: {
      requireCompanyRole: async () => {
        if (role !== 'admin') throw Object.assign(new Error('Acesso negado'), { status: 403 })
        return { company: { id: 1, name: 'Empresa A', slug: 'empresa-a' }, user: { id: 'fixture-admin', displayName: 'QA', primaryEmail: 'qa@example.test' }, role }
      },
      AuthError: class AuthError extends Error {},
      ForbiddenError: class ForbiddenError extends Error {},
      forbiddenResponse: () => new Response(JSON.stringify({ error: 'Acesso negado' }), { status: 403 }),
    },
  })
  const { POST } = await import('../src/app/api/leads/bulk-delete/route')
  await fixture.db.insert(schema.companies).values([
    { id: 1, name: 'Empresa A', slug: 'empresa-a' },
    { id: 2, name: 'Empresa B', slug: 'empresa-b' },
  ])
  const [first, second, foreign] = await fixture.db.insert(schema.recoveryLeads).values([
    { companyId: 1, phone: '5548999000001', eventType: 'prospeccao', status: 'pending' },
    { companyId: 1, phone: '5548999000002', eventType: 'prospeccao', status: 'pending' },
    { companyId: 2, phone: '5548999000003', eventType: 'prospeccao', status: 'pending' },
  ]).returning()

  const post = (body: unknown) => POST(new NextRequest('https://sac.test/api/leads/bulk-delete', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))

  try {
    await test('admin exclui dois IDs explícitos do tenant e audita o lote', async () => {
      const response = await post({ leadIds: [first.id, second.id, second.id] })
      const json = await response.json()
      assert.equal(response.status, 200)
      assert.equal(json.deletedCount, 2)
      assert.equal(json.duplicateCount, 1)
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.companyId, 1))).length, 0)
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, foreign.id))).length, 1)
      const audit = await fixture.db.select().from(schema.sacAuditEvents).where(eq(schema.sacAuditEvents.type, 'leads_bulk_deleted'))
      assert.equal(audit.length, 1)
    })

    await test('ID inexistente ou de outro tenant bloqueia o lote inteiro antes de apagar', async () => {
      const [own] = await fixture.db.insert(schema.recoveryLeads).values({ companyId: 1, phone: '5548999000004', eventType: 'prospeccao', status: 'pending' }).returning()
      const response = await post({ leadIds: [own.id, foreign.id] })
      assert.equal(response.status, 400)
      assert.match((await response.json()).error, /não existem|não pertencem/i)
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, own.id))).length, 1)
    })

    await test('seleção por filtro é recusada sem tocar o banco', async () => {
      const response = await post({ mode: 'filter', filter: { status: 'pending' }, leadIds: [foreign.id] })
      assert.equal(response.status, 400)
      assert.match((await response.json()).error, /IDs explícitos/i)
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, foreign.id))).length, 1)
    })

    await test('membro sem admin não pode excluir', async () => {
      role = 'membro'
      const response = await post({ leadIds: [foreign.id] })
      assert.equal(response.status, 403)
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, foreign.id))).length, 1)
    })
  } finally {
    await fixture.close()
  }
}

main()
