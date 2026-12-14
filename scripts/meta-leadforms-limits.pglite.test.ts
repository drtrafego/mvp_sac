import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { after, before, beforeEach, mock, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { NextRequest, NextResponse } from 'next/server'
import { PgDialect } from 'drizzle-orm/pg-core'
import { createSacTestDatabase } from './sac-test-pglite'
import {
  companies, companyPauseSwitches, leadTags, messageJobs, recoveryLeads,
  sacAuditEvents, settings, syncCursors, whatsappMessages,
} from '../src/lib/db/schema'
import { migrateMetaLeadFormsSettings } from '../src/lib/db/meta-leadforms-settings'

const tables = [companies, settings, recoveryLeads, sacAuditEvents, syncCursors,
  companyPauseSwitches, whatsappMessages, messageJobs, leadTags]
const token = 'token-meta-ficticio-7777'
const uazapi = 'token-uazapi-ficticio-2222'
const signatureKey = 'assinatura-ficticia-3333'
const phoneId = '123456'
const company = { id: 1, name: 'Empresa sintética', slug: 'fixture' }
const anchor = Date.parse('2026-12-14T12:00:00Z')
let now = anchor
let harness: Awaited<ReturnType<typeof createSacTestDatabase>>
let sync: typeof import('../src/lib/meta-leadforms-sync').runMetaLeadFormsCron
let panel: typeof import('../src/app/api/settings/route')
let v1: typeof import('../src/app/api/v1/companies/[idOrSlug]/settings/route')
let whatsapp: typeof import('../src/app/api/webhooks/whatsapp/route')
let send: typeof import('../src/lib/whatsapp').sendWhatsAppMessage
let beforeTransaction: (() => Promise<void>) | undefined
let afterFormInsert: ((tx: Pick<typeof harness.db, 'insert'>) => Promise<void>) | undefined
let scheduled = 0
let replyTasks: Array<() => unknown>
let generated: string[]
let replies: string[]

before(async () => {
  harness = await createSacTestDatabase(tables)
  const dialect = new PgDialect()
  const db = new Proxy(harness.db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop === 'transaction') return async (run: Parameters<typeof target.transaction>[0]) => {
        const work = beforeTransaction
        beforeTransaction = undefined
        await work?.()
        return target.transaction(async tx => {
          const execute = tx.execute.bind(tx)
          tx.execute = <TRow extends Record<string, unknown>>(query: Parameters<typeof execute>[0]) => {
            const statementQuery = execute<TRow>(query)
            const runStatement = statementQuery.execute.bind(statementQuery)
            const statement = typeof query === 'string' ? query : dialect.sqlToQuery(query.getSQL()).sql
            if (statement.includes('inserted_lead AS (')) {
              statementQuery.execute = async () => {
                const result = await runStatement()
                const inject = afterFormInsert
                afterFormInsert = undefined
                await inject?.(tx)
                return result
              }
            }
            return statementQuery
          }
          return run(tx)
        })
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  mock.method(globalThis, 'fetch', async () => { throw new Error('Rede fora do fixture') })
  mock.module('@/lib/db', { namedExports: { db, ensureMetaLeadFormsSettingsReady: async () => {} } })
  mock.module('@/lib/auth', { namedExports: {
    getCurrentUser: async () => ({ isAdmin: false }), requireCompany: async () => company,
    getCurrentCompany: async () => company, getCompanyAccess: async () => ({ company, role: 'admin' }),
  } })
  mock.module('next/server', { namedExports: { NextRequest, NextResponse, after: (task: () => unknown) => {
    scheduled++
    replyTasks.push(task)
  } } })
  mock.module('@/lib/ai/ai-bridge', { namedExports: { gerarResposta: async ({ mensagem }: { mensagem: string }) => {
    generated.push(mensagem)
    return { ok: true, resposta: { status: 'ok', resposta: 'Resposta sintética' } }
  } } })
  mock.module('@/lib/outbound-send', { namedExports: { sendOutboundForLead: async ({ content }: { content: string }) => {
    replies.push(content)
    return { ok: true, status: 200, message: null }
  } } })
  mock.module('@/lib/automations/enroll', { namedExports: { stopAutomationEnrollmentsForPhone: async () => {} } })
  ;({ runMetaLeadFormsCron: sync } = await import('../src/lib/meta-leadforms-sync'))
  panel = await import('../src/app/api/settings/route')
  v1 = await import('../src/app/api/v1/companies/[idOrSlug]/settings/route')
  whatsapp = await import('../src/app/api/webhooks/whatsapp/route')
  ;({ sendWhatsAppMessage: send } = await import('../src/lib/whatsapp'))
})
beforeEach(async () => {
  await harness.pg.exec('TRUNCATE companies, settings, recovery_leads, sac_audit_events, sync_cursors, whatsapp_messages, message_jobs, lead_tags RESTART IDENTITY')
  await harness.db.insert(companies).values(company)
  await harness.db.insert(settings).values({ companyId: 1, metaLeadsEnabled: true,
    metaLeadsPageId: '123', metaLeadsPageAccessToken: token, uazapiInstanceToken: uazapi,
    metaPhoneNumberId: phoneId, metaAppSecret: signatureKey })
  beforeTransaction = undefined
  afterFormInsert = undefined
  scheduled = 0
  replyTasks = []
  generated = []
  replies = []
  now = anchor
})
after(async () => { await harness?.close(); mock.restoreAll() })

const request = (body: object, method = 'PUT') => new NextRequest('http://localhost/settings',
  { method, body: JSON.stringify(body) })
const params = { params: Promise.resolve({ idOrSlug: company.slug }) }
const run = () => sync({ now: () => now, deadlineMs: now + 45_000 })
const list = () => harness.db.select().from(recoveryLeads).orderBy(recoveryLeads.id)
const page = (data: unknown[], after?: string) => Response.json({ data,
  ...(after ? { paging: { next: 'ignored', cursors: { after } } } : {}) })
const form = { id: '456', questions: [{ key: 'phone_number' }] }
const hour = 60 * 60_000
const lead = (id: string, phone: string | null, time = anchor) => ({
  id, created_time: new Date(time).toISOString(), field_data: [
    phone ? { name: 'phone_number', values: [phone] } : { name: 'email', values: ['lead@example.invalid'] },
  ],
})
const emptyPhone = (id: string, time: number) => ({
  ...lead(id, null, time), ad_id: '400', field_data: [{ name: 'phone_number', values: [] }],
})
const inbound = (phone: string, text: string, id: string) => whatsapp.POST(new NextRequest('http://localhost/whatsapp',
  { method: 'POST', body: JSON.stringify({ EventType: 'messages', token: uazapi, message: {
    chatid: phone + '@s.whatsapp.net', fromMe: false, isGroup: false, messageType: 'conversation', text, messageid: id,
  } }) }))
const inboundMeta = (phone: string, text: string, id: string) => {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: {
    metadata: { phone_number_id: phoneId }, messages: [{ from: phone, id, type: 'text', text: { body: text } }],
  } }] }] })
  const signature = createHmac('sha256', signatureKey).update(body).digest('hex')
  return whatsapp.POST(new NextRequest('http://localhost/whatsapp', { method: 'POST', body,
    headers: { 'x-hub-signature-256': 'sha256=' + signature } }))
}
const graph = (t: import('node:test').TestContext, leads: (url: URL) => Response) =>
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input)
    assert.equal(url.hostname, 'graph.facebook.com')
    assert.ok(init.method === undefined || init.method === 'GET')
    return url.pathname.endsWith('/leadgen_forms') ? page([form]) : leads(url)
  })

