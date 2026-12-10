// Ordem do dono (Gastão, 10/12/2026): "nenhuma outra funcionalidade do SAC deve estar integrada nesse Pausar tudo".
// A chave company_pause_switches ("Pausar tudo" e "Pausar canal") vale só para o bot de IA. Este teste prova, para as duas
// regras determinísticas do Instagram que ainda liam a chave (Direct por palavra-chave e gate de seguidor / follow-check):
//   1. com a chave LIGADA a regra por palavra-chave e o follow-check (liberação e reforço) ENVIAM, em qualquer empresa;
//   2. a chave ligada no MEIO da consulta de seguidor também não segura o envio;
//   3. as travas que não são a chave continuam bloqueando: opt-out, anti-loop, tag pessoa e pausa individual de atendente;
//   4. o bot de IA continua respeitando a chave: isBotBlocked bloqueia e a IA não responde no webhook;
//   5. a pausa gravada pela PRÓPRIA IA ('IA (encerrou...)', com canal gravado) NÃO é tratada como "da chave" no gate: ele segue preso
//      como em origin/main; o Direct por palavra-chave não muda (QA2, achado B1).
// PGlite descartável, transporte Graph interceptado, nenhuma chamada real.

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mock, test } from 'node:test'
import { NextRequest, NextResponse } from 'next/server'
import { and, eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

const APP_SECRET = 'segredo-local-direct-followcheck'
const IG_ACCOUNT = 'ACCOUNT_ISABELA_TESTE'
const GATE_TEXT = 'Conteúdo liberado depois de seguir'
const DIRECT_TEXT = 'Resposta da palavra-chave no Direct'

async function main() {
  const fixture = await createSacTestDatabase([
    schema.companies, schema.settings, schema.recoveryLeads, schema.whatsappMessages,
    schema.messageJobs, schema.sacAuditEvents, schema.leadTags,
    schema.instagramCommentAutomations, schema.instagramCommentLogs, schema.companyPauseSwitches, schema.webhookReceived, schema.instagramInboundTagRules,
  ])
  const { db, pg } = fixture

  const directMessages: Array<{ recipientId: string; text?: string }> = []
  const followChecks: string[] = []
  const aiReplies: number[] = []
  let follows = true
  let duringFollowCheck: (() => Promise<void>) | null = null
  let afterPromise: Promise<unknown> | undefined

  mock.method(globalThis, 'fetch', async () => { throw new Error('Rede proibida no teste') })
  mock.module('@/lib/db', { namedExports: { db } })
  mock.module('next/server', {
    namedExports: { NextRequest, NextResponse, after: (fn: () => unknown) => { afterPromise = Promise.resolve().then(fn) } },
  })
  mock.module('@/lib/nao-responder', { namedExports: { notifyNaoResponder: async () => ({ ok: true }) } })
  mock.module('@/lib/leads', { namedExports: { markLeadContacted: async () => undefined } })
  mock.module('@/lib/ai-reply', { namedExports: { generateAndSendAiReply: async (leadId: number) => { aiReplies.push(leadId) } } })
  mock.module('@/lib/instagram', {
    namedExports: {
      sendInstagramPrivateReply: async () => ({ ok: true, messageId: 'mid_private' }),
      sendInstagramMessage: async (p: { recipientId: string; text?: string }) => {
        directMessages.push(p)
        return { ok: true, messageId: `dm_${directMessages.length}` }
      },
      checkInstagramUserFollowsBusiness: async (p: { igsid: string }) => {
        followChecks.push(p.igsid)
        if (duringFollowCheck) await duringFollowCheck()
        return { ok: true, follows }
      },
      replyInstagramCommentPublic: async () => ({ ok: true }),
      hideInstagramComment: async () => ({ ok: true }),
      getInstagramCommentCreatedAt: async () => ({ ok: true, createdAt: new Date() }),
      fetchInstagramUserProfile: async () => ({ ok: false }),
    },
  })

  const { processInstagramDirectKeyword, handleFollowCheckReply } = await import('../src/lib/instagram-comment-processor')
  const { POST: instagramWebhookPost } = await import('../src/app/api/webhooks/instagram/[slug]/route')
  const { setPauseSwitch, isBotBlocked } = await import('../src/lib/bot-pause')
  const { captureInstagramInboundInteraction } = await import('../src/lib/instagram-inbound-tags')

  const isabela = { id: 2, name: 'Isabela', slug: 'isabela-fanini' }
  const outra = { id: 3, name: 'Outra Empresa', slug: 'outra-empresa' }

  const leadByPhone = async (phone: string) => (await db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.phone, phone)))[0]
  const reset = async () => {
    await pg.exec('TRUNCATE recovery_leads, whatsapp_messages, instagram_comment_logs, company_pause_switches, lead_tags, sac_audit_events RESTART IDENTITY')
    directMessages.length = 0; followChecks.length = 0; aiReplies.length = 0
    follows = true; duringFollowCheck = null
  }
  const direct = (companyId: number, senderId: string, messageId: string, text = 'quero a chave-direct') =>
    processInstagramDirectKeyword({ companyId, senderId, messageId, text, messageCreatedAt: new Date() })
  const gateRule = async (companyId: number) =>
    (await db.select().from(schema.instagramCommentAutomations).where(and(
      eq(schema.instagramCommentAutomations.companyId, companyId), eq(schema.instagramCommentAutomations.name, 'GATE'),
    )))[0]
  // Cria o lead pelo caminho real do webhook (herda a pausa da chave, se ligada) e deixa o gate pendente.
  const pendingGateLead = async (companyId: number, igsid: string) => {
    await captureInstagramInboundInteraction({ companyId, instagramUserId: igsid, username: `user${igsid}`, interaction: 'direct' })
    const rule = await gateRule(companyId)
    await db.update(schema.recoveryLeads).set({ pendingFollowCheckAutomationId: rule.id, pendingFollowCheckAttempts: 0 })
      .where(eq(schema.recoveryLeads.phone, `ig_${igsid}`))
    const lead = await leadByPhone(`ig_${igsid}`)
    return { lead, args: { companyId, leadId: lead.id, igsid, automationId: rule.id } }
  }
  const pauseLead = (phone: string, companyId: number, fields: Partial<typeof schema.recoveryLeads.$inferInsert>) =>
    db.insert(schema.recoveryLeads).values({
      companyId, platform: 'instagram', channel: 'instagram', eventType: 'instagram_direct', phone, name: phone,
      status: 'in_conversation', botPaused: true, botPausedAt: new Date(), ...fields,
    })
  const webhookDm = async (igsid: string, text: string, mid: string, slug = isabela.slug) => {
    const raw = JSON.stringify({ object: 'instagram', entry: [{ id: IG_ACCOUNT, messaging: [{ sender: { id: igsid }, recipient: { id: IG_ACCOUNT }, message: { mid, text } }] }] })
    const res = await instagramWebhookPost(new NextRequest(`https://sac.example.com/api/webhooks/instagram/${slug}`, {
      method: 'POST', body: raw,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + createHmac('sha256', APP_SECRET).update(raw).digest('hex') },
    }), { params: Promise.resolve({ slug }) })
    await afterPromise
    afterPromise = undefined
    return res
  }

  try {
    await db.insert(schema.companies).values([isabela, outra])
    for (const c of [isabela, outra]) {
      await db.insert(schema.settings).values({
        companyId: c.id, instagramUsername: `conta${c.id}`, instagramAccessToken: 'fake',
        instagramAccountId: c.id === isabela.id ? IG_ACCOUNT : `${IG_ACCOUNT}_OUTRA`, instagramAppSecret: APP_SECRET,
      })
      await db.insert(schema.instagramCommentAutomations).values([
        { companyId: c.id, name: 'DIRECT', triggerType: 'direct', keywords: 'chave-direct', matchType: 'contains', dmMessage: DIRECT_TEXT, isActive: true, requireFollowCheck: false },
        { companyId: c.id, name: 'GATE', triggerType: 'comment', keywords: 'gate', matchType: 'contains', dmMessage: GATE_TEXT, isActive: true, requireFollowCheck: true },
      ])
    }

    await test('(1) "Pausar tudo" ligado: a regra por palavra-chave no Direct ENVIA (Isabela e outra empresa) e o lead segue pausado para o bot', async () => {
      for (const [index, company] of [isabela, outra].entries()) {
        await reset()
        await setPauseSwitch({ companyId: company.id, scope: 'all', active: true, by: 'Gastão' })
        const senderId = `100${index}`
        await captureInstagramInboundInteraction({ companyId: company.id, instagramUserId: senderId, username: `user${senderId}`, interaction: 'direct' })
        const lead = await leadByPhone(`ig_${senderId}`)
        assert.equal(lead.botPaused, true, 'controle: o lead nasce pausado pela chave')
        assert.equal(lead.botPausedBy, 'auto (pausa geral ativa)')

        const result = await direct(company.id, senderId, `d_all_${senderId}`)
        assert.equal(result.status, 'sent', `${company.slug}: a regra determinística não depende da chave`)
        assert.equal(directMessages.length, 1)
        assert.equal(directMessages[0].text, DIRECT_TEXT)
        assert.equal((await db.select().from(schema.instagramCommentLogs)).filter(l => l.status === 'sent').length, 1)
        assert.equal((await db.select().from(schema.instagramCommentLogs)).filter(l => l.status === 'ignorado_pausa').length, 0)
        assert.equal((await leadByPhone(`ig_${senderId}`)).botPaused, true, 'o lead continua pausado para o bot')
        assert.equal((await db.select().from(schema.companyPauseSwitches))[0].active, true, 'a chave continua ligada')
        assert.equal(aiReplies.length, 0)
      }
    })

    await test('(1b) "Pausar canal" Instagram ligado: a regra por palavra-chave no Direct ENVIA', async () => {
      await reset()
      await setPauseSwitch({ companyId: isabela.id, scope: 'instagram', active: true, by: 'Gastão' })
      await captureInstagramInboundInteraction({ companyId: isabela.id, instagramUserId: '1101', username: 'user1101', interaction: 'direct' })
      assert.equal((await leadByPhone('ig_1101')).botPausedChannel, 'instagram')
      assert.equal((await direct(isabela.id, '1101', 'd_ch_1101')).status, 'sent')
      assert.equal(directMessages.length, 1)
    })

    await test('(1c) ignorado_pausa antigo (da época em que a chave bloqueava o Direct) NÃO prende a pessoa: a regra envia na próxima mensagem, em qualquer empresa', async () => {
      await reset()
      for (const company of [isabela, outra]) {
        const [rule] = await db.select().from(schema.instagramCommentAutomations).where(and(
          eq(schema.instagramCommentAutomations.companyId, company.id), eq(schema.instagramCommentAutomations.name, 'DIRECT'),
        ))
        await db.insert(schema.instagramCommentLogs).values({
          companyId: company.id, automationId: rule.id, commenterId: `120${company.id}`, commentId: `old_${company.id}`,
          mediaId: null, commentText: 'chave-direct', status: 'ignorado_pausa',
        })
        assert.equal((await direct(company.id, `120${company.id}`, `d_new_${company.id}`)).status, 'sent', company.slug)
      }
      assert.equal(directMessages.length, 2)
    })

    await test('(2) Direct: opt-out, anti-loop, tag pessoa e atendente continuam bloqueando COM a chave ligada', async () => {
      await reset()
      await setPauseSwitch({ companyId: isabela.id, scope: 'all', active: true, by: 'Gastão' })
      for (const [senderId, botPausedBy] of [['1301', 'optout_whatsapp'], ['1302', 'Atendente Maria'], ['1303', 'anti-loop detectado']] as const) {
        await pauseLead(`ig_${senderId}`, isabela.id, { botPausedBy, botPausedAll: false })
        const result = await direct(isabela.id, senderId, `d_${senderId}`)
        assert.equal(result.reason, 'ignorado_pausa', botPausedBy)
      }
      await captureInstagramInboundInteraction({ companyId: isabela.id, instagramUserId: '1304', interaction: 'direct' })
      const lead = await leadByPhone('ig_1304')
      await db.insert(schema.leadTags).values({ leadId: lead.id, tag: 'pessoa', scopeChannel: 'instagram', createdBy: 'teste' })
      assert.equal((await direct(isabela.id, '1304', 'd_1304')).reason, 'ignorado_pausa')
      // pessoa que pediu para parar por consentimento, sem pausa gravada no lead
      await captureInstagramInboundInteraction({ companyId: isabela.id, instagramUserId: '1305', interaction: 'direct' })
      await db.update(schema.recoveryLeads).set({ whatsappConsentStatus: 'opted_out', botPausedBy: 'optout_instagram' }).where(eq(schema.recoveryLeads.phone, 'ig_1305'))
      assert.equal((await direct(isabela.id, '1305', 'd_1305')).reason, 'ignorado_pausa')
      assert.equal(directMessages.length, 0, 'nenhuma mensagem para quem tem trava')
      assert.equal((await direct(isabela.id, '1399', 'd_livre')).status, 'sent', 'controle: quem só tem a chave recebe')
    })

    await test('(3) follow-check, LIBERAÇÃO: com a chave ligada a pessoa que segue recebe o conteúdo; a chave ligada no meio da consulta também não segura', async () => {
      await reset()
      await setPauseSwitch({ companyId: isabela.id, scope: 'all', active: true, by: 'Gastão' })
      const { args, lead } = await pendingGateLead(isabela.id, '2001')
      assert.equal(lead.botPaused, true, 'controle: lead pausado pela chave')
      const res = await handleFollowCheckReply(args)
      assert.equal(res.status, 'released')
      assert.equal(directMessages.length, 1)
      assert.equal(directMessages[0].text, GATE_TEXT)
      assert.equal((await leadByPhone('ig_2001')).pendingFollowCheckAutomationId, null)

      await reset()
      const { args: args2 } = await pendingGateLead(isabela.id, '2002')
      duringFollowCheck = async () => { await setPauseSwitch({ companyId: isabela.id, scope: 'all', active: true, by: 'Gastão' }) }
      assert.equal((await handleFollowCheckReply(args2)).status, 'released', 'chave ligada durante a Graph API não segura')
      assert.equal(directMessages.length, 1)
      assert.equal((await db.select().from(schema.companyPauseSwitches))[0].active, true)
    })

    await test('(3b) follow-check, REFORÇO (não segue): com a chave ligada o reforço sai e a tentativa é contada', async () => {
      await reset()
      await setPauseSwitch({ companyId: outra.id, scope: 'all', active: true, by: 'Gastão' })
      const { args } = await pendingGateLead(outra.id, '2101')
      follows = false
      const res = await handleFollowCheckReply(args)
      assert.equal(res.status, 'still_pending')
      assert.equal(directMessages.length, 1)
      assert.equal((await leadByPhone('ig_2101')).pendingFollowCheckAttempts, 1)
    })

    await test('(4) follow-check pelo webhook real: lead pausado pela chave com gate pendente cai no gate (não na IA) e recebe o conteúdo', async () => {
      await reset()
      await setPauseSwitch({ companyId: isabela.id, scope: 'all', active: true, by: 'Gastão' })
      await pendingGateLead(isabela.id, '3001')
      const res = await webhookDm('3001', 'já sigo, pode liberar', 'mid_gate_3001')
      assert.equal(res.status, 200)
      assert.equal(followChecks.length, 1, 'o gate conferiu de verdade')
      assert.equal(directMessages.length, 1)
      assert.equal(directMessages[0].text, GATE_TEXT)
      assert.equal(aiReplies.length, 0, 'a IA não responde: a chave vale para o bot')
    })

    await test('(5) follow-check: opt-out, anti-loop, tag pessoa e atendente continuam bloqueando COM a chave ligada (entrada e webhook)', async () => {
      await reset()
      await setPauseSwitch({ companyId: isabela.id, scope: 'all', active: true, by: 'Gastão' })
      const rule = await gateRule(isabela.id)
      for (const [igsid, botPausedBy] of [['4001', 'optout_whatsapp'], ['4002', 'Atendente Maria'], ['4003', 'anti-loop detectado']] as const) {
        await pauseLead(`ig_${igsid}`, isabela.id, { botPausedBy, botPausedAll: false, pendingFollowCheckAutomationId: rule.id, pendingFollowCheckAttempts: 0 })
        const lead = await leadByPhone(`ig_${igsid}`)
        const res = await handleFollowCheckReply({ companyId: isabela.id, leadId: lead.id, igsid, automationId: rule.id })
        assert.equal(res.status, 'ignorado_pausa', botPausedBy)
      }
      const { args } = await pendingGateLead(isabela.id, '4004')
      await db.insert(schema.leadTags).values({ leadId: args.leadId, tag: 'pessoa', scopeChannel: 'instagram', createdBy: 'teste' })
      assert.equal((await handleFollowCheckReply(args)).status, 'ignorado_pausa')
      assert.equal(followChecks.length, 0, 'travado: nem consulta a Graph API')
      assert.equal(directMessages.length, 0)

      // pelo webhook, o atendente que assumiu continua segurando o gate (e a IA)
      const webhookRes = await webhookDm('4002', 'já sigo', 'mid_gate_4002')
      assert.equal(webhookRes.status, 200)
      assert.equal(followChecks.length, 0)
      assert.equal(directMessages.length, 0)
      assert.equal(aiReplies.length, 0)
      assert.equal((await leadByPhone('ig_4002')).pendingFollowCheckAutomationId, rule.id, 'o gate continua pendente para o humano decidir')
    })

    await test('(6) o BOT segue respeitando a chave: isBotBlocked bloqueia e a IA não responde no webhook; sem a chave, responde', async () => {
      await reset()
      await setPauseSwitch({ companyId: isabela.id, scope: 'all', active: true, by: 'Gastão' })
      for (const channel of ['whatsapp', 'instagram', 'email']) {
        assert.deepEqual(await isBotBlocked({ companyId: isabela.id, channel }), { blocked: true, reason: 'switch', scope: 'all' })
      }
      await captureInstagramInboundInteraction({ companyId: isabela.id, instagramUserId: '5001', username: 'user5001', interaction: 'direct' })
      assert.equal((await webhookDm('5001', 'oi, quero saber mais', 'mid_ia_5001')).status, 200)
      assert.equal(aiReplies.length, 0, 'IA barrada pela chave (lead pausado)')

      await reset()
      await captureInstagramInboundInteraction({ companyId: isabela.id, instagramUserId: '5002', username: 'user5002', interaction: 'direct' })
      assert.equal((await webhookDm('5002', 'oi, quero saber mais', 'mid_ia_5002')).status, 200)
      assert.equal(aiReplies.length, 1, 'controle: sem a chave a IA responde')
    })

    await test('(7) B1/C1: lead pausado pela PRÓPRIA IA/funil (com canal gravado) com gate pendente NÃO recebe o conteúdo; só a pausa da chave (lista positiva) libera; atendente segue bloqueando', async () => {
      const rule = await gateRule(isabela.id)
      for (const withKey of [false, true]) {
        await reset()
        if (withKey) await setPauseSwitch({ companyId: isabela.id, scope: 'all', active: true, by: 'Gastão' })
        // Pausa gravada pela IA (ai-reply.ts grava o canal no Instagram): parece "da chave" pelos campos, mas o motivo é da IA.
        // 'pedido_do_usuario' é o pause_reason do funil de cursos (funil-cursos.ts:386), sem prefixo 'IA (' (QA3, achado C1).
        let n = 0
        for (const botPausedBy of ['IA (encerrou: automatica)', 'IA (funil pausado por pedido do usuario)', 'anti-loop detectado', 'pedido_do_usuario', 'motivo_futuro_qualquer']) {
          const igsid = `700${withKey ? 1 : 0}${n++}`
          await pauseLead(`ig_${igsid}`, isabela.id, { botPausedBy, botPausedAll: false, botPausedChannel: 'instagram', pendingFollowCheckAutomationId: rule.id, pendingFollowCheckAttempts: 0 })
          const lead = await leadByPhone(`ig_${igsid}`)
          const res = await handleFollowCheckReply({ companyId: isabela.id, leadId: lead.id, igsid, automationId: rule.id })
          assert.equal(res.status, 'ignorado_pausa', `${botPausedBy} (chave ${withKey ? 'ligada' : 'desligada'}): o gate não libera`)
          // pelo webhook real: nem gate nem IA
          assert.equal((await webhookDm(igsid, 'já sigo, pode liberar', `mid_b1_${igsid}`)).status, 200)
        }
        assert.equal(followChecks.length, 0, 'travado: nem consulta a Graph API')
        assert.equal(directMessages.length, 0, 'nenhum conteúdo do gate sai')
        assert.equal(aiReplies.length, 0)
        assert.equal((await leadByPhone(`ig_700${withKey ? 1 : 0}0`)).pendingFollowCheckAutomationId, rule.id, 'o gate continua pendente')
      }

      // Contraste 1: pausa SÓ da chave (pause-all marca o lead) com gate pendente libera.
      await reset()
      await setPauseSwitch({ companyId: isabela.id, scope: 'all', active: true, by: 'Gastão' })
      await pauseLead('ig_7100', isabela.id, { botPausedBy: 'Administrador (Agente IA)', botPausedAll: true })
      await pauseLead('ig_7101', isabela.id, { botPausedBy: 'auto (canal instagram pausado)', botPausedAll: false, botPausedChannel: 'instagram' })
      // pause-channel: '<ator> (Agente IA)' com canal e botPausedAll false (caso dos leads da Isabela)
      await pauseLead('ig_7102', isabela.id, { botPausedBy: 'Administrador (Agente IA)', botPausedAll: false, botPausedChannel: 'instagram' })
      for (const igsid of ['7100', '7101', '7102']) {
        await db.update(schema.recoveryLeads).set({ pendingFollowCheckAutomationId: rule.id, pendingFollowCheckAttempts: 0 }).where(eq(schema.recoveryLeads.phone, `ig_${igsid}`))
        const lead = await leadByPhone(`ig_${igsid}`)
        const res = await handleFollowCheckReply({ companyId: isabela.id, leadId: lead.id, igsid, automationId: rule.id })
        assert.equal(res.status, 'released', `pausa da chave (${igsid}) libera o gate`)
      }
      assert.equal(directMessages.length, 3)

      // Contraste 2: pausa individual de atendente segue bloqueando (inclusive pelo webhook).
      await reset()
      await pauseLead('ig_7200', isabela.id, { botPausedBy: 'Atendente Maria', botPausedAll: false, pendingFollowCheckAutomationId: rule.id, pendingFollowCheckAttempts: 0 })
      const human = await leadByPhone('ig_7200')
      assert.equal((await handleFollowCheckReply({ companyId: isabela.id, leadId: human.id, igsid: '7200', automationId: rule.id })).status, 'ignorado_pausa')
      assert.equal((await webhookDm('7200', 'já sigo', 'mid_b1_7200')).status, 200)
      assert.equal(directMessages.length, 0)
      assert.equal(followChecks.length, 0)

      // O Direct por palavra-chave NÃO muda: lead encerrado pela IA (com canal) continua recebendo a regra, como no delta anterior.
      await reset()
      await pauseLead('ig_7300', isabela.id, { botPausedBy: 'IA (encerrou: automatica)', botPausedAll: false, botPausedChannel: 'instagram' })
      assert.equal((await direct(isabela.id, '7300', 'd_b1_7300')).status, 'sent')
    })
  } finally {
    await fixture.close()
  }
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})
