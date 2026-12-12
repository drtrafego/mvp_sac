// Rede real do UazAPI (sem mocks de módulo): conexão https fixada no endereço validado, TLS verificado pelo NOME,
// redirect devolvido (nunca seguido), Content-Encoding recusado. Servidor local com certificado de teste.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveUazapiHost, uazapiRequest } from '../src/lib/whatsapp/uazapi-network'

const dir = mkdtempSync(join(tmpdir(), 'uaz-tls-'))
function makeCert(name: string) {
  const key = join(dir, `${name}.key`)
  const crt = join(dir, `${name}.crt`)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '1', '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`], { stdio: 'ignore' })
  return { key: readFileSync(key), cert: readFileSync(crt) }
}

const GOOD_HOST = 'uaz.teste.example'
const good = makeCert(GOOD_HOST)
const seen: Array<{ method?: string; url?: string; token?: string | string[]; host?: string; body: string }> = []
const server = https.createServer(good, (req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, token: req.headers.token, host: req.headers.host, body })
    if (req.url === '/redirect') { res.writeHead(302, { Location: 'https://evil.example/x' }); res.end(); return }
    if (req.url === '/gzip') { res.writeHead(200, { 'Content-Encoding': 'gzip' }); res.end('xx'); return }
    if (req.url === '/nobody') { res.writeHead(204); res.end(); return }
    if (req.url === '/slow') return
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '11' })
    res.end('{"ok":true}')
  })
})
const ready = new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
const globalCa = https.globalAgent.options.ca
https.globalAgent.options.ca = [good.cert]
const pin = { address: '127.0.0.1', family: 4 as const }

test.after(() => {
  https.globalAgent.options.ca = globalCa
  server.close()
  server.closeAllConnections()
  rmSync(dir, { recursive: true, force: true })
})

test('conexão vai para o endereço FIXADO (sem DNS: o nome nem existe) e o TLS valida o NOME', async () => {
  const port = await ready
  const response = await uazapiRequest(`https://${GOOD_HOST}:${port}/message/download`, { method: 'POST', headers: { token: 'token-de-teste', 'Content-Type': 'application/json' }, body: '{"id":"ABC"}' }, pin)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true })
  const last = seen.at(-1)
  assert.equal(last?.method, 'POST')
  assert.equal(last?.token, 'token-de-teste')
  assert.equal(last?.body, '{"id":"ABC"}')
  assert.equal(last?.host, `${GOOD_HOST}:${port}`)
})

test('ponto final no nome é normalizado e o certificado continua conferindo', async () => {
  const port = await ready
  const response = await uazapiRequest(`https://${GOOD_HOST}.:${port}/x`, {}, pin)
  assert.equal(response.status, 200)
  await response.arrayBuffer()
})

test('certificado de OUTRO nome (servidor impostor no IP fixado) é recusado', async () => {
  const port = await ready
  await assert.rejects(uazapiRequest(`https://outro-nome.example:${port}/x`, { headers: { token: 'token-de-teste' } }, pin))
})

test('http, URL inválida e redirect: http recusado, 3xx devolvido sem seguir', async () => {
  const port = await ready
  await assert.rejects(uazapiRequest(`http://${GOOD_HOST}:${port}/x`, {}, pin), /https/)
  await assert.rejects(uazapiRequest('não é url', {}, pin))
  const before = seen.length
  const redirect = await uazapiRequest(`https://${GOOD_HOST}:${port}/redirect`, { headers: { token: 'token-de-teste' } }, pin)
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get('location'), 'https://evil.example/x')
  assert.equal(seen.length, before + 1, 'o Location nunca foi visitado')
  await redirect.arrayBuffer()
})

test('Content-Encoding é recusado e 204 vira resposta sem corpo', async () => {
  const port = await ready
  await assert.rejects(uazapiRequest(`https://${GOOD_HOST}:${port}/gzip`, {}, pin), /content-encoding/)
  const empty = await uazapiRequest(`https://${GOOD_HOST}:${port}/nobody`, {}, pin)
  assert.equal(empty.status, 204)
  assert.equal(empty.body, null)
})

test('abort pelo signal interrompe o pedido', async () => {
  const port = await ready
  const controller = new AbortController()
  const pending = uazapiRequest(`https://${GOOD_HOST}:${port}/slow`, { signal: controller.signal }, pin)
  setTimeout(() => controller.abort(), 50)
  await assert.rejects(pending)
})

test('resolução: IP literal e nomes internos são recusados como privados', async () => {
  for (const host of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', 'localhost']) {
    const result = await resolveUazapiHost(host)
    assert.deepEqual(result, { ok: false, reason: 'private' }, host)
  }
})
