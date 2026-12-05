'use client'

import { useCallback, useEffect, useReducer, useRef } from 'react'
import type { EngineStatus } from '@/lib/automations/engine-status'
import {
  HISTORY_PAGE_DEFAULT,
  type AutomationHistoryAutomationDto,
  type AutomationHistoryItemDto,
  type AutomationHistoryResponse,
  type AutomationHistorySummaryDto,
  type HistoryPeriodo,
  type HistorySituacao,
} from '@/lib/automations/history-types'
import type { ApiErrorPayload } from './types'

export type HistoryFase = 'carregando' | 'pronto' | 'erro'
export type HistoryMaisFase = 'ocioso' | 'carregando' | 'erro'

export interface HistoryFiltersState {
  situacao: HistorySituacao
  periodo: HistoryPeriodo
}

export interface HistoryState {
  fase: HistoryFase
  maisFase: HistoryMaisFase
  itens: AutomationHistoryItemDto[]
  resumo: AutomationHistorySummaryDto | null
  automacao: AutomationHistoryAutomationDto | null
  motor: { estado: EngineStatus } | null
  temMais: boolean
  proximoCursor: string | null
  consultadoEm: string | null
  filtros: HistoryFiltersState
  erro: string | null
  naoEncontrada: boolean
  geracao: number
  novoPrimeiroId: number | null
}

export type HistoryAction =
  | {
      type: 'FILTRAR'
      situacao?: HistorySituacao
      periodo?: HistoryPeriodo
    }
  | { type: 'RECARREGAR' }
  | {
      type: 'CARREGOU_PRIMEIRA'
      geracao: number
      payload: AutomationHistoryResponse
    }
  | {
      type: 'FALHOU_PRIMEIRA'
      geracao: number
      erro: string
      naoEncontrada?: boolean
    }
  | {
      type: 'MAIS_CARREGANDO'
      geracao: number
    }
  | {
      type: 'CARREGOU_MAIS'
      geracao: number
      payload: AutomationHistoryResponse
    }
  | {
      type: 'FALHOU_MAIS'
      geracao: number
      erro: string
    }

export const HISTORY_DEFAULT_FILTERS: HistoryFiltersState = {
  situacao: 'todas',
  periodo: '7d',
}

export const HISTORY_ERROR_NOT_FOUND = 'Esta automação não existe ou é de outra empresa.'
export const HISTORY_ERROR_FORBIDDEN = 'Você não tem permissão para ver este histórico.'
export const HISTORY_ERROR_CURSOR = 'Esta página do histórico não vale mais. Recarregue o histórico.'
export const HISTORY_ERROR_GENERIC = 'Não foi possível carregar o histórico agora. Tente de novo.'

export function createInitialHistoryState(): HistoryState {
  return {
    fase: 'carregando',
    maisFase: 'ocioso',
    itens: [],
    resumo: null,
    automacao: null,
    motor: null,
    temMais: false,
    proximoCursor: null,
    consultadoEm: null,
    filtros: { ...HISTORY_DEFAULT_FILTERS },
    erro: null,
    naoEncontrada: false,
    geracao: 1,
    novoPrimeiroId: null,
  }
}

export function buildHistoryUrl(args: {
  automacaoId: number
  situacao: HistorySituacao
  periodo: HistoryPeriodo
  limite?: number
  cursor?: string | null
}): string {
  const params = new URLSearchParams()
  params.set('situacao', args.situacao)
  params.set('periodo', args.periodo)
  params.set('limite', String(args.limite ?? HISTORY_PAGE_DEFAULT))
  if (args.cursor) {
    params.set('cursor', args.cursor)
  }
  return `/api/automacoes/${args.automacaoId}/historico?${params.toString()}`
}

export interface MappedHistoryError {
  erro: string
  naoEncontrada: boolean
  recarregarPorCursor: boolean
}

export function mapHistoryHttpError(
  status: number,
  codigo?: string | null,
): MappedHistoryError {
  if (status === 404) {
    return {
      erro: HISTORY_ERROR_NOT_FOUND,
      naoEncontrada: true,
      recarregarPorCursor: false,
    }
  }
  if (status === 401 || status === 403) {
    return {
      erro: HISTORY_ERROR_FORBIDDEN,
      naoEncontrada: false,
      recarregarPorCursor: false,
    }
  }
  if (status === 400 && codigo === 'CURSOR_INVALIDO') {
    return {
      erro: HISTORY_ERROR_CURSOR,
      naoEncontrada: false,
      recarregarPorCursor: true,
    }
  }
  return {
    erro: HISTORY_ERROR_GENERIC,
    naoEncontrada: false,
    recarregarPorCursor: false,
  }
}

