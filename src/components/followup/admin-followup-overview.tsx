'use client'

import { useEffect, useState } from 'react'
import type { FollowupActivity } from '@/lib/followup-activity-server'
import { followupStateLabel, type FollowupActivityRow } from '@/lib/followup-activity'

type CompanyRow = {
  company: { id: number; name: string; slug: string }
  agentSlug: string | null
  enabled: boolean
  isSharedDbConnected: boolean
  activity: FollowupActivity
}

function when(iso: string | null): string {
  if (!iso) return 'sem data'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return 'sem data'
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
  }).format(date)
}

function sourceLabel(source: FollowupActivityRow['source']): string {
  if (source === 'central') return 'Hermes central'
  if (source === 'legacy') return 'Hermes legado'
  return 'SAC/CRM'
}

function ActivityRow({ row }: { row: FollowupActivityRow }) {
  return (
    <li className="grid gap-1 border-t border-line-subtle py-2 text-micro sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center sm:gap-3">
      <span className="min-w-0 truncate text-fg">
        {row.name || row.phone || 'Contato sem identificação'}
        <span className="text-fg-subtle"> · {row.label}</span>
      </span>
      <span className="text-fg-muted">{followupStateLabel(row.state)} · {sourceLabel(row.source)}</span>
      <span className="num text-fg-subtle">{when(row.at)}</span>
    </li>
  )
}

