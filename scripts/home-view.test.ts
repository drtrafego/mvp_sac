// Tela Início: funções puras (período, frases-resumo, tempos, cores de espera, rótulos, dinheiro, linha do tempo).
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/home-view.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BIG_NUMBER_SCALE,
  BOLETOS_LINK_WINDOW_DAYS,
  BOLETO_CLOSED_LEAD_STATUSES,
  BOLETO_NO_EXPIRY_DAYS,
  BOLETO_OPEN_STATUS_FILTER,
  BOT_GRACE_MS,
  HOME_PERIOD_OPTIONS,
  TIMELINE_LIMIT,
  atendimentoHeadline,
  backToStartHref,
  bigNumberClass,
  bigNumberScale,
  boletoBadge,
  boletosHref,
  brtDayKey,
  buildTimeline,
  channelPhrase,
  customRangeLabel,
  describeEvent,
  detailsHref,
  displayName,
  formatAgo,
  formatEventTime,
  formatMoney,
  formatPhone,
  formatWait,
  greeting,
  initials,
  isAdOrigin,
  leadsHref,
  longDate,
  messageSnippet,
  moneyParts,
  periodHref,
  periodWords,
  resolveHomePeriod,
  vendasHeadline,
  waitTone,
  type TimelineEvent,
} from '../src/lib/dashboard/home-view'

// Sábado, 5 de dezembro de 2026, 10:30 em Brasília (13:30 UTC).
const NOW = new Date('2026-12-05T13:30:00Z')
const MIN = 60_000
const HOUR = 60 * MIN

test('período: sem nada na URL abre em Hoje (o resto do sistema abre em 30 dias, aqui não)', () => {
  assert.deepEqual(resolveHomePeriod({}, NOW), { key: 'today', from: '2026-12-05', to: '2026-12-05' })
  assert.deepEqual(resolveHomePeriod({ period: '' }, NOW), { key: 'today', from: '2026-12-05', to: '2026-12-05' })
})

test('período: cada opção da faixa resolve para o intervalo certo', () => {
  assert.deepEqual(resolveHomePeriod({ period: 'yesterday' }, NOW), { key: 'yesterday', from: '2026-12-04', to: '2026-12-04' })
  assert.deepEqual(resolveHomePeriod({ period: '7d' }, NOW), { key: '7d', from: '2026-11-29', to: '2026-12-05' })
  assert.deepEqual(resolveHomePeriod({ period: '30d' }, NOW), { key: '30d', from: '2026-11-06', to: '2026-12-05' })
  assert.deepEqual(resolveHomePeriod({ period: 'month' }, NOW), { key: 'month', from: '2026-12-01', to: '2026-12-05' })
  assert.deepEqual(resolveHomePeriod({ period: 'all' }, NOW), { key: 'all', from: '2026-01-01', to: '2026-12-05' })
})

test('período: a faixa tem Hoje, Ontem, 7 dias, 30 dias, Este mês e Todo o período, e todos geram link com ?period=', () => {
  assert.deepEqual(HOME_PERIOD_OPTIONS.map(o => o.label), ['Hoje', 'Ontem', '7 dias', '30 dias', 'Este mês', 'Todo o período'])
  for (const option of HOME_PERIOD_OPTIONS) {
    assert.equal(periodHref(option.key), `/?period=${option.key}`)
    assert.equal(resolveHomePeriod({ period: option.key }, NOW).key, option.key)
  }
})

test('período: "Escolher datas" (from e to) vira custom, troca a ordem se vier invertida e ignora data inválida', () => {
  assert.deepEqual(resolveHomePeriod({ from: '2026-11-10', to: '2026-11-20' }, NOW), { key: 'custom', from: '2026-11-10', to: '2026-11-20' })
  assert.deepEqual(resolveHomePeriod({ from: '2026-11-20', to: '2026-11-10' }, NOW), { key: 'custom', from: '2026-11-10', to: '2026-11-20' })
  assert.equal(resolveHomePeriod({ from: '2026-13-40', to: '2026-12-01' }, NOW).key, 'today')
  assert.equal(resolveHomePeriod({ from: 'abc', to: 'def' }, NOW).key, 'today')
  assert.equal(resolveHomePeriod({ from: '2026-12-01' }, NOW).key, 'today')
  assert.equal(resolveHomePeriod({ period: 'qualquer-coisa' }, NOW).key, 'today')
})

