export const dynamic = 'force-dynamic'

import Link from 'next/link'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { PageHeader } from '@/components/ui/page-header'
import { db } from '@/lib/db'
import { requireCompany } from '@/lib/auth'
import { loadMonthCalendar, resolveCalendarMonth, shiftMonth } from '@/lib/dashboard/crm-analytics'
import { cn } from '@/lib/utils'

/**
 * Calendário de retornos (CRM antigo: kanban/calendar). Mostra, em cada dia do mês, os
 * retornos agendados (follow_up_date) dos leads em andamento e quantos leads entraram.
 * Lead ganho ou perdido não aparece. Horários em Brasília.
 */
interface PageProps {
  searchParams: Promise<{ mes?: string }>
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb']

export default async function CalendarioPage({ searchParams }: PageProps) {
  const company = await requireCompany()
  const params = await searchParams
  const month = resolveCalendarMonth(params.mes)
  const calendar = await loadMonthCalendar(db, company.id, month)
  const [year, monthNumber] = month.split('-').map(Number)
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date())
  const todayMonth = resolveCalendarMonth(null)

  return (
    <div className="page-stack">
      <PageHeader
        icon={<CalendarDays size={20} aria-hidden="true" />}
        title="Calendário"
        description="Retornos agendados e leads que entraram, dia a dia."
        actions={
          <nav aria-label="Mês" className="flex items-center gap-2">
            <Link href={`/calendario?mes=${shiftMonth(month, -1)}`} aria-label="Mês anterior" className="focus-ring inline-flex h-10 w-10 items-center justify-center rounded-xl border border-line-default text-fg"><ChevronLeft size={16} aria-hidden="true" /></Link>
            <Link href={`/calendario?mes=${todayMonth}`} className="focus-ring inline-flex h-10 items-center rounded-xl border border-line-default px-4 text-sm font-semibold text-fg">Hoje</Link>
            <Link href={`/calendario?mes=${shiftMonth(month, 1)}`} aria-label="Próximo mês" className="focus-ring inline-flex h-10 w-10 items-center justify-center rounded-xl border border-line-default text-fg"><ChevronRight size={16} aria-hidden="true" /></Link>
          </nav>
        }
      />
      <h2 className="text-h2 capitalize text-fg">{MONTHS[monthNumber - 1]} de {year} <span className="text-body font-normal text-fg-muted">({calendar.totalFollowUps} retorno(s))</span></h2>
      <div className="overflow-x-auto">
        <div className="grid min-w-[44rem] grid-cols-7 gap-px rounded-xl bg-line-subtle" role="grid" aria-label={`Calendário de ${MONTHS[monthNumber - 1]} de ${year}`}>
          <div role="row" className="col-span-7 grid grid-cols-7 gap-px">
            {WEEKDAYS.map(day => <div key={day} role="columnheader" className="bg-surface-inset p-2 text-center text-micro uppercase text-fg-subtle">{day}</div>)}
          </div>
          {calendar.weeks.map(week => (
            <div key={week[0].day} role="row" className="col-span-7 grid grid-cols-7 gap-px">
              {week.map(day => (
                <div key={day.day} role="gridcell" className={cn('min-h-[6.5rem] space-y-1 bg-surface-panel p-2', !day.inMonth && 'opacity-50')} data-day={day.day}>
                  <div className="flex items-center justify-between">
                    <span className={cn('num text-micro', day.day === today ? 'rounded-full bg-brand-solid px-2 py-0.5 font-semibold text-white' : 'text-fg-muted')}>{Number(day.day.slice(8, 10))}</span>
                    {day.createdCount > 0 ? <span className="text-micro text-fg-subtle" title="Leads que entraram neste dia">{day.createdCount}L</span> : null}
                  </div>
                  {day.followUps.slice(0, 4).map(item => (
                    <Link key={item.id} href={`/inbox/${item.id}`} className={cn('focus-ring block truncate rounded px-1.5 py-0.5 text-micro', item.overdue ? 'bg-st-negativo/15 text-st-negativo' : 'bg-st-atencao/15 text-fg')} title={item.name}>
                      {item.timeLabel ? `${item.timeLabel} ` : ''}{item.name}
                    </Link>
                  ))}
                  {day.followUps.length > 4 ? <span className="text-micro text-fg-subtle">+{day.followUps.length - 4} mais</span> : null}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
