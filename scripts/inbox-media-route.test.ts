import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

type MessageRow = { mediaUrl: string | null; messageType: string | null; direction?: string }
type SettingsRow = { metaAccessToken: string | null }

let messageRows: MessageRow[] = []
let settingsRows: SettingsRow[] = []
let selectCalls = 0
let messageWhere: SQL | null = null
const dialect = new PgDialect()

const db = {
  select: () => {
    const call = selectCalls++
    return {
      from: () => ({
        where: (condition: SQL) => {
          if (call === 0) messageWhere = condition
          return { limit: async () => call === 0 ? messageRows : settingsRows }
        },
      }),
    }
  },
}

mock.module('@/lib/db', { namedExports: { db } })
mock.module('@/lib/auth', { namedExports: { requireCompany: async () => ({ id: 7 }) } })

function configure(message: MessageRow[] = [], settings: SettingsRow[] = [{ metaAccessToken: 'segredo-de-teste' }]) {
  messageRows = message
  settingsRows = settings
  selectCalls = 0
  messageWhere = null
}

function request(range?: string) {
  return new Request('https://sac.test/api/inbox/messages/42/media', { headers: range ? { Range: range } : undefined })
}

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })

async function withFetch(handler: typeof fetch, run: () => Promise<void>) {
  const realFetch = globalThis.fetch
  globalThis.fetch = handler
  try { await run() } finally { globalThis.fetch = realFetch }
}

