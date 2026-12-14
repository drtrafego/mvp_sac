'use client'

import type { ReactNode } from 'react'
import { Tabs } from '@base-ui/react/tabs'
import { Clock, Loader2, RefreshCw } from 'lucide-react'
import { CreativeMediaPreview, useLeadOrigin } from '@/components/inbox/LeadOrigin'
import { Button } from '@/components/ui/button'
import { DialogClose } from '@/components/ui/dialog'
import type { LeadFormAnswer, LeadOriginDetails, LeadOriginSummary, LeadTimelineKind } from '@/lib/lead-origin-details'
import { cn } from '@/lib/utils'

const TABS = [
  ['detalhes', 'Detalhes'],
  ['formulario', 'Formulário'],
  ['historico', 'Histórico'],
] as const

export type LeadDialogTab = (typeof TABS)[number][0]
type OriginState = ReturnType<typeof useLeadOrigin>

export function LeadDialogTabBar({ hasFormAnswers }: { hasFormAnswers: boolean }) {
  return (
    <Tabs.List aria-label="Seções do lead" className="flex min-w-0 shrink-0 overflow-x-auto border-b border-line-subtle bg-surface-panel px-2 sm:px-4">
      {TABS.filter(([tab]) => tab !== 'formulario' || hasFormAnswers).map(([tab, label]) => (
        <Tabs.Tab
          key={tab}
          value={tab}
          data-testid={`lead-dialog-tab-${tab}`}
          className="min-h-11 shrink-0 cursor-pointer whitespace-nowrap border-b-2 border-transparent px-3 text-sm font-medium text-fg-subtle transition-colors hover:text-fg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-solid data-active:border-brand-solid data-active:text-brand-ink sm:px-4"
        >
          {label}
        </Tabs.Tab>
      ))}
    </Tabs.List>
  )
}

export function formAnswersFromOrigin(details: LeadOriginDetails | null): LeadFormAnswer[] {
  const submissions = details?.timeline.filter(item => item.kind === 'formulario') ?? []
  submissions.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))

  const answers = new Map<string, LeadFormAnswer>()
  for (const item of submissions) {
    for (const answer of item.answers ?? []) {
      const key = JSON.stringify([answer.label, answer.value])
      if (!answers.has(key)) answers.set(key, answer)
    }
  }
  return [...answers.values()]
}

export function LeadFormularioPanel({ answers }: { answers: LeadFormAnswer[] }) {
  if (!answers.length) {
    return <p className="py-6 text-center text-sm text-fg-subtle">Nenhuma resposta de formulário registrada.</p>
  }

  return (
    <dl className="space-y-3">
      {answers.map(answer => (
        <div key={JSON.stringify([answer.label, answer.value])} className="rounded-lg border border-line-subtle bg-surface-inset p-3">
          <dt className="mb-1 break-words text-xs font-semibold text-fg-subtle">{answer.label}</dt>
          <dd className="whitespace-pre-wrap break-words text-sm text-fg">{answer.value}</dd>
        </div>
      ))}
    </dl>
  )
}

function LeadOriginStatus({ state, loadingLabel }: { state: OriginState; loadingLabel: string }) {
  if (state.loading) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-fg-subtle">
        <Loader2 size={13} className="animate-spin" aria-hidden="true" /> {loadingLabel}
      </p>
    )
  }

  if (state.error) {
    return (
      <div role="alert" className="space-y-1 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-fg">
        <p>{state.error}</p>
        <button type="button" onClick={state.retry} className="inline-flex cursor-pointer items-center gap-1 text-brand-ink underline">
          <RefreshCw size={12} aria-hidden="true" /> Tentar de novo
        </button>
      </div>
    )
  }

  return null
}

const ORIGIN_ROW_LABELS: Record<string, string> = {
  landing: 'Página de entrada',
  leadgen: 'Envio do formulário (ID)',
  referrer: 'Página de origem',
}

