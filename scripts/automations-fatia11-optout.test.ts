// Testes da Fatia 11 (11C): opt-out por tag em todos os canais. PGlite, sem rede.
// Rodar: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/automations-fatia11-optout.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path, { delimiter, dirname } from 'node:path'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { NextRequest } from 'next/server'
import { eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { TEST_PHONE, createAutomationEngineHarness } from './automations-engine-harness'

const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')))
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleHandle = { restore(): void }
type MockModuleFn = (specifier: string, options: { namedExports: Record<string, unknown> }) => MockModuleHandle
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
const serverOnlyMock = mockModule(localRequire.resolve('server-only'), { namedExports: {} })

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')

type OptOutTagModule = typeof import('../src/lib/opt-out-tag')
type GuardModule = typeof import('../src/lib/outbound-opt-out-guard')
type PersonGuardModule = typeof import('../src/lib/person-send-guard')
type PhoneOptOutModule = typeof import('../src/lib/phone-opt-out')
type InstagramModule = typeof import('../src/lib/instagram')
type TagsRouteModule = typeof import('../src/app/api/leads/[leadId]/tags/route')
type TagRouteModule = typeof import('../src/app/api/leads/[leadId]/tags/[tag]/route')
type JobClassModule = typeof import('../src/lib/message-job-class')

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }
const PHONE_13 = TEST_PHONE // 5511999990001
const PHONE_12 = '551199990001'
const PHONE_13_MASKED = '+55 (11) 99999-0001'
const NOW = new Date('2026-12-07T15:00:00.000Z')
const HOUR_MS = 3_600_000

