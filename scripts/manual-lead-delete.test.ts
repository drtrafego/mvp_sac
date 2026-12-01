// Teste de exclusão somente em banco PGlite descartável; nenhum lead real é tocado.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

async function main() {
  const fixture = await createSacTestDatabase([schema.companies, schema.recoveryLeads, schema.leadTags])
  const dbProxy = new Proxy({}, {
    get: (_target, key) => {
      const value = Reflect.get(fixture.db, key)
      return typeof value === 'function' ? value.bind(fixture.db) : value
    },
  })
  let allowed = true
  mock.module('@/lib/db', { namedExports: { db: dbProxy } })
  mock.module('@/lib/auth', {
    namedExports: {
      requireCompany: async () => ({ id: 1, name: 'Empresa A', slug: 'empresa-a' }),
      requireCompanyRole: async () => {
        if (!allowed) throw Object.assign(new Error('Acesso negado'), { status: 403 })
        return { company: { id: 1, name: 'Empresa A', slug: 'empresa-a' }, role: 'admin' }
      },
      AuthError: class AuthError extends Error {},
      ForbiddenError: class ForbiddenError extends Error {},
      forbiddenResponse: () => new Response(JSON.stringify({ error: 'Acesso negado' }), { status: 403 }),
    },
  })
  const { DELETE, PATCH } = await import('../src/app/api/leads/[leadId]/route')
  await fixture.db.insert(schema.companies).values([
    { id: 1, name: 'Empresa A', slug: 'empresa-a' },
    { id: 2, name: 'Empresa B', slug: 'empresa-b' },
  ])
  const [own] = await fixture.db.insert(schema.recoveryLeads).values({ companyId: 1, phone: '5548999000000', eventType: 'prospeccao', status: 'pending' }).returning()
  const [other] = await fixture.db.insert(schema.recoveryLeads).values({ companyId: 2, phone: '5548999111111', eventType: 'prospeccao', status: 'pending' }).returning()
  const [editable] = await fixture.db.insert(schema.recoveryLeads).values({ companyId: 1, phone: '5548999222222', eventType: 'prospeccao', status: 'pending' }).returning()
  const [duplicateTarget] = await fixture.db.insert(schema.recoveryLeads).values({ companyId: 1, phone: '5548999333333', eventType: 'prospeccao', status: 'pending' }).returning()

  const request = () => new NextRequest(`https://sac.test/api/leads/${own.id}`, { method: 'DELETE' })
  try {
    await test('edição normaliza telefone e bloqueia duplicata no mesmo tenant', async () => {
      const response = await PATCH(new NextRequest(`https://sac.test/api/leads/${editable.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone: '48 99933-3333' }),
      }), { params: Promise.resolve({ leadId: String(editable.id) }) })
      assert.equal(response.status, 409)
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, editable.id)))[0].phone, '5548999222222')
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, duplicateTarget.id)))[0].phone, '5548999333333')
    })

    await test('primeiro clique não é responsabilidade da API; exclusão autorizada remove somente o tenant ativo', async () => {
      const response = await DELETE(request(), { params: Promise.resolve({ leadId: String(own.id) }) })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).deletedLeadId, own.id)
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, own.id))).length, 0)
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, other.id))).length, 1)
    })

    await test('repetição da exclusão é idempotente e não retorna sucesso falso', async () => {
      const response = await DELETE(request(), { params: Promise.resolve({ leadId: String(own.id) }) })
      assert.equal(response.status, 404)
    })

    await test('usuário sem papel admin é bloqueado', async () => {
      allowed = false
      const response = await DELETE(request(), { params: Promise.resolve({ leadId: String(other.id) }) })
      assert.equal(response.status, 403)
      assert.equal((await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, other.id))).length, 1)
    })
  } finally {
    await fixture.close()
  }
}

main()
