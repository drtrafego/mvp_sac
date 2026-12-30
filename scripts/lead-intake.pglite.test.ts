// Entrada pública de leads (POST /api/webhooks/leads/[slug]) com Postgres de teste (PGlite).
// Nunca toca DATABASE_URL. Uso:
// node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/lead-intake.pglite.test.ts
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { after, before, describe, mock, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import {
  companies, companyPauseSwitches, newLeadEmailLimits, recoveryLeads, sacAuditEvents, settings, webhookReceived,
} from '@/lib/db/schema'

const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')))
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (specifier: string, options: { namedExports?: Record<string, unknown>; defaultExport?: unknown }) => void
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

let activeDb: Record<string, unknown> | null = null
const dbProxy = new Proxy<Record<string, unknown>>({}, {
  get(_target, prop) {
    if (!activeDb) throw new Error(`Banco de teste ainda não iniciado (${String(prop)})`)
    const value = activeDb[prop as keyof typeof activeDb]
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(activeDb) : value
  },
})
mockModule('@/lib/db', { namedExports: { db: dbProxy } })

const conversionCalls: Array<Record<string, unknown>> = []
mockModule('@/lib/meta-conversions-api', {
  namedExports: {
    META_EVENT_NAMES: { lead: 'Lead' },
    leadEventId: (companyId: number, leadId: number) => `lead_${companyId}_${leadId}`,
    sendConversionEvent: async (params: Record<string, unknown>) => { conversionCalls.push(params); return { ok: true } },
  },
})
const notified: Array<{ companyId: number; id: number }> = []
mockModule('@/lib/notify-lead', {
  namedExports: { notifyNewLead: async (companyId: number, lead: { id: number }) => { notified.push({ companyId, id: lead.id }) } },
})

type Harness = { db: Record<string, (...args: unknown[]) => unknown>; close: () => Promise<void> }
let harness: Harness
let route: typeof import('@/app/api/webhooks/leads/[slug]/route')
let intake: typeof import('@/lib/lead-intake')
const originalSecret = process.env.SAC_WEBHOOK_SECRET
const SECRET = 'segredo-de-teste-nao-real'

function token(companyId: number): string { return intake.leadIntakeToken(companyId, SECRET) }
function post(slug: string, body: unknown, opts: { token?: string | null; headers?: Record<string, string>; contentType?: string; query?: string } = {}): Promise<Response> {
  const tokenValue = opts.token === undefined ? token(slug === 'alfa' ? 1 : 2) : opts.token
  const url = `http://localhost/api/webhooks/leads/${slug}?${tokenValue ? `token=${tokenValue}&` : ''}${opts.query ?? ''}`
  const contentType = opts.contentType ?? 'application/json'
  const raw = typeof body === 'string' ? body : contentType === 'application/json' ? JSON.stringify(body) : new URLSearchParams(body as Record<string, string>).toString()
  const req = new NextRequest(url, { method: 'POST', headers: { 'content-type': contentType, ...(opts.headers ?? {}) }, body: raw })
  return route.POST(req, { params: Promise.resolve({ slug }) })
}
const flush = () => new Promise(resolve => setTimeout(resolve, 50))
const typedDb = () => harness.db as unknown as typeof import('@/lib/db').db

before(async () => {
  process.env.SAC_WEBHOOK_SECRET = SECRET
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = (await createSacTestDatabase([companies, settings, recoveryLeads, sacAuditEvents, webhookReceived, companyPauseSwitches, newLeadEmailLimits])) as unknown as Harness
  activeDb = harness.db as unknown as Record<string, unknown>
  route = await import('@/app/api/webhooks/leads/[slug]/route')
  intake = await import('@/lib/lead-intake')
  await typedDb().insert(companies).values([
    { id: 1, name: 'Empresa Alfa', slug: 'alfa' },
    { id: 2, name: 'Empresa Beta', slug: 'beta' },
  ])
  await typedDb().insert(settings).values([
    { companyId: 1, pipelineColumns: [{ id: 'novos', label: 'Novos Leads', color: '#111' }, { id: 'qualificados', label: 'Qualificados', color: '#222' }, { id: 'contrato-fechado', label: 'CONTRATO FECHADO', color: '#333' }] },
  ])
})

after(async () => {
  if (originalSecret === undefined) delete process.env.SAC_WEBHOOK_SECRET
  else process.env.SAC_WEBHOOK_SECRET = originalSecret
  await harness.close()
})

const leadsOf = (companyId: number) => typedDb().select().from(recoveryLeads).where(eq(recoveryLeads.companyId, companyId))

describe('autenticação por token de empresa', () => {
  test('sem token, token errado e token de outra empresa dão a mesma resposta 401', async () => {
    const bodies = []
    for (const response of [
      await post('alfa', { nome: 'A', whatsapp: '11999990001' }, { token: null }),
      await post('alfa', { nome: 'A', whatsapp: '11999990001' }, { token: 'errado' }),
      await post('alfa', { nome: 'A', whatsapp: '11999990001' }, { token: token(2) }),
      await post('nao-existe', { nome: 'A', whatsapp: '11999990001' }, { token: token(1) }),
    ]) {
      assert.equal(response.status, 401)
      bodies.push(await response.text())
    }
    assert.equal(new Set(bodies).size, 1)
    assert.equal((await leadsOf(1)).length, 0)
  })

  test('sem segredo configurado a rota falha fechada (503)', async () => {
    delete process.env.SAC_WEBHOOK_SECRET
    const response = await post('alfa', { nome: 'A', whatsapp: '11999990001' })
    assert.equal(response.status, 503)
    process.env.SAC_WEBHOOK_SECRET = SECRET
  })

  test('token também vale pelos cabeçalhos x-lead-token, x-webhook-token e x-sync-token', async () => {
    for (const [index, header] of ['x-lead-token', 'x-webhook-token', 'x-sync-token'].entries()) {
      const response = await post('beta', { nome: `Cabeçalho ${index}`, whatsapp: `1199999010${index}` }, { token: null, headers: { [header]: token(2) } })
      assert.equal(response.status, 201, header)
    }
    assert.equal((await leadsOf(2)).length, 3)
  })
})

describe('criação, campos e idempotência', () => {
  test('contrato do site_api: cria na primeira coluna da empresa, com UTMs, ids do GA4 e de clique', async () => {
    const response = await post('alfa', {
      orgSlug: 'alfa', name: 'Maria Silva', whatsapp: '(11) 99999-0001', source: 'landing', email: 'Maria@Exemplo.com',
      utmSource: 'google', utmMedium: 'cpc', utmCampaign: 'camp-1', utmTerm: 'dentista', utmContent: 'anuncio-a',
      gclid: 'GCLID123', gaClientId: '123.456', gaSessionId: '999', message: 'Quero orçamento',
    })
    assert.equal(response.status, 201)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.status, 'created')
    const [lead] = await leadsOf(1)
    assert.equal(lead.id, body.leadId)
    assert.equal(lead.companyId, 1)
    assert.equal(lead.phone, '5511999990001')
    assert.equal(lead.name, 'Maria Silva')
    assert.equal(lead.email, 'maria@exemplo.com')
    assert.equal(lead.pipelineStage, 'novos')
    assert.equal(lead.platform, 'sac')
    assert.equal(lead.trackingSource, 'google')
    assert.equal(lead.utmMedium, 'cpc')
    assert.equal(lead.utmCampaign, 'camp-1')
    assert.equal(lead.utmTerm, 'dentista')
    assert.equal(lead.utmContent, 'anuncio-a')
    assert.equal(lead.notes, 'Quero orçamento')
    assert.equal(lead.googleClickId, 'GCLID123')
    assert.deepEqual(lead.formData, { _gclid: 'GCLID123', _ga_client_id: '123.456', _ga_session_id: '999' })
    assert.equal(lead.channel, 'whatsapp')
    const audit = await typedDb().select().from(sacAuditEvents).where(eq(sacAuditEvents.leadId, lead.id))
    assert.equal(audit.length, 1)
    assert.equal(audit[0].type, 'lead_form_submitted')
  })

  test('mesmo telefone (inclusive com formatação ou 9º dígito diferente) nunca cria segundo lead', async () => {
    const first = await (await post('alfa', { nome: 'João', telefone: '21 98888-7777' })).json()
    assert.equal(first.status, 'created')
    for (const phone of ['+55 21 98888-7777', '5521988887777', '(21)988887777', '2188887777']) {
      const again = await post('alfa', { nome: 'João Repetido', whatsapp: phone })
      assert.equal(again.status, 200, phone)
      const body = await again.json()
      assert.equal(body.status, 'exists', phone)
      assert.equal(body.leadId, first.leadId, phone)
    }
    assert.equal((await leadsOf(1)).filter(l => l.phone === '5521988887777').length, 1)
  })

  test('50 envios simultâneos do mesmo contato criam um lead só', async () => {
    const results = await Promise.all(Array.from({ length: 50 }, () => post('alfa', { nome: 'Corrida', whatsapp: '31987654321' })))
    const statuses = await Promise.all(results.map(async r => (await r.json()).status as string))
    assert.equal(statuses.filter(s => s === 'created').length, 1)
    assert.equal(statuses.filter(s => s === 'exists').length, 49)
    assert.equal((await leadsOf(1)).filter(l => l.phone === '5531987654321').length, 1)
  })

  test('isolamento: o mesmo telefone em outra empresa é outro lead', async () => {
    const response = await post('beta', { nome: 'Maria Silva', whatsapp: '11999990001' })
    assert.equal((await response.json()).status, 'created')
    assert.equal((await leadsOf(2)).filter(l => l.phone === '5511999990001').length, 1)
    assert.equal((await leadsOf(1)).filter(l => l.phone === '5511999990001').length, 1)
  })

  test('formato do Elementor (form-urlencoded fields[x][value]) e coluna de entrada pelo título', async () => {
    const response = await post('alfa', {
      'fields[name][value]': 'Ana Elementor', 'fields[email][value]': 'ana@exemplo.com', 'fields[telefone][value]': '41 99876-5432',
      'fields[mensagem][value]': 'Oi', 'fields[name][title]': 'Nome', 'fields[etapa][value]': 'qualificados', utm_source: 'meta', fbclid: 'FB1', 'fields[interesse][value]': 'Plano gold',
    }, { contentType: 'application/x-www-form-urlencoded' })
    assert.equal(response.status, 201)
    const lead = (await leadsOf(1)).find(l => l.name === 'Ana Elementor')!
    assert.equal(lead.phone, '5541998765432')
    assert.equal(lead.pipelineStage, 'qualificados')
    assert.equal(lead.trackingSource, 'meta')
    assert.equal((lead.formData as Record<string, unknown>)._fbclid, 'FB1')
    assert.equal((lead.formData as Record<string, unknown>).interesse, 'Plano gold')
    assert.equal(lead.notes, 'Oi')
  })

  test('e-mail sem telefone válido entra como ficha de e-mail; sem nenhum contato dá 422', async () => {
    const withEmail = await post('alfa', { nome: 'Só E-mail', email: 'so@exemplo.com', telefone: '123' })
    assert.equal(withEmail.status, 201)
    const lead = (await leadsOf(1)).find(l => l.name === 'Só E-mail')!
    assert.equal(lead.phone, 'email:so@exemplo.com')
    assert.equal(lead.channel, 'email')
    const repeat = await post('alfa', { nome: 'Só E-mail', email: 'SO@exemplo.com' })
    assert.equal((await repeat.json()).status, 'exists')
    const none = await post('alfa', { nome: 'Sem Nada', telefone: '123' })
    assert.equal(none.status, 422)
    assert.equal((await none.json()).error, 'contato_invalido')
  })

  test('honeypot e e-mail descartável respondem 200 sem criar', async () => {
    const before = (await leadsOf(1)).length
    for (const body of [
      { nome: 'Robô', whatsapp: '11999991111', hp: 'http://spam' },
      { nome: 'Robô 2', whatsapp: '11999992222', empresa_website: 'x' },
      { nome: 'Descartável', email: 'x@mailinator.com', whatsapp: '11999993333' },
    ]) {
      const response = await post('alfa', body)
      assert.equal(response.status, 200)
      assert.equal((await response.json()).status, 'ignored')
    }
    assert.equal((await leadsOf(1)).length, before)
  })

  test('corpo inválido, tipo não suportado e corpo grande', async () => {
    assert.equal((await post('alfa', '{quebrado', { contentType: 'application/json' })).status, 400)
    assert.equal((await post('alfa', 'x', { contentType: 'application/xml' })).status, 415)
    const big = await post('alfa', JSON.stringify({ nome: 'x'.repeat(70_000) }), { contentType: 'application/json' })
    assert.equal(big.status, 413)
  })
})