test('1 — sem as colunas Meta, as duas APIs salvam settings legados e o WhatsApp envia', async (t) => {
  await harness.pg.exec(`ALTER TABLE settings DROP COLUMN meta_leads_page_access_token,
    DROP COLUMN meta_leads_page_id, DROP COLUMN meta_leads_enabled`)
  try {
    await assert.rejects(migrateMetaLeadFormsSettings(async strings => {
      if (strings[0].includes('ALTER TABLE')) throw Object.assign(new Error('DDL indisponível'), { code: '55P03' })
      return (await harness.pg.query(strings[0])).rows
    }), { code: '55P03' })
    assert.equal((await panel.GET()).status, 200)
    assert.equal((await inbound('5511988884001', 'Olá', 'sem-coluna')).status, 200)
    const sent = t.mock.method(globalThis, 'fetch', async () => Response.json({}))
    const legacyPut = await panel.PUT(request({ sidebarConfig: null }))
    assert.equal(legacyPut.status, 200)
    assert.equal('metaLeadsEnabled' in (await legacyPut.json()), false)
    const legacyBody = { whatsappProvider: 'uazapi', uazapiBaseUrl: 'https://wa.example.invalid', uazapiInstanceToken: uazapi }
    const legacyPatch = await v1.PATCH(request(legacyBody, 'PATCH'), params)
    assert.equal(legacyPatch.status, 200)
    assert.equal('metaLeadsEnabled' in (await legacyPatch.json()).settings, false)
    assert.equal(await send('5511988884001', { type: 'text', content: 'sintético' }, 1), null)
    assert.equal(sent.mock.callCount(), 1)
    await harness.db.update(settings).set({ aiSystemPrompt: 'Ativo', aiAgentKey: 'autonomia' })
      .where(eq(settings.companyId, 1))
    assert.equal((await harness.db.select().from(whatsappMessages))[0]?.content, 'Olá')
    assert.equal(replyTasks.length, 1)
    await replyTasks[0]()
    assert.deepEqual(generated, ['Olá'])
    assert.deepEqual(replies, ['Resposta sintética'])

    // Exercita o INSERT de uma empresa sem linha de settings.
    await harness.db.delete(settings).where(eq(settings.companyId, 1))
    assert.equal((await v1.PATCH(request(legacyBody, 'PATCH'), params)).status, 200)
    await harness.db.delete(settings).where(eq(settings.companyId, 1))
    assert.equal((await panel.PUT(request(legacyBody))).status, 200)

    await harness.pg.exec("ALTER TABLE settings ADD CONSTRAINT reject_token_fixture CHECK (uazapi_instance_token <> 'falha-segredo')")
    try {
      for (const response of [
        await panel.PUT(request({ uazapiInstanceToken: 'falha-segredo' })),
        await v1.PATCH(request({ uazapiInstanceToken: 'falha-segredo' }, 'PATCH'), params),
      ]) {
        assert.equal(response.status, 500)
        assert.match((await response.json()).error, /^Erro ao atualizar configurações\.?$/)
      }
    } finally {
      await harness.pg.exec('ALTER TABLE settings DROP CONSTRAINT reject_token_fixture')
    }
  } finally {
    await migrateMetaLeadFormsSettings(async strings => (await harness.pg.query(strings[0])).rows)
  }
})

