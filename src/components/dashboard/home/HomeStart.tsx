import Link from 'next/link'
import { ArrowRight, CheckCircle2, DollarSign, Receipt, Send, UserPlus, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { HomePeriodStrip } from './HomePeriodStrip'
import type { AtendimentoHomeData, BoletoItem, HomeStartData, VendasHomeData, WaitingPerson } from '@/lib/dashboard/home-data'
import {
  TONE_DOT_CLASS,
  TONE_PILL_CLASS,
  atendimentoHeadline,
  bigNumberClass,
  boletoBadge,
  boletosHref,
  buildTimeline,
  detailsHref,
  displayName,
  formatMoney,
  formatWait,
  initials,
  leadsHref,
  longDate,
  messageSnippet,
  moneyParts,
  periodWords,
  vendasHeadline,
  waitTone,
  type HomePeriod,
  type TimelineIcon,
  type TimelineRow,
  type Tone,
} from '@/lib/dashboard/home-view'

// Início novo. Componente de servidor, sem consulta própria: recebe os dados já lidos (home-data.ts) e um relógio fixo.
// Só tokens do tema (claro e escuro), alvos de toque de 44 px (h-11) e coluna única no celular.

const SECTION_TITLE = 'text-base font-bold text-fg sm:text-lg'
const LINK = 'focus-ring inline-flex h-11 shrink-0 items-center gap-1 text-sm font-semibold text-brand-ink hover:underline'
const ROW = 'flex items-center gap-3 rounded-2xl border border-line-subtle bg-surface-panel p-3'
const AVATAR = 'flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--studio-accent)] text-sm font-bold text-[var(--studio-accent-ink)]'

export function HomeStart({ view }: { view: HomeStartData }) {
  const { period, now } = view
  const words = periodWords(period)
  const headline = view.layout === 'atendimento'
    ? atendimentoHeadline(now, view.data.waitingTotal)
    : vendasHeadline(view.data.boletosTotal)

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 sm:gap-6" data-home-layout={view.layout}>
      <header className="flex flex-col gap-1">
        <p className="text-micro font-semibold text-fg-subtle">{longDate(now)}</p>
        <h1 className="text-[1.625rem] font-semibold leading-tight tracking-tight text-fg sm:text-4xl">{headline}</h1>
      </header>

      <HomePeriodStrip period={period} />

      {view.layout === 'atendimento'
        ? <AtendimentoBody data={view.data} period={period} now={now} periodShort={words.short} timelineTitle={words.timelineTitle} />
        : <VendasBody data={view.data} period={period} now={now} periodShort={words.short} timelineTitle={words.timelineTitle} />}

      <Link
        href={detailsHref(period)}
        className="focus-ring flex h-11 items-center justify-center gap-2 rounded-2xl border border-line-default bg-surface-panel text-sm font-semibold text-fg hover:bg-surface-raised"
      >
        Ver números completos
        <ArrowRight size={16} aria-hidden="true" />
      </Link>
    </div>
  )
}

// ───────────────────────── Atendimento ─────────────────────────

function AtendimentoBody({ data, period, now, periodShort, timelineTitle }: {
  data: AtendimentoHomeData; period: HomePeriod; now: Date; periodShort: string; timelineTitle: string
}) {
  const third = data.hasAgenda
    ? { value: String(data.appointments), label: `${data.appointments === 1 ? 'consulta' : 'consultas'} ${periodShort}`, empty: 'nenhuma na agenda' }
    : { value: String(data.contacted), label: `${data.contacted === 1 ? 'pessoa mandou' : 'pessoas mandaram'} mensagem ${periodShort}`, empty: 'ninguém escreveu ainda' }

  return (
    <>
      <section aria-label="Resumo" className="grid grid-cols-3 gap-2 sm:gap-4">
        <StatCard hot={data.waitingTotal > 0} value={String(data.waitingTotal)} label="esperando resposta" emptyHint="tudo respondido" />
        <StatCard value={String(data.newLeads)} label={`${data.newLeads === 1 ? 'lead novo' : 'leads novos'} ${periodShort}`} emptyHint="ninguém chamou ainda" />
        <StatCard value={third.value} label={third.label} emptyHint={third.empty} />
      </section>

      <div className="grid gap-5 sm:gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-start">
        <section aria-labelledby="home-waiting" className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <h2 id="home-waiting" className={SECTION_TITLE}>Precisa de você agora</h2>
            {data.waitingTotal > 0 && <Link href="/inbox" className={LINK}>Ver todas ({data.waitingTotal})</Link>}
          </div>
          {data.waiting.length > 0
            ? <ul className="flex flex-col gap-2">{data.waiting.map(person => <WaitingRow key={person.leadId} person={person} now={now} />)}</ul>
            : <EmptyPanel
                icon={CheckCircle2}
                title="Tudo respondido por enquanto."
                text="Quando alguém mandar mensagem e ficar esperando, essa pessoa aparece aqui, com o tempo de espera."
                action={{ href: '/inbox', label: 'Abrir conversas' }}
              />}
        </section>

        <Timeline
          title={timelineTitle}
          rows={buildTimeline(data.timeline, now)}
          period={period}
          emptyText="Assim que um lead chamar ou uma compra entrar, aparece aqui."
          periodShort={periodShort}
        />
      </div>
    </>
  )
}

