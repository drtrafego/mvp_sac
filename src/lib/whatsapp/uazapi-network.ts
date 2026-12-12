import { lookup } from 'node:dns/promises'
import https from 'node:https'
import { Readable } from 'node:stream'
import { isBlockedAddress, normalizeHost } from './uazapi-media'

/**
 * Rede da mídia do UazAPI. Duas garantias que o `fetch` global não dá:
 *
 * 1. O nome do servidor é resolvido AQUI e a conexão é fixada no endereço
 *    validado (opção `lookup` do https.request). Não existe segunda resolução
 *    de DNS entre a checagem e o uso, então DNS rebinding não abre a janela.
 *    O TLS continua verificado contra o NOME (SNI e certificado do host).
 * 2. Se QUALQUER endereço do nome (A ou AAAA) for loopback, privado, link-local,
 *    metadata, CGNAT, multicast ou reservado, o servidor é recusado e o token
 *    não sai do SAC.
 *
 * Fica em módulo próprio para os testes da rota trocarem só a rede.
 */

export interface PinnedAddress {
  address: string
  family: 4 | 6
}

export type ResolveResult =
  | { ok: true; pin: PinnedAddress }
  | { ok: false; reason: 'private' | 'dns' }

const DNS_TIMEOUT_MS = 5_000

/** Resolve todos os A/AAAA do host; recusa se qualquer um for de rede interna. */
export async function resolveUazapiHost(hostname: string): Promise<ResolveResult> {
  const host = normalizeHost(hostname)
  try {
    const addresses = await Promise.race([
      lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('dns timeout')), DNS_TIMEOUT_MS).unref()),
    ])
    if (addresses.length === 0) return { ok: false, reason: 'dns' }
    if (addresses.some(entry => isBlockedAddress(entry.address))) return { ok: false, reason: 'private' }
    const first = addresses[0]
    return { ok: true, pin: { address: first.address, family: first.family === 6 ? 6 : 4 } }
  } catch {
    return { ok: false, reason: 'dns' }
  }
}

export interface UazapiRequestInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304])

/**
 * Pedido HTTPS ao servidor do UazAPI com a conexão fixada em `pin`. Nunca segue
 * redirect (3xx volta como resposta), pede `identity` e recusa resposta com
 * Content-Encoding (o tamanho repassado ao navegador tem que bater com os bytes).
 */
export function uazapiRequest(url: string, init: UazapiRequestInit, pin: PinnedAddress): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let target: URL
    try {
      target = new URL(url)
    } catch (error) {
      reject(error)
      return
    }
    if (target.protocol !== 'https:') {
      reject(new Error('somente https'))
      return
    }
    const request = https.request({
      protocol: 'https:',
      hostname: normalizeHost(target.hostname),
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method: init.method ?? 'GET',
      headers: { 'Accept-Encoding': 'identity', ...(init.headers ?? {}) },
      signal: init.signal,
      // Sem segunda resolução: a conexão vai para o endereço já validado.
      lookup: (_host, options, callback) => {
        if (options && typeof options === 'object' && 'all' in options && options.all) {
          ;(callback as unknown as (error: null, addresses: Array<{ address: string; family: number }>) => void)(null, [{ address: pin.address, family: pin.family }])
        } else {
          callback(null, pin.address, pin.family)
        }
      },
    }, incoming => {
      try {
        const status = incoming.statusCode ?? 502
        const encoding = incoming.headers['content-encoding']
        if (encoding && String(encoding).toLowerCase() !== 'identity') {
          incoming.destroy()
          reject(new Error('content-encoding não suportado'))
          return
        }
        const headers = new Headers()
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) value.forEach(item => headers.append(name, item))
          else if (typeof value === 'string') headers.set(name, value)
        }
        if (NULL_BODY_STATUS.has(status)) {
          incoming.resume()
          resolve(new Response(null, { status, headers }))
          return
        }
        resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers }))
      } catch (error) {
        incoming.destroy()
        reject(error)
      }
    })
    request.on('error', reject)
    if (init.body !== undefined) request.write(init.body)
    request.end()
  })
}