test('período: palavras para os cartões e o título da linha do tempo', () => {
  const words = (params: Parameters<typeof resolveHomePeriod>[0]) => periodWords(resolveHomePeriod(params, NOW))
  assert.deepEqual(words({ period: 'today' }), { short: 'hoje', timelineTitle: 'Aconteceu hoje' })
  assert.deepEqual(words({ period: 'yesterday' }), { short: 'ontem', timelineTitle: 'Aconteceu ontem' })
  assert.equal(words({ period: '7d' }).short, 'em 7 dias')
  assert.equal(words({ period: '30d' }).short, 'em 30 dias')
  assert.equal(words({ period: 'month' }).short, 'neste mês')
  assert.equal(words({ period: 'all' }).short, 'no total')
  assert.equal(words({ from: '2026-11-10', to: '2026-11-20' }).short, 'de 10/11 a 20/11')
  assert.equal(words({ from: '2026-11-10', to: '2026-11-10' }).short, 'em 10/11')
  assert.equal(words({ period: '7d' }).timelineTitle, 'Aconteceu no período')
})

test('período: rótulo do chip de datas e links de "Ver números completos" e "Ver leads" mantêm o período', () => {
  assert.equal(customRangeLabel(resolveHomePeriod({ period: '7d' }, NOW)), 'Escolher datas')
  assert.equal(customRangeLabel(resolveHomePeriod({ from: '2026-11-10', to: '2026-11-20' }, NOW)), '10/11 a 20/11')
  assert.equal(customRangeLabel(resolveHomePeriod({ from: '2026-11-10', to: '2026-11-10' }, NOW)), '10/11')
  assert.equal(detailsHref(resolveHomePeriod({ period: '7d' }, NOW)), '/?detalhes=1&period=7d')
  assert.equal(detailsHref(resolveHomePeriod({ from: '2026-11-10', to: '2026-11-20' }, NOW)), '/?detalhes=1&from=2026-11-10&to=2026-11-20')
  assert.equal(leadsHref(resolveHomePeriod({ period: 'today' }, NOW)), '/leads?from=2026-12-05&to=2026-12-05')
})

test('saudação e data usam o horário de Brasília', () => {
  assert.equal(greeting(new Date('2026-12-05T09:00:00Z')), 'Bom dia') // 06:00 BRT
  assert.equal(greeting(NOW), 'Bom dia') // 10:30 BRT
  assert.equal(greeting(new Date('2026-12-05T15:00:00Z')), 'Boa tarde') // 12:00 BRT
  assert.equal(greeting(new Date('2026-12-05T21:00:00Z')), 'Boa noite') // 18:00 BRT
  assert.equal(greeting(new Date('2026-12-05T04:00:00Z')), 'Boa noite') // 01:00 BRT
  assert.equal(longDate(NOW), 'Sábado, 5 de dezembro')
  // 02:00 UTC do dia 6 ainda é dia 5 em Brasília
  assert.equal(longDate(new Date('2026-12-06T02:00:00Z')), 'Sábado, 5 de dezembro')
})

test('frases-resumo: singular, plural e zero, sem travessão', () => {
  assert.equal(atendimentoHeadline(NOW, 3), 'Bom dia. 3 pessoas esperam você.')
  assert.equal(atendimentoHeadline(NOW, 1), 'Bom dia. 1 pessoa espera você.')
  assert.equal(atendimentoHeadline(NOW, 0), 'Bom dia. Ninguém está esperando resposta.')
  assert.equal(vendasHeadline(2), '2 boletos esperando pagamento.')
  assert.equal(vendasHeadline(1), '1 boleto esperando pagamento.')
  assert.equal(vendasHeadline(0), 'Nenhum boleto esperando pagamento.')
  for (const text of [atendimentoHeadline(NOW, 3), atendimentoHeadline(NOW, 0), vendasHeadline(2), vendasHeadline(0)]) {
    assert.doesNotMatch(text, /[—–]/)
  }
})

