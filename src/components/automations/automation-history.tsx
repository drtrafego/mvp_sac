'use client'

import Link from 'next/link'
import { ArrowLeft, Workflow } from 'lucide-react'
import type { AutomationStatus } from '@/lib/automations/catalog'
import type { EngineStatus } from '@/lib/automations/engine-status'
import type { HistoryPeriodo, HistorySituacao } from '@/lib/automations/history-types'
import { PageHeader } from '@/components/ui/page-header'
import { AutomationTabs } from './automation-tabs'
import { EngineBanner } from './engine-banner'
import { HistoryFilters } from './history-filters'
import { HistoryList } from './history-list'
import {
  HISTORY_DEFAULT_FILTERS,
  useAutomationHistory,
  type HistoryState,
} from './use-automation-history'

export function shouldShowHistoryEngineBanner(
  status: AutomationStatus | null,
  engineState: EngineStatus | null,
): boolean {
  if (status !== 'ativa' && status !== 'pausada') return false
  return engineState !== null && engineState !== 'ligado'
}

export function hasActiveHistoryFilters(
  situacao: HistorySituacao,
  periodo: HistoryPeriodo,
): boolean {
  return (
    situacao !== HISTORY_DEFAULT_FILTERS.situacao ||
    periodo !== HISTORY_DEFAULT_FILTERS.periodo
  )
}

export interface AutomationHistoryViewProps {
  automacaoId: number
  state: HistoryState
  onSituacao: (situacao: HistorySituacao) => void
  onPeriodo: (periodo: HistoryPeriodo) => void
  onLimparFiltros: () => void
  onRecarregar: () => void
  onCarregarMais: () => void
}

export function AutomationHistoryView({
  automacaoId,
  state,
  onSituacao,
  onPeriodo,
  onLimparFiltros,
  onRecarregar,
  onCarregarMais,
}: AutomationHistoryViewProps) {
  if (state.fase === 'erro' && state.naoEncontrada) {
    return (
      <div className="space-y-6 pb-6">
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

  const statusAutomacao = state.automacao?.status ?? null
  const motorEstado = state.motor?.estado ?? null
  const showEngineBanner = shouldShowHistoryEngineBanner(statusAutomacao, motorEstado)
  const filtrosAtivos = hasActiveHistoryFilters(state.filtros.situacao, state.filtros.periodo)

  return (
    <div className="space-y-5 pb-6">
      {state.fase === 'pronto' && state.itens.length === 0 ? (
        <div role="status" aria-live="polite" className="sr-only">
          Nenhum item
        </div>
      ) : null}

      <div>
        <Link
          href="/automacoes"
          className="focus-ring inline-flex items-center gap-1.5 h-11 md:h-auto text-micro font-medium text-fg-muted hover:text-fg rounded-md py-1"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Voltar para Automações de venda</span>
        </Link>
      </div>

      <PageHeader
        eyebrow="Histórico"
        title={state.automacao?.nome?.trim() || 'Automação'}
        description="Tudo o que esta automação agendou, enviou, cancelou ou bloqueou, com o motivo."
        icon={<Workflow size={18} />}
      />

      <AutomationTabs automacaoId={automacaoId} atual="historico" status={statusAutomacao} />

      {showEngineBanner ? <EngineBanner estado={motorEstado} variant="editor" /> : null}

      <HistoryFilters
        situacao={state.filtros.situacao}
        periodo={state.filtros.periodo}
        resumo={state.resumo}
        desabilitado={state.fase === 'carregando'}
        onSituacao={onSituacao}
        onPeriodo={onPeriodo}
        onAtualizar={onRecarregar}
        atualizando={state.fase === 'carregando'}
      />

      <HistoryList
        itens={state.itens}
        fase={state.fase}
        maisFase={state.maisFase}
        temMais={state.temMais}
        erro={state.erro}
        filtrosAtivos={filtrosAtivos}
        statusAutomacao={statusAutomacao}
        onCarregarMais={onCarregarMais}
        onRecarregar={onRecarregar}
        onLimparFiltros={onLimparFiltros}
        novoPrimeiroId={state.novoPrimeiroId}
      />
    </div>
  )
}

export interface AutomationHistoryProps {
  automacaoId: number
}

export function AutomationHistory({ automacaoId }: AutomationHistoryProps) {
  const { state, setSituacao, setPeriodo, limparFiltros, recarregar, carregarMais } =
    useAutomationHistory(automacaoId)

  return (
    <AutomationHistoryView
      automacaoId={automacaoId}
      state={state}
      onSituacao={setSituacao}
      onPeriodo={setPeriodo}
      onLimparFiltros={limparFiltros}
      onRecarregar={recarregar}
      onCarregarMais={carregarMais}
    />
  )
}