function LeadOriginSummaryBlock({ origin, tracking = false }: { origin: LeadOriginSummary; tracking?: boolean }) {
  const rows = tracking ? origin.rows.filter(row => row.key !== 'created' && row.key !== 'first_human') : origin.rows

  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <p className="break-words font-semibold text-fg">{origin.title}</p>
        {origin.paid && (
          <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300">Pago</span>
        )}
      </div>
      {origin.creativeMedia && (
        <div className="max-w-xs">
          <CreativeMediaPreview media={origin.creativeMedia} />
        </div>
      )}
      {rows.length > 0 && (
        <dl className={cn('grid min-w-0 gap-2', tracking && 'sm:grid-cols-2')}>
          {rows.map(row => (
            <div key={row.key} data-row={row.key} className="min-w-0">
              <dt className="text-xs font-semibold text-fg-subtle">{ORIGIN_ROW_LABELS[row.key] ?? row.label}</dt>
              <dd className="break-words text-fg">
                {row.href
                  ? <a href={row.href} target="_blank" rel="noopener noreferrer nofollow" className="break-all text-brand-ink underline">{row.value}</a>
                  : row.value}
                {row.hint && <span className="block text-xs text-fg-subtle">{row.hint}</span>}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {origin.notes.map(note => <p key={note} className="break-words text-xs text-fg-subtle">{note}</p>)}
    </div>
  )
}

export function LeadDialogOrigin({ state, children }: { state: OriginState; children?: ReactNode }) {
  return (
    <section aria-label="Rastreio" data-testid="lead-tracking" className="space-y-3 rounded-lg border border-line-subtle bg-surface-inset p-4">
      <h4 className="text-xs font-bold uppercase tracking-wider text-fg-subtle">Rastreio</h4>
      {children}
      <LeadOriginStatus state={state} loadingLabel={state.details ? 'Atualizando rastreio...' : 'Carregando rastreio...'} />
      {state.details && <LeadOriginSummaryBlock origin={state.details.origin} tracking />}
    </section>
  )
}

const EVENT_DOTS: Record<LeadTimelineKind, string> = {
  entrada: 'bg-brand-solid',
  anuncio: 'bg-amber-500',
  formulario: 'bg-amber-500',
  mensagem: 'bg-sky-500',
  etapa: 'bg-violet-500',
  tag: 'bg-fg-faint',
  bot: 'bg-rose-500',
  atendimento: 'bg-emerald-500',
  conversao: 'bg-emerald-600',
  integracao: 'bg-fg-faint',
  outro: 'bg-fg-faint',
}

const timelineDate = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  day: '2-digit',
  month: 'long',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

function TimelineDate({ at }: { at?: string }) {
  if (!at || Number.isNaN(Date.parse(at))) return null
  return (
    <time dateTime={at} className="flex items-center gap-1 text-xs text-fg-subtle">
      <Clock size={12} aria-hidden="true" /> {timelineDate.format(new Date(at))}
    </time>
  )
}

const timelineItem = 'relative space-y-1 pb-5 pl-5 last:pb-0'
const timelineDot = 'absolute top-0.5 -left-2 h-3.5 w-3.5 rounded-full border-2 border-surface-panel'

export function LeadHistoricoTimeline({ state }: { state: OriginState }) {
  const { details } = state
  const createdAt = details?.timeline.find(item => item.key === 'lead-created')?.at

  return (
    <div className="space-y-3">
      <LeadOriginStatus state={state} loadingLabel={details ? 'Atualizando histórico...' : 'Carregando histórico...'} />
      {details && (
        <>
          <ol data-testid="lead-dialog-timeline" className="ml-2 border-l-2 border-line-subtle">
            <li className={timelineItem} data-kind="origem">
              <span className={cn(timelineDot, 'bg-pink-500')} aria-hidden="true" />
              <TimelineDate at={createdAt} />
              <p className="text-sm font-semibold text-pink-700 dark:text-pink-300">Origem do lead</p>
              <div className="rounded-lg border border-line-subtle bg-surface-inset p-3">
                <LeadOriginSummaryBlock origin={details.origin} />
              </div>
            </li>
            {details.timeline.map(item => (
              <li key={item.key} className={timelineItem} data-kind={item.kind}>
                <span className={cn(timelineDot, EVENT_DOTS[item.kind] ?? 'bg-fg-faint')} aria-hidden="true" />
                <TimelineDate at={item.at} />
                <p className="break-words text-sm font-semibold text-fg">{item.title}</p>
                {item.detail && <p className="whitespace-pre-wrap break-words text-sm text-fg-subtle">{item.detail}</p>}
              </li>
            ))}
          </ol>
          {details.timelineTruncated && <p className="text-xs text-fg-subtle">Mostrando os eventos mais recentes.</p>}
          {!details.timeline.length && <p className="text-sm text-fg-subtle">Nenhum evento registrado para este lead.</p>}
        </>
      )}
    </div>
  )
}

export function LeadDialogSections({
  leadId,
  initialTab = 'detalhes',
  children,
}: {
  leadId: number
  initialTab?: LeadDialogTab
  children: (state: OriginState) => ReactNode
}) {
  const state = useLeadOrigin(leadId)
  const answers = formAnswersFromOrigin(state.details)
  const scrollClass = 'min-h-0 overflow-y-auto overscroll-contain p-4 scroll-thin sm:p-6'
  const flexPanelClass = 'flex min-h-0 flex-1 flex-col [&[hidden]]:hidden'

  return (
    <Tabs.Root defaultValue={initialTab} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <LeadDialogTabBar hasFormAnswers={answers.length > 0} />
      <Tabs.Panel value="detalhes" keepMounted className={flexPanelClass}>
        {children(state)}
      </Tabs.Panel>
      {answers.length > 0 && (
        <Tabs.Panel value="formulario" keepMounted className={scrollClass}>
          <LeadFormularioPanel answers={answers} />
        </Tabs.Panel>
      )}
      <Tabs.Panel value="historico" keepMounted className={flexPanelClass}>
        <div className={cn(scrollClass, 'flex-1')}>
          <LeadHistoricoTimeline state={state} />
        </div>
        <div className="flex shrink-0 justify-end border-t border-line-subtle bg-surface-panel px-4 py-3 sm:px-6">
          <DialogClose render={<Button variant="outline" />}>Fechar</DialogClose>
        </div>
      </Tabs.Panel>
    </Tabs.Root>
  )
}
