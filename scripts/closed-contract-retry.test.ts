// Fechamento: uma tentativa que FALHOU pode ser refeita quando o lead entra de novo na coluna
// (como no CRM antigo, onde só o "sent" travava); enviado/pendente continua barrado; o
// Purchase de gateway segue bloqueado. Banco e rede simulados.
// Uso: npx tsx --experimental-test-module-mocks --test scripts/closed-contract-retry.test.ts
import assert from 'node:assert/strict'
import { test, mock, before } from 'node:test'
import { PgDialect } from 'drizzle-orm/pg-core'
import * as schema from '../src/lib/db/schema'

let existingStatus: 'failed' | 'sent' = 'failed'
let attempts = 1
const fetchCalls: string[] = []
const updates: Array<Record<string, unknown>> = []
const whereSql: string[] = []

function uniqueError(): Error & { code: string } {
  return Object.assign(new Error('duplicate key'), { code: '23505' })
}
const fakeDb = {
  select: () => ({ from: () => ({ where: async () => [{ metaPixelId: 'PIX', metaAdsAccessToken: 'TOK', ga4Enabled: false }] }) }),
  insert: () => ({ values: async () => { throw uniqueError() } }),
  update: (table: unknown) => ({
    set: (value: Record<string, unknown>) => {
      updates.push({ table: table === schema.metaConversionEvents ? 'meta' : 'outro', ...value })
      return {
        where: (cond: Parameters<PgDialect['sqlToQuery']>[0]) => {
          whereSql.push(new PgDialect().sqlToQuery(cond).sql)
          const rows = value.status === 'pending' && existingStatus === 'failed' && attempts < 5 ? [{ id: 1 }] : []
          const result: Promise<unknown[]> & { returning?: () => Promise<unknown[]>; catch?: unknown } = Promise.resolve(rows) as never
          return Object.assign(result, { returning: () => Promise.resolve(rows) })
        },
      }
    },
  }),
}
mock.module('@/lib/db', { namedExports: { db: fakeDb } })

type Mod = typeof import('../src/lib/meta-conversions-api')
let mod!: Mod
before(async () => {
  mod = await import('../src/lib/meta-conversions-api')
  mock.method(globalThis, 'fetch', async (url: string) => { fetchCalls.push(String(url)); return new Response(JSON.stringify({ events_received: 1 }), { status: 200 }) })
})

const base = { companyId: 66572, leadId: 10, eventId: 'crm_fechado_66572_10', phone: '5511999998888' }

test('Fechamento que falhou antes é refeito (uma chamada à Graph)', async () => {
  existingStatus = 'failed'; attempts = 1; fetchCalls.length = 0
  const r = await mod.sendConversionEvent({ ...base, eventName: 'CRM - Contrato Fechado' })
  assert.equal(r.ok, true)
  assert.equal(fetchCalls.length, 1)
})

test('Fechamento já enviado não é reenviado', async () => {
  existingStatus = 'sent'; fetchCalls.length = 0
  const r = await mod.sendConversionEvent({ ...base, eventName: 'CRM - Contrato Fechado' })
  assert.equal(r.ok, false)
  assert.equal(fetchCalls.length, 0)
})

test('depois de 5 tentativas falhas, para', async () => {
  existingStatus = 'failed'; attempts = 5; fetchCalls.length = 0
  const r = await mod.sendConversionEvent({ ...base, eventName: 'CRM - Contrato Fechado' })
  assert.equal(r.ok, false)
  assert.equal(fetchCalls.length, 0)
})

test('Lead e Schedule falhos NÃO ganham reenvio (só o Fechamento), e Purchase segue bloqueado', async () => {
  existingStatus = 'failed'; attempts = 1; fetchCalls.length = 0
  assert.equal((await mod.sendConversionEvent({ ...base, eventName: 'Lead' })).ok, false)
  assert.equal((await mod.sendConversionEvent({ ...base, eventName: 'Schedule' })).ok, false)
  assert.equal((await mod.sendConversionEvent({ ...base, eventName: 'Purchase' })).ok, false)
  assert.equal(fetchCalls.length, 0)
})

test('o UPDATE do retry só pega falha com resposta HTTP real (timeout/rede com http_status nulo não refaz)', async () => {
  existingStatus = 'failed'; attempts = 1; whereSql.length = 0; updates.length = 0
  await mod.sendConversionEvent({ ...base, eventName: 'CRM - Contrato Fechado' })
  const cond = whereSql.find(w => w.includes('"http_status" is not null'))
  assert.ok(cond, 'condição http_status is not null ausente: ' + whereSql.join(' | '))
  assert.ok(/"status" = \$/.test(cond) && /"attempts" < 5/.test(cond), cond)
  assert.equal(updates[0].httpStatus, null)
})
