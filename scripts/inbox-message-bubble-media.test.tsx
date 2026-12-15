// Bolha do Inbox para mídia recebida pelo WhatsApp. Sem banco e sem rede: renderização estática.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MessageBubble, type InboxMessage } from '../src/components/inbox/MessageBubble'

function render(overrides: Partial<InboxMessage>) {
  const message: InboxMessage = {
    id: 42, phone: '5500000000001', channel: 'whatsapp', direction: 'inbound',
    content: null, messageType: 'text', mediaUrl: null, sentBy: 'user', createdAt: '2026-12-12T12:00:00.000Z',
    ...overrides,
  }
  return renderToStaticMarkup(<MessageBubble message={message} contactName="Cliente" />)
}

test('imagem sem legenda: <img> aponta para a rota do SAC e o marcador nunca aparece', () => {
  const html = render({ messageType: 'image', mediaUrl: 'wa-file:1234567890' })
  assert.match(html, /<img[^>]+src="\/api\/inbox\/messages\/42\/media"/)
  assert.doesNotMatch(html, /wa-file/)
  assert.doesNotMatch(html, /Imagem recebida/)
})

test('imagem com legenda: legenda aparece abaixo da imagem', () => {
  const html = render({ messageType: 'image', mediaUrl: 'wa-file:1234567890', content: 'Olha essa foto' })
  assert.ok(html.indexOf('<img') >= 0 && html.indexOf('Olha essa foto') > html.indexOf('<img'))
  assert.doesNotMatch(html, /wa-file/)
})

test('figurinha vira imagem; vídeo vira player com controles', () => {
  const sticker = render({ messageType: 'sticker', mediaUrl: 'wa-file:1234567890' })
  assert.match(sticker, /<img[^>]+alt="Figurinha"[^>]+src="\/api\/inbox\/messages\/42\/media"|<img[^>]+src="\/api\/inbox\/messages\/42\/media"[^>]+alt="Figurinha"/)
  const video = render({ messageType: 'video', mediaUrl: 'wa-file:1234567890', content: 'treino de hoje' })
  assert.match(video, /<video[^>]+controls/)
  assert.match(video, /src="\/api\/inbox\/messages\/42\/media"/)
  assert.ok(video.indexOf('treino de hoje') > video.indexOf('<video'))
  assert.doesNotMatch(sticker + video, /wa-file/)
})

test('documento: link de download com o nome do arquivo (ou nome padrão)', () => {
  const named = render({ messageType: 'document', mediaUrl: 'wa-file:1234567890:Contrato%20final.pdf' })
  assert.match(named, /<a[^>]+href="\/api\/inbox\/messages\/42\/media"/)
  assert.match(named, /Contrato final\.pdf/)
  assert.doesNotMatch(named, /wa-file/)
  const unnamed = render({ messageType: 'document', mediaUrl: 'wa-file:1234567890' })
  assert.match(unnamed, /href="\/api\/inbox\/messages\/42\/media"/)
  assert.match(unnamed, /Documento Anexo/)
})

test('localização, contato e reação aparecem como texto', () => {
  assert.match(render({ messageType: 'location', content: '📍 Localização: Escritório (-23.55, -46.63)' }), /📍 Localização: Escritório \(-23\.55, -46\.63\)/)
  assert.match(render({ messageType: 'contacts', content: '👤 Contato compartilhado: Maria Souza' }), /Contato compartilhado: Maria Souza/)
  assert.match(render({ messageType: 'reaction', content: 'Reagiu com 👍' }), /Reagiu com 👍/)
})

test('mensagens antigas (gravadas sem arquivo) não ficam vazias e não ganham imagem quebrada', () => {
  const oldImage = render({ messageType: 'image', mediaUrl: null, content: null })
  assert.match(oldImage, /Imagem recebida/)
  assert.doesNotMatch(oldImage, /<img/)
  const oldDoc = render({ messageType: 'document', mediaUrl: null, content: null })
  assert.match(oldDoc, /Documento recebido/)
  assert.doesNotMatch(oldDoc, /<a /)
  assert.match(render({ messageType: 'sticker', mediaUrl: null, content: null }), /Figurinha/)
})

test('o que já existia continua igual: imagem enviada com URL, áudio do SAC e texto', () => {
  const outbound = render({ direction: 'outbound', sentBy: 'human', messageType: 'image', mediaUrl: 'https://cdn.example.test/foto.jpg', content: 'segue' })
  assert.match(outbound, /<img[^>]+src="https:\/\/cdn\.example\.test\/foto\.jpg"/)
  assert.match(outbound, /segue/)
  const audio = render({ messageType: 'audio', mediaUrl: 'wa-media:1234567890' })
  assert.match(audio, /<audio[^>]+src="\/api\/inbox\/messages\/42\/audio"/)
  assert.doesNotMatch(audio, /wa-media/)
  const text = render({ content: 'bom dia' })
  assert.match(text, /bom dia/)
  assert.doesNotMatch(text, /<img|<video|<audio/)
})