function WaitingRow({ person, now }: { person: WaitingPerson; now: Date }) {
  const waitedMs = now.getTime() - person.waitingSince.getTime()
  const tone = waitTone(waitedMs)
  const name = displayName(person.name, person.phone)
  return (
    <li className={ROW}>
      <span className={AVATAR} aria-hidden="true">{initials(person.name)}</span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-fg">{name}</p>
        <p className="line-clamp-2 text-micro text-fg-muted">{messageSnippet(person.lastMessage, person.lastMessageType)}</p>
      </div>
      <TonePill tone={tone} label={formatWait(waitedMs)} title={`Esperando resposta há ${formatWait(waitedMs)}`} />
      <Link
        href={`/inbox/${person.leadId}`}
        aria-label={`Responder ${name}`}
        className="focus-ring inline-flex h-11 shrink-0 items-center rounded-xl bg-brand-solid px-4 text-sm font-semibold text-on-accent hover:opacity-90"
      >
        Responder
      </Link>
    </li>
  )
}

// ───────────────────────── Vendas por checkout ─────────────────────────

function VendasBody({ data, period, now, periodShort, timelineTitle }: {
  data: VendasHomeData; period: HomePeriod; now: Date; periodShort: string; timelineTitle: string
}) {
  const money = moneyParts(data.recoveredCents)
  return (
    <>
      <section aria-label="Resumo" className="grid grid-cols-3 gap-2 sm:gap-4">
        <StatCard hot={data.boletosTotal > 0} value={String(data.boletosTotal)} label={data.boletosTotal === 1 ? 'boleto esperando' : 'boletos esperando'} emptyHint="nenhum pendente" />
        <StatCard value={String(data.purchases)} label={`${data.purchases === 1 ? 'compra' : 'compras'} ${periodShort}`} emptyHint="nenhuma ainda" />
        <StatCard value={money.value} prefix={data.recoveredCents > 0 ? money.prefix : undefined} label="recuperado pelas mensagens" emptyHint="ainda sem vendas recuperadas" zero={data.recoveredCents <= 0} />
      </section>

      <div className="grid gap-5 sm:gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-start">
        <section aria-labelledby="home-boletos" className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <h2 id="home-boletos" className={SECTION_TITLE}>Boletos para acompanhar</h2>
            {data.boletosTotal > 0 && <Link href={boletosHref(now)} className={LINK}>Ver todos ({data.boletosTotal})</Link>}
          </div>
          {data.boletos.length > 0
            ? <ul className="flex flex-col gap-2">{data.boletos.map(boleto => <BoletoRow key={boleto.leadId} boleto={boleto} now={now} />)}</ul>
            : <EmptyPanel
                icon={Receipt}
                title="Nenhum boleto esperando pagamento."
                text="Quando alguém gerar um boleto e ainda não pagar, ele aparece aqui para você acompanhar."
                action={{ href: '/leads?event_type=boleto', label: 'Ver todos os boletos' }}
              />}
        </section>

        <Timeline
          title={timelineTitle}
          rows={buildTimeline(data.timeline, now)}
          period={period}
          emptyText="Quando uma compra entrar ou uma mensagem de venda sair, aparece aqui."
          periodShort={periodShort}
        />
      </div>
    </>
  )
}

function BoletoRow({ boleto, now }: { boleto: BoletoItem; now: Date }) {
  const badge = boletoBadge({ createdAt: boleto.createdAt, expiry: boleto.expiry }, now)
  const name = displayName(boleto.name, boleto.phone)
  const detail = [boleto.productName, boleto.valueCents != null && boleto.valueCents > 0 ? formatMoney(boleto.valueCents) : null].filter(Boolean).join(' · ')
  return (
    <li className={ROW}>
      <span className={AVATAR} aria-hidden="true">{initials(boleto.name)}</span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-fg">{name}</p>
        {detail && <p className="line-clamp-2 text-micro text-fg-muted">{detail}</p>}
      </div>
      <TonePill tone={badge.tone} label={badge.label} />
    </li>
  )
}