export function canLoadMoreHistory(
  state: Pick<HistoryState, 'fase' | 'maisFase' | 'temMais' | 'proximoCursor'>,
): boolean {
  if (state.fase !== 'pronto') return false
  if (!state.temMais || !state.proximoCursor) return false
  return state.maisFase === 'ocioso' || state.maisFase === 'erro'
}

export function historyReducer(state: HistoryState, action: HistoryAction): HistoryState {
  switch (action.type) {
    case 'FILTRAR': {
      const nextSituacao = action.situacao ?? state.filtros.situacao
      const nextPeriodo = action.periodo ?? state.filtros.periodo
      const periodoChanged = nextPeriodo !== state.filtros.periodo
      return {
        ...state,
        fase: 'carregando',
        maisFase: 'ocioso',
        itens: [],
        resumo: periodoChanged ? null : state.resumo,
        temMais: false,
        proximoCursor: null,
        filtros: {
          situacao: nextSituacao,
          periodo: nextPeriodo,
        },
        erro: null,
        naoEncontrada: false,
        geracao: state.geracao + 1,
        novoPrimeiroId: null,
      }
    }

    case 'RECARREGAR':
      return {
        ...state,
        fase: 'carregando',
        maisFase: 'ocioso',
        itens: [],
        temMais: false,
        proximoCursor: null,
        erro: null,
        naoEncontrada: false,
        geracao: state.geracao + 1,
        novoPrimeiroId: null,
      }

    case 'CARREGOU_PRIMEIRA':
      if (action.geracao !== state.geracao) return state
      return {
        ...state,
        fase: 'pronto',
        maisFase: 'ocioso',
        itens: action.payload.itens,
        resumo: action.payload.resumo,
        automacao: action.payload.automacao,
        motor: action.payload.motor,
        temMais: action.payload.temMais,
        proximoCursor: action.payload.proximoCursor,
        consultadoEm: action.payload.consultadoEm,
        erro: null,
        naoEncontrada: false,
        novoPrimeiroId: null,
      }

    case 'FALHOU_PRIMEIRA':
      if (action.geracao !== state.geracao) return state
      return {
        ...state,
        fase: 'erro',
        maisFase: 'ocioso',
        erro: action.erro,
        naoEncontrada: Boolean(action.naoEncontrada),
        novoPrimeiroId: null,
      }

    case 'MAIS_CARREGANDO':
      if (action.geracao !== state.geracao) return state
      return {
        ...state,
        maisFase: 'carregando',
        erro: null,
      }

    case 'CARREGOU_MAIS': {
      if (action.geracao !== state.geracao) return state
      const existingIds = new Set(state.itens.map(item => item.id))
      const appended = action.payload.itens.filter(item => !existingIds.has(item.id))
      return {
        ...state,
        maisFase: 'ocioso',
        itens: [...state.itens, ...appended],
        automacao: action.payload.automacao,
        motor: action.payload.motor,
        temMais: action.payload.temMais,
        proximoCursor: action.payload.proximoCursor,
        consultadoEm: action.payload.consultadoEm,
        erro: null,
        novoPrimeiroId: appended.length > 0 ? appended[0].id : null,
      }
    }

    case 'FALHOU_MAIS':
      if (action.geracao !== state.geracao) return state
      return {
        ...state,
        maisFase: 'erro',
        erro: action.erro,
        novoPrimeiroId: null,
      }

    default:
      return state
  }
}

export interface UseAutomationHistoryResult {
  state: HistoryState
  setSituacao: (situacao: HistorySituacao) => void
  setPeriodo: (periodo: HistoryPeriodo) => void
  limparFiltros: () => void
  recarregar: () => void
  carregarMais: () => void
}