test('tempo de espera: "agora", minutos, horas e dias', () => {
  assert.equal(formatWait(0), 'agora')
  assert.equal(formatWait(-5 * MIN), 'agora')
  assert.equal(formatWait(59_000), 'agora')
  assert.equal(formatWait(10 * MIN), '10 min')
  assert.equal(formatWait(45 * MIN), '45 min')
  assert.equal(formatWait(60 * MIN), '1 h')
  assert.equal(formatWait(2 * HOUR + 59 * MIN), '2 h')
  assert.equal(formatWait(23 * HOUR), '23 h')
  assert.equal(formatWait(25 * HOUR), '1 d')
  assert.equal(formatAgo(3 * HOUR), 'há 3 h')
  assert.equal(formatAgo(20_000), 'agora há pouco')
})

test('cor da espera: verde até 30 min, amarelo até 2 h, vermelho depois (10 min, 45 min e 2 h do desenho aprovado)', () => {
  assert.equal(waitTone(10 * MIN), 'ok')
  assert.equal(waitTone(29 * MIN + 59_000), 'ok')
  assert.equal(waitTone(30 * MIN), 'warn')
  assert.equal(waitTone(45 * MIN), 'warn')
  assert.equal(waitTone(2 * HOUR - 1), 'warn')
  assert.equal(waitTone(2 * HOUR), 'late')
  assert.equal(waitTone(3 * 24 * HOUR), 'late')
})

test('o robô tem 10 minutos para responder antes de a pessoa contar como esperando por um humano', () => {
  assert.equal(BOT_GRACE_MS, 10 * MIN)
})

test('nome, iniciais e telefone', () => {
  assert.equal(displayName('  Maria   Souza ', '5511987654321'), 'Maria Souza')
  assert.equal(displayName(null, '5511987654321'), '(11) 98765-4321')
  assert.equal(displayName('', '1133334444'), '(11) 3333-4444')
  assert.equal(displayName(null, null), 'Contato sem nome')
  assert.equal(formatPhone('+55 (11) 98765-4321'), '(11) 98765-4321')
  assert.equal(formatPhone('12345'), '12345')
  assert.equal(initials('Maria Souza'), 'MS')
  assert.equal(initials('Maria'), 'M')
  assert.equal(initials('joão p.'), 'JP')
  assert.equal(initials('Ana Beatriz de Lima'), 'AL')
  assert.equal(initials(null), '?')
  assert.equal(initials('   '), '?')
})

test('trecho da mensagem: texto cortado com reticências ou frase amigável para áudio e imagem', () => {
  assert.equal(messageSnippet('Posso remarcar para sexta?', 'text'), 'Posso remarcar para sexta?')
  assert.equal(messageSnippet('  várias   linhas\n\njuntas ', 'text'), 'várias linhas juntas')
  assert.equal(messageSnippet('a'.repeat(200), 'text', 20).length, 20)
  assert.ok(messageSnippet('a'.repeat(200), 'text', 20).endsWith('…'))
  assert.equal(messageSnippet(null, 'audio'), 'Enviou um áudio')
  assert.equal(messageSnippet('', 'image'), 'Enviou uma imagem')
  assert.equal(messageSnippet(null, 'document'), 'Enviou um documento')
  assert.equal(messageSnippet(null, null), 'Enviou uma mensagem')
})

test('canal em português simples', () => {
  assert.equal(channelPhrase('instagram'), 'pelo Instagram')
  assert.equal(channelPhrase('instagram_direct'), 'pelo Instagram')
  assert.equal(channelPhrase('email'), 'por e-mail')
  assert.equal(channelPhrase('whatsapp'), 'pelo WhatsApp')
  assert.equal(channelPhrase(null), 'pelo WhatsApp')
})

test('dinheiro em centavos: R$ separado do número, sem centavos quando redondo', () => {
  assert.deepEqual(moneyParts(78000), { prefix: 'R$', value: '780' })
  assert.deepEqual(moneyParts(78050), { prefix: 'R$', value: '780,50' })
  assert.deepEqual(moneyParts(1234500), { prefix: 'R$', value: '12.345' })
  assert.deepEqual(moneyParts(0), { prefix: 'R$', value: '0' })
  assert.deepEqual(moneyParts(Number.NaN), { prefix: 'R$', value: '0' })
  assert.equal(formatMoney(29700), 'R$ 297')
})

