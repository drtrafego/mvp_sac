'use client'

import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import type { EngineState } from './types'

export interface TokenStatusDto {
  existe: boolean
  prefixo: string | null
  criadaEm: string | null
  ultimoUsoEm: string | null
  exigeConsentimento: boolean | null
  motor: EngineState
}

export interface GeneratedTokenState {
  token: string
  prefixo: string
  criadaEm: string
}

export type EventApiLoadState = 'carregando' | 'pronta' | 'erro'
export type EventApiActionState = 'nenhuma' | 'gerando' | 'revogando'
export type EventApiConfirmKind = 'nenhuma' | 'trocar' | 'revogar'
export type EventApiCopiedKind = 'chave' | 'curl' | null

export interface EventApiTokenState {
  carga: EventApiLoadState
  status: TokenStatusDto | null
  acao: EventApiActionState
  confirmar: EventApiConfirmKind
  /** Única cópia da chave no navegador, mantida apenas em memória até esquecerChave. */
  gerada: GeneratedTokenState | null
  erro: string | null
  copiado: EventApiCopiedKind
  avisoCopia: string | null
}

export type EventApiTokenAction =
  | { type: 'recarregar' }
  | { type: 'carregou'; status: TokenStatusDto }
  | { type: 'cargaFalhou'; mensagem?: string }
  | { type: 'abrirConfirmacao'; tipo: 'trocar' | 'revogar' }
  | { type: 'fecharConfirmacao' }
  | { type: 'geracaoIniciada' }
  | { type: 'geracaoOk'; token: string; prefixo: string; criadaEm: string }
  | { type: 'geracaoFalhou'; mensagem: string }
  | { type: 'esquecerChave' }
  | { type: 'revogacaoIniciada' }
  | { type: 'revogacaoOk' }
  | { type: 'revogacaoFalhou'; mensagem: string }
  | { type: 'copiado'; qual: 'chave' | 'curl' }
  | { type: 'copiadoFalhou'; mensagem: string }
  | { type: 'copiadoLimpo' }

export const EVENT_API_ERROR_LOAD = 'Não foi possível carregar a chave. Tente de novo.'
export const EVENT_API_ERROR_GENERATE = 'Não foi possível gerar a chave. Tente de novo.'
export const EVENT_API_ERROR_REVOKE = 'Não foi possível revogar a chave. Tente de novo.'
export const EVENT_API_ERROR_CONFLICT = 'Já existe uma geração em andamento. Tente de novo.'
export const EVENT_API_ERROR_EXCLUDED = 'Esta empresa não usa a API de eventos.'
export const EVENT_API_ERROR_FORBIDDEN =
  'Você não tem permissão para gerenciar a chave da API de eventos.'
export const EVENT_API_COPY_FALLBACK = 'Selecione e copie manualmente'

const TOKEN_ENDPOINT = '/api/automacoes/api-eventos'
const RAW_ERROR_PATTERN = /\b(?:SELECT|INSERT|UPDATE|DELETE|FROM|WHERE)\b|Error:|at \S+\(|<html|<!doctype/i
const TOKEN_LIKE_PATTERN = /sacev_[A-Za-z0-9_-]{12,}/

export function createInitialEventApiTokenState(): EventApiTokenState {
  return {
    carga: 'carregando',
    status: null,
    acao: 'nenhuma',
    confirmar: 'nenhuma',
    gerada: null,
    erro: null,
    copiado: null,
    avisoCopia: null,
  }
}

export function isValidEngineState(value: unknown): value is EngineState {
  return value === 'ligado' || value === 'desligado' || value === 'excluida'
}

export function parseTokenStatusDto(raw: unknown): TokenStatusDto | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.existe !== 'boolean' || !isValidEngineState(record.motor)) {
    return null
  }
  return {
    existe: record.existe,
    prefixo: typeof record.prefixo === 'string' ? record.prefixo : null,
    criadaEm: typeof record.criadaEm === 'string' ? record.criadaEm : null,
    ultimoUsoEm: typeof record.ultimoUsoEm === 'string' ? record.ultimoUsoEm : null,
    exigeConsentimento:
      typeof record.exigeConsentimento === 'boolean' ? record.exigeConsentimento : null,
    motor: record.motor,
  }
}

export function sanitizeApiErrorText(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 220) return fallback
  if (/[\r\n]/.test(trimmed)) return fallback
  if (RAW_ERROR_PATTERN.test(trimmed) || TOKEN_LIKE_PATTERN.test(trimmed)) {
    return fallback
  }
  return trimmed
}