// ───────────────────────── Peças comuns ─────────────────────────

function StatCard({ value, label, hot = false, emptyHint, prefix, zero }: {
  value: string; label: string; hot?: boolean; emptyHint: string; prefix?: string; zero?: boolean
}) {
  const isZero = zero ?? value === '0'
  return (
    <div
      className={cn(
        'flex min-h-[7.5rem] min-w-0 flex-col justify-between gap-2 rounded-2xl border p-3 sm:min-h-[9rem] sm:p-5',
        hot ? 'border-transparent bg-[var(--studio-pine)] text-on-accent' : 'border-line-subtle bg-surface-panel text-fg',
      )}
    >
      {/* O tamanho vem só de bigNumberClass (em todas as telas). Se o cartão for estreito demais, o "R$" sobe para a linha de cima e o
          número quebra em vez de ser cortado. */}
      <p className={cn('flex min-w-0 flex-wrap items-baseline gap-x-1 font-semibold leading-none tracking-tight tabular-nums [overflow-wrap:anywhere]', bigNumberClass(`${prefix ? 'R$ ' : ''}${value}`))}>
        {prefix && <span className="text-[0.8125rem] font-semibold opacity-80 sm:text-sm">{prefix}</span>}
        <span className="min-w-0">{value}</span>
      </p>
      <div className="min-w-0">
        <p className={cn('text-[0.75rem] leading-snug [overflow-wrap:anywhere] sm:text-sm', hot ? 'text-[var(--studio-accent)]' : 'text-fg-muted')}>{label}</p>
        {isZero && <p className={cn('mt-0.5 text-[0.6875rem] leading-snug [overflow-wrap:anywhere] sm:text-micro', hot ? 'text-[var(--studio-accent)]' : 'text-fg-subtle')}>{emptyHint}</p>}
      </div>
    </div>
  )
}

function TonePill({ tone, label, title }: { tone: Tone; label: string; title?: string }) {
  return (
    <span title={title} className={cn('inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-bold text-fg', TONE_PILL_CLASS[tone])}>
      <span className={cn('h-2 w-2 rounded-full', TONE_DOT_CLASS[tone])} aria-hidden="true" />
      {label}
    </span>
  )
}

const TIMELINE_ICON: Record<TimelineIcon, { Icon: LucideIcon; className: string }> = {
  lead: { Icon: UserPlus, className: 'bg-st-info/15 text-st-info' },
  purchase: { Icon: DollarSign, className: 'bg-st-positivo/15 text-st-positivo' },
  message: { Icon: Send, className: 'bg-brand-glow text-brand-ink' },
}

function Timeline({ title, rows, period, emptyText, periodShort }: {
  title: string; rows: TimelineRow[]; period: HomePeriod; emptyText: string; periodShort: string
}) {
  return (
    <section aria-labelledby="home-timeline" className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <h2 id="home-timeline" className={SECTION_TITLE}>{title}</h2>
        <Link href={leadsHref(period)} className={LINK}>Ver leads</Link>
      </div>
      {rows.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {rows.map(row => {
            const { Icon, className } = TIMELINE_ICON[row.icon]
            return (
              <li key={row.key} className={ROW}>
                <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-full', className)} aria-hidden="true">
                  <Icon size={18} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-2 text-sm font-semibold text-fg">{row.title}</p>
                  <p className="line-clamp-2 text-micro text-fg-muted">{row.detail}</p>
                </div>
                <span className="shrink-0 rounded-full bg-surface-inset px-2.5 py-1 text-xs font-semibold tabular-nums text-fg-muted">{row.time}</span>
              </li>
            )
          })}
        </ul>
      ) : (
        <div className="flex flex-col items-start gap-2 rounded-2xl border border-dashed border-line-default bg-surface-panel p-4">
          <p className="text-sm font-semibold text-fg">Ainda não aconteceu nada {periodShort}.</p>
          <p className="text-micro text-fg-muted">{emptyText}</p>
          {period.key === 'today' && <Link href="/?period=7d" className={LINK}>Ver os últimos 7 dias</Link>}
        </div>
      )}
    </section>
  )
}

function EmptyPanel({ icon: Icon, title, text, action }: { icon: LucideIcon; title: string; text: string; action: { href: string; label: string } }) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-2xl border border-dashed border-line-default bg-surface-panel p-4">
      <span className="flex h-10 w-10 items-center justify-center rounded-full bg-brand-glow text-brand-ink" aria-hidden="true"><Icon size={20} /></span>
      <p className="text-sm font-semibold text-fg">{title}</p>
      <p className="text-micro text-fg-muted">{text}</p>
      <Link href={action.href} className={LINK}>{action.label}</Link>
    </div>
  )
}