async function main() {
  const route = await import('../src/app/api/inbox/messages/[messageId]/media/route')
  const call = (range?: string, id = '42') => route.GET(request(range), { params: Promise.resolve({ messageId: id }) })

  test('id de mensagem inválido: 400 sem tocar no banco', async () => {
    configure()
    for (const id of ['abc', '0', '-1', '1.5', '']) assert.equal((await call(undefined, id)).status, 400, id)
    assert.equal(selectCalls, 0)
  })

  test('consulta restringe empresa, id, direção e tipos de mídia (áudio só para o marcador do UazAPI)', async () => {
    configure([])
    const response = await call()
    assert.equal(response.status, 404)
    assert.deepEqual(await response.json(), { error: 'Mídia indisponível (a Meta guarda a mídia por 30 dias).' })
    assert.equal(selectCalls, 1, 'não busca a credencial quando a mensagem não é da empresa')
    const query = dialect.sqlToQuery(messageWhere as SQL)
    for (const param of [42, 7, 'inbound', 'outbound', 'whatsapp', 'image', 'video', 'document', 'sticker']) {
      assert.ok(query.params.includes(param), `consulta deveria filtrar por ${String(param)}: ${JSON.stringify(query.params)}`)
    }
    // 'audio' entra na consulta só por causa do marcador wa-file:uaz: (UazAPI); áudio da Meta (wa-media:) segue na rota /audio e aqui dá 404.
    assert.ok(query.params.includes('audio'))
  })

  test('não busca a Meta sem marcador wa-file válido (nem com marcador de áudio, nem com URL)', async () => {
    for (const mediaUrl of ['wa-media:1234567890', 'https://cdn.example.test/a.png', 'wa-file:abc', null]) {
      configure([{ mediaUrl, messageType: 'image' }])
      let calls = 0
      await withFetch((async () => { calls++; throw new Error('não deveria chamar a Meta') }) as typeof fetch, async () => {
        assert.equal((await call()).status, 404, String(mediaUrl))
      })
      assert.equal(calls, 0)
    }
  })

  test('áudio com marcador da Meta (wa-media: ou wa-file:) não passa por esta rota: 404 sem chamar a Meta', async () => {
    for (const mediaUrl of ['wa-media:1234567890', 'wa-file:1234567890']) {
      configure([{ mediaUrl, messageType: 'audio' }])
      let calls = 0
      await withFetch((async () => { calls++; throw new Error('não deveria chamar a Meta') }) as typeof fetch, async () => {
        assert.equal((await call()).status, 404, mediaUrl)
      })
      assert.equal(calls, 0)
    }
  })

  test('marcador do UazAPI nunca é resolvido como id da Meta (nenhuma chamada ao Graph com o token da Meta)', async () => {
    configure([{ mediaUrl: 'wa-file:uaz:3EB0AAA111', messageType: 'image' }], [{ metaAccessToken: 'segredo-de-teste' }])
    const urls: string[] = []
    await withFetch((async (input: RequestInfo | URL) => { urls.push(String(input)); throw new Error('sem rede') }) as typeof fetch, async () => {
      // empresa sem UazAPI configurado: 409, e o token da Meta não sai
      assert.equal((await call()).status, 409)
    })
    assert.deepEqual(urls, [])
  })

  test('sem token da empresa: 409 e nenhuma chamada à Meta', async () => {
    configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'image' }], [{ metaAccessToken: '  ' }])
    let calls = 0
    await withFetch((async () => { calls++; throw new Error('x') }) as typeof fetch, async () => {
      assert.equal((await call()).status, 409)
    })
    assert.equal(calls, 0)
  })

  test('imagem: bytes, MIME validado, inline, nosniff, CSP e token só nos pedidos à Meta', async () => {
    configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'image' }])
    const calls: Array<{ url: string; authorization: string | null; redirect: RequestRedirect | undefined }> = []
    await withFetch((async (input, init) => {
      calls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization'), redirect: init?.redirect })
      if (calls.length === 1) return json({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', mime_type: 'image/jpeg' })
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '3' } })
    }) as typeof fetch, async () => {
      const response = await call()
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('content-type'), 'image/jpeg')
      assert.equal(response.headers.get('content-disposition'), 'inline')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(response.headers.get('cache-control'), 'private, max-age=300')
      assert.match(response.headers.get('content-security-policy') ?? '', /sandbox/)
      assert.equal(response.headers.get('content-length'), '3')
      assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3])
      assert.equal([...response.headers.entries()].join('\n').includes('segredo-de-teste'), false)
    })
    assert.deepEqual(calls.map(c => c.url), ['https://graph.facebook.com/v19.0/1234567890', 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1'])
    assert.ok(calls.every(c => c.authorization === 'Bearer segredo-de-teste' && c.redirect === 'manual'))
  })

  test('SVG e MIME fora do grupo viram octet-stream (imagem não executa script na nossa origem)', async () => {
    for (const [mime, expected] of [['image/svg+xml', 'application/octet-stream'], ['text/html', 'application/octet-stream'], ['image/webp', 'image/webp']] as const) {
      configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'sticker' }])
      let n = 0
      await withFetch((async () => (++n === 1 ? json({ url: 'https://media.whatsapp.net/a', mime_type: mime }) : new Response(new Uint8Array([1])))) as typeof fetch, async () => {
        const response = await call()
        assert.equal(response.headers.get('content-type'), expected, mime)
        await response.arrayBuffer()
      })
    }
  })

  test('documento: attachment com o nome guardado no marcador, ou nome padrão com extensão', async () => {
    const cases = [
      ['wa-file:1234567890:Contrato%20final.pdf', "attachment; filename*=UTF-8''Contrato%20final.pdf"],
      ['wa-file:1234567890', "attachment; filename*=UTF-8''documento-42.pdf"],
      ['wa-file:1234567890:%0D%0ASet-Cookie%3A%20x.pdf', "attachment; filename*=UTF-8''Set-Cookie_%20x.pdf"],
    ] as const
    for (const [mediaUrl, disposition] of cases) {
      configure([{ mediaUrl, messageType: 'document' }])
      let n = 0
      await withFetch((async () => (++n === 1 ? json({ url: 'https://media.whatsapp.net/d', mime_type: 'application/pdf' }) : new Response(new Uint8Array([37, 80])))) as typeof fetch, async () => {
        const response = await call()
        assert.equal(response.headers.get('content-type'), 'application/pdf')
        assert.equal(response.headers.get('content-disposition'), disposition)
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
        await response.arrayBuffer()
      })
    }
  })

  test('vídeo: repassa Range e a resposta parcial', async () => {
    configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'video' }])
    const ranges: Array<string | null> = []
    await withFetch((async (_input, init) => {
      ranges.push(new Headers(init?.headers).get('range'))
      if (ranges.length === 1) return json({ url: 'https://media.whatsapp.net/v', mime_type: 'video/mp4' })
      return new Response(new Uint8Array([1, 2]), { status: 206, headers: { 'Content-Length': '2', 'Content-Range': 'bytes 0-1/10', 'Accept-Ranges': 'bytes' } })
    }) as typeof fetch, async () => {
      const response = await call('bytes=0-1')
      assert.equal(response.status, 206)
      assert.equal(response.headers.get('cache-control'), 'private, max-age=300')
      assert.equal(response.headers.get('content-type'), 'video/mp4')
      assert.equal(response.headers.get('content-range'), 'bytes 0-1/10')
      assert.equal(response.headers.get('accept-ranges'), 'bytes')
      assert.equal(response.headers.get('content-disposition'), 'inline')
      await response.arrayBuffer()
    })
    assert.deepEqual(ranges, [null, 'bytes=0-1'])
  })

  test('host fora da lista, porta diferente de 443 e redirect: 502 sem seguir', async () => {
    for (const url of ['https://attacker.example/a', 'https://media.whatsapp.net:8443/a', 'http://media.whatsapp.net/a']) {
      configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'image' }])
      let calls = 0
      await withFetch((async () => { calls++; return json({ url, mime_type: 'image/jpeg' }) }) as typeof fetch, async () => {
        assert.equal((await call()).status, 502, url)
      })
      assert.equal(calls, 1, `só o Graph foi consultado para ${url}`)
    }

    configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'image' }])
    const inits: Array<RequestInit | undefined> = []
    let cancelled = false
    await withFetch((async (_input, init) => {
      inits.push(init)
      if (inits.length === 1) return json({ url: 'https://media.whatsapp.net/a', mime_type: 'image/jpeg' })
      return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { status: 302, headers: { Location: 'http://127.0.0.1/interno' } })
    }) as typeof fetch, async () => {
      assert.equal((await call()).status, 502)
    })
    assert.equal(inits.length, 2)
    assert.ok(inits.every(init => init?.redirect === 'manual'))
    assert.equal(cancelled, true)

    configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'image' }])
    let graphCalls = 0
    await withFetch((async () => { graphCalls++; return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/x' } }) }) as typeof fetch, async () => {
      assert.equal((await call()).status, 502)
    })
    assert.equal(graphCalls, 1)
  })

  test('mídia expirada na Meta (404/400): 404 com a mensagem em português', async () => {
    for (const status of [404, 400]) {
      configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'image' }])
      await withFetch((async () => new Response(JSON.stringify({ error: { message: 'x' } }), { status })) as typeof fetch, async () => {
        const response = await call()
        assert.equal(response.status, 404)
        assert.deepEqual(await response.json(), { error: 'Mídia indisponível (a Meta guarda a mídia por 30 dias).' })
      })
    }
  })

  test('limite de 25 MB: aviso por Content-Length e corte do stream sem tamanho declarado', async () => {
    configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'video' }])
    let cancelled = false
    let n = 0
    await withFetch((async () => (++n === 1
      ? json({ url: 'https://media.whatsapp.net/v', mime_type: 'video/mp4' })
      : new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { headers: { 'Content-Length': String(30 * 1024 * 1024) } }))) as typeof fetch, async () => {
      const response = await call()
      assert.equal(response.status, 413)
      assert.match(String((await response.json()).error), /25 MB/)
    })
    assert.equal(cancelled, true)

    configure([{ mediaUrl: 'wa-file:1234567890', messageType: 'video' }])
    n = 0
    await withFetch((async () => {
      if (++n === 1) return json({ url: 'https://media.whatsapp.net/v', mime_type: 'video/mp4' })
      let sent = 0
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ >= 30) return controller.close()
          controller.enqueue(new Uint8Array(1024 * 1024))
        },
      }))
    }) as typeof fetch, async () => {
      const response = await call()
      assert.equal(response.status, 200)
      await assert.rejects(response.arrayBuffer(), 'o stream precisa falhar ao passar de 25 MB')
    })
  })

  test('documento enviado aceita resposta em partes de até 3 MiB e recusa total acima do limite', async () => {
    for (const [size, status] of [[3, 206], [4, 413]] as const) {
      configure([{ mediaUrl: 'wa-file:1234567890:Manual.pdf', messageType: 'document', direction: 'outbound' }])
      let calls = 0
      await withFetch(async () => (++calls === 1
        ? json({ url: 'https://media.whatsapp.net/manual', mime_type: 'application/pdf' })
        : new Response(new Uint8Array([37, 80]), {
          status: 206, headers: { 'Content-Length': '2', 'Content-Range': `bytes 0-1/${size * 1024 * 1024}` },
        })), async () => {
        const response = await call('bytes=0-1')
        assert.equal(response.status, status)
        if (status === 206) {
          assert.match(response.headers.get('content-disposition') ?? '', /Manual\.pdf/)
          assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([37, 80]))
        } else {
          assert.match(String((await response.json()).error), /3 (MB|MiB)/)
        }
      })
    }
  })
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