test('3 — a retomada importa o registro revelado com 16 minutos de atraso', async (t) => {
  const first = lead('101', '+55 11 98888-4101')
  const old = lead('102', '+55 11 98888-4102', anchor - 20 * 60_000)
  const late = lead('103', '+55 11 98888-4103', anchor - 16 * 60_000)
  let cycle = 1
  graph(t, url => {
    if (url.searchParams.has('after')) {
      if (cycle === 1) now += 45_000
      return page([old])
    }
    if (cycle < 3) return page([first], 'p2')
    const [{ value }] = JSON.parse(url.searchParams.get('filtering')!)
    return page([first, late, old].filter(row => Date.parse(row.created_time) / 1000 > value))
  })
  await run()
  const [cursor] = await harness.db.select().from(syncCursors).where(eq(syncCursors.source, 'meta_leadforms'))
  assert.equal(cursor.newestSyncedAt, null)
  cycle++
  await run()
  cycle++
  await run()
  assert.deepEqual((await list()).map(row => row.metaLeadgenId), ['101', '102', '103'])
})

test('4 — a ficha que volta completa depois de sete horas é importada', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const old = anchor - 20 * 60_000
  let complete = false
  graph(t, url => {
    const [{ value } = { value: -Infinity }] = JSON.parse(url.searchParams.get('filtering') || '[]')
    const rows = [lead('201', '+55 11 98888-4201'), lead('202', complete ? '+55 11 98888-4202' : null, old)]
    return page(rows.filter(row => Date.parse(row.created_time) / 1000 > value))
  })
  assert.equal((await run()).created, 1)
  complete = true
  now += 7 * 60 * 60_000
  const retry = await run()
  assert.equal(retry.expiredRows, 0)
  assert.equal(retry.created, 1)
  await run()
  assert.deepEqual((await list()).map(row => row.metaLeadgenId), ['201', '202'])
})

