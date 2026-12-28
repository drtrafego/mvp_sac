import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest, NextResponse } from 'next/server'
import { and, eq, type SQLWrapper } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { brazilianMobilePhoneAlternatives } from '../src/lib/whatsapp/sheet-lead-phone'
import { createSacTestDatabase } from './sac-test-pglite'

const COMPANY_1 = 77
const COMPANY_2 = 88
const META_SECRET_1 = 'segredo-meta-empresa-1'
const META_SECRET_2 = 'segredo-meta-empresa-2'
const META_PHONE_ID_1 = 'meta-phone-emp-1'
const META_PHONE_ID_2 = 'meta-phone-emp-2'
const UAZAPI_TOKEN_1 = 'uazapi-token-emp-1'
const SHEET_ID_1 = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'

let fixture: Awaited<ReturnType<typeof createSacTestDatabase>>
type TestTransaction = { execute: (query: SQLWrapper) => Promise<unknown> }
let scheduledReplies = 0
let eventSeq = 0
let mockSheetRows: string[][] = []
let failNextRecoveryLeadsSelect: Error | null = null
const mockSheetTitle = 'Planilha Teste'
const mockSheetTabs = ['Leads']

const dbProxy = new Proxy<Record<string, unknown>>(
  {},
  {
    get(_target, prop) {
      const activeDb = fixture.db as unknown as Record<string, unknown>
      if (prop === 'batch') {
        const transactionalDb = activeDb as unknown as { transaction: <T>(run: (tx: TestTransaction) => Promise<T>) => Promise<T> }
        return (queries: SQLWrapper[]) => transactionalDb.transaction(async tx => {
          const results = []
          for (const query of queries) results.push(await tx.execute(query.getSQL()))
          return results
        })
      }
      if (prop === 'select') {
        const selectFn = activeDb.select as (...args: unknown[]) => { from: (table: unknown) => unknown }
        return (...args: unknown[]) => {
          const builder = selectFn.apply(activeDb, args)
          return new Proxy(builder as unknown as Record<string, unknown>, {
            get(bTarget, bProp) {
              if (bProp === 'from') {
                return (table: unknown) => {
                  if (failNextRecoveryLeadsSelect && table === schema.recoveryLeads) {
                    const err = failNextRecoveryLeadsSelect
                    failNextRecoveryLeadsSelect = null
                    return { where: () => Promise.reject(err) }
                  }
                  return (bTarget.from as (t: unknown) => unknown).call(bTarget, table)
                }
              }
              const bVal = bTarget[bProp as string]
              return typeof bVal === 'function' ? (bVal as (...a: unknown[]) => unknown).bind(bTarget) : bVal
            },
          })
        }
      }
      const value = activeDb[prop as keyof typeof activeDb]
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(activeDb) : value
    },
  },
)

const previousSheetsMap = process.env.GOOGLE_SHEETS_COMPANY_MAP

function metaWebhookRequest(opts: {
  from: string
  body?: string
  id?: string
  name?: string
  company?: 1 | 2
  referral?: Record<string, unknown>
}) {
  const company = opts.company ?? 1
  const phoneNumberId = company === 1 ? META_PHONE_ID_1 : META_PHONE_ID_2
  const secret = company === 1 ? META_SECRET_1 : META_SECRET_2
  const msgId = opts.id ?? `wamid.f5c.${++eventSeq}`
  const msg: Record<string, unknown> = {
    from: opts.from,
    id: msgId,
    type: 'text',
    text: { body: opts.body ?? 'Olá, vim do formulário' },
  }
  if (opts.referral) msg.referral = opts.referral
  const payload = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      changes: [{
        value: {
          metadata: { phone_number_id: phoneNumberId },
          contacts: opts.name ? [{ profile: { name: opts.name } }] : [],
          messages: [msg],
        },
      }],
    }],
  })
  const signature = createHmac('sha256', secret).update(payload).digest('hex')
  return new NextRequest('http://localhost/api/webhooks/whatsapp', {
    method: 'POST',
    body: payload,
    headers: { 'x-hub-signature-256': `sha256=${signature}` },
  })
}

function uazapiV2Request(opts: { chatid: string; text?: string; id?: string; senderName?: string }) {
  return new NextRequest('http://localhost/api/webhooks/whatsapp', {
    method: 'POST',
    body: JSON.stringify({
      EventType: 'messages',
      token: UAZAPI_TOKEN_1,
      message: {
        chatid: opts.chatid,
        fromMe: false,
        isGroup: false,
        messageType: 'conversation',
        text: opts.text ?? 'Oi pela UazAPI v2',
        messageid: opts.id ?? `uaz.v2.${++eventSeq}`,
        senderName: opts.senderName ?? 'Contato UazAPI',
      },
    }),
  })
}

function uazapiLegacyRequest(opts: { remoteJid: string; text?: string; id?: string; pushName?: string }) {
  return new NextRequest('http://localhost/api/webhooks/whatsapp', {
    method: 'POST',
    body: JSON.stringify({
      instanceToken: UAZAPI_TOKEN_1,
      data: {
        key: { fromMe: false, remoteJid: opts.remoteJid, id: opts.id ?? `uaz.leg.${++eventSeq}` },
        pushName: opts.pushName ?? 'Contato Legado',
        messageType: 'conversation',
        message: { conversation: opts.text ?? 'Oi pela UazAPI legado' },
      },
    }),
  })
}

let POST: typeof import('../src/app/api/webhooks/whatsapp/route').POST
let syncSingleIntegration: typeof import('../src/lib/sheets-sync').syncSingleIntegration

async function syncSheetRows(rows: string[][]) {
  mockSheetRows = rows
  const [integration] = await fixture.db.select().from(schema.sheetsIntegrations)
    .where(eq(schema.sheetsIntegrations.companyId, COMPANY_1))
  assert.ok(integration, 'integração da planilha deve existir')
  const res = await syncSingleIntegration(integration)
  assert.equal(res.ok, true)
  return res
}