test('número grande: o tamanho encolhe com o comprimento, no celular E a partir de 640 px (nunca um sm: fixo por cima)', () => {
  assert.equal(bigNumberClass('3'), 'text-[2.125rem] sm:text-5xl')
  assert.equal(bigNumberClass('120'), 'text-[2.125rem] sm:text-5xl')
  assert.equal(bigNumberClass('1.234'), 'text-[1.75rem] sm:text-4xl')
  assert.equal(bigNumberClass('R$ 780'), 'text-[1.375rem] sm:text-3xl')
  assert.equal(bigNumberClass('R$ 12.345'), 'text-[1.125rem] sm:text-2xl')
  assert.equal(bigNumberClass('R$ 12.345,67'), 'text-[0.875rem] sm:text-xl')
  assert.equal(bigNumberClass('R$ 123.456,78'), 'text-[0.875rem] sm:text-xl')
  assert.equal(bigNumberClass('R$ 1.234.567,89'), 'text-[0.75rem] sm:text-lg')
  // cada passo precisa ter tamanho próprio nos dois pontos de corte e nunca crescer com o texto
  for (let i = 1; i < BIG_NUMBER_SCALE.length; i++) {
    assert.ok(BIG_NUMBER_SCALE[i]!.baseRem < BIG_NUMBER_SCALE[i - 1]!.baseRem)
    assert.ok(BIG_NUMBER_SCALE[i]!.smRem < BIG_NUMBER_SCALE[i - 1]!.smRem)
  }
})

test('número grande: o valor em reais mais comprido NUNCA passa da largura útil do cartão (81 px no celular, 149 px a partir de 640 px)', () => {
  // Modelo conservador: dígito 0,62 em, ponto e vírgula 0,32 em. O "R$" pode subir para a linha de cima, então mede só o número.
  const width = (value: string, rem: number) => [...value].reduce((total, ch) => total + (/\d/.test(ch) ? 0.62 : 0.32) * rem * 16, 0)
  const MOBILE = 81
  const SM = 149
  for (const cents of [5, 78000, 123456, 1234567, 12345678, 99999999, 123456789]) {
    const money = moneyParts(cents)
    const step = bigNumberScale(`R$ ${money.value}`)
    assert.ok(width(money.value, step.baseRem) <= MOBILE, `R$ ${money.value} no celular: ${width(money.value, step.baseRem).toFixed(1)} px`)
    assert.ok(width(money.value, step.smRem) <= SM, `R$ ${money.value} a partir de 640 px: ${width(money.value, step.smRem).toFixed(1)} px`)
  }
  for (const count of ['3', '99', '120', '1.234', '12.345', '99.999']) {
    const step = bigNumberScale(count)
    assert.ok(width(count, step.baseRem) <= MOBILE, `${count} no celular`)
    assert.ok(width(count, step.smRem) <= SM, `${count} a partir de 640 px`)
  }
  assert.equal(moneyParts(1234567).value, '12.345,67')
  assert.equal(moneyParts(12345678).value, '123.456,78')
})

test('boleto: "vence hoje" só com vencimento real no banco; sem vencimento mostra há quanto tempo foi gerado', () => {
  const created3h = new Date(NOW.getTime() - 3 * HOUR)
  // vencimento hoje em Brasília (23:00 BRT = 02:00 UTC do dia seguinte)
  assert.deepEqual(boletoBadge({ createdAt: created3h, expiry: new Date('2026-12-06T02:00:00Z') }, NOW), { label: 'vence hoje', tone: 'late' })
  assert.deepEqual(boletoBadge({ createdAt: created3h, expiry: new Date('2026-12-06T12:00:00Z') }, NOW), { label: 'vence amanhã', tone: 'warn' })
  assert.deepEqual(boletoBadge({ createdAt: created3h, expiry: new Date('2026-12-09T12:00:00Z') }, NOW), { label: 'vence dia 09/12', tone: 'ok' })
  assert.deepEqual(boletoBadge({ createdAt: created3h, expiry: new Date('2026-12-03T12:00:00Z') }, NOW), { label: 'vencido', tone: 'late' })
  assert.deepEqual(boletoBadge({ createdAt: created3h, expiry: null }, NOW), { label: 'gerado há 3 h', tone: 'warn' })
  assert.deepEqual(boletoBadge({ createdAt: new Date(NOW.getTime() - 40 * HOUR), expiry: null }, NOW), { label: 'gerado há 1 d', tone: 'late' })
  // sem vencimento nunca aparece "vence"
  assert.doesNotMatch(boletoBadge({ createdAt: created3h, expiry: null }, NOW).label, /vence/)
})