test('3 — telefone vazio atrás do cursor é retentado até 48 horas da submissão', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const old = anchor - 30 * hour
  let complete = false
  await harness.db.insert(syncCursors).values({
    companyId: 1, source: 'meta_leadforms', sourceKey: '123:456',
    newestSyncedAt: new Date(anchor - 24 * hour),
  })
  graph(t, url => {
    const [{ value } = { value: -Infinity }] = JSON.parse(url.searchParams.get('filtering') || '[]')
    return page([
      lead('221', '+55 11 98888-4221'),
      complete ? lead('222', '+55 11 98888-4222', old) : emptyPhone('222', old),
      emptyPhone('223', old),
    ].filter(row => Date.parse(row.created_time) / 1000 > value))
  })
  const first = await run()
  assert.equal(first.created, 1)
  assert.equal(first.noPhone, 0)
  assert.equal(first.skippedRows, 2)
  assert.deepEqual((await harness.db.select().from(sacAuditEvents)).map(event => event.referenceId), ['221'])
  complete = true
  now += 7 * hour
  assert.equal((await run()).created, 1)
  assert.deepEqual((await list()).map(row => row.metaLeadgenId), ['221', '222'])
  now = old + 48 * hour - 1
  assert.equal((await run()).noPhone, 0)
  now += 1
  assert.equal((await run()).noPhone, 1)
  const audits = await harness.db.select().from(sacAuditEvents).where(eq(sacAuditEvents.type, 'lead_form_no_phone'))
  assert.deepEqual(audits.map(event => event.referenceId), ['223'])
})

test('3 — o fim da paginação grava o sem-telefone vencido salvo no cursor', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const old = anchor - 48 * hour + 2_000
  const seenFilters: Array<string | null> = []
  const formCursor = () => harness.db.select().from(syncCursors).where(eq(syncCursors.source, 'meta_leadforms'))
  await harness.db.insert(syncCursors).values({
    companyId: 1, source: 'meta_leadforms', sourceKey: '123:456',
    newestSyncedAt: new Date(anchor - 24 * hour),
  })
  graph(t, url => {
    const filtering = url.searchParams.get('filtering')
    seenFilters.push(filtering)
    if (url.searchParams.has('after')) {
      if (now === anchor) now += 45_000
      return page([])
    }
    const [{ value }] = JSON.parse(filtering!)
    return page([lead('224', '+55 11 98888-4224'), emptyPhone('225', old)]
      .filter(row => Date.parse(row.created_time) / 1000 > value), 'p2')
  })
  assert.equal((await run()).noPhone, 0)
  assert.equal((await formCursor())[0].backfillBeforeId, 'p2')
  assert.deepEqual((await harness.db.select().from(sacAuditEvents)).map(event => event.referenceId), ['224'])
  assert.equal((await run()).noPhone, 1)
  assert.equal(seenFilters.length, 3)
  assert.equal(new Set(seenFilters).size, 1)
  const [audit] = await harness.db.select().from(sacAuditEvents).where(eq(sacAuditEvents.type, 'lead_form_no_phone'))
  assert.equal(audit.referenceId, '225')
  assert.deepEqual(audit.payload, { source: 'meta_leadgen', reason: 'sem-telefone', pageId: '123', formId: '456', adId: '400' })
  assert.equal((await formCursor())[0].newestSyncedId, '{}')
})

test('4 — 48 horas da primeira falha ainda exigem a terceira leitura antes de descartar', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const old = anchor - 72 * 60 * 60_000
  let complete = false
  graph(t, url => {
    const [{ value } = { value: -Infinity }] = JSON.parse(url.searchParams.get('filtering') || '[]')
    const rows = [lead('211', '+55 11 98888-4211'),
      lead('212', complete ? '+55 11 98888-4212' : null, old), lead('213', null, old)]
    return page(rows.filter(row => Date.parse(row.created_time) / 1000 > value))
  })

  assert.equal((await run()).expiredRows, 0)
  now += 48 * 60 * 60_000
  const second = await run()
  assert.equal(second.skippedRows, 2)
  assert.equal(second.expiredRows, 0)
  complete = true
  const third = await run()
  assert.equal(third.expiredRows, 1)
  assert.equal(third.created, 1)
  assert.deepEqual((await list()).map(row => row.metaLeadgenId), ['211', '212'])
})