describe('CORS, pixel, aviso e limite', () => {
  test('preflight OPTIONS sem token e resposta com Access-Control-Allow-Origin do site', async () => {
    const preflight = route.OPTIONS(new NextRequest('http://localhost/api/webhooks/leads/alfa', { method: 'OPTIONS', headers: { origin: 'https://site.exemplo.com' } }))
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://site.exemplo.com')
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/)
    const response = await post('alfa', { nome: 'Cors', whatsapp: '51991112222' }, { headers: { origin: 'https://site.exemplo.com' } })
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://site.exemplo.com')
  })

  test('lead novo dispara aviso por e-mail e evento Lead com event_id; lead repetido e pixel=0 não disparam', async () => {
    conversionCalls.length = 0
    notified.length = 0
    const created = await (await post('alfa', { nome: 'Pixel', whatsapp: '61991113333', eventId: 'evt-site-1', fbc: 'fb.1.1.abc', fbp: 'fb.1.2.def' })).json()
    assert.equal(conversionCalls.length, 1)
    assert.equal(conversionCalls[0].eventName, 'Lead')
    assert.equal(conversionCalls[0].eventId, 'evt-site-1')
    assert.equal(conversionCalls[0].companyId, 1)
    assert.equal(conversionCalls[0].leadId, created.leadId)
    assert.equal((conversionCalls[0].rawPayload as Record<string, unknown>).fbc, 'fb.1.1.abc')
    assert.deepEqual(notified, [{ companyId: 1, id: created.leadId }])

    await post('alfa', { nome: 'Pixel', whatsapp: '61991113333' })
    assert.equal(conversionCalls.length, 1)
    assert.equal(notified.length, 1)

    await post('alfa', { nome: 'Sem pixel', whatsapp: '61991114444' }, { query: 'pixel=0' })
    assert.equal(conversionCalls.length, 1)
    assert.equal(notified.length, 2)
    const defaultId = await post('alfa', { nome: 'Id padrão', whatsapp: '61991115555' })
    const { leadId } = await defaultId.json()
    assert.equal(conversionCalls[1].eventId, `lead_1_${leadId}`)
  })

  test('webhook_received guarda só nomes de campo, nunca telefone nem e-mail', async () => {
    const rows = await typedDb().select().from(webhookReceived).where(eq(webhookReceived.companyId, 1))
    assert.ok(rows.length > 5)
    const text = JSON.stringify(rows)
    assert.ok(!text.includes('99999'))
    assert.ok(!text.includes('@exemplo.com'))
    assert.ok(rows.every(row => row.source === 'lead_intake'))
  })

  test('limite por minuto por empresa: acima de 120 chamadas responde 429 e não cria', async () => {
    const now = new Date()
    const rows = Array.from({ length: 125 }, () => ({ companyId: 2, slug: 'beta', source: 'lead_intake', event: 'form_submitted', receivedAt: now }))
    await typedDb().insert(webhookReceived).values(rows)
    const before = (await leadsOf(2)).length
    const response = await post('beta', { nome: 'Excesso', whatsapp: '71991116666' })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '60')
    assert.equal((await leadsOf(2)).length, before)
    // outra empresa não é afetada
    assert.equal((await post('alfa', { nome: 'Livre', whatsapp: '71991117777' })).status, 201)
  })

  test('redirect só para o mesmo site que enviou o formulário', async () => {
    const same = await post('alfa', { nome: 'Redir', whatsapp: '81991118888', redirect: 'https://site.exemplo.com/obrigado' }, { headers: { origin: 'https://site.exemplo.com' } })
    assert.equal(same.status, 303)
    assert.equal(same.headers.get('location'), 'https://site.exemplo.com/obrigado')
    const other = await post('alfa', { nome: 'Redir 2', whatsapp: '81991119999', redirect: 'https://malicioso.example/x' }, { headers: { origin: 'https://site.exemplo.com' } })
    assert.equal(other.status, 201)
  })
})