const lead = (minutesAgo: number, extra: Partial<Extract<TimelineEvent, { kind: 'lead_new' }>> = {}): TimelineEvent => ({
  kind: 'lead_new', at: new Date(NOW.getTime() - minutesAgo * MIN), leadId: minutesAgo, name: 'Carlos M.', phone: '5511900000001', channel: 'instagram', fromAd: true, ...extra,
})

test('boleto: o dia do vencimento e "hoje" são contados no horário de Brasília, inclusive à noite (UTC já virou o dia)', () => {
  const evening = new Date('2026-12-05T23:00:00Z') // 20:00 em Brasília, sábado
  const created = new Date(evening.getTime() - 3 * HOUR)
  // vence 23:59 de sábado em Brasília (= 02:59 UTC de domingo): ainda é HOJE
  assert.equal(boletoBadge({ createdAt: created, expiry: new Date('2026-12-06T02:59:00Z') }, evening).label, 'vence hoje')
  // 00:30 de domingo em Brasília: amanhã
  assert.equal(boletoBadge({ createdAt: created, expiry: new Date('2026-12-06T03:30:00Z') }, evening).label, 'vence amanhã')
  // 23:50 de sexta em Brasília (02:50 UTC de sábado): venceu ontem
  assert.equal(boletoBadge({ createdAt: created, expiry: new Date('2026-12-05T02:50:00Z') }, evening).label, 'vencido')
})

test('dia de Brasília: 22h e 00h30 de Brasília ficam em dias diferentes, mesmo com o UTC virando antes', () => {
  assert.equal(brtDayKey(new Date('2026-12-06T01:00:00Z')), '2026-12-05') // 22:00 BRT sábado
  assert.equal(brtDayKey(new Date('2026-12-06T02:59:59Z')), '2026-12-05') // 23:59:59 BRT
  assert.equal(brtDayKey(new Date('2026-12-06T03:00:00Z')), '2026-12-06') // 00:00 BRT domingo
  assert.equal(brtDayKey(new Date('2026-12-05T03:30:00Z')), '2026-12-05') // 00:30 BRT sábado
  assert.equal(brtDayKey(new Date('2026-12-05T02:30:00Z')), '2026-12-04') // 23:30 BRT sexta
})

test('regras de boleto numa fonte só: janela sem vencimento de 3 dias, "completed" e "in_progress" continuam esperando', () => {
  assert.equal(BOLETO_NO_EXPIRY_DAYS, 3)
  assert.ok(!(BOLETO_CLOSED_LEAD_STATUSES as readonly string[]).includes('completed'), 'completed = fim da sequência sem pagamento, não é boleto resolvido')
  assert.ok(!(BOLETO_CLOSED_LEAD_STATUSES as readonly string[]).includes('in_progress'))
  assert.ok((BOLETO_CLOSED_LEAD_STATUSES as readonly string[]).includes('converted'))
  assert.ok((BOLETO_CLOSED_LEAD_STATUSES as readonly string[]).includes('approved'))
  // o filtro do link é o complemento exato do que o cartão fecha
  const filterAsStatuses = BOLETO_OPEN_STATUS_FILTER.flatMap(value => value === 'awaiting_contact' ? ['pending', 'new', 'aguardando'] : [value])
  for (const status of filterAsStatuses) assert.ok(!(BOLETO_CLOSED_LEAD_STATUSES as readonly string[]).includes(status), `${status} é filtro do link e está fechado no cartão`)
  for (const status of ['pending', 'in_progress', 'completed', 'failed']) assert.ok(filterAsStatuses.includes(status), `${status} esperando no cartão mas fora do link`)
})

test('"Ver todos" dos boletos: mesmos status do cartão e janela de datas explícita (a tela de Leads assume 30 dias sem from/to, e 30 abria dezenas de linhas antigas)', () => {
  assert.equal(boletosHref(NOW), '/leads?event_type=boleto&status=awaiting_contact,in_progress,completed,failed&from=2026-11-28&to=2026-12-05')
  assert.equal(BOLETOS_LINK_WINDOW_DAYS, 7)
  // 23:30 em Brasília ainda é o dia 5
  assert.match(boletosHref(new Date('2026-12-06T02:30:00Z')), /&to=2026-12-05$/)
  assert.doesNotMatch(boletosHref(NOW), /status=pending/)
})

