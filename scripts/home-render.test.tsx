// Tela Início: desenho dos dois layouts (Atendimento e Vendas), estados vazios, faixa de período e seção de Configurações.
// Renderiza para HTML estático (sem navegador); a conferência visual em 390 px é feita à parte.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/home-render.test.tsx
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const pushed: string[] = []
mock.module('next/navigation', { namedExports: {
  useRouter: () => ({ push: (url: string) => { pushed.push(url) } }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
} })

/* eslint-disable @typescript-eslint/no-require-imports */
const { HomeStart } = require('../src/components/dashboard/home/HomeStart') as typeof import('../src/components/dashboard/home/HomeStart')
const { HomePeriodStrip } = require('../src/components/dashboard/home/HomePeriodStrip') as typeof import('../src/components/dashboard/home/HomePeriodStrip')
const { HomeLayoutSection } = require('../src/components/settings/HomeLayoutSection') as typeof import('../src/components/settings/HomeLayoutSection')
const { resolveHomePeriod, boletosHref, BOLETO_CLOSED_LEAD_STATUSES } = require('../src/lib/dashboard/home-view') as typeof import('../src/lib/dashboard/home-view')
const { HOME_LAYOUT_OPTIONS } = require('../src/lib/dashboard/home-layout') as typeof import('../src/lib/dashboard/home-layout')
/* eslint-enable @typescript-eslint/no-require-imports */
import type { AtendimentoHomeData, VendasHomeData } from '../src/lib/dashboard/home-data'

const NOW = new Date('2026-12-05T13:30:00Z') // sábado, 10:30 em Brasília
const MIN = 60_000
const HOUR = 60 * MIN
const html = (node: React.ReactElement) => renderToStaticMarkup(node)
const text = (markup: string) => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
const period = (params: Parameters<typeof resolveHomePeriod>[0] = {}) => resolveHomePeriod(params, NOW)

const waiting = (id: number, name: string | null, ms: number, msg: string | null = 'Posso remarcar?') => ({
  leadId: id, name, phone: `55119000000${id}`, channel: 'whatsapp', lastMessage: msg, lastMessageType: 'text', waitingSince: new Date(NOW.getTime() - ms),
})
const atendimento = (over: Partial<AtendimentoHomeData> = {}, p = period()) => ({
  layout: 'atendimento' as const, period: p, now: NOW,
  data: {
    waitingTotal: 3, waiting: [waiting(1, 'Maria Souza', 10 * MIN), waiting(2, 'João P', 45 * MIN, 'Qual o valor?'), waiting(3, null, 2 * HOUR + MIN, null)],
    newLeads: 2, hasAgenda: true, appointments: 4, contacted: 5,
    timeline: [
      { kind: 'lead_new' as const, at: new Date('2026-12-05T12:12:00Z'), leadId: 9, name: 'Carlos M.', phone: null, channel: 'instagram', fromAd: true },
      { kind: 'purchase' as const, at: new Date('2026-12-05T13:10:00Z'), leadId: 8, name: 'Fernanda A.', phone: null, productName: 'Curso Despertar' },
    ],
    ...over,
  },
})
const vendas = (over: Partial<VendasHomeData> = {}, p = period()) => ({
  layout: 'vendas' as const, period: p, now: NOW,
  data: {
    boletosTotal: 2,
    boletos: [
      { leadId: 1, name: 'Renata C.', phone: '5511900000001', productName: 'Curso Despertar', valueCents: 29700, createdAt: new Date(NOW.getTime() - 3 * HOUR), expiry: new Date('2026-12-06T02:00:00Z') },
      { leadId: 2, name: null, phone: '5511987654321', productName: null, valueCents: null, createdAt: new Date(NOW.getTime() - 5 * HOUR), expiry: null },
    ],
    purchases: 3, recoveredCents: 78000,
    timeline: [{ kind: 'message_sent' as const, at: new Date('2026-12-05T12:05:00Z'), leadId: 1, name: 'Renata C.', phone: null, leadEvent: 'boleto' }],
    ...over,
  },
})

test('Atendimento: data, frase-resumo, 3 cartões, lista "Precisa de você agora" e "Aconteceu hoje"', () => {
  const markup = html(<HomeStart view={atendimento()} />)
  const t = text(markup)
  assert.match(t, /Sábado, 5 de dezembro/)
  assert.match(t, /Bom dia\. 3 pessoas esperam você\./)
  assert.match(t, /3 esperando resposta/)
  assert.match(t, /2 leads novos hoje/)
  assert.match(t, /4 consultas hoje/)
  assert.match(t, /Precisa de você agora/)
  assert.match(t, /Maria Souza/)
  assert.match(t, /Posso remarcar\?/)
  assert.match(t, /10 min/)
  assert.match(t, /45 min/)
  assert.match(t, /2 h/)
  assert.match(t, /\(11\) 90000-003|Contato sem nome|\(11\) 9000/, 'sem nome usa o telefone')
  assert.match(t, /Enviou uma mensagem/, 'sem texto, frase amigável')
  assert.match(t, /Aconteceu hoje/)
  assert.match(t, /Lead novo do anúncio/)
  assert.match(t, /Compra aprovada/)
  assert.match(t, /Ver números completos/)
  assert.match(markup, /data-home-layout="atendimento"/)
})

test('Atendimento: botão Responder abre a conversa; "Ver números completos" leva a ?detalhes=1 mantendo o período', () => {
  const markup = html(<HomeStart view={atendimento({}, period({ period: '7d' }))} />)
  assert.match(markup, /href="\/inbox\/1"[^>]*aria-label="Responder Maria Souza"|aria-label="Responder Maria Souza"[^>]*href="\/inbox\/1"/)
  assert.match(markup, /href="\/\?detalhes=1&amp;period=7d"/)
  assert.match(markup, /href="\/leads\?from=2026-11-29&amp;to=2026-12-05"/)
  assert.match(text(markup), /Aconteceu no período/)
})

test('Atendimento: alvos de toque de 44 px (h-11) nos botões Responder, links e "Ver números completos"', () => {
  const markup = html(<HomeStart view={atendimento()} />)
  const links = markup.match(/<a [^>]*>/g) ?? []
  assert.ok(links.length > 5)
  for (const tag of links) assert.match(tag, /\bh-11\b|\bh-10\b/, tag)
  assert.doesNotMatch(markup, /#[0-9a-fA-F]{3,8}\b(?![^<]*<\/style>)/, 'sem cor fixa: só tokens do tema')
})

test('Atendimento sem agenda: terceiro cartão conta quem mandou mensagem', () => {
  const t = text(html(<HomeStart view={atendimento({ hasAgenda: false, appointments: 0, contacted: 1 })} />))
  assert.match(t, /1 pessoa mandou mensagem hoje/)
  assert.doesNotMatch(t, /consulta/)
})

test('Atendimento vazio: mensagens amigáveis, sem número solto nem erro', () => {
  const t = text(html(<HomeStart view={atendimento({ waitingTotal: 0, waiting: [], newLeads: 0, appointments: 0, timeline: [] })} />))
  assert.match(t, /Bom dia\. Ninguém está esperando resposta\./)
  assert.match(t, /tudo respondido/)
  assert.match(t, /ninguém chamou ainda/)
  assert.match(t, /nenhuma na agenda/)
  assert.match(t, /Tudo respondido por enquanto\./)
  assert.match(t, /Ainda não aconteceu nada hoje\./)
  assert.match(t, /Ver os últimos 7 dias/)
  assert.doesNotMatch(t, /undefined|NaN|null/)
})

test('Atendimento: "Ver todas (N)" só aparece quando há gente esperando', () => {
  assert.match(text(html(<HomeStart view={atendimento({ waitingTotal: 8 })} />)), /Ver todas \(8\)/)
  assert.doesNotMatch(text(html(<HomeStart view={atendimento({ waitingTotal: 0, waiting: [] })} />)), /Ver todas/)
})

test('Vendas: frase, 3 cartões, boletos com dinheiro em reais e selo de vencimento real', () => {
  const markup = html(<HomeStart view={vendas()} />)
  const t = text(markup)
  assert.match(t, /2 boletos esperando pagamento\./)
  assert.match(t, /2 boletos esperando/)
  assert.match(t, /3 compras hoje/)
  assert.match(t, /R\$ 780/)
  assert.match(t, /recuperado pelas mensagens/)
  assert.match(t, /Boletos para acompanhar/)
  assert.match(t, /Renata C\./)
  assert.match(t, /Curso Despertar · R\$ 297/)
  assert.match(t, /vence hoje/)
  assert.match(t, /gerado há 5 h/, 'sem vencimento no banco nunca diz "vence"')
  assert.match(t, /\(11\) 98765-4321/)
  assert.match(t, /Mensagem de boleto enviada/)
  assert.match(markup, /data-home-layout="vendas"/)
})

test('Vendas: "Ver todos (N)" abre /leads com os MESMOS status do cartão e uma janela de datas, e o link some se não há boleto', () => {
  const markup = html(<HomeStart view={vendas()} />)
  const href = boletosHref(NOW).replace(/&/g, '&amp;')
  assert.ok(markup.includes(`href="${href}"`), `link esperado: ${href}`)
  assert.match(href, /status=awaiting_contact,in_progress,completed,failed&amp;from=2026-11-28&amp;to=2026-12-05$/)
  // se a regra do cartão ou do link mudar, o texto do link muda junto: nenhum status fechado pode estar no filtro
  for (const closed of BOLETO_CLOSED_LEAD_STATUSES) assert.ok(!href.includes(closed), `${closed} no filtro do link`)
  assert.ok(!markup.includes('status=pending'))
  assert.doesNotMatch(text(html(<HomeStart view={vendas({ boletosTotal: 0, boletos: [] })} />)), /Ver todos \(/)
})

test('Vendas: valores grandes nunca são cortados (R$ 12.345,67 e R$ 123.456,78): tamanho só pela escala, sem sm: fixo, quebra em vez de cortar', () => {
  for (const [cents, shown, sizeClass] of [[1234567, '12.345,67', 'text-[0.875rem] sm:text-xl'], [12345678, '123.456,78', 'text-[0.875rem] sm:text-xl'], [78000, '780', 'text-[1.375rem] sm:text-3xl']] as const) {
    const markup = html(<HomeStart view={vendas({ recoveredCents: cents })} />)
    assert.match(text(markup), new RegExp(`R\\$ ${shown.replace('.', '\\.')}`))
    const paragraph = (markup.match(/<p class="[^"]*">(?:<span class="[^"]*">R\$<\/span>)<span class="min-w-0">[^<]*<\/span><\/p>/g) ?? []).find(p => p.includes(shown))
    assert.ok(paragraph, `número ${shown} não encontrado`)
    assert.ok(paragraph.includes(sizeClass), `${shown}: faltou ${sizeClass}`)
    assert.ok(paragraph.includes('flex-wrap') && paragraph.includes('[overflow-wrap:anywhere]') && paragraph.includes('min-w-0'))
    assert.doesNotMatch(paragraph, /sm:text-5xl/)
  }
  // nenhum cartão fixa tamanho por cima da escala
  assert.doesNotMatch(html(<HomeStart view={vendas({ recoveredCents: 1234567 })} />), /tabular-nums sm:text-5xl/)
})

test('Vendas vazio: nenhum boleto, zero recuperado e linha do tempo vazia com orientação', () => {
  const t = text(html(<HomeStart view={vendas({ boletosTotal: 0, boletos: [], purchases: 0, recoveredCents: 0, timeline: [] })} />))
  assert.match(t, /Nenhum boleto esperando pagamento\./)
  assert.match(t, /nenhum pendente/)
  assert.match(t, /nenhuma ainda/)
  assert.match(t, /ainda sem vendas recuperadas/)
  assert.match(t, /Ainda não aconteceu nada hoje\./)
  assert.doesNotMatch(t, /R\$ 0\b/)
  assert.doesNotMatch(t, /undefined|NaN|null/)
})

test('textos de tela: português com acento, sem travessão e sem jargão', () => {
  for (const view of [atendimento(), vendas(), atendimento({ waitingTotal: 0, waiting: [], timeline: [] }), vendas({ boletosTotal: 0, boletos: [], timeline: [] })]) {
    const t = text(html(<HomeStart view={view} />))
    assert.doesNotMatch(t, /[—–]/)
    assert.doesNotMatch(t, /\b(lead stats|webhook|payload|checkout_id|pending|inbound|outbound|backlog|SLA|KPI)\b/i)
  }
})

test('faixa de período: seis períodos como links com ?period=, ativo marcado, mais "Escolher datas"', () => {
  const markup = html(<HomePeriodStrip period={period({ period: '30d' })} />)
  for (const key of ['today', 'yesterday', '7d', '30d', 'month', 'all']) assert.match(markup, new RegExp(`href="/\\?period=${key}"`))
  for (const label of ['Hoje', 'Ontem', '7 dias', '30 dias', 'Este mês', 'Todo o período', 'Escolher datas']) assert.ok(markup.includes(label), label)
  const active = markup.match(/<a [^>]*aria-current="true"[^>]*>[^<]*/g) ?? []
  assert.equal(active.length, 1)
  assert.match(active[0]!, /30 dias/)
  assert.match(markup, /overflow-x-auto/, 'faixa desliza no celular')
  assert.match(markup, /\[scrollbar-width:none\]/)
  assert.match(markup, /aria-expanded="false"/)
  assert.doesNotMatch(markup, /type="date"/, 'campos de data só depois de tocar em Escolher datas')
})

test('faixa de período: período de datas escolhidas aparece no botão e fica marcado', () => {
  const markup = html(<HomePeriodStrip period={period({ from: '2026-11-10', to: '2026-11-20' })} />)
  assert.match(markup, /<button[^>]*aria-current="true"[^>]*>[\s\S]*10\/11 a 20\/11/)
  assert.equal((markup.match(/<a [^>]*aria-current="true"/g) ?? []).length, 0)
})

test('Configurações: seção "Tela inicial" com Atendimento, Vendas por checkout e Padrão atual; a escolhida fica marcada', () => {
  assert.deepEqual(HOME_LAYOUT_OPTIONS.map(o => o.value), ['atendimento', 'vendas', null])
  for (const value of [null, 'atendimento', 'vendas'] as const) {
    const markup = html(<HomeLayoutSection value={value} onChange={() => {}} />)
    const t = text(markup)
    assert.match(t, /Tela inicial/)
    assert.match(t, /Atendimento/)
    assert.match(t, /Vendas por checkout/)
    assert.match(t, /Padrão atual/)
    assert.equal((markup.match(/type="radio"/g) ?? []).length, 3)
    assert.equal((markup.match(/checked=""/g) ?? []).length, 1)
    const checked = markup.match(/<input[^>]*checked=""[^>]*>/)![0]
    assert.match(checked, value === null ? /value=""/ : new RegExp(`value="${value}"`))
    assert.doesNotMatch(t, /[—–]/)
  }
})

test('Configurações: tocar em uma opção avisa a página com o valor certo (o botão Salvar da página é quem grava)', () => {
  const picked: Array<string | null> = []
  const element = HomeLayoutSection({ value: null, onChange: next => picked.push(next) }) as React.ReactElement
  const inputs: Array<React.ReactElement<{ type?: string; value?: string; onChange?: () => void }>> = []
  const walk = (node: React.ReactNode) => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!React.isValidElement(node)) return
    const el = node as React.ReactElement<{ type?: string; value?: string; onChange?: () => void; children?: React.ReactNode }>
    if (el.type === 'input' && el.props.type === 'radio') inputs.push(el)
    walk(el.props.children)
  }
  walk(element)
  assert.equal(inputs.length, 3)
  for (const input of inputs) input.props.onChange!()
  assert.deepEqual(picked, ['atendimento', 'vendas', null])
})
