// Tela Início: consultas REAIS contra PostgreSQL descartável (PGlite), nunca contra o banco de produção.
// Cobre as definições: esperando resposta, lead novo, consulta, boleto esperando, compra, recuperado, linha do tempo,
// isolamento por empresa e a leitura da escolha de tela inicial.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/home-data.pglite.test.ts
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { companies, appointmentMirror, messageJobs, recoveryLeads, settings, whatsappMessages } from '../src/lib/db/schema'
import type { HomeDatabase } from '../src/lib/dashboard/home-data'
import { BOLETO_CLOSED_LEAD_STATUSES, BOLETO_NO_EXPIRY_DAYS, BOLETO_OPEN_STATUS_FILTER, BOT_GRACE_MS } from '../src/lib/dashboard/home-view'

type TestDb = HomeDatabase

// Sábado, 5 de dezembro de 2026, 10:30 em Brasília (13:30 UTC).
const NOW = new Date('2026-12-05T13:30:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const ago = (ms: number) => new Date(NOW.getTime() - ms)

type Harness = { db: TestDb; close: () => Promise<void> }
let harness: Harness
let data: typeof import('../src/lib/dashboard/home-data')
let view: typeof import('../src/lib/dashboard/home-view')

const A = 1 // atendimento (consultório com agenda)
const B = 2 // outra empresa (isolamento)
const C = 3 // atendimento sem agenda
const V = 4 // vendas por checkout
const W = 5 // outra empresa de vendas (isolamento)
const BOL = 6 // status e janela do boleto
const LATE = 7 // virada do dia em Brasília (22h e 00h30)
const GR = 8 // carência do robô e vínculo entre empresas
const UNL = 9 // mensagens sem lead_id (fronteira conhecida em relação ao Inbox)

let seq = 100
async function lead(companyId: number, values: Partial<typeof recoveryLeads.$inferInsert> & { name: string }) {
  seq += 1
  const [row] = await harness.db.insert(recoveryLeads).values({
    companyId, phone: `55119000${seq}`, eventType: 'atendimento', platform: 'sac', channel: 'whatsapp',
    status: 'pending', createdAt: ago(10 * DAY), updatedAt: ago(10 * DAY), lastActionAt: ago(10 * DAY), ...values,
  }).returning()
  return row as typeof recoveryLeads.$inferSelect
}
async function message(companyId: number, leadId: number, direction: 'inbound' | 'outbound', at: Date, extra: Partial<typeof whatsappMessages.$inferInsert> = {}) {
  await harness.db.insert(whatsappMessages).values({ companyId, leadId, phone: `lead${leadId}`, direction, content: `${direction} ${leadId}`, createdAt: at, ...extra })
}

before(async () => {
  const { createSacTestDatabase } = await import('./sac-test-pglite')
  harness = await createSacTestDatabase([companies, settings, recoveryLeads, whatsappMessages, messageJobs, appointmentMirror]) as unknown as Harness
  data = await import('../src/lib/dashboard/home-data')
  view = await import('../src/lib/dashboard/home-view')
  for (const [id, slug] of [[A, 'clinica'], [B, 'outra'], [C, 'sem-agenda'], [V, 'loja'], [W, 'loja-b'], [BOL, 'boletos'], [LATE, 'noite'], [GR, 'robo'], [UNL, 'sem-lead']] as const) {
    await harness.db.insert(companies).values({ id, name: `Empresa ${slug}`, slug })
  }
})
after(async () => { await harness.close() })

const db = () => harness.db

describe('atendimento', () => {
  const ids: Record<string, number> = {}

  before(async () => {
    const make = async (key: string, values: Parameters<typeof lead>[1]) => { ids[key] = (await lead(A, values)).id }
    await make('L1', { name: 'Maria Souza' })
    await make('L2', { name: 'João P' })
    await make('L3', { name: 'Ana L' })
    await make('L4', { name: 'Robô cuida' })
    await make('L5', { name: 'Robô pausado', botPaused: true })
    await make('L6', { name: 'Passou a humano', sacCaseState: 'transbordo' })
    await make('L7', { name: 'Já respondida' })
    await make('L8', { name: 'Resolvido', sacCaseState: 'resolvido' })
    await make('L9', { name: 'Não receber mais', whatsappConsentStatus: 'opted_out' })
    await make('L10', { name: 'Resposta falhou' })
    await make('L11', { name: 'Conversa antiga' })
    await make('L13', { name: 'Resposta sem estado' })
    await make('SO', { name: 'Só respondemos' })

    await message(A, ids.L1!, 'inbound', ago(2 * HOUR), { content: 'Posso remarcar para sexta?' })
    await message(A, ids.L2!, 'inbound', ago(45 * MIN), { content: 'Qual o valor da consulta?' })
    await message(A, ids.L3!, 'inbound', ago(12 * MIN), { content: 'Obrigada! Vou pensar.' })
    await message(A, ids.L4!, 'inbound', ago(3 * MIN))
    await message(A, ids.L5!, 'inbound', ago(3 * MIN))
    await message(A, ids.L6!, 'inbound', ago(3 * MIN))
    await message(A, ids.L7!, 'inbound', ago(1 * HOUR))
    await message(A, ids.L7!, 'outbound', ago(50 * MIN), { sendState: 'accepted' })
    await message(A, ids.L8!, 'inbound', ago(2 * HOUR))
    await message(A, ids.L9!, 'inbound', ago(2 * HOUR))
    await message(A, ids.L10!, 'inbound', ago(1 * HOUR))
    await message(A, ids.L10!, 'outbound', ago(30 * MIN), { sendState: 'failed' })
    await message(A, ids.L11!, 'inbound', ago(40 * DAY))
    await message(A, ids.L13!, 'inbound', ago(1 * HOUR))
    await message(A, ids.L13!, 'outbound', ago(20 * MIN), { sendState: null })
    await message(A, ids.SO!, 'outbound', ago(2 * HOUR), { sendState: 'accepted' })

    // outra empresa: espera há 3 h, nunca pode aparecer na empresa A
    const other = await lead(B, { name: 'De outra empresa' })
    await message(B, other.id, 'inbound', ago(3 * HOUR))
  })

  const run = (params: { period?: string; from?: string; to?: string } = {}, companyId = A) =>
    data.loadHomeStart(db(), { layout: 'atendimento', companyId, params, now: NOW }).then(result => {
      assert.equal(result.layout, 'atendimento')
      return result.data as import('../src/lib/dashboard/home-data').AtendimentoHomeData
    })

  test('esperando resposta: última mensagem é do cliente e o robô não vai responder (pausado, passou a humano ou já passou 10 min)', async () => {
    const result = await run()
    // L1, L10 (resposta falhou), L2, L3, L5, L6 esperam; L4 (3 min, robô ativo), L7, L13, SO (respondidos), L8, L9, L11 e a outra empresa não.
    assert.equal(result.waitingTotal, 6)
    assert.deepEqual(result.waiting.map(p => p.leadId), [ids.L1, ids.L10, ids.L2, ids.L3, ids.L5].map(Number), 'mais antigos primeiro, no máximo 5')
    assert.ok(!result.waiting.some(p => p.leadId === ids.L4), 'robô ativo e mensagem de 3 min não conta')
    const first = result.waiting[0]!
    assert.equal(first.name, 'Maria Souza')
    assert.equal(first.lastMessage, 'Posso remarcar para sexta?')
    assert.equal(NOW.getTime() - first.waitingSince.getTime(), 2 * HOUR)
  })

  test('esperando resposta: a lista de 5 corta e o total continua contando todos', async () => {
    const result = await run()
    assert.equal(result.waiting.length, data.WAITING_LIST_LIMIT)
    assert.ok(result.waitingTotal > result.waiting.length)
  })

  test('esperando resposta: outra empresa não vaza (isolamento por empresa)', async () => {
    const mine = await run()
    const theirs = await run({}, B)
    assert.equal(theirs.waitingTotal, 1)
    assert.equal(theirs.waiting[0]!.name, 'De outra empresa')
    assert.ok(!mine.waiting.some(p => p.name === 'De outra empresa'))
    assert.equal((await run({}, 999)).waitingTotal, 0)
  })

  // Atenção: este bloco acrescenta conversas à empresa A depois dos testes de "esperando resposta" acima (que dependem só dos dados do bloco anterior).
  describe('leads novos, consultas e linha do tempo', () => {
    before(async () => {
      const n1 = await lead(A, { name: 'Carlos M.', createdAt: new Date('2026-12-05T12:12:00Z'), trackingSource: 'meta_ads', channel: 'instagram' })
      await message(A, n1.id, 'inbound', new Date('2026-12-05T12:12:00Z'), { channel: 'instagram' })
      await lead(A, { name: 'Criado pela API, sem mensagem', createdAt: ago(1 * HOUR) })
      const boleto = await lead(A, { name: 'Boleto com resposta', createdAt: ago(1 * HOUR), eventType: 'boleto' })
      await message(A, boleto.id, 'inbound', ago(1 * HOUR))
      const ontem = await lead(A, { name: 'Chamou ontem', createdAt: new Date('2026-12-04T15:00:00Z') })
      await message(A, ontem.id, 'inbound', new Date('2026-12-04T15:00:00Z'))
      const compra = await lead(A, { name: 'Fernanda A.', eventType: 'compra_aprovada', productName: 'Curso Despertar', createdAt: new Date('2026-12-05T13:10:00Z') })
      const enviada = await lead(A, { name: 'Renata C.', eventType: 'boleto', createdAt: ago(5 * HOUR) })
      const job = (leadId: number, extra: Partial<typeof messageJobs.$inferInsert>) =>
        harness.db.insert(messageJobs).values({ leadId, scheduledFor: ago(HOUR), status: 'sent', sentAt: new Date('2026-12-05T12:05:00Z'), ...extra })
      await job(enviada.id, {})
      await job(enviada.id, { sentAt: new Date('2026-12-05T12:40:00Z'), massDispatchBatchId: 7 })
      await job(enviada.id, { status: 'pending', sentAt: null })
      const outraEmpresa = await lead(B, { name: 'Lead de B', eventType: 'boleto' })
      await job(outraEmpresa.id, {})
      void compra
      for (const [nativeId, values] of [
        ['a1', { consultationAt: new Date('2026-12-05T18:00:00Z'), status: 'confirmado' }],
        ['a2', { consultationAt: new Date('2026-12-05T19:00:00Z'), status: 'confirmado', cancelledAt: ago(HOUR) }],
        ['a3', { consultationAt: new Date('2026-12-05T20:00:00Z'), status: ' Cancelado ' }],
        ['a4', { consultationAt: new Date('2026-12-06T18:00:00Z'), status: 'confirmado' }],
        ['a5', { consultationAt: new Date('2026-12-02T18:00:00Z'), status: 'compareceu' }],
      ] as const) {
        await harness.db.insert(appointmentMirror).values({ companyId: A, nativeId, name: `Paciente ${nativeId}`, sourceSyncedAt: NOW, ...values })
      }
      await harness.db.insert(appointmentMirror).values({ companyId: B, nativeId: 'b1', name: 'Outra empresa', consultationAt: new Date('2026-12-05T18:00:00Z'), status: 'confirmado', sourceSyncedAt: NOW })
    })

    test('lead novo = criado no período, com mensagem do cliente e sem ser evento de checkout', async () => {
      const hoje = await run()
      // Carlos M. entra; sem mensagem, boleto e "chamou ontem" ficam de fora (os demais leads são de 10 dias atrás).
      assert.equal(hoje.newLeads, 1)
      const novo = hoje.timeline.find(e => e.kind === 'lead_new')
      assert.ok(novo && novo.kind === 'lead_new')
      assert.equal(novo.name, 'Carlos M.')
      assert.equal(novo.fromAd, true, 'trackingSource meta_ads é anúncio pelo mesmo classificador do Inbox')
      assert.equal((await run({ period: 'yesterday' })).newLeads, 1)
      assert.equal((await run({ period: '7d' })).newLeads, 2)
    })

    test('consultas: mesma regra do Dashboard (data da consulta no período, sem cancelada); empresa com agenda mostra consultas', async () => {
      const hoje = await run()
      assert.equal(hoje.hasAgenda, true)
      assert.equal(hoje.appointments, 1, 'a2 (cancelledAt) e a3 (status Cancelado) e a4 (amanhã) não entram')
      assert.equal((await run({ period: '7d' })).appointments, 2, 'a1 e a5 (dia 02)')
      assert.equal((await run({}, B)).appointments, 1, 'só a da empresa B')
    })

    test('empresa sem agenda: hasAgenda falso e cartão alternativo conta pessoas que mandaram mensagem no período', async () => {
      const x = await lead(C, { name: 'C1' }); const y = await lead(C, { name: 'C2' }); const z = await lead(C, { name: 'C3' })
      await message(C, x.id, 'inbound', ago(HOUR)); await message(C, x.id, 'inbound', ago(2 * HOUR))
      await message(C, y.id, 'inbound', ago(3 * HOUR))
      await message(C, z.id, 'inbound', new Date('2026-12-04T15:00:00Z'))
      await message(C, y.id, 'outbound', ago(30 * MIN), { sendState: 'accepted' })
      const hoje = await run({}, C)
      assert.equal(hoje.hasAgenda, false)
      assert.equal(hoje.appointments, 0)
      assert.equal(hoje.contacted, 2, 'x e y, cada pessoa uma vez só')
      assert.equal((await run({ period: '7d' }, C)).contacted, 3)
    })

    test('linha do tempo: lead novo, compra aprovada e mensagem enviada (sem disparo em massa, sem pendente, sem outra empresa)', async () => {
      const hoje = await run()
      const kinds = hoje.timeline.map(e => e.kind).sort()
      assert.deepEqual(kinds, ['lead_new', 'message_sent', 'purchase'])
      const compra = hoje.timeline.find(e => e.kind === 'purchase')!
      assert.equal(compra.kind === 'purchase' && compra.productName, 'Curso Despertar')
      const enviada = hoje.timeline.find(e => e.kind === 'message_sent')!
      assert.equal(enviada.kind === 'message_sent' && enviada.name, 'Renata C.')
      assert.equal(enviada.kind === 'message_sent' && enviada.leadEvent, 'boleto')
      assert.equal(hoje.timeline.some(e => e.name === 'Lead de B'), false)
      const rows = view.buildTimeline(hoje.timeline, NOW)
      assert.deepEqual(rows.map(r => r.title), ['Compra aprovada', 'Lead novo do anúncio', 'Mensagem de boleto enviada'])
      assert.deepEqual(rows.map(r => r.time), ['10:10', '09:12', '09:05'])
    })
  })
})

describe('vendas por checkout', () => {
  before(async () => {
    const boleto = (key: string, values: Partial<typeof recoveryLeads.$inferInsert> & { name?: string } = {}, company = V) =>
      lead(company, { eventType: 'boleto', productName: 'Curso Despertar', productValue: 29700, platform: 'kiwify', name: key, createdAt: ago(3 * HOUR), ...values })
    await boleto('B1 sem vencimento', {})
    await boleto('B2 vence hoje', { createdAt: ago(1 * DAY), boletoExpiry: new Date('2026-12-06T02:00:00Z') })
    await boleto('B3 vence amanhã', { createdAt: ago(2 * DAY), boletoExpiry: new Date('2026-12-06T15:00:00Z') })
    await boleto('B4 pago pelas mensagens', { status: 'converted', convertedFrom: 'msg_1', productValue: 29700 })
    await boleto('B4b pago sem mensagem', { status: 'converted', convertedFrom: 'webhook', productValue: 10000 })
    await boleto('B5 venceu ontem', { createdAt: ago(5 * DAY), boletoExpiry: new Date('2026-12-04T12:00:00Z') })
    await boleto('B6 antigo sem vencimento', { createdAt: ago(10 * DAY) })
    const paid = await boleto('B7 comprou depois', { phone: '5511977770007' })
    await lead(V, { name: 'B7 comprou depois', phone: '5511977770007', eventType: 'compra_aprovada', status: 'completed', createdAt: ago(1 * HOUR) })
    await boleto('B8 perdido', { pipelineStage: 'perdido' })
    await lead(V, { name: 'Pix pendente', eventType: 'pix', createdAt: ago(1 * HOUR) })
    await boleto('B9 de outra empresa', {}, W)
    void paid
    // compras e recuperação
    await lead(V, { name: 'Fernanda A.', eventType: 'compra_aprovada', status: 'completed', productName: 'Curso Despertar', createdAt: new Date('2026-12-05T13:10:00Z') })
    await lead(V, { name: 'Compra de ontem', eventType: 'compra_aprovada', status: 'completed', createdAt: new Date('2026-12-04T15:00:00Z') })
    await lead(V, { name: 'Recuperado ontem', eventType: 'boleto', status: 'converted', convertedFrom: 'msg_2', productValue: 48000, createdAt: new Date('2026-12-04T15:00:00Z') })
    await lead(W, { name: 'Compra de B', eventType: 'compra_aprovada', status: 'completed', createdAt: ago(20 * MIN) })
    const sent = await lead(V, { name: 'Renata C.', eventType: 'boleto', createdAt: ago(5 * HOUR) })
    await harness.db.insert(messageJobs).values({ leadId: sent.id, scheduledFor: ago(HOUR), status: 'sent', sentAt: new Date('2026-12-05T12:05:00Z') })
  })

  const run = (params: { period?: string; from?: string; to?: string } = {}, companyId = V) =>
    data.loadHomeStart(db(), { layout: 'vendas', companyId, params, now: NOW }).then(result => {
      assert.equal(result.layout, 'vendas')
      return result.data as import('../src/lib/dashboard/home-data').VendasHomeData
    })

  test('boletos esperando: não pagos, dentro do vencimento (ou gerados há menos de 3 dias sem vencimento), sem quem já comprou', async () => {
    const hoje = await run()
    assert.deepEqual(hoje.boletos.map(b => b.name), ['B2 vence hoje', 'B3 vence amanhã', 'B1 sem vencimento', 'Renata C.'], 'vencimento mais próximo primeiro; sem vencimento por último, do mais novo ao mais antigo')
    assert.equal(hoje.boletosTotal, 4)
    assert.equal(hoje.boletos[0]!.productName, 'Curso Despertar')
    assert.equal(hoje.boletos[0]!.valueCents, 29700)
  })

  test('boletos esperando não dependem do período escolhido (é o que está esperando agora)', async () => {
    assert.equal((await run({ period: 'yesterday' })).boletosTotal, 4)
    assert.equal((await run({ period: 'all' })).boletosTotal, 4)
  })

  test('badge: "vence hoje" vem do vencimento real; sem vencimento mostra "gerado há 3 h"', async () => {
    const hoje = await run()
    const badges = hoje.boletos.map(b => view.boletoBadge({ createdAt: b.createdAt, expiry: b.expiry }, NOW).label)
    assert.deepEqual(badges, ['vence hoje', 'vence amanhã', 'gerado há 3 h', 'gerado há 5 h'])
  })

  test('compras no período e valor recuperado pelas mensagens usam a definição do Dashboard (convertedFrom msg_N, data de criação do evento)', async () => {
    const hoje = await run()
    assert.equal(hoje.purchases, 2, 'Fernanda e a que comprou depois do boleto B7; a de ontem e a de outra empresa não')
    assert.equal(hoje.recoveredCents, 29700, 'só B4 (msg_1); B4b foi pago sem mensagem nossa (webhook) e a de ontem fica fora de hoje')
    const ontem = await run({ period: 'yesterday' })
    assert.equal(ontem.purchases, 1)
    assert.equal(ontem.recoveredCents, 48000)
    const semana = await run({ period: '7d' })
    assert.equal(semana.purchases, 3)
    assert.equal(semana.recoveredCents, 29700 + 48000)
  })

  test('linha do tempo: compra aprovada e mensagem de boleto enviada', async () => {
    const rows = view.buildTimeline((await run()).timeline, NOW)
    assert.deepEqual(rows.map(r => r.title), ['Compra aprovada', 'Compra aprovada', 'Mensagem de boleto enviada'])
    assert.equal(rows.at(-1)!.detail, 'Para Renata C.')
  })

  test('outra empresa não vaza', async () => {
    const outra = await run({}, W)
    assert.equal(outra.boletosTotal, 1)
    assert.equal(outra.boletos[0]!.name, 'B9 de outra empresa')
    assert.equal(outra.purchases, 1)
    assert.equal(outra.recoveredCents, 0)
    const vazia = await run({}, 999)
    assert.deepEqual([vazia.boletosTotal, vazia.purchases, vazia.recoveredCents, vazia.timeline.length], [0, 0, 0, 0])
  })
})

describe('escolha de tela inicial', () => {
  test('loadHomeLayout: sem linha de configuração, nulo ou valor desconhecido = padrão atual; atendimento e vendas valem', async () => {
    assert.equal(await data.loadHomeLayout(db(), 42), null)
    await harness.db.insert(settings).values({ companyId: A })
    assert.equal(await data.loadHomeLayout(db(), A), null)
    await harness.db.insert(settings).values({ companyId: B, homeLayout: 'atendimento' })
    await harness.db.insert(settings).values({ companyId: V, homeLayout: 'vendas' })
    await harness.db.insert(settings).values({ companyId: W, homeLayout: 'qualquer-coisa' })
    assert.equal(await data.loadHomeLayout(db(), B), 'atendimento')
    assert.equal(await data.loadHomeLayout(db(), V), 'vendas')
    assert.equal(await data.loadHomeLayout(db(), W), null)
  })
})

// ───────────────────────── Regras de boleto, virada do dia, robô e vínculo entre empresas ─────────────────────────

type Params = { period?: string; from?: string; to?: string }
const atendimentoAt = async (companyId: number, params: Params, now: Date) =>
  (await data.loadHomeStart(db(), { layout: 'atendimento', companyId, params, now })).data as import('../src/lib/dashboard/home-data').AtendimentoHomeData
const vendasAt = async (companyId: number, params: Params, now: Date) =>
  (await data.loadHomeStart(db(), { layout: 'vendas', companyId, params, now })).data as import('../src/lib/dashboard/home-data').VendasHomeData
/** Todos os boletos que o cartão conta, sem o corte de 5 da lista da tela. */
const everyBoleto = async (companyId: number, now = NOW) =>
  (await data.loadVendasHome(db(), { companyId, period: { from: '2026-12-05', to: '2026-12-05' }, now, listLimit: 100 })).boletos.map(row => row.name).sort()

describe('boleto esperando: compra de OUTRA empresa com o mesmo telefone não esconde o boleto', () => {
  test('o "comprou depois" olha só a própria empresa', async () => {
    const SHARED = '5511955550000'
    await harness.db.insert(companies).values([{ id: 11, name: 'Empresa A do telefone', slug: 'tel-a' }, { id: 12, name: 'Empresa B do telefone', slug: 'tel-b' }])
    await lead(11, { name: 'boleto na A', phone: SHARED, platform: 'kiwify', eventType: 'boleto', status: 'pending', createdAt: ago(3 * HOUR) })
    await lead(12, { name: 'compra na B', phone: SHARED, platform: 'kiwify', eventType: 'compra_aprovada', status: 'completed', createdAt: ago(HOUR) })
    assert.deepEqual(await everyBoleto(11), ['boleto na A'], 'compra na empresa B escondeu o boleto da empresa A')
    // e na mesma empresa a compra continua tirando o boleto (a regra em si não mudou)
    await lead(11, { name: 'compra na A', phone: SHARED, platform: 'kiwify', eventType: 'compra_aprovada', status: 'completed', createdAt: ago(HOUR) })
    assert.deepEqual(await everyBoleto(11), [])
  })
})

describe('boleto esperando: status e janela sem vencimento', () => {
  const OPEN: Array<[string, string | null]> = [
    ['aberto: pending', 'pending'], ['aberto: sem status', null], ['aberto: in_progress', 'in_progress'],
    ['aberto: completed', 'completed'], ['aberto: failed', 'failed'], ['aberto: new', 'new'], ['aberto: aguardando', 'aguardando'],
  ]

  before(async () => {
    const expiry = new Date(NOW.getTime() + 2 * DAY)
    for (const [name, status] of OPEN) await lead(BOL, { name, eventType: 'boleto', status, createdAt: ago(DAY), boletoExpiry: expiry })
    for (const status of BOLETO_CLOSED_LEAD_STATUSES) await lead(BOL, { name: `fechado: ${status}`, eventType: 'boleto', status, createdAt: ago(DAY), boletoExpiry: expiry })
  })

  test('só os status resolvidos tiram o boleto; completed (fim da sequência) e in_progress (cron na 1ª mensagem) continuam esperando no prazo', async () => {
    assert.equal((await vendasAt(BOL, {}, NOW)).boletosTotal, OPEN.length)
    assert.deepEqual(await everyBoleto(BOL), OPEN.map(([name]) => name).sort())
  })

  test('o filtro do link "Ver todos" e o cartão contam o mesmo: todo status do filtro aparece, nenhum fechado aparece', async () => {
    const expanded = BOLETO_OPEN_STATUS_FILTER.flatMap(value => value === 'awaiting_contact' ? ['pending', 'new', 'aguardando', null] : [value])
    const shown = new Set(await everyBoleto(BOL))
    for (const status of expanded) assert.ok(shown.has(`aberto: ${status ?? 'sem status'}`), `status ${status} do filtro não aparece no cartão`)
    for (const status of BOLETO_CLOSED_LEAD_STATUSES) assert.ok(!shown.has(`fechado: ${status}`), `${status} fechado aparece no cartão`)
  })

  test(`sem vencimento no banco (Hotmart): vale por ${BOLETO_NO_EXPIRY_DAYS} dias corridos, nem um a mais`, async () => {
    const BX = 10
    await harness.db.insert(companies).values({ id: BX, name: 'sem vencimento', slug: 'sem-venc' })
    for (const [name, createdAt] of [
      ['recente (2 dias)', ago((BOLETO_NO_EXPIRY_DAYS - 1) * DAY)],
      ['quase no limite', ago(BOLETO_NO_EXPIRY_DAYS * DAY - HOUR)],
      ['passou do limite', ago(BOLETO_NO_EXPIRY_DAYS * DAY + HOUR)],
      ['de 5 dias', ago(5 * DAY)],
    ] as const) await lead(BX, { name, eventType: 'boleto', status: 'pending', createdAt })
    assert.deepEqual(await everyBoleto(BX), ['quase no limite', 'recente (2 dias)'])
  })
})

describe('virada do dia em Brasília (22h e 00h30), com o relógio às 23h30 de sábado', () => {
  // 23:30 de sábado 05/12 em Brasília = 02:30 UTC de domingo 06/12
  const LATE_NOW = new Date('2026-12-06T02:30:00Z')
  const BRT_EVENTS = {
    sexta2330: new Date('2026-12-05T02:30:00Z'), // 23:30 sexta 04/12
    sabado0030: new Date('2026-12-05T03:30:00Z'), // 00:30 sábado 05/12
    sabado2200: new Date('2026-12-06T01:00:00Z'), // 22:00 sábado 05/12
  }

  before(async () => {
    for (const [key, at] of Object.entries(BRT_EVENTS)) {
      const person = await lead(LATE, { name: `chamou ${key}`, createdAt: at })
      await message(LATE, person.id, 'inbound', at)
      await lead(LATE, { name: `comprou ${key}`, eventType: 'compra_aprovada', status: 'completed', createdAt: at })
    }
    // boletos: vence 23:59 de sábado (ainda vale), venceu 23:59 de sexta (não vale mais)
    await lead(LATE, { name: 'vence hoje 23h59', eventType: 'boleto', status: 'pending', createdAt: ago(2 * DAY), boletoExpiry: new Date('2026-12-06T02:59:00Z') })
    await lead(LATE, { name: 'venceu ontem 23h59', eventType: 'boleto', status: 'pending', createdAt: ago(5 * DAY), boletoExpiry: new Date('2026-12-05T02:59:00Z') })
  })

  const leadNames = (events: Array<{ kind: string; name: string | null }>) => events.filter(e => e.kind === 'lead_new').map(e => e.name).sort()

  test('"Hoje" vai de 00:00 a 23:59 de Brasília: 00h30 e 22h de sábado entram, 23h30 de sexta não', async () => {
    const hoje = await atendimentoAt(LATE, {}, LATE_NOW)
    assert.deepEqual(leadNames(hoje.timeline), ['chamou sabado0030', 'chamou sabado2200'])
    assert.equal(hoje.newLeads, 2)
    assert.equal(hoje.contacted, 2)
  })

  test('"Ontem" pega só 23h30 de sexta', async () => {
    const ontem = await atendimentoAt(LATE, { period: 'yesterday' }, LATE_NOW)
    assert.deepEqual(leadNames(ontem.timeline), ['chamou sexta2330'])
    assert.equal(ontem.newLeads, 1)
  })

  test('compras seguem o mesmo corte: hoje 2, ontem 1', async () => {
    const hoje = await vendasAt(LATE, {}, LATE_NOW)
    assert.equal(hoje.purchases, 2)
    assert.deepEqual(hoje.timeline.filter(e => e.kind === 'purchase').map(e => e.name).sort(), ['comprou sabado0030', 'comprou sabado2200'])
    assert.equal((await vendasAt(LATE, { period: 'yesterday' }, LATE_NOW)).purchases, 1)
  })

  test('boleto que vence 23h59 de hoje ainda espera às 23h30; o que venceu 23h59 de ontem já não conta (dia de Brasília, não de UTC)', async () => {
    assert.deepEqual(await everyBoleto(LATE, LATE_NOW), ['vence hoje 23h59'])
  })
})

describe('esperando resposta: carência do robô e vínculo entre empresas', () => {
  const graceMinutes = BOT_GRACE_MS / MIN

  test(`a carência é de ${graceMinutes} minutos: ${graceMinutes - 1} min o robô ainda responde, ${graceMinutes + 1} min já espera por uma pessoa`, async () => {
    const early = await lead(GR, { name: 'robô ainda responde' })
    const late = await lead(GR, { name: 'robô já devia ter respondido' })
    await message(GR, early.id, 'inbound', ago((graceMinutes - 1) * MIN))
    await message(GR, late.id, 'inbound', ago((graceMinutes + 1) * MIN))
    assert.equal(graceMinutes, 10)
    const result = await atendimentoAt(GR, {}, NOW)
    assert.deepEqual(result.waiting.map(p => p.name), ['robô já devia ter respondido'])
    assert.equal(result.waitingTotal, 1)
  })

  test('mensagem de uma empresa apontando para lead de outra NÃO mostra o lead na lista de nenhuma das duas', async () => {
    const mine = await lead(GR, { name: 'lead da empresa GR', botPaused: true })
    const foreign = await lead(B, { name: 'lead da empresa B', botPaused: true })
    await message(GR, foreign.id, 'inbound', ago(3 * HOUR)) // empresa GR, lead da B
    await message(B, mine.id, 'inbound', ago(3 * HOUR)) // empresa B, lead da GR
    const gr = await atendimentoAt(GR, {}, NOW)
    const b = await atendimentoAt(B, {}, NOW)
    assert.ok(!gr.waiting.some(p => p.name === 'lead da empresa B'), 'lead da B vazou para a GR')
    assert.ok(!b.waiting.some(p => p.name === 'lead da empresa GR'), 'lead da GR vazou para a B')
    assert.ok(!gr.waiting.some(p => p.name === 'lead da empresa GR'), 'a mensagem da B não é conversa da GR')
  })
})

describe('fronteira conhecida: mensagens sem lead_id (o Inbox casa pelo telefone, o Início não)', () => {
  test('conversa só com mensagens sem lead_id não entra em "esperando" nem em "lead novo"', async () => {
    const person = await lead(UNL, { name: 'só mensagens soltas', phone: '5511988887777', createdAt: ago(HOUR), botPaused: true })
    await harness.db.insert(whatsappMessages).values({ companyId: UNL, leadId: null, phone: '+55 (11) 98888-7777', direction: 'inbound', content: 'oi', createdAt: ago(30 * MIN) })
    const result = await atendimentoAt(UNL, {}, NOW)
    assert.equal(person.name, 'só mensagens soltas')
    assert.equal(result.waitingTotal, 0)
    assert.equal(result.newLeads, 0)
  })
})