test('mídia enviada pelo atendente usa as mesmas rotas autenticadas do WhatsApp', () => {
  const outbound = { direction: 'outbound', sentBy: 'human' }
  const image = render({ ...outbound, sendState: 'accepted', messageType: 'image', mediaUrl: 'wa-file:1234567890', content: 'Legenda' })
  assert.match(image, /href="\/api\/inbox\/messages\/42\/media"/)
  assert.match(image, /<img[^>]+src="\/api\/inbox\/messages\/42\/media"/)
  assert.match(image, /Legenda/)
  const audio = render({ ...outbound, messageType: 'audio', mediaUrl: 'wa-media:1234567890' })
  assert.match(audio, /<audio[^>]+src="\/api\/inbox\/messages\/42\/audio"/)
  assert.doesNotMatch(audio, /aguardando transcrição/)
  const uazAudio = render({ ...outbound, messageType: 'audio', mediaUrl: 'wa-file:uaz:abcdef123456' })
  assert.match(uazAudio, /<audio[^>]+src="\/api\/inbox\/messages\/42\/media"/)
  const doc = render({ ...outbound, messageType: 'document', mediaUrl: 'wa-file:uaz:abcdef123456:Teste.pdf' })
  assert.match(doc, /href="\/api\/inbox\/messages\/42\/media"/)
  assert.match(doc, /Teste\.pdf/)
  const failed = render({ ...outbound, messageType: 'image', sendState: 'failed', sendError: 'Arquivo recusado' })
  assert.match(failed, /Arquivo recusado/)
  assert.doesNotMatch(image + audio + uazAudio + doc, /wa-file|wa-media/)
})

// ---- Instagram: mediaUrl é URL https de CDN (nunca wa-file), sem rota intermediária ----
const IG_CDN = 'https://scontent-gru1-1.cdninstagram.com/v/t51/abc123.jpg?sig=a&b=c'

function renderIg(overrides: Partial<InboxMessage>) {
  return render({ channel: 'instagram', phone: 'ig:1789', ...overrides })
}

test('Instagram imagem: <img> direto da CDN, sem referrer, e o texto continua visível', () => {
  const html = renderIg({ messageType: 'image', mediaUrl: IG_CDN, content: 'Enviou uma imagem' })
  assert.match(html, /<img[^>]+src="https:\/\/scontent-gru1-1\.cdninstagram\.com\/v\/t51\/abc123\.jpg\?sig=a&amp;b=c"/)
  assert.match(html, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/i)
  assert.match(html, /loading="lazy"/)
  assert.match(html, /Enviou uma imagem/)
  assert.doesNotMatch(html, /messages\/42\/media/)
})

test('Instagram imagem sem URL: nada de <img> quebrada, texto aparece', () => {
  const html = renderIg({ messageType: 'image', mediaUrl: null, content: 'Enviou uma imagem' })
  assert.doesNotMatch(html, /<img/)
  assert.match(html, /Enviou uma imagem/)
  const bare = renderIg({ messageType: 'image', mediaUrl: null, content: null })
  assert.doesNotMatch(bare, /<img/)
  assert.match(bare, /Imagem recebida/)
})

