const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const LOCAL_DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/
const ISO_DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})$/
const SAO_PAULO_TZ = 'America/Sao_Paulo'

export function isFollowUpDateOnly(value: unknown): value is string {
  return typeof value === 'string' && DAY_PATTERN.test(value)
}

const dayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: SAO_PAULO_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
})

const dateTimePartsFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: SAO_PAULO_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

const shortDayMonthFormatter = new Intl.DateTimeFormat('pt-BR', {
  timeZone: SAO_PAULO_TZ,
  day: '2-digit',
  month: 'short',
})

export interface ParsedFollowUpDateTime {
  date: Date | null
  iso: string | null
  hasTime: boolean
}

function assertValidCalendar(year: number, month: number, day: number): void {
  const check = new Date(Date.UTC(year, month - 1, day))
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() + 1 !== month
    || check.getUTCDate() !== day
  ) {
    throw new Error('Data de retorno inválida')
  }
}

function assertValidClock(hour: number, minute: number, second: number): void {
  if (
    !Number.isInteger(hour) || hour < 0 || hour > 23
    || !Number.isInteger(minute) || minute < 0 || minute > 59
    || !Number.isInteger(second) || second < 0 || second > 59
  ) {
    throw new Error('Horário de retorno inválido')
  }
}

function saoPauloLocalToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): Date {
  const pad = (n: number) => String(n).padStart(2, '0')
  const targetUtcMs = Date.UTC(year, month - 1, day, hour, minute, second)
  let candidate = new Date(
    `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}-03:00`,
  )
  if (!Number.isFinite(candidate.getTime())) throw new Error('Data de retorno inválida')

  // Ajusta se houver diferença de fuso (ex.: datas históricas com horário de verão).
  const readLocalUtcMs = (date: Date) => {
    const parts = dateTimePartsFormatter.formatToParts(date)
    const num = (type: string) => Number(parts.find(p => p.type === type)?.value)
    return Date.UTC(num('year'), num('month') - 1, num('day'), num('hour'), num('minute'), num('second'))
  }
  const diff = targetUtcMs - readLocalUtcMs(candidate)
  if (diff !== 0) {
    candidate = new Date(candidate.getTime() + diff)
  }
  if (!Number.isFinite(candidate.getTime())) throw new Error('Data de retorno inválida')
  return candidate
}

/** Existing Pipeline date-only convention: noon at UTC-03, never UTC midnight. */
export function followupDayToIso(value: string | null | undefined): string | null {
  if (!value) return null
  if (!DAY_PATTERN.test(value)) throw new Error('Data de retorno inválida')
  const date = new Date(`${value}T12:00:00-03:00`)
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error('Data de retorno inválida')
  }
  return date.toISOString()
}

export function followupDayKey(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (typeof value === 'string' && DAY_PATTERN.test(value)) {
    followupDayToIso(value)
    return value
  }
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) throw new Error('Data de retorno inválida')
  const parts = dayFormatter.formatToParts(date)
  const part = (type: string) => parts.find(p => p.type === type)?.value
  return `${part('year')}-${part('month')}-${part('day')}`
}

export function followupTimeKey(value: Date | string | null | undefined, hasTime?: boolean | null): string {
  if (!value || !hasTime) return ''
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  const parts = dateTimePartsFormatter.formatToParts(date)
  const part = (type: string) => parts.find(p => p.type === type)?.value ?? '00'
  return `${part('hour')}:${part('minute')}`
}

export function isSaoPauloNoon(date: Date): boolean {
  if (date.getUTCMilliseconds() !== 0) return false
  const parts = dateTimePartsFormatter.formatToParts(date)
  const part = (type: string) => parts.find(p => p.type === type)?.value
  return part('hour') === '12' && part('minute') === '00' && part('second') === '00'
}

/** Indefinido indica que vale o booleano gravado ou, na ausência dele, a convenção do meio-dia. */
export function followUpHasTimeOverride(
  date: Date | null,
  dateOnly: boolean,
  explicit?: boolean | null,
): boolean | undefined {
  return explicit ?? (!date || dateOnly ? false : undefined)
}

