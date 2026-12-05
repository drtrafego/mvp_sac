import type { AutomationStatus } from './catalog'
import type { AutomationBlockCode } from './constants'
import type { EngineStatus } from './engine-status'

const DAY_MS = 24 * 60 * 60_000

export const HISTORY_GRUPOS = [
  'agendada',
  'enviada',
  'cancelada',
  'bloqueada',
  'falha',
] as const

export type HistoryGrupo = (typeof HISTORY_GRUPOS)[number]

export const HISTORY_SITUACOES = ['todas', ...HISTORY_GRUPOS] as const

export type HistorySituacao = (typeof HISTORY_SITUACOES)[number]

export const COUNTER_PERIODOS = ['1d', '7d', '30d', '90d'] as const

export type HistoryPeriodoContador = (typeof COUNTER_PERIODOS)[number]

export const HISTORY_PERIODOS = ['1d', '7d', '30d', '90d', 'tudo'] as const

export type HistoryPeriodo = (typeof HISTORY_PERIODOS)[number]

export const PERIODO_DIAS: Record<HistoryPeriodoContador, number> = {
  '1d': 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
}

export const HISTORY_PERIODO_ROTULOS: Record<HistoryPeriodo, string> = {
  '1d': 'Últimas 24 horas',
  '7d': 'Últimos 7 dias',
  '30d': 'Últimos 30 dias',
  '90d': 'Últimos 90 dias',
  tudo: 'Tudo',
}

export const HISTORY_PAGE_DEFAULT = 25
export const HISTORY_PAGE_MAX = 50
export const HISTORY_CURSOR_MAX_LENGTH = 512

export interface AutomationHistoryMessageDto {
  ordem: number | null
  tipo: 'modelo' | 'texto' | null
  modelo: string | null
}

export interface AutomationHistoryContactDto {
  nome: string | null
  telefone: string | null
}

export interface AutomationHistoryItemDto {
  id: number
  inscricaoId: number | null
  grupo: HistoryGrupo
  situacao: string
  motivo: string | null
  codigo: AutomationBlockCode | null
  mensagem: AutomationHistoryMessageDto
  contato: AutomationHistoryContactDto
  produto: string | null
  eventoEm: string | null
  agendadaPara: string | null
  enviadaEm: string | null
  canceladaEm: string | null
}

export interface AutomationHistorySummaryDto {
  agendadas: number
  enviadas: number
  canceladas: number
  canceladasPagou: number
  bloqueadas: number
  falhas: number
  total: number
  inscricoesAtivas: number
}

export interface AutomationHistoryAutomationDto {
  id: number
  nome: string
  status: AutomationStatus
}

export interface AutomationHistoryResponse {
  automacao: AutomationHistoryAutomationDto
  motor: { estado: EngineStatus }
  filtros: {
    situacao: HistorySituacao
    periodo: HistoryPeriodo
  }
  consultadoEm: string
  itens: AutomationHistoryItemDto[]
  temMais: boolean
  proximoCursor: string | null
  resumo: AutomationHistorySummaryDto | null
}

export interface AutomationCounterDto {
  automacaoId: number
  agendadas: number
  enviadas: number
  canceladas: number
  canceladasPagou: number
  bloqueadas: number
  falhas: number
  inscricoesAtivas: number
}

export interface AutomationCountersWindowDto {
  periodo: HistoryPeriodoContador
  dias: number
  desde: string
  ate: string
}

export interface AutomationCountersResponse {
  janela: AutomationCountersWindowDto
  contadores: AutomationCounterDto[]
}

/**
 * Calcula o instante inicial da janela do período sem alterar o Date de referência.
 * Retorna null quando o período é 'tudo' (sem limite inferior).
 */
export function computeSince(periodo: HistoryPeriodo, ref: Date): Date | null {
  if (periodo === 'tudo') return null
  const days = PERIODO_DIAS[periodo]
  return new Date(ref.getTime() - days * DAY_MS)
}