test('"Voltar ao Início" conserva o período; valor desconhecido ou malicioso vira só "/"', () => {
  assert.equal(backToStartHref({}), '/')
  assert.equal(backToStartHref({ period: '7d' }), '/?period=7d')
  assert.equal(backToStartHref({ period: 'month' }), '/?period=month')
  assert.equal(backToStartHref({ from: '2026-11-10', to: '2026-11-20' }), '/?from=2026-11-10&to=2026-11-20')
  assert.equal(backToStartHref({ from: '2026-11-10', to: '2026-11-20', period: '7d' }), '/?from=2026-11-10&to=2026-11-20')
  assert.equal(backToStartHref({ period: 'xyz' }), '/')
  assert.equal(backToStartHref({ from: '2026-11-10' }), '/')
  assert.equal(backToStartHref({ from: '"><script>', to: '2026-11-20' }), '/')
  assert.equal(backToStartHref({ period: '7d&x=1' }), '/')
})

test('linha do tempo: textos de lead do anúncio, lead comum, compra e mensagem de boleto', () => {
  const at = new Date('2026-12-05T12:12:00Z') // 09:12 BRT
  assert.deepEqual(describeEvent({ kind: 'lead_new', at, leadId: 1, name: 'Carlos M.', phone: null, channel: 'instagram', fromAd: true }, NOW), {
    key: `lead_new-1-${at.getTime()}`, icon: 'lead', title: 'Lead novo do anúncio', detail: 'Carlos M. chamou pelo Instagram', time: '09:12',
  })
  const comum = describeEvent({ kind: 'lead_new', at, leadId: 2, name: null, phone: '5511987654321', channel: 'whatsapp', fromAd: false }, NOW)
  assert.equal(comum.title, 'Lead novo')
  assert.equal(comum.detail, '(11) 98765-4321 chamou pelo WhatsApp')
  const compra = describeEvent({ kind: 'purchase', at, leadId: 3, name: 'Fernanda A.', phone: null, productName: 'Curso Despertar' }, NOW)
  assert.deepEqual([compra.icon, compra.title, compra.detail], ['purchase', 'Compra aprovada', 'Fernanda A. · Curso Despertar'])
  const boleto = describeEvent({ kind: 'message_sent', at, leadId: 4, name: 'Renata C.', phone: null, leadEvent: 'boleto' }, NOW)
  assert.deepEqual([boleto.icon, boleto.title, boleto.detail], ['message', 'Mensagem de boleto enviada', 'Para Renata C.'])
  assert.equal(describeEvent({ kind: 'message_sent', at, leadId: 5, name: 'X', phone: null, leadEvent: 'pix' }, NOW).title, 'Mensagem de Pix enviada')
  assert.equal(describeEvent({ kind: 'message_sent', at, leadId: 6, name: 'X', phone: null, leadEvent: null }, NOW).title, 'Mensagem de venda enviada')
})

test('linha do tempo: hora de hoje é HH:mm, de outro dia leva a data', () => {
  assert.equal(formatEventTime(new Date('2026-12-05T12:12:00Z'), NOW), '09:12')
  assert.equal(formatEventTime(new Date('2026-12-04T22:05:00Z'), NOW), '04/12 19:05')
})

test('linha do tempo: junta as listas, ordena do mais novo ao mais antigo e corta no limite', () => {
  const events: TimelineEvent[] = [lead(300), lead(5), lead(60), lead(10), lead(20), lead(30), lead(40), lead(50)]
  const rows = buildTimeline(events, NOW)
  assert.equal(rows.length, TIMELINE_LIMIT)
  assert.deepEqual(rows.map(r => r.key), [5, 10, 20, 30, 40, 50].map(m => `lead_new-${m}-${NOW.getTime() - m * MIN}`))
  assert.deepEqual(buildTimeline([], NOW), [])
  // não altera a lista original
  assert.equal(events[0]!.leadId, 300)
})

test('anúncio: usa o mesmo classificador de origem do Inbox e do Dashboard', () => {
  const base = { trackingSource: null, utmMedium: null, platform: 'sac', eventType: 'atendimento', channel: 'whatsapp' }
  assert.equal(isAdOrigin({ ...base, trackingSource: 'meta_ads' }), true)
  assert.equal(isAdOrigin({ ...base, trackingSource: 'google_ads' }), true)
  assert.equal(isAdOrigin(base), false)
  assert.equal(isAdOrigin({ ...base, trackingSource: 'mineracao_prospeccao' }), false)
})