export function resolveEventApiErrorMessage(args: {
  status: number
  payload?: { error?: unknown; codigo?: unknown } | null
  fallback: string
}): string {
  const codigo = typeof args.payload?.codigo === 'string' ? args.payload.codigo : null

  if (args.status === 409 || codigo === 'GERACAO_EM_ANDAMENTO') {
    return EVENT_API_ERROR_CONFLICT
  }
  if (args.status === 403 && codigo === 'EMPRESA_FORA_DO_MOTOR') {
    return EVENT_API_ERROR_EXCLUDED
  }
  if (args.status === 401 || args.status === 403) {
    return EVENT_API_ERROR_FORBIDDEN
  }
  return sanitizeApiErrorText(args.payload?.error, args.fallback)
}

export function eventApiTokenReducer(
  state: EventApiTokenState,
  action: EventApiTokenAction,
): EventApiTokenState {
  switch (action.type) {
    case 'recarregar':
      if (state.acao !== 'nenhuma') return state
      return {
        ...state,
        carga: 'carregando',
        erro: null,
      }

    case 'carregou':
      return {
        ...state,
        carga: 'pronta',
        status: action.status,
        erro: null,
      }

    case 'cargaFalhou':
      return {
        ...state,
        carga: 'erro',
        erro: action.mensagem ?? EVENT_API_ERROR_LOAD,
      }

    case 'abrirConfirmacao':
      if (state.acao !== 'nenhuma') return state
      return {
        ...state,
        confirmar: action.tipo,
        erro: null,
      }

    case 'fecharConfirmacao':
      if (state.acao !== 'nenhuma') return state
      return {
        ...state,
        confirmar: 'nenhuma',
      }

    case 'geracaoIniciada':
      if (state.acao !== 'nenhuma') return state
      return {
        ...state,
        acao: 'gerando',
        erro: null,
      }

    case 'geracaoOk': {
      const nextStatus: TokenStatusDto = state.status
        ? {
            ...state.status,
            existe: true,
            prefixo: action.prefixo,
            criadaEm: action.criadaEm,
            ultimoUsoEm: null,
            exigeConsentimento: true,
          }
        : {
            existe: true,
            prefixo: action.prefixo,
            criadaEm: action.criadaEm,
            ultimoUsoEm: null,
            exigeConsentimento: true,
            motor: 'desligado',
          }

      return {
        ...state,
        carga: 'pronta',
        status: nextStatus,
        acao: 'nenhuma',
        confirmar: 'nenhuma',
        gerada: {
          token: action.token,
          prefixo: action.prefixo,
          criadaEm: action.criadaEm,
        },
        erro: null,
        copiado: null,
        avisoCopia: null,
      }
    }

    case 'geracaoFalhou':
      return {
        ...state,
        acao: 'nenhuma',
        gerada: null,
        erro: action.mensagem,
      }

    case 'esquecerChave':
      return {
        ...state,
        gerada: null,
        copiado: state.copiado === 'chave' ? null : state.copiado,
        avisoCopia: null,
      }

    case 'revogacaoIniciada':
      if (state.acao !== 'nenhuma') return state
      return {
        ...state,
        acao: 'revogando',
        erro: null,
      }

    case 'revogacaoOk':
      return {
        ...state,
        acao: 'nenhuma',
        confirmar: 'nenhuma',
        gerada: null,
        erro: null,
        copiado: state.copiado === 'chave' ? null : state.copiado,
        avisoCopia: null,
        status: state.status
          ? {
              ...state.status,
              existe: false,
              prefixo: null,
              criadaEm: null,
              ultimoUsoEm: null,
              exigeConsentimento: null,
            }
          : null,
      }

    case 'revogacaoFalhou':
      return {
        ...state,
        acao: 'nenhuma',
        erro: action.mensagem,
      }

    case 'copiado':
      return {
        ...state,
        copiado: action.qual,
        avisoCopia: null,
      }

    case 'copiadoFalhou':
      return {
        ...state,
        copiado: null,
        avisoCopia: action.mensagem,
      }

    case 'copiadoLimpo':
      return {
        ...state,
        copiado: null,
        avisoCopia: null,
      }

    default:
      return state
  }
}

export interface UseEventApiTokenResult {
  state: EventApiTokenState
  recarregar: () => void
  abrirConfirmacao: (tipo: 'trocar' | 'revogar') => void
  fecharConfirmacao: () => void
  gerarChave: () => Promise<void>
  revogarChave: () => Promise<void>
  esquecerChave: () => void
  marcarCopiado: (qual: 'chave' | 'curl') => void
  marcarCopiaFalhou: () => void
  limparCopiado: () => void
}

