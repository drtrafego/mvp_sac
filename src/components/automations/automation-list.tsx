'use client'

import { useEffect, useId, useState } from 'react'
import Link from 'next/link'
import {
  AlertCircle,
  ExternalLink,
  KeyRound,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Workflow,
} from 'lucide-react'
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
import type {
  AutomationCounterDto,
  AutomationCountersResponse,
} from '@/lib/automations/history-types'
import type { CountersLoadState } from './automation-counters'
import { EngineBanner } from './engine-banner'
import { PauseBanner, readPausaGeralFromMotor, shouldShowListPauseBanner } from './pause-banner'
import { AutomationListCard } from './list-card'
import { NewAutomationDialog } from './new-automation-dialog'
import type {
  ApiErrorPayload,
  AutomationListItemDto,
  AutomationListResponseDto,
  EngineState,
  LegacySequenceSummaryDto,
} from './types'

export const AUTOMATION_LIST_EMPTY_EXAMPLE =
  'Ex.: avisar quando o boleto é gerado, mandar outra mensagem 1 dia depois e parar quando pagar.'

export function AutomationListEmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    <section className="rounded-2xl border border-line-subtle bg-surface-raised p-8 text-center space-y-4">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-violet-500/10 border border-violet-500/20 text-violet-700 dark:text-violet-300">
        <Workflow size={22} aria-hidden="true" />
      </div>
      <div className="space-y-1.5 max-w-xl mx-auto">
        <h2 className="text-h2 text-fg font-semibold">Nenhuma automação ainda</h2>
        <p className="text-body text-fg-muted">{AUTOMATION_LIST_EMPTY_EXAMPLE}</p>
      </div>
      <div>
        <Button
          type="button"
          onClick={onCreate}
          className="focus-ring h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
        >
          <Plus size={15} aria-hidden="true" />
          <span>Criar a primeira</span>
        </Button>
      </div>
    </section>
  )
}

function LoadingSkeletonGrid() {
  return (
    <div
      className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4"
      aria-busy="true"
      aria-label="Carregando automações"
    >
      {Array.from({ length: 3 }).map((_, index) => (
        <div
          key={index}
          className="rounded-2xl border border-line-subtle bg-surface-raised p-5 space-y-4 animate-pulse"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-2 flex-1">
              <div className="flex gap-2">
                <div className="h-4 w-16 rounded-full bg-surface-inset" />
                <div className="h-4 w-14 rounded-full bg-surface-inset" />
              </div>
              <div className="h-5 w-3/4 rounded bg-surface-inset" />
            </div>
            <div className="flex gap-1.5">
              <div className="h-9 w-9 rounded-xl bg-surface-inset" />
              <div className="h-9 w-9 rounded-xl bg-surface-inset" />
            </div>
          </div>
          <div className="space-y-2">
            <div className="h-3.5 w-full rounded bg-surface-inset" />
            <div className="h-3.5 w-2/3 rounded bg-surface-inset" />
          </div>
          <div className="pt-3 border-t border-line-subtle flex justify-between">
            <div className="h-3 w-28 rounded bg-surface-inset" />
            <div className="h-3 w-20 rounded bg-surface-inset" />
          </div>
        </div>
      ))}
    </div>
  )
}

