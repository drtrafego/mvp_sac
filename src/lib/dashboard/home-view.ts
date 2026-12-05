// Funções PURAS da tela Início (sem banco, sem React): período, frases-resumo, tempos, cores de espera, dinheiro e linha do
// tempo. Tudo que a tela mostra como texto sai daqui, para ser testado com dados falsos e relógio fixo. Texto em pt-BR com
// acento, sem travessão e sem jargão.
import { resolvePeriod } from '@/lib/period'
import { normalizeOrigin } from '@/lib/origins'

const BRT = 'America/Sao_Paulo'
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Depois deste tempo sem resposta o robô já deveria ter respondido: a pessoa passa a esperar por um humano. */
export const BOT_GRACE_MS = 10 * MINUTE
/** Conversa parada há mais que isto sai da lista "Precisa de você agora" (e limita a consulta ao banco). */
export const WAITING_WINDOW_DAYS = 30
/**
 * Boleto sem data de vencimento no banco (a Hotmart grava nulo) só entra em "esperando" se foi gerado há menos que isto.
 * Boleto comum vence em até 3 dias úteis; 3 dias corridos é o corte. Esta constante é a única que define essa janela.
 */
export const BOLETO_NO_EXPIRY_DAYS = 3

/**
 * Status de um lead de boleto que o SAC trata como RESOLVIDO (pago, perdido, cancelado, devolvido). Só estes tiram o boleto
 * de "esperando". Atenção: 'completed' NÃO está aqui. O cron marca 'completed' quando a sequência de mensagens termina sem
 * pagamento (a tela de Leads mostra "Sem conversão"), e o boleto dentro do prazo continua esperando. 'in_progress' é o que o
 * cron grava na 1ª mensagem enviada.
 */
export const BOLETO_CLOSED_LEAD_STATUSES = ['converted', 'approved', 'perdido', 'cancelado', 'cancelled', 'refunded', 'chargedback', 'expired'] as const

/**
 * O mesmo conjunto visto de dentro, na linguagem do filtro de /leads (`status=`): tudo que não é resolvido. 'awaiting_contact'
 * é o grupo que a tela de Leads entende como pending, new, aguardando ou vazio. Este é o filtro do link "Ver todos" dos boletos.
 */
export const BOLETO_OPEN_STATUS_FILTER = ['awaiting_contact', 'in_progress', 'completed', 'failed'] as const

/**
 * A tela de Leads (/leads) não tem filtro "ainda no prazo" nem "sem pagamento por mensagem"; ela só filtra por status e por
 * data de criação. O cartão não corta por data de criação, então o link usa uma janela curta: boleto comum vence em até 3
 * dias (BOLETO_NO_EXPIRY_DAYS), e 7 dias cobre o que está esperando sem abrir dezenas de linhas antigas em 'completed'.
 * Consequência aceita: boleto criado há mais de 7 dias com vencimento futuro longo conta no cartão e não aparece no link.
 */
export const BOLETOS_LINK_WINDOW_DAYS = 7

// ───────────────────────── Período ─────────────────────────

export type HomePeriodKey = 'today' | 'yesterday' | '7d' | '30d' | 'month' | 'all' | 'custom'

export const HOME_PERIOD_OPTIONS: ReadonlyArray<{ key: Exclude<HomePeriodKey, 'custom'>; label: string }> = [
  { key: 'today', label: 'Hoje' },
  { key: 'yesterday', label: 'Ontem' },
  { key: '7d', label: '7 dias' },
  { key: '30d', label: '30 dias' },
  { key: 'month', label: 'Este mês' },
  { key: 'all', label: 'Todo o período' },
]

export interface HomePeriodParams {
  period?: string
  from?: string
  to?: string
}