export function useEventApiToken(initialMotor: EngineState): UseEventApiTokenResult {
  const [state, dispatch] = useReducer(
    eventApiTokenReducer,
    undefined,
    createInitialEventApiTokenState,
  )
  const [loadTick, setLoadTick] = useState(1)

  const mountedRef = useRef(true)
  const busyRef = useRef(false)
  const currentMotor = state.status?.motor ?? initialMotor

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      dispatch({ type: 'esquecerChave' })
    }
  }, [])

  useEffect(() => {
    if (loadTick <= 0) return
    const controller = new AbortController()
    let active = true

    async function loadStatus() {
      try {
        const response = await fetch(TOKEN_ENDPOINT, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })
        const payload = (await response.json().catch(() => null)) as
          | (Record<string, unknown> & { error?: unknown; codigo?: unknown })
          | null

        if (!active || controller.signal.aborted) return

        if (!response.ok) {
          dispatch({
            type: 'cargaFalhou',
            mensagem: resolveEventApiErrorMessage({
              status: response.status,
              payload,
              fallback: EVENT_API_ERROR_LOAD,
            }),
          })
          return
        }

        const parsed = parseTokenStatusDto(payload)
        if (!parsed) {
          dispatch({ type: 'cargaFalhou', mensagem: EVENT_API_ERROR_LOAD })
          return
        }

        dispatch({ type: 'carregou', status: parsed })
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return
        dispatch({ type: 'cargaFalhou', mensagem: EVENT_API_ERROR_LOAD })
      }
    }

    void loadStatus()
    return () => {
      active = false
      controller.abort()
    }
  }, [loadTick])

  const recarregar = useCallback(() => {
    if (busyRef.current) return
    dispatch({ type: 'recarregar' })
    setLoadTick(current => current + 1)
  }, [])

  const abrirConfirmacao = useCallback((tipo: 'trocar' | 'revogar') => {
    if (busyRef.current) return
    dispatch({ type: 'abrirConfirmacao', tipo })
  }, [])

  const fecharConfirmacao = useCallback(() => {
    if (busyRef.current) return
    dispatch({ type: 'fecharConfirmacao' })
  }, [])

  const esquecerChave = useCallback(() => {
    dispatch({ type: 'esquecerChave' })
  }, [])

  const marcarCopiado = useCallback((qual: 'chave' | 'curl') => {
    dispatch({ type: 'copiado', qual })
  }, [])

  const marcarCopiaFalhou = useCallback(() => {
    dispatch({ type: 'copiadoFalhou', mensagem: EVENT_API_COPY_FALLBACK })
  }, [])

  const limparCopiado = useCallback(() => {
    dispatch({ type: 'copiadoLimpo' })
  }, [])

  const gerarChave = useCallback(async () => {
    if (busyRef.current || currentMotor === 'excluida') return
    busyRef.current = true
    dispatch({ type: 'geracaoIniciada' })

    try {
      const response = await fetch(TOKEN_ENDPOINT, {
        method: 'POST',
        cache: 'no-store',
      })
      const payload = (await response.json().catch(() => null)) as
        | {
            token?: unknown
            prefixo?: unknown
            criadaEm?: unknown
            error?: unknown
            codigo?: unknown
          }
        | null

      if (!mountedRef.current) return

      if (
        response.ok &&
        payload &&
        typeof payload.token === 'string' &&
        payload.token.length > 0 &&
        typeof payload.prefixo === 'string' &&
        typeof payload.criadaEm === 'string'
      ) {
        dispatch({
          type: 'geracaoOk',
          token: payload.token,
          prefixo: payload.prefixo,
          criadaEm: payload.criadaEm,
        })
        return
      }

      dispatch({
        type: 'geracaoFalhou',
        mensagem: resolveEventApiErrorMessage({
          status: response.status,
          payload,
          fallback: EVENT_API_ERROR_GENERATE,
        }),
      })
    } catch {
      if (!mountedRef.current) return
      dispatch({ type: 'geracaoFalhou', mensagem: EVENT_API_ERROR_GENERATE })
    } finally {
      busyRef.current = false
    }
  }, [currentMotor])

  const revogarChave = useCallback(async () => {
    if (busyRef.current || currentMotor === 'excluida') return
    busyRef.current = true
    dispatch({ type: 'revogacaoIniciada' })

    try {
      const response = await fetch(TOKEN_ENDPOINT, {
        method: 'DELETE',
        cache: 'no-store',
      })
      const payload = (await response.json().catch(() => null)) as
        | { ok?: unknown; error?: unknown; codigo?: unknown }
        | null

      if (!mountedRef.current) return

      if (response.ok) {
        dispatch({ type: 'revogacaoOk' })
        return
      }

      dispatch({
        type: 'revogacaoFalhou',
        mensagem: resolveEventApiErrorMessage({
          status: response.status,
          payload,
          fallback: EVENT_API_ERROR_REVOKE,
        }),
      })
    } catch {
      if (!mountedRef.current) return
      dispatch({ type: 'revogacaoFalhou', mensagem: EVENT_API_ERROR_REVOKE })
    } finally {
      busyRef.current = false
    }
  }, [currentMotor])

  return {
    state,
    recarregar,
    abrirConfirmacao,
    fecharConfirmacao,
    gerarChave,
    revogarChave,
    esquecerChave,
    marcarCopiado,
    marcarCopiaFalhou,
    limparCopiado,
  }
}
