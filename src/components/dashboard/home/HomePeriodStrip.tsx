'use client'

import Link from 'next/link'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { CalendarDays } from 'lucide-react'
import { cn } from '@/lib/utils'
import { HOME_PERIOD_OPTIONS, customRangeLabel, periodHref, type HomePeriod } from '@/lib/dashboard/home-view'

const CHIP = 'focus-ring inline-flex h-11 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-xl px-4 text-sm font-semibold transition-colors'
const CHIP_ON = 'bg-surface-panel text-fg shadow-sm'
const CHIP_OFF = 'text-fg-muted hover:bg-surface-panel/60 hover:text-fg'

/**
 * Faixa de período do Início: Hoje, Ontem, 7 dias, 30 dias, Este mês, Todo o período e Escolher datas.
 * No celular a faixa desliza para o lado com um dedo e o item ativo já abre à vista. Os períodos são links comuns
 * (o período vai na URL); só "Escolher datas" abre os dois campos de data (calendário do próprio aparelho, alvo de 44 px).
 */
export function HomePeriodStrip({ period }: { period: HomePeriod }) {
  const router = useRouter()
  const trackRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [from, setFrom] = useState(period.from)
  const [to, setTo] = useState(period.to)

  useEffect(() => {
    const track = trackRef.current
    const active = track?.querySelector<HTMLElement>('[aria-current="true"]')
    if (!track || !active) return
    track.scrollLeft = Math.max(0, active.offsetLeft - (track.clientWidth - active.offsetWidth) / 2)
  }, [period.key])

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!from || !to) return
    const [start, end] = from <= to ? [from, to] : [to, from]
    setOpen(false)
    router.push(`/?from=${start}&to=${end}`)
  }

  const customActive = period.key === 'custom'

  return (
    <div className="flex flex-col gap-2">
      <nav aria-label="Período" className="rounded-2xl bg-surface-inset p-1">
        <div ref={trackRef} className="relative flex gap-1 overflow-x-auto overscroll-x-contain snap-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {HOME_PERIOD_OPTIONS.map(option => {
            const active = period.key === option.key
            return (
              <Link
                key={option.key}
                href={periodHref(option.key)}
                aria-current={active ? 'true' : undefined}
                className={cn(CHIP, 'snap-start', active ? CHIP_ON : CHIP_OFF)}
              >
                {option.label}
              </Link>
            )
          })}
          <button
            type="button"
            aria-expanded={open}
            aria-current={customActive ? 'true' : undefined}
            onClick={() => { setFrom(period.from); setTo(period.to); setOpen(value => !value) }}
            className={cn(CHIP, 'snap-start cursor-pointer', customActive ? CHIP_ON : CHIP_OFF)}
          >
            <CalendarDays size={16} aria-hidden="true" />
            {customRangeLabel(period)}
          </button>
        </div>
      </nav>

      {open && (
        <form onSubmit={apply} className="flex flex-wrap items-end gap-2 rounded-2xl border border-line-subtle bg-surface-panel p-3">
          <label className="flex min-w-[9rem] flex-1 flex-col gap-1 text-micro font-semibold text-fg-muted">
            De
            <input
              type="date"
              required
              value={from}
              onChange={event => setFrom(event.target.value)}
              className="native-field focus-ring h-11 w-full rounded-xl border border-line-default bg-surface-base px-3 text-sm text-fg"
            />
          </label>
          <label className="flex min-w-[9rem] flex-1 flex-col gap-1 text-micro font-semibold text-fg-muted">
            Até
            <input
              type="date"
              required
              value={to}
              onChange={event => setTo(event.target.value)}
              className="native-field focus-ring h-11 w-full rounded-xl border border-line-default bg-surface-base px-3 text-sm text-fg"
            />
          </label>
          <button type="submit" className="focus-ring h-11 w-full cursor-pointer rounded-xl bg-brand-solid px-5 text-sm font-semibold text-on-accent sm:w-auto">
            Aplicar
          </button>
        </form>
      )}
    </div>
  )
}