test('5 — o DDI búlgaro permanece em uma ficha separada', async (t) => {
  await harness.db.insert(recoveryLeads).values({
    companyId: 1, platform: 'sac', eventType: 'atendimento', phone: '+359 2888 4301',
  })
  graph(t, () => page([lead('301', '+55 35 92888-4301')]))
  assert.equal((await run()).created, 1)
  assert.deepEqual((await list()).map(row => [row.phone, row.metaLeadgenId]), [
    ['+359 2888 4301', null], ['5535928884301', '301'],
  ])
})

test('6 — PARAR entre a busca inicial e o insert vence e mantém uma ficha', async (t) => {
  graph(t, () => page([lead('401', '+55 11 98888-4401')]))
  beforeTransaction = async () => {
    assert.equal((await inboundMeta('551188884401', 'PARAR', 'whatsapp-durante-meta')).status, 200)
  }
  assert.equal((await run()).enriched, 1)
  const [saved, ...others] = await list()
  assert.equal(others.length, 0)
  assert.equal(saved.phone, '551188884401')
  assert.equal(saved.whatsappConsentStatus, 'opted_out')
  assert.equal(saved.metaLeadgenId, '401')
  assert.equal((await inboundMeta('5511988884401', 'Olá', 'whatsapp-depois-meta')).status, 200)
  assert.equal(scheduled, 0)
})

test('6 — a outra grafia mantém a pausa de ficha WhatsApp enriquecida por formulário', async (t) => {
  assert.equal((await inboundMeta('551188884401', 'PARAR', 'whatsapp-antes-meta')).status, 200)
  graph(t, () => page([lead('402', '+55 11 98888-4401')]))
  assert.equal((await run()).enriched, 1)
  assert.equal((await inboundMeta('5511988884401', 'Olá', 'whatsapp-nona')).status, 200)
  const [saved, ...others] = await list()
  assert.equal(others.length, 0)
  assert.equal(saved.whatsappConsentStatus, 'opted_out')
  assert.equal(saved.metaLeadgenId, '402')
  assert.deepEqual((await harness.db.select().from(whatsappMessages)).map(row => row.leadId), [saved.id, saved.id])
  assert.equal(scheduled, 0)
})

test('6 — a conferência depois do insert desfaz a ficha provisória e preserva a ficha com opt-out', async (t) => {
  graph(t, () => page([lead('403', '+55 11 98888-4403')]))
  let keptId: number | undefined
  afterFormInsert = async tx => {
    // Simula a ficha já visível quando começa a segunda instrução SQL.
    const [concurrent] = await tx.insert(recoveryLeads).values({
      companyId: 1, phone: '551188884403', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento',
      whatsappConsentStatus: 'opted_out', botPaused: true,
    }).returning()
    keptId = concurrent.id
    await tx.insert(whatsappMessages).values({
      companyId: 1, leadId: keptId, phone: concurrent.phone, direction: 'inbound', content: 'PARAR',
    })
  }
  assert.equal((await run()).enriched, 1)
  assert.ok(keptId)
  const [saved, ...others] = await list()
  assert.equal(others.length, 0)
  assert.equal(saved.id, keptId)
  assert.equal(saved.whatsappConsentStatus, 'opted_out')
  assert.equal(saved.metaLeadgenId, '403')
  assert.equal((await run()).duplicates, 1)
  assert.deepEqual((await harness.db.select().from(sacAuditEvents)).map(row => row.leadId), [keptId])
  assert.equal((await inboundMeta('5511988884403', 'Olá', 'whatsapp-pos-conferencia')).status, 200)
  assert.deepEqual((await harness.db.select().from(whatsappMessages)).map(row => row.leadId), [keptId, keptId])
  assert.equal(scheduled, 0)
})

test('6 — entre fichas elegíveis, o opt-out tem prioridade e a mais antiga desempata', async (t) => {
  const phone = '5511988884404'
  const alternate = '551188884404'
  const [older, newer] = await harness.db.insert(recoveryLeads).values([
    { companyId: 1, phone: alternate, eventType: 'atendimento', platform: 'sac', createdAt: new Date(anchor - 1000) },
    { companyId: 1, phone, eventType: 'atendimento', platform: 'sac', createdAt: new Date(anchor) },
  ]).returning()
  let id = '404'
  graph(t, () => page([lead(id, phone)]))
  assert.equal((await run()).enriched, 1)
  assert.deepEqual((await list()).map(row => row.metaLeadgenId), ['404', null])

  await harness.db.update(recoveryLeads).set({ whatsappConsentStatus: 'opted_out' }).where(eq(recoveryLeads.id, newer.id))
  id = '405'
  assert.equal((await run()).enriched, 1)
  assert.deepEqual((await harness.db.select().from(sacAuditEvents)).map(row => row.leadId), [older.id, newer.id])
  assert.equal((await inboundMeta(alternate, 'Olá', 'whatsapp-variante-optout')).status, 200)
  assert.equal((await harness.db.select().from(whatsappMessages))[0].leadId, newer.id)
  assert.equal(scheduled, 0)
})

