import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { asc, eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { AUTOMATION_JOB_TYPE, MAX_AUTOMATION_JOBS_PER_RUN } from '../src/lib/automations/constants'
import {
  TEST_CRON_SECRET,
  TEST_LEAD_EMAIL,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_PHONE_ALT,
  TEST_T0,
  createAutomationEngineHarness,
  seedBoletoRuleFixture,
} from './automations-engine-harness'

type CronRouteModule = typeof import('../src/app/api/cron/route')
type EnrollModule = typeof import('../src/lib/automations/enroll')
type DispatchModule = typeof import('../src/lib/automations/dispatch')

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

const COMPANY_A = { id: 5329, name: 'Demo SAC', slug: 'demo-sac' }
const COMPANY_B = { id: 5330, name: 'Empresa B', slug: 'empresa-b' }

// Segunda 2026-12-07 10:31 Brasília (dentro da grade padrão seg-sex 08h-12h).
const RUN_NOW = new Date(TEST_T0.getTime() + 31 * MINUTE_MS)
const FIXTURE_BOLETO_URL = 'https://exemplo/boleto'

describe('Motor de Automações — Rota /api/cron (CRN-1 a CRN-13)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let cronRoute: CronRouteModule
  let enrollMod: EnrollModule
  let dispatchMod: DispatchModule
  let wamidSeq = 0

  before(async () => {
    harness = await createAutomationEngineHarness({
      createAutomationTables: true,
      mockRoutes: true,
      companyIdsEnv: String(COMPANY_A.id),
    })

    cronRoute = await import('../src/app/api/cron/route')
    enrollMod = await import('../src/lib/automations/enroll')
    dispatchMod = await import('../src/lib/automations/dispatch')
  })

  after(async () => {
    mock.timers.reset()
    assert.equal(
      harness.fetchMock.mock.callCount(),
      0,
      'nenhuma chamada externa de rede é permitida em todo o arquivo',
    )
    await harness.close()
  })

  function setClock(date: Date) {
    mock.timers.reset()
    mock.timers.enable({ apis: ['Date'], now: date.getTime() })
  }

  function resetDefaultWhatsAppMock() {
    wamidSeq = 0
    harness.setSendWhatsAppHandler(async () => `wamid.cron.${++wamidSeq}`)
  }

  beforeEach(async () => {
    await harness.pg.exec(`
      TRUNCATE
        message_jobs,
        automation_enrollments,
        automation_steps,
        automation_rules,
        meta_message_templates,
        checkout_products,
        agenda_blocked_dates,
        native_availability_schedules,
        mass_dispatch_phone_cooldowns,
        mass_dispatch_batches,
        sequence_messages,
        recovery_sequences,
        sac_audit_events,
        whatsapp_messages,
        lead_tags,
        recovery_leads,
        settings,
        companies
      RESTART IDENTITY CASCADE
    `)

    await harness.db.insert(schema.companies).values([COMPANY_A, COMPANY_B])
    await harness.db.insert(schema.settings).values([
      {
        companyId: COMPANY_A.id,
        whatsappProvider: 'uazapi',
        metaPhoneNumberId: 'meta-phone-a',
      },
      {
        companyId: COMPANY_B.id,
        whatsappProvider: 'uazapi',
        metaPhoneNumberId: 'meta-phone-b',
      },
    ])

    harness.setCompanyIdsEnv(String(COMPANY_A.id))
    harness.resetSentWhatsAppCalls()
    harness.resetQueryCounts()
    resetDefaultWhatsAppMock()
    setClock(RUN_NOW)
  })

  afterEach(async () => {
    // CRN-8 (invariante global): ao fim de qualquer teste/execução, nenhum job pode ficar em 'processing'.
    const stuck = await harness.pg.query<{ id: number }>(
      `SELECT id FROM message_jobs WHERE status = 'processing'`,
    )
    assert.equal(
      stuck.rows.length,
      0,
      `nenhum job pode permanecer em processing após o cron (encontrados: ${JSON.stringify(stuck.rows)})`,
    )
    mock.timers.reset()
    resetDefaultWhatsAppMock()
  })

  async function callCron(method: 'GET' | 'POST' = 'GET') {
    const req = new NextRequest('http://localhost/api/cron', {
      method,
      headers: { Authorization: `Bearer ${TEST_CRON_SECRET}` },
    })
    const res = method === 'GET' ? await cronRoute.GET(req) : await cronRoute.POST(req)
    assert.equal(res.status, 200)
    return (await res.json()) as { processed: number; sent: number; failed: number }
  }

  async function insertLead(
    overrides: Partial<typeof schema.recoveryLeads.$inferInsert> = {},
  ): Promise<typeof schema.recoveryLeads.$inferSelect> {
    const [lead] = await harness.db
      .insert(schema.recoveryLeads)
      .values({
        companyId: COMPANY_A.id,
        platform: 'hotmart',
        eventType: 'boleto',
        phone: TEST_PHONE,
        name: TEST_LEAD_NAME,
        email: TEST_LEAD_EMAIL,
        productId: 'PROD-1',
        productName: 'Curso Exemplo',
        productValue: 49700,
        transactionId: 'HP-CRN-DEFAULT',
        boletoUrl: FIXTURE_BOLETO_URL,
        orderDate: TEST_T0,
        status: 'pending',
        whatsappConsentStatus: 'unknown',
        createdAt: TEST_T0,
        ...overrides,
      })
      .returning()
    return lead
  }

  async function enrollBoleto(options: {
    mode?: 'text' | 'template'
    leadOverrides?: Partial<typeof schema.recoveryLeads.$inferInsert>
    ruleOverrides?: Partial<Parameters<typeof seedBoletoRuleFixture>[1]>
  } = {}) {
    const { ruleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: options.mode ?? 'text',
      ...options.ruleOverrides,
    })
    const lead = await insertLead(options.leadOverrides)
    const outcome = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(outcome.status, 'inscrito')
    if (outcome.status !== 'inscrito') throw new Error('falha na inscrição')

    const jobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, outcome.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))

    return { ruleId, lead, enrollmentId: outcome.enrollmentId, jobs }
  }

  test('CRN-1: ponta a ponta (UazAPI texto e Meta modelo APPROVED) envia passo 1, grava histórico e mantém passos futuros', async () => {
    // Subcaso A: texto livre em UazAPI
    const { lead, jobs, enrollmentId } = await enrollBoleto({
      mode: 'text',
      leadOverrides: { transactionId: 'HP-CRN-1-TXT' },
    })

    const body = await callCron('GET')
    assert.deepEqual(body, { processed: 1, sent: 1, failed: 0 })

    const formatted497 = (49700 / 100).toLocaleString('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    })
    const expectedText = `Oi, Maria! Seu boleto de ${formatted497} está em aberto: ${FIXTURE_BOLETO_URL}`

    assert.equal(harness.sentWhatsAppCalls.length, 1)
    assert.deepEqual(harness.sentWhatsAppCalls[0], {
      phone: TEST_PHONE,
      message: { type: 'text', content: expectedText },
      companyId: COMPANY_A.id,
    })

    const jobsAfter = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
    assert.equal(jobsAfter[0].status, 'sent')
    assert.ok(jobsAfter[0].sentAt != null)
    assert.equal(jobsAfter[0].externalWamid, 'wamid.cron.1')
    assert.equal(jobsAfter[0].processingStartedAt, null)
    assert.equal(jobsAfter[1].status, 'pending')
    assert.equal(jobsAfter[1].scheduledFor.toISOString(), jobs[1].scheduledFor.toISOString())
    assert.equal(jobsAfter[2].status, 'pending')
    assert.equal(jobsAfter[2].scheduledFor.toISOString(), jobs[2].scheduledFor.toISOString())

    // S11: histórico outbound gravado em whatsapp_messages mesmo para etapa de texto
    const msgs = await harness.db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.leadId, lead.id))
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].direction, 'outbound')
    assert.equal(msgs[0].sentBy, 'system')
    assert.equal(msgs[0].messageType, 'text')
    assert.equal(msgs[0].content, expectedText)
    assert.equal(msgs[0].externalId, 'wamid.cron.1')

    const [updatedLead] = await harness.db
      .select()
      .from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.id, lead.id))
    assert.equal(updatedLead.status, 'in_progress')

    // Auditoria sem PII
    const audits = await harness.db
      .select()
      .from(schema.sacAuditEvents)
      .where(eq(schema.sacAuditEvents.type, 'automation_job_sent'))
    assert.equal(audits.length, 1)
    const auditJson = JSON.stringify(audits[0].payload)
    assert.ok(!auditJson.includes(TEST_PHONE))
    assert.ok(!auditJson.includes(TEST_LEAD_NAME))
    assert.ok(!auditJson.includes(TEST_LEAD_EMAIL))

    // Subcaso B: modelo Meta APPROVED
    await harness.db
      .update(schema.settings)
      .set({ whatsappProvider: 'meta' })
      .where(eq(schema.settings.companyId, COMPANY_A.id))
    await harness.db.insert(schema.metaMessageTemplates).values({
      companyId: COMPANY_A.id,
      name: 'boleto_lembrete_1',
      language: 'pt_BR',
      category: 'UTILITY',
      status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Oi {{1}}, seu boleto está aqui: {{2}}' }],
    })
    await harness.db
      .update(schema.automationRules)
      .set({ status: 'pausada' })
      .where(eq(schema.automationRules.companyId, COMPANY_A.id))

    harness.resetSentWhatsAppCalls()
    const { lead: metaLead } = await enrollBoleto({
      mode: 'template',
      leadOverrides: { phone: TEST_PHONE_ALT, transactionId: 'HP-CRN-1-META' },
    })

    const metaBody = await callCron('GET')
    assert.deepEqual(metaBody, { processed: 1, sent: 1, failed: 0 })
    assert.equal(harness.sentWhatsAppCalls.length, 1)
    assert.deepEqual(harness.sentWhatsAppCalls[0], {
      phone: TEST_PHONE_ALT,
      message: {
        type: 'template',
        templateName: 'boleto_lembrete_1',
        templateLanguage: 'pt_BR',
        templateVariableValues: ['Maria', FIXTURE_BOLETO_URL],
        templateVariableNames: undefined,
      },
      companyId: COMPANY_A.id,
    })

    const metaMsgs = await harness.db
      .select()
      .from(schema.whatsappMessages)
      .where(eq(schema.whatsappMessages.leadId, metaLead.id))
    assert.equal(metaMsgs.length, 1)
    assert.equal(metaMsgs[0].messageType, 'template')
    assert.equal(metaMsgs[0].sentBy, 'system')
    assert.equal(metaMsgs[0].content, `Oi Maria, seu boleto está aqui: ${FIXTURE_BOLETO_URL}`)
  })

  test('CRN-2: ordem com 3 passos vencidos envia apenas 1 por execução e conclui a inscrição ao final', async () => {
    // T0 + 5d é sábado 10:00 Brasília: usamos sendWindow todos os dias e maxPerContact24h = 5
    // para testar exclusivamente a trava de ordem e espaçamento de 5 min até concluir os 3 passos.
    const { enrollmentId, jobs } = await enrollBoleto({
      mode: 'text',
      leadOverrides: { transactionId: 'HP-CRN-2' },
      ruleOverrides: {
        sendWindow: { dias: [0, 1, 2, 3, 4, 5, 6], inicio: '08:00', fim: '21:00' },
        maxPerContact24h: 5,
      },
    })

    const nowRun1 = new Date(TEST_T0.getTime() + 5 * DAY_MS)
    setClock(nowRun1)

    // Rodada 1: todos os 3 vencidos (T0+30m, T0+1d, T0+3d < T0+5d) -> só passo 1 sai
    const run1 = await callCron('GET')
    assert.equal(run1.sent, 1)
    assert.equal(run1.failed, 0)
    assert.equal(harness.sentWhatsAppCalls.length, 1)

    let currentJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
    assert.equal(currentJobs[0].status, 'sent')
    assert.equal(currentJobs[1].status, 'pending')
    assert.ok(currentJobs[1].error?.startsWith('[aguardando_passo_anterior]'))
    assert.equal(currentJobs[2].status, 'pending')
    assert.ok(currentJobs[2].error?.startsWith('[aguardando_passo_anterior]'))

    // Avança 6 min -> Rodada 2: sai só o passo 2
    const nowRun2 = new Date(nowRun1.getTime() + 6 * MINUTE_MS)
    setClock(nowRun2)
    const run2 = await callCron('GET')
    assert.equal(run2.sent, 1)
    assert.equal(harness.sentWhatsAppCalls.length, 2)

    currentJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
    assert.equal(currentJobs[0].status, 'sent')
    assert.equal(currentJobs[1].status, 'sent')
    assert.equal(currentJobs[2].status, 'pending')
    assert.ok(currentJobs[2].error?.startsWith('[aguardando_passo_anterior]'))

    // Avança mais 6 min -> Rodada 3: sai o passo 3 e a inscrição fecha como 'concluida'
    const nowRun3 = new Date(nowRun2.getTime() + 6 * MINUTE_MS)
    setClock(nowRun3)
    const run3 = await callCron('GET')
    assert.equal(run3.sent, 1)
    assert.equal(harness.sentWhatsAppCalls.length, 3)

    currentJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
    assert.equal(currentJobs[0].id, jobs[0].id)
    assert.deepEqual(
      currentJobs.map(j => j.status),
      ['sent', 'sent', 'sent'],
    )

    const [enr] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrollmentId))
    assert.equal(enr.status, 'concluida')
    assert.equal(enr.stopReason, null)
  })

  test('CRN-3: legado intacto na mesma execução do motor (argumentos de envio e backlog por lead)', async () => {
    // 1. Fluxo legado: sequência com 2 mensagens e 2 jobs vencidos do mesmo lead (backlog)
    const [seq] = await harness.db
      .insert(schema.recoverySequences)
      .values({ companyId: COMPANY_A.id, eventType: 'boleto', name: 'Seq Legada', isActive: true })
      .returning()
    const [msg1, msg2] = await harness.db
      .insert(schema.sequenceMessages)
      .values([
        {
          sequenceId: seq.id,
          order: 1,
          delayMinutes: 0,
          messageType: 'text',
          content: 'Oi {primeiro_nome}, valor {valor} do boleto {boleto_url}',
          isActive: true,
        },
        {
          sequenceId: seq.id,
          order: 2,
          delayMinutes: 60,
          messageType: 'text',
          content: 'Segundo passo legado para {primeiro_nome}',
          isActive: true,
        },
      ])
      .returning()

    const legacyLead = await insertLead({
      phone: TEST_PHONE_ALT,
      transactionId: 'HP-CRN-3-LEG',
      whatsappConsentStatus: 'unknown',
      createdAt: new Date(TEST_T0.getTime() - MINUTE_MS),
    })

    const [legacyJob1, legacyJob2] = await harness.db
      .insert(schema.messageJobs)
      .values([
        {
          leadId: legacyLead.id,
          messageId: msg1.id,
          messageOrder: 1,
          scheduledFor: new Date(RUN_NOW.getTime() - 2 * MINUTE_MS),
          status: 'pending',
          checkBeforeSend: true,
        },
        {
          leadId: legacyLead.id,
          messageId: msg2.id,
          messageOrder: 2,
          scheduledFor: new Date(RUN_NOW.getTime() - MINUTE_MS),
          status: 'pending',
          checkBeforeSend: true,
        },
      ])
      .returning()

    // 2. Job do motor na mesma execução
    const { jobs: autoJobs } = await enrollBoleto({
      mode: 'text',
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-CRN-3-AUTO' },
    })

    const body = await callCron('GET')
    assert.equal(body.sent, 2)
    assert.equal(body.failed, 0)
    assert.equal(harness.sentWhatsAppCalls.length, 2)

    const formatted497 = (49700 / 100).toLocaleString('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    })

    const legacyCall = harness.sentWhatsAppCalls.find(call => call.phone === TEST_PHONE_ALT)
    assert.ok(legacyCall)
    assert.deepEqual(legacyCall.message, {
      type: 'text',
      content: `Oi Maria, valor ${formatted497} do boleto ${FIXTURE_BOLETO_URL}`,
      mediaUrl: undefined,
      caption: '',
      buttons: undefined,
      templateName: undefined,
      // O banco grava 'pt_BR' por padrão na mensagem legada; o cron a repassa como veio.
      templateLanguage: 'pt_BR',
      templateVariableValues: undefined,
      templateVariableNames: undefined,
    })

    const autoCall = harness.sentWhatsAppCalls.find(call => call.phone === TEST_PHONE)
    assert.ok(autoCall)
    assert.deepEqual(autoCall.message, {
      type: 'text',
      content: `Oi, Maria! Seu boleto de ${formatted497} está em aberto: ${FIXTURE_BOLETO_URL}`,
    })

    const [l1After] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob1.id))
    const [l2After] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob2.id))
    const [autoAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, autoJobs[0].id))

    assert.equal(l1After.status, 'sent')
    assert.equal(l2After.status, 'pending')
    assert.equal(l2After.error, 'Aguardando envio do passo anterior de follow-up')
    assert.equal(autoAfter.status, 'sent')
  })

  test('CRN-4: opt-out legado cancela fila do lead e opt-out do motor cancela por telefone (12 dígitos)', async () => {
    // 1. Fila legada com opt-out no próprio lead
    const [seq] = await harness.db
      .insert(schema.recoverySequences)
      .values({ companyId: COMPANY_A.id, eventType: 'boleto', name: 'Seq OptOut', isActive: true })
      .returning()
    const [msg] = await harness.db
      .insert(schema.sequenceMessages)
      .values({
        sequenceId: seq.id,
        order: 1,
        delayMinutes: 0,
        messageType: 'text',
        content: 'Não deve sair',
        isActive: true,
      })
      .returning()
    const legacyOptOutLead = await insertLead({
      phone: TEST_PHONE_ALT,
      transactionId: 'HP-CRN-4-LEG',
      whatsappConsentStatus: 'opted_out',
      botPaused: true,
      botPausedBy: 'optout_whatsapp',
    })
    const [legacyJob] = await harness.db
      .insert(schema.messageJobs)
      .values({
        leadId: legacyOptOutLead.id,
        messageId: msg.id,
        messageOrder: 1,
        scheduledFor: new Date(RUN_NOW.getTime() - MINUTE_MS),
        status: 'pending',
        checkBeforeSend: false,
      })
      .returning()

    // 2. Motor: lead da inscrição tem consent 'unknown', mas OUTRO lead em 12 dígitos tem 'opted_out'
    const { enrollmentId } = await enrollBoleto({
      mode: 'text',
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-CRN-4-AUTO' },
    })
    await insertLead({
      phone: '551199990001',
      transactionId: 'HP-CRN-4-OPTOUT-12',
      whatsappConsentStatus: 'opted_out',
    })

    const body = await callCron('GET')
    assert.equal(body.sent, 0)
    assert.equal(body.failed, 0)
    assert.equal(harness.sentWhatsAppCalls.length, 0)

    const [legacyAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob.id))
    assert.equal(legacyAfter.status, 'cancelled')
    assert.equal(legacyAfter.error, 'Lead com opt-out de WhatsApp antes do envio')

    const [enrAfter] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrollmentId))
    assert.equal(enrAfter.status, 'interrompida')
    assert.equal(enrAfter.stopReason, 'opt_out')

    const autoJobsAfter = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
    assert.equal(autoJobsAfter.length, 3)
    for (const j of autoJobsAfter) {
      assert.equal(j.status, 'cancelled')
      assert.ok(j.error?.startsWith('[opt_out]'))
    }
  })

  test('CRN-5: teto de 20 jobs do motor por execução devolve excedente a pending sem erro e não limita jobs legados', async () => {
    const { ruleId } = await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: 'text',
    })

    // 25 telefones distintos vencidos no motor (só 1 passo devido em T0+31min por inscrição)
    const dueAutoJobIds: number[] = []
    for (let i = 1; i <= 25; i++) {
      const phone = `551199999${String(1000 + i).padStart(4, '0')}`
      const lead = await insertLead({
        phone,
        transactionId: `HP-CRN-5-${i}`,
      })
      const out = await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      })
      assert.equal(out.status, 'inscrito')
      if (out.status !== 'inscrito') throw new Error('falha na inscrição')
      const [firstJob] = await harness.db
        .select()
        .from(schema.messageJobs)
        .where(eq(schema.messageJobs.automationEnrollmentId, out.enrollmentId))
        .orderBy(asc(schema.messageJobs.id))
        .limit(1)
      dueAutoJobIds.push(firstJob.id)
    }

    // Mais 2 jobs legados vencidos na mesma execução (não podem contar no teto do motor)
    const [seq] = await harness.db
      .insert(schema.recoverySequences)
      .values({ companyId: COMPANY_A.id, eventType: 'boleto', name: 'Seq Legada 5', isActive: true })
      .returning()
    const [seqMsg] = await harness.db
      .insert(schema.sequenceMessages)
      .values({
        sequenceId: seq.id,
        order: 1,
        delayMinutes: 0,
        messageType: 'text',
        content: 'Legado {primeiro_nome}',
        isActive: true,
      })
      .returning()
    const legacyIds: number[] = []
    for (let i = 1; i <= 2; i++) {
      const legLead = await insertLead({
        phone: `551198888${String(2000 + i).padStart(4, '0')}`,
        transactionId: `HP-CRN-5-LEG-${i}`,
      })
      const [legJob] = await harness.db
        .insert(schema.messageJobs)
        .values({
          leadId: legLead.id,
          messageId: seqMsg.id,
          messageOrder: 1,
          scheduledFor: new Date(RUN_NOW.getTime() - MINUTE_MS),
          status: 'pending',
          checkBeforeSend: false,
        })
        .returning()
      legacyIds.push(legJob.id)
    }

    const body = await callCron('GET')
    assert.equal(body.processed, 27)
    assert.equal(body.sent, MAX_AUTOMATION_JOBS_PER_RUN + 2)
    assert.equal(body.failed, 0)
    assert.equal(harness.sentWhatsAppCalls.length, MAX_AUTOMATION_JOBS_PER_RUN + 2)

    const dueAutoRows = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationRuleId, ruleId))
    const targetDueRows = dueAutoRows.filter(row => dueAutoJobIds.includes(row.id))
    const sentDue = targetDueRows.filter(row => row.status === 'sent')
    const overflowDue = targetDueRows.filter(row => row.status === 'pending')

    assert.equal(sentDue.length, MAX_AUTOMATION_JOBS_PER_RUN)
    assert.equal(overflowDue.length, 5)
    for (const row of overflowDue) {
      assert.equal(row.processingStartedAt, null)
      assert.equal(row.error, null)
    }

    for (const legId of legacyIds) {
      const [legRow] = await harness.db
        .select()
        .from(schema.messageJobs)
        .where(eq(schema.messageJobs.id, legId))
      assert.equal(legRow.status, 'sent')
    }
  })

  test('CRN-6: 429 reagenda o job com retryCount + 1 e ativa cooldown para o segundo job do mesmo número Meta', async () => {
    await harness.db
      .update(schema.settings)
      .set({ whatsappProvider: 'meta', metaPhoneNumberId: 'meta-phone-429' })
      .where(eq(schema.settings.companyId, COMPANY_A.id))
    await harness.db.insert(schema.metaMessageTemplates).values({
      companyId: COMPANY_A.id,
      name: 'boleto_lembrete_1',
      language: 'pt_BR',
      category: 'UTILITY',
      status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Oi {{1}}, seu boleto está aqui: {{2}}' }],
    })

    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: 'template',
    })
    const lead1 = await insertLead({ phone: TEST_PHONE, transactionId: 'HP-CRN-6-A' })
    const lead2 = await insertLead({ phone: TEST_PHONE_ALT, transactionId: 'HP-CRN-6-B' })

    const e1 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead1,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    const e2 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead2,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(e1.status, 'inscrito')
    assert.equal(e2.status, 'inscrito')
    if (e1.status !== 'inscrito' || e2.status !== 'inscrito') throw new Error('falha inscrição')

    const retryAfterMs = 120_000
    harness.setSendWhatsAppHandler(async () => {
      const err = Object.assign(new Error('Meta rate limit 429'), {
        status: 429,
        retryAfterMs,
      })
      throw err
    })

    const body = await callCron('GET')
    assert.equal(body.processed, 2)
    assert.equal(body.sent, 0)
    assert.equal(body.failed, 0)
    // O segundo job foi bloqueado pelo cooldown em memória sem chamar o provedor de novo
    assert.equal(harness.sentWhatsAppCalls.length, 1)

    const [j1] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, e1.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
      .limit(1)
    const [j2] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, e2.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
      .limit(1)

    const expectedRetryAt = new Date(RUN_NOW.getTime() + retryAfterMs).toISOString()
    const rateLimitedJob = j1.retryCount === 1 ? j1 : j2
    const cooledDownJob = j1.retryCount === 1 ? j2 : j1

    assert.equal(rateLimitedJob.status, 'pending')
    assert.equal(rateLimitedJob.retryCount, 1)
    assert.equal(rateLimitedJob.scheduledFor.toISOString(), expectedRetryAt)
    assert.equal(rateLimitedJob.processingStartedAt, null)

    assert.equal(cooledDownJob.status, 'pending')
    assert.equal(cooledDownJob.retryCount, 0)
    assert.equal(cooledDownJob.scheduledFor.toISOString(), expectedRetryAt)
    assert.ok(cooledDownJob.error?.includes('Cooldown ativo'))
    assert.equal(cooledDownJob.processingStartedAt, null)

    const [cooldownRow] = await harness.db
      .select()
      .from(schema.massDispatchPhoneCooldowns)
      .where(eq(schema.massDispatchPhoneCooldowns.metaPhoneNumberId, 'meta-phone-429'))
    assert.ok(cooldownRow)
    assert.equal(cooldownRow.cooldownUntil.toISOString(), expectedRetryAt)
  })

  test('CRN-7: falha comum do provedor marca job como failed, finaliza inscrição se era o último e não afeta outros jobs', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: 'text',
    })
    const leadFail = await insertLead({ phone: TEST_PHONE, transactionId: 'HP-CRN-7-FAIL' })
    const leadOk = await insertLead({ phone: TEST_PHONE_ALT, transactionId: 'HP-CRN-7-OK' })

    const enrFail = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: leadFail,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    const enrOk = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: leadOk,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(enrFail.status, 'inscrito')
    assert.equal(enrOk.status, 'inscrito')
    if (enrFail.status !== 'inscrito' || enrOk.status !== 'inscrito') throw new Error('falha')

    // Deixa apenas o passo 1 pendente em enrFail para provar que a inscrição finaliza quando o último falha
    const failJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrFail.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'cancelled', error: '[substituida] passo removido no teste' })
      .where(eq(schema.messageJobs.id, failJobs[1].id))
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'cancelled', error: '[substituida] passo removido no teste' })
      .where(eq(schema.messageJobs.id, failJobs[2].id))

    harness.setSendWhatsAppHandler(async phone => {
      if (phone === TEST_PHONE) throw new Error('Erro 500 do provedor')
      return `wamid.ok.${++wamidSeq}`
    })

    const body = await callCron('GET')
    assert.equal(body.processed, 2)
    assert.equal(body.sent, 1)
    assert.equal(body.failed, 1)

    const [failedJob] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, failJobs[0].id))
    assert.equal(failedJob.status, 'failed')
    assert.ok(failedJob.error?.includes('Erro 500 do provedor'))
    assert.equal(failedJob.processingStartedAt, null)

    const [enrFailAfter] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrFail.enrollmentId))
    assert.equal(enrFailAfter.status, 'concluida')

    const okJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.automationEnrollmentId, enrOk.enrollmentId))
      .orderBy(asc(schema.messageJobs.id))
    assert.equal(okJobs[0].status, 'sent')
    assert.equal(okJobs[1].status, 'pending')
    assert.equal(okJobs[2].status, 'pending')
  })

  test('CRN-8: nenhum job permanece em processing combinando send, defer, cancel e failed na mesma rodada', async () => {
    await seedBoletoRuleFixture(harness.pg, {
      companyId: COMPANY_A.id,
      mode: 'text',
    })

    // 1. Send normal
    const leadSend = await insertLead({ phone: '5511999990011', transactionId: 'HP-CRN-8-SEND' })
    // 2. Cancel por variável sem valor
    const leadCancel = await insertLead({
      phone: '5511999990012',
      transactionId: 'HP-CRN-8-CANCEL',
      boletoUrl: null,
    })
    // 3. Fail no provedor
    const leadFail = await insertLead({ phone: '5511999990013', transactionId: 'HP-CRN-8-FAIL' })

    for (const lead of [leadSend, leadCancel, leadFail]) {
      const out = await enrollMod.enrollFromHotmartEvent({
        company: COMPANY_A,
        lead,
        trigger: 'boleto_gerado',
        legacySequenceMatched: false,
        now: new Date(TEST_T0.getTime() + 10_000),
      })
      assert.equal(out.status, 'inscrito')
    }

    // Força também o passo 2 do leadSend a estar vencido para exercitar defer ('aguardando_passo_anterior')
    const sendJobs = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.leadId, leadSend.id))
      .orderBy(asc(schema.messageJobs.id))
    await harness.db
      .update(schema.messageJobs)
      .set({ scheduledFor: new Date(RUN_NOW.getTime() - MINUTE_MS) })
      .where(eq(schema.messageJobs.id, sendJobs[1].id))

    harness.setSendWhatsAppHandler(async phone => {
      if (phone === '5511999990013') throw new Error('Falha transitória')
      return `wamid.crn8.${++wamidSeq}`
    })

    const body = await callCron('GET')
    assert.equal(body.processed, 4)
    assert.equal(body.sent, 1)
    assert.equal(body.failed, 1)

    const allJobs = await harness.db.select().from(schema.messageJobs)
    assert.equal(
      allJobs.filter(j => j.status === 'processing').length,
      0,
      'nenhum job pode ficar em processing',
    )
    assert.equal(
      allJobs.filter(j => j.processingStartedAt !== null).length,
      0,
      'nenhum job pode manter processingStartedAt preenchido',
    )
  })

  test('CRN-9: motor desligado cancela job do motor com [motor_desligado] e mantém envio normal de jobs legados', async () => {
    const { jobs: autoJobs, enrollmentId } = await enrollBoleto({
      mode: 'text',
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-CRN-9-AUTO' },
    })

    // Job legado na mesma execução
    const [seq] = await harness.db
      .insert(schema.recoverySequences)
      .values({ companyId: COMPANY_A.id, eventType: 'boleto', name: 'Seq Legada 9', isActive: true })
      .returning()
    const [msg] = await harness.db
      .insert(schema.sequenceMessages)
      .values({
        sequenceId: seq.id,
        order: 1,
        delayMinutes: 0,
        messageType: 'text',
        content: 'Legado ativo para {primeiro_nome}',
        isActive: true,
      })
      .returning()
    const legacyLead = await insertLead({ phone: TEST_PHONE_ALT, transactionId: 'HP-CRN-9-LEG' })
    const [legacyJob] = await harness.db
      .insert(schema.messageJobs)
      .values({
        leadId: legacyLead.id,
        messageId: msg.id,
        messageOrder: 1,
        scheduledFor: new Date(RUN_NOW.getTime() - MINUTE_MS),
        status: 'pending',
        checkBeforeSend: false,
      })
      .returning()

    // Desliga o motor (variável vazia) antes de rodar o cron
    harness.setCompanyIdsEnv(undefined)

    const body = await callCron('GET')
    assert.equal(body.processed, 2)
    assert.equal(body.sent, 1)
    assert.equal(body.failed, 0)
    assert.equal(harness.sentWhatsAppCalls.length, 1)
    assert.equal(harness.sentWhatsAppCalls[0].phone, TEST_PHONE_ALT)

    const [autoAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, autoJobs[0].id))
    assert.equal(autoAfter.status, 'cancelled')
    assert.ok(autoAfter.error?.startsWith('[motor_desligado]'))
    assert.equal(autoAfter.processingStartedAt, null)

    // E.2 portão 1: motor_desligado não fecha a inscrição
    const [enrAfter] = await harness.db
      .select()
      .from(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrollmentId))
    assert.equal(enrAfter.status, 'ativa')

    const [legAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, legacyJob.id))
    assert.equal(legAfter.status, 'sent')
  })

  test('CRN-10: regra pausada entre agendamento e envio (pendente ou já em processing) cancela com [regra_inativa]', async () => {
    const { ruleId, jobs } = await enrollBoleto({
      mode: 'text',
      leadOverrides: { transactionId: 'HP-CRN-10' },
    })

    // Pausa a regra antes do cron rodar
    await harness.db
      .update(schema.automationRules)
      .set({ status: 'pausada', pausedAt: RUN_NOW })
      .where(eq(schema.automationRules.id, ruleId))

    const body = await callCron('GET')
    assert.equal(body.processed, 1)
    assert.equal(body.sent, 0)
    assert.equal(body.failed, 0)
    assert.equal(harness.sentWhatsAppCalls.length, 0)

    const [job1After] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, jobs[0].id))
    assert.equal(job1After.status, 'cancelled')
    assert.ok(job1After.error?.startsWith('[regra_inativa]'))

    // Subcaso: job já marcado 'processing' no momento da pausa -> releitura no portão 4 cancela e libera de processing
    const [job2Processing] = await harness.db
      .update(schema.messageJobs)
      .set({ status: 'processing', processingStartedAt: RUN_NOW })
      .where(eq(schema.messageJobs.id, jobs[1].id))
      .returning()

    const decision = await dispatchMod.evaluateAutomationJob({
      job: job2Processing,
      company: COMPANY_A,
      whatsappProvider: 'uazapi',
      availabilitySchedule: null,
      availabilityScheduleManual: null,
      nativeAvailabilitySchedule: null,
      blockedDates: new Set<string>(),
      lastInboundAt: null,
      now: RUN_NOW,
    })
    assert.equal(decision.action, 'cancel')
    if (decision.action !== 'cancel') throw new Error('esperado cancel')
    assert.equal(decision.code, 'regra_inativa')

    await dispatchMod.applyAutomationDecision(job2Processing, decision, RUN_NOW, COMPANY_A.id)
    const [job2After] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, jobs[1].id))
    assert.equal(job2After.status, 'cancelled')
    assert.ok(job2After.error?.startsWith('[regra_inativa]'))
    assert.equal(job2After.processingStartedAt, null)
  })

  test('CRN-11: job do motor com automation_enrollment_id nulo (inscrição apagada) cancela com [inscricao_inexistente] e nunca cai no caminho legado', async () => {
    const { enrollmentId, jobs } = await enrollBoleto({
      mode: 'text',
      leadOverrides: { transactionId: 'HP-CRN-11' },
    })

    // Apagar a inscrição dispara ON DELETE SET NULL em message_jobs.automation_enrollment_id
    await harness.db
      .delete(schema.automationEnrollments)
      .where(eq(schema.automationEnrollments.id, enrollmentId))

    const [jobBefore] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, jobs[0].id))
    assert.equal(jobBefore.jobType, AUTOMATION_JOB_TYPE)
    assert.equal(jobBefore.automationEnrollmentId, null)
    assert.equal(jobBefore.messageId, null)

    const body = await callCron('GET')
    assert.equal(body.processed, 1)
    assert.equal(body.sent, 0)
    assert.equal(body.failed, 0)
    assert.equal(harness.sentWhatsAppCalls.length, 0)

    const [jobAfter] = await harness.db
      .select()
      .from(schema.messageJobs)
      .where(eq(schema.messageJobs.id, jobs[0].id))
    assert.equal(jobAfter.status, 'cancelled')
    assert.ok(jobAfter.error?.startsWith('[inscricao_inexistente]'))
    assert.notEqual(jobAfter.error, 'Missing lead or message')
    assert.equal(jobAfter.processingStartedAt, null)
  })

  test('CRN-12: resposta do cron para execução só com jobs do motor mantém formato exato { processed, sent, failed } em GET e POST', async () => {
    await enrollBoleto({
      mode: 'text',
      leadOverrides: { phone: TEST_PHONE, transactionId: 'HP-CRN-12-GET' },
    })

    const getBody = await callCron('GET')
    assert.deepEqual(Object.keys(getBody).sort(), ['failed', 'processed', 'sent'])
    assert.deepEqual(getBody, { processed: 1, sent: 1, failed: 0 })

    // Segundo ciclo via POST com novo lead na mesma regra ativa
    const lead2 = await insertLead({ phone: TEST_PHONE_ALT, transactionId: 'HP-CRN-12-POST' })
    const out2 = await enrollMod.enrollFromHotmartEvent({
      company: COMPANY_A,
      lead: lead2,
      trigger: 'boleto_gerado',
      legacySequenceMatched: false,
      now: new Date(TEST_T0.getTime() + 10_000),
    })
    assert.equal(out2.status, 'inscrito')

    const postBody = await callCron('POST')
    assert.deepEqual(Object.keys(postBody).sort(), ['failed', 'processed', 'sent'])
    assert.deepEqual(postBody, { processed: 1, sent: 1, failed: 0 })
  })

  test('CRN-13: zero chamadas a fetch em todo o arquivo', async () => {
    await enrollBoleto({
      mode: 'text',
      leadOverrides: { transactionId: 'HP-CRN-13' },
    })
    const body = await callCron('GET')
    assert.equal(body.sent, 1)
    assert.equal(harness.fetchMock.mock.callCount(), 0)
  })
  test('CRN-14: applyAutomationDecision só fecha a inscrição dentro da própria empresa e nunca em empresa_divergente', async () => {
    const { enrollmentId, jobs } = await enrollBoleto({ mode: 'text', leadOverrides: { transactionId: 'HP-CRN-14' } })
    await harness.db
      .update(schema.messageJobs)
      .set({ status: 'cancelled' })
      .where(eq(schema.messageJobs.automationEnrollmentId, enrollmentId))
    const statusOf = async () =>
      (await harness.db.select().from(schema.automationEnrollments).where(eq(schema.automationEnrollments.id, enrollmentId)))[0].status
    const decisionOf = (code: 'regra_inativa' | 'empresa_divergente') =>
      ({ action: 'cancel' as const, code, reason: 'teste' })

    // Empresa errada no laço: o SQL filtra por company_id e não fecha.
    await dispatchMod.applyAutomationDecision(jobs[0], decisionOf('regra_inativa'), RUN_NOW, COMPANY_B.id)
    assert.equal(await statusOf(), 'ativa')
    // Mesmo com a empresa certa, empresa_divergente nunca fecha inscrição.
    await dispatchMod.applyAutomationDecision(jobs[0], decisionOf('empresa_divergente'), RUN_NOW, COMPANY_A.id)
    assert.equal(await statusOf(), 'ativa')
    // Caminho normal: empresa certa e outro código fecha.
    await dispatchMod.applyAutomationDecision(jobs[0], decisionOf('regra_inativa'), RUN_NOW, COMPANY_A.id)
    assert.notEqual(await statusOf(), 'ativa')
  })

  test('CRN-15: exceção do motor nunca leva telefone, texto ou parâmetros do SQL para o erro', () => {
    const vazamento = new Error('Failed query: insert into whatsapp_messages values ($1,$2)\nparams: 5511999990001,Oi Maria, seu boleto https://exemplo/b')
    assert.throws(
      () => dispatchMod.raiseSafeAutomationError(vazamento),
      (error: unknown) => {
        const message = (error as Error).message
        assert.ok(!message.includes('5511999990001'))
        assert.ok(!message.includes('Maria'))
        assert.ok(!message.includes('params'))
        return true
      },
    )
  })
})
