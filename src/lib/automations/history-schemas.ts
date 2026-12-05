import { z } from 'zod'
import {
  COUNTER_PERIODOS,
  HISTORY_CURSOR_MAX_LENGTH,
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  HISTORY_PERIODOS,
  HISTORY_SITUACOES,
} from './history-types'
import { AutomationError } from './http'

const CURSOR_QUERY_REGEX = /^[A-Za-z0-9_-]+$/

const LimiteQuerySchema = z.preprocess(
  value => {
    if (value === undefined) return undefined
    if (typeof value === 'string' && value.trim() === '') return Number.NaN
    return value
  },
  z.coerce.number().int().min(1).max(HISTORY_PAGE_MAX).default(HISTORY_PAGE_DEFAULT),
)

export const HistoryQuerySchema = z
  .object({
    situacao: z.enum(HISTORY_SITUACOES).default('todas'),
    periodo: z.enum(HISTORY_PERIODOS).default('7d'),
    limite: LimiteQuerySchema,
    cursor: z
      .string()
      .min(1)
      .max(HISTORY_CURSOR_MAX_LENGTH)
      .regex(CURSOR_QUERY_REGEX, 'Cursor inválido.')
      .optional(),
  })
  .strict()

export type HistoryQueryInput = z.infer<typeof HistoryQuerySchema>

export const CountersQuerySchema = z
  .object({
    periodo: z.enum(COUNTER_PERIODOS).default('7d'),
  })
  .strict()

export type CountersQueryInput = z.infer<typeof CountersQuerySchema>

/**
 * Converte URLSearchParams em objeto simples recusando qualquer chave repetida com HTTP 400.
 */
export function searchParamsToObject(searchParams: URLSearchParams): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of searchParams.entries()) {
    if (Object.prototype.hasOwnProperty.call(result, key)) {
      throw new AutomationError('PARAMETRO_REPETIDO', 400, 'Parâmetro repetido na consulta.')
    }
    result[key] = value
  }
  return result
}
