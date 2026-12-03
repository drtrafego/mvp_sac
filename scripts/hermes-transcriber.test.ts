import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isHermesTranscriberConfigured,
  resolveHermesTranscribeTarget,
  transcribeWithHermes,
} from '../src/lib/hermes-transcriber'

const PUBLIC_BASE = 'https://api.transcrever.casaldotrafego.com'
const PUBLIC_ENDPOINT = `${PUBLIC_BASE}/transcribe-upload`
const SECRET = 'token-de-teste-nao-real-0123456789'

function audioFile(type = 'audio/ogg', bytes = [1, 2, 3]): File {
  return new File([Uint8Array.from(bytes)], 'gravacao.ogg', { type })
}

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const keys = Object.keys(env)
  const old = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  const originalFetch = globalThis.fetch
  try {
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
    return await fn()
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
  }
}

test('aceita só o host público exato em https e normaliza para /transcribe-upload', () => {
  for (const raw of [PUBLIC_BASE, `${PUBLIC_BASE}/`, `${PUBLIC_BASE}/transcribe`, `${PUBLIC_BASE}/transcribe-upload`, 'HTTPS://API.TRANSCREVER.CASALDOTRAFEGO.COM']) {
    const target = resolveHermesTranscribeTarget(raw)
    assert.deepEqual(target, { ok: true, endpoint: PUBLIC_ENDPOINT, kind: 'public' }, raw)
  }
})

test('recusa host público parecido, http, porta, credencial, caminho e terceiros', () => {
  const recusadas = [
    'http://api.transcrever.casaldotrafego.com',
    'https://api.transcrever.casaldotrafego.com:8443',
    'https://api.transcrever.casaldotrafego.com.evil.example',
    'https://evil.example/api.transcrever.casaldotrafego.com',
    'https://x.api.transcrever.casaldotrafego.com',
    'https://transcrever.casaldotrafego.com',
    'https://casaldotrafego.com',
    'https://user:pass@api.transcrever.casaldotrafego.com',
    'https://api.transcrever.casaldotrafego.com/outra/rota',
    'https://api.transcrever.casaldotrafego.com?x=1',
    'https://api.openai.com',
    'https://generativelanguage.googleapis.com',
    'https://8.8.8.8',
    'ftp://127.0.0.1',
    'não é url',
  ]
  for (const raw of recusadas) assert.equal(resolveHermesTranscribeTarget(raw).ok, false, raw)
  assert.equal(resolveHermesTranscribeTarget('').ok, false)
  assert.equal(resolveHermesTranscribeTarget(undefined).ok, false)
})

test('mantém o destino local/privado de desenvolvimento', () => {
  assert.deepEqual(resolveHermesTranscribeTarget('http://127.0.0.1:8765/transcribe'), { ok: true, endpoint: 'http://127.0.0.1:8765/transcribe-upload', kind: 'private' })
  assert.equal(resolveHermesTranscribeTarget('http://localhost:8765').ok, true)
  assert.equal(resolveHermesTranscribeTarget('http://host.docker.internal:8765').ok, true)
  assert.equal(resolveHermesTranscribeTarget('http://192.168.1.10:8765').ok, true)
  assert.equal(resolveHermesTranscribeTarget('http://172.32.0.1:8765').ok, false)
})

test('isHermesTranscriberConfigured exige token no destino público', () => {
  assert.equal(isHermesTranscriberConfigured({ HERMES_TRANSCRIBE_URL: PUBLIC_BASE }), false)
  assert.equal(isHermesTranscriberConfigured({ HERMES_TRANSCRIBE_URL: PUBLIC_BASE, HERMES_TRANSCRIBE_TOKEN: SECRET }), true)
  assert.equal(isHermesTranscriberConfigured({ HERMES_TRANSCRIBE_URL: 'http://127.0.0.1:8765' }), true)
  assert.equal(isHermesTranscriberConfigured({}), false)
})

