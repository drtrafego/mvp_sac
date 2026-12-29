import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createRequire } from 'node:module'
import { after, before, beforeEach, mock, test, type TestContext } from 'node:test'
import { eq } from 'drizzle-orm'
import { NextRequest, NextResponse } from 'next/server'
import { ensureSchema, ensureSchemaForQueries, type SchemaSqlClient } from '../src/lib/db/index'
import { migrateMetaLeadFormsSettings } from '../src/lib/db/meta-leadforms-settings'
import { companies, companyMembers, companyPauseSwitches, leadTags, messageJobs, newLeadEmailLimits, recoveryLeads, sacAuditEvents, settings, syncCursors,
  whatsappMessages } from '../src/lib/db/schema'
import type { SendEmailOptions } from '../src/lib/email/brevo'
import { createSacTestDatabase } from './sac-test-pglite'

const TOKEN = 'token-de-pagina-ficticio-2468'
const PAGE = '123'
const FORM = '456'
const CREATED = '2026-12-14T12:00:00+0000'
const PHONE = '+55 11 98888-4001'
const EMAIL = 'ficha@exemplo.invalid'
const UAZAPI_TOKEN = 'instancia-sintetica'
const META_SIGNATURE_KEY = 'assinatura-sintetica'
const META_PHONE_ID = '40001'
const AGENT_KEY = 'sac_luana_ativa_chave-sintetica'
const OVERLAP_SECONDS = 24 * 60 * 60
const PHONE_RETRY_SECONDS = 48 * 60 * 60
const pageEndpoint = `/${PAGE}/leadgen_forms`
const leadsEndpoint = `/${FORM}/leads`

let harness: Awaited<ReturnType<typeof createSacTestDatabase>>
let lockHarness: Awaited<ReturnType<typeof createSacTestDatabase>>
let run: typeof import('../src/lib/meta-leadforms-sync').runMetaLeadFormsCron
let panel: typeof import('../src/app/api/settings/route')
let v1: typeof import('../src/app/api/v1/companies/[idOrSlug]/settings/route')
let cron: typeof import('../src/app/api/cron/sync-meta-leadforms/route')
let whatsapp: typeof import('../src/app/api/webhooks/whatsapp/route')
let company: typeof companies.$inferSelect
let role: 'admin' | 'membro' = 'admin'
let agentKey = false
let lockAvailable = true
let scheduledReplies = 0
let migrationClient: SchemaSqlClient | undefined
let pauseActiveSettingsRead: (() => Promise<void>) | undefined
const lockSql: string[] = []
let lockTimeouts: unknown
let lockEndTimeout: number | undefined
let lockWork: Promise<unknown> | undefined
const sentLeadEmails: SendEmailOptions[] = []
const afterTasks: (() => Promise<void>)[] = []

before(async () => {
  mock.method(globalThis, 'fetch', async () => { throw new Error('fetch fora do mock') })
  harness = await createSacTestDatabase([
    companies, settings, recoveryLeads, sacAuditEvents, syncCursors, companyPauseSwitches, whatsappMessages,
    messageJobs, leadTags, companyMembers, newLeadEmailLimits,
  ])
  lockHarness = await createSacTestDatabase([])
  const db = new Proxy(harness.db, {
    get(target, prop, receiver) {
      const member = Reflect.get(target, prop, receiver)
      if (prop === 'select' && (migrationClient || pauseActiveSettingsRead)) {
        // O mesmo gate que o cliente Neon aguarda antes de executar o SELECT.
        const ready = migrationClient ? ensureSchemaForQueries(migrationClient) : undefined
        return (...args: unknown[]) => {
          const builder = member.apply(target, args)
          const from = builder.from.bind(builder)
          builder.from = (table: unknown) => {
            const query = from(table)
            const execute = query.execute.bind(query)
            query.execute = async () => {
              await ready
              if (table === settings && args[0] && 'token' in (args[0] as object)) await pauseActiveSettingsRead?.()
              return execute()
            }
            return query
          }
          return builder
        }
      }
      return typeof member === 'function' ? member.bind(target) : member
    },
  })
  mock.module('@/lib/db', { namedExports: {
    db,
    ensureMetaLeadFormsSettingsReady: async () => {
      if (migrationClient) return ensureSchema(migrationClient)
    },
  } })
  mock.module('@/lib/email/brevo', { namedExports: {
    sendBrevoEmail: async (email: SendEmailOptions) => {
      sentLeadEmails.push(email)
      return { ok: true }
    },
  } })
  mock.module('next/server', { namedExports: { NextRequest, NextResponse, after: (task: () => Promise<void>) => {
    scheduledReplies++
    afterTasks.push(task)
  } } })
  mock.module('@/lib/ai-reply', { namedExports: {
    generateAndSendAiReply: async () => { throw new Error('IA fora do mock') },
  } })
  mock.module('@/lib/automations/enroll', { namedExports: {
    stopAutomationEnrollmentsForPhone: async () => {},
  } })
  mock.module('@/lib/auth', { namedExports: {
    requireCompany: async () => company,
    getCurrentUser: async () => ({ isAdmin: false }),
    getCurrentCompany: async () => company,
    getCompanyAccess: async () => ({ company, role }),
    forbiddenResponse: (error: string) => NextResponse.json({ error }, { status: 403 }),
  } })
  mock.module(createRequire(import.meta.url).resolve('postgres'), { defaultExport: () => ({
    begin: async (work: (transaction: (strings: TemplateStringsArray, key?: number) => Promise<unknown>) => Promise<unknown>) =>
      lockWork = lockHarness.pg.transaction(async (tx: typeof lockHarness.pg) => work(async (strings, key) => {
        const statement = strings[0].trim()
        lockSql.push(statement)
        if (statement.startsWith('SET LOCAL')) return tx.exec(statement)
        const { rows } = await tx.query(`
          SELECT current_setting('statement_timeout') AS statement,
                 current_setting('lock_timeout') AS lock,
                 current_setting('idle_in_transaction_session_timeout') AS idle
        `)
        lockTimeouts = rows[0]
        return lockAvailable ? (await tx.query(`${strings[0]}$1${strings[1]}`, [key])).rows : [{ locked: false }]
      })),
    end: async (options: { timeout: number }) => { lockEndTimeout = options.timeout },
  }) })
  ;({ runMetaLeadFormsCron: run } = await import('../src/lib/meta-leadforms-sync'))
  panel = await import('../src/app/api/settings/route')
  v1 = await import('../src/app/api/v1/companies/[idOrSlug]/settings/route')
  cron = await import('../src/app/api/cron/sync-meta-leadforms/route')
  whatsapp = await import('../src/app/api/webhooks/whatsapp/route')
  await migrateMetaLeadFormsSettings(async strings => (await harness.pg.query(strings[0])).rows)
})