/**
 * Normaliza datas de retorno e identifica a presença de hora no formulário:
 * - "YYYY-MM-DD": meio-dia em America/Sao_Paulo (15:00Z) e hasTime = false.
 * - "YYYY-MM-DDTHH:mm" (opcional ":ss"): hora local em America/Sao_Paulo convertida para UTC e hasTime = true.
 * - ISO completa com Z ou offset: preserva o instante; se hasTime for omitido, infere true.
 * - null / vazio: { date: null, iso: null, hasTime: false }.
 */
export function parseFollowUpDateTime(
  value: unknown,
  hasTime?: boolean,
): ParsedFollowUpDateTime {
  if (value === null || value === undefined || value === '') {
    return { date: null, iso: null, hasTime: false }
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error('Data de retorno inválida')
    return { date: value, iso: value.toISOString(), hasTime: hasTime ?? true }
  }
  if (typeof value !== 'string') throw new Error('Data de retorno inválida')
  const trimmed = value.trim()
  if (!trimmed) return { date: null, iso: null, hasTime: false }

  if (DAY_PATTERN.test(trimmed)) {
    const iso = followupDayToIso(trimmed)!
    return { date: new Date(iso), iso, hasTime: false }
  }

  const localMatch = trimmed.match(LOCAL_DATETIME_PATTERN)
  if (localMatch) {
    const [, y, m, d, hh, mm, ss = '00'] = localMatch
    assertValidCalendar(Number(y), Number(m), Number(d))
    assertValidClock(Number(hh), Number(mm), Number(ss))
    const date = saoPauloLocalToUtc(Number(y), Number(m), Number(d), Number(hh), Number(mm), Number(ss))
    return { date, iso: date.toISOString(), hasTime: hasTime ?? true }
  }

  const isoMatch = trimmed.match(ISO_DATETIME_PATTERN)
  if (isoMatch) {
    const [, y, m, d, hh, mm, ss = '00'] = isoMatch
    assertValidCalendar(Number(y), Number(m), Number(d))
    assertValidClock(Number(hh), Number(mm), Number(ss))
    const date = new Date(trimmed)
    if (!Number.isFinite(date.getTime())) throw new Error('Data de retorno inválida')
    return { date, iso: date.toISOString(), hasTime: hasTime ?? true }
  }

  throw new Error('Data de retorno inválida')
}

export function formatFollowUpLocal(
  iso: Date | string | null | undefined,
  hasTime?: boolean | null,
  now: Date | string = new Date(),
): string {
  if (!iso) return ''
  const date = iso instanceof Date ? iso : new Date(iso)
  if (!Number.isFinite(date.getTime())) return ''

  const dayKey = followupDayKey(date)
  const todayKey = followupDayKey(now)
  let dateLabel: string
  if (dayKey && todayKey && dayKey === todayKey) {
    dateLabel = 'Hoje'
  } else {
    const parts = shortDayMonthFormatter.formatToParts(date)
    const day = parts.find(p => p.type === 'day')?.value ?? ''
    const month = (parts.find(p => p.type === 'month')?.value ?? '').replace(/\.$/, '').toLowerCase()
    dateLabel = `${day} ${month}`.trim()
  }

  if (hasTime) {
    const time = followupTimeKey(date, true)
    return time ? `${dateLabel} ${time}` : dateLabel
  }
  return dateLabel
}

export function isFollowUpOverdue(
  followUpDate: Date | string | null | undefined,
  followUpHasTime?: boolean | null,
  now: Date = new Date(),
): boolean {
  if (!followUpDate) return false
  const date = followUpDate instanceof Date ? followUpDate : new Date(followUpDate)
  if (!Number.isFinite(date.getTime())) return false
  if (followUpHasTime) return date.getTime() < now.getTime()
  const returnDay = followupDayKey(date)
  const today = followupDayKey(now)
  return Boolean(returnDay && today && returnDay < today)
}

export function isFollowUpToday(
  followUpDate: Date | string | null | undefined,
  followUpHasTime?: boolean | null,
  now: Date = new Date(),
): boolean {
  if (!followUpDate) return false
  const date = followUpDate instanceof Date ? followUpDate : new Date(followUpDate)
  if (!Number.isFinite(date.getTime())) return false
  const returnDay = followupDayKey(date)
  const today = followupDayKey(now)
  if (!returnDay || !today || returnDay !== today) return false
  if (followUpHasTime) return date.getTime() >= now.getTime()
  return true
}
