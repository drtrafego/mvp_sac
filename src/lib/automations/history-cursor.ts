import { z } from 'zod'
import {
  HISTORY_CURSOR_MAX_LENGTH,
  type HistoryPeriodo,
  type HistorySituacao,
} from './history-types'

export const CURSOR_RAW_REGEX = /^[A-Za-z0-9_-]{1,512}$/
export const CREATED_KEY_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/
export const FILTER_KEY_REGEX = /^\d{1,10}\|[a-z]{4,10}\|[0-9a-z]{2,5}$/

const HistoryCursorPayloadSchema = z
  .object({
    c: z.string().regex(CREATED_KEY_REGEX),
    i: z.number().int().positive().max(2147483647),
    f: z.string().regex(FILTER_KEY_REGEX),
    r: z.string().datetime(),
  })
  .strict()

export type HistoryCursorPayload = z.infer<typeof HistoryCursorPayloadSchema>

function isValidCalendarPrefix(createdKey: string): boolean {
  const year = Number(createdKey.slice(0, 4))
  const month = Number(createdKey.slice(5, 7))
  const day = Number(createdKey.slice(8, 10))
  const hour = Number(createdKey.slice(11, 13))
  const minute = Number(createdKey.slice(14, 16))
  const second = Number(createdKey.slice(17, 19))

  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  if (hour > 23 || minute > 59 || second > 59) return false

  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return (
    !Number.isNaN(check.getTime()) &&
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  )
}

export function buildFilterKey(
  ruleId: number,
  situacao: HistorySituacao,
  periodo: HistoryPeriodo,
): string {
  return `${ruleId}|${situacao}|${periodo}`
}

export function encodeHistoryCursor(payload: HistoryCursorPayload): string {
  const validated = HistoryCursorPayloadSchema.parse(payload)
  return Buffer.from(JSON.stringify(validated), 'utf8').toString('base64url')
}

/**
 * Decodifica e valida um cursor opaco de paginação.
 * Nunca lança exceção: devolve null para qualquer valor malformado ou fora do contrato.
 */
export function decodeHistoryCursor(raw: string): HistoryCursorPayload | null {
  if (typeof raw !== 'string') return null
  if (raw.length < 1 || raw.length > HISTORY_CURSOR_MAX_LENGTH) return null
  if (!CURSOR_RAW_REGEX.test(raw)) return null

  try {
    const bytes = Buffer.from(raw, 'base64url')
    // Garante representação canônica: qualquer caractere adulterado (inclusive bits de sobra) é recusado.
    if (bytes.toString('base64url') !== raw) return null

    const parsed: unknown = JSON.parse(bytes.toString('utf8'))
    const validated = HistoryCursorPayloadSchema.safeParse(parsed)
    if (!validated.success) return null
    if (!isValidCalendarPrefix(validated.data.c)) return null

    const refDate = new Date(validated.data.r)
    if (Number.isNaN(refDate.getTime())) return null
    // Faixa plausível (sem relógio: módulo puro): impede ano absurdo que o Postgres recusaria com 500.
    if (refDate.getTime() < Date.UTC(2020, 0, 1) || refDate.getTime() >= Date.UTC(2100, 0, 1)) {
      return null
    }

    return validated.data
  } catch {
    return null
  }
}