beforeEach(async () => {
  await harness.pg.exec('TRUNCATE settings, recovery_leads, sac_audit_events, sync_cursors, companies, whatsapp_messages, message_jobs, lead_tags, new_lead_email_limits RESTART IDENTITY')
  ;[company] = await harness.db.insert(companies).values([
    { id: 1, name: 'Ativa', slug: 'ativa' },
    { id: 2, name: 'Outra', slug: 'outra' },
    { id: 3, name: 'Desativada', slug: 'desativada' },
    { id: 4, name: 'Sem token', slug: 'sem-token' },
    { id: 5, name: 'Sem página', slug: 'sem-pagina' },
    { id: 6, name: 'Sem configuração', slug: 'sem-config' },
  ]).returning()
  await harness.db.insert(settings).values({
    companyId: 1, metaLeadsPageId: PAGE, metaLeadsPageAccessToken: TOKEN, metaLeadsEnabled: true,
    uazapiInstanceToken: UAZAPI_TOKEN,
    metaAppSecret: META_SIGNATURE_KEY, metaPhoneNumberId: META_PHONE_ID,
    agentLuanaApiKey: AGENT_KEY,
  })
  role = 'admin'
  agentKey = false
  lockAvailable = true
  scheduledReplies = 0
  sentLeadEmails.length = 0
  afterTasks.length = 0
  lockSql.length = 0
  lockEndTimeout = undefined
  lockWork = undefined
})

after(async () => {
  await lockHarness?.close()
  await harness?.close()
  mock.restoreAll()
})

function useGraph(t: TestContext, handle: (endpoint: string, url: URL, token: string) => Response | Promise<Response>) {
  return t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://graph.facebook.com')
    assert.equal(url.searchParams.has('access_token'), false)
    assert.equal(init.redirect, 'error')
    assert.ok(init.signal instanceof AbortSignal)
    const token = new Headers(init.headers).get('Authorization') ?? ''
    return handle(url.pathname.replace(/^\/v\d+\.\d+/, ''), url, token)
  })
}

function graphPage(data: unknown[], after?: string) {
  return Response.json({ data, ...(after && { paging: {
    next: `https://nao-seguir.exemplo.invalid/?access_token=${TOKEN}`, cursors: { after },
  } }) })
}

function graphForm(id = FORM, keys = ['phone_number', 'email']) {
  return { id, name: 'Captação', questions: keys.map(key => ({ key })) }
}

function graphLead(id = '9001', fields = [{ name: 'phone_number', values: [PHONE] }]) {
  return { id, created_time: CREATED, field_data: fields, ad_id: '400', adset_id: '401',
    campaign_id: '402', is_organic: false, platform: 'fb' }
}

function whatsappMessage(phone: string, text: string, id: string) {
  return new NextRequest('http://localhost/api/webhooks/whatsapp', {
    method: 'POST',
    body: JSON.stringify({
      EventType: 'messages', token: UAZAPI_TOKEN,
      message: { chatid: `${phone}@s.whatsapp.net`, fromMe: false, isGroup: false,
        messageType: 'conversation', text, messageid: id },
    }),
  })
}