test('envia multipart com o áudio, language=pt e o header X-Transcritor-Token', async () => {
  await withEnv({ HERMES_TRANSCRIBE_URL: PUBLIC_BASE, HERMES_TRANSCRIBE_TOKEN: SECRET }, async () => {
    let calledUrl = ''
    let calledInit: RequestInit | undefined
    let sentBytes: Uint8Array | null = null
    let sentName = ''
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      calledUrl = String(input)
      calledInit = init
      const form = init?.body as FormData
      const part = form.get('file') as File
      sentName = part.name
      sentBytes = new Uint8Array(await part.arrayBuffer())
      assert.equal(form.get('language'), 'pt')
      return new Response(JSON.stringify({ status: 'success', text: ' texto transcrito ' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const result = await transcribeWithHermes(audioFile('audio/ogg; codecs=opus'))

    assert.equal(result.transcript, 'texto transcrito')
    assert.equal(result.provider, 'hermes-local')
    assert.equal(calledUrl, PUBLIC_ENDPOINT)
    assert.equal(calledInit?.method, 'POST')
    assert.ok(calledInit?.body instanceof FormData)
    const headers = calledInit?.headers as Record<string, string>
    assert.equal(headers['X-Transcritor-Token'], SECRET)
    assert.equal('Content-Type' in headers, false, 'o boundary do multipart não pode ser sobrescrito')
    assert.equal('Authorization' in headers, false)
    assert.ok(calledInit?.signal instanceof AbortSignal)
    assert.deepEqual(Array.from(sentBytes ?? []), [1, 2, 3])
    assert.equal(sentName, 'audio.ogg')
  })
})

test('sem env, sem token no destino público ou destino proibido: erro claro e nenhuma chamada de rede', async () => {
  const casos: Array<Record<string, string | undefined>> = [
    { HERMES_TRANSCRIBE_URL: undefined, HERMES_TRANSCRIBE_TOKEN: undefined },
    { HERMES_TRANSCRIBE_URL: PUBLIC_BASE, HERMES_TRANSCRIBE_TOKEN: undefined },
    { HERMES_TRANSCRIBE_URL: 'https://api.openai.com', HERMES_TRANSCRIBE_TOKEN: SECRET },
    { HERMES_TRANSCRIBE_URL: 'https://api.transcrever.casaldotrafego.com.evil.example', HERMES_TRANSCRIBE_TOKEN: SECRET },
  ]
  for (const env of casos) {
    await withEnv(env, async () => {
      let calls = 0
      globalThis.fetch = (async () => { calls += 1; return new Response('{}') }) as typeof fetch
      await assert.rejects(() => transcribeWithHermes(audioFile()), (error: Error) => {
        assert.ok(error.message.length > 10)
        assert.equal(error.message.includes(SECRET), false)
        return true
      })
      assert.equal(calls, 0)
    })
  }
})

test('recusa áudio acima de 25 MB e formato que o transcritor não aceita, sem chamar a rede', async () => {
  await withEnv({ HERMES_TRANSCRIBE_URL: PUBLIC_BASE, HERMES_TRANSCRIBE_TOKEN: SECRET }, async () => {
    let calls = 0
    globalThis.fetch = (async () => { calls += 1; return new Response('{}') }) as typeof fetch
    await assert.rejects(() => transcribeWithHermes({ type: 'audio/ogg', size: 26 * 1024 * 1024 } as unknown as File), /25 MB/)
    await assert.rejects(() => transcribeWithHermes(audioFile('audio/flac')), /formato/i)
    assert.equal(calls, 0)
  })
})

test('erros do serviço (401, 500 com eco do token, rede, timeout, texto vazio) não vazam o token', async () => {
  await withEnv({ HERMES_TRANSCRIBE_URL: PUBLIC_BASE, HERMES_TRANSCRIBE_TOKEN: SECRET }, async () => {
    const respostas: Array<() => Promise<Response>> = [
      async () => new Response('unauthorized', { status: 401 }),
      async () => new Response(JSON.stringify({ detail: `falhou com ${SECRET} no meio` }), { status: 500, headers: { 'content-type': 'application/json' } }),
      async () => { throw Object.assign(new Error(`fetch failed ${SECRET}`), { name: 'TypeError' }) },
      async () => { throw Object.assign(new Error(`timeout ${SECRET}`), { name: 'TimeoutError' }) },
      async () => new Response(JSON.stringify({ status: 'success', text: '  ' }), { status: 200, headers: { 'content-type': 'application/json' } }),
    ]
    const mensagens: string[] = []
    for (const resposta of respostas) {
      globalThis.fetch = resposta as typeof fetch
      await assert.rejects(() => transcribeWithHermes(audioFile()), (error: Error) => {
        mensagens.push(error.message)
        assert.equal(error.message.includes(SECRET), false, error.message)
        return true
      })
    }
    assert.match(mensagens[0], /recusou o acesso/)
    assert.match(mensagens[1], /HTTP 500/)
    assert.match(mensagens[1], /\[oculto\]/)
    assert.match(mensagens[2], /Não foi possível falar/)
    assert.match(mensagens[3], /demorou mais de 2 minutos/)
    assert.match(mensagens[4], /não devolveu texto/)
  })
})