export function AutomationList() {
  const showArchivedId = useId()

  const [automacoes, setAutomacoes] = useState<AutomationListItemDto[]>([])
  const [fluxosAntigos, setFluxosAntigos] = useState<LegacySequenceSummaryDto[]>([])
  const [motor, setMotor] = useState<EngineState | null>(null)
  const [pausaGeral, setPausaGeral] = useState(false)
  const [mostrarArquivadas, setMostrarArquivadas] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const [loading, setLoading] = useState(true)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [newDialogOpen, setNewDialogOpen] = useState(false)

  const [archiveTarget, setArchiveTarget] = useState<AutomationListItemDto | null>(null)
  const [archiving, setArchiving] = useState(false)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [liveAnnouncement, setLiveAnnouncement] = useState('')
  const [contadores, setContadores] = useState<Record<number, AutomationCounterDto>>({})
  const [contadoresEstado, setContadoresEstado] = useState<CountersLoadState>('carregando')
  const [contadoresDias, setContadoresDias] = useState(7)

  function triggerReload(nextIncludeArchived?: boolean) {
    setLoading(true)
    setErrorMessage(null)
    setContadoresEstado('carregando')
    if (nextIncludeArchived !== undefined) {
      setMostrarArquivadas(nextIncludeArchived)
    } else {
      setReloadToken(current => current + 1)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    let active = true

    async function runFetch() {
      try {
        const url = mostrarArquivadas ? '/api/automacoes?arquivadas=1' : '/api/automacoes'
        const response = await fetch(url, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })

        const payload = (await response.json().catch(() => ({}))) as Partial<AutomationListResponseDto> &
          ApiErrorPayload

        if (!active) return

        if (!response.ok) {
          setErrorMessage(
            payload.error || 'Não foi possível carregar as automações agora.',
          )
          setLoading(false)
          return
        }

        setAutomacoes(Array.isArray(payload.automacoes) ? payload.automacoes : [])
        setFluxosAntigos(Array.isArray(payload.fluxosAntigos) ? payload.fluxosAntigos : [])
        setMotor(payload.motor?.estado ?? null)
        setPausaGeral(readPausaGeralFromMotor(payload.motor))
        setLoading(false)
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return
        setErrorMessage('Não foi possível conectar ao servidor. Tente de novo em instantes.')
        setLoading(false)
      }
    }

    void runFetch()
    return () => {
      active = false
      controller.abort()
    }
  }, [mostrarArquivadas, reloadToken])

  useEffect(() => {
    if (!automacoes.some(item => item.status !== 'rascunho')) return

    const controller = new AbortController()
    let active = true

    async function runFetchCounters() {
      try {
        const response = await fetch('/api/automacoes/contadores?periodo=7d', {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })

        const payload = (await response
          .json()
          .catch(() => ({}))) as Partial<AutomationCountersResponse>

        if (!active) return

        if (!response.ok || !Array.isArray(payload.contadores)) {
          setContadoresEstado('erro')
          return
        }

        const nextMap: Record<number, AutomationCounterDto> = {}
        for (const entry of payload.contadores) {
          if (typeof entry?.automacaoId === 'number') {
            nextMap[entry.automacaoId] = entry
          }
        }

        setContadores(nextMap)
        setContadoresDias(typeof payload.janela?.dias === 'number' ? payload.janela.dias : 7)
        setContadoresEstado('ok')
      } catch (error) {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return
        setContadoresEstado('erro')
      }
    }

    void runFetchCounters()
    return () => {
      active = false
      controller.abort()
    }
  }, [automacoes, reloadToken])

  const temNaoRascunho = automacoes.some(item => item.status !== 'rascunho')

  async function handleConfirmArchive() {
    if (!archiveTarget) return
    setArchiving(true)
    setArchiveError(null)

    try {
      const response = await fetch(`/api/automacoes/${archiveTarget.id}/arquivar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })

      const payload = (await response.json().catch(() => ({}))) as ApiErrorPayload

      if (!response.ok) {
        setArchiveError(
          payload.error || 'Não foi possível arquivar esta automação. Tente de novo.',
        )
        setArchiving(false)
        return
      }

      const archivedName = archiveTarget.nome
      setArchiveTarget(null)
      setArchiving(false)
      setLiveAnnouncement(`Automação "${archivedName}" arquivada.`)
      triggerReload()
    } catch {
      setArchiveError('Erro de conexão ao arquivar. Tente de novo.')
      setArchiving(false)
    }
  }

  return (
    <div className="space-y-6">
      <div role="status" aria-live="polite" className="sr-only">
        {liveAnnouncement}
      </div>

      <PageHeader
        eyebrow="Automações"
        title="Automações de venda"
        description="Mensagens automáticas quando acontece algo numa compra: boleto gerado, Pix, carrinho, compra aprovada."
        icon={<Workflow size={18} />}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/automacoes/produtos"
              className="focus-ring inline-flex items-center justify-center gap-2 h-11 md:h-9 px-3.5 rounded-[var(--r-md)] border border-line-subtle bg-surface-raised text-sm font-medium text-fg hover:bg-surface-inset transition-colors"
            >
              <Package size={15} aria-hidden="true" />
              <span>Produtos e variáveis</span>
            </Link>

            <Link
              href="/automacoes/api"
              className="focus-ring inline-flex items-center justify-center gap-2 h-11 md:h-9 px-3.5 rounded-[var(--r-md)] border border-line-subtle bg-surface-raised text-sm font-medium text-fg hover:bg-surface-inset transition-colors"
            >
              <KeyRound size={15} aria-hidden="true" />
              <span>API de eventos</span>
            </Link>

            <Button
              type="button"
              onClick={() => setNewDialogOpen(true)}
              className="focus-ring h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
            >
              <Plus size={15} aria-hidden="true" />
              <span>Nova automação</span>
            </Button>
          </div>
        }
      />

      {/* Barra de filtro simples */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label
          htmlFor={showArchivedId}
          className="inline-flex items-center gap-2.5 min-h-11 md:min-h-9 px-3 py-1.5 rounded-xl border border-line-subtle bg-surface-raised text-micro text-fg-muted hover:text-fg cursor-pointer select-none transition-colors"
        >
          <input
            id={showArchivedId}
            type="checkbox"
            checked={mostrarArquivadas}
            onChange={e => triggerReload(e.target.checked)}
            className="h-4 w-4 rounded border-line-default text-brand-solid focus:ring-brand-solid cursor-pointer"
          />
          <span>Mostrar arquivadas</span>
        </label>

        {!loading && !errorMessage ? (
          <p className="text-micro text-fg-subtle">
            {automacoes.length === 0
              ? 'Nenhuma automação exibida'
              : automacoes.length === 1
                ? '1 automação'
                : `${automacoes.length} automações`}
          </p>
        ) : null}
      </div>

      {!loading &&
      !errorMessage &&
      motor !== null &&
      motor !== 'ligado' &&
      automacoes.some(item => item.status === 'ativa') ? (
        <EngineBanner estado={motor} variant="lista" />
      ) : null}

      {!loading && !errorMessage && shouldShowListPauseBanner(pausaGeral, automacoes.map(item => item.status)) ? (
        <PauseBanner variant="lista" />
      ) : null}

      {/* Estados principais: carregando / erro / vazio / lista */}
      {loading ? (
        <LoadingSkeletonGrid />
      ) : errorMessage ? (
        <section
          role="alert"
          className="rounded-2xl border border-rose-500/30 bg-surface-raised p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <AlertCircle size={20} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <h2 className="text-h3 text-fg font-semibold">
                Não foi possível carregar as automações
              </h2>
              <p className="text-body text-fg-muted">{errorMessage}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={() => triggerReload()}
            className="focus-ring h-11 md:h-9 shrink-0 cursor-pointer"
          >
            <RefreshCw size={14} aria-hidden="true" />
            <span>Tentar de novo</span>
          </Button>
        </section>
      ) : automacoes.length === 0 ? (
        <AutomationListEmptyState onCreate={() => setNewDialogOpen(true)} />
      ) : (
        <section aria-label="Lista de automações de venda">
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {automacoes.map(item => (
              <AutomationListCard
                key={item.id}
                automacao={item}
                busy={archiving && archiveTarget?.id === item.id}
                contadores={contadores[item.id] ?? null}
                contadoresEstado={temNaoRascunho ? contadoresEstado : 'ok'}
                contadoresDias={contadoresDias}
                onArchive={target => {
                  setArchiveError(null)
                  setArchiveTarget(target)
                }}
              />
            ))}
          </div>
        </section>
      )}

      {/* Fluxos antigos (somente leitura) */}
      {!loading && !errorMessage && fluxosAntigos.length > 0 ? (
        <section className="space-y-3 pt-4 border-t border-line-subtle">
          <div className="space-y-1">
            <h2 className="text-h2 text-fg font-semibold">
              Fluxos configurados pela equipe (somente leitura)
            </h2>
            <p className="text-micro text-fg-muted">
              Estes fluxos continuam funcionando normalmente nas telas antigas de recuperação.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {fluxosAntigos.map((fluxo, index) => (
              <div
                key={`${fluxo.tipo}-${fluxo.nome}-${index}`}
                className="rounded-2xl border border-line-subtle bg-surface-inset/70 p-4 flex items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[9px] uppercase font-bold px-2 py-0.5 rounded-full bg-surface-raised text-fg-subtle border border-line-subtle">
                      Somente leitura
                    </span>
                    <span className="text-[9px] uppercase font-bold px-2 py-0.5 rounded-full bg-sky-500/10 text-sky-700 dark:text-sky-300 border border-sky-500/20">
                      {fluxo.tipo}
                    </span>
                  </div>
                  <p className="text-body font-semibold text-fg truncate" title={fluxo.nome}>
                    {fluxo.nome}
                  </p>
                  <p className="text-micro text-fg-subtle">
                    {fluxo.mensagens === 1
                      ? '1 mensagem ativa'
                      : `${fluxo.mensagens} mensagens ativas`}
                    {fluxo.filtroProduto ? ` · Filtro: ${fluxo.filtroProduto}` : ''}
                  </p>
                </div>

                {fluxo.href ? (
                  <Link
                    href={fluxo.href}
                    className="focus-ring inline-flex items-center gap-1 shrink-0 min-h-11 md:min-h-9 px-3 rounded-xl border border-line-subtle bg-surface-raised text-micro font-medium text-fg-muted hover:text-fg transition-colors"
                  >
                    <span>Ver</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </Link>
                ) : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <NewAutomationDialog open={newDialogOpen} onOpenChange={setNewDialogOpen} />

      <Dialog
        open={archiveTarget !== null}
        onOpenChange={open => {
          if (!open && !archiving) {
            setArchiveTarget(null)
            setArchiveError(null)
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Arquivar automação?</DialogTitle>
            <DialogDescription>
              {archiveTarget
                ? `A automação "${archiveTarget.nome}" sairá da lista principal e ficará aberta apenas para leitura. Nesta versão ainda não é possível desarquivar.`
                : ''}
            </DialogDescription>
          </DialogHeader>

          {archiveError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-700 dark:text-rose-300"
            >
              <AlertCircle size={15} className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5" aria-hidden="true" />
              <span>{archiveError}</span>
            </div>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setArchiveTarget(null)
                setArchiveError(null)
              }}
              disabled={archiving}
              className="h-11 md:h-9"
            >
              Cancelar
            </Button>
            <Button
              type="button"
              onClick={() => void handleConfirmArchive()}
              disabled={archiving}
              className="h-11 md:h-9 bg-rose-600 text-white hover:bg-rose-500 cursor-pointer"
            >
              {archiving ? (
                <>
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  Arquivando...
                </>
              ) : (
                'Arquivar'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
