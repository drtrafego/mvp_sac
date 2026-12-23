import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { mock, test } from 'node:test'
import { NextRequest } from 'next/server'
import { eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'
import type { AiReplyDependencies } from '../src/lib/ai/ai-reply-flow'

async function main() {
  const fixture = await createSacTestDatabase([
    schema.companies,
    schema.settings,
    schema.recoveryLeads,
    schema.whatsappMessages,
    schema.messageJobs,
    schema.sacAuditEvents,
    schema.leadTags,
    schema.companyPauseSwitches,
  ])
  const { db, pg } = fixture

  const companyA = { id: 1, name: 'Empresa A', slug: 'empresa-a' }
  const companyB = { id: 2, name: 'Empresa B', slug: 'empresa-b' }
  let activeCompany = companyA

  mock.module('@/lib/db', {
    namedExports: {
      db,
      ensureMetaLeadFormsSettingsReady: async () => undefined,
    },
  })
  mock.module('@/lib/ai/ai-bridge', {
    namedExports: {
      gerarResposta: async () => ({ ok: true, resposta: { ok: true, status: 'ok', resposta: 'Resposta IA' } }),
    },
  })
  mock.module('@/lib/ai/bot-detector', {
    namedExports: {
      detectarBotDoOutroLado: () => ({ bot: false, sinais: [], pontos: 0, msgsLead: 1 }),
    },
  })
  mock.module('@/lib/outbound-send', {
    namedExports: {
      sendOutboundForLead: async () => ({ ok: true, status: 200, message: { id: 1, sendState: 'accepted' } }),
    },
  })
  mock.module('@/lib/agenda-autonomia', {
    namedExports: {
      marcarReuniao: async () => { throw new Error('proibido no teste') },
      remarcarReuniao: async () => { throw new Error('proibido no teste') },
      cancelarReuniao: async () => { throw new Error('proibido no teste') },
      buscarSlots: async () => { throw new Error('proibido no teste') },
    },
  })
  mock.module('@/lib/agent-auth', {
    namedExports: {
      authenticateAgentRequest: async (_req: NextRequest, idOrSlug?: string) => {
        const target = idOrSlug === companyB.slug || idOrSlug === String(companyB.id) ? companyB : companyA
        return {
          context: {
            company: target,
            isAdmin: true,
            isSuperAdmin: true,
            isAgentApiKey: true,
            agentId: 'luana',
            agentName: 'Luana',
          },
        }
      },
      logAgentActivity: async () => undefined,
    },
  })
  mock.module('@/lib/auth', {
    namedExports: {
      requireCompany: async () => activeCompany,
      getCurrentUser: async () => ({ id: 'u1', isAdmin: true, displayName: 'Admin', primaryEmail: 'admin@teste.local' }),
      getCompanyAccess: async () => ({ company: activeCompany, role: 'admin' }),
      forbiddenResponse: (msg: string) => new Response(JSON.stringify({ error: msg }), { status: 403 }),
    },
  })

  const {
    isPauseOverridableByExemption,
    getPauseExemption,
    setPauseSwitch,
  } = await import('../src/lib/bot-pause')
  const {
    AUTONOMIA_OPENING_ONLY_AGENT_KEY,
    AUTONOMIA_OPENING_PAUSE_REASON,
    createAiReplyHandler,
  } = await import('../src/lib/ai/ai-reply-flow')
  const { generateAndSendAiReply } = await import('../src/lib/ai-reply')
  const { OPT_OUT_TAG } = await import('../src/lib/opt-out-tag')
  const applyListRoute = await import('../src/app/api/v1/companies/[idOrSlug]/leads/tags/apply-list/route')
  const pauseChannelRoute = await import('../src/app/api/v1/companies/[idOrSlug]/pause-channel/route')
  const settingsRoute = await import('../src/app/api/settings/route')
  const v1SettingsRoute = await import('../src/app/api/v1/companies/[idOrSlug]/settings/route')
  const cli = await import('./aplicar-tag-lista')

  const reset = async () => {
    await pg.exec('TRUNCATE recovery_leads, whatsapp_messages, message_jobs, company_pause_switches, lead_tags, sac_audit_events RESTART IDENTITY')
    await db.update(schema.settings).set({ botPauseExemptTags: [], botPauseExemptSince: null })
  }

  try {
    await db.insert(schema.companies).values([companyA, companyB])
    await db.insert(schema.settings).values([
      { companyId: companyA.id, aiSystemPrompt: 'gate', aiAgentKey: 'autonomia' },
      { companyId: companyB.id, aiSystemPrompt: 'gate', aiAgentKey: 'autonomia' },
    ])

    await test('migração 0058 aplica de forma idempotente em tabela settings legada', async () => {
      const migrationSql = await readFile(resolve('drizzle/0058_bot_pause_exempt_tags.sql'), 'utf8')
      const { PGlite } = await import('@electric-sql/pglite')
      const isolated = new PGlite()
      try {
        await isolated.exec('CREATE TABLE public.settings (id serial PRIMARY KEY, company_id integer NOT NULL)')
        await isolated.exec('INSERT INTO public.settings (company_id) VALUES (1)')
        await isolated.exec(migrationSql)
        await isolated.exec(migrationSql)
        const { rows } = await isolated.query<{ bot_pause_exempt_tags: string[]; bot_pause_exempt_since: Date | null }>(
          'SELECT bot_pause_exempt_tags, bot_pause_exempt_since FROM public.settings WHERE company_id = 1',
        )
        assert.deepEqual(rows, [{ bot_pause_exempt_tags: [], bot_pause_exempt_since: null }])
      } finally {
        await isolated.close()
      }
    })

    await test('isPauseOverridableByExemption: true só para pausa de chave/abertura, false para todo o resto', () => {
      assert.equal(isPauseOverridableByExemption({ botPausedAll: true, botPausedBy: null }), true)
      assert.equal(isPauseOverridableByExemption({ botPausedAll: false, botPausedBy: 'auto (pausa geral ativa)' }), true)
      assert.equal(isPauseOverridableByExemption({ botPausedAll: false, botPausedBy: 'auto (canal whatsapp pausado)' }), true)
      assert.equal(isPauseOverridableByExemption({ botPausedAll: false, botPausedBy: AUTONOMIA_OPENING_PAUSE_REASON }), true)

      for (const reason of [
        null,
        undefined,
        'optout_whatsapp',
        'optout_email',
        'optout_instagram',
        'optout_manual',
        'revisao_possivel_optout',
        'tag:pessoa',
        'Atendente Maria',
        'Anti-loop (bot do outro lado detectado)',
        'IA (encerrou: cliente pediu humano)',
        'IA (funil pausado por pedido do usuário)',
      ]) {
        assert.equal(
          isPauseOverridableByExemption({ botPausedAll: false, botPausedBy: reason }),
          false,
          `deveria ser false para ${String(reason)}`,
        )
      }
    })

    await test('getPauseExemption: lista vazia, normalização sem remover acento, since, scope_channel, opt-out e isolamento', async () => {
      await reset()
      const [lead] = await db.insert(schema.recoveryLeads).values({
        companyId: companyA.id,
        phone: '5511999990001',
        channel: 'whatsapp',
        platform: 'sac',
        eventType: 'atendimento',
        whatsappConsentStatus: 'unknown',
      }).returning()

      // Sem configuração na empresa -> nunca isento
      await db.insert(schema.leadTags).values({ leadId: lead.id, tag: 'anuncio', createdBy: 'teste' })
      assert.deepEqual(
        await getPauseExemption({ companyId: companyA.id, leadId: lead.id, channel: 'whatsapp' }),
        { exempt: false, tag: null },
      )

      // Configura 'Anuncio' (normaliza para 'anuncio', não remove acento)
      await db.update(schema.settings)
        .set({ botPauseExemptTags: [' Anuncio '] })
        .where(eq(schema.settings.companyId, companyA.id))

      assert.deepEqual(
        await getPauseExemption({ companyId: companyA.id, leadId: lead.id, channel: 'whatsapp' }),
        { exempt: true, tag: 'anuncio' },
      )

      // Isolamento multi-tenant: mesma leadId sob empresa B não casa
      await db.update(schema.settings)
        .set({ botPauseExemptTags: ['anuncio'] })
        .where(eq(schema.settings.companyId, companyB.id))
      assert.deepEqual(
        await getPauseExemption({ companyId: companyB.id, leadId: lead.id, channel: 'whatsapp' }),
        { exempt: false, tag: null },
      )

      // Acento diferente: 'anúncio' != 'anuncio'
      await db.delete(schema.leadTags).where(eq(schema.leadTags.leadId, lead.id))
      await db.insert(schema.leadTags).values({ leadId: lead.id, tag: 'anúncio', createdBy: 'teste' })
      assert.deepEqual(
        await getPauseExemption({ companyId: companyA.id, leadId: lead.id, channel: 'whatsapp' }),
        { exempt: false, tag: null },
      )

      // scope_channel: tag só de email não isenta whatsapp
      await db.delete(schema.leadTags).where(eq(schema.leadTags.leadId, lead.id))
      await db.insert(schema.leadTags).values({ leadId: lead.id, tag: 'anuncio', scopeChannel: 'email', createdBy: 'teste' })
      assert.deepEqual(
        await getPauseExemption({ companyId: companyA.id, leadId: lead.id, channel: 'whatsapp' }),
        { exempt: false, tag: null },
      )
      assert.deepEqual(
        await getPauseExemption({ companyId: companyA.id, leadId: lead.id, channel: 'email' }),
        { exempt: true, tag: 'anuncio' },
      )

      // bot_pause_exempt_since filtra tags anteriores à data
      const oldDate = new Date('2026-12-01T10:00:00.000Z')
      const cutoffDate = new Date('2026-12-10T10:00:00.000Z')
      const newDate = new Date('2026-12-15T10:00:00.000Z')
      await db.delete(schema.leadTags).where(eq(schema.leadTags.leadId, lead.id))
      await db.insert(schema.leadTags).values({ leadId: lead.id, tag: 'anuncio', scopeChannel: null, createdAt: oldDate, createdBy: 'teste' })
      await db.update(schema.settings)
        .set({ botPauseExemptSince: cutoffDate })
        .where(eq(schema.settings.companyId, companyA.id))
      assert.deepEqual(
        await getPauseExemption({ companyId: companyA.id, leadId: lead.id, channel: 'whatsapp' }),
        { exempt: false, tag: null },
      )
      await db.delete(schema.leadTags).where(eq(schema.leadTags.leadId, lead.id))
      await db.insert(schema.leadTags).values({ leadId: lead.id, tag: 'anuncio', scopeChannel: null, createdAt: newDate, createdBy: 'teste' })
      assert.deepEqual(
        await getPauseExemption({ companyId: companyA.id, leadId: lead.id, channel: 'whatsapp' }),
        { exempt: true, tag: 'anuncio' },
      )

      // Opt-out por tag vence sempre
      await db.insert(schema.leadTags).values({ leadId: lead.id, tag: OPT_OUT_TAG, createdAt: newDate, createdBy: 'teste' })
      assert.deepEqual(
        await getPauseExemption({ companyId: companyA.id, leadId: lead.id, channel: 'whatsapp' }),
        { exempt: false, tag: null },
      )

      // Opt-out por whatsappConsentStatus vence sempre
      await db.delete(schema.leadTags).where(eq(schema.leadTags.tag, OPT_OUT_TAG))
      await db.update(schema.recoveryLeads)
        .set({ whatsappConsentStatus: 'opted_out' })
        .where(eq(schema.recoveryLeads.id, lead.id))
      assert.deepEqual(
        await getPauseExemption({ companyId: companyA.id, leadId: lead.id, channel: 'whatsapp' }),
        { exempt: false, tag: null },
      )
    })

    await test('ai-reply-flow: lead isento fura pausa geral/auto e abertura única, cacheia na entrada e revalida em controlAllowsEffects', async () => {
      type Lead = NonNullable<Awaited<ReturnType<AiReplyDependencies['readLead']>>>
      type Intent = NonNullable<Awaited<ReturnType<AiReplyDependencies['readIntent']>>>

      let lead = {
        id: 50,
        companyId: 7,
        phone: '5511988887777',
        name: 'Lead Isento',
        channel: 'whatsapp',
        botPaused: true,
        botPausedAll: true,
        botPausedBy: 'auto (pausa geral ativa)',
        botControlVersion: 1,
        aiScheduleState: null,
      } as Lead
      let exemptionState: { exempt: boolean; tag: string | null } = { exempt: true, tag: 'vip' }
      let exemptionCalls = 0
      let generateCalls = 0
      let transportCalls = 0
      const audits: Array<{ type: string; payload?: Record<string, unknown> }> = []

      const makeDeps = (overrides: Partial<AiReplyDependencies> = {}): AiReplyDependencies => ({
        acquireLock: async () => true,
        releaseLock: async () => undefined,
        readLead: async () => ({ ...lead }),
        isCompanyPaused: async () => true,
        readPauseExemption: async () => {
          exemptionCalls++
          return exemptionState
        },
        readConfig: async () => ({
          companyId: 7,
          aiSystemPrompt: 'gate',
          aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
        }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>,
        readCompany: async () => ({ id: 7, slug: 'autonomia' }) as Awaited<ReturnType<AiReplyDependencies['readCompany']>>,
        readHistory: async () => [{
          id: 900,
          direction: 'inbound',
          content: 'Oi, quero conversar',
          messageType: 'text',
          mediaUrl: null,
          sendState: null,
          externalId: null,
          createdAt: new Date('2026-12-20T12:00:00Z'),
        }],
        readIntent: async () => undefined,
        persistSchedule: async () => undefined,
        pauseIfUnchanged: async () => undefined,
        detectBot: () => ({ bot: false, sinais: [], pontos: 0, msgsLead: 1 }),
        generate: async () => {
          generateCalls++
          return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Olá, posso ajudar!' } }
        },
        executeAction: async opts => ({ textoVisivel: opts.textoVisivel, novoState: {} }),
        send: async input => {
          const allowed = !input.beforeTransport || await input.beforeTransport()
          if (!allowed) return { ok: false, status: 409, message: { id: 1, sendState: 'failed' } as Intent }
          transportCalls++
          return { ok: true, status: 200, message: { id: 1, sendState: 'accepted' } as Intent }
        },
        audit: async event => { audits.push({ type: event.type, payload: event.payload }) },
        ...overrides,
      })

      // 1) Lead isento: fura pausa do lead, pausa da empresa e abertura única
      await createAiReplyHandler(makeDeps())(50)
      assert.equal(generateCalls, 1)
      assert.equal(transportCalls, 1)
      // 1x na entrada (reaproveitada entre lead, company e opening gate) + 2x em controlAllowsEffects (pós-generate e beforeTransport)
      assert.equal(exemptionCalls, 3)
      assert.deepEqual(audits.slice(0, 2), [
        { type: 'ai_reply_pause_exempted', payload: { layer: 'lead', tag: 'vip' } },
        { type: 'ai_reply_pause_exempted', payload: { layer: 'company', tag: 'vip' } },
      ])

      // 2) Se a isenção cair durante a geração (tag removida / opt-out), controlAllowsEffects bloqueia envio
      exemptionCalls = 0
      generateCalls = 0
      transportCalls = 0
      audits.length = 0
      exemptionState = { exempt: true, tag: 'vip' }
      await createAiReplyHandler(makeDeps({
        generate: async () => {
          generateCalls++
          exemptionState = { exempt: false, tag: null }
          return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Não pode sair' } }
        },
      }))(50)
      assert.equal(generateCalls, 1)
      assert.equal(transportCalls, 0)

      // 3) Pausa manual (Operador) NÃO é overridable e nem consulta readPauseExemption
      exemptionCalls = 0
      generateCalls = 0
      transportCalls = 0
      exemptionState = { exempt: true, tag: 'vip' }
      lead = { ...lead, botPaused: true, botPausedAll: false, botPausedBy: 'Operador' }
      await createAiReplyHandler(makeDeps())(50)
      assert.equal(exemptionCalls, 0)
      assert.equal(generateCalls, 0)
      assert.equal(transportCalls, 0)

      // 4) Sem readPauseExemption configurada, pausa da empresa continua bloqueando como antes
      lead = { ...lead, botPaused: false, botPausedAll: false, botPausedBy: null }
      audits.length = 0
      await createAiReplyHandler(makeDeps({ readPauseExemption: undefined }))(50)
      assert.equal(generateCalls, 0)
      assert.equal(transportCalls, 0)
      assert.deepEqual(audits.map(a => a.type), ['ai_reply_skipped_company_pause'])
    })

    await test('pauseIfUnchanged real em ai-reply.ts consegue pausar lead isento por anti-loop/encerramento, mas não sobrescreve pausa manual', async () => {
      await reset()
      await db.update(schema.settings)
        .set({ botPauseExemptTags: ['vip'] })
        .where(eq(schema.settings.companyId, companyA.id))
      await setPauseSwitch({ companyId: companyA.id, scope: 'all', active: true, by: 'Admin' })

      const [exemptLead] = await db.insert(schema.recoveryLeads).values({
        companyId: companyA.id,
        phone: '5511988881111',
        channel: 'whatsapp',
        platform: 'sac',
        eventType: 'atendimento',
        botPaused: true,
        botPausedAll: true,
        botPausedBy: 'auto (pausa geral ativa)',
        botControlVersion: 1,
      }).returning()
      await db.insert(schema.leadTags).values({ leadId: exemptLead.id, tag: 'vip', createdBy: 'teste' })
      await db.insert(schema.whatsappMessages).values({
        companyId: companyA.id,
        leadId: exemptLead.id,
        phone: exemptLead.phone,
        channel: 'whatsapp',
        direction: 'inbound',
        content: 'Encerrar atendimento',
        messageType: 'text',
      })

      // Usa productionDependencies.pauseIfUnchanged e readPauseExemption reais contra o PGlite,
      // sobrescrevendo apenas generate/send para acionar encerrar=true.
      await generateAndSendAiReply(exemptLead.id, {
        generate: async () => ({
          ok: true,
          resposta: { ok: true, status: 'ok', resposta: 'Encerrado!', encerrar: { motivo: 'Humano solicitado' } },
        }),
        send: async input => {
          const allowed = !input.beforeTransport || await input.beforeTransport()
          return {
            ok: allowed,
            status: allowed ? 200 : 409,
            message: { id: 99, sendState: allowed ? 'accepted' : 'failed' } as never,
          }
        },
      })

      const [updated] = await db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, exemptLead.id))
      assert.equal(updated.botPaused, true)
      assert.equal(updated.botPausedAll, false)
      assert.equal(updated.botPausedBy, 'IA (encerrou: Humano solicitado)')
      assert.equal(updated.botControlVersion, 2)
    })

    await test('lead já existente pausado pelo UPDATE em massa de pause-channel com tag de exceção recebe resposta da IA', async () => {
      await reset()
      await db.update(schema.settings)
        .set({ botPauseExemptTags: ['vip'] })
        .where(eq(schema.settings.companyId, companyA.id))

      // Leads já existem ativos ANTES da ação em massa de pause-channel (não herdam da chave no INSERT).
      const [exemptLead] = await db.insert(schema.recoveryLeads).values({
        companyId: companyA.id,
        phone: '5511988882222',
        channel: 'whatsapp',
        platform: 'sac',
        eventType: 'atendimento',
        botPaused: false,
        botPausedAll: false,
      }).returning()
      const [regularLead] = await db.insert(schema.recoveryLeads).values({
        companyId: companyA.id,
        phone: '5511988883333',
        channel: 'whatsapp',
        platform: 'sac',
        eventType: 'atendimento',
        botPaused: false,
        botPausedAll: false,
      }).returning()

      await db.insert(schema.leadTags).values({ leadId: exemptLead.id, tag: 'vip', createdBy: 'teste' })
      await db.insert(schema.whatsappMessages).values([
        {
          companyId: companyA.id,
          leadId: exemptLead.id,
          phone: exemptLead.phone,
          channel: 'whatsapp',
          direction: 'inbound',
          content: 'Oi, tenho tag vip',
          messageType: 'text',
        },
        {
          companyId: companyA.id,
          leadId: regularLead.id,
          phone: regularLead.phone,
          channel: 'whatsapp',
          direction: 'inbound',
          content: 'Oi, sem tag vip',
          messageType: 'text',
        },
      ])

      // Executa o UPDATE em massa de POST /pause-channel
      const pauseRes = await pauseChannelRoute.POST(
        new NextRequest('http://localhost/api/v1/companies/empresa-a/pause-channel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'pause', channel: 'whatsapp', confirm: true, reason: 'teste qa' }),
        }),
        { params: Promise.resolve({ idOrSlug: companyA.slug }) },
      )
      assert.equal(pauseRes.status, 200)
      const pauseJson = await pauseRes.json()
      assert.equal(pauseJson.affected, 2)

      const [pausedExempt] = await db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, exemptLead.id))
      assert.equal(pausedExempt.botPaused, true)
      assert.equal(pausedExempt.botPausedAll, false)
      assert.equal(pausedExempt.botPausedChannel, 'whatsapp')
      assert.equal(pausedExempt.botPausedBy, 'auto (canal whatsapp pausado)')
      assert.equal(pausedExempt.lastActionBy, 'Luana (Agente IA)')
      assert.equal(isPauseOverridableByExemption(pausedExempt), true)

      let generateCalls = 0
      let transportCalls = 0
      const overrides: Partial<AiReplyDependencies> = {
        generate: async () => {
          generateCalls++
          return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Resposta para lead isento' } }
        },
        send: async input => {
          const allowed = !input.beforeTransport || await input.beforeTransport()
          if (allowed) transportCalls++
          return {
            ok: allowed,
            status: allowed ? 200 : 409,
            message: { id: 101, sendState: allowed ? 'accepted' : 'failed' } as never,
          }
        },
      }

      // Lead com tag de exceção: bot responde normalmente mesmo pausado pelo pause-channel
      await generateAndSendAiReply(exemptLead.id, overrides)
      assert.equal(generateCalls, 1)
      assert.equal(transportCalls, 1)

      const exemptAudits = await db.select().from(schema.sacAuditEvents).where(eq(schema.sacAuditEvents.leadId, exemptLead.id))
      assert.deepEqual(
        exemptAudits.slice(0, 2).map(a => ({ type: a.type, payload: a.payload })),
        [
          { type: 'ai_reply_pause_exempted', payload: { layer: 'lead', tag: 'vip' } },
          { type: 'ai_reply_pause_exempted', payload: { layer: 'company', tag: 'vip' } },
        ],
      )
      assert.equal(exemptAudits.some(a => a.type === 'ai_reply_sent'), true)

      // Lead sem tag de exceção continua bloqueado pela pausa em massa do canal
      generateCalls = 0
      transportCalls = 0
      await generateAndSendAiReply(regularLead.id, overrides)
      assert.equal(generateCalls, 0)
      assert.equal(transportCalls, 0)
    })

    await test('PUT /api/settings e PATCH /api/v1/companies/.../settings não apagam bot_pause_exempt_tags/since', async () => {
      await reset()
      const since = new Date('2026-12-20T00:00:00.000Z')
      await db.update(schema.settings)
        .set({ botPauseExemptTags: ['campanha_x', 'vip'], botPauseExemptSince: since })
        .where(eq(schema.settings.companyId, companyA.id))

      activeCompany = companyA
      const putRes = await settingsRoute.PUT(new NextRequest('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ notificationPhone: '5511999998888' }),
      }))
      assert.equal(putRes.status, 200)

      const patchRes = await v1SettingsRoute.PATCH(new NextRequest('http://localhost/api/v1/companies/empresa-a/settings', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ notificationPhone: '5511977776666' }),
      }), { params: Promise.resolve({ idOrSlug: companyA.slug }) })
      assert.equal(patchRes.status, 200)

      const [row] = await db.select().from(schema.settings).where(eq(schema.settings.companyId, companyA.id))
      assert.deepEqual(row.botPauseExemptTags, ['campanha_x', 'vip'])
      assert.equal(row.botPauseExemptSince?.toISOString(), since.toISOString())
    })

    await test('POST /api/v1/companies/[idOrSlug]/leads/tags/apply-list: dryRun, matching de telefone/email, idempotência, createMissing e auditoria sem PII', async () => {
      await reset()
      const paramsA = { params: Promise.resolve({ idOrSlug: companyA.slug }) }
      const call = (body: unknown) => applyListRoute.POST(new NextRequest('http://localhost/api/v1/companies/empresa-a/leads/tags/apply-list', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }), paramsA)

      // Validação Zod
      assert.equal((await call({ tag: 'teste' })).status, 400)
      assert.equal((await call({ tag: '   ', phones: ['5511999990001'] })).status, 400)
      assert.equal((await call({ tag: 'a'.repeat(51), phones: ['5511999990001'] })).status, 400)

      // Tags de opt-out (e variações reconhecidas por isOptOutTag) são recusadas com 400
      for (const optOutInput of [OPT_OUT_TAG, 'Nao receber mais', 'NÃO  receber mais.', 'naoenviar', 'NAOENVIAR']) {
        for (const dryRun of [true, false]) {
          const optOutRes = await call({ tag: optOutInput, phones: ['5511999990001'], dryRun })
          assert.equal(optOutRes.status, 400, `deveria recusar tag de opt-out "${optOutInput}" (dryRun=${dryRun})`)
          const optOutJson = await optOutRes.json()
          assert.match(String(optOutJson.error), /opt-out/i)
        }
      }
      assert.equal((await db.select().from(schema.leadTags)).length, 0)
      assert.equal((await db.select().from(schema.sacAuditEvents)).length, 0)

      // Leads existentes: um salvo sem o 9 (551199990001 -> 12 dígitos), outro salvo sem 55, outro só email, e um da empresa B
      const [leadSem9] = await db.insert(schema.recoveryLeads).values({
        companyId: companyA.id, phone: '551199990001', channel: 'whatsapp', platform: 'sac', eventType: 'atendimento',
      }).returning()
      const [leadSem55] = await db.insert(schema.recoveryLeads).values({
        companyId: companyA.id, phone: '11988887777', channel: 'whatsapp', platform: 'sac', eventType: 'atendimento',
      }).returning()
      const [leadEmail] = await db.insert(schema.recoveryLeads).values({
        companyId: companyA.id, phone: 'email:cliente@exemplo.com', email: 'Cliente@Exemplo.com', channel: 'email', platform: 'sac', eventType: 'atendimento',
      }).returning()
      const [leadEmpresaB] = await db.insert(schema.recoveryLeads).values({
        companyId: companyB.id, phone: '5511977776666', channel: 'whatsapp', platform: 'sac', eventType: 'atendimento',
      }).returning()

      // dryRun=true (default): não escreve nada no banco
      const dryRes = await call({
        tag: ' Campanha_Dez ',
        phones: [
          '(11) 99999-0001',   // casa com leadSem9 (551199990001)
          '5511999990001',     // duplicado do anterior
          '+55 11 98888-7777', // casa com leadSem55 (11988887777)
          '5511977776666',     // só existe na empresa B -> semLead na empresa A
          '123',               // inválido
        ],
        emails: [
          'CLIENTE@EXEMPLO.COM', // casa com leadEmail
          'email-invalido',      // inválido
          'novo@exemplo.com',    // semLead
        ],
      })
      assert.equal(dryRes.status, 200)
      const dryJson = await dryRes.json()
      assert.equal(dryJson.dryRun, true)
      assert.equal(dryJson.tag, 'campanha_dez')
      assert.equal(dryJson.semLeadLista, undefined)
      assert.deepEqual(dryJson.counts, {
        recebidos: 8,
        invalidos: 2,
        duplicados: 1,
        encontrados: 3,
        tagsNovas: 3,
        tagsJaExistentes: 0,
        leadsCriados: 0,
        semLead: 2,
      })
      assert.equal((await db.select().from(schema.leadTags)).length, 0, 'dryRun não grava tags')
      assert.equal((await db.select().from(schema.sacAuditEvents)).length, 0, 'dryRun não grava auditoria')

      // dryRun=false, createMissing=false
      const applyRes = await call({
        tag: 'Campanha_Dez',
        phones: ['(11) 99999-0001', '5511999990001', '+55 11 98888-7777', '5511977776666', '123'],
        emails: ['CLIENTE@EXEMPLO.COM', 'email-invalido', 'novo@exemplo.com'],
        dryRun: false,
      })
      assert.equal(applyRes.status, 200)
      const applyJson = await applyRes.json()
      assert.equal(applyJson.dryRun, false)
      assert.deepEqual(applyJson.counts, {
        recebidos: 8,
        invalidos: 2,
        duplicados: 1,
        encontrados: 3,
        tagsNovas: 3,
        tagsJaExistentes: 0,
        leadsCriados: 0,
        semLead: 2,
      })
      assert.deepEqual(applyJson.semLeadLista, ['5511977776666', 'novo@exemplo.com'])

      const appliedTags = await db.select().from(schema.leadTags)
      assert.deepEqual(appliedTags.map(t => t.leadId).sort((a, b) => a - b), [leadSem9.id, leadSem55.id, leadEmail.id].sort((a, b) => a - b))
      assert.ok(appliedTags.every(t => t.tag === 'campanha_dez' && t.scopeChannel === null && t.createdBy === 'lista:luana'))
      assert.equal(appliedTags.some(t => t.leadId === leadEmpresaB.id), false, 'empresa B intocada')

      // Auditoria sem PII
      const audits = await db.select().from(schema.sacAuditEvents)
      assert.equal(audits.length, 1)
      assert.equal(audits[0].type, 'lead_tags_list_applied')
      const auditText = JSON.stringify(audits[0].payload)
      assert.equal(auditText.includes('99999'), false, 'payload de auditoria nunca contém telefone')
      assert.equal(auditText.includes('exemplo.com'), false, 'payload de auditoria nunca contém e-mail')

      // Idempotência: rodar de novo não duplica
      const secondRes = await call({
        tag: 'campanha_dez',
        phones: ['5511999990001'],
        emails: ['cliente@exemplo.com'],
        dryRun: false,
      })
      const secondJson = await secondRes.json()
      assert.equal(secondJson.counts.tagsNovas, 0)
      assert.equal(secondJson.counts.tagsJaExistentes, 2)
      assert.equal((await db.select().from(schema.leadTags)).length, 3)

      // createMissing=true com pausa geral ativa: cria leads WhatsApp e Email herdando pausa, sem mensagens nem jobs
      await setPauseSwitch({ companyId: companyA.id, scope: 'all', active: true, by: 'Admin' })
      const createRes = await call({
        tag: 'campanha_dez',
        phones: ['(11) 96666-5555'],
        emails: ['novo@exemplo.com'],
        createMissing: true,
        source: 'lista_gastao_dez',
        dryRun: false,
      })
      assert.equal(createRes.status, 200)
      const createJson = await createRes.json()
      assert.equal(createJson.counts.leadsCriados, 2)
      assert.equal(createJson.counts.tagsNovas, 2)
      assert.equal(createJson.counts.semLead, 0)

      const createdWa = (await db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.phone, '5511966665555')))[0]
      assert.ok(createdWa)
      assert.equal(createdWa.channel, 'whatsapp')
      assert.equal(createdWa.trackingSource, 'lista_gastao_dez')
      assert.equal(createdWa.botPaused, true)
      assert.equal(createdWa.botPausedAll, true)

      const createdEmail = (await db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.phone, 'email:novo@exemplo.com')))[0]
      assert.ok(createdEmail)
      assert.equal(createdEmail.channel, 'email')
      assert.equal(createdEmail.email, 'novo@exemplo.com')
      assert.equal(createdEmail.trackingSource, 'lista_gastao_dez')
      assert.equal(createdEmail.botPaused, true)
      assert.equal(createdEmail.botPausedAll, true)

      assert.equal((await db.select().from(schema.whatsappMessages)).length, 0, 'nunca envia mensagem')
      assert.equal((await db.select().from(schema.messageJobs)).length, 0, 'nunca enfileira job')
    })

    await test('script CLI scripts/aplicar-tag-lista.ts monta requisições dryRun e apply corretamente', () => {
      const env = { SAC_API_BASE_URL: 'https://sac.exemplo/', SAC_API_KEY: 'chave-teste' }
      const dryOpts = cli.parseApplyTagListArgs(['--company', 'autonomia', '--tag', 'vip', '--file', 'lista.txt'], env)
      assert.equal(dryOpts.apply, false)
      assert.equal(dryOpts.emails, false)
      assert.equal(dryOpts.createMissing, false)

      const dryReq = cli.buildApplyTagListRequest(dryOpts, cli.parseListFileContent('# comentario\n5511999998888\n\n5511988887777\n'))
      assert.equal(dryReq.url, 'https://sac.exemplo/api/v1/companies/autonomia/leads/tags/apply-list')
      assert.deepEqual(JSON.parse(String(dryReq.init.body)), {
        tag: 'vip',
        phones: ['5511999998888', '5511988887777'],
        createMissing: false,
        dryRun: true,
      })

      const applyOpts = cli.parseApplyTagListArgs(
        ['--company', '1', '--tag', 'vip', '--file', 'emails.txt', '--emails', '--create-missing', '--apply'],
        env,
      )
      const applyReq = cli.buildApplyTagListRequest(applyOpts, ['a@b.com'])
      assert.deepEqual(JSON.parse(String(applyReq.init.body)), {
        tag: 'vip',
        emails: ['a@b.com'],
        createMissing: true,
        dryRun: false,
      })
    })
  } finally {
    await fixture.close()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