export function AdminFollowupOverview() {
  const [rows, setRows] = useState<CompanyRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loadingHistory, setLoadingHistory] = useState<number | null>(null)

  async function load() {
    setLoading(true)
    setError(null)
    try {
      const response = await fetch('/api/admin/followup-activity', { cache: 'no-store' })
      const data = await response.json()
      if (!response.ok || !Array.isArray(data.rows)) throw new Error(data.error || 'Não foi possível ler os follow-ups.')
      setRows(data.rows)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível ler os follow-ups.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void load() }, [])

  async function loadMoreHistory(companyId: number, cursor: string) {
    if (loadingHistory !== null) return
    setLoadingHistory(companyId)
    try {
      const query = new URLSearchParams({ companyId: String(companyId), legacyCursor: cursor })
      const response = await fetch(`/api/admin/followup-activity?${query.toString()}`, { cache: 'no-store' })
      const data = await response.json()
      if (!response.ok || !Array.isArray(data.rows) || !data.rows[0]) throw new Error(data.error || 'Não foi possível carregar o histórico.')
      const nextRow = data.rows[0] as CompanyRow
      setRows((current) => current.map((row) => {
        if (row.company.id !== companyId) return row
        const byId = new Map(row.activity.historico.map((item) => [item.eventId || `${item.phone}-${item.at}`, item]))
        for (const item of nextRow.activity.historico) byId.set(item.eventId || `${item.phone}-${item.at}`, item)
        return { ...row, activity: { ...nextRow.activity, historico: [...byId.values()] } }
      }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível carregar o histórico.')
    } finally {
      setLoadingHistory(null)
    }
  }

  return (
    <section className="rounded-2xl border border-line-subtle bg-surface-panel p-5 shadow-xs space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-h3 text-fg font-bold">Follow-ups por empresa e bot</h2>
          <p className="text-micro text-fg-subtle mt-1">
            Leitura somente leitura: fontes SAC/CRM e histórico Hermes por empresa. Enviado não significa entregue.
          </p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading} className="focus-ring rounded-lg border border-line-default px-3 py-2 text-micro text-fg-muted hover:text-fg disabled:opacity-50">
          {loading ? 'Lendo...' : 'Atualizar leitura'}
        </button>
      </div>

      {error && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-200">{error}</p>}
      {loading && !rows.length && <p className="text-body text-fg-muted">Lendo os tenants...</p>}
      {!loading && !error && rows.length === 0 && <p className="text-body text-fg-muted">Nenhuma empresa encontrada.</p>}

      <div className="space-y-2">
        {rows.map((row) => {
          const active = [...row.activity.fila, ...row.activity.retornos]
          const history = row.activity.enviados
          const legacyHistory = row.activity.historico
          const legacySummary = row.agentSlug && row.activity.legacyOk === false
            ? 'legado indisponível'
            : `legado ${row.activity.totals.historico}`
          return (
            <details key={row.company.id} className="rounded-xl border border-line-subtle bg-surface-inset px-3 open:bg-surface-panel">
              <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 py-3 text-body">
                <span className="font-semibold text-fg">{row.company.name}</span>
                <span className="font-mono text-micro text-fg-subtle">/{row.company.slug}</span>
                <span className="text-micro text-fg-muted">bot: {row.agentSlug || 'sem motor mapeado'}</span>
                <span className={row.enabled ? 'text-micro text-emerald-300' : 'text-micro text-amber-200'}>{row.enabled ? 'ativo' : 'pausado/inativo'}</span>
                <span className="ml-auto text-micro text-fg-muted">SAC/CRM ativos {active.length} · enviados 7d {row.activity.totals.enviados7d} · {legacySummary}</span>
              </summary>
              <div className="pb-3">
                {!row.isSharedDbConnected && row.agentSlug && <p className="mb-2 text-micro text-amber-200">Banco central indisponível nesta leitura; não converter isso em zero.</p>}
                {row.agentSlug && row.activity.legacyOk === false && <p className="mb-2 text-micro text-amber-200">Histórico legado tipado indisponível nesta leitura; não converter isso em zero.</p>}
                {row.agentSlug === 'gramadoplazza' && <p className="mb-2 text-micro text-fg-subtle">Gramado usa worker próprio; este painel mostra os registros espelhados no SAC e o histórico central disponível.</p>}
                {row.agentSlug && row.agentSlug !== 'gramadoplazza' && <p className="mb-2 text-micro text-fg-subtle">O worker Hermes central não expõe uma fila por pessoa; zero em SAC/CRM não prova que não haja contato aguardando no worker. O histórico abaixo é somente de envios registrados.</p>}
                {active.length > 0 && <div><p className="mb-1 text-label uppercase text-fg-subtle">Ativos</p><ul>{active.map((item, index) => <ActivityRow key={`a-${item.leadId}-${item.at}-${index}`} row={item} />)}</ul></div>}
                {history.length > 0 && <div className={active.length > 0 ? 'mt-3' : ''}><p className="mb-1 text-label uppercase text-fg-subtle">Histórico recente</p><ul>{history.map((item, index) => <ActivityRow key={`h-${item.leadId}-${item.phone}-${item.at}-${index}`} row={item} />)}</ul></div>}
                {legacyHistory.length > 0 && <div className={active.length > 0 || history.length > 0 ? 'mt-3' : ''}><p className="mb-1 text-label uppercase text-fg-subtle">Histórico legado</p><ul>{legacyHistory.map((item, index) => <ActivityRow key={`l-${item.leadId}-${item.eventId || item.phone}-${item.at}-${index}`} row={item} />)}</ul></div>}
                {row.activity.legacyOk === true && row.activity.historicoNextCursor && <button
                  type="button"
                  onClick={() => void loadMoreHistory(row.company.id, row.activity.historicoNextCursor!)}
                  disabled={loadingHistory === row.company.id}
                  className="mt-3 focus-ring rounded-lg border border-line-default px-3 py-2 text-micro text-fg-muted hover:text-fg disabled:opacity-50"
                >
                  {loadingHistory === row.company.id ? 'Carregando histórico...' : `Carregar mais histórico (${legacyHistory.length} de ${row.activity.totals.historico})`}
                </button>}
                {!active.length && !history.length && !legacyHistory.length && row.activity.legacyOk !== false && <p className="text-body text-fg-muted">Nenhum registro nesta fonte para o período lido.</p>}
              </div>
            </details>
          )
        })}
      </div>
    </section>
  )
}
