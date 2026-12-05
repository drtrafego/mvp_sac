'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Problema } from '@/lib/automations/validate'
import type {
  ActivationPreviewDto,
  ApiErrorPayload,
  AutomationTransitionResponseDto,
} from './types'

export type ActivationAction = 'ativar' | 'retomar'
export type ActivationPhase = 'fechado' | 'carregando' | 'pronto' | 'erro' | 'enviando'

export interface UseAutomationActivationOptions {
  automacaoId: number
  acao: ActivationAction
  autoOpen?: boolean
}

export interface UseAutomationActivationResult {
  fase: ActivationPhase
  previa: ActivationPreviewDto | null
  erro: string | null
  confirmado: boolean
  setConfirmado: (value: boolean) => void
  abrir: () => void
  fechar: () => void
  recarregar: () => void
  confirmar: () => Promise<AutomationTransitionResponseDto | null>
}

type ActivationErrorResponse = ApiErrorPayload & {
  bloqueios?: Problema[]
  avisos?: Problema[]
}

const GENERIC_LOAD_ERROR = 'Não foi possível carregar o resumo. Tente de novo.'
const GENERIC_SUBMIT_ERROR = 'Não foi possível concluir. Tente de novo.'
const PERMISSION_ERROR = 'Você não tem permissão para ativar automações nesta empresa.'
const REVISION_CHANGED_ERROR =
  'Esta automação mudou enquanto você olhava. Atualizamos o resumo, confira de novo.'

function sanitizeServerMessage(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 300) return fallback
  if (/\b(?:SELECT|INSERT|UPDATE|DELETE|FROM|WHERE)\b|Error:|at \S+\(/i.test(trimmed)) {
    return fallback
  }
  return trimmed
}

export function useAutomationActivation({
  automacaoId,
  acao,
  autoOpen = false,
}: UseAutomationActivationOptions): UseAutomationActivationResult {
  const [fase, setFase] = useState<ActivationPhase>(autoOpen ? 'carregando' : 'fechado')
  const [previa, setPrevia] = useState<ActivationPreviewDto | null>(null)
  const [erro, setErro] = useState<string | null>(null)
  const [confirmado, setConfirmado] = useState(false)
  const [requestTick, setRequestTick] = useState(autoOpen ? 1 : 0)

  const mountedRef = useRef(true)
  const isSubmittingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (requestTick === 0) return

    const controller = new AbortController()
    let active = true

    async function runFetchPreview() {
      try {
        const response = await fetch(`/api/automacoes/${automacaoId}/ativacao`, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })

        const payload = (await response.json().catch(() => ({}))) as Partial<ActivationPreviewDto> &
          ApiErrorPayload

        if (!active || controller.signal.aborted) return

        if (response.status === 401 || response.status === 403) {
          setErro(PERMISSION_ERROR)
          setFase('erro')
          return
        }

        if (!response.ok || typeof payload.revisao !== 'number' || !payload.simulacao || !payload.motor) {
          setErro(sanitizeServerMessage(payload.error, GENERIC_LOAD_ERROR))
          setFase('erro')
          return
        }

        if ((payload as ActivationPreviewDto).acao !== acao) {
          setErro('O status desta automação mudou em outra aba ou por outra pessoa. Feche e recarregue a página.')
          setFase('erro')
          return
        }

        setPrevia(payload as ActivationPreviewDto)
        setFase('pronto')
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return
        setErro(GENERIC_LOAD_ERROR)
        setFase('erro')
      }
    }

    void runFetchPreview()
    return () => {
      active = false
      controller.abort()
    }
  }, [automacaoId, acao, requestTick])

  const abrir = useCallback(() => {
    if (isSubmittingRef.current) return
    setFase('carregando')
    setErro(null)
    setConfirmado(false)
    setRequestTick(current => current + 1)
  }, [])

  const recarregar = useCallback(() => {
    if (isSubmittingRef.current) return
    setFase('carregando')
    setErro(null)
    setConfirmado(false)
    setRequestTick(current => current + 1)
  }, [])

  const fechar = useCallback(() => {
    if (isSubmittingRef.current) return
    setFase('fechado')
    setErro(null)
    setConfirmado(false)
    setRequestTick(0)
  }, [])

  const confirmar = useCallback(async (): Promise<AutomationTransitionResponseDto | null> => {
    if (isSubmittingRef.current) return null
    if (fase !== 'pronto' || !previa || !previa.podeAtivar || previa.bloqueios.length > 0 || !confirmado) {
      return null
    }

    isSubmittingRef.current = true
    setFase('enviando')
    setErro(null)

    const endpoint =
      acao === 'retomar'
        ? `/api/automacoes/${automacaoId}/retomar`
        : `/api/automacoes/${automacaoId}/ativar`

    const body =
      acao === 'retomar'
        ? { revisao: previa.revisao }
        : { revisao: previa.revisao, confirmacao: true }

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body),
      })

      const payload = (await response.json().catch(() => ({}))) as Partial<AutomationTransitionResponseDto> &
        ActivationErrorResponse

      if (!mountedRef.current) return null

      if (response.ok && payload.automacao && payload.motor) {
        setConfirmado(false)
        setErro(null)
        setFase('fechado')
        setRequestTick(0)
        return payload as AutomationTransitionResponseDto
      }

      if (response.status === 401 || response.status === 403) {
        setErro(PERMISSION_ERROR)
        setFase('pronto')
        return null
      }

      if (response.status === 409 && payload.codigo === 'REVISAO') {
        setErro(REVISION_CHANGED_ERROR)
        setConfirmado(false)
        setFase('carregando')
        setRequestTick(current => current + 1)
        return null
      }

      if (
        response.status === 409 &&
        (payload.codigo === 'TRANSICAO_INVALIDA' || payload.codigo === 'CONFLITO_ATIVACAO')
      ) {
        setErro(
          sanitizeServerMessage(
            payload.error,
            'Não foi possível concluir. Atualizamos o resumo para você conferir.',
          ),
        )
        setConfirmado(false)
        setFase('carregando')
        setRequestTick(current => current + 1)
        return null
      }

      if (response.status === 422 && payload.codigo === 'ATIVACAO_BLOQUEADA') {
        setPrevia(current => {
          if (!current) return current
          const nextBloqueios = Array.isArray(payload.bloqueios)
            ? payload.bloqueios
            : current.bloqueios
          const nextAvisos = Array.isArray(payload.avisos) ? payload.avisos : current.avisos
          return {
            ...current,
            podeAtivar: false,
            bloqueios: nextBloqueios,
            avisos: nextAvisos,
          }
        })
        setConfirmado(false)
        setErro(null)
        setFase('pronto')
        return null
      }

      if (response.status === 502 && payload.codigo === 'LIMPEZA_FALHOU') {
        setErro(
          sanitizeServerMessage(
            payload.error,
            'Não foi possível limpar as mensagens pendentes. Tente de novo.',
          ),
        )
        setFase('pronto')
        return null
      }

      setErro(GENERIC_SUBMIT_ERROR)
      setFase('pronto')
      return null
    } catch {
      if (!mountedRef.current) return null
      setErro(GENERIC_SUBMIT_ERROR)
      setFase('pronto')
      return null
    } finally {
      isSubmittingRef.current = false
    }
  }, [acao, automacaoId, confirmado, fase, previa])

  return {
    fase,
    previa,
    erro,
    confirmado,
    setConfirmado,
    abrir,
    fechar,
    recarregar,
    confirmar,
  }
}