test('2 — transferência da Página durante a coleta bloqueia a empresa anterior', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {})
  await migrateMetaLeadFormsSettings(async strings => (await harness.pg.query(strings[0])).rows)
  await harness.db.insert(companies).values({ id: 2, name: 'Nova empresa sintética', slug: 'fixture-2' })
  let cycle = 1
  const newest = lead('501', '+55 11 98888-4501')
  const afterTransfer = lead('502', '+55 11 98888-4502', anchor + 46_000)
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input)
    assert.equal(url.hostname, 'graph.facebook.com')
    assert.ok(init.method === undefined || init.method === 'GET')
    if (url.pathname.endsWith('/leadgen_forms')) return page([form])
    if (!url.searchParams.has('after')) return cycle === 1 ? page([newest], 'p2') : page([afterTransfer])
    if (cycle === 1) {
      now += 45_000
      return page([])
    }
    await harness.db.update(settings).set({ metaLeadsEnabled: false }).where(eq(settings.companyId, 1))
    await harness.db.insert(settings).values({ companyId: 2, metaLeadsEnabled: true,
      metaLeadsPageId: '123', metaLeadsPageAccessToken: 'token-ficticio-tenant-2' })
    now += 1_000
    return page([afterTransfer])
  })
  assert.equal((await run()).created, 1)
  cycle++
  const transferred = await run()
  assert.equal(transferred.created, 0)
  assert.equal(transferred.partial, true)
  assert.equal(warnings.mock.calls[0]?.arguments[1]?.kind, 'pagina-ambigua')
  cycle++
  assert.equal((await run()).created, 1)
  assert.deepEqual((await list()).filter(row => row.metaLeadgenId === '502').map(row => row.companyId), [2])
  assert.equal((await harness.db.select().from(messageJobs)).length, 0)
  assert.equal((await harness.db.select().from(whatsappMessages)).length, 0)
  assert.equal(scheduled, 0)
})

test('2 — a nova empresa ignora o primeiro leadgen_id e o seguinte, presente só no histórico', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {})
  const phone = '+55 11 98888-4511'
  const first = lead('511', phone)
  const second = lead('512', phone)
  const newLead = lead('513', '+55 11 98888-4513')
  let transferred = false
  graph(t, () => page(transferred ? [second, first, newLead] : [first, second]))
  const original = await run()
  assert.equal(original.created, 1)
  assert.equal(original.enriched, 1)
  assert.deepEqual((await list()).map(row => [row.metaLeadgenId, row.companyId]), [['511', 1]])
  assert.deepEqual((await harness.db.select().from(sacAuditEvents)).map(row => row.referenceId).sort(), ['511', '512'])
  // Simula uma ficha legada cujo primeiro ID está disponível apenas na ficha.
  await harness.db.delete(sacAuditEvents).where(eq(sacAuditEvents.referenceId, '511'))
  await harness.db.insert(companies).values({ id: 2, name: 'Nova empresa sintética', slug: 'fixture-2' })
  await harness.db.update(settings).set({ metaLeadsEnabled: false }).where(eq(settings.companyId, 1))
  await harness.db.insert(settings).values({
    companyId: 2, metaLeadsEnabled: true, metaLeadsPageId: '123', metaLeadsPageAccessToken: token,
  })
  transferred = true
  assert.equal((await run()).created, 1)
  assert.deepEqual((await list()).map(row => [row.metaLeadgenId, row.companyId]), [['511', 1], ['513', 2]])
  assert.deepEqual((await harness.db.select().from(sacAuditEvents))
    .map(row => [row.referenceId, row.companyId]), [['512', 1], ['513', 2]])
  const safeWarning = { companyId: 2, pageId: '123', formId: '456', kind: 'ja-importado-outra-empresa' }
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments),
    [['[cron/sync-meta-leadforms]', safeWarning], ['[cron/sync-meta-leadforms]', safeWarning]])
})
