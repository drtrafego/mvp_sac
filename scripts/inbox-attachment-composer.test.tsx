import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  AttachmentControls, AttachmentPreview, checkComposerAttachmentIntent, definitiveComposerAttachmentResponse,
  rememberComposerAttachment, uploadComposerAttachment,
} from '../src/components/inbox/ComposerAttachments'
import { ATTACHMENT_MAX_BYTES, supportedRecordingMime } from '../src/lib/whatsapp/attachment'

const noop = () => undefined

test('clipe ao lado de gravar e alternativa para navegador que só grava WebM', () => {
  const controls = { disabled: false, phase: 'idle' as const, onFile: noop, onRecord: noop, onStop: noop }
  const enabled = renderToStaticMarkup(<AttachmentControls {...controls} recordingSupported />)
  assert.match(enabled, /aria-label="Anexar arquivo"/)
  assert.match(enabled, /accept="[^"]*\.jpeg[^"]*\.webp[^"]*\.mp3[^"]*\.ogg[^"]*\.pdf[^"]*\.xlsx"/)
  assert.doesNotMatch(enabled, /\.webm/)
  const recordTag = enabled.match(/<button[^>]+aria-label="Gravar áudio"[^>]*>/)?.[0] ?? ''
  assert.ok(recordTag)
  assert.doesNotMatch(recordTag, / disabled=""/)
  const incompatible = renderToStaticMarkup(<AttachmentControls {...controls} recordingSupported={false} />)
  assert.match(incompatible, /Use Anexar para enviar um áudio/)
  assert.match(incompatible, /<button[^>]+aria-label="Gravar áudio"[^>]+ disabled=""/)
  assert.match(renderToStaticMarkup(<AttachmentControls {...controls} phase="recording" recordingSupported />), /aria-label="Parar gravação"/)
  assert.equal(supportedRecordingMime({ isTypeSupported: () => true }), 'audio/ogg;codecs=opus')
  assert.equal(supportedRecordingMime({ isTypeSupported: mime => mime === 'audio/mp4' }), 'audio/mp4')
  assert.equal(supportedRecordingMime({ isTypeSupported: mime => mime === 'audio/webm' }), null)
})

test('prévia removível de imagem, documento e áudio com legenda só onde aceita', () => {
  const options = { caption: 'Legenda da foto', disabled: false, captionLocked: false, onCaption: noop, onRemove: noop, onKeyDown: noop }
  const image = renderToStaticMarkup(<AttachmentPreview {...options} attachment={{
    file: new File(['foto'], 'foto.jpg'), kind: 'image', url: 'blob:foto',
  }} />)
  assert.match(image, /<img(?=[^>]+alt="Prévia da imagem")(?=[^>]+src="blob:foto")/)
  assert.match(image, /Remover anexo/)
  assert.match(image, /aria-label="Legenda do anexo"/)
  assert.match(image, /Legenda da foto/)
  const doc = renderToStaticMarkup(<AttachmentPreview {...options} attachment={{
    file: new File(['documento'], 'contrato.pdf'), kind: 'document', url: 'blob:documento',
  }} />)
  assert.match(doc, /contrato\.pdf/)
  assert.match(doc, /Legenda da foto/)
  const audio = renderToStaticMarkup(<AttachmentPreview {...options} attachment={{
    file: new File(['audio'], 'voz.ogg'), kind: 'audio', url: 'blob:voz',
  }} />)
  assert.match(audio, /<audio[^>]+controls[^>]+src="blob:voz"/)
  assert.doesNotMatch(audio, /<textarea/)
})

test('ChatWindow mantém Enter, Shift+Enter, escolha de template e limita o anexo ao WhatsApp', () => {
  const source = readFileSync(new URL('../src/components/inbox/ChatWindow.tsx', import.meta.url), 'utf8')
  assert.match(source, /e\.key === 'Enter' && !e\.shiftKey[^\n]*\) \{\s+e\.preventDefault\(\)\s+handleSend\(\)/)
  assert.match(source, /onKeyDown=\{handleComposerKeyDown\}/)
  assert.match(source, /showAttachmentControls = threadChannel === 'whatsapp' && !historyMode/)
  assert.match(source, /showAttachmentControls && !selectedMetaTemplate \? attachment : null/)
  assert.match(source, /method: 'POST', headers: \{ 'Content-Type': 'application\/json', 'X-Client-Request-Id'/)
  assert.match(source, /messageType: 'template'/)
  assert.match(source, /flex items-end gap-1 sm:gap-2/)
})

test('cliente envia o arquivo inteiro com legenda em um multipart de até 3 MiB', async t => {
  const file = new File([new Uint8Array(ATTACHMENT_MAX_BYTES)], 'contrato.pdf')
  let sendStarted = 0
  const transport = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/inbox/42/attachments')
    assert.equal(init.method, 'POST')
    const form = init.body as FormData
    assert.equal(form.get('clientRequestId'), 'test-key')
    assert.equal(form.get('recipientPhone'), '12025550142')
    assert.equal(form.get('caption'), 'Assine aqui')
    assert.equal(form.get('file'), file)
    assert.equal(form.get('index'), null)
    assert.equal(form.get('size'), null)
    return Response.json({ message: { sendState: 'accepted' } })
  })
  const { data } = await uploadComposerAttachment(42, { file, kind: 'document', url: 'blob:pdf' }, 'test-key', '12025550142', 'Assine aqui',
    '1:actor', () => { sendStarted++ })
  assert.equal(data.message.sendState, 'accepted')
  assert.equal(transport.mock.callCount(), 1)
  assert.equal(sendStarted, 1)
})