describe('achados da revisão independente', () => {
  test('payload completo do Elementor: sem lixo [id]/[type]/[title]/meta, página vira page_path', async () => {
    const response = await post('alfa', {
      'fields[name][id]': 'name', 'fields[name][type]': 'text', 'fields[name][title]': 'Nome', 'fields[name][value]': 'Eli Elementor', 'fields[name][raw_value]': 'Eli Elementor', 'fields[name][required]': '1',
      'fields[telefone][value]': '19 99111-2222', 'fields[telefone][id]': 'telefone', 'fields[interesse][value]': 'Cobertura',
      'meta[date][title]': 'Data', 'meta[date][value]': '30/12/2026', 'meta[user_agent][value]': 'Mozilla', 'meta[credit][value]': 'Powered by Elementor', 'meta[page_url][value]': 'https://site.exemplo.com/lp?utm_source=google&gclid=ABC',
      form_id: 'abc', form_name: 'Contato', post_id: '9',
    }, { contentType: 'application/x-www-form-urlencoded' })
    assert.equal(response.status, 201)
    const lead = (await leadsOf(1)).find(l => l.name === 'Eli Elementor')!
    assert.equal(lead.phone, '5519991112222')
    assert.deepEqual(lead.formData, { interesse: 'Cobertura', _page_path: 'https://site.exemplo.com/lp' })
  })

  test('campo website preenchido NÃO descarta lead legítimo', async () => {
    const response = await post('alfa', { nome: 'Empresa Real', whatsapp: '11999990007', website: 'https://minhaempresa.com.br' })
    assert.equal(response.status, 201)
  })

  test('event_id do cliente: aceito só simples; id interno é ignorado e vira o padrão', async () => {
    conversionCalls.length = 0
    const interno = await (await post('alfa', { nome: 'Evt 1', whatsapp: '11999990101', event_id: 'crm_fechado_1_999' })).json()
    await flush()
    assert.equal(conversionCalls[0].eventId, `lead_1_${interno.leadId}`)
    await post('alfa', { nome: 'Evt 2', whatsapp: '11999990102', event_id: 'a b/c<script>' })
    await flush()
    assert.equal(conversionCalls[1].eventId, `lead_1_${(await leadsOf(1)).find(l => l.name === 'Evt 2')!.id}`)
    await post('alfa', { nome: 'Evt 3', whatsapp: '11999990103', event_id: 'site-evt_3.ok' })
    await flush()
    assert.equal(conversionCalls[2].eventId, 'site-evt_3.ok')
  })

  test('entrada pública não cria lead já ganho ou perdido pela coluna pedida', async () => {
    for (const [index, stage] of ['CONTRATO FECHADO', 'contrato-fechado'].entries()) {
      await post('alfa', { nome: `Estágio ${index}`, whatsapp: `1199999020${index}`, stage })
    }
    const created = (await leadsOf(1)).filter(l => l.name?.startsWith('Estágio'))
    assert.equal(created.length, 2)
    assert.ok(created.every(l => l.pipelineStage === 'novos'))
  })

  test('acima do limite não grava mais linhas no log e nome de campo longo ou com cara de e-mail é cortado', async () => {
    const before = (await typedDb().select().from(webhookReceived).where(eq(webhookReceived.companyId, 2))).length
    const blocked = await post('beta', { nome: 'Excesso 2', whatsapp: '71991116667' })
    assert.equal(blocked.status, 429)
    assert.equal((await typedDb().select().from(webhookReceived).where(eq(webhookReceived.companyId, 2))).length, before)
    await post('alfa', { nome: 'Chaves', whatsapp: '11999990301', ['x'.repeat(5000)]: 'a', 'fulano@exemplo.com': 'b', '11999990399': 'c' })
    const rows = await typedDb().select().from(webhookReceived).where(eq(webhookReceived.companyId, 1))
    const text = JSON.stringify(rows)
    assert.ok(!text.includes('fulano@exemplo.com'))
    assert.ok(!text.includes('11999990399'))
    assert.ok(text.length < 200_000)
  })
})
