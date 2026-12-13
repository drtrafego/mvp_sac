// Ordenação da lista de Leads (fatia 3): parte comum à tela e à API, sem
// banco (a tela importa daqui). O SQL fica em lead-list-sort-sql.ts.
import { z } from 'zod'

export const LEAD_SORT_FIELDS = ['created', 'name', 'value', 'status', 'last_contact'] as const
export type LeadSortField = typeof LEAD_SORT_FIELDS[number]
export type LeadSortDir = 'asc' | 'desc'
export type LeadSort = { field: LeadSortField; dir: LeadSortDir }

export const DEFAULT_LEAD_SORT: LeadSort = { field: 'created', dir: 'desc' }

const sortSchema = z.object({
  sort: z.enum(LEAD_SORT_FIELDS).default('created'),
  dir: z.enum(['asc', 'desc']).default('desc'),
})

/** Lê `sort` e `dir` da URL. Valor fora da lista é erro (400), ausente é o padrão de antes. */
export function parseLeadSort(params: URLSearchParams): { ok: true; value: LeadSort } | { ok: false; error: string } {
  const parsed = sortSchema.safeParse({ sort: params.get('sort') ?? undefined, dir: params.get('dir') ?? undefined })
  if (!parsed.success) return { ok: false, error: 'Ordenação inválida. Use sort=created|name|value|status|last_contact e dir=asc|desc.' }
  return { ok: true, value: { field: parsed.data.sort, dir: parsed.data.dir } }
}

/** Próximo estado ao clicar no cabeçalho: mesma coluna inverte; outra coluna começa no sentido natural. */
export function nextLeadSort(current: LeadSort, field: LeadSortField): LeadSort {
  if (current.field === field) return { field, dir: current.dir === 'asc' ? 'desc' : 'asc' }
  return { field, dir: field === 'name' || field === 'status' ? 'asc' : 'desc' }
}

// ─── Referência temporal da listagem (fatia 3.1) ─────────────────────────────
// A primeira página devolve no cabeçalho o instante em que a listagem começou;
// as páginas seguintes mandam esse instante em `asOf`. "Último contato" só
// conta mensagens até ele, então uma mensagem que chega no meio da paginação
// não faz um lead pular de página (nem repetir o lead 50 na página seguinte).
export const LIST_AS_OF_HEADER = 'x-list-as-of'
const AS_OF_SCHEMA = z.string().datetime({ offset: true })

/** `asOf` da URL: ausente, inválido ou no futuro vira "agora" (servidor). */
export function parseListAsOf(value: string | null, now: Date = new Date()): Date {
  if (!value || !AS_OF_SCHEMA.safeParse(value).success) return now
  const at = new Date(value)
  return Number.isFinite(at.getTime()) && at.getTime() <= now.getTime() ? at : now
}
