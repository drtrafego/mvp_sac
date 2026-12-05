'use client'

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowLeft,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Workflow,
} from 'lucide-react'
import { blockLabel } from '@/lib/automations/flow-steps'
import { templateMapKey } from '@/lib/automations/mapping'
import {
  type AutomationTemplateComponent,
  type AutomationTemplateSnapshot,
  type CheckedTemplateSummary,
  type FlowView,
  type Rules,
  type Trigger,
} from '@/lib/automations/schemas'
import { countProblems, validateFlow, type ValidateFlowContext } from '@/lib/automations/validate'
import type { GraphCondition } from '@/lib/automations/flow-graph'
import type { NodeCounter } from '@/lib/automations/graph-history'
import { FlowSaveV2Schema, planGraphSave } from '@/lib/automations/graph-save'
import { validateGraphFlow } from '@/lib/automations/graph-validate'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { PageHeader } from '@/components/ui/page-header'
import { Sheet } from '@/components/ui/sheet'
import { GraphBlockPanel, getGraphSelectedTitle } from './graph-block-panel'
import { GraphCanvas, newGraphKey } from './graph-canvas'
import {
  toApiFlow,
  type FlowFocusTarget,
  type StepPatch,
  type WaitUnit,
} from './flow-reducer'
import {
  createEmptyGraphState,
  emptyGraph,
  graphReducer,
  toApiGraphFlow,
  whyCannotAdd,
  type AddGraphKind,
} from './graph-state'
import { ActivationDialog } from './activation-dialog'
import { EngineBanner } from './engine-banner'
import { PauseBanner, readPausaGeralFromMotor, shouldShowEditorPauseBanner } from './pause-banner'
import { LifecycleToast, type LifecycleToastData } from './lifecycle-toast'
import { ProblemsList } from './problems-list'
import { AutomationTabs } from './automation-tabs'
import { SaveBar, STATUS_LABELS } from './save-bar'
import { LifecycleConfirmDialog } from './status-actions'
import type {
  ApiErrorPayload,
  AutomationCatalogResponseDto,
  AutomationDetailResponseDto,
  AutomationSaveResponseDto,
  AutomationTransitionResponseDto,
  ClientCheckoutProduct,
  EngineState,
  MetaTemplateOption,
} from './types'
import { useAutomationPreview } from './use-automation-preview'

const EMPTY_CATALOG_PRODUCTS: readonly ClientCheckoutProduct[] = []

function normalizeMetaComponents(raw: unknown): AutomationTemplateComponent[] {
  if (!Array.isArray(raw)) return []
  const components: AutomationTemplateComponent[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (typeof record.type !== 'string') continue
    const buttons = Array.isArray(record.buttons)
      ? record.buttons
          .filter(
            (btn): btn is Record<string, unknown> =>
              Boolean(btn && typeof btn === 'object' && typeof (btn as { type?: unknown }).type === 'string'),
          )
          .map(btn => ({
            type: btn.type as string,
            ...(typeof btn.text === 'string' ? { text: btn.text } : {}),
            ...(typeof btn.url === 'string' ? { url: btn.url } : {}),
            ...(btn.example !== undefined ? { example: btn.example } : {}),
          }))
      : undefined

    components.push({
      type: record.type,
      ...(typeof record.format === 'string' ? { format: record.format } : {}),
      ...(typeof record.text === 'string' ? { text: record.text } : {}),
      ...(buttons ? { buttons } : {}),
      ...(record.example !== undefined ? { example: record.example } : {}),
    })
  }
  return components
}

function normalizeMetaTemplatesResponse(raw: unknown): MetaTemplateOption[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown }).data)
      ? (raw as { data: unknown[] }).data
      : raw && typeof raw === 'object' && Array.isArray((raw as { templates?: unknown }).templates)
        ? (raw as { templates: unknown[] }).templates
        : []

  const normalized: MetaTemplateOption[] = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name : null
    const language =
      typeof record.language === 'string'
        ? record.language
        : record.language &&
            typeof record.language === 'object' &&
            typeof (record.language as { code?: unknown }).code === 'string'
          ? (record.language as { code: string }).code
          : null
    if (!name || !language) continue

    const components = normalizeMetaComponents(record.components)
    const bodyFromComponent =
      components.find(c => c.type.toUpperCase() === 'BODY')?.text ?? null
    const footerFromComponent =
      components.find(c => c.type.toUpperCase() === 'FOOTER')?.text ?? null

    normalized.push({
      name,
      language,
      category: typeof record.category === 'string' ? record.category : null,
      status: typeof record.status === 'string' ? record.status : 'UNKNOWN',
      body: typeof record.body === 'string' ? record.body : bodyFromComponent,
      footer: typeof record.footer === 'string' ? record.footer : footerFromComponent,
      components,
    })
  }

  return normalized
}

function extractSavedSummariesMap(view: FlowView): Map<string, CheckedTemplateSummary | null> {
  const map = new Map<string, CheckedTemplateSummary | null>()
  for (const etapa of view.etapas) {
    map.set(etapa.chave, etapa.modeloConferido ?? null)
  }
  return map
}

function EditorLoadingSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Carregando editor de automação">
      <div className="flex flex-wrap items-center justify-between gap-4 animate-pulse">
        <div className="space-y-2">
          <div className="h-3 w-24 rounded bg-surface-inset" />
          <div className="h-7 w-64 rounded bg-surface-inset" />
        </div>
        <div className="flex gap-2">
          <div className="h-9 w-36 rounded-xl bg-surface-inset" />
          <div className="h-9 w-24 rounded-xl bg-surface-inset" />
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_420px] gap-6 items-start">
        <div className="rounded-2xl border border-line-subtle bg-surface-inset/40 p-6 flex flex-col items-center gap-6 animate-pulse">
          {Array.from({ length: 4 }).map((_, idx) => (
            <div
              key={idx}
              className="w-full max-w-[380px] h-24 rounded-2xl border border-line-subtle bg-surface-raised p-4 flex items-center gap-3"
            >
              <div className="h-10 w-10 rounded-xl bg-surface-inset shrink-0" />
              <div className="space-y-2 flex-1">
                <div className="h-4 w-32 rounded bg-surface-inset" />
                <div className="h-3 w-full rounded bg-surface-inset" />
              </div>
            </div>
          ))}
        </div>

        <div className="hidden lg:block rounded-2xl border border-line-subtle bg-surface-raised p-5 space-y-4 animate-pulse">
          <div className="h-6 w-40 rounded bg-surface-inset" />
          <div className="h-px bg-line-subtle" />
          <div className="space-y-2">
            <div className="h-3.5 w-28 rounded bg-surface-inset" />
            <div className="h-9 w-full rounded-lg bg-surface-inset" />
          </div>
          <div className="space-y-2">
            <div className="h-3.5 w-24 rounded bg-surface-inset" />
            <div className="h-9 w-full rounded-lg bg-surface-inset" />
          </div>
          <div className="space-y-2">
            <div className="h-3.5 w-32 rounded bg-surface-inset" />
            <div className="h-24 w-full rounded-lg bg-surface-inset" />
          </div>
        </div>
      </div>
    </div>
  )
}