test('Instagram figurinha e coração: imagem pequena da CDN', () => {
  const html = renderIg({ messageType: 'sticker', mediaUrl: IG_CDN, content: 'Enviou uma figurinha' })
  assert.match(html, /<img[^>]+alt="Figurinha"/)
  assert.match(html, /src="https:\/\/scontent-gru1-1\.cdninstagram\.com\//)
  assert.match(html, /max-w-\[160px\]/)
  const heart = renderIg({ messageType: 'sticker', mediaUrl: null, content: 'Enviou um coração' })
  assert.doesNotMatch(heart, /<img/)
  assert.match(heart, /Enviou um coração/)
})

test('Instagram vídeo: player com controles apontando para a CDN', () => {
  const html = renderIg({ messageType: 'video', mediaUrl: IG_CDN, content: 'Enviou um vídeo' })
  assert.match(html, /<video[^>]+controls/)
  assert.match(html, /<video[^>]+src="https:\/\/scontent-gru1-1\.cdninstagram\.com\//)
  assert.match(html, /Enviou um vídeo/)
})

test('Instagram compartilhamento: ícone, link da página clicável com noopener noreferrer e botão da prévia; prévia nunca vira <img>', () => {
  const html = renderIg({
    messageType: 'share',
    mediaUrl: IG_CDN,
    content: 'Compartilhou um reel: https://www.instagram.com/reel/AbC123/.\nolha isso',
  })
  assert.match(html, /<a[^>]+href="https:\/\/www\.instagram\.com\/reel\/AbC123\/"[^>]*rel="noopener noreferrer"/)
  assert.match(html, /<a[^>]+target="_blank"/)
  assert.match(html, /Compartilhou um reel/)
  assert.match(html, /olha isso/)
  assert.match(html, /Abrir mídia compartilhada/)
  assert.match(html, /<a[^>]+href="https:\/\/scontent-gru1-1\.cdninstagram\.com\/[^"]*"[^>]*rel="noopener noreferrer"/)
  assert.doesNotMatch(html, /<img|<video/)
  // o ponto final colado no link não entra no href
  assert.doesNotMatch(html, /AbC123\/\."/)
})

test('Instagram compartilhamento: link de domínio estranho e javascript: ficam como texto, sem <a>', () => {
  const html = renderIg({
    messageType: 'share',
    mediaUrl: null,
    content: 'Compartilhou um post: https://evil.example.com/x e https://instagram.com.evil.test/p javascript:alert(1)',
  })
  assert.doesNotMatch(html, /<a[\s>]/)
  assert.match(html, /https:\/\/evil\.example\.com\/x/)
  const hostile = renderIg({ messageType: 'share', mediaUrl: 'javascript:alert(1)', content: 'Compartilhou um post' })
  assert.doesNotMatch(hostile, /<a[\s>]|javascript:/)
  const http = renderIg({ messageType: 'share', mediaUrl: 'http://scontent.cdninstagram.com/a.jpg', content: 'Compartilhou um post' })
  assert.doesNotMatch(http, /<a[\s>]/)
})

test('Instagram não suportado: aviso discreto, sem mídia e sem link', () => {
  const html = renderIg({ messageType: 'unsupported', mediaUrl: null, content: 'Enviou um conteúdo que o Instagram não permite exibir aqui' })
  assert.match(html, /Enviou um conteúdo que o Instagram não permite exibir aqui/)
  assert.match(html, /italic/)
  assert.doesNotMatch(html, /<img|<video|<audio|<a[\s>]/)
})

test('nenhuma mensagem sem content e sem mídia aparece em branco', () => {
  for (const messageType of ['share', 'unsupported', 'sticker', 'video', 'image', 'document', 'text', 'location', 'contacts', 'reaction']) {
    for (const channel of ['instagram', 'whatsapp']) {
      const html = render({ channel, messageType, content: null, mediaUrl: null })
      // corpo da bolha = tudo menos o cabeçalho (nome do emissor e hora)
      const body = html.replace(/<[^>]*>/g, ' ').replace('Cliente', '').replace(/\d{2}:\d{2}/, '').trim()
      assert.ok(body.length > 3, `${channel}/${messageType} ficou em branco: ${html}`)
    }
  }
  // mídia presente, content vazio e tipo que não tem player: ainda assim mostra algo
  const odd = renderIg({ messageType: 'text', mediaUrl: IG_CDN, content: null })
  assert.match(odd.replace(/<[^>]*>/g, ' '), /Mensagem sem texto/)
  const shareBare = renderIg({ messageType: 'share', mediaUrl: null, content: null })
  assert.match(shareBare, /Compartilhou um conteúdo/)
  const unsupportedBare = renderIg({ messageType: 'unsupported', mediaUrl: null, content: null })
  assert.match(unsupportedBare, /não permite exibir/)
})

test('WhatsApp (wa-file) não ganha referrerPolicy nem texto do Instagram', () => {
  const html = render({ messageType: 'image', mediaUrl: 'wa-file:1234567890' })
  assert.doesNotMatch(html, /referrerpolicy/i)
  assert.doesNotMatch(html, /Abrir mídia compartilhada|Instagram/)
})

// ---- UazAPI: marcador wa-file:uaz: usa a mesma rota autenticada e nunca aparece como src/href/texto ----

test('UazAPI: imagem, figurinha e vídeo usam /api/inbox/messages/<id>/media e o marcador não aparece', () => {
  const image = render({ messageType: 'image', mediaUrl: 'wa-file:uaz:5511999999999%3A3EB0AAA111', content: 'Olha essa foto' })
  assert.match(image, /<img[^>]+src="\/api\/inbox\/messages\/42\/media"/)
  assert.match(image, /Olha essa foto/)
  const sticker = render({ messageType: 'sticker', mediaUrl: 'wa-file:uaz:3EB0AAA111' })
  assert.match(sticker, /<img[^>]+src="\/api\/inbox\/messages\/42\/media"[^>]+alt="Figurinha"|alt="Figurinha"[^>]+src="\/api\/inbox\/messages\/42\/media"/)
  const video = render({ messageType: 'video', mediaUrl: 'wa-file:uaz:3EB0AAA111', content: 'treino' })
  assert.match(video, /<video[^>]+src="\/api\/inbox\/messages\/42\/media"/)
  for (const html of [image, sticker, video]) {
    assert.doesNotMatch(html, /wa-file|uaz:|3EB0AAA111/)
    assert.doesNotMatch(html, /referrerPolicy|referrerpolicy/i)
  }
})

test('UazAPI: documento mostra o nome guardado, link na rota e nunca o marcador', () => {
  const named = render({ messageType: 'document', mediaUrl: 'wa-file:uaz:3EB0AAA111:Contrato%20final.pdf' })
  assert.match(named, /<a[^>]+href="\/api\/inbox\/messages\/42\/media"/)
  assert.match(named, /Contrato final\.pdf/)
  assert.doesNotMatch(named, /wa-file|uaz:/)
  const unnamed = render({ messageType: 'document', mediaUrl: 'wa-file:uaz:3EB0AAA111' })
  assert.match(unnamed, /Documento Anexo/)
  assert.doesNotMatch(unnamed, /wa-file|uaz:/)
})

test('UazAPI: áudio toca pela rota autenticada, nunca com o marcador como src', () => {
  const audio = render({ messageType: 'audio', mediaUrl: 'wa-file:uaz:3EB0AAA111' })
  assert.match(audio, /<audio[^>]+src="\/api\/inbox\/messages\/42\/media"/)
  assert.doesNotMatch(audio, /wa-file|uaz:/)
  // marcador inválido em áudio: sem player e sem vazar o valor
  const broken = render({ messageType: 'audio', mediaUrl: 'wa-file:uaz:../x' })
  assert.doesNotMatch(broken, /<audio/)
  assert.doesNotMatch(broken, /wa-file|uaz:/)
  // áudio da Meta continua igual
  assert.match(render({ messageType: 'audio', mediaUrl: 'wa-media:1234567890' }), /<audio[^>]+src="\/api\/inbox\/messages\/42\/audio"/)
})

test('UazAPI: marcador inválido cai no rótulo e o de imagem enviada usa a rota autenticada', () => {
  for (const mediaUrl of ['wa-file:uaz:', 'wa-file:uaz:../../x', 'wa-file:uaz:%E0%A4%A']) {
    const html = render({ messageType: 'image', mediaUrl })
    assert.doesNotMatch(html, /<img|<a |wa-file|uaz:/, mediaUrl)
    assert.match(html, /Imagem recebida/)
  }
  const outbound = render({ direction: 'outbound', sentBy: 'human', messageType: 'image', mediaUrl: 'wa-file:uaz:3EB0AAA111' })
  assert.match(outbound, /<img[^>]+src="\/api\/inbox\/messages\/42\/media"/)
  assert.doesNotMatch(outbound, /wa-file|uaz:/)
})

test('legenda de anexo enviado é literal inclusive quando a confirmação ainda está pendente', () => {
  const content = '[[HMEDIA:image:https://images.example.test/foto.jpg]] <b>legenda</b>'
  const pending = render({ direction: 'outbound', messageType: 'image', content, sendState: 'pending' })
  const accepted = render({ direction: 'outbound', messageType: 'image', content, sendState: 'accepted', mediaUrl: 'wa-file:1234567890' })
  for (const html of [pending, accepted]) {
    assert.ok(html.includes('[[HMEDIA:image:https://images.example.test/foto.jpg]] &lt;b&gt;legenda&lt;/b&gt;'))
    assert.doesNotMatch(html, /(?:src|href)="https:\/\/images\.example\.test/)
  }
  assert.doesNotMatch(pending, /<img|Enviado/)
  assert.match(accepted, /src="\/api\/inbox\/messages\/42\/media"/)
  assert.match(accepted, /Enviado/)
  const external = render({ direction: 'outbound', messageType: 'document', content, sendState: 'accepted', mediaUrl: 'https://images.example.test/doc.pdf', clientRequestId: 'inbox_attachment_test' })
  assert.doesNotMatch(external, /href="https:|Enviado/)
})