before(async () => {
  delete process.env.GOOGLE_SHEETS_COMPANY_MAP
  fixture = await createSacTestDatabase([
    schema.companies,
    schema.settings,
    schema.companyPauseSwitches,
    schema.recoveryLeads,
    schema.whatsappMessages,
    schema.messageJobs,
    schema.leadTags,
    schema.sacAuditEvents,
    schema.sheetsIntegrations,
    schema.syncCursors,
  ])

  mock.method(globalThis, 'fetch', async () => {
    throw new Error('Rede proibida neste teste')
  })
  mock.module('@/lib/db', { namedExports: { db: dbProxy } })
  mock.module('next/server', {
    namedExports: { NextRequest, NextResponse, after: () => { scheduledReplies++ } },
  })
  mock.module('@/lib/ai-reply', {
    namedExports: { generateAndSendAiReply: async () => { throw new Error('IA real proibida') } },
  })
  class MockGoogleSheetsError extends Error {
    constructor(message: string, readonly statusCode: number) { super(message) }
  }
  mock.module('@/lib/google-sheets', {
    namedExports: {
      SHEETS_READONLY_SCOPE: 'https://www.googleapis.com/auth/spreadsheets.readonly',
      getSheetsServiceAccountEmail: () => 'teste@local.invalid',
      isGoogleSheetsConfigured: () => true,
      extractSpreadsheetId: (raw: string) => raw.trim(),
      GoogleSheetsError: MockGoogleSheetsError,
      getSpreadsheetMeta: async () => ({
        title: mockSheetTitle,
        tabs: mockSheetTabs,
        grid: mockSheetTabs.map(title => ({ title, rowCount: 110, columnCount: 30 })),
      }),
      fetchSheetData: async (_spreadsheetId: string, range: string) => {
        const window = range.match(/!A(\d+):[A-Z]+(\d+)$/)
        return window ? mockSheetRows.slice(Number(window[1]) - 1, Number(window[2])) : mockSheetRows
      },
    },
  })

  await fixture.db.insert(schema.companies).values([
    { id: COMPANY_1, name: 'Empresa Planilha', slug: 'empresa-planilha' },
    { id: COMPANY_2, name: 'Empresa Sem Planilha', slug: 'empresa-sem-planilha' },
  ])
  await fixture.db.insert(schema.settings).values([
    {
      companyId: COMPANY_1,
      metaPhoneNumberId: META_PHONE_ID_1,
      metaAppSecret: META_SECRET_1,
      uazapiInstanceToken: UAZAPI_TOKEN_1,
    },
    {
      companyId: COMPANY_2,
      metaPhoneNumberId: META_PHONE_ID_2,
      metaAppSecret: META_SECRET_2,
    },
  ])
  await fixture.db.insert(schema.sheetsIntegrations).values({
    companyId: COMPANY_1,
    spreadsheetId: SHEET_ID_1,
    sheetName: 'Leads',
  })

  ;({ POST } = await import('../src/app/api/webhooks/whatsapp/route'))
  ;({ syncSingleIntegration } = await import('../src/lib/sheets-sync'))
})

beforeEach(async () => {
  scheduledReplies = 0
  failNextRecoveryLeadsSelect = null
  await fixture.pg.exec(
    'TRUNCATE recovery_leads, whatsapp_messages, message_jobs, lead_tags, sac_audit_events, sync_cursors, company_pause_switches RESTART IDENTITY',
  )
})

after(async () => {
  if (previousSheetsMap === undefined) delete process.env.GOOGLE_SHEETS_COMPANY_MAP
  else process.env.GOOGLE_SHEETS_COMPANY_MAP = previousSheetsMap
  await fixture.close()
})

describe('brazilianMobilePhoneAlternatives (helper puro)', () => {
  test('gera exclusivamente o par 12 ↔ 13 dígitos com DDI 55 para celulares brasileiros válidos (inclusive DDD 55 e 65)', () => {
    assert.deepEqual(brazilianMobilePhoneAlternatives('5511991234567'), ['551191234567'])
    assert.deepEqual(brazilianMobilePhoneAlternatives('551191234567'), ['5511991234567'])
    assert.deepEqual(brazilianMobilePhoneAlternatives('5555998002101'), ['555598002101'])
    assert.deepEqual(brazilianMobilePhoneAlternatives('555598002101'), ['5555998002101'])
    assert.deepEqual(brazilianMobilePhoneAlternatives('5565981234567'), ['556581234567'])
    assert.deepEqual(brazilianMobilePhoneAlternatives('556581234567'), ['5565981234567'])
    assert.deepEqual(brazilianMobilePhoneAlternatives('5565961234567'), ['556561234567'])
    assert.deepEqual(brazilianMobilePhoneAlternatives('556561234567'), ['5565961234567'])
  })

  test('rejeita Singapura (65 + 8 dígitos), números nacionais sem DDI 55, fixos, DDDs inválidos, internacionais e não numéricos', () => {
    for (const rejected of [
      // Singapura (DDI 65 + 8 dígitos — colidia com DDD 65 na v1)
      '6561234567',
      '6581234567',
      '6591234567',
      // Nacionais sem DDI 55 (10 e 11 dígitos, inclusive DDD 55)
      '11991234567',
      '1191234567',
      '55998002101',
      '5598002101',
      '2198002102',
      '65981234567',
      // Fixos brasileiros e nono dígito inválido
      '551132345678',
      '5511932345678',
      '5511891234567',
      '1132345678',
      '5532342109',
      '555532342109',
      '556532345678',
      // DDDs brasileiros inválidos
      '5500000000001',
      '5500999990001',
      '5510991234567',
      '5520991234567',
      '00999990001',
      // Outros internacionais
      '351912345678',
      '12025551234',
      '447911123456',
      '5491155551234',
      // Identificadores não numéricos / formatados
      'email:lead@exemplo.invalid',
      'ig_1234567890',
      '+5511991234567',
      '',
    ]) {
      assert.deepEqual(brazilianMobilePhoneAlternatives(rejected), [], `deveria rejeitar "${rejected}"`)
    }
  })
})

