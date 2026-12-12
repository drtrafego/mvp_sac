// Ordem do Gastão (12/12/2026): "tudo que o Instagram reconheça (imagem, emoji, figurinha,
// compartilhamento...) tem que ir para o banco e aparecer no SAC".
//
// Antes, DM do Instagram com `attachments` (fora áudio e anúncio) era descartada pelas duas rotas
// (decision 'skip_attachment_share'): nem mensagem nem lead. Agora é GRAVADA, mas continua sem IA,
// sem palavra-chave, sem gate de seguidor e sem automação de story.
//
// Exceção (achado 2 do qa, 12/12/2026): DM só com anexo `template` e sem texto é de OUTRA voz (automação
// de terceiro), não do lead. Volta a ser ignorada ('skip_attachment_share'), sem lead e sem mensagem.
//
// Parte 1: função pura de classificação (host allowlist, payload hostil).
// Parte 2: as DUAS rotas de verdade sobre PGlite (sem Docker, sem rede), com IA, Direct por
//          palavra-chave, follow-check e story trigger como espiões.
//
// Uso: node --experimental-test-module-mocks --import tsx --test scripts/instagram-attachment-persist.test.ts

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mock, test } from 'node:test'
import { NextRequest, NextResponse } from 'next/server'
import { and, eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

const APP_SECRET = 'segredo-local-instagram-anexo'
const IG_ACCOUNT = 'IG_ACCOUNT_ANEXO'
const IG_OTHER = 'IG_ACCOUNT_OUTRA'
const CDN = 'https://scontent-gru2-1.xx.fbcdn.net/v/t39.30808-6/foto.jpg?_nc_cat=1&oh=00_abc&oe=1234'

// ---------------------------------------------------------------- Parte 1: pura
test('classificação: tipos conhecidos viram messageType, texto legível e mediaUrl só de CDN da Meta', async () => {
  const { summarizeInstagramAttachments, safeInstagramMediaUrl } = await import('../src/lib/instagram-attachments')

  const image = summarizeInstagramAttachments([{ type: 'image', payload: { url: CDN } }])
  assert.deepEqual(image, { messageType: 'image', content: 'Enviou uma imagem', mediaUrl: CDN, attachmentCount: 1 })

  assert.equal(summarizeInstagramAttachments([{ type: 'video', payload: { url: 'https://video.cdninstagram.com/v/x.mp4?a=1' } }]).messageType, 'video')
  assert.equal(summarizeInstagramAttachments([{ type: 'video', payload: { url: 'https://video.cdninstagram.com/v/x.mp4?a=1' } }]).content, 'Enviou um vídeo')
  assert.equal(summarizeInstagramAttachments([{ type: 'file', payload: { url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1' } }]).messageType, 'document')
  assert.equal(summarizeInstagramAttachments([{ type: 'file', payload: {} }]).content, 'Enviou um arquivo')

  // figurinha: anexo image com sticker_id, e tipos sticker/like_heart
  assert.equal(summarizeInstagramAttachments([{ type: 'image', payload: { url: CDN, sticker_id: 369239263222822 } }]).messageType, 'sticker')
  assert.equal(summarizeInstagramAttachments([{ type: 'image', payload: { url: CDN, sticker_id: '369239263222822' } }]).content, 'Enviou uma figurinha')
  assert.equal(summarizeInstagramAttachments([{ type: 'sticker', payload: { url: CDN } }]).messageType, 'sticker')
  const heart = summarizeInstagramAttachments([{ type: 'like_heart' }])
  assert.deepEqual([heart.messageType, heart.content, heart.mediaUrl], ['sticker', 'Enviou um coração', null])

  // compartilhamentos
  const post = summarizeInstagramAttachments([{ type: 'share', payload: { url: 'https://www.instagram.com/p/ABC123/' } }])
  assert.deepEqual([post.messageType, post.content, post.mediaUrl], ['share', 'Compartilhou um post: https://www.instagram.com/p/ABC123/', null])
  const reel = summarizeInstagramAttachments([{ type: 'ig_reel', payload: { url: 'https://www.instagram.com/reel/XYZ/' } }])
  assert.equal(reel.content, 'Compartilhou um reel: https://www.instagram.com/reel/XYZ/')
  const reelCdn = summarizeInstagramAttachments([{ type: 'reel', payload: { url: CDN } }])
  assert.deepEqual([reelCdn.messageType, reelCdn.content, reelCdn.mediaUrl], ['share', 'Compartilhou um reel', CDN], 'URL de CDN vai para mediaUrl, não para o texto')
  assert.equal(summarizeInstagramAttachments([{ type: 'ig_post', payload: {} }]).messageType, 'share')
  const mention = summarizeInstagramAttachments([{ type: 'story_mention', payload: { url: CDN } }])
  assert.deepEqual([mention.messageType, mention.content, mention.mediaUrl], ['share', 'Mencionou você no story', CDN])
})

test('classificação: payload hostil nunca vira mediaUrl nem quebra', async () => {
  const { summarizeInstagramAttachments, safeInstagramMediaUrl, isPassiveInstagramInbound } = await import('../src/lib/instagram-attachments')

  const hostile = [
    'http://scontent.xx.fbcdn.net/v/foto.jpg',           // http puro
    'https://evil.example.com/fbcdn.net/foto.jpg',        // host de terceiros, domínio no caminho
    'https://fbcdn.net.evil.com/foto.jpg',                // sufixo falso
    'https://evilfbcdn.net/foto.jpg',                     // sem ponto antes do domínio
    'https://scontent.fbcdn.net@evil.example.com/foto.jpg', // userinfo disfarça o host
    'https://user:pass@scontent.fbcdn.net/foto.jpg',      // credencial embutida
    'https://scontent.fbcdn.net:8443/foto.jpg',           // porta diferente
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    '//scontent.fbcdn.net/foto.jpg',
    'https://scontent.fbcdn.net/foto.jpg\nX-Header: 1',
    'https://scontent.fbcdn.net/ foto.jpg',
    '',
    `https://scontent.fbcdn.net/${'a'.repeat(5000)}`,
    42, null, undefined, { url: CDN }, [CDN],
  ]
  for (const url of hostile) {
    assert.equal(safeInstagramMediaUrl(url), null, `rejeita ${String(url).slice(0, 60)}`)
    const result = summarizeInstagramAttachments([{ type: 'image', payload: { url } }])
    assert.equal(result.mediaUrl, null)
    assert.equal(result.messageType, 'image', 'o tipo continua válido; só a URL é descartada')
  }
  assert.equal(safeInstagramMediaUrl(CDN), CDN, 'URL legítima passa sem ser reescrita (assinatura da CDN)')
  assert.equal(safeInstagramMediaUrl('https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1'), 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1')
  assert.equal(safeInstagramMediaUrl('https://scontent.cdninstagram.com/v/x.jpg'), 'https://scontent.cdninstagram.com/v/x.jpg')
  assert.equal(safeInstagramMediaUrl('https://l.facebook.com/x'), 'https://l.facebook.com/x')

  // link de compartilhamento: só instagram.com/facebook.com entram no texto; terceiros somem
  const evilShare = summarizeInstagramAttachments([{ type: 'share', payload: { url: 'https://evil.example.com/p/1' } }])
  assert.deepEqual([evilShare.messageType, evilShare.content, evilShare.mediaUrl], ['share', 'Compartilhou um post', null])
  const longLink = summarizeInstagramAttachments([{ type: 'share', payload: { url: `https://www.instagram.com/p/${'a'.repeat(400)}` } }])
  assert.equal(longLink.content, 'Compartilhou um post', 'link enorme não polui o Inbox')

  // tipo desconhecido, anexo malformado e lista vazia
  for (const attachments of [[{ type: 'tipo_novo_da_meta', payload: { url: CDN } }], [{ type: 'fallback', payload: { url: CDN, title: 'x' } }], [{ type: 'template' }], [null], [42], ['image'], [{}], [{ type: 7 }], [{ type: 'image', payload: 'texto' }]]) {
    const result = summarizeInstagramAttachments(attachments)
    if ((attachments[0] as { type?: unknown } | null)?.type === 'image') {
      assert.equal(result.messageType, 'image')
    } else {
      assert.equal(result.messageType, 'unsupported')
      assert.equal(result.mediaUrl, null, 'tipo desconhecido nunca carrega URL')
      assert.match(result.content, /não permite exibir/)
    }
  }
  for (const empty of [[], undefined, null, 'x', {}, 0]) {
    const result = summarizeInstagramAttachments(empty)
    assert.deepEqual([result.messageType, result.mediaUrl, result.attachmentCount], ['unsupported', null, 0])
  }

  // vários anexos: o primeiro reconhecido manda; o texto conta os demais
  const many = summarizeInstagramAttachments([{ type: 'image', payload: { url: CDN } }, { type: 'image', payload: { url: 'https://scontent.fbcdn.net/2.jpg' } }, { type: 'image', payload: {} }])
  assert.deepEqual([many.messageType, many.content, many.mediaUrl, many.attachmentCount], ['image', 'Enviou 3 imagens', CDN, 3])
  assert.equal(summarizeInstagramAttachments([{ type: 'image', payload: { url: CDN } }, { type: 'video', payload: {} }]).content, 'Enviou 2 anexos')
  assert.equal(summarizeInstagramAttachments([{ type: 'fallback' }, { type: 'image', payload: { url: CDN } }]).messageType, 'image', 'desconhecido primeiro não esconde a imagem')

  // texto digitado junto do anexo continua sendo o conteúdo
  assert.equal(summarizeInstagramAttachments([{ type: 'image', payload: { url: CDN } }], { text: '  olha isso  ' }).content, 'olha isso')
  assert.equal(summarizeInstagramAttachments([{ type: 'ig_reel', payload: {} }], { text: 'veja' }).content, 'Compartilhou um reel\nveja')

  // decisão "só registra": anexo que não é áudio e não veio de anúncio
  assert.equal(isPassiveInstagramInbound({ attachments: [{ type: 'image' }] }), true)
  assert.equal(isPassiveInstagramInbound({ attachments: [{ type: 'share' }], text: 'legenda' }), true)
  assert.equal(isPassiveInstagramInbound({ attachments: [{ type: 'audio' }] }), false, 'áudio segue o caminho antigo')
  assert.equal(isPassiveInstagramInbound({ attachments: [{ type: 'image' }, { type: 'audio' }] }), false)
  assert.equal(isPassiveInstagramInbound({ attachments: [{ type: 'image' }] }, { isAd: true }), false, 'anúncio segue o caminho antigo')
  assert.equal(isPassiveInstagramInbound({ attachments: [] }), false)
  assert.equal(isPassiveInstagramInbound({ text: 'oi' }), false)
  assert.equal(isPassiveInstagramInbound({ is_unsupported: true }), true)
  assert.equal(isPassiveInstagramInbound({ is_unsupported: true, text: 'oi' }), false)
  assert.equal(isPassiveInstagramInbound(undefined), false)
})

test('isTemplateOnlyAttachmentMessage: só template sem texto (e nada além disso) é ignorado', async () => {
  const { isTemplateOnlyAttachmentMessage, isPassiveInstagramInbound } = await import('../src/lib/instagram-attachments')
  const yes = (m: unknown, o?: { isAd?: boolean }) => isTemplateOnlyAttachmentMessage(m as never, o)

  // só template, sem texto: ignora
  assert.equal(yes({ attachments: [{ type: 'template' }] }), true)
  assert.equal(yes({ attachments: [{ type: 'template', payload: { url: CDN, title: 'EU QUERO' } }] }), true)
  assert.equal(yes({ attachments: [{ type: 'template' }, { type: 'template', payload: {} }] }), true, 'vários templates')
  assert.equal(yes({ attachments: [{ type: ' Template ' }] }), true, 'mesma normalização do classificador (trim + minúsculas)')
  assert.equal(yes({ text: '   ', attachments: [{ type: 'template' }] }), true, 'texto só com espaços não conta')
  assert.equal(yes({ text: null, attachments: [{ type: 'template' }] }), true)
  assert.equal(yes({ text: 42, attachments: [{ type: 'template' }] }), true, 'texto que não é string não conta')
  assert.equal(yes({ attachments: [{ type: 'template', payload: 'texto' }] }), true, 'payload hostil não muda a decisão')
  assert.equal(yes({ attachments: [{ type: 'template', payload: { url: 'javascript:alert(1)', generic: { elements: null } } }] }), true)

  // texto digitado junto: continua gravando
  assert.equal(yes({ text: 'Fala Gastão!', attachments: [{ type: 'template' }] }), false)
  // qualquer outro tipo junto, ou outro anexo no lugar: continua gravando
  for (const type of ['image', 'video', 'share', 'story_mention', 'reel', 'ig_reel', 'ig_post', 'fallback', 'file', 'sticker', 'like_heart', 'audio', 'tipo_novo_da_meta']) {
    assert.equal(yes({ attachments: [{ type }] }), false, `${type} sozinho`)
    assert.equal(yes({ attachments: [{ type: 'template' }, { type }] }), false, `template + ${type}`)
    assert.equal(yes({ attachments: [{ type }, { type: 'template' }] }), false, `${type} + template`)
  }
  // anexo malformado junto do template NÃO é "anexo útil": a regra é estrita (todos têm que ser template)
  for (const junk of [null, 42, 'template', {}, { type: 7 }, { type: null }, []]) {
    assert.equal(yes({ attachments: [{ type: 'template' }, junk] }), false, `template + ${JSON.stringify(junk)}`)
  }
  // sem anexo, anexos inválidos, mensagem ausente, anúncio
  for (const m of [undefined, null, {}, { attachments: [] }, { attachments: 'template' }, { attachments: { type: 'template' } }, { text: 'oi' }, { is_unsupported: true }]) {
    assert.equal(yes(m), false, JSON.stringify(m) ?? 'undefined')
  }
  assert.equal(yes({ attachments: [{ type: 'template' }] }, { isAd: true }), false, 'anúncio segue o caminho antigo')

  // continua "passiva" para a classificação (a decisão de ignorar é das rotas, antes de gravar)
  assert.equal(isPassiveInstagramInbound({ attachments: [{ type: 'template' }] }), true)
})

// ---------------------------------------------------------------- Parte 2: rotas
test('rotas de DM do Instagram: anexo é gravado, sem IA/automação, sem lead duplicado', async (t) => {
  const fixture = await createSacTestDatabase([
    schema.companies, schema.settings, schema.recoveryLeads, schema.whatsappMessages,
    schema.messageJobs, schema.sacAuditEvents, schema.leadTags, schema.webhookReceived,
    schema.companyPauseSwitches, schema.instagramInboundTagRules,
  ])
  const { db: pgliteDb, pg } = fixture
  // Produção usa neon-http, que tem db.batch; o PGlite não. O flag liga um batch sequencial equivalente
  // para provar também o caminho de produção de persistInstagramInboundWithTags.
  let useBatch = false
  const db = new Proxy(pgliteDb, {
    get(target, prop) {
      if (prop === 'batch') {
        if (!useBatch) return undefined
        return async (statements: Array<PromiseLike<unknown>>) => { const out: unknown[] = []; for (const statement of statements) out.push(await statement); return out }
      }
      const value = Reflect.get(target, prop)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as typeof pgliteDb

  const calls = { ai: [] as number[], keyword: [] as string[], follow: [] as number[], story: [] as string[], comments: [] as string[] }
  let afterPromises: Promise<unknown>[] = []

  mock.method(globalThis, 'fetch', async () => { throw new Error('Rede proibida no teste') })
  mock.module('@/lib/db', { namedExports: { db } })
  mock.module('next/server', { namedExports: { NextRequest, NextResponse, after: (fn: () => unknown) => { afterPromises.push(Promise.resolve().then(fn)) } } })
  mock.module('@/lib/ai-reply', { namedExports: { generateAndSendAiReply: async (leadId: number) => { calls.ai.push(leadId) } } })
  mock.module('@/lib/instagram', {
    namedExports: {
      fetchInstagramUserProfile: async () => ({ ok: false }),
      sendInstagramMessage: async () => ({ ok: true, messageId: 'noop' }),
      sendInstagramPrivateReply: async () => ({ ok: true, messageId: 'noop' }),
      checkInstagramUserFollowsBusiness: async () => ({ ok: true, follows: true }),
      replyInstagramCommentPublic: async () => ({ ok: true }),
      hideInstagramComment: async () => ({ ok: true }),
    },
  })
  mock.module('@/lib/instagram-comment-processor', {
    namedExports: {
      processInstagramDirectKeyword: async (p: { messageId: string }) => { calls.keyword.push(p.messageId); return { matched: false } },
      handleFollowCheckReply: async (p: { leadId: number }) => { calls.follow.push(p.leadId) },
      processInstagramComment: async (p: { commentId: string }) => { calls.comments.push(p.commentId) },
    },
  })
  mock.module('@/lib/instagram-story-trigger', { namedExports: { handleInstagramStoryReplyItem: async (p: { message?: { mid?: string } }) => { calls.story.push(p.message?.mid ?? ''); return false } } })

  const { POST: postSlug } = await import('../src/app/api/webhooks/instagram/[slug]/route')
  const { POST: postGlobal } = await import('../src/app/api/webhooks/instagram/route')

  const empresa = { id: 1, name: 'Empresa Anexo', slug: 'empresa-anexo' }
  const outra = { id: 2, name: 'Outra Empresa', slug: 'outra-empresa' }
  await db.insert(schema.companies).values([empresa, outra])
  await db.insert(schema.settings).values([
    { companyId: empresa.id, instagramUsername: 'contaa', instagramAccessToken: 'fake', instagramAccountId: IG_ACCOUNT, instagramAppSecret: APP_SECRET },
    { companyId: outra.id, instagramUsername: 'contab', instagramAccessToken: 'fake', instagramAccountId: IG_OTHER, instagramAppSecret: APP_SECRET },
  ])

  const reset = async () => {
    await pg.exec('TRUNCATE recovery_leads, whatsapp_messages, lead_tags, webhook_received, instagram_inbound_tag_rules RESTART IDENTITY')
    calls.ai.length = 0; calls.keyword.length = 0; calls.follow.length = 0; calls.story.length = 0; calls.comments.length = 0
  }
  const sign = (raw: string) => 'sha256=' + createHmac('sha256', APP_SECRET).update(raw).digest('hex')
  type Msg = Record<string, unknown>
  const deliver = async (via: 'slug' | 'global', sender: string, message: Msg, extra: Msg = {}, account = IG_ACCOUNT, slug = empresa.slug) => {
    const raw = JSON.stringify({ object: 'instagram', entry: [{ id: account, time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: account }, timestamp: Date.now(), message, ...extra }] }] })
    const headers = { 'content-type': 'application/json', 'x-hub-signature-256': sign(raw) }
    const res = via === 'slug'
      ? await postSlug(new NextRequest(`https://sac.example.com/api/webhooks/instagram/${slug}`, { method: 'POST', headers, body: raw }), { params: Promise.resolve({ slug }) })
      : await postGlobal(new NextRequest('https://sac.example.com/api/webhooks/instagram', { method: 'POST', headers, body: raw }))
    await Promise.all(afterPromises.splice(0))
    return res
  }
  const messages = () => db.select().from(schema.whatsappMessages).orderBy(schema.whatsappMessages.id)
  const leads = () => db.select().from(schema.recoveryLeads)
  const decisions = async () => (await db.select().from(schema.webhookReceived)).map(row => (row.rawBody as { debug?: { decision?: string } } | null)?.debug?.decision).filter(Boolean)
  const nothingAutomatic = (label: string) => {
    assert.deepEqual(calls.ai, [], `${label}: a IA não pode responder a anexo/compartilhamento`)
    assert.deepEqual(calls.keyword, [], `${label}: palavra-chave do Direct não roda para anexo`)
    assert.deepEqual(calls.follow, [], `${label}: gate de seguidor não roda para anexo`)
    assert.deepEqual(calls.story, [], `${label}: automação de story não roda para anexo`)
  }

  for (const via of ['slug', 'global'] as const) {
    await t.test(`[${via}] imagem sozinha: grava mensagem inbound e lead, sem IA nem automação`, async () => {
      await reset()
      const res = await deliver(via, 'U100', { mid: 'mid_img_1', attachments: [{ type: 'image', payload: { url: CDN } }] })
      assert.equal(res.status, 200)
      const rows = await messages()
      assert.equal(rows.length, 1)
      assert.deepEqual(
        [rows[0].companyId, rows[0].channel, rows[0].direction, rows[0].messageType, rows[0].content, rows[0].mediaUrl, rows[0].externalId, rows[0].phone, rows[0].sentBy],
        [empresa.id, 'instagram', 'inbound', 'image', 'Enviou uma imagem', CDN, 'mid_img_1', 'ig_U100', 'user'],
      )
      const allLeads = await leads()
      assert.equal(allLeads.length, 1)
      assert.equal(allLeads[0].channel, 'instagram')
      assert.equal(rows[0].leadId, allLeads[0].id)
      assert.deepEqual((await decisions()).filter(d => d !== 'received'), ['recorded_attachment_no_ai'])
      nothingAutomatic('imagem')
    })

    await t.test(`[${via}] reentrega da Meta (mesmo mid) não duplica mensagem nem lead`, async () => {
      await reset()
      for (let i = 0; i < 3; i++) await deliver(via, 'U101', { mid: 'mid_dup', attachments: [{ type: 'image', payload: { url: CDN } }] })
      assert.equal((await messages()).length, 1)
      assert.equal((await leads()).length, 1)
      // corrida: duas entregas simultâneas do mesmo mid
      await reset()
      await Promise.all([1, 2, 3].map(() => deliver(via, 'U102', { mid: 'mid_race', attachments: [{ type: 'image', payload: { url: CDN } }] })))
      assert.equal((await messages()).length, 1, 'o índice único fecha a corrida')
      assert.equal((await leads()).length, 1)
      nothingAutomatic('reentrega')
    })

    await t.test(`[${via}] figurinha, compartilhamento, mention de story, tipo desconhecido e URL hostil`, async () => {
      await reset()
      await deliver(via, 'U110', { mid: 'm_sticker', attachments: [{ type: 'image', payload: { url: CDN, sticker_id: 369239263222822 } }] })
      await deliver(via, 'U110', { mid: 'm_reel', attachments: [{ type: 'ig_reel', payload: { url: 'https://www.instagram.com/reel/XYZ/' } }] })
      await deliver(via, 'U110', { mid: 'm_post', attachments: [{ type: 'share', payload: { url: CDN } }] })
      await deliver(via, 'U110', { mid: 'm_mention', attachments: [{ type: 'story_mention', payload: { url: CDN } }] })
      await deliver(via, 'U110', { mid: 'm_new', attachments: [{ type: 'tipo_novo_da_meta', payload: { url: CDN } }] })
      await deliver(via, 'U110', { mid: 'm_evil', attachments: [{ type: 'image', payload: { url: 'http://evil.example.com/x.jpg' } }] })
      await deliver(via, 'U110', { mid: 'm_video', attachments: [{ type: 'video', payload: { url: 'https://video.cdninstagram.com/v/x.mp4?a=1' } }] })
      await deliver(via, 'U110', { mid: 'm_file', attachments: [{ type: 'file', payload: { url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1' } }] })
      await deliver(via, 'U110', { mid: 'm_unsupported', is_unsupported: true })
      const byMid = new Map((await messages()).map(row => [row.externalId, row]))
      const expected: Array<[string, string, string, string | null]> = [
        ['m_sticker', 'sticker', 'Enviou uma figurinha', CDN],
        ['m_reel', 'share', 'Compartilhou um reel: https://www.instagram.com/reel/XYZ/', null],
        ['m_post', 'share', 'Compartilhou um post', CDN],
        ['m_mention', 'share', 'Mencionou você no story', CDN],
        ['m_new', 'unsupported', 'Enviou um conteúdo que o Instagram não permite exibir aqui', null],
        ['m_evil', 'image', 'Enviou uma imagem', null],
        ['m_video', 'video', 'Enviou um vídeo', 'https://video.cdninstagram.com/v/x.mp4?a=1'],
        ['m_file', 'document', 'Enviou um arquivo', 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1'],
        ['m_unsupported', 'unsupported', 'Enviou um conteúdo que o Instagram não permite exibir aqui', null],
      ]
      assert.equal(byMid.size, expected.length)
      for (const [mid, type, content, mediaUrl] of expected) {
        const row = byMid.get(mid)
        assert.ok(row, `${mid} gravada`)
        assert.deepEqual([row.messageType, row.content, row.mediaUrl, row.direction, row.channel], [type, content, mediaUrl, 'inbound', 'instagram'], mid)
      }
      assert.equal((await leads()).length, 1, 'todas no mesmo lead')
      nothingAutomatic('tipos variados')
    })

    await t.test(`[${via}] lead que já existe pelo texto é reaproveitado (sem duplicar) e o texto continua acionando a IA`, async () => {
      await reset()
      await deliver(via, 'U120', { mid: 'm_text_1', text: 'quero saber o preço' })
      const [first] = await leads()
      assert.deepEqual(calls.ai, [first.id], 'controle: texto continua acionando a IA')
      assert.deepEqual(calls.keyword, ['m_text_1'])
      calls.ai.length = 0; calls.keyword.length = 0; calls.story.length = 0
      await deliver(via, 'U120', { mid: 'm_img_2', attachments: [{ type: 'image', payload: { url: CDN } }] })
      assert.equal((await leads()).length, 1)
      const rows = await messages()
      assert.deepEqual(rows.map(row => [row.messageType, row.leadId]), [['text', first.id], ['image', first.id]])
      nothingAutomatic('depois de texto')
      // o texto seguinte volta a acionar a IA normalmente
      await deliver(via, 'U120', { mid: 'm_text_2', text: 'e o prazo?' })
      assert.equal(calls.ai.length, 1)
      assert.equal(calls.keyword.length, 1)
    })

    await t.test(`[${via}] eco da própria conta com anexo continua ignorado (nada gravado)`, async () => {
      await reset()
      await deliver(via, 'U130', { mid: 'm_echo', is_echo: true, attachments: [{ type: 'image', payload: { url: CDN } }] })
      await deliver(via, IG_ACCOUNT, { mid: 'm_self', attachments: [{ type: 'image', payload: { url: CDN } }] })
      assert.equal((await messages()).length, 0)
      assert.equal((await leads()).length, 0)
      assert.deepEqual((await decisions()).filter(d => d !== 'received'), ['skip_echo', 'skip_echo'])
      nothingAutomatic('eco')
    })

    await t.test(`[${via}] resposta a story com anexo: grava, mantém a tag de story, não dispara a automação de story`, async () => {
      await reset()
      await deliver(via, 'U140', { mid: 'm_story_img', reply_to: { story: { id: 'STORY_1' } }, attachments: [{ type: 'image', payload: { url: CDN } }] })
      const [lead] = await leads()
      assert.ok(lead)
      const tags = (await db.select().from(schema.leadTags).where(eq(schema.leadTags.leadId, lead.id))).map(t => t.tag)
      assert.deepEqual(tags, ['instagram_resposta_story'])
      assert.equal((await messages()).length, 1)
      nothingAutomatic('story com anexo')
      // controle: resposta de story COM TEXTO continua passando pela automação de story
      await deliver(via, 'U141', { mid: 'm_story_txt', text: 'QUERO', reply_to: { story: { id: 'STORY_1' } } })
      assert.deepEqual(calls.story, ['m_story_txt'])
    })

    await t.test(`[${via}] texto junto com anexo: grava o texto + metadados do anexo, sem IA`, async () => {
      await reset()
      await deliver(via, 'U150', { mid: 'm_both', text: 'olha esse produto', attachments: [{ type: 'image', payload: { url: CDN } }] })
      await deliver(via, 'U150', { mid: 'm_both_share', text: 'legenda do post', attachments: [{ type: 'ig_post', payload: { url: 'https://www.instagram.com/p/AAA/' } }] })
      const rows = await messages()
      assert.deepEqual(rows.map(row => [row.messageType, row.content, row.mediaUrl]), [
        ['image', 'olha esse produto', CDN],
        ['share', 'Compartilhou um post: https://www.instagram.com/p/AAA/\nlegenda do post', null],
      ])
      nothingAutomatic('texto com anexo')
    })

    await t.test(`[${via}] áudio e anúncio com anexo seguem o caminho antigo: texto da IA intacto e IA acionada`, async () => {
      await reset()
      await deliver(via, 'U160', { mid: 'm_audio', attachments: [{ type: 'audio', payload: { url: 'https://cdn.fbcdn.net/a.mp4' } }] })
      let rows = await messages()
      assert.deepEqual(rows.map(row => [row.messageType, row.content, row.mediaUrl]), [['text', 'Recebi um áudio no Instagram.', null]], 'áudio não muda')
      assert.equal(calls.ai.length, 1)
      await reset()
      const ad = { referral: { source: 'ADS', ad_id: 'AD1', ads_context_data: { ad_id: 'AD1', ad_title: 'Anúncio X' } } }
      await deliver(via, 'U161', { mid: 'm_ad', attachments: [{ type: 'image', payload: { url: CDN } }] }, ad)
      await deliver(via, 'U162', { mid: 'm_ad_text', text: 'quero', attachments: [{ type: 'image', payload: { url: CDN } }] }, ad)
      rows = await messages()
      // o texto que a IA lê é o de sempre; só ganham os metadados do anexo
      assert.deepEqual(rows.map(row => [row.content, row.messageType, row.mediaUrl]), [
        ['Vim do anúncio do Instagram e quero saber mais.', 'image', CDN],
        ['quero', 'image', CDN],
      ])
      assert.equal(calls.ai.length, 2, 'anúncio continua acionando a IA')
      const adLead = (await leads()).find(l => l.phone === 'ig_U161')
      assert.equal(adLead?.trackingSource, 'instagram_ad')
    })

    await t.test(`[${via}] só template sem texto (automação de terceiro): não grava mensagem, não cria lead, loga skip_attachment_share`, async () => {
      await reset()
      const templates: Msg[] = [
        { mid: 'mid_tpl_1', attachments: [{ type: 'template', payload: { url: 'https://my.manychat.com/x', title: 'EU QUERO' } }] },
        { mid: 'mid_tpl_2', attachments: [{ type: 'template' }] },
        { mid: 'mid_tpl_3', attachments: [{ type: 'template', payload: {} }, { type: 'template', payload: { url: CDN } }] },
        { mid: 'mid_tpl_4', text: '   ', attachments: [{ type: 'template', payload: { generic: { elements: [{ title: 'vi tu comentario!' }] } } }] },
        // payload hostil: URL de terceiro, javascript:, payload que não é objeto, tipo com caixa/espaço diferentes
        { mid: 'mid_tpl_5', attachments: [{ type: 'template', payload: { url: 'javascript:alert(1)' } }] },
        { mid: 'mid_tpl_6', attachments: [{ type: 'template', payload: 'texto solto' }] },
        { mid: 'mid_tpl_7', attachments: [{ type: ' TEMPLATE ', payload: { url: 'http://evil.example.com/x.jpg' } }] },
      ]
      for (const message of templates) {
        const res = await deliver(via, 'U400', message)
        assert.equal(res.status, 200, String(message.mid))
      }
      assert.equal((await messages()).length, 0, 'nenhuma mensagem gravada')
      assert.equal((await leads()).length, 0, 'nenhum lead criado')
      assert.equal((await db.select().from(schema.leadTags)).length, 0)
      assert.deepEqual((await decisions()).filter(d => d !== 'received'), templates.map(() => 'skip_attachment_share'))
      nothingAutomatic('só template')
    })

    await t.test(`[${via}] só template de quem já é lead: a mensagem do template não entra, o lead e o histórico ficam como estavam`, async () => {
      await reset()
      await deliver(via, 'U410', { mid: 'm_before', text: 'quero saber o preço' })
      const before = await leads()
      assert.equal(before.length, 1)
      calls.ai.length = 0; calls.keyword.length = 0; calls.story.length = 0; calls.follow.length = 0
      await deliver(via, 'U410', { mid: 'm_tpl_existing', attachments: [{ type: 'template', payload: { url: 'https://my.manychat.com/x' } }] })
      assert.deepEqual((await messages()).map(row => row.externalId), ['m_before'])
      const after = await leads()
      assert.equal(after.length, 1)
      assert.deepEqual(after, before, 'o template não mexe em nenhuma coluna do lead')
      nothingAutomatic('template de quem já é lead')
    })

    await t.test(`[${via}] template junto de outro anexo grava o outro anexo; texto + template grava o texto; anúncio segue o caminho antigo`, async () => {
      await reset()
      await deliver(via, 'U420', { mid: 'm_tpl_img', attachments: [{ type: 'template', payload: {} }, { type: 'image', payload: { url: CDN } }] })
      await deliver(via, 'U420', { mid: 'm_img_tpl', attachments: [{ type: 'image', payload: { url: CDN } }, { type: 'template' }] })
      await deliver(via, 'U420', { mid: 'm_tpl_share', attachments: [{ type: 'template' }, { type: 'share', payload: { url: 'https://www.instagram.com/p/AAA/' } }] })
      await deliver(via, 'U420', { mid: 'm_tpl_fallback', attachments: [{ type: 'template' }, { type: 'fallback' }] })
      await deliver(via, 'U421', { mid: 'm_tpl_text', text: 'Fala Gastão!', attachments: [{ type: 'template', payload: { url: 'https://my.manychat.com/x' } }] })
      const byMid = new Map((await messages()).map(row => [row.externalId, row]))
      assert.deepEqual([...byMid.keys()].sort(), ['m_img_tpl', 'm_tpl_fallback', 'm_tpl_img', 'm_tpl_share', 'm_tpl_text'])
      const shape = (mid: string) => { const row = byMid.get(mid)!; return [row.direction, row.channel, row.messageType, row.content, row.mediaUrl] }
      assert.deepEqual(shape('m_tpl_img'), ['inbound', 'instagram', 'image', 'Enviou 2 anexos', CDN], 'a imagem é o anexo principal')
      assert.deepEqual(shape('m_img_tpl'), ['inbound', 'instagram', 'image', 'Enviou 2 anexos', CDN])
      assert.deepEqual(shape('m_tpl_share'), ['inbound', 'instagram', 'share', 'Enviou 2 anexos', null])
      assert.deepEqual(shape('m_tpl_fallback'), ['inbound', 'instagram', 'unsupported', 'Enviou 2 anexos', null])
      assert.deepEqual(shape('m_tpl_text'), ['inbound', 'instagram', 'unsupported', 'Fala Gastão!', null], 'o texto digitado é o conteúdo; o template não vira mídia')
      assert.equal((await leads()).length, 2)
      assert.deepEqual((await decisions()).filter(d => d !== 'received'), Array(5).fill('recorded_attachment_no_ai'))
      nothingAutomatic('template com outro conteúdo')

      // anúncio (referral) com template e sem texto: caminho antigo, a IA é acionada com o texto padrão do anúncio
      await reset()
      const ad = { referral: { source: 'ADS', ad_id: 'AD1', ads_context_data: { ad_id: 'AD1', ad_title: 'Anúncio X' } } }
      await deliver(via, 'U430', { mid: 'm_ad_tpl', attachments: [{ type: 'template' }] }, ad)
      assert.deepEqual((await messages()).map(row => [row.content, row.direction]), [['Vim do anúncio do Instagram e quero saber mais.', 'inbound']])
      assert.equal(calls.ai.length, 1, 'anúncio continua acionando a IA')
    })

    await t.test(`[${via}] regras de tag por palavra-chave/"qualquer mensagem" não rodam para anexo, mas rodam para texto`, async () => {
      await reset()
      await db.insert(schema.instagramInboundTagRules).values({ companyId: empresa.id, name: 'qualquer', trigger: 'direct', keywords: '', matchType: 'any', tag: 'qualquer', isActive: true })
      await deliver(via, 'U170', { mid: 'm_rule_img', attachments: [{ type: 'image', payload: { url: CDN } }] })
      const [lead] = await leads()
      const tagsOf = async (id: number) => (await db.select().from(schema.leadTags).where(eq(schema.leadTags.leadId, id))).map(t => t.tag).sort()
      assert.deepEqual(await tagsOf(lead.id), ['instagram_direct'], 'anexo recebe só a tag fixa do canal')
      await deliver(via, 'U171', { mid: 'm_rule_txt', text: 'oi' })
      const other = (await leads()).find(l => l.phone === 'ig_U171')!
      assert.deepEqual(await tagsOf(other.id), ['instagram_direct', 'qualquer'], 'controle: texto continua aplicando a regra')
    })

    await t.test(`[${via}] lead com follow-check pendente ou pausado: anexo grava e não aciona gate nem IA`, async () => {
      await reset()
      await db.insert(schema.recoveryLeads).values({
        companyId: empresa.id, platform: 'instagram', channel: 'instagram', eventType: 'instagram_direct', phone: 'ig_U180', name: '@pendente',
        status: 'in_conversation', pendingFollowCheckAutomationId: 99, pendingFollowCheckAttempts: 0,
      } as never)
      await db.insert(schema.recoveryLeads).values({
        companyId: empresa.id, platform: 'instagram', channel: 'instagram', eventType: 'instagram_direct', phone: 'ig_U181', name: '@pausado',
        status: 'in_conversation', botPaused: true, botPausedAt: new Date(), botPausedBy: 'Atendente',
      } as never)
      await deliver(via, 'U180', { mid: 'm_fc', attachments: [{ type: 'image', payload: { url: CDN } }] })
      await deliver(via, 'U181', { mid: 'm_paused', attachments: [{ type: 'image', payload: { url: CDN } }] })
      assert.equal((await messages()).length, 2)
      assert.equal((await leads()).length, 2)
      nothingAutomatic('follow-check/pausado')
      const paused = (await leads()).find(l => l.phone === 'ig_U181')
      assert.equal(paused?.botPaused, true, 'a pausa individual não é mexida')
    })
  }

  await t.test('caminho de produção (db.batch do neon-http): anexo grava sem tag de regra; texto continua aplicando a regra', async () => {
    await reset()
    useBatch = true
    try {
      await db.insert(schema.instagramInboundTagRules).values({ companyId: empresa.id, name: 'qualquer', trigger: 'direct', keywords: '', matchType: 'any', tag: 'qualquer', isActive: true })
      await deliver('slug', 'U300', { mid: 'm_batch_img', attachments: [{ type: 'image', payload: { url: CDN } }] })
      await deliver('global', 'U301', { mid: 'm_batch_txt', text: 'oi' })
    } finally {
      useBatch = false
    }
    const byPhone = new Map((await leads()).map(l => [l.phone, l.id]))
    const tagsOf = async (id: number) => (await db.select().from(schema.leadTags).where(eq(schema.leadTags.leadId, id))).map(t => t.tag).sort()
    assert.deepEqual(await tagsOf(byPhone.get('ig_U300')!), ['instagram_direct'])
    assert.deepEqual(await tagsOf(byPhone.get('ig_U301')!), ['instagram_direct', 'qualquer'])
    const rows = await messages()
    assert.deepEqual(rows.map(r => [r.externalId, r.messageType]), [['m_batch_img', 'image'], ['m_batch_txt', 'text']])
  })

  await t.test('escopo da empresa: a rota [slug] recusa entry de outra conta; a global grava na empresa dona da conta', async () => {
    await reset()
    // slug da empresa A com entry da conta B: nada é gravado
    await deliver('slug', 'U200', { mid: 'm_cross', attachments: [{ type: 'image', payload: { url: CDN } }] }, {}, IG_OTHER, empresa.slug)
    assert.equal((await messages()).length, 0)
    assert.equal((await leads()).length, 0)
    // global: conta B cai na empresa B, nunca na A
    await deliver('global', 'U201', { mid: 'm_global_b', attachments: [{ type: 'image', payload: { url: CDN } }] }, {}, IG_OTHER)
    const rows = await messages()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].companyId, outra.id)
    const ls = await leads()
    assert.deepEqual(ls.map(l => l.companyId), [outra.id])
    // mesmo mid em empresas diferentes não colide (dedup é por empresa)
    await deliver('global', 'U202', { mid: 'm_global_b', attachments: [{ type: 'image', payload: { url: CDN } }] }, {}, IG_ACCOUNT)
    assert.deepEqual((await messages()).map(r => r.companyId).sort(), [empresa.id, outra.id])
    nothingAutomatic('escopo')
  })
})