function metaWhatsAppMessage(phone: string, text: string, id: string) {
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: {
      metadata: { phone_number_id: META_PHONE_ID },
      messages: [{ from: phone, id, type: 'text', text: { body: text } }],
    } }] }],
  })
  const signature = createHmac('sha256', META_SIGNATURE_KEY).update(body).digest('hex')
  return new NextRequest('http://localhost/api/webhooks/whatsapp', {
    method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${signature}` },
  })
}

const doRun = () => run({ deadlineMs: Date.now() + 45_000 })
const getLeads = () => harness.db.select().from(recoveryLeads)
const getAudits = () => harness.db.select().from(sacAuditEvents)
async function leadCursor(form = FORM) {
  const [cursor] = await harness.db.select().from(syncCursors)
    .where(eq(syncCursors.sourceKey, `${PAGE}:${form}`))
  return cursor
}

test('cron autorizado cria um lead e o replay da fronteira fica idempotente', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse(CREATED))
  const seen: string[] = []
  useGraph(t, (endpoint, url, auth) => {
    seen.push(endpoint)
    assert.equal(auth, `Bearer ${TOKEN}`)
    if (endpoint === pageEndpoint) return graphPage([graphForm()])
    assert.equal(endpoint, leadsEndpoint)
    for (const field of ['id', 'created_time', 'field_data', 'ad_id', 'adset_id', 'campaign_id']) {
      assert.ok(url.searchParams.get('fields')?.split(',').includes(field))
    }
    if (seen.length === 4) assert.deepEqual(JSON.parse(url.searchParams.get('filtering') ?? ''), [
      { field: 'time_created', operator: 'GREATER_THAN', value: Date.parse(CREATED) / 1000 - PHONE_RETRY_SECONDS - 1 },
    ])
    return graphPage([graphLead('9001', [
      { name: 'full_name', values: ['Nome Da Ficha'] },
      { name: 'phone_number', values: ['11 8888-4001'] },
      { name: 'email', values: [EMAIL] },
      { name: 'observacao', values: ['Maria da Silva'] },
      { name: 'comentario', values: ['maria da silva'] },
      { name: 'referencia', values: ['CPF 123.456.789-00'] },
      { name: 'detalhes', values: [PHONE, TOKEN] },
      { name: 'confirmacao', values: ['Sim'] },
    ])])
  })

  const prior = { database: process.env.DATABASE_URL, secret: process.env.CRON_SECRET }
  process.env.DATABASE_URL = 'postgres://[invalid]/banco-ficticio'
  process.env.CRON_SECRET = 'cron-ficticio'
  try {
    const req = new NextRequest('http://localhost/api/cron/sync-meta-leadforms', {
      headers: { Authorization: 'Bearer cron-ficticio' },
    })
    const first = await cron.GET(req)
    assert.equal(first.status, 200)
    const stats = await first.json()
    assert.equal(stats.created, 1)
    assert.equal(JSON.stringify(stats).includes(TOKEN), false)
    assert.deepEqual(lockSql.splice(0), [
      "SET LOCAL statement_timeout = '50s'",
      "SET LOCAL lock_timeout = '50s'",
      "SET LOCAL idle_in_transaction_session_timeout = '50s'",
      'SELECT pg_try_advisory_xact_lock(',
    ])
    assert.deepEqual(lockTimeouts, { statement: '50s', lock: '50s', idle: '50s' })

    lockAvailable = false
    assert.deepEqual(await (await cron.GET(req)).json(), { ok: true, skipped: 'already_running' })
    lockAvailable = true
    assert.equal((await (await cron.GET(req)).json()).duplicates, 1)
  } finally {
    if (prior.database === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prior.database
    if (prior.secret === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = prior.secret
  }

  assert.deepEqual(seen, [pageEndpoint, leadsEndpoint, pageEndpoint, leadsEndpoint])
  const [lead, ...others] = await getLeads()
  assert.equal(others.length, 0)
  assert.equal(lead.phone, '5511988884001')
  assert.equal(lead.name, 'Nome Da Ficha')
  assert.equal(lead.metaLeadgenId, '9001')
  assert.equal(lead.metaFormId, FORM)
  assert.equal(lead.metaFormName, 'Captação')
  const [audit, ...remaining] = await getAudits()
  assert.equal(remaining.length, 0)
  assert.equal(audit.type, 'lead_form_submitted')
  assert.deepEqual((audit.payload as { answers: unknown }).answers, [{ label: 'Pergunta 3', value: 'Sim' }])
  for (const privateValue of ['Maria da Silva', 'maria da silva', 'Nome Da Ficha', EMAIL, PHONE, TOKEN, '123.456.789-00']) {
    assert.equal(JSON.stringify([audit, lead.formData]).includes(privateValue), false)
  }
})

test('o cron responde em 50 s e manda fechar a conexão da trava mesmo com leitura Neon pendente', async (t) => {
  const originalSetTimeout = globalThis.setTimeout
  let expire: (() => void) | undefined
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 50_000) expire = callback
    return originalSetTimeout(callback, ms, ...args)
  })
  const start = Date.now()
  const clock = t.mock.method(Date, 'now', () => start)
  const pending = Promise.withResolvers<void>()
  const reachedRead = Promise.withResolvers<void>()
  pauseActiveSettingsRead = () => {
    reachedRead.resolve()
    return pending.promise
  }

  const prior = { database: process.env.DATABASE_URL, secret: process.env.CRON_SECRET }
  process.env.DATABASE_URL = 'postgres://[invalid]/banco-ficticio'
  process.env.CRON_SECRET = 'cron-ficticio'
  try {
    const response = cron.GET(new NextRequest('http://localhost/api/cron/sync-meta-leadforms', {
      headers: { Authorization: 'Bearer cron-ficticio' },
    }))
    await reachedRead.promise
    assert.ok(expire)
    clock.mock.mockImplementation(() => start + 50_000)
    expire()
    assert.equal((await response).status, 504)
    assert.equal(lockEndTimeout, 0)
  } finally {
    pending.resolve()
    pauseActiveSettingsRead = undefined
    await lockWork
    if (prior.database === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prior.database
    if (prior.secret === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = prior.secret
  }
})

test('uma ficha só de e-mail registra sem-telefone; um telefone entregue depois pode recuperá-la', async (t) => {
  let phone: string | null = null
  useGraph(t, (endpoint) => endpoint === pageEndpoint
    ? graphPage([graphForm(FORM, ['email', 'full_name'])])
    : graphPage([graphLead('9002', [
      { name: 'email', values: [EMAIL] },
      ...(phone ? [{ name: 'phone_number', values: [phone] }] : []),
    ])]))
  assert.equal((await doRun()).noPhone, 1)
  assert.equal((await doRun()).noPhone, 1)
  assert.equal((await getLeads()).length, 0)
  const [audit, ...others] = await getAudits()
  assert.equal(others.length, 0)
  assert.equal(audit.type, 'lead_form_no_phone')
  assert.equal(audit.leadId, null)
  assert.deepEqual(audit.payload, { source: 'meta_leadgen', reason: 'sem-telefone', pageId: PAGE, formId: FORM, adId: '400' })
  phone = PHONE
  assert.equal((await doRun()).created, 1)
  assert.equal((await doRun()).duplicates, 1)
  assert.equal((await getLeads()).length, 1)
})

test('uma resposta parcial com e-mail fica pendente e é recuperada sem bloquear os outros leads', async (t) => {
  t.mock.method(console, 'warn', () => {})
  let complete = false
  useGraph(t, (endpoint) => {
    if (endpoint === pageEndpoint) return graphPage([graphForm()])
    return graphPage([
      graphLead('9003', [{ name: 'email', values: [EMAIL] },
        ...(complete ? [{ name: 'phone_number', values: [PHONE] }] : [])]),
      graphLead('9004', [{ name: 'phone_number', values: ['+55 11 98888-4002'] }]),
    ])
  })
  const partial = await doRun()
  assert.equal(partial.partial, true)
  assert.equal(partial.created, 1)
  assert.equal(partial.noPhone, 0)
  assert.equal((await leadCursor())?.backfillBeforeId, null)
  assert.deepEqual((await getAudits()).map(event => event.referenceId), ['9004'])

  complete = true
  const result = await doRun()
  assert.equal(result.created, 1)
  assert.equal(result.duplicates, 1)
  assert.equal(result.partial, false)
  assert.equal((await getLeads()).length, 2)
  assert.equal((await getAudits()).length, 2)
})

test('retoma no último lote gravado após o orçamento, com no máximo cinco páginas por formulário', async (t) => {
  const seen: Array<string | null> = []
  let time = 0
  let expire = true
  useGraph(t, (endpoint, url) => {
    if (endpoint === pageEndpoint) return graphPage([graphForm()])
    assert.equal(endpoint, leadsEndpoint)
    const after = url.searchParams.get('after')
    seen.push(after)
    if (expire && after === 'lote1') time = 45_000
    const index = Number(after?.slice(4) ?? 0) + 1
    return graphPage([graphLead(String(9100 + index), [
      { name: 'phone_number', values: [`+55 11 98888-41${String(index).padStart(2, '0')}`] },
    ])], index < 8 ? `lote${index}` : undefined)
  })

  const first = await run({ deadlineMs: 45_000, now: () => time })
  assert.equal(first.partial, true)
  assert.equal(first.created, 1)
  assert.deepEqual(seen.splice(0), [null, 'lote1'])
  assert.equal((await leadCursor())?.backfillBeforeId, 'lote1')
  assert.equal((await leadCursor())?.newestSyncedAt, null)

  expire = false
  time = 0
  const second = await run({ deadlineMs: 45_000, now: () => time })
  assert.equal(second.partial, true)
  assert.equal(second.created, 5)
  assert.deepEqual(seen.splice(0), ['lote1', 'lote2', 'lote3', 'lote4', 'lote5'])
  assert.equal((await leadCursor())?.backfillBeforeId, 'lote6')

  const last = await doRun()
  assert.equal(last.partial, false)
  assert.equal(last.created, 2)
  assert.deepEqual(seen, ['lote6', 'lote7'])
  assert.equal((await leadCursor())?.backfillBeforeId, null)
  assert.equal((await leadCursor())?.newestSyncedAt?.getTime(), Date.parse(CREATED) - OVERLAP_SECONDS * 1000)
  assert.equal((await getLeads()).length, 8)
})

test('cursor Meta expirado mantém toda a carga inicial silenciosa até concluir o histórico', async (t) => {
  const recent = new Date().toISOString()
  const row = (id: string, suffix: string) => ({
    ...graphLead(id, [
      { name: 'full_name', values: [`Histórico ${suffix}`] },
      { name: 'phone_number', values: [`+55 11 97777-${suffix}`] },
    ]),
    created_time: recent,
  })
  let time = 0
  let mode: 'interrupt' | 'invalid' | 'recover' | 'incremental' = 'interrupt'
  await harness.db.update(settings).set({ notificationEmail: 'meta-avisos@exemplo.invalid' }).where(eq(settings.companyId, 1))
  useGraph(t, (endpoint, url) => {
    if (endpoint === pageEndpoint) return graphPage([graphForm()])
    const after = url.searchParams.get('after')
    if (after === 'cursor-expirado') {
      if (mode === 'interrupt') {
        time = 45_000
        return graphPage([])
      }
      return Response.json({ error: { code: 100, message: 'Invalid pagination cursor' } }, { status: 400 })
    }
    if (mode === 'interrupt') return graphPage([row('8501', '8501')], 'cursor-expirado')
    if (mode === 'recover') return graphPage([row('8501', '8501'), row('8502', '8502')])
    return graphPage([row('8501', '8501'), row('8502', '8502'), row('8503', '8503')])
  })
  const runAtClock = () => run({ deadlineMs: time + 45_000, now: () => time })

  assert.equal((await runAtClock()).created, 1)
  assert.equal(sentLeadEmails.length, 0)
  assert.equal((await leadCursor())?.backfillBeforeId, 'cursor-expirado')

  mode = 'invalid'
  time = 0
  assert.equal((await runAtClock()).partial, true)
  assert.equal((await leadCursor())?.backfillBeforeId, null)
  assert.ok((await leadCursor())?.backfillBeforeAt)
  assert.equal(sentLeadEmails.length, 0)

  mode = 'recover'
  assert.equal((await runAtClock()).created, 1)
  assert.equal(sentLeadEmails.length, 0)
  assert.ok((await leadCursor())?.newestSyncedAt)

  mode = 'incremental'
  assert.equal((await runAtClock()).created, 1)
  assert.deepEqual(sentLeadEmails.map(email => email.subject), ['Novo lead: Histórico 8503'])
})

test('falhas relativas a uma página ou formulário são isoladas e logs omitem credenciais e dados da resposta', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {})
  await harness.db.insert(settings).values([
    { companyId: 2, metaLeadsPageId: '222', metaLeadsPageAccessToken: 'token-ficticio-222', metaLeadsEnabled: true },
    { companyId: 3, metaLeadsPageId: '333', metaLeadsPageAccessToken: 'token-ficticio-333' },
    { companyId: 4, metaLeadsPageId: '444', metaLeadsEnabled: true },
    { companyId: 5, metaLeadsPageAccessToken: 'token-ficticio-555', metaLeadsEnabled: true },
  ])
  const seen: string[] = []
  useGraph(t, (endpoint, url) => {
    seen.push(endpoint)
    if (endpoint === pageEndpoint) {
      return Response.json({ error: { message: `access_token=${TOKEN}&telefone=${PHONE}` } }, { status: 403 })
    }
    if (endpoint === '/222/leadgen_forms' && !url.searchParams.has('after')) {
      return graphPage([graphForm('700')], 'outras-formas')
    }
    if (endpoint === '/222/leadgen_forms') return graphPage([graphForm('701')])
    if (endpoint === '/700/leads') throw new Error(`?access_token=${TOKEN}&phone=${PHONE}`)
    assert.equal(endpoint, '/701/leads')
    return graphPage([graphLead()])
  })
  const stats = await doRun()
  assert.deepEqual(seen, [pageEndpoint, '/222/leadgen_forms', '/700/leads', '/222/leadgen_forms', '/701/leads'])
  assert.equal(stats.companies, 2)
  assert.equal(stats.errors, 2)
  assert.equal(stats.created, 1)
  assert.equal((await getLeads())[0].companyId, 2)
  const output = JSON.stringify([stats, warnings.mock.calls.map(call => call.arguments)])
  for (const hidden of [TOKEN, PHONE, 'access_token', 'telefone=', 'phone=']) {
    assert.equal(output.includes(hidden), false)
  }
})

test('preserva a ficha legada sem DDI e importa o telefone completo em outra ficha', async (t) => {
  const [prior] = await harness.db.insert(recoveryLeads).values({
    companyId: company.id, phone: '(11) 98888-4001', platform: 'sac',
    eventType: 'whatsapp_received', trackingSource: 'google_ads',
  }).returning()
  useGraph(t, endpoint => endpoint === pageEndpoint ? graphPage([graphForm()]) : graphPage([graphLead()]))

  assert.equal((await doRun()).created, 1)
  const leads = await getLeads()
  assert.equal(leads.length, 2)
  const legacy = leads.find(lead => lead.id === prior.id)
  const imported = leads.find(lead => lead.metaLeadgenId === '9001')
  assert.equal(legacy?.phone, prior.phone)
  assert.equal(legacy?.trackingSource, 'google_ads')
  assert.equal(legacy?.metaLeadgenId, null)
  assert.equal(imported?.phone, '5511988884001')
})

test('ambas as APIs de settings mascaram e preservam a credencial; só admin grava', async () => {
  const panelURL = 'http://localhost/api/settings'
  const apiURL = 'http://localhost/api/v1/companies/ativa/settings'
  const params = { params: Promise.resolve({ idOrSlug: 'ativa' }) }
  const update = (body: unknown) => panel.PUT(new NextRequest(panelURL, {
    method: 'PUT', body: JSON.stringify(body),
  }))
  const patch = (body: unknown) => v1.PATCH(new NextRequest(apiURL, {
    method: 'PATCH', body: JSON.stringify(body), headers: agentKey ? { 'x-api-key': AGENT_KEY } : undefined,
  }), params)
  const [initial] = await harness.db.select().from(settings)
  assert.equal((await (await panel.GET()).json()).metaLeadsPageAccessToken, '****2468')
  assert.equal((await (await v1.GET(new NextRequest(apiURL), params)).json()).settings.metaLeadsPageAccessToken, '****2468')

  role = 'membro'
  const values = { metaLeadsEnabled: false, metaLeadsPageId: '777', metaLeadsPageAccessToken: 'outro-token-ficticio-1111' }
  assert.equal((await update(values)).status, 403)
  assert.equal((await patch(values)).status, 403)
  agentKey = true
  assert.equal((await patch(values)).status, 403)
  assert.deepEqual(await harness.db.select().from(settings), [initial])

  agentKey = false
  role = 'admin'
  const saved = await patch({ ...values, metaLeadsPageAccessToken: '****2468' })
  assert.equal(saved.status, 200)
  assert.equal((await saved.json()).settings.metaLeadsPageAccessToken, '****2468')
  const [afterPatch] = await harness.db.select().from(settings)
  assert.equal(afterPatch.metaLeadsEnabled, false)
  assert.equal(afterPatch.metaLeadsPageId, '777')
  assert.equal(afterPatch.metaLeadsPageAccessToken, TOKEN)

  const rotated = await update(values)
  assert.equal(rotated.status, 200)
  assert.equal((await rotated.json()).metaLeadsPageAccessToken, '****1111')
  assert.equal((await update({ metaLeadsPageAccessToken: '****' })).status, 200)
  for (const placeholder of [' ****', '\u200B * * * * 2468\u2060', '\u00a0****2468\ufeff']) {
    assert.equal((await update({ metaLeadsPageAccessToken: placeholder })).status, 200)
    assert.equal((await patch({ metaLeadsPageAccessToken: placeholder })).status, 200)
  }
  const [afterPut] = await harness.db.select().from(settings)
  assert.equal(afterPut.metaLeadsPageAccessToken, values.metaLeadsPageAccessToken)
})

test('o cron ignora todos os vínculos ambíguos, mesmo quando uma empresa não tem token', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {})
  await harness.pg.exec('ALTER TABLE settings DISABLE TRIGGER settings_meta_leads_active_page')
  try {
    await harness.db.insert(settings).values({
      companyId: 2, metaLeadsPageId: ' \u00a0123\t ', metaLeadsEnabled: true,
    })
  } finally {
    await harness.pg.exec('ALTER TABLE settings ENABLE TRIGGER settings_meta_leads_active_page')
  }
  const graph = useGraph(t, () => graphPage([]))
  const stats = await doRun()
  assert.equal(graph.mock.callCount(), 0)
  assert.equal(stats.created, 0)
  assert.equal(stats.errors, 2)
  assert.deepEqual(warnings.mock.calls.map(({ arguments: [, value] }) => value), [
    { companyId: 1, pageId: PAGE, formId: null, kind: 'pagina-ambigua' },
    { companyId: 2, pageId: PAGE, formId: null, kind: 'pagina-ambigua' },
  ])
  assert.deepEqual(await getLeads(), [])
})

test('PUT e PATCH rejeitam Página ativa alheia com 409 e normalizam um ID disponível', async () => {
  await harness.db.update(settings).set({ metaLeadsPageId: '\u00a0 123\n' }).where(eq(settings.companyId, company.id))
  ;[company] = await harness.db.select().from(companies).where(eq(companies.id, 2))
  const params = { params: Promise.resolve({ idOrSlug: 'outra' }) }
  const req = (method: 'PUT' | 'PATCH', body: unknown) => new NextRequest('http://localhost/settings', {
    method, body: JSON.stringify(body),
  })
  const methods = [
    (body: unknown) => panel.PUT(req('PUT', body)),
    (body: unknown) => v1.PATCH(req('PATCH', body), params),
  ]
  for (const save of methods) {
    const conflict = await save({ metaLeadsPageId: ' 123 ', metaLeadsEnabled: true, metaLeadsPageAccessToken: TOKEN })
    assert.equal(conflict.status, 409)
    assert.deepEqual(await conflict.json(), { error: 'Página ativa em outra empresa.' })
    assert.equal((await save({ metaLeadsPageId: '12x3' })).status, 400)
    assert.deepEqual(await harness.db.select().from(settings).where(eq(settings.companyId, 2)), [])
  }
  assert.equal((await methods[0]({ metaLeadsPageId: ' 123 ', metaLeadsEnabled: false })).status, 200)
  assert.equal((await methods[1]({ metaLeadsEnabled: true })).status, 409)
  assert.equal((await methods[1]({ metaLeadsPageId: '\u00a0 777\t', metaLeadsEnabled: true })).status, 200)
  const [saved] = await harness.db.select().from(settings).where(eq(settings.companyId, 2))
  assert.equal(saved.metaLeadsPageId, '777')
  assert.equal(saved.metaLeadsEnabled, true)
})

test('uma submissão revelada atrás da primeira página volta na janela após retomar a varredura', async (t) => {
  const anchor = Date.parse(CREATED)
  const lateAt = anchor - 1_000
  const first = { ...graphLead('9201'), created_time: new Date(anchor).toISOString() }
  const late = {
    ...graphLead('9202', [{ name: 'phone_number', values: ['+55 11 98888-4002'] }]),
    created_time: new Date(lateAt).toISOString(),
  }
  const second = {
    ...graphLead('9203', [{ name: 'phone_number', values: ['+55 11 98888-4003'] }]),
    created_time: new Date(anchor - 16 * 60_000).toISOString(),
  }
  let time = anchor
  let interrupted = true
  let resume = true
  useGraph(t, (endpoint, url) => {
    if (endpoint === pageEndpoint) return graphPage([graphForm()])
    if (url.searchParams.get('after') === 'lead-p2') {
      if (interrupted) time += 45_000
      return graphPage([second])
    }
    if (resume) return graphPage([first], 'lead-p2')
    const [{ value }] = JSON.parse(url.searchParams.get('filtering') ?? '[]')
    return graphPage([first, late, second].filter(row => Date.parse(row.created_time) / 1000 > value))
  })

  const runAtClock = () => run({ deadlineMs: time + 45_000, now: () => time })
  assert.equal((await runAtClock()).created, 1)
  const suspended = await leadCursor()
  assert.equal(suspended?.newestSyncedAt, null)
  assert.equal(suspended?.backfillBeforeAt?.getTime(), anchor)
  interrupted = false
  assert.equal((await runAtClock()).created, 1)
  assert.equal((await leadCursor())?.newestSyncedAt?.getTime(), anchor - OVERLAP_SECONDS * 1000)
  resume = false
  assert.equal((await runAtClock()).created, 1)
  assert.deepEqual((await getLeads()).map(row => row.metaLeadgenId).sort(), ['9201', '9202', '9203'])
})

test('ficha incompleta e falha SQL deixam ler as próximas páginas e seguram a marca por 48 horas', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {})
  const anchor = Date.parse(CREATED)
  const old = anchor - 25 * 60 * 60_000
  let time = anchor + 1
  await harness.pg.exec("ALTER TABLE recovery_leads ADD CONSTRAINT leadform_fixture_reject CHECK (meta_leadgen_id <> '9303')")
  const withDate = (row: ReturnType<typeof graphLead>, date: number) => ({
    ...row, created_time: new Date(date).toISOString(),
  })
  const missing = withDate(graphLead('9302', [{ name: 'email', values: [EMAIL] }]), old)
  const failing = withDate(graphLead('9303', [{ name: 'phone_number', values: ['+55 11 98888-4003'] }]), old + 1_000)
  const second = withDate(graphLead('9304', [{ name: 'phone_number', values: ['+55 11 98888-4004'] }]), old - 1_000)
  const seen: Array<string | null> = []
  useGraph(t, (endpoint, url) => {
    if (endpoint === pageEndpoint) return graphPage([graphForm()])
    const after = url.searchParams.get('after')
    seen.push(after)
    const [{ value } = { value: -Infinity }] = JSON.parse(url.searchParams.get('filtering') ?? '[]')
    const visible = (rows: typeof missing[]) => rows.filter(row => Date.parse(row.created_time) / 1000 > value)
    // Uma data maior na página seguinte também não pode aumentar a marca da primeira.
    if (after) return graphPage(visible([second, withDate(graphLead('9305'), anchor + 60_000)]))
    return graphPage(visible([graphLead('9301'), missing, failing]), 'lead-p2')
  })
  try {
    const runAtClock = () => run({ deadlineMs: time + 45_000, now: () => time })
    const first = await runAtClock()
    assert.equal(first.created + first.enriched, 3)
    assert.equal(first.skippedRows, 2)
    assert.equal(first.expiredRows, 0)
    assert.equal((await leadCursor())?.newestSyncedAt?.getTime(), old)
    time += 48 * 60 * 60_000 - 1
    assert.equal((await runAtClock()).expiredRows, 0)
    assert.equal((await leadCursor())?.newestSyncedAt?.getTime(), old)
    time += 1
    assert.equal((await runAtClock()).expiredRows, 2)
    assert.equal((await leadCursor())?.newestSyncedAt?.getTime(), anchor - OVERLAP_SECONDS * 1000)
    assert.deepEqual(seen, [null, 'lead-p2', null, 'lead-p2', null, 'lead-p2'])
    const logs = JSON.stringify(warnings.mock.calls.map(call => call.arguments))
    for (const kind of ['partial-lead', 'ingest-failed']) assert.ok(logs.includes(kind))
    for (const privateValue of [TOKEN, EMAIL, '9302', '9303', PHONE]) assert.equal(logs.includes(privateValue), false)
  } finally {
    await harness.pg.exec('ALTER TABLE recovery_leads DROP CONSTRAINT leadform_fixture_reject')
  }
})

test('o celular brasileiro não enriquece o contato de Singapura e reaproveita a variante com DDI 55', async (t) => {
  const [singapore] = await harness.db.insert(recoveryLeads).values({
    companyId: company.id, phone: '6588884001', platform: 'sac', eventType: 'atendimento',
  }).returning()
  let graphId = '9401'
  useGraph(t, endpoint => endpoint === pageEndpoint ? graphPage([graphForm()]) : graphPage([
    graphLead(graphId, [{ name: 'phone_number', values: ['+55 65 98888-4001'] }]),
  ]))
  assert.equal((await doRun()).created, 1)
  const first = await getLeads()
  assert.equal(first.length, 2)
  assert.equal(first.find(lead => lead.id === singapore.id)?.metaLeadgenId, null)

  const brazil = first.find(lead => lead.phone === '5565988884001')
  assert.equal(brazil?.metaLeadgenId, '9401')
  await harness.db.update(recoveryLeads).set({ phone: '+55 (65) 8888-4001' }).where(eq(recoveryLeads.id, brazil!.id))
  graphId = '9402'
  assert.equal((await doRun()).enriched, 1)
  assert.equal((await getLeads()).length, 2)
})

test('o handler WhatsApp mantém a ficha Meta e o opt-out na variante sem o nono dígito', async (t) => {
  useGraph(t, endpoint => endpoint === pageEndpoint ? graphPage([graphForm()]) : graphPage([graphLead()]))
  assert.equal((await doRun()).created, 1)
  const [canonical] = await getLeads()
  assert.equal(canonical.eventType, 'meta_lead_ads')
  assert.equal((await whatsapp.POST(metaWhatsAppMessage('5511988884001', 'PARAR', 'meta-opt-out'))).status, 200)
  assert.equal((await getLeads())[0].whatsappConsentStatus, 'opted_out')

  assert.equal((await whatsapp.POST(metaWhatsAppMessage('551188884001', 'Olá', 'meta-sem-nono'))).status, 200)
  const [survivor, ...duplicates] = await getLeads()
  assert.equal(duplicates.length, 0)
  assert.equal(survivor.id, canonical.id)
  assert.equal(survivor.whatsappConsentStatus, 'opted_out')
  const messages = await harness.db.select().from(whatsappMessages).orderBy(whatsappMessages.id)
  assert.deepEqual(messages.map(message => [message.leadId, message.phone]), [
    [canonical.id, '5511988884001'], [canonical.id, '551188884001'],
  ])
  // 1, não 0 (mudou em 29/12/2026): a criação do lead inicial via
  // meta_leadgen (doRun() acima) agora agenda via after() o evento "Lead"
  // pra Meta Conversions API (ingestLeadFormSubmission), mockado junto com
  // o after() de resposta de IA nesta mesma contagem — a correção real é só
  // essa agenda, as mensagens de WhatsApp (opt-out/sem nono dígito) abaixo
  // continuam sem agendar nada.
  assert.equal(scheduledReplies, 1)
})

test('DDL Meta com 55P03 preserva os dois GETs e o WhatsApp e retenta em ensureSchema', async (t) => {
  const errors = t.mock.method(console, 'error', () => {})
  await harness.pg.exec(`
    DROP TRIGGER settings_meta_leads_active_page ON settings;
    ALTER TABLE settings DROP COLUMN meta_leads_page_access_token;
  `)
  let attempts = 0
  let injectFailure = true
  migrationClient = async strings => {
    const stmt = strings[0]
    if (/ALTER TABLE public.settings\s+ADD COLUMN IF NOT EXISTS meta_leads_page_id/i.test(stmt)) {
      attempts += 1
      if (injectFailure) throw Object.assign(new Error('lock timeout no ALTER'), { code: '55P03' })
    }
    // O fixture já contém as colunas críticas antigas e as tabelas dos handlers.
    if (!/information_schema\.columns|settings_meta_leads_active_page/i.test(stmt)) return []
    return (await harness.pg.query(stmt)).rows
  }
  try {
    await assert.rejects(ensureSchema(migrationClient), { code: '55P03' })
    assert.equal(attempts, 1)
    const panelResult = await panel.GET()
    assert.equal(panelResult.status, 200)
    assert.equal((await panelResult.json()).metaLeadsPageAccessToken, '')
    const agentResult = await v1.GET(new NextRequest('http://localhost/settings', { headers: { 'x-api-key': AGENT_KEY } }),
      { params: Promise.resolve({ idOrSlug: 'ativa' }) })
    assert.equal(agentResult.status, 200)
    assert.equal((await agentResult.json()).settings.metaLeadsPageAccessToken, '')
    const forged = await v1.GET(new NextRequest('http://localhost/settings', { headers: { 'x-api-key': `${AGENT_KEY}-invalida` } }),
      { params: Promise.resolve({ idOrSlug: 'ativa' }) })
    assert.equal(forged.status, 401)
    const inbound = await whatsapp.POST(whatsappMessage('5511988884001', 'Olá', 'meta-ddl-ausente'))
    assert.equal(inbound.status, 200)
    assert.equal((await getLeads())[0].phone, '5511988884001')
    assert.equal(JSON.stringify(errors.mock.calls.map(call => call.arguments)).includes(UAZAPI_TOKEN), false)

    injectFailure = false
    const prior = attempts
    await ensureSchema(migrationClient)
    assert.equal(attempts, prior + 1)
    await ensureSchema(migrationClient)
    assert.equal(attempts, prior + 1)
    const [saved] = await harness.db.select().from(settings)
    assert.equal(saved.metaLeadsPageAccessToken, null)
  } finally {
    migrationClient = undefined
  }
})

test('cron Meta agrupa formulários, ignora a carga histórica e não avisa duplicatas', async (t) => {
  const recent = new Date().toISOString()
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
  const forms = [FORM, '457']
  let isBootstrap = true
  await harness.db.update(settings).set({ notificationEmail: 'meta-avisos@exemplo.invalid' }).where(eq(settings.companyId, 1))
  useGraph(t, endpoint => {
    if (endpoint === pageEndpoint) return graphPage(forms.map(id => graphForm(id)))
    const formIndex = forms.findIndex(id => endpoint === `/${id}/leads`)
    assert.notEqual(formIndex, -1)
    const row = (index: number, date: string) => ({
      ...graphLead(String(7100 + formIndex * 100 + index), [
        { name: 'full_name', values: [`Ficha ${formIndex}/${index}`] },
        { name: 'phone_number', values: [`+55 11 99876-${7210 + formIndex * 10 + index}`] },
        { name: 'confirmacao', values: ['Sim'] },
      ]),
      created_time: date,
    })
    return graphPage([row(0, recent), ...(isBootstrap ? [] : [row(1, recent), row(2, recent), row(3, recent), row(4, old)])])
  })
  const sync = () => run({ deadlineMs: Date.now() + 45_000 })
  assert.equal((await sync()).created, 2)
  assert.equal(sentLeadEmails.length, 0)
  isBootstrap = false
  const prior = { database: process.env.DATABASE_URL, secret: process.env.CRON_SECRET }
  process.env.DATABASE_URL = 'postgres://[invalid]/banco-ficticio'
  process.env.CRON_SECRET = 'cron-ficticio'
  t.after(() => {
    if (prior.database === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prior.database
    if (prior.secret === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = prior.secret
  })
  const response = await cron.GET(new NextRequest('http://localhost/api/cron/sync-meta-leadforms', {
    headers: { Authorization: 'Bearer cron-ficticio' },
  }))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).created, 8)
  assert.equal(sentLeadEmails.length, 0)
  // 11, não 1 (mudou em 29/12/2026): 10 leads novos via meta_leadgen (2 do
  // bootstrap + 8 deste cron) agora agendam, cada um, o after() do evento
  // "Lead" pra Meta Conversions API — mais o after() de flush das
  // notificações por e-mail, que é o único que de fato altera
  // sentLeadEmails. Roda TODAS as tasks pendentes (reflete o runtime real:
  // a Vercel executa todo after() registrado, não só o primeiro) em vez de
  // depender do índice/ordem de qual delas é o flush.
  assert.equal(afterTasks.length, 11)
  for (const task of afterTasks.splice(0, afterTasks.length)) await task()
  assert.deepEqual(sentLeadEmails.map(email => [email.companyId, email.to, email.subject]), [
    [1, [{ email: 'meta-avisos@exemplo.invalid' }], '6 novos leads: Ativa'],
  ])
  assert.doesNotMatch(sentLeadEmails[0].htmlContent, /Ficha [01]\/[04]/)
  assert.equal((await sync()).created, 0)
  assert.equal(sentLeadEmails.length, 1)
})

test('ingestão Meta direta usa o aviso individual após persistir a ficha', async () => {
  await harness.db.update(settings).set({ notificationEmail: 'meta-avisos@exemplo.invalid' }).where(eq(settings.companyId, 1))
  const { ingestLeadFormSubmission } = await import('../src/lib/lead-form-ingest')
  const submission = {
    companyId: 1, source: 'meta_leadgen', platform: 'sac', pageId: PAGE, formId: FORM, leadgenId: '8400',
    submittedAt: new Date(), name: 'Contato Meta', phoneRaw: PHONE, email: EMAIL,
    campaignName: 'Campanha Meta', answers: [{ key: 'confirmacao', value: 'Sim' }],
  } as const
  assert.equal((await ingestLeadFormSubmission({ ...submission, answers: [...submission.answers] })).status, 'created')
  assert.equal((await ingestLeadFormSubmission({ ...submission, answers: [...submission.answers] })).status, 'duplicate')
  assert.equal(sentLeadEmails.length, 1)
  assert.equal(sentLeadEmails[0].subject, 'Novo lead: Contato Meta')
  assert.doesNotMatch(sentLeadEmails[0].htmlContent, /Origem:|Campanha:|Termo:/)
  assert.match(sentLeadEmails[0].htmlContent, /Pergunta 1:.*Sim/)
})

test('settings valida destinatários de aviso, mantém os outros campos e mascara a chave Brevo', async () => {
  const params = { params: Promise.resolve({ idOrSlug: 'ativa' }) }
  const apiURL = 'http://localhost/api/v1/companies/ativa/settings'
  const put = (body: unknown) => panel.PUT(new NextRequest('http://localhost/api/settings', { method: 'PUT', body: JSON.stringify(body) }))
  const patch = (body: unknown) => v1.PATCH(new NextRequest(apiURL, { method: 'PATCH', body: JSON.stringify(body) }), params)
  const brevoKey = 'brevo-ficticia-6789'
  const recipients = Array.from({ length: 5 }, (_, i) => `aviso${i}@exemplo.invalid`)
  const expected = recipients.join(', ')
  const saved = await put({ notificationEmail: recipients.join(' ,'), brevoApiKey: brevoKey, brevoSenderName: 'SAC Fictício' })
  assert.equal(saved.status, 200)
  const putPayload = await saved.json()
  assert.equal(putPayload.notificationEmail, expected)
  assert.equal(putPayload.brevoApiKey, '****6789')
  assert.equal((await (await panel.GET()).json()).notificationEmail, expected)
  const agentView = (await (await v1.GET(new NextRequest(apiURL), params)).json()).settings
  assert.equal(agentView.notificationEmail, expected)
  assert.equal(agentView.brevoApiKey, '****6789')

  for (const invalid of ['sem-arroba', 'bom@exemplo.invalid, errado', 'bom@exemplo.invalid,', [...recipients, 'extra@exemplo.invalid'].join(','), 123, ['bom@exemplo.invalid']]) {
    assert.equal((await put({ notificationEmail: invalid })).status, 400)
    assert.equal((await patch({ notificationEmail: invalid })).status, 400)
  }
  role = 'membro'
  assert.equal((await put({ notificationEmail: 'outra@exemplo.invalid' })).status, 403)
  assert.equal((await patch({ notificationEmail: 'outra@exemplo.invalid' })).status, 403)
  role = 'admin'

  assert.equal((await patch({ brevoApiKey: '****6789' })).status, 200)
  const [beforeClear] = await harness.db.select().from(settings).where(eq(settings.companyId, 1))
  assert.equal(beforeClear.notificationEmail, expected)
  assert.equal(beforeClear.brevoApiKey, brevoKey)
  const updated = await patch({ notificationEmail: 'novo@exemplo.invalid' })
  assert.equal(updated.status, 200)
  assert.equal((await updated.json()).settings.notificationEmail, 'novo@exemplo.invalid')
  assert.equal((await put({ notificationEmail: '   ' })).status, 200)
  const [afterClear] = await harness.db.select().from(settings).where(eq(settings.companyId, 1))
  assert.equal(afterClear.notificationEmail, null)
  assert.equal(afterClear.brevoSenderName, 'SAC Fictício')
  assert.equal(afterClear.brevoApiKey, brevoKey)
  assert.equal(afterClear.metaLeadsPageAccessToken, TOKEN)
})