describe('Deduplicação planilha → WhatsApp (Opção B — recorte estreito 12 ↔ 13 com DDI 55)', () => {
  test('planilha 13 dígitos → Meta 12 dígitos: 1 único lead, mensagem vinculada, form_data preservado e parsed.phone intocado', async () => {
    await syncSheetRows([
      ['id', 'nome', 'telefone', 'cargo', 'Qual seu faturamento?'],
      ['l:9001', 'Maria Planilha', '+55 (11) 99123-4567', 'Diretora', 'Acima de 50k'],
    ])
    const [imported] = await fixture.db.select().from(schema.recoveryLeads)
    assert.equal(imported.phone, '5511991234567')
    assert.equal(imported.platform, 'import_planilha')

    const response = await POST(metaWebhookRequest({
      from: '551191234567',
      body: 'Oi, preenchi o formulário',
      name: 'Maria WA',
    }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })

    const leads = await fixture.db.select().from(schema.recoveryLeads).orderBy(schema.recoveryLeads.id)
    assert.equal(leads.length, 1, 'não pode duplicar lead importado quando Meta chega em 12 dígitos')
    assert.equal(leads[0].id, imported.id)
    assert.equal(leads[0].phone, '5511991234567', 'telefone da planilha permanece')
    assert.equal(leads[0].platform, 'import_planilha')
    assert.equal(leads[0].name, 'Maria Planilha', 'nome da planilha preservado')
    assert.equal(leads[0].jobTitle, 'Diretora')
    assert.equal(leads[0].status, 'in_conversation')
    assert.equal(leads[0].formData?.['Qual seu faturamento?'], 'Acima de 50k')
    assert.ok(leads[0].firstContactAt instanceof Date, 'first_contact_at marcado')

    const messages = await fixture.db.select().from(schema.whatsappMessages)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].leadId, imported.id, 'mensagem vinculada ao lead da planilha')
    assert.equal(messages[0].phone, '551191234567', 'phone da mensagem preserva grafia recebida')
    assert.equal(scheduledReplies, 1)
  })

  test('planilha 13 dígitos → Meta 13 dígitos: caminho feliz igual à base', async () => {
    await syncSheetRows([
      ['nome', 'telefone', 'Interesse'],
      ['João 13', '+55 (11) 99123-4568', 'Consultoria'],
    ])
    const [imported] = await fixture.db.select().from(schema.recoveryLeads)

    const response = await POST(metaWebhookRequest({ from: '5511991234568', body: 'Tudo bem?' }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })

    const leads = await fixture.db.select().from(schema.recoveryLeads)
    assert.equal(leads.length, 1)
    assert.equal(leads[0].id, imported.id)
    assert.equal(leads[0].formData?.Interesse, 'Consultoria')

    const messages = await fixture.db.select().from(schema.whatsappMessages)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].leadId, imported.id)
    assert.equal(messages[0].phone, '5511991234568')
  })

  test('planilha ↔ UazAPI (v2 e legado) com DDI 55 em 12 e 13 dígitos reconcilia sem duplicar', async () => {
    await syncSheetRows([
      ['nome', 'telefone', 'Origem'],
      ['Uaz 13 Planilha', '+55 (11) 99123-4569', 'Form A'],
    ])
    const [imported13] = await fixture.db.select().from(schema.recoveryLeads)
    const [imported12] = await fixture.db.insert(schema.recoveryLeads).values({
      companyId: COMPANY_1,
      phone: '555598002101',
      name: 'Planilha 12 DDD 55',
      platform: 'import_planilha',
      channel: 'whatsapp',
      eventType: 'lead_form_submitted',
      status: 'pending',
    }).returning()

    const res1 = await POST(uazapiV2Request({ chatid: '551191234569@s.whatsapp.net', text: 'Msg UazAPI v2 12' }))
    const res2 = await POST(uazapiLegacyRequest({ remoteJid: '555598002101@s.whatsapp.net', text: 'Msg UazAPI legado DDD 55' }))
    const res3 = await POST(metaWebhookRequest({ from: '5555998002101', body: 'Msg Meta 13 sobre planilha 12' }))
    assert.equal(res1.status, 200)
    assert.equal(res2.status, 200)
    assert.equal(res3.status, 200)

    const leadsAfter = await fixture.db.select().from(schema.recoveryLeads).orderBy(schema.recoveryLeads.id)
    assert.equal(leadsAfter.length, 2, 'par 12 ↔ 13 com DDI 55 não pode duplicar')

    const messages = await fixture.db.select().from(schema.whatsappMessages).orderBy(schema.whatsappMessages.id)
    assert.equal(messages.length, 3)
    assert.equal(messages[0].leadId, imported13.id)
    assert.equal(messages[1].leadId, imported12.id)
    assert.equal(messages[2].leadId, imported12.id)
    assert.equal(messages[2].phone, '5555998002101')
  })

  test('Singapura (DDI 65 + 8 dígitos) NÃO casa com lead brasileiro DDD 65: 2 leads separados e possível opt-out/opt-out preservam paridade com a base', async () => {
    const consentAt = new Date('2026-03-01T00:00:00Z')
    await syncSheetRows([
      ['nome', 'telefone', 'Observacao'],
      ['Lead Cuiabá Fixo-like', '+55 (65) 96123-4567', 'DDD 65 Brasil A'],
      ['Lead Cuiabá Celular', '+55 (65) 98123-4567', 'DDD 65 Brasil B'],
      ['Lead Cuiabá OptOut', '+55 (65) 99123-4567', 'DDD 65 Brasil C'],
    ])
    const [brLeadA, brLeadB, brLeadC] = await fixture.db.select().from(schema.recoveryLeads).orderBy(schema.recoveryLeads.id)
    assert.equal(brLeadA.phone, '5565961234567')
    assert.equal(brLeadB.phone, '5565981234567')
    assert.equal(brLeadC.phone, '5565991234567')

    await fixture.db.update(schema.recoveryLeads)
      .set({ whatsappConsentStatus: 'opted_in', whatsappConsentAt: consentAt, botPaused: false, botControlVersion: 3 })
      .where(eq(schema.recoveryLeads.companyId, COMPANY_1))

    const now = new Date()
    for (const lead of [brLeadA, brLeadB, brLeadC]) {
      await fixture.db.insert(schema.messageJobs).values([
        { leadId: lead.id, status: 'pending', scheduledFor: now, messageOrder: 1 },
        { leadId: lead.id, status: 'processing', scheduledFor: now, processingStartedAt: now, messageOrder: 2 },
        { leadId: lead.id, status: 'sent', scheduledFor: now, messageOrder: 3 },
      ])
    }

    // 1. Mensagem Meta de Singapura (65 + 8 dígitos começando em 6 — parece DDD 65 + fixo)
    const sgMsg = await POST(metaWebhookRequest({ from: '6561234567', body: 'Hello from Singapore' }))
    assert.equal(sgMsg.status, 200)
    assert.deepEqual(await sgMsg.json(), { ok: true })

    // 2. Possível opt-out vindo de Singapura (6561234567 e 6581234567)
    const sgReviewA = await POST(metaWebhookRequest({
      from: '6561234567',
      body: 'por favor não quero mais receber mensagens de vocês',
    }))
    assert.equal(sgReviewA.status, 200)
    assert.deepEqual(await sgReviewA.json(), { ok: true, optOutReview: true })

    const sgReviewB = await POST(metaWebhookRequest({
      from: '6581234567',
      body: 'por favor não quero mais receber mensagens de vocês',
    }))
    assert.equal(sgReviewB.status, 200)
    assert.deepEqual(await sgReviewB.json(), { ok: true, optOutReview: true })

    // 3. Opt-out confirmado ("PARAR") vindo de Singapura (6591234567):
    // cria lead separado, não vincula mensagem nem cancela jobs do lead brasileiro via phoneForms da rota
    // (nota: applyOptOutForLead na base já usa getAutomationPhoneVariants para 10 dígitos, fora deste recorte).
    const sgOptOut = await POST(metaWebhookRequest({ from: '6591234567', body: 'PARAR' }))
    assert.equal(sgOptOut.status, 200)
    assert.deepEqual(await sgOptOut.json(), { ok: true, optedOut: true })

    const allLeads = await fixture.db.select().from(schema.recoveryLeads).orderBy(schema.recoveryLeads.id)
    assert.equal(allLeads.length, 6, 'Singapura e Brasil devem ficar em leads separados (3 BR + 3 SG)')

    const sgLeadA = allLeads.find(l => l.phone === '6561234567')
    const sgLeadB = allLeads.find(l => l.phone === '6581234567')
    const sgLeadC = allLeads.find(l => l.phone === '6591234567')
    assert.ok(sgLeadA, 'lead de Singapura 6561234567 deve existir separado')
    assert.ok(sgLeadB, 'lead de Singapura 6581234567 deve existir separado')
    assert.ok(sgLeadC, 'lead de Singapura 6591234567 deve existir separado')
    assert.equal(sgLeadA.botPaused, true)
    assert.equal(sgLeadA.botPausedBy, 'revisao_possivel_optout')
    assert.equal(sgLeadB.botPaused, true)
    assert.equal(sgLeadB.botPausedBy, 'revisao_possivel_optout')
    assert.equal(sgLeadC.whatsappConsentStatus, 'opted_out')
    assert.equal(sgLeadC.botPaused, true)
    assert.equal(sgLeadC.botPausedBy, 'optout_whatsapp')

    // Os leads brasileiros de DDD 65 (A e B) não podem ter sido tocados por mensagem nem possível opt-out de Singapura
    for (const brId of [brLeadA.id, brLeadB.id]) {
      const br = allLeads.find(l => l.id === brId)!
      assert.equal(br.status, 'pending', `lead brasileiro ${br.phone} não pode mudar de status`)
      assert.equal(br.botPaused, false, `lead brasileiro ${br.phone} não pode ser pausado por Singapura`)
      assert.equal(br.botPausedBy, null)
      assert.equal(br.botControlVersion, 3)
      assert.equal(br.whatsappConsentStatus, 'opted_in')
      assert.equal(br.whatsappConsentAt?.toISOString(), consentAt.toISOString())

      const jobs = await fixture.db.select().from(schema.messageJobs)
        .where(eq(schema.messageJobs.leadId, brId))
        .orderBy(schema.messageJobs.messageOrder)
      assert.deepEqual(jobs.map(j => j.status), ['pending', 'processing', 'sent'])

      const tags = await fixture.db.select().from(schema.leadTags).where(eq(schema.leadTags.leadId, brId))
      assert.equal(tags.length, 0, `lead brasileiro ${br.phone} não pode receber tag de opt-out`)

      const msgs = await fixture.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.leadId, brId))
      assert.equal(msgs.length, 0, `nenhuma mensagem de Singapura pode ir para o lead brasileiro ${br.phone}`)
    }

    // No PARAR de Singapura (6591234567), o lead brasileiro C permanece separado, em pending, sem mensagens e sem cancelamento de jobs pela rota
    const brC = allLeads.find(l => l.id === brLeadC.id)!
    assert.equal(brC.status, 'pending')
    const brCMsgs = await fixture.db.select().from(schema.whatsappMessages).where(eq(schema.whatsappMessages.leadId, brLeadC.id))
    assert.equal(brCMsgs.length, 0)
    const brCJobs = await fixture.db.select().from(schema.messageJobs)
      .where(eq(schema.messageJobs.leadId, brLeadC.id))
      .orderBy(schema.messageJobs.messageOrder)
    assert.deepEqual(brCJobs.map(j => j.status), ['pending', 'processing', 'sent'])

    // Opt-out de número internacional não-10-dígitos (ex.: Portugal 351912345678) também não toca leads brasileiros
    const ptOptOut = await POST(metaWebhookRequest({ from: '351912345678', body: 'PARAR' }))
    assert.equal(ptOptOut.status, 200)
    assert.deepEqual(await ptOptOut.json(), { ok: true, optedOut: true })
    const brAAfterPt = (await fixture.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, brLeadA.id)))[0]
    assert.equal(brAAfterPt.botPaused, false)
    assert.equal(brAAfterPt.whatsappConsentStatus, 'opted_in')
  })

  test('sem exceção para platform sac (mesmo com evento sheets_integration) e rejeita import_planilha fora do canal whatsapp', async () => {
    const [sacLead] = await fixture.db.insert(schema.recoveryLeads).values({
      companyId: COMPANY_1,
      phone: '5511998003333',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'atendimento',
      status: 'pending',
    }).returning()
    await fixture.db.insert(schema.sacAuditEvents).values({
      companyId: COMPANY_1,
      leadId: sacLead.id,
      type: 'lead_form_submitted',
      actorType: 'system',
      actorId: 'sheets_sync',
      actorName: 'Planilha',
      referenceType: 'sheets_integration',
      referenceId: '1',
      payload: {},
    })

    const resSac = await POST(metaWebhookRequest({ from: '551198003333', body: 'Variante sobre SAC' }))
    assert.equal(resSac.status, 200)
    const sacLeads = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.phone, '551198003333'))
    assert.equal(sacLeads.length, 1, 'platform sac nunca deve ser reconciliada por variante')

    // import_planilha em outro canal (instagram) também não reconcilia
    await fixture.db.insert(schema.recoveryLeads).values({
      companyId: COMPANY_1,
      phone: '5511998004444',
      platform: 'import_planilha',
      channel: 'instagram',
      eventType: 'lead_form_submitted',
      status: 'pending',
    })
    const resIg = await POST(metaWebhookRequest({ from: '551198004444', body: 'Canal diferente' }))
    assert.equal(resIg.status, 200)
    const literalIg = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.phone, '551198004444'))
    assert.equal(literalIg.length, 1, 'import_planilha com channel != whatsapp não reconcilia')
  })

  test('lead de mineração (platform NULL, api_outbound) reconcilia resposta automática sem o 9º dígito, mas fica conservador quando dois candidatos exatos empatam', async () => {
    // Caso real 26/12/2026 (Thauan Maia de Moraes): resposta automática de um número
    // sem o 9º dígito deve casar com o lead de disparo de mineração (platform NULL,
    // event_type api_outbound), não virar um lead/conversa nova e desvinculada.
    await fixture.db.insert(schema.recoveryLeads).values({
      companyId: COMPANY_1,
      phone: '5511998005555',
      platform: null,
      channel: 'whatsapp',
      eventType: 'api_outbound',
      status: 'pending',
    })

    const resReply = await POST(metaWebhookRequest({ from: '551198005555', body: 'Resposta automática: fora do escritório' }))
    assert.equal(resReply.status, 200)

    const literalLeads = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.phone, '551198005555'))
    assert.equal(literalLeads.length, 0, 'não deve nascer lead novo com a grafia literal (sem o 9) quando reconcilia com o de mineração')

    const sacLeadFromReply = await fixture.db.select().from(schema.recoveryLeads)
      .where(and(eq(schema.recoveryLeads.phone, '5511998005555'), eq(schema.recoveryLeads.platform, 'sac')))
    assert.equal(sacLeadFromReply.length, 1, 'a conversa nova deve nascer na grafia do lead de mineração (com o 9), não na grafia literal do inbound')

    const msgs = await fixture.db.select().from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.leadId, sacLeadFromReply[0].id))
    const matched = msgs.find(m => m.content === 'Resposta automática: fora do escritório')
    assert.ok(matched, 'mensagem deve ficar vinculada à conversa reconciliada com o lead de mineração')

    // Ambiguidade (risco apontado na revisão): dois leads já cadastrados com o MESMO
    // telefone exato (duplicidade de dado pré-existente), um de mineração e outro
    // elegível para merge. Reconciliar automaticamente aqui poderia juntar duas
    // pessoas diferentes por engano — o comportamento certo é NÃO mesclar.
    const DUP_PHONE = '5511998006666'
    await fixture.db.insert(schema.recoveryLeads).values([
      { companyId: COMPANY_1, phone: DUP_PHONE, platform: null, channel: 'whatsapp', eventType: 'api_outbound', status: 'pending' },
      { companyId: COMPANY_1, phone: DUP_PHONE, platform: 'import_planilha', channel: 'whatsapp', eventType: 'lead_form_submitted', status: 'pending' },
    ])

    const resAmbiguous = await POST(metaWebhookRequest({ from: '551198006666', body: 'Mensagem com telefone ambíguo' }))
    assert.equal(resAmbiguous.status, 200)
    const sacLeadAmbiguous = await fixture.db.select().from(schema.recoveryLeads)
      .where(and(eq(schema.recoveryLeads.companyId, COMPANY_1), eq(schema.recoveryLeads.platform, 'sac'), eq(schema.recoveryLeads.phone, '551198006666')))
    assert.equal(sacLeadAmbiguous.length, 1, 'com dois candidatos exatos empatando, deve criar conversa separada na grafia literal do inbound (sem mesclar com nenhum dos dois)')
    const mergedIntoDup = await fixture.db.select().from(schema.recoveryLeads)
      .where(and(eq(schema.recoveryLeads.companyId, COMPANY_1), eq(schema.recoveryLeads.phone, DUP_PHONE), eq(schema.recoveryLeads.platform, 'sac')))
    assert.equal(mergedIntoDup.length, 0, 'não deve ter mesclado a mensagem ambígua em nenhum dos dois leads candidatos')
  })

  test('lead de mineração (platform sac, api_outbound) reconcilia resposta automática sem o 9º dígito', async () => {
    // Achado do qa (28/12/2026): desde que messages/route.ts passou a gravar
    // platform 'sac' (fix do incidente "respostas em chats diferentes"), todo
    // lead de abordagem NOVO nasce com platform 'sac', não mais NULL — a
    // reconciliação de variante de dígito (webhooks/whatsapp/route.ts) tem que
    // continuar funcionando pra esse caso, senão a mesma classe de duplicata
    // volta pelo caminho do nono dígito.
    await fixture.db.insert(schema.recoveryLeads).values({
      companyId: COMPANY_1,
      phone: '5511998007777',
      platform: 'sac',
      channel: 'whatsapp',
      eventType: 'api_outbound',
      status: 'pending',
    })

    const resReply = await POST(metaWebhookRequest({ from: '551198007777', body: 'Resposta automática: fora do escritório' }))
    assert.equal(resReply.status, 200)

    const literalLeads = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.phone, '551198007777'))
    assert.equal(literalLeads.length, 0, 'não deve nascer lead novo com a grafia literal (sem o 9) quando reconcilia com o de abordagem (platform sac)')

    const sacLeadFromReply = await fixture.db.select().from(schema.recoveryLeads)
      .where(and(eq(schema.recoveryLeads.phone, '5511998007777'), eq(schema.recoveryLeads.platform, 'sac')))
    assert.equal(sacLeadFromReply.length, 1, 'a conversa nova deve nascer na grafia do lead de abordagem (com o 9), não na grafia literal do inbound')
  })

  test('empresa sem planilha cria lead com a grafia da mensagem (sem 9 extra) e não reconcilia SAC sem planilha', async () => {
    const res12 = await POST(metaWebhookRequest({ company: 2, from: '551198765432', body: 'Oi sem planilha 12' }))
    assert.equal(res12.status, 200)

    const leads1 = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.companyId, COMPANY_2))
    assert.equal(leads1.length, 1)
    assert.equal(leads1[0].phone, '551198765432', 'não pode inserir nono dígito em lead novo')
    assert.equal(leads1[0].platform, 'sac')

    const msgs1 = await fixture.db.select().from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.companyId, COMPANY_2))
    assert.equal(msgs1[0].phone, '551198765432')

    const res13 = await POST(metaWebhookRequest({ company: 2, from: '5511998765432', body: 'Oi sem planilha 13' }))
    assert.equal(res13.status, 200)
    const leads2 = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.companyId, COMPANY_2))
      .orderBy(schema.recoveryLeads.id)
    assert.equal(leads2.length, 2, 'nada muda para empresa sem planilha')
    assert.deepEqual(leads2.map(l => l.phone), ['551198765432', '5511998765432'])
  })

  test('segunda empresa com o mesmo número NÃO toca o lead da primeira', async () => {
    await syncSheetRows([
      ['nome', 'telefone', 'Observacao'],
      ['Lead Empresa 1', '+55 (11) 99123-4567', 'Somente empresa 1'],
    ])
    const [leadEmp1] = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.companyId, COMPANY_1))

    const res = await POST(metaWebhookRequest({ company: 2, from: '551191234567', body: 'Mensagem empresa 2' }))
    assert.equal(res.status, 200)

    const leadsEmp1 = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.companyId, COMPANY_1))
    const leadsEmp2 = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.companyId, COMPANY_2))
    assert.equal(leadsEmp1.length, 1)
    assert.equal(leadsEmp1[0].status, 'pending', 'lead da empresa 1 não foi tocado')
    assert.equal(leadsEmp2.length, 1)
    assert.notEqual(leadsEmp2[0].id, leadEmp1.id)
    assert.equal(leadsEmp2[0].phone, '551191234567')
  })

  test('precedência e limites: exato sempre vence, checkout/fixo/nacional sem DDI fora', async () => {
    // 1. Exato sempre vence: existe SAC exato 12 dígitos + import_planilha 13 dígitos
    const [exactSac, imported13] = await fixture.db.insert(schema.recoveryLeads).values([
      { companyId: COMPANY_1, phone: '551191112222', platform: 'sac', channel: 'whatsapp', eventType: 'atendimento', status: 'pending' },
      { companyId: COMPANY_1, phone: '5511991112222', platform: 'import_planilha', channel: 'whatsapp', eventType: 'lead_form_submitted', status: 'pending' },
    ]).returning()

    await POST(metaWebhookRequest({ from: '551191112222', body: 'Match exato' }))
    const msgsExact = await fixture.db.select().from(schema.whatsappMessages)
    assert.equal(msgsExact[0].leadId, exactSac.id, 'telefone exato sempre vence')
    const [importedCheck] = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.id, imported13.id))
    assert.equal(importedCheck.status, 'pending')

    // 2. Checkout (hotmart), fixo e número nacional sem DDI nunca entram como alternativa
    await fixture.db.insert(schema.recoveryLeads).values([
      { companyId: COMPANY_1, phone: '5511993334444', platform: 'hotmart', channel: 'whatsapp', eventType: 'abandoned_cart', status: 'pending' },
      { companyId: COMPANY_1, phone: '551132345678', platform: 'import_planilha', channel: 'whatsapp', eventType: 'lead_form_submitted', status: 'pending' },
      { companyId: COMPANY_1, phone: '5511992223333', platform: 'import_planilha', channel: 'whatsapp', eventType: 'lead_form_submitted', status: 'pending' },
    ])
    await POST(metaWebhookRequest({ from: '551193334444', body: 'Checkout não é planilha' }))
    await POST(metaWebhookRequest({ from: '5511932345678', body: 'Fixo não reconcilia' }))
    await POST(metaWebhookRequest({ from: '11992223333', body: 'Nacional sem DDI não reconcilia' }))

    const createdCheckoutLiteral = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.phone, '551193334444'))
    const createdFixedLiteral = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.phone, '5511932345678'))
    const createdNationalLiteral = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.phone, '11992223333'))
    assert.equal(createdCheckoutLiteral.length, 1)
    assert.equal(createdFixedLiteral.length, 1)
    assert.equal(createdNationalLiteral.length, 1)
  })

  test('reentrega do mesmo wamid após match por variante não duplica mensagem nem reagenda IA', async () => {
    await syncSheetRows([
      ['nome', 'telefone', 'Plano'],
      ['Reentrega Planilha', '+55 (11) 99444-5555', 'Pro'],
    ])
    const [imported] = await fixture.db.select().from(schema.recoveryLeads)

    const wamid = 'wamid.reentrega.variante.1'
    const first = await POST(metaWebhookRequest({ from: '551194445555', id: wamid, body: 'Oi' }))
    assert.deepEqual(await first.json(), { ok: true })
    assert.equal(scheduledReplies, 1)

    const second = await POST(metaWebhookRequest({ from: '551194445555', id: wamid, body: 'Oi' }))
    assert.deepEqual(await second.json(), { ok: true, duplicate: true })
    assert.equal(scheduledReplies, 1)

    const leads = await fixture.db.select().from(schema.recoveryLeads)
    const msgs = await fixture.db.select().from(schema.whatsappMessages)
    assert.equal(leads.length, 1)
    assert.equal(leads[0].id, imported.id)
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].leadId, imported.id)
  })

  test('duas mensagens concorrentes em grafias 12 e 13 dígitos sobre lead importado = 1 único lead', async () => {
    await syncSheetRows([
      ['nome', 'telefone', 'Campanha'],
      ['Concorrente Planilha', '+55 (11) 99555-6666', 'Lead Ads'],
    ])
    const [imported] = await fixture.db.select().from(schema.recoveryLeads)

    const [resA, resB] = await Promise.all([
      POST(metaWebhookRequest({ from: '551195556666', id: 'wamid.conc.12', body: 'Msg 12 dígitos' })),
      POST(metaWebhookRequest({ from: '5511995556666', id: 'wamid.conc.13', body: 'Msg 13 dígitos' })),
    ])
    assert.equal(resA.status, 200)
    assert.equal(resB.status, 200)

    const leads = await fixture.db.select().from(schema.recoveryLeads)
    assert.equal(leads.length, 1, 'duas mensagens concorrentes em 12 e 13 dígitos devem manter 1 único lead')
    assert.equal(leads[0].id, imported.id)

    const msgs = await fixture.db.select().from(schema.whatsappMessages)
    assert.equal(msgs.length, 2)
    assert.ok(msgs.every(m => m.leadId === imported.id))
  })

  test('opt-out ("PARAR") com lead legado DDD 55 (12 dígitos) + lead importado (13 dígitos) marca consentimento de ambos, tag e cancela jobs sem vazar entre empresas', async () => {
    const [legacyDdd55, importedDdd55, otherEmpLegacy, otherEmpImported] = await fixture.db.insert(schema.recoveryLeads).values([
      {
        companyId: COMPANY_1, phone: '555598001234', platform: 'hotmart', channel: 'whatsapp',
        eventType: 'abandoned_cart', status: 'pending', botPaused: false, botControlVersion: 2,
        whatsappConsentStatus: 'unknown', email: null,
      },
      {
        companyId: COMPANY_1, phone: '5555998001234', platform: 'import_planilha', channel: 'whatsapp',
        eventType: 'lead_form_submitted', status: 'pending', botPaused: false, botControlVersion: 2,
        whatsappConsentStatus: 'unknown', email: null,
      },
      {
        companyId: COMPANY_2, phone: '555598001234', platform: 'hotmart', channel: 'whatsapp',
        eventType: 'abandoned_cart', status: 'pending', botPaused: false, botControlVersion: 2,
        whatsappConsentStatus: 'unknown', email: null,
      },
      {
        companyId: COMPANY_2, phone: '5555998001234', platform: 'import_planilha', channel: 'whatsapp',
        eventType: 'lead_form_submitted', status: 'pending', botPaused: false, botControlVersion: 2,
        whatsappConsentStatus: 'unknown', email: null,
      },
    ]).returning()

    const now = new Date()
    for (const lead of [legacyDdd55, importedDdd55, otherEmpLegacy, otherEmpImported]) {
      await fixture.db.insert(schema.messageJobs).values([
        { leadId: lead.id, status: 'pending', scheduledFor: now, messageOrder: 1 },
        { leadId: lead.id, status: 'processing', scheduledFor: now, processingStartedAt: now, messageOrder: 2 },
        { leadId: lead.id, status: 'sent', scheduledFor: now, messageOrder: 3 },
      ])
    }

    const res = await POST(metaWebhookRequest({ from: '555598001234', body: 'PARAR' }))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, optedOut: true })
    assert.equal(scheduledReplies, 0)

    const allLeads = await fixture.db.select().from(schema.recoveryLeads).orderBy(schema.recoveryLeads.id)
    assert.equal(allLeads.length, 4, 'não pode criar 3º lead na empresa 1')

    for (const id of [legacyDdd55.id, importedDdd55.id]) {
      const lead = allLeads.find(l => l.id === id)!
      assert.equal(lead.whatsappConsentStatus, 'opted_out', `lead ${id} (${lead.phone}) deve ficar opted_out`)
      assert.equal(lead.botPaused, true)
      assert.equal(lead.botPausedBy, 'optout_whatsapp')
      assert.ok(lead.whatsappConsentAt instanceof Date)
      assert.ok((lead.botControlVersion ?? 0) > 2)

      const jobs = await fixture.db.select().from(schema.messageJobs)
        .where(eq(schema.messageJobs.leadId, id))
        .orderBy(schema.messageJobs.messageOrder)
      assert.deepEqual(jobs.map(j => j.status), ['cancelled', 'cancelled', 'sent'])
      assert.equal(jobs[1].processingStartedAt, null)

      const tags = await fixture.db.select().from(schema.leadTags).where(eq(schema.leadTags.leadId, id))
      assert.ok(tags.some(t => t.tag === 'não receber mais'), `tag opt-out ausente no lead ${id}`)
    }

    for (const id of [otherEmpLegacy.id, otherEmpImported.id]) {
      const lead = allLeads.find(l => l.id === id)!
      assert.equal(lead.whatsappConsentStatus, 'unknown', 'outra empresa intacta')
      assert.equal(lead.botPaused, false)
      const jobs = await fixture.db.select().from(schema.messageJobs)
        .where(eq(schema.messageJobs.leadId, id))
        .orderBy(schema.messageJobs.messageOrder)
      assert.deepEqual(jobs.map(j => j.status), ['pending', 'processing', 'sent'])
    }
  })

  test('possível opt-out com lead legado DDD 55 (12 dígitos) + lead importado (13 dígitos) pausa ambos, preserva consentimento e cancela só pending', async () => {
    const consentAt = new Date('2026-02-01T00:00:00Z')
    const [legacyDdd55, importedDdd55, otherEmpLegacy] = await fixture.db.insert(schema.recoveryLeads).values([
      {
        companyId: COMPANY_1, phone: '555598005678', platform: 'hotmart', channel: 'whatsapp',
        eventType: 'abandoned_cart', status: 'pending', botPaused: false, botControlVersion: 5,
        whatsappConsentStatus: 'opted_in', whatsappConsentAt: consentAt,
      },
      {
        companyId: COMPANY_1, phone: '5555998005678', platform: 'import_planilha', channel: 'whatsapp',
        eventType: 'lead_form_submitted', status: 'pending', botPaused: false, botControlVersion: 5,
        whatsappConsentStatus: 'opted_in', whatsappConsentAt: consentAt,
      },
      {
        companyId: COMPANY_2, phone: '555598005678', platform: 'hotmart', channel: 'whatsapp',
        eventType: 'abandoned_cart', status: 'pending', botPaused: false, botControlVersion: 5,
        whatsappConsentStatus: 'opted_in', whatsappConsentAt: consentAt,
      },
    ]).returning()

    const now = new Date()
    for (const lead of [legacyDdd55, importedDdd55, otherEmpLegacy]) {
      await fixture.db.insert(schema.messageJobs).values([
        { leadId: lead.id, status: 'pending', scheduledFor: now, messageOrder: 1 },
        { leadId: lead.id, status: 'processing', scheduledFor: now, processingStartedAt: now, messageOrder: 2 },
        { leadId: lead.id, status: 'sent', scheduledFor: now, messageOrder: 3 },
      ])
    }

    const res = await POST(metaWebhookRequest({
      from: '555598005678',
      body: 'por favor não quero mais receber mensagens de vocês',
    }))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, optOutReview: true })
    assert.equal(scheduledReplies, 0)

    const allLeads = await fixture.db.select().from(schema.recoveryLeads).orderBy(schema.recoveryLeads.id)
    assert.equal(allLeads.length, 3, 'não pode duplicar lead na revisão de possível opt-out')

    for (const id of [legacyDdd55.id, importedDdd55.id]) {
      const lead = allLeads.find(l => l.id === id)!
      assert.equal(lead.whatsappConsentStatus, 'opted_in', 'revisão preserva consentimento')
      assert.equal(lead.whatsappConsentAt?.toISOString(), consentAt.toISOString())
      assert.equal(lead.botPaused, true)
      assert.equal(lead.botPausedBy, 'revisao_possivel_optout')
      assert.equal(lead.botControlVersion, 6)

      const jobs = await fixture.db.select().from(schema.messageJobs)
        .where(eq(schema.messageJobs.leadId, id))
        .orderBy(schema.messageJobs.messageOrder)
      assert.deepEqual(jobs.map(j => j.status), ['cancelled', 'processing', 'sent'])
    }

    const untouched = allLeads.find(l => l.id === otherEmpLegacy.id)!
    assert.equal(untouched.botPaused, false)
    const untouchedJobs = await fixture.db.select().from(schema.messageJobs)
      .where(eq(schema.messageJobs.leadId, otherEmpLegacy.id))
      .orderBy(schema.messageJobs.messageOrder)
    assert.deepEqual(untouchedJobs.map(j => j.status), ['pending', 'processing', 'sent'])
  })

  test('CTWA referral em variante 12 dígitos preserva atribuição da planilha no mesmo lead', async () => {
    await syncSheetRows([
      ['id', 'form_id', 'form_name', 'nome', 'telefone', 'Empresa'],
      ['l:7701', 'form-meta-1', 'Lead Form VIP', 'Ana LeadAds', '+55 (11) 99666-7777', 'Acme'],
    ])
    const [imported] = await fixture.db.select().from(schema.recoveryLeads)
    assert.equal(imported.trackingSource, 'meta_lead_ads')

    const res = await POST(metaWebhookRequest({
      from: '551196667777',
      body: 'Cliquei no anúncio depois',
      referral: {
        source_id: 'ad-999',
        source_type: 'ad',
        headline: 'Promo',
        ctwa_clid: 'clid-secreto-123',
      },
    }))
    assert.equal(res.status, 200)

    const leads = await fixture.db.select().from(schema.recoveryLeads)
    assert.equal(leads.length, 1)
    assert.equal(leads[0].id, imported.id)
    assert.equal(leads[0].trackingSource, 'meta_lead_ads', 'origem da planilha preservada')
    assert.equal(leads[0].metaFormId, 'form-meta-1')
  })

  test('erro na consulta extra é sanitizado (sem telefone/params/código longo no log) e cai no caminho literal sem derrubar o webhook', async () => {
    await syncSheetRows([
      ['nome', 'telefone', 'Observacao'],
      ['Lead Planilha Erro', '+55 (11) 99777-8888', 'Teste erro'],
    ])

    const loggedErrors: string[] = []
    const origError = console.error
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args.map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '))
    }

    try {
      const dbErr = Object.assign(
        new Error('Failed query: select ... params: 77,551197778888,5511997778888'),
        { cause: { code: '57P01' } },
      )
      failNextRecoveryLeadsSelect = dbErr
      const res = await POST(metaWebhookRequest({ from: '551197778888', body: 'Oi com erro no lookup' }))
      assert.equal(res.status, 200, 'falha na consulta extra nunca derruba o webhook')
      assert.deepEqual(await res.json(), { ok: true })

      // Também garante que código com 6+ dígitos (ex.: vazamento numérico) é descartado
      const leakyCodeErr = Object.assign(
        new Error('Failed query params: 551197778889'),
        { code: '551197778889' },
      )
      failNextRecoveryLeadsSelect = leakyCodeErr
      const res2 = await POST(metaWebhookRequest({ from: '551197778889', body: 'Oi erro código longo' }))
      assert.equal(res2.status, 200)
    } finally {
      console.error = origError
    }

    const joinedLogs = loggedErrors.join('\n')
    assert.equal(loggedErrors.length, 2, 'deve registrar diagnóstico sanitizado para cada falha')
    assert.match(loggedErrors[0], /57P01/, 'código SQLSTATE curto deve aparecer no diagnóstico')
    assert.doesNotMatch(joinedLogs, /551197778888|5511997778888|97778888|551197778889|params:/i, 'log nunca pode vazar telefone nem params')

    const literalLead = await fixture.db.select().from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.phone, '551197778888'))
    assert.equal(literalLead.length, 1, 'caiu no caminho literal de hoje')
  })

  test('lead importado já pausado mantém pausa e não agenda IA quando responde em 12 dígitos', async () => {
    await fixture.db.insert(schema.companyPauseSwitches).values({
      companyId: COMPANY_1,
      scope: 'whatsapp',
      active: true,
      pausedAt: new Date(),
      pausedBy: 'operador',
      reason: 'pausa_teste',
    })
    await syncSheetRows([
      ['nome', 'telefone', 'Observacao'],
      ['Lead Pausado', '+55 (11) 99888-9999', 'Importado pausado'],
    ])
    const [imported] = await fixture.db.select().from(schema.recoveryLeads)
    assert.equal(imported.botPaused, true)

    const res = await POST(metaWebhookRequest({ from: '551198889999', body: 'Oi estando pausado' }))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })

    const leads = await fixture.db.select().from(schema.recoveryLeads)
    assert.equal(leads.length, 1)
    assert.equal(leads[0].id, imported.id)
    assert.equal(leads[0].botPaused, true)
    assert.equal(scheduledReplies, 0, 'lead pausado na planilha não agenda IA')
  })
})