test('áudio e documento acima de 3 MiB são recusados pelo compositor', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response())
  for (const [kind, name] of [['document', 'manual.pdf'], ['audio', 'voz.ogg']] as const) {
    const file = new File([new Uint8Array(ATTACHMENT_MAX_BYTES + 1)], name)
    const { data } = await uploadComposerAttachment(42, { file, kind, url: 'blob:draft' }, 'test-key', '12025550142', '', '1:actor', noop)
    assert.match(data.error, /3 MiB/)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('canvas preserva PNG de WebP quando cabe e exporta JPEG para imagem grande', async t => {
  const modes: string[] = []
  let reject = false
  let pngTooLarge = false
  let closed = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const file = (init.body as FormData).get('file') as File
    assert.ok(file.size <= ATTACHMENT_MAX_BYTES)
    modes.push(file.type)
    assert.match(file.name, file.type === 'image/png' ? /\.png$/ : /\.jpg$/)
    return Response.json({ message: { sendState: 'accepted' } })
  })
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true, value: async () => ({ width: 5000, height: 3000, close() { closed++ } }),
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true, value: { createElement: () => ({
      getContext: () => ({ fillRect: noop, drawImage: noop }),
      toBlob(callback: (value: Blob) => void, type: string, quality?: number) {
        const size = reject || (type === 'image/png' && pngTooLarge) || (quality != null && quality > 0.7)
          ? ATTACHMENT_MAX_BYTES + 1 : 1200
        callback(new Blob([new Uint8Array(size)], { type }))
      },
    }) },
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document')
    Reflect.deleteProperty(globalThis, 'createImageBitmap')
  })
  const upload = (name: string, bytes: number) => uploadComposerAttachment(42, {
    file: new File([new Uint8Array(bytes)], name), kind: 'image', url: 'blob:image',
  }, 'image-key', '11933334444', '', '1:actor', noop)
  await upload('foto.webp', 512)
  pngTooLarge = true
  await upload('foto.webp', 512)
  await upload('foto.png', ATTACHMENT_MAX_BYTES + 1)
  reject = true
  const { data } = await upload('foto.jpg', ATTACHMENT_MAX_BYTES + 1)
  assert.match(data.error, /3 MiB/)
  assert.deepEqual(modes, ['image/png', 'image/jpeg', 'image/jpeg'])
  assert.equal(closed, 4)
})

function mockStorage(t: TestContext) {
  const storage = new Map<string, string>()
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true, value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  })
  t.after(() => { Reflect.deleteProperty(globalThis, 'sessionStorage') })
  return storage
}

test('recarga consulta intenção persistida antes de liberar outro envio e não remove chave em estado incerto', async t => {
  const storage = mockStorage(t)
  let state = 'uncertain'
  const transport = t.mock.method(globalThis, 'fetch', async (url: string) => {
    const requestId = new URL(url, 'http://localhost').searchParams.get('requestId')
    return Response.json({
      scope: '1:actor',
      pending: state === 'uncertain' ? { id: 17, sendState: state } : undefined,
      message: requestId === 'key-reload' ? { id: 17, clientRequestId: requestId, sendState: state } : undefined,
    })
  })
  rememberComposerAttachment(42, '1:actor', 'key-reload')
  assert.equal((await checkComposerAttachmentIntent(42)).pending?.id, 17)
  assert.equal((await checkComposerAttachmentIntent(42)).pending?.id, 17)
  assert.equal(storage.size, 1)
  assert.equal(transport.mock.calls[1].arguments[0], '/api/inbox/42/attachments?requestId=key-reload')
  assert.equal(transport.mock.callCount(), 2)

  state = 'accepted'
  assert.equal((await checkComposerAttachmentIntent(42)).reconciled, true)
  assert.equal(storage.size, 0)
  assert.deepEqual(await checkComposerAttachmentIntent(42), { scope: '1:actor', pending: undefined, reconciled: false })
  assert.equal(transport.mock.calls.at(-1)?.arguments[0], '/api/inbox/42/attachments')
})

test('resposta ambígua mantém o rascunho e a conferência consulta o estado sem POST', async t => {
  for (const status of [202, 408, 500, 502, 503]) {
    assert.equal(definitiveComposerAttachmentResponse(new Response(null, { status }), { rejected: status !== 202 }, 'lost'), false)
  }
  assert.equal(definitiveComposerAttachmentResponse(new Response(null, { status: 415 }), { rejected: true }, 'lost'), true)
  assert.equal(definitiveComposerAttachmentResponse(new Response(null, { status: 200 }), {
    message: { id: 17, direction: 'outbound', content: null, createdAt: null, sendState: 'uncertain', clientRequestId: 'lost' },
  }, 'lost'), false)

  const storage = mockStorage(t)
  rememberComposerAttachment(42, '1:actor', 'lost')
  const read = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.ok(url.endsWith('?requestId=lost'))
    assert.equal(init.method, undefined)
    return Response.json({ scope: '1:actor' })
  })
  assert.equal((await checkComposerAttachmentIntent(42)).reconciled, false)
  assert.equal(storage.size, 0)
  assert.equal(read.mock.callCount(), 1)
})

test('trocar de atendente descarta a chave local e mantém a intenção encontrada sem chave', async t => {
  const storage = mockStorage(t)
  rememberComposerAttachment(42, '1:actor-a', 'chave-da-sessao-anterior')
  const transport = t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    assert.equal(init?.method, undefined)
    return Response.json({ scope: '1:actor-b', pending: { id: 55, sendState: 'uncertain' } })
  })
  const status = await checkComposerAttachmentIntent(42)
  assert.equal(storage.size, 0)
  assert.equal(status.message, undefined)
  assert.equal(status.pending?.id, 55)
  assert.equal((await checkComposerAttachmentIntent(42)).pending?.id, 55)
  assert.equal(transport.mock.calls.at(-1)?.arguments[0], '/api/inbox/42/attachments')
})