describe('Fatia 11 (11C): opt-out por tag em todos os canais (F11-O1 a F11-O10)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let optOut: OptOutTagModule
  let guard: GuardModule
  let personGuard: PersonGuardModule
  let phoneOptOut: PhoneOptOutModule
  let instagram: InstagramModule
  let tagsRoute: TagsRouteModule
  let tagRoute: TagRouteModule
  let jobClass: JobClassModule
  let extraMocks: MockModuleHandle[] = []
  let txSeq = 0
  let brevoCalls = 0

  before(async () => {
    harness = await createAutomationEngineHarness({ createAutomationTables: false, mockRoutes: false })
    extraMocks = [
      mockModule('@/lib/auth', {
        namedExports: {
          requireCompany: async () => COMPANY_A,
          getCurrentUser: async () => ({ id: 1, displayName: 'Maria Silva', primaryEmail: 'maria@example.com' }),
        },
      }),
      mockModule('@/lib/central-bot-pause', { namedExports: { propagateCentralBotPause: async () => ({ skipped: true, ok: true }) } }),
      mockModule('@/lib/nao-responder', { namedExports: { notifyNaoResponder: async () => ({ ok: true }) } }),
      mockModule('@/lib/email/brevo', {
        namedExports: {
          sendBrevoEmail: async () => {
            brevoCalls += 1
            return { ok: true, data: { messageId: 'brevo-teste-1' } }
          },
        },
      }),
    ]
    optOut = await import('../src/lib/opt-out-tag')
    guard = await import('../src/lib/outbound-opt-out-guard')
    personGuard = await import('../src/lib/person-send-guard')
    phoneOptOut = await import('../src/lib/phone-opt-out')
    instagram = await import('../src/lib/instagram')
    tagsRoute = await import('../src/app/api/leads/[leadId]/tags/route')
    tagRoute = await import('../src/app/api/leads/[leadId]/tags/[tag]/route')
    jobClass = await import('../src/lib/message-job-class')
  })

  after(async () => {
    for (const handle of extraMocks.reverse()) handle.restore()
    serverOnlyMock.restore()
    assert.equal(harness.fetchMock.mock.callCount(), 0, 'nenhuma chamada externa de rede é permitida')
    await harness.close()
  })

  beforeEach(async () => {
    brevoCalls = 0
    await harness.pg.exec(`
      TRUNCATE sac_audit_events, whatsapp_messages, lead_tags, recovery_leads, settings, companies RESTART IDENTITY CASCADE
    `)
    await harness.db.insert(schema.companies).values([COMPANY_A, COMPANY_B])
    await harness.db.insert(schema.settings).values([
      { companyId: COMPANY_A.id, whatsappProvider: 'uazapi' },
      { companyId: COMPANY_B.id, whatsappProvider: 'uazapi' },
    ])
  })

  afterEach(() => {
    mock.timers.reset()
  })

  async function insertLead(overrides: Partial<typeof schema.recoveryLeads.$inferInsert> = {}) {
    txSeq += 1
    const [lead] = await harness.db
      .insert(schema.recoveryLeads)
      .values({
        companyId: COMPANY_A.id,
        platform: 'hotmart',
        eventType: 'boleto',
        phone: PHONE_13,
        name: 'Maria Silva',
        transactionId: `HP-F11-O-${txSeq}`,
        ...overrides,
      })
      .returning()
    return lead
  }

  async function leadRow(id: number) {
    const [row] = await harness.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, id))
    return row
  }

  async function tagsOf(leadId: number) {
    return harness.db.select().from(schema.leadTags).where(eq(schema.leadTags.leadId, leadId))
  }

  async function auditTypes(leadId: number) {
    const rows = await harness.db.select().from(schema.sacAuditEvents).where(eq(schema.sacAuditEvents.leadId, leadId))
    return rows.map(row => row.type)
  }

  async function insertInbound(phone: string, createdAt: Date, channel = 'whatsapp') {
    await harness.db.insert(schema.whatsappMessages).values({
      companyId: COMPANY_A.id,
      phone,
      channel,
      direction: 'inbound',
      content: 'oi',
      messageType: 'text',
      sentBy: 'user',
      createdAt,
    })
  }

  test('F11-O1: tag canônica, alias antigo, variantes de telefone e motivos de pausa', () => {
    assert.equal(optOut.OPT_OUT_TAG_LABEL, 'Não receber mais')
    assert.equal(optOut.OPT_OUT_TAG, 'não receber mais')
    assert.equal(optOut.isOptOutTag('Não receber mais'), true)
    assert.equal(optOut.isOptOutTag('  NÃO RECEBER MAIS  '), true)
    assert.equal(optOut.isOptOutTag('naoenviar'), true, 'a tag antiga do PARAR continua valendo')
    assert.equal(optOut.isOptOutTag('pessoa'), false)
    for (const variante of ['nao receber mais', 'Nao Receber Mais', 'não  receber mais', 'não receber mais.', ' NÃO RECEBER MAIS! ', 'NAOENVIAR']) {
      assert.equal(optOut.isOptOutTag(variante), true, `"${variante}" é a mesma tag: opt-out nunca some por causa de grafia`)
    }
    assert.equal(optOut.isOptOutTag('não receber'), false)
    assert.equal(optOut.isOptOutTag('receber mais'), false)

    const variantes = optOut.phoneIdentityVariants(PHONE_13_MASKED)
    assert.ok(variantes.includes(PHONE_13))
    assert.ok(variantes.includes(PHONE_12))
    assert.deepEqual(optOut.phoneIdentityVariants('ig_17841400000000001'), [])
    assert.deepEqual(optOut.phoneIdentityVariants('email:maria@example.com'), [])
    assert.deepEqual(optOut.phoneIdentityVariants(''), [])

    for (const reason of Object.values(optOut.OPT_OUT_PAUSE_REASON_BY_SOURCE)) {
      assert.ok(jobClass.OPT_OUT_PAUSE_REASONS.has(reason), `${reason} precisa bloquear envio`)
    }
    assert.equal(optOut.isReleasableOptOutReason('optout_email'), true)
    assert.equal(optOut.isReleasableOptOutReason('revisao_possivel_optout'), false, 'revisão humana não é solta pelo voltar a receber')
    assert.equal(optOut.isReleasableOptOutReason('tag:pessoa'), false)
  })

  test('F11-O2: registrar opt-out grava consentimento, pausa, tag e auditoria; rodar de novo não duplica', async () => {
    const lead = await insertLead()
    const primeira = await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: lead.id, source: 'manual', actor: 'Maria Silva' })
    assert.deepEqual(primeira, { leads: 1, tags: 1 })

    const depois = await leadRow(lead.id)
    assert.equal(depois.whatsappConsentStatus, 'opted_out')
    assert.ok(depois.whatsappConsentAt)
    assert.equal(depois.botPaused, true)
    assert.equal(depois.botPausedBy, 'optout_manual')
    const tags = await tagsOf(lead.id)
    assert.deepEqual(tags.map(t => [t.tag, t.scopeChannel]), [['não receber mais', null]])
    assert.deepEqual(await auditTypes(lead.id), ['opt_out_registrado'])

    const segunda = await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: lead.id, source: 'manual', actor: 'Maria Silva' })
    assert.equal(segunda.leads, 1)
    assert.equal(segunda.tags, 0, 'a tag não duplica')
    assert.equal((await tagsOf(lead.id)).length, 1)

    assert.deepEqual(await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: 999999, source: 'manual', actor: 'x' }), { leads: 0, tags: 0 })
    assert.deepEqual(await optOut.applyOptOutForLead({ companyId: COMPANY_B.id, leadId: lead.id, source: 'manual', actor: 'x' }), { leads: 0, tags: 0 }, 'outra empresa não alcança o lead')
  })

  test('F11-O2b: vale para toda a pessoa (12 e 13 dígitos, máscara, mesmo e-mail em outro canal) e só nesta empresa', async () => {
    const wa13 = await insertLead({ phone: PHONE_13, email: 'maria@example.com' })
    const wa12 = await insertLead({ phone: PHONE_12 })
    const masked = await insertLead({ phone: PHONE_13_MASKED })
    const ig = await insertLead({ platform: 'instagram', eventType: 'atendimento', phone: 'ig_17841400000000001', channel: 'instagram', email: 'maria@example.com' })
    const outraPessoa = await insertLead({ phone: '5511999990002', email: 'joao@example.com' })
    const outraEmpresa = await insertLead({ companyId: COMPANY_B.id, phone: PHONE_13 })

    const result = await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: wa13.id, source: 'whatsapp', actor: 'optout_whatsapp', audit: false })
    assert.equal(result.leads, 4)

    for (const lead of [wa13, wa12, masked, ig]) {
      const row = await leadRow(lead.id)
      assert.equal(row.whatsappConsentStatus, 'opted_out', `lead ${lead.id}`)
      assert.equal(row.botPausedBy, 'optout_whatsapp')
      assert.equal((await tagsOf(lead.id)).length, 1)
    }
    for (const lead of [outraPessoa, outraEmpresa]) {
      assert.equal((await leadRow(lead.id)).whatsappConsentStatus, 'unknown')
      assert.equal((await tagsOf(lead.id)).length, 0)
    }
    assert.deepEqual(await auditTypes(wa13.id), [], 'audit:false não grava evento')
  })

  test('F11-O2c: pausa do atendente continua; o bloqueio vem do consentimento', async () => {
    const lead = await insertLead({ botPaused: true, botPausedBy: 'tag:pessoa', botPausedAt: new Date('2026-12-01T10:00:00.000Z') })
    await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: lead.id, source: 'email', actor: 'brevo_inbound' })
    const row = await leadRow(lead.id)
    assert.equal(row.botPausedBy, 'tag:pessoa')
    assert.equal(row.whatsappConsentStatus, 'opted_out')
    assert.equal(await phoneOptOut.hasPhoneOptOut(COMPANY_A.id, PHONE_13), true)
  })

  test('F11-O3: voltar a receber apaga todas as variantes da tag, devolve o consentimento e solta só a pausa de opt-out', async () => {
    const principal = await insertLead({ email: 'maria@example.com' })
    const outroCanal = await insertLead({ platform: 'instagram', eventType: 'atendimento', phone: 'ig_17841400000000001', channel: 'instagram', email: 'maria@example.com' })
    await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: principal.id, source: 'whatsapp', actor: 'optout_whatsapp' })
    await harness.db.insert(schema.leadTags).values([
      { leadId: principal.id, tag: 'não receber mais', scopeChannel: 'instagram', createdBy: 'teste' },
      { leadId: principal.id, tag: 'naoenviar', scopeChannel: null, createdBy: 'optout_whatsapp' },
      { leadId: principal.id, tag: 'cliente', scopeChannel: null, createdBy: 'teste' },
    ])
    await harness.db.update(schema.recoveryLeads).set({ botPaused: true, botPausedBy: 'revisao_possivel_optout' }).where(eq(schema.recoveryLeads.id, outroCanal.id))

    const result = await optOut.releaseOptOutForLead({ companyId: COMPANY_A.id, leadId: principal.id, actor: 'Maria Silva' })
    assert.equal(result.leads, 2)
    assert.ok(result.tagsRemovidas >= 3)

    const p = await leadRow(principal.id)
    assert.equal(p.whatsappConsentStatus, 'unknown')
    assert.equal(p.botPaused, false)
    assert.equal(p.botPausedBy, null)
    assert.deepEqual((await tagsOf(principal.id)).map(t => t.tag), ['cliente'], 'outras tags ficam')

    const o = await leadRow(outroCanal.id)
    assert.equal(o.whatsappConsentStatus, 'unknown')
    assert.equal(o.botPausedBy, 'revisao_possivel_optout', 'a revisão humana de possível opt-out não é solta')
    assert.equal(o.botPaused, true)

    assert.ok((await auditTypes(principal.id)).includes('opt_out_removido'))
    assert.equal(await phoneOptOut.hasPhoneOptOut(COMPANY_A.id, PHONE_13), false, 'depois de voltar, o WhatsApp deixa de barrar')
  })

  test('F11-O3b: voltar a receber não solta a pausa do atendente nem mexe em outra empresa', async () => {
    const atendido = await insertLead({ botPaused: true, botPausedBy: 'tag:pessoa' })
    const outraEmpresa = await insertLead({ companyId: COMPANY_B.id, whatsappConsentStatus: 'opted_out', botPaused: true, botPausedBy: 'optout_whatsapp' })
    await harness.db.insert(schema.leadTags).values({ leadId: atendido.id, tag: 'não receber mais', scopeChannel: null, createdBy: 'teste' })
    await optOut.releaseOptOutForLead({ companyId: COMPANY_A.id, leadId: atendido.id, actor: 'Maria Silva' })
    assert.equal((await leadRow(atendido.id)).botPausedBy, 'tag:pessoa')
    assert.equal((await leadRow(outraEmpresa.id)).whatsappConsentStatus, 'opted_out')
    assert.deepEqual(await optOut.releaseOptOutForLead({ companyId: COMPANY_B.id, leadId: atendido.id, actor: 'x' }), { leads: 0, tagsRemovidas: 0 })
  })

  test('F11-O4: WhatsApp barra depois do registro; atendente humano responde só dentro de 24 h; depois de voltar, tudo libera', async () => {
    const lead = await insertLead()
    await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: lead.id, source: 'manual', actor: 'Maria Silva' })

    await assert.rejects(
      guard.assertWhatsAppSendAllowed({ companyId: COMPANY_A.id, phone: PHONE_12, now: NOW }),
      (error: unknown) => error instanceof guard.OptOutBlockedError && error.reason === 'opt_out',
    )
    await assert.rejects(
      guard.assertWhatsAppSendAllowed({ companyId: COMPANY_A.id, phone: PHONE_13, origin: 'human', now: NOW }),
      (error: unknown) => error instanceof guard.OptOutBlockedError && error.reason === 'opt_out_sem_conversa_aberta',
    )
    await insertInbound(PHONE_13, new Date(NOW.getTime() - 2 * HOUR_MS))
    await guard.assertWhatsAppSendAllowed({ companyId: COMPANY_A.id, phone: PHONE_13, origin: 'human', now: NOW })
    await guard.assertWhatsAppSendAllowed({ companyId: COMPANY_A.id, phone: PHONE_13, origin: 'internal', now: NOW })

    await optOut.releaseOptOutForLead({ companyId: COMPANY_A.id, leadId: lead.id, actor: 'Maria Silva' })
    await guard.assertWhatsAppSendAllowed({ companyId: COMPANY_A.id, phone: PHONE_13, now: NOW })
  })

  test('F11-O5: e-mail e Instagram usam a mesma regra, com a janela de 24 h do atendente', async () => {
    const email = await insertLead({ platform: 'sac', eventType: 'atendimento', phone: 'email:maria@example.com', email: 'maria@example.com', channel: 'email' })
    const ig = await insertLead({ platform: 'instagram', eventType: 'atendimento', phone: 'ig_17841400000000001', channel: 'instagram' })

    // Antes do opt-out: passa
    await personGuard.assertPersonSendAllowed({ companyId: COMPANY_A.id, channel: 'email', phone: email.phone, email: email.email, now: NOW })
    await personGuard.assertPersonSendAllowed({ companyId: COMPANY_A.id, channel: 'instagram', phone: ig.phone, now: NOW })

    await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: email.id, source: 'email', actor: 'brevo_inbound' })
    await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: ig.id, source: 'instagram', actor: 'Maria Silva' })

    for (const identity of [
      { channel: 'email' as const, phone: email.phone, email: email.email },
      { channel: 'instagram' as const, phone: ig.phone, email: null },
    ]) {
      await assert.rejects(
        personGuard.assertPersonSendAllowed({ companyId: COMPANY_A.id, ...identity, now: NOW }),
        (error: unknown) => error instanceof guard.OptOutBlockedError && error.reason === 'opt_out',
      )
      await assert.rejects(
        personGuard.assertPersonSendAllowed({ companyId: COMPANY_A.id, ...identity, origin: 'human', now: NOW }),
        (error: unknown) => error instanceof guard.OptOutBlockedError && error.reason === 'opt_out_sem_conversa_aberta',
      )
      await personGuard.assertPersonSendAllowed({ companyId: COMPANY_A.id, ...identity, origin: 'internal', now: NOW })
    }

    await insertInbound(ig.phone, new Date(NOW.getTime() - 23 * HOUR_MS), 'instagram')
    await personGuard.assertPersonSendAllowed({ companyId: COMPANY_A.id, channel: 'instagram', phone: ig.phone, origin: 'human', now: NOW })
    await insertInbound(email.phone, new Date(NOW.getTime() - 25 * HOUR_MS), 'email')
    await assert.rejects(
      personGuard.assertPersonSendAllowed({ companyId: COMPANY_A.id, channel: 'email', phone: email.phone, email: email.email, origin: 'human', now: NOW }),
      (error: unknown) => error instanceof guard.OptOutBlockedError,
      '25 horas já não abre conversa',
    )

    // A mesma pessoa pediu pelo e-mail: o WhatsApp dela (mesmo e-mail) também barra
    const wa = await insertLead({ phone: '5511999990003', email: 'ana@example.com' })
    const emailAna = await insertLead({ platform: 'sac', eventType: 'atendimento', phone: 'email:ana@example.com', email: 'ana@example.com', channel: 'email' })
    await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: emailAna.id, source: 'email', actor: 'brevo_inbound' })
    assert.equal(await phoneOptOut.hasPhoneOptOut(COMPANY_A.id, wa.phone), true)
    assert.equal((await leadRow(wa.id)).whatsappConsentStatus, 'opted_out')

    // Outra empresa com o mesmo identificador não é afetada
    assert.equal(await personGuard.isPersonOptedOut({ companyId: COMPANY_B.id, phone: email.phone, email: email.email }), false)
  })

  test('F11-O5c: o envio real de e-mail (sendOutboundForLead) não chama o Brevo para quem pediu para parar', async () => {
    const { sendOutboundForLead } = await import('../src/lib/outbound-send')
    const livre = await insertLead({ platform: 'sac', eventType: 'atendimento', phone: 'email:livre@example.com', email: 'livre@example.com', channel: 'email' })
    const parou = await insertLead({ platform: 'sac', eventType: 'atendimento', phone: 'email:maria@example.com', email: 'maria@example.com', channel: 'email' })
    await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: parou.id, source: 'email', actor: 'brevo_inbound' })

    const ok = await sendOutboundForLead({ companyId: COMPANY_A.id, lead: await leadRow(livre.id), content: 'Oi', sentBy: 'bot', channelOverride: 'email' })
    assert.equal(ok.ok, true, 'controle: quem não pediu para parar recebe')
    assert.equal(brevoCalls, 1)

    for (const sentBy of ['bot', 'system', 'human'] as const) {
      const blocked = await sendOutboundForLead({ companyId: COMPANY_A.id, lead: await leadRow(parou.id), content: 'Oi', sentBy, channelOverride: 'email' })
      assert.equal(blocked.ok, false, `${sentBy}: bloqueado`)
    }
    assert.equal(brevoCalls, 1, 'o Brevo nunca foi chamado para quem pediu para parar')
  })

  test('F11-O5b: falha do banco na conferência barra o envio (fecha) sem vazar dado da pessoa', async () => {
    const dbTarget = harness.db as unknown as { execute: (query: unknown) => Promise<unknown> }
    const failing = mock.method(dbTarget, 'execute', async () => {
      throw new Error('falha simulada do banco')
    })
    try {
      await assert.rejects(
        personGuard.assertPersonSendAllowed({ companyId: COMPANY_A.id, channel: 'email', phone: 'email:maria@example.com', email: 'maria@example.com' }),
        (error: unknown) => {
          assert.ok(error instanceof guard.OptOutBlockedError)
          assert.equal(error.reason, 'verificacao_falhou')
          assert.equal(String(error.message).includes('maria@example.com'), false)
          assert.equal(String(error.message).includes('falha simulada'), false)
          return true
        },
      )
    } finally {
      failing.mock.restore()
    }
  })

  test('F11-O6: Instagram Direct: o envio é recusado antes de qualquer chamada externa para quem pediu para parar', async () => {
    const ig = await insertLead({ platform: 'instagram', eventType: 'atendimento', phone: 'ig_17841400000000001', channel: 'instagram' })
    await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: ig.id, source: 'instagram', actor: 'Maria Silva' })

    const bloqueado = await instagram.sendInstagramMessage({ recipientId: '17841400000000001', text: 'oi', companyId: COMPANY_A.id })
    assert.equal(bloqueado.ok, false)
    assert.match(bloqueado.error ?? '', /^Envio bloqueado:/)
    const comPrefixo = await instagram.sendInstagramMessage({ recipientId: 'ig_17841400000000001', text: 'oi', companyId: COMPANY_A.id })
    assert.match(comPrefixo.error ?? '', /^Envio bloqueado:/)
    assert.equal(harness.fetchMock.mock.callCount(), 0)

    // Sem opt-out a trava passa e quem barra é o token ausente (prova de que a trava não bloqueia tudo)
    const livre = await instagram.sendInstagramMessage({ recipientId: '17841400000000999', text: 'oi', companyId: COMPANY_A.id })
    assert.equal(livre.ok, false)
    assert.match(livre.error ?? '', /Token de acesso do Instagram não configurado/)
  })

  test('F11-O7: rota POST de tags: marcar "Não receber mais" à mão (qualquer escopo, e a antiga naoenviar) é opt-out', async () => {
    const lead = await insertLead()
    const call = async (tag: string, scopeChannel?: string) => {
      const req = new NextRequest(`http://localhost/api/leads/${lead.id}/tags`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(scopeChannel ? { tag, scopeChannel } : { tag }),
      })
      return tagsRoute.POST(req, { params: Promise.resolve({ leadId: String(lead.id) }) })
    }

    const comum = await call('cliente')
    assert.equal(comum.status, 200)
    assert.equal((await leadRow(lead.id)).whatsappConsentStatus, 'unknown', 'tag comum não é opt-out')

    const res = await call('Não receber mais', 'instagram')
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.optOut.leads, 1)
    const row = await leadRow(lead.id)
    assert.equal(row.whatsappConsentStatus, 'opted_out')
    const tags = (await tagsOf(lead.id)).map(t => `${t.tag}|${t.scopeChannel ?? 'geral'}`).sort()
    assert.deepEqual(tags, ['cliente|geral', 'não receber mais|geral', 'não receber mais|instagram'])

    await harness.db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'unknown', botPaused: false, botPausedBy: null }).where(eq(schema.recoveryLeads.id, lead.id))
    const semAcento = await call('Nao receber mais.')
    assert.equal(semAcento.status, 200)
    assert.equal((await leadRow(lead.id)).whatsappConsentStatus, 'opted_out', 'sem acento e com ponto no fim ainda é opt-out: nunca ignorado em silêncio')
    await harness.db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'unknown', botPaused: false, botPausedBy: null }).where(eq(schema.recoveryLeads.id, lead.id))
    const legado = await call('naoenviar')
    assert.equal(legado.status, 200)
    assert.equal((await leadRow(lead.id)).whatsappConsentStatus, 'opted_out')
  })

  test('F11-O8: rota DELETE de tags: tirar a tag devolve a pessoa em todos os canais; tag comum não mexe no consentimento', async () => {
    const lead = await insertLead({ email: 'maria@example.com' })
    const ig = await insertLead({ platform: 'instagram', eventType: 'atendimento', phone: 'ig_17841400000000001', channel: 'instagram', email: 'maria@example.com' })
    await optOut.applyOptOutForLead({ companyId: COMPANY_A.id, leadId: lead.id, source: 'manual', actor: 'Maria Silva' })
    await harness.db.insert(schema.leadTags).values({ leadId: lead.id, tag: 'cliente', scopeChannel: null, createdBy: 'teste' })

    const del = (tag: string) =>
      tagRoute.DELETE(new NextRequest(`http://localhost/api/leads/${lead.id}/tags/${encodeURIComponent(tag)}`, { method: 'DELETE' }), {
        params: Promise.resolve({ leadId: String(lead.id), tag: encodeURIComponent(tag) }),
      })

    const comum = await del('cliente')
    assert.equal(comum.status, 200)
    assert.equal((await leadRow(lead.id)).whatsappConsentStatus, 'opted_out', 'tirar tag comum não devolve a pessoa')

    await harness.db.insert(schema.leadTags).values({ leadId: lead.id, tag: 'nao receber mais.', scopeChannel: null, createdBy: 'teste' })
    const res = await del('Não receber mais')
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.optOutRemovido, true)
    assert.equal(body.botPaused, false)
    for (const id of [lead.id, ig.id]) {
      const row = await leadRow(id)
      assert.equal(row.whatsappConsentStatus, 'unknown')
      assert.equal(row.botPaused, false)
      assert.equal((await tagsOf(id)).length, 0)
    }
    assert.equal(await phoneOptOut.hasPhoneOptOut(COMPANY_A.id, PHONE_13), false)

    const outra = await tagRoute.DELETE(new NextRequest(`http://localhost/api/leads/${lead.id}/tags/x`, { method: 'DELETE' }), {
      params: Promise.resolve({ leadId: String(lead.id), tag: 'x' }),
    })
    assert.equal(outra.status, 404)
  })

  test('F11-O9: mapa dos pontos de envio e dos pontos que registram ou devolvem (conferência por texto)', () => {
    // E-mail: único transporte
    const outbound = read('src/lib/outbound-send.ts')
    const emailBranch = outbound.slice(outbound.indexOf("if (channel === 'email') {"), outbound.indexOf('const result = await sendBrevoEmail'))
    assert.ok(emailBranch.includes('assertPersonSendAllowed('), 'a trava precisa vir ANTES do sendBrevoEmail')
    assert.ok(outbound.includes("origin: input.sentBy === 'human' ? 'human' : 'automatic'"))
    // Instagram Direct: a trava mora no próprio sendInstagramMessage (cobre comentário, story, Inbox e bot)
    const ig = read('src/lib/instagram.ts')
    const guardPos = ig.indexOf('assertPersonSendAllowed({')
    assert.ok(guardPos > 0 && guardPos < ig.indexOf('select().from(settings)'), 'a trava vem antes de ler o token')
    // Resposta privada de comentário: a decisão está no commentSafetyBlock
    const comment = read('src/lib/instagram-comment-processor.ts')
    assert.ok(comment.includes("isPersonOptedOut({ companyId, phone: `ig_${commenterId}` })"))
    // WhatsApp: trava central intacta e regra das 24 h do atendente reaproveitada nos outros canais
    const central = read('src/lib/outbound-opt-out-guard.ts')
    assert.ok(central.includes('HUMAN_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000'))
    assert.ok(read('src/lib/person-send-guard.ts').includes('decideOutboundOptOut('))
    assert.ok(read('src/lib/whatsapp/index.ts').includes('assertWhatsAppSendAllowed('))
    // Quem registra
    const webhook = read('src/app/api/webhooks/whatsapp/route.ts')
    assert.ok(webhook.includes('tag: OPT_OUT_TAG'))
    assert.ok(webhook.includes("source: 'whatsapp'") && webhook.includes('audit: false'))
    assert.equal(webhook.includes("'naoenviar'"), false)
    assert.ok(read('src/app/api/webhooks/brevo/[slug]/route.ts').includes("source: 'email'"))
    assert.ok(read('src/app/api/v1/companies/[idOrSlug]/conversations/[contact]/messages/route.ts').includes("sendState === 'unsubscribed' && lead?.id"))
    for (const rel of ['src/app/api/leads/route.ts', 'src/app/api/leads/import/route.ts', 'src/app/api/leads/tags/bulk/route.ts', 'src/app/api/leads/[leadId]/tags/route.ts']) {
      assert.ok(read(rel).includes('applyOptOutForLead('), `${rel} precisa registrar o opt-out ao gravar a tag`)
    }
    // Quem devolve
    for (const rel of ['src/app/api/leads/tags/bulk/route.ts', 'src/app/api/leads/[leadId]/tags/[tag]/route.ts']) {
      assert.ok(read(rel).includes('releaseOptOutForLead('), `${rel} precisa devolver a pessoa ao tirar a tag`)
    }
    // Nenhum caminho novo chama a trava de WhatsApp com origem 'internal' para cliente
    assert.equal(read('src/lib/person-send-guard.ts').includes("origin: 'internal'"), false)
  })

  test('F11-O10: texto novo sem travessão e sem "está enviando"; segredo e telefone real fora dos arquivos novos', () => {
    for (const rel of ['src/lib/opt-out-tag.ts', 'src/lib/person-send-guard.ts']) {
      const src = read(rel)
      assert.equal(src.includes('\u2014'), false, `travessão em ${rel}`)
      assert.equal(src.toLowerCase().includes('está enviando'), false)
      assert.equal(/\b55\d{10,11}\b/.test(src), false, `telefone em ${rel}`)
    }
  })
})