const MOBILE_MEDIA_QUERY = '(max-width: 1023px)'

function subscribeIsMobile(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {}
  }
  const media = window.matchMedia(MOBILE_MEDIA_QUERY)
  media.addEventListener('change', onStoreChange)
  return () => media.removeEventListener('change', onStoreChange)
}

function getIsMobileSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia(MOBILE_MEDIA_QUERY).matches
}

function getIsMobileServerSnapshot(): boolean {
  return false
}

export interface AutomationEditorProps {
  id: number
}

export function AutomationEditor({ id }: AutomationEditorProps) {
  const router = useRouter()
  const focusTargetRef = useRef<((target: FlowFocusTarget) => void) | null>(null)
  const lastOpenedMobileTargetRef = useRef<FlowFocusTarget | null>(null)

  // Fatia 12: o estado é o do fluxo de sempre (state, mesmas ações) mais o quadro (blocos soltos, posições e linhas).
  const [graphState, dispatch] = useReducer(graphReducer, id, createEmptyGraphState)
  const state = graphState.base
  const [contadores, setContadores] = useState<ReadonlyMap<string, NodeCounter>>(() => new Map())
  const [catalog, setCatalog] = useState<AutomationCatalogResponseDto | null>(null)
  const [somenteLeitura, setSomenteLeitura] = useState(false)
  const [metaTemplates, setMetaTemplates] = useState<MetaTemplateOption[]>([])
  const [metaTemplatesStatus, setMetaTemplatesStatus] = useState<
    'loaded' | 'not_configured' | 'error'
  >('not_configured')
  const [savedSnapshotsByStepKey, setSavedSnapshotsByStepKey] = useState<
    Map<string, CheckedTemplateSummary | null>
  >(() => new Map())

  const [reloadToken, setReloadToken] = useState(0)
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveWarnings, setSaveWarnings] = useState<string[]>([])
  const [liveMessage, setLiveMessage] = useState('')

  // Viewport mobile (< lg = 1024px) via useSyncExternalStore para controlar o Sheet sem travar o desktop
  const isMobile = useSyncExternalStore(
    subscribeIsMobile,
    getIsMobileSnapshot,
    getIsMobileServerSnapshot,
  )
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false)

  // Dialogs de confirmação e lista completa de problemas
  const [problemsDialogOpen, setProblemsDialogOpen] = useState(false)
  const [conflictDialogOpen, setConflictDialogOpen] = useState(false)
  const [deleteStepKey, setDeleteStepKey] = useState<string | null>(null)
  const [pendingLeaveHref, setPendingLeaveHref] = useState<string | null>(null)

  // Ciclo de vida (ativar, pausar, retomar, arquivar) em estado local fora do flow-reducer
  const statusBannerRef = useRef<HTMLDivElement | null>(null)
  const [motor, setMotor] = useState<EngineState | null>(null)
  const [pausaGeral, setPausaGeral] = useState(false)
  const [activationAcao, setActivationAcao] = useState<'ativar' | 'retomar' | null>(null)
  const [confirmDialog, setConfirmDialog] = useState<'pausar' | 'arquivar' | null>(null)
  const [lifecycleBusy, setLifecycleBusy] = useState(false)
  const [lifecycleErro, setLifecycleErro] = useState<string | null>(null)
  const [toast, setToast] = useState<LifecycleToastData | null>(null)

  // Hook único de prévia compartilhado entre desktop, Sheet mobile e troca entre mensagens
  const preview = useAutomationPreview({
    gatilho: state.gatilho,
    produtosCatalogo: catalog?.produtos ?? EMPTY_CATALOG_PRODUCTS,
    enabled: !loading && !notFound && !loadError && catalog !== null,
  })

  const triggerReload = useCallback(() => {
    setLoading(true)
    setNotFound(false)
    setLoadError(null)
    setSaveWarnings([])
    setReloadToken(current => current + 1)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let active = true

    async function runLoad() {
      try {
        const [detailResult, catalogResult, templatesResult] = await Promise.allSettled([
          fetch(`/api/automacoes/${id}`, { cache: 'no-store', signal: controller.signal }),
          fetch('/api/automacoes/catalogo', { cache: 'no-store', signal: controller.signal }),
          fetch('/api/meta/templates', { cache: 'no-store', signal: controller.signal }),
        ])

        if (!active || controller.signal.aborted) return

        if (detailResult.status === 'rejected') {
          setLoadError('Não foi possível carregar esta automação. Verifique sua conexão.')
          setLoading(false)
          return
        }

        const detailRes = detailResult.value
        if (detailRes.status === 404) {
          setNotFound(true)
          setLoading(false)
          return
        }

        const detailPayload = (await detailRes.json().catch(() => ({}))) as Partial<AutomationDetailResponseDto> &
          ApiErrorPayload

        if (!active) return

        if (!detailRes.ok || !detailPayload.automacao) {
          setLoadError(
            detailPayload.error || 'Não foi possível carregar os dados desta automação.',
          )
          setLoading(false)
          return
        }

        if (catalogResult.status === 'rejected') {
          setLoadError('Não foi possível carregar o catálogo de plataformas e produtos.')
          setLoading(false)
          return
        }

        const catalogRes = catalogResult.value
        const catalogPayload = (await catalogRes.json().catch(() => ({}))) as Partial<AutomationCatalogResponseDto> &
          ApiErrorPayload

        if (!active) return

        if (!catalogRes.ok || !Array.isArray(catalogPayload.produtos)) {
          setLoadError(
            catalogPayload.error || 'Não foi possível carregar o catálogo de automações.',
          )
          setLoading(false)
          return
        }

        // /api/meta/templates: 400 significa "WhatsApp oficial não configurado" (não é erro da tela)
        if (templatesResult.status === 'fulfilled') {
          const tplRes = templatesResult.value
          if (tplRes.ok) {
            const rawTemplates = await tplRes.json().catch(() => [])
            if (!active) return
            setMetaTemplates(normalizeMetaTemplatesResponse(rawTemplates))
            setMetaTemplatesStatus('loaded')
          } else if (tplRes.status === 400) {
            setMetaTemplates([])
            setMetaTemplatesStatus('not_configured')
          } else {
            setMetaTemplates([])
            setMetaTemplatesStatus('error')
          }
        } else {
          setMetaTemplates([])
          setMetaTemplatesStatus('error')
        }

        setCatalog(catalogPayload as AutomationCatalogResponseDto)
        setMotor(catalogPayload.motor?.estado ?? null)
        setPausaGeral(readPausaGeralFromMotor(catalogPayload.motor))
        setSomenteLeitura(Boolean(detailPayload.somenteLeitura))
        setSavedSnapshotsByStepKey(extractSavedSummariesMap(detailPayload.automacao))
        dispatch({
          type: 'GRAFO_CARREGAR',
          view: detailPayload.automacao,
          grafo: detailPayload.grafo ?? emptyGraph(),
          selecionar: null,
        })
        setLoading(false)
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return
        setLoadError('Erro inesperado ao carregar o editor. Tente de novo.')
        setLoading(false)
      }
    }

    void runLoad()
    return () => {
      active = false
      controller.abort()
    }
  }, [id, reloadToken])

  // Fatia 12: quantas pessoas passaram por cada bloco (só leitura; só depois que a automação saiu de rascunho).
  const statusDoFluxo = state.status
  useEffect(() => {
    if (loading || statusDoFluxo === 'rascunho') return
    const controller = new AbortController()
    fetch(`/api/automacoes/${id}/caminhos`, { signal: controller.signal })
      .then(resposta => (resposta.ok ? resposta.json() : null))
      .then((dados: { contadores?: NodeCounter[] } | null) => {
        if (!dados || !Array.isArray(dados.contadores)) return
        setContadores(new Map(dados.contadores.map(item => [item.chave, item])))
      })
      .catch(() => undefined)
    return () => controller.abort()
  }, [id, loading, statusDoFluxo, reloadToken])

  // Monta o contexto de validação no navegador (seção 3.4)
  const validationContext = useMemo<ValidateFlowContext>(() => {
    const modelos = new Map<string, AutomationTemplateSnapshot | null>()

    if (metaTemplatesStatus === 'loaded') {
      for (const tpl of metaTemplates) {
        modelos.set(templateMapKey(tpl.name, tpl.language), {
          name: tpl.name,
          language: tpl.language,
          category: tpl.category,
          status: tpl.status,
          body: tpl.body,
          footer: tpl.footer,
          components: tpl.components,
        })
      }
      for (const step of state.etapas) {
        if (step.tipo === 'modelo' && step.modelo) {
          const key = templateMapKey(step.modelo.nome, step.modelo.idioma)
          if (!modelos.has(key)) {
            modelos.set(key, {
              name: step.modelo.nome,
              language: step.modelo.idioma,
              category: null,
              status: 'NAO_ENCONTRADO',
              body: null,
              footer: null,
              components: [],
            })
          }
        }
      }
    } else {
      for (const step of state.etapas) {
        if (step.tipo === 'modelo' && step.modelo) {
          const key = templateMapKey(step.modelo.nome, step.modelo.idioma)
          const saved = savedSnapshotsByStepKey.get(step.chave) ?? null
          if (saved) {
            modelos.set(key, {
              name: step.modelo.nome,
              language: step.modelo.idioma,
              category: saved.categoria,
              status: saved.status,
              body: saved.corpo,
              footer: saved.rodape,
              checkedAt: saved.conferidoEm ?? undefined,
            })
          } else if (!modelos.has(key)) {
            modelos.set(key, null)
          }
        }
      }
    }

    return {
      modelos: metaTemplatesStatus === 'loaded' || modelos.size > 0 ? modelos : null,
      produtos: (catalog?.produtos ?? []).map(product => ({
        id: product.id,
        platform: product.platform,
        name: product.name ?? product.externalId,
        variables: product.variables ?? {},
      })),
      whatsappProvider: catalog?.whatsappProvider ?? 'meta',
    }
  }, [catalog, metaTemplates, metaTemplatesStatus, savedSnapshotsByStepKey, state.etapas])

  const problemas = useMemo(
    () => {
      const plano = planGraphSave(toApiGraphFlow(graphState))
      // Fila (cada bloco tem no máximo uma saída ligada em cadeia): exatamente a validação de sempre.
      if (plano.ok && plano.extra.schemaVersion === 1) return validateFlow(plano.flow, validationContext)
      return validateGraphFlow(
        graphState.grafo,
        plano.ok ? plano.flow : toApiFlow(graphState.base),
        validationContext,
      )
    },
    [graphState, validationContext],
  )

  // Rótulo dos blocos do quadro que não são etapas, para a lista de pontos a resolver.
  const rotulosDoQuadro = useMemo(() => {
    const mapa = new Map<string, string>()
    for (const no of graphState.grafo.nos) {
      if (no.tipo === 'espera') mapa.set(no.chave, 'Esperar')
      else if (no.tipo === 'condicao') mapa.set(no.chave, 'Pergunta')
    }
    return mapa
  }, [graphState.grafo])

  const { erros: errosCount, avisos: avisosCount } = useMemo(
    () => countProblems(problemas),
    [problemas],
  )

  const handleSave = useCallback(async () => {
    if (somenteLeitura || state.salvando || !state.sujo) return

    const apiFlow = toApiGraphFlow(graphState)
    const parsed = FlowSaveV2Schema.safeParse(apiFlow)
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]
      const msg =
        firstIssue?.message || 'Corrija os campos inválidos antes de salvar o rascunho.'
      dispatch({ type: 'ERRO_SALVAR', mensagem: msg })
      setLiveMessage(`Não foi possível salvar: ${msg}`)
      if (firstIssue?.path[0] === 'nome' || firstIssue?.path[0] === 'gatilho') {
        dispatch({ type: 'SELECIONAR', alvo: 'gatilho' })
      } else if (firstIssue?.path[0] === 'regras') {
        dispatch({ type: 'SELECIONAR', alvo: 'regras' })
      } else if (firstIssue?.path[0] === 'etapas' && state.etapas.length > 0) {
        const lastStep = state.etapas[state.etapas.length - 1]
        dispatch({ type: 'SELECIONAR', alvo: `mensagem:${lastStep.chave}` })
      }
      return
    }

    dispatch({ type: 'SALVANDO' })
    setSaveWarnings([])

    try {
      const response = await fetch(`/api/automacoes/${state.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed.data),
      })

      const payload = (await response.json().catch(() => ({}))) as Partial<AutomationSaveResponseDto> &
        ApiErrorPayload

      if (response.status === 409 && payload.codigo === 'REVISAO') {
        dispatch({ type: 'ERRO_SALVAR', mensagem: null })
        setConflictDialogOpen(true)
        setLiveMessage('Esta automação foi alterada em outra aba.')
        return
      }

      if (response.status === 409 && payload.codigo === 'NAO_EDITAVEL') {
        const msg = payload.error || 'Só rascunho pode ser editado nesta versão.'
        dispatch({ type: 'ERRO_SALVAR', mensagem: msg })
        setSomenteLeitura(true)
        setLiveMessage(msg)
        return
      }

      if (!response.ok || !payload.automacao) {
        const msg = payload.error || 'Não foi possível salvar o rascunho. Tente de novo.'
        dispatch({ type: 'ERRO_SALVAR', mensagem: msg })
        setLiveMessage(`Erro ao salvar: ${msg}`)
        return
      }

      setSavedSnapshotsByStepKey(extractSavedSummariesMap(payload.automacao))
      setSaveWarnings(Array.isArray(payload.avisos) ? payload.avisos : [])
      dispatch({
        type: 'GRAFO_SALVO',
        view: payload.automacao,
        grafo: payload.grafo ?? apiFlow.grafo,
        enviado: toApiFlow(graphState.base),
        grafoEnviado: apiFlow.grafo,
      })
      setLiveMessage('Rascunho salvo.')
    } catch {
      const msg = 'Erro de conexão ao salvar o rascunho. Tente novamente.'
      dispatch({ type: 'ERRO_SALVAR', mensagem: msg })
      setLiveMessage(msg)
    }
  }, [somenteLeitura, graphState])

  const showToast = useCallback((next: LifecycleToastData) => {
    setToast(next)
    setLiveMessage(next.texto)
  }, [])

  const dismissToast = useCallback(() => {
    setToast(null)
  }, [])

  const applyTransitionResult = useCallback(
    (payload: AutomationTransitionResponseDto, toastData: LifecycleToastData) => {
      dispatch({
        type: 'CARREGAR',
        view: payload.automacao,
        selecionar: null,
      })
      setSomenteLeitura(Boolean(payload.somenteLeitura))
      setMotor(payload.motor?.estado ?? null)
      setSavedSnapshotsByStepKey(extractSavedSummariesMap(payload.automacao))
      setSaveWarnings([])
      showToast(toastData)
      requestAnimationFrame(() => {
        statusBannerRef.current?.focus()
      })
    },
    [showToast],
  )

  const handleActivationDone = useCallback(
    (payload: AutomationTransitionResponseDto) => {
      const acaoAtual = activationAcao
      setActivationAcao(null)
      const motorDesligado = payload.motor?.estado !== 'ligado'
      const toastData: LifecycleToastData =
        acaoAtual === 'retomar'
          ? motorDesligado
            ? {
                tipo: 'aviso',
                texto:
                  'Automação retomada, mas o motor está desligado para esta empresa. Nada será enviado até ele ser ligado.',
              }
            : { tipo: 'sucesso', texto: 'Automação retomada.' }
          : motorDesligado
            ? {
                tipo: 'aviso',
                texto:
                  'Automação ativada, mas o motor está desligado para esta empresa. Nada será enviado até ele ser ligado.',
              }
            : { tipo: 'sucesso', texto: 'Automação ativada.' }

      applyTransitionResult(payload, toastData)
    },
    [activationAcao, applyTransitionResult],
  )

  const handleTransition = useCallback(
    async (acao: 'pausar' | 'arquivar') => {
      if (lifecycleBusy) return
      setLifecycleBusy(true)
      setLifecycleErro(null)

      try {
        const response = await fetch(`/api/automacoes/${state.id}/${acao}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ revisao: state.revisao }),
        })

        const payload = (await response.json().catch(() => ({}))) as Partial<AutomationTransitionResponseDto> &
          ApiErrorPayload

        if (!response.ok || !payload.automacao) {
          if (response.status === 409 && payload.codigo === 'REVISAO') {
            setLifecycleErro('Esta automação mudou. Recarregue a página.')
          } else if (response.status === 401 || response.status === 403) {
            setLifecycleErro('Você não tem permissão para alterar automações nesta empresa.')
          } else if (
            typeof payload.error === 'string' &&
            payload.error.trim().length > 0 &&
            payload.error.length <= 300
          ) {
            setLifecycleErro(payload.error.trim())
          } else {
            setLifecycleErro('Não foi possível concluir. Tente de novo.')
          }
          setLifecycleBusy(false)
          return
        }

        const transitionResult: AutomationTransitionResponseDto = {
          automacao: payload.automacao,
          problemas: Array.isArray(payload.problemas) ? payload.problemas : [],
          somenteLeitura: Boolean(payload.somenteLeitura),
          motor: payload.motor ?? { estado: motor ?? 'desligado' },
          ...(payload.limpezaPendente ? { limpezaPendente: true } : {}),
          ...(typeof payload.jobsCancelados === 'number'
            ? { jobsCancelados: payload.jobsCancelados }
            : {}),
        }

        const toastData: LifecycleToastData = transitionResult.limpezaPendente
          ? acao === 'pausar'
            ? {
                tipo: 'aviso',
                texto:
                  'Pausada. As mensagens agendadas continuam bloqueadas, porque a regra está pausada; a limpeza termina quando você retomar ou arquivar.',
              }
            : {
                tipo: 'aviso',
                texto:
                  'Arquivada. As mensagens agendadas continuam bloqueadas, porque a regra está arquivada; o motor descarta qualquer pendência.',
              }
          : acao === 'pausar'
            ? { tipo: 'sucesso', texto: 'Automação pausada.' }
            : { tipo: 'sucesso', texto: 'Automação arquivada.' }

        setConfirmDialog(null)
        setLifecycleErro(null)
        setLifecycleBusy(false)
        applyTransitionResult(transitionResult, toastData)
      } catch {
        setLifecycleErro('Não foi possível concluir. Tente de novo.')
        setLifecycleBusy(false)
      }
    },
    [applyTransitionResult, lifecycleBusy, motor, state.id, state.revisao],
  )

  // Bloqueio de saída com alterações não salvas (beforeunload)
  useEffect(() => {
    if (!state.sujo || somenteLeitura) return
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [somenteLeitura, state.sujo])

  // Trava de saída em navegação do próprio app (menu lateral, links) e no botão voltar do navegador.
  // O beforeunload acima só cobre fechar a aba e recarregar.
  const leavingRef = useRef(false)
  const sujoRef = useRef(false)
  useEffect(() => {
    sujoRef.current = state.sujo && !somenteLeitura
  }, [somenteLeitura, state.sujo])

  useEffect(() => {
    if (!state.sujo || somenteLeitura) return
    const handleClickCapture = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!anchor || (anchor.target && anchor.target !== '_self') || anchor.hasAttribute('download')) return
      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return
      const destino = `${url.pathname}${url.search}`
      if (destino === `${window.location.pathname}${window.location.search}`) return
      event.preventDefault()
      event.stopPropagation()
      setPendingLeaveHref(destino)
    }
    document.addEventListener('click', handleClickCapture, true)
    return () => document.removeEventListener('click', handleClickCapture, true)
  }, [somenteLeitura, state.sujo])

  // Botão voltar do navegador: uma única entrada-guarda no histórico por visita à tela. Voltar com
  // alterações pendentes abre o aviso; sem alterações, pula a guarda e sai de verdade.
  useEffect(() => {
    if (somenteLeitura) return
    const current = window.history.state as Record<string, unknown> | null
    if (!current?.automacaoGuarda) {
      window.history.pushState({ ...(current ?? {}), automacaoGuarda: true }, '', window.location.href)
    }
    const handlePopState = () => {
      if (leavingRef.current) return
      const landed = window.history.state as Record<string, unknown> | null
      if (landed?.automacaoGuarda) return
      if (!sujoRef.current) {
        leavingRef.current = true
        window.history.back()
        return
      }
      setPendingLeaveHref('__voltar__')
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [somenteLeitura])

  const cancelLeave = useCallback(() => {
    if (pendingLeaveHref === '__voltar__') {
      const current = window.history.state as Record<string, unknown> | null
      window.history.pushState({ ...(current ?? {}), automacaoGuarda: true }, '', window.location.href)
    }
    setPendingLeaveHref(null)
  }, [pendingLeaveHref])

  // Atalho Ctrl/Cmd + S
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void handleSave()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleSave])

  const handleSelectBlock = useCallback(
    (alvo: FlowFocusTarget | null) => {
      if (alvo === null) {
        dispatch({ type: 'SELECIONAR', alvo: null })
        return
      }
      // No quadro todo bloco (inclusive Esperar e Pergunta) é selecionado como "mensagem:<chave>".
      const destino: FlowFocusTarget = alvo.startsWith('espera:')
        ? `mensagem:${alvo.slice('espera:'.length)}`
        : alvo
      dispatch({ type: 'SELECIONAR', alvo: destino })
      if (isMobile) {
        lastOpenedMobileTargetRef.current = destino
        setMobileSheetOpen(true)
      }
    },
    [isMobile],
  )

  const handleMobileSheetOpenChange = useCallback((open: boolean) => {
    setMobileSheetOpen(open)
    if (!open && lastOpenedMobileTargetRef.current) {
      const targetToRestore = lastOpenedMobileTargetRef.current
      requestAnimationFrame(() => {
        focusTargetRef.current?.(targetToRestore)
      })
    }
  }, [])

  const handleAddGraphBlock = useCallback(
    (
      tipo: AddGraphKind,
      posicao: { x: number; y: number },
      ligarDe?: { de: string; saida: 'saida' | 'sim' | 'nao' },
    ) => {
      if (somenteLeitura) return
      const motivo = whyCannotAdd(graphState, tipo)
      if (motivo) {
        setLiveMessage(motivo)
        return
      }
      const chave = newGraphKey()
      dispatch({ type: 'GRAFO_ADICIONAR', tipo, chave, x: posicao.x, y: posicao.y, ligarDe })
      setLiveMessage('Bloco adicionado ao quadro.')
      if (isMobile) {
        lastOpenedMobileTargetRef.current = `mensagem:${chave}`
        setMobileSheetOpen(true)
      }
    },
    [graphState, isMobile, somenteLeitura],
  )

  const handleGraphAviso = useCallback((mensagem: string) => setLiveMessage(mensagem), [])

  const handleMoveStep = useCallback(
    (chave: string, direcao: -1 | 1) => {
      if (somenteLeitura) return
      const fromIndex = state.etapas.findIndex(step => step.chave === chave)
      if (fromIndex === -1) return
      const toIndex = fromIndex + direcao
      if (toIndex < 0 || toIndex >= state.etapas.length) return
      dispatch({ type: 'MOVER', chave, direcao })
      setLiveMessage(
        `${blockLabel(state.etapas, fromIndex)} movido para a posição ${toIndex + 1}.`,
      )
    },
    [somenteLeitura, state.etapas],
  )

  const handleConfirmDeleteStep = useCallback(() => {
    if (!deleteStepKey) return
    const keyToDelete = deleteStepKey
    const deletedIndex = state.etapas.findIndex(step => step.chave === keyToDelete)
    const remaining = state.etapas.filter(step => step.chave !== keyToDelete)
    const nextFocusTarget: FlowFocusTarget =
      remaining.length === 0
        ? 'regras'
        : `mensagem:${remaining[Math.min(Math.max(0, deletedIndex), remaining.length - 1)].chave}`

    dispatch({ type: 'GRAFO_APAGAR', chave: keyToDelete })
    setDeleteStepKey(null)
    setLiveMessage('Bloco apagado.')
    if (isMobile) {
      setMobileSheetOpen(false)
    }
    requestAnimationFrame(() => {
      focusTargetRef.current?.(nextFocusTarget)
    })
  }, [deleteStepKey, isMobile, state.etapas])

  const handleNavigateInternal = useCallback(
    (href: string) => {
      if (state.sujo && !somenteLeitura) {
        setPendingLeaveHref(href)
        return
      }
      router.push(href)
    },
    [router, somenteLeitura, state.sujo],
  )

  const handleChangeTrigger = useCallback(
    (parcial: Partial<Trigger>) => {
      dispatch({
        type: 'MUDAR_GATILHO',
        parcial,
        produtosCatalogo: catalog?.produtos,
      })
    },
    [catalog?.produtos],
  )

  const handleChangeRules = useCallback(
    (
      parcial: Partial<Omit<Rules, 'pararQuando'>> & {
        pararQuando?: Partial<Rules['pararQuando']>
      },
    ) => {
      dispatch({ type: 'MUDAR_REGRAS', parcial })
    },
    [],
  )

  const handleChangeWait = useCallback((chave: string, valor: number, unidade: WaitUnit) => {
    dispatch({ type: 'MUDAR_ESPERA', chave, valor, unidade })
  }, [])

  const handleChangeStep = useCallback((chave: string, parcial: StepPatch) => {
    dispatch({ type: 'MUDAR_ETAPA', chave, parcial })
  }, [])

  const handleChangeGraphWait = useCallback((chave: string, valor: number, unidade: WaitUnit) => {
    dispatch({ type: 'GRAFO_ESPERA', chave, valor, unidade })
  }, [])

  const handleChangeCondition = useCallback((chave: string, condicao: GraphCondition) => {
    dispatch({ type: 'GRAFO_CONDICAO', chave, condicao })
  }, [])

  if (loading) {
    return <EditorLoadingSkeleton />
  }

  if (notFound) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="Automações"
          title="Automação não encontrada"
          description="Esta automação não existe ou é de outra empresa."
          icon={<Workflow size={18} />}
        />
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <p className="text-body text-fg-muted">
            Verifique o endereço ou volte para a lista de automações da sua empresa.
          </p>
          <Link
            href="/automacoes"
            className="focus-ring inline-flex items-center justify-center gap-2 h-11 md:h-9 px-4 rounded-[var(--r-md)] border border-line-subtle bg-surface-inset text-sm font-medium text-fg hover:bg-surface-overlay transition-colors shrink-0"
          >
            <ArrowLeft size={15} aria-hidden="true" />
            <span>Voltar para a lista</span>
          </Link>
        </section>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="Automações"
          title="Automações de venda"
          icon={<Workflow size={18} />}
        />
        <section
          role="alert"
          className="rounded-2xl border border-rose-500/30 bg-surface-raised p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <AlertCircle size={20} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <h2 className="text-h3 text-fg font-semibold">Erro ao abrir o editor</h2>
              <p className="text-body text-fg-muted">{loadError}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Link
              href="/automacoes"
              className="focus-ring inline-flex items-center justify-center gap-1.5 h-11 md:h-9 px-3.5 rounded-[var(--r-md)] border border-line-subtle bg-surface-inset text-sm font-medium text-fg-muted hover:text-fg transition-colors"
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <span>Lista</span>
            </Link>
            <Button
              type="button"
              variant="outline"
              onClick={triggerReload}
              className="focus-ring h-11 md:h-9 cursor-pointer"
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>Tentar de novo</span>
            </Button>
          </div>
        </section>
      </div>
    )
  }

  const deleteStepIndex = deleteStepKey
    ? state.etapas.findIndex(step => step.chave === deleteStepKey)
    : -1
  const statusRotulo = (STATUS_LABELS[state.status]?.label ?? 'Arquivada').toLowerCase()

  return (
    <div className="space-y-5">
      {/* Região única aria-live para anúncios do editor (seção 3.5) */}
      <div role="status" aria-live="polite" className="sr-only">
        {liveMessage}
      </div>

      {/* Voltar para a lista */}
      <div>
        <Link
          href="/automacoes"
          onClick={event => {
            event.preventDefault()
            handleNavigateInternal('/automacoes')
          }}
          className="focus-ring inline-flex items-center gap-1.5 text-micro font-medium text-fg-muted hover:text-fg rounded-md py-1"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Voltar para Automações de venda</span>
        </Link>
      </div>

      <PageHeader
        eyebrow="Editor visual"
        title={state.nome.trim() || 'Automação sem nome'}
        icon={<Workflow size={18} />}
        actions={
          <div className="hidden lg:block">
            <SaveBar
              status={state.status}
              sujo={state.sujo}
              salvando={state.salvando}
              somenteLeitura={somenteLeitura}
              errosCount={errosCount}
              avisosCount={avisosCount}
              onSave={() => void handleSave()}
              onOpenProblems={() => setProblemsDialogOpen(true)}
              onActivate={() => setActivationAcao('ativar')}
              onPause={() => {
                setLifecycleErro(null)
                setConfirmDialog('pausar')
              }}
              onResume={() => setActivationAcao('retomar')}
              onArchive={() => {
                setLifecycleErro(null)
                setConfirmDialog('arquivar')
              }}
              lifecycleBusy={lifecycleBusy}
              sujoImpedeAtivar={state.sujo}
              variant="header"
            />
          </div>
        }
      />

      {/* Banner de status no modo somente leitura (recebe foco após transição) */}
      {state.status !== 'rascunho' ? (
        <div
          ref={statusBannerRef}
          role="status"
          tabIndex={-1}
          className={
            state.status === 'ativa'
              ? 'flex items-start gap-2.5 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 p-4 text-micro text-emerald-800 dark:text-emerald-200 outline-none focus-visible:ring-2 focus-visible:ring-ring'
              : 'flex items-start gap-2.5 rounded-2xl border border-amber-500/25 bg-amber-500/10 p-4 text-micro text-amber-800 dark:text-amber-200 outline-none focus-visible:ring-2 focus-visible:ring-ring'
          }
        >
          {state.status === 'ativa' ? (
            <PlayCircle
              size={16}
              className="shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5"
              aria-hidden="true"
            />
          ) : state.status === 'pausada' ? (
            <PauseCircle
              size={16}
              className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5"
              aria-hidden="true"
            />
          ) : (
            <Archive
              size={16}
              className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5"
              aria-hidden="true"
            />
          )}
          <span>
            {state.status === 'ativa'
              ? motor === 'ligado'
                ? 'Esta automação está ativa e aberta somente para leitura. Para parar de enviar, use Pausar.'
                : 'Esta automação está ativa e aberta somente para leitura. Use Pausar para interromper ou Arquivar para encerrar.'
              : state.status === 'pausada'
                ? motor === 'ligado'
                  ? 'Esta automação está pausada e aberta somente para leitura. Use Retomar para voltar a enviar ou Arquivar para encerrar.'
                  : 'Esta automação está pausada e aberta somente para leitura. Use Retomar para reativá-la ou Arquivar para encerrar.'
                : 'Esta automação está arquivada e aberta somente para leitura. Nenhum campo pode ser alterado.'}
          </span>
        </div>
      ) : null}

      {(state.status === 'ativa' || state.status === 'pausada') && motor && motor !== 'ligado' ? (
        <EngineBanner estado={motor} variant="editor" />
      ) : null}

      {shouldShowEditorPauseBanner(pausaGeral, state.status) ? (
        <PauseBanner variant="editor" />
      ) : null}

      {/* Erro de salvamento */}
      {state.erroSalvar ? (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 p-4 text-micro text-rose-800 dark:text-rose-200"
        >
          <AlertCircle size={16} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
          <span>{state.erroSalvar}</span>
        </div>
      ) : null}

      {/* Aviso não bloqueante da Meta após salvar */}
      {saveWarnings.includes('modelos_nao_conferidos') ? (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-2xl border border-amber-500/25 bg-amber-500/10 p-3.5 text-micro text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle size={15} className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" aria-hidden="true" />
          <span>
            O rascunho foi salvo, mas não foi possível conferir os modelos na Meta agora. Você pode
            salvar de novo quando a conexão com a Meta estiver ativa.
          </span>
        </div>
      ) : null}

      <AutomationTabs automacaoId={state.id} atual="fluxo" status={state.status} />

      {/* Grid principal: canvas à esquerda + painel lateral sticky à direita no desktop */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_420px] gap-6 items-start">
        <GraphCanvas
          grafo={graphState.grafo}
          etapas={state.etapas}
          evento={state.gatilho.evento}
          problemas={problemas}
          selecionado={state.selecionado}
          somenteLeitura={somenteLeitura}
          contadores={contadores}
          aviso={graphState.aviso}
          motivoNaoAdicionar={tipo => whyCannotAdd(graphState, tipo)}
          onSelect={handleSelectBlock}
          onMove={(chave, x, y) => dispatch({ type: 'GRAFO_MOVER', chave, x, y })}
          onConnect={(de, saida, para) => dispatch({ type: 'GRAFO_CONECTAR', de, saida, para })}
          onDisconnect={id => dispatch({ type: 'GRAFO_DESCONECTAR', id })}
          onAdd={handleAddGraphBlock}
          onRequestDelete={chave => setDeleteStepKey(chave)}
          onOrganizar={() => dispatch({ type: 'GRAFO_ORGANIZAR' })}
          onAviso={handleGraphAviso}
          onAvisoLimpar={() => dispatch({ type: 'GRAFO_AVISO_LIMPAR' })}
        />

        <aside
          aria-label="Configurações do bloco selecionado"
          className="hidden lg:block sticky top-4 max-h-[calc(100vh-2rem)] overflow-y-auto scroll-thin"
        >
          <GraphBlockPanel
            grafo={graphState.grafo}
            onChangeGraphWait={handleChangeGraphWait}
            onChangeCondition={handleChangeCondition}
            state={state}
            problemas={problemas}
            produtosCatalogo={catalog?.produtos ?? []}
            whatsappProvider={catalog?.whatsappProvider ?? 'meta'}
            metaConfigurada={catalog?.metaConfigurada ?? false}
            metaTemplates={metaTemplates}
            metaTemplatesStatus={metaTemplatesStatus}
            savedSnapshotsByStepKey={savedSnapshotsByStepKey}
            preview={preview}
            somenteLeitura={somenteLeitura}
            onRename={nome => dispatch({ type: 'RENOMEAR', nome })}
            onChangeTrigger={handleChangeTrigger}
            onChangeRules={handleChangeRules}
            onChangeWait={handleChangeWait}
            onChangeStep={handleChangeStep}
            onMoveStep={handleMoveStep}
            onRequestDeleteStep={chave => setDeleteStepKey(chave)}
            onNavigateInternal={handleNavigateInternal}
            statusRotulo={statusRotulo}
          />
        </aside>
      </div>

      {/* Barra fixa no rodapé no celular (< lg) */}
      <SaveBar
        status={state.status}
        sujo={state.sujo}
        salvando={state.salvando}
        somenteLeitura={somenteLeitura}
        errosCount={errosCount}
        avisosCount={avisosCount}
        onSave={() => void handleSave()}
        onOpenProblems={() => setProblemsDialogOpen(true)}
        onActivate={() => setActivationAcao('ativar')}
        onPause={() => {
          setLifecycleErro(null)
          setConfirmDialog('pausar')
        }}
        onResume={() => setActivationAcao('retomar')}
        onArchive={() => {
          setLifecycleErro(null)
          setConfirmDialog('arquivar')
        }}
        lifecycleBusy={lifecycleBusy}
        sujoImpedeAtivar={state.sujo}
        variant="mobile-sticky"
      />

      {/* Sheet inferior no celular (< lg), aberto apenas em viewport mobile */}
      <Sheet
        open={isMobile && mobileSheetOpen && state.selecionado !== null}
        onOpenChange={handleMobileSheetOpenChange}
        side="bottom"
        title={getGraphSelectedTitle(graphState)}
      >
        <div className="overflow-y-auto p-4 scroll-thin">
          <GraphBlockPanel
            grafo={graphState.grafo}
            onChangeGraphWait={handleChangeGraphWait}
            onChangeCondition={handleChangeCondition}
            state={state}
            problemas={problemas}
            produtosCatalogo={catalog?.produtos ?? []}
            whatsappProvider={catalog?.whatsappProvider ?? 'meta'}
            metaConfigurada={catalog?.metaConfigurada ?? false}
            metaTemplates={metaTemplates}
            metaTemplatesStatus={metaTemplatesStatus}
            savedSnapshotsByStepKey={savedSnapshotsByStepKey}
            preview={preview}
            somenteLeitura={somenteLeitura}
            onRename={nome => dispatch({ type: 'RENOMEAR', nome })}
            onChangeTrigger={handleChangeTrigger}
            onChangeRules={handleChangeRules}
            onChangeWait={handleChangeWait}
            onChangeStep={handleChangeStep}
            onMoveStep={handleMoveStep}
            onRequestDeleteStep={chave => setDeleteStepKey(chave)}
            onNavigateInternal={handleNavigateInternal}
            hideTitleHeader
            statusRotulo={statusRotulo}
          />
        </div>
      </Sheet>

      {/* Dialog com todos os pontos a resolver */}
      <Dialog open={problemsDialogOpen} onOpenChange={setProblemsDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Pontos a resolver e avisos</DialogTitle>
            <DialogDescription>
              Clique em qualquer item abaixo para ir direto ao bloco correspondente.
            </DialogDescription>
          </DialogHeader>

          {problemas.length === 0 ? (
            <p className="text-body text-fg-muted py-2">
              Nenhum ponto pendente neste fluxo.
            </p>
          ) : (
            <div className="max-h-[55vh] overflow-y-auto scroll-thin pr-1">
              <ProblemsList
                problemas={problemas}
                etapas={state.etapas}
                rotulos={rotulosDoQuadro}
                onSelectBlock={target => {
                  setProblemsDialogOpen(false)
                  handleSelectBlock(target)
                  requestAnimationFrame(() => {
                    focusTargetRef.current?.(target)
                  })
                }}
              />
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setProblemsDialogOpen(false)}
              className="h-11 md:h-9"
            >
              Fechar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog de conflito 409 REVISAO */}
      <Dialog open={conflictDialogOpen} onOpenChange={setConflictDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Esta automação foi alterada em outra aba</DialogTitle>
            <DialogDescription>
              Alguém salvou uma versão mais recente desta automação (ou ela foi salva em outra aba).
              Recarregue para ver a versão atual — suas alterações locais não salvas serão
              descartadas.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setConflictDialogOpen(false)}
              className="h-11 md:h-9"
            >
              Continuar editando
            </Button>
            <Button
              type="button"
              onClick={() => {
                setConflictDialogOpen(false)
                triggerReload()
              }}
              className="h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
            >
              Recarregar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog de confirmação para apagar mensagem */}
      <Dialog
        open={deleteStepKey !== null}
        onOpenChange={open => {
          if (!open) {
            const restoreKey = deleteStepKey
            setDeleteStepKey(null)
            if (restoreKey) {
              requestAnimationFrame(() => {
                focusTargetRef.current?.(`mensagem:${restoreKey}`)
              })
            }
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              Apagar {deleteStepIndex >= 0 ? blockLabel(state.etapas, deleteStepIndex) : 'este bloco'}?
            </DialogTitle>
            <DialogDescription>
              O tempo de espera ligado a este bloco também será removido do fluxo. Você ainda
              precisará salvar o rascunho para gravar a mudança.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                const restoreKey = deleteStepKey
                setDeleteStepKey(null)
                if (restoreKey) {
                  requestAnimationFrame(() => {
                    focusTargetRef.current?.(`mensagem:${restoreKey}`)
                  })
                }
              }}
              className="h-11 md:h-9"
            >
              Cancelar
            </Button>
            <Button
              type="button"
              onClick={handleConfirmDeleteStep}
              className="h-11 md:h-9 bg-rose-600 text-white hover:bg-rose-500 cursor-pointer"
            >
              Apagar bloco
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog de confirmação de saída com alterações não salvas */}
      <Dialog
        open={pendingLeaveHref !== null}
        onOpenChange={open => {
          if (!open) cancelLeave()
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Sair sem salvar?</DialogTitle>
            <DialogDescription>
              Você fez alterações que ainda não foram salvas. Se sair agora, essas mudanças serão
              perdidas.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={cancelLeave}
              className="h-11 md:h-9"
            >
              Continuar editando
            </Button>
            <Button
              type="button"
              onClick={() => {
                const targetHref = pendingLeaveHref
                setPendingLeaveHref(null)
                if (targetHref === '__voltar__') {
                  leavingRef.current = true
                  window.history.back()
                } else if (targetHref) {
                  leavingRef.current = true
                  router.push(targetHref)
                }
              }}
              className="h-11 md:h-9 bg-rose-600 text-white hover:bg-rose-500 cursor-pointer"
            >
              Sair sem salvar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ActivationDialog
        open={activationAcao !== null}
        acao={activationAcao ?? 'ativar'}
        automacaoId={state.id}
        pausaGeral={pausaGeral}
        onOpenChange={open => {
          if (!open) setActivationAcao(null)
        }}
        onDone={handleActivationDone}
      />

      <LifecycleConfirmDialog
        kind={confirmDialog ?? 'pausar'}
        statusAtual={state.status}
        open={confirmDialog !== null}
        busy={lifecycleBusy}
        erro={lifecycleErro}
        onOpenChange={open => {
          if (!open && !lifecycleBusy) {
            setConfirmDialog(null)
            setLifecycleErro(null)
          }
        }}
        onConfirm={() => {
          if (confirmDialog) void handleTransition(confirmDialog)
        }}
      />

      <LifecycleToast toast={toast} onDismiss={dismissToast} />
    </div>
  )
}