export interface HomePeriod {
  key: HomePeriodKey
  from: string
  to: string
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

function validIsoDay(value: string | undefined): value is string {
  if (!value || !ISO_DAY.test(value)) return false
  const date = new Date(`${value}T12:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/**
 * Período do Início. Sem nada na URL a tela abre em "Hoje" (o `resolvePeriod` do resto do sistema abre em 30 dias, por isso
 * o padrão é passado explicitamente). Datas soltas ou inválidas na URL caem em "Hoje", nunca em erro.
 */
export function resolveHomePeriod(params: HomePeriodParams, now?: Date): HomePeriod {
  const hasRange = validIsoDay(params.from) && validIsoDay(params.to)
  if (hasRange) {
    const [a, b] = [params.from!, params.to!]
    const [from, to] = a <= b ? [a, b] : [b, a]
    return { key: 'custom', from, to }
  }
  const known = HOME_PERIOD_OPTIONS.find(option => option.key === params.period)
  const key: Exclude<HomePeriodKey, 'custom'> = known ? known.key : 'today'
  // '30d' não existe no resolvePeriod: o padrão dele (sem período) já é "últimos 30 dias". Passa-se `undefined` de propósito.
  const range = resolvePeriod({ period: key === '30d' ? undefined : key, now })
  return { key, from: range.from, to: range.to }
}

export interface PeriodWords {
  /** Complemento curto do rótulo de cartão: "leads novos hoje", "compras em 7 dias". */
  short: string
  /** Título da linha do tempo. */
  timelineTitle: string
}

function brDay(iso: string): string {
  const [, month, day] = iso.split('-')
  return `${day}/${month}`
}

export function periodWords(period: HomePeriod): PeriodWords {
  switch (period.key) {
    case 'today': return { short: 'hoje', timelineTitle: 'Aconteceu hoje' }
    case 'yesterday': return { short: 'ontem', timelineTitle: 'Aconteceu ontem' }
    case '7d': return { short: 'em 7 dias', timelineTitle: 'Aconteceu no período' }
    case '30d': return { short: 'em 30 dias', timelineTitle: 'Aconteceu no período' }
    case 'month': return { short: 'neste mês', timelineTitle: 'Aconteceu no período' }
    case 'all': return { short: 'no total', timelineTitle: 'Aconteceu no período' }
    case 'custom':
      return {
        short: period.from === period.to ? `em ${brDay(period.from)}` : `de ${brDay(period.from)} a ${brDay(period.to)}`,
        timelineTitle: 'Aconteceu no período',
      }
  }
}

/** Texto do chip "Escolher datas": mostra o intervalo quando ele está ativo. */
export function customRangeLabel(period: HomePeriod): string {
  if (period.key !== 'custom') return 'Escolher datas'
  return period.from === period.to ? brDay(period.from) : `${brDay(period.from)} a ${brDay(period.to)}`
}

export function periodHref(key: Exclude<HomePeriodKey, 'custom'>): string {
  return `/?period=${key}`
}

/** Mesmo período, aberto na tela de hoje (`/?detalhes=1`), para o link "Ver números completos". */
export function detailsHref(period: HomePeriod): string {
  const query = period.key === 'custom' ? `from=${period.from}&to=${period.to}` : `period=${period.key}`
  return `/?detalhes=1&${query}`
}

export function leadsHref(period: HomePeriod, extra = ''): string {
  return `/leads?from=${period.from}&to=${period.to}${extra}`
}

/** "Ver todos" dos boletos: mesmos status do cartão (tudo que não está resolvido) e uma janela de datas que cobre os boletos esperando. */
export function boletosHref(now: Date): string {
  const to = brtDayKey(now)
  const from = new Date(Date.parse(`${to}T12:00:00Z`) - BOLETOS_LINK_WINDOW_DAYS * DAY).toISOString().slice(0, 10)
  return `/leads?event_type=boleto&status=${BOLETO_OPEN_STATUS_FILTER.join(',')}&from=${from}&to=${to}`
}

const DATE_PARAM = /^\d{4}-\d{2}-\d{2}$/

/** Volta da tela de números completos ao Início mantendo o período (só valores que a tela conhece; o resto é descartado). */
export function backToStartHref(params: HomePeriodParams): string {
  if (params.from && params.to && DATE_PARAM.test(params.from) && DATE_PARAM.test(params.to)) return `/?from=${params.from}&to=${params.to}`
  const known = HOME_PERIOD_OPTIONS.find(option => option.key === params.period)
  return known ? `/?period=${known.key}` : '/'
}

// ───────────────────────── Saudação e frases-resumo ─────────────────────────

function brtHour(now: Date): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: BRT, hour: '2-digit', hourCycle: 'h23' }).format(now))
}

export function greeting(now: Date): string {
  const hour = brtHour(now)
  if (hour >= 5 && hour < 12) return 'Bom dia'
  if (hour >= 12 && hour < 18) return 'Boa tarde'
  return 'Boa noite'
}

/** "Sábado, 5 de dezembro" no fuso de Brasília. */
export function longDate(now: Date): string {
  const text = new Intl.DateTimeFormat('pt-BR', { timeZone: BRT, weekday: 'long', day: 'numeric', month: 'long' }).format(now)
  // O ICU devolve "sábado, 5 de dezembro"; só a primeira letra vira maiúscula.
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function pluralize(count: number, one: string, many: string): string {
  return count === 1 ? one : many
}

export function atendimentoHeadline(now: Date, waiting: number): string {
  const hello = greeting(now)
  if (waiting <= 0) return `${hello}. Ninguém está esperando resposta.`
  if (waiting === 1) return `${hello}. 1 pessoa espera você.`
  return `${hello}. ${waiting} pessoas esperam você.`
}

export function vendasHeadline(boletos: number): string {
  if (boletos <= 0) return 'Nenhum boleto esperando pagamento.'
  if (boletos === 1) return '1 boleto esperando pagamento.'
  return `${boletos} boletos esperando pagamento.`
}

// ───────────────────────── Tempos e cores de espera ─────────────────────────

export function formatWait(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < MINUTE) return 'agora'
  if (safe < HOUR) return `${Math.floor(safe / MINUTE)} min`
  if (safe < DAY) return `${Math.floor(safe / HOUR)} h`
  return `${Math.floor(safe / DAY)} d`
}

export function formatAgo(ms: number): string {
  const wait = formatWait(ms)
  return wait === 'agora' ? 'agora há pouco' : `há ${wait}`
}

export type Tone = 'ok' | 'warn' | 'late'

/** Verde até 30 min, amarelo até 2 h, vermelho depois disso. */
export function waitTone(ms: number): Tone {
  if (ms < 30 * MINUTE) return 'ok'
  if (ms < 2 * HOUR) return 'warn'
  return 'late'
}

export const TONE_DOT_CLASS: Record<Tone, string> = {
  ok: 'bg-st-positivo',
  warn: 'bg-st-atencao',
  late: 'bg-st-negativo',
}

export const TONE_PILL_CLASS: Record<Tone, string> = {
  ok: 'bg-st-positivo/15',
  warn: 'bg-st-atencao/15',
  late: 'bg-st-negativo/15',
}

// ───────────────────────── Nomes, telefone, mensagem ─────────────────────────

export function displayName(name: string | null | undefined, phone: string | null | undefined): string {
  const clean = name?.replace(/\s+/g, ' ').trim()
  if (clean) return clean
  return formatPhone(phone) || 'Contato sem nome'
}

export function formatPhone(phone: string | null | undefined): string {
  const digits = (phone ?? '').replace(/\D/g, '')
  if (!digits) return ''
  const national = digits.startsWith('55') && (digits.length === 12 || digits.length === 13) ? digits.slice(2) : digits
  if (national.length === 11) return `(${national.slice(0, 2)}) ${national.slice(2, 7)}-${national.slice(7)}`
  if (national.length === 10) return `(${national.slice(0, 2)}) ${national.slice(2, 6)}-${national.slice(6)}`
  return digits
}

export function initials(name: string | null | undefined): string {
  const words = (name ?? '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = Array.from(words[0]!)[0]!
  const last = words.length > 1 ? Array.from(words[words.length - 1]!)[0]! : ''
  return `${first}${last}`.toUpperCase()
}

const MEDIA_PHRASES: Record<string, string> = {
  audio: 'Enviou um áudio',
  image: 'Enviou uma imagem',
  video: 'Enviou um vídeo',
  document: 'Enviou um documento',
  sticker: 'Enviou uma figurinha',
  location: 'Enviou uma localização',
  reaction: 'Reagiu a uma mensagem',
}

export function messageSnippet(content: string | null | undefined, messageType: string | null | undefined, max = 90): string {
  const text = content?.replace(/\s+/g, ' ').trim()
  if (text) return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
  return MEDIA_PHRASES[(messageType ?? '').toLowerCase()] ?? 'Enviou uma mensagem'
}

export function channelPhrase(channel: string | null | undefined): string {
  const value = (channel ?? '').toLowerCase()
  if (value.startsWith('instagram')) return 'pelo Instagram'
  if (value === 'email') return 'por e-mail'
  return 'pelo WhatsApp'
}

// ───────────────────────── Dinheiro e números grandes ─────────────────────────

export interface MoneyParts {
  prefix: string
  value: string
}

/** R$ 780 (sem centavos quando é valor redondo), R$ 780,50, R$ 12.345. O "R$" vai separado para o número caber no cartão. */
export function moneyParts(cents: number): MoneyParts {
  const safe = Number.isFinite(cents) ? Math.max(0, Math.round(cents)) : 0
  const whole = safe % 100 === 0
  const value = (safe / 100).toLocaleString('pt-BR', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  })
  return { prefix: 'R$', value }
}

export function formatMoney(cents: number): string {
  const { prefix, value } = moneyParts(cents)
  return `${prefix} ${value}`
}

/**
 * Tamanho do número grande do cartão conforme o comprimento do texto (com "R$ "), em TODOS os tamanhos de tela: o valor nunca
 * pode ser cortado. No celular de 390 px o cartão tem ~81 px úteis; a partir de 640 px, ~149 px. A tabela de tamanhos fica
 * aqui, junto do teste que mede o pior caso (R$ 123.456,78).
 */
export const BIG_NUMBER_SCALE: ReadonlyArray<{ maxLength: number; base: string; baseRem: number; sm: string; smRem: number }> = [
  { maxLength: 3, base: 'text-[2.125rem]', baseRem: 2.125, sm: 'sm:text-5xl', smRem: 3 },
  { maxLength: 5, base: 'text-[1.75rem]', baseRem: 1.75, sm: 'sm:text-4xl', smRem: 2.25 },
  { maxLength: 7, base: 'text-[1.375rem]', baseRem: 1.375, sm: 'sm:text-3xl', smRem: 1.875 },
  { maxLength: 9, base: 'text-[1.125rem]', baseRem: 1.125, sm: 'sm:text-2xl', smRem: 1.5 },
  { maxLength: 13, base: 'text-[0.875rem]', baseRem: 0.875, sm: 'sm:text-xl', smRem: 1.25 },
  { maxLength: Infinity, base: 'text-[0.75rem]', baseRem: 0.75, sm: 'sm:text-lg', smRem: 1.125 },
]

export function bigNumberScale(text: string) {
  return BIG_NUMBER_SCALE.find(step => text.length <= step.maxLength)!
}

export function bigNumberClass(text: string): string {
  const step = bigNumberScale(text)
  return `${step.base} ${step.sm}`
}

// ───────────────────────── Boletos ─────────────────────────

export interface BoletoBadge {
  label: string
  tone: Tone
}

/** Dia (AAAA-MM-DD) no horário de Brasília (UTC-3, sem horário de verão). */
export function brtDayKey(date: Date): string {
  return new Date(date.getTime() - 3 * HOUR).toISOString().slice(0, 10)
}

function dayDiff(fromKey: string, toKey: string): number {
  return Math.round((Date.parse(`${toKey}T12:00:00Z`) - Date.parse(`${fromKey}T12:00:00Z`)) / DAY)
}

/** "vence hoje" só aparece quando o vencimento existe de verdade no banco; sem ele mostra só há quanto tempo foi gerado. */
export function boletoBadge(input: { createdAt: Date; expiry: Date | null }, now: Date): BoletoBadge {
  if (input.expiry) {
    const days = dayDiff(brtDayKey(now), brtDayKey(input.expiry))
    if (days < 0) return { label: 'vencido', tone: 'late' }
    if (days === 0) return { label: 'vence hoje', tone: 'late' }
    if (days === 1) return { label: 'vence amanhã', tone: 'warn' }
    return { label: `vence dia ${brDay(brtDayKey(input.expiry))}`, tone: 'ok' }
  }
  const ago = now.getTime() - input.createdAt.getTime()
  return { label: `gerado ${formatAgo(ago)}`, tone: ago < DAY ? 'warn' : 'late' }
}

// ───────────────────────── Linha do tempo ─────────────────────────

export type TimelineEvent =
  | { kind: 'lead_new'; at: Date; leadId: number; name: string | null; phone: string | null; channel: string | null; fromAd: boolean }
  | { kind: 'purchase'; at: Date; leadId: number; name: string | null; phone: string | null; productName: string | null }
  | { kind: 'message_sent'; at: Date; leadId: number; name: string | null; phone: string | null; leadEvent: string | null }

export type TimelineIcon = 'lead' | 'purchase' | 'message'

export interface TimelineRow {
  key: string
  icon: TimelineIcon
  title: string
  detail: string
  time: string
}

export const TIMELINE_LIMIT = 6

/** Anúncio vem do mesmo classificador do Inbox e do Dashboard (`normalizeOrigin`), nunca de uma regra nova. */
export function isAdOrigin(row: { trackingSource: string | null; utmMedium: string | null; platform: string | null; eventType: string | null; channel: string | null }): boolean {
  return normalizeOrigin(row.trackingSource, row.utmMedium, row.platform, row.eventType, row.channel).category === 'anuncio'
}

const MESSAGE_TITLES: Record<string, string> = {
  boleto: 'Mensagem de boleto enviada',
  pix: 'Mensagem de Pix enviada',
  carrinho_abandonado: 'Mensagem de carrinho enviada',
  cartao_recusado: 'Mensagem de cartão enviada',
}

export function formatEventTime(at: Date, now: Date): string {
  const sameDay = brtDayKey(at) === brtDayKey(now)
  const time = new Intl.DateTimeFormat('pt-BR', { timeZone: BRT, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)
  return sameDay ? time : `${brDay(brtDayKey(at))} ${time}`
}

export function describeEvent(event: TimelineEvent, now: Date): TimelineRow {
  const who = displayName(event.name, event.phone)
  const time = formatEventTime(event.at, now)
  const key = `${event.kind}-${event.leadId}-${event.at.getTime()}`
  if (event.kind === 'lead_new') {
    return {
      key,
      icon: 'lead',
      title: event.fromAd ? 'Lead novo do anúncio' : 'Lead novo',
      detail: `${who} chamou ${channelPhrase(event.channel)}`,
      time,
    }
  }
  if (event.kind === 'purchase') {
    return { key, icon: 'purchase', title: 'Compra aprovada', detail: event.productName ? `${who} · ${event.productName}` : who, time }
  }
  return {
    key,
    icon: 'message',
    title: MESSAGE_TITLES[(event.leadEvent ?? '').toLowerCase()] ?? 'Mensagem de venda enviada',
    detail: `Para ${who}`,
    time,
  }
}

/** Mistura as listas de eventos, ordena do mais novo para o mais antigo e corta no limite da tela. */
export function buildTimeline(events: TimelineEvent[], now: Date, limit = TIMELINE_LIMIT): TimelineRow[] {
  return [...events]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, limit)
    .map(event => describeEvent(event, now))
}