export function useAutomationHistory(automacaoId: number): UseAutomationHistoryResult {
  const [state, dispatch] = useReducer(historyReducer, undefined, createInitialHistoryState)

  const mountedRef = useRef(true)
  const loadMoreAbortRef = useRef<AbortController | null>(null)
  const loadingMoreRef = useRef(false)
  const cursorAutoRetriedRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      loadMoreAbortRef.current?.abort()
      loadMoreAbortRef.current = null
      loadingMoreRef.current = false
    }
  }, [])

  const { situacao, periodo } = state.filtros
  const geracao = state.geracao

  useEffect(() => {
    loadMoreAbortRef.current?.abort()
    loadMoreAbortRef.current = null
    loadingMoreRef.current = false

    const controller = new AbortController()
    let active = true

    async function runFetchFirstPage() {
      try {
        const url = buildHistoryUrl({
          automacaoId,
          situacao,
          periodo,
          limite: HISTORY_PAGE_DEFAULT,
        })
        const response = await fetch(url, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })

        const payload = (await response.json().catch(() => ({}))) as Partial<AutomationHistoryResponse> &
          ApiErrorPayload

        if (!active || controller.signal.aborted) return

        if (
          !response.ok ||
          !Array.isArray(payload.itens) ||
          !payload.automacao ||
          !payload.motor
        ) {
          const mapped = mapHistoryHttpError(response.status, payload.codigo)
          dispatch({
            type: 'FALHOU_PRIMEIRA',
            geracao,
            erro: mapped.erro,
            naoEncontrada: mapped.naoEncontrada,
          })
          return
        }

        cursorAutoRetriedRef.current = false
        dispatch({
          type: 'CARREGOU_PRIMEIRA',
          geracao,
          payload: payload as AutomationHistoryResponse,
        })
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return
        dispatch({
          type: 'FALHOU_PRIMEIRA',
          geracao,
          erro: HISTORY_ERROR_GENERIC,
        })
      }
    }

    void runFetchFirstPage()
    return () => {
      active = false
      controller.abort()
    }
  }, [automacaoId, situacao, periodo, geracao])

  const resetPendingLoadMore = useCallback(() => {
    loadMoreAbortRef.current?.abort()
    loadMoreAbortRef.current = null
    loadingMoreRef.current = false
    cursorAutoRetriedRef.current = false
  }, [])

  const setSituacao = useCallback(
    (nextSituacao: HistorySituacao) => {
      resetPendingLoadMore()
      dispatch({ type: 'FILTRAR', situacao: nextSituacao })
    },
    [resetPendingLoadMore],
  )

  const setPeriodo = useCallback(
    (nextPeriodo: HistoryPeriodo) => {
      resetPendingLoadMore()
      dispatch({ type: 'FILTRAR', periodo: nextPeriodo })
    },
    [resetPendingLoadMore],
  )

  const limparFiltros = useCallback(() => {
    resetPendingLoadMore()
    dispatch({
      type: 'FILTRAR',
      situacao: HISTORY_DEFAULT_FILTERS.situacao,
      periodo: HISTORY_DEFAULT_FILTERS.periodo,
    })
  }, [resetPendingLoadMore])

  const recarregar = useCallback(() => {
    resetPendingLoadMore()
    dispatch({ type: 'RECARREGAR' })
  }, [resetPendingLoadMore])

  const carregarMais = useCallback(() => {
    if (loadingMoreRef.current || !canLoadMoreHistory(state)) return
    const cursor = state.proximoCursor
    if (!cursor) return

    loadingMoreRef.current = true
    loadMoreAbortRef.current?.abort()
    const controller = new AbortController()
    loadMoreAbortRef.current = controller
    const currentGen = state.geracao

    dispatch({ type: 'MAIS_CARREGANDO', geracao: currentGen })

    const url = buildHistoryUrl({
      automacaoId,
      situacao: state.filtros.situacao,
      periodo: state.filtros.periodo,
      limite: HISTORY_PAGE_DEFAULT,
      cursor,
    })

    void (async () => {
      try {
        const response = await fetch(url, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })

        const payload = (await response.json().catch(() => ({}))) as Partial<AutomationHistoryResponse> &
          ApiErrorPayload

        if (!mountedRef.current || controller.signal.aborted) return

        if (
          !response.ok ||
          !Array.isArray(payload.itens) ||
          !payload.automacao ||
          !payload.motor
        ) {
          const mapped = mapHistoryHttpError(response.status, payload.codigo)
          if (mapped.recarregarPorCursor && !cursorAutoRetriedRef.current) {
            cursorAutoRetriedRef.current = true
            dispatch({ type: 'RECARREGAR' })
            return
          }
          dispatch({
            type: 'FALHOU_MAIS',
            geracao: currentGen,
            erro: mapped.erro,
          })
          return
        }

        cursorAutoRetriedRef.current = false
        dispatch({
          type: 'CARREGOU_MAIS',
          geracao: currentGen,
          payload: payload as AutomationHistoryResponse,
        })
      } catch (error) {
        if (!mountedRef.current || (error instanceof DOMException && error.name === 'AbortError')) {
          return
        }
        dispatch({
          type: 'FALHOU_MAIS',
          geracao: currentGen,
          erro: HISTORY_ERROR_GENERIC,
        })
      } finally {
        if (loadMoreAbortRef.current === controller) {
          loadMoreAbortRef.current = null
          loadingMoreRef.current = false
        }
      }
    })()
  }, [automacaoId, state])

  return {
    state,
    setSituacao,
    setPeriodo,
    limparFiltros,
    recarregar,
    carregarMais,
  }
}
