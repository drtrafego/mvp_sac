'use client'

import { useState } from 'react'
import type { FollowupActivity } from '@/lib/followup-activity-server'
import type { FollowupActivityRow } from '@/lib/followup-activity'
import { followupStateLabel } from '@/lib/followup-activity'

const fmt = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo',
})

function when(iso: string | null): string {
  if (!iso) return 'sem data'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? 'sem data' : fmt.format(d)
}

function Block({ title, hint, total, rows, empty }: {
  title: string; hint: string; total: number; rows: FollowupActivityRow[]; empty: string
}) {
  return (
    <div className="rounded-[var(--r-md)] border border-line-subtle bg-surface-inset p-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-body font-semibold text-fg">{title}</h3>
        <span className="text-h2 text-fg num">{total}</span>
      </div>
      <p className="text-micro text-fg-subtle mt-0.5">{hint}</p>
      {rows.length === 0 ? (
        <p className="mt-3 text-body text-fg-muted">{empty}</p>
      ) : (
        <ul className="mt-3 max-h-72 divide-y divide-line-subtle overflow-y-auto">
          {rows.map((r, i) => (
            <li key={`${r.kind}-${r.leadId ?? r.phone}-${r.at}-${i}`} className="flex items-baseline justify-between gap-3 py-1.5 text-body">
              <span className="min-w-0 truncate text-fg">
                {r.name || r.phone || 'Contato sem nome'}
                <span className="text-fg-subtle"> · {r.label} · {followupStateLabel(r.state)}</span>
              </span>
              <span className="shrink-0 text-micro text-fg-subtle num">{when(r.at)}</span>
            </li>
          ))}
        </ul>
      )}
      {total > rows.length && (
        <p className="mt-2 text-micro text-fg-subtle">Mostrando {rows.length} de {total}.</p>
      )}
    </div>
  )
}

function rowKey(row: FollowupActivityRow): string {
  return row.eventId || `${row.kind}-${row.phone || ''}-${row.at || ''}-${row.label}`
}

function mergeHistory(previous: FollowupActivityRow[], next: FollowupActivityRow[]): FollowupActivityRow[] {
  const byKey = new Map(previous.map((row) => [rowKey(row), row]))
  for (const row of next) byKey.set(rowKey(row), row)
  return [...byKey.values()]
}

export function FollowupActivityList({ activity: initialActivity, agentSlug }: {
  activity: FollowupActivity
  agentSlug: string | null
}) {
  const [activity, setActivity] = useState(initialActivity)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  async function loadMoreHistory() {
    if (!activity.historicoNextCursor || loadingMore) return
    setLoadingMore(true)
    setLoadError(null)
    try {
      const query = new URLSearchParams({ legacyCursor: activity.historicoNextCursor })
      const response = await fetch(`/api/followup-activity?${query.toString()}`, { cache: 'no-store' })
      const data = await response.json()
      if (!response.ok || !data.activity) throw new Error(data.error || 'Não foi possível carregar o histórico.')
      setActivity((current) => ({
        ...data.activity,
        historico: mergeHistory(current.historico, data.activity.historico),
      }))
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Não foi possível carregar o histórico.')
    } finally {
      setLoadingMore(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-3 lg:grid-cols-3">
        <Block
          title="Na fila para enviar"
          hint="Mensagens de recuperação na fila; pendente e processando ficam separados do envio."
          total={activity.totals.fila}
          rows={activity.fila}
          empty="Nenhuma mensagem agendada agora."
        />
        <Block
          title="Retornos agendados"
          hint="Retornos ainda ativos no CRM, inclusive vencidos."
          total={activity.totals.retornos}
          rows={activity.retornos}
          empty="Nenhum retorno agendado."
        />
        <Block
          title="Toques enviados (7 dias)"
          hint="Registros de envio do bot; isso não é confirmação de entrega."
          total={activity.totals.enviados7d}
          rows={activity.enviados}
          empty="Nenhum toque enviado nos últimos 7 dias."
        />
      </div>
      {agentSlug && activity.legacyOk === false && (
        <p className="rounded-[var(--r-md)] border border-amber-500/30 bg-amber-500/10 p-3 text-body text-fg-muted">
          O histórico legado tipado da Nina ainda não está disponível nesta fonte. O painel não converte essa
          ausência em zero; os envios recentes acima continuam separados.
        </p>
      )}
      {agentSlug && activity.legacyOk === true && (
        <div className="space-y-2">
          <Block
            title="Histórico legado"
            hint="Follow-ups antigos registrados pelo motor legado; registrado como enviado não significa entregue."
            total={activity.totals.historico}
            rows={activity.historico}
            empty="Nenhum follow-up legado encontrado."
          />
          {activity.historicoNextCursor && (
            <button
              type="button"
              onClick={() => void loadMoreHistory()}
              disabled={loadingMore}
              className="focus-ring rounded-lg border border-line-default px-3 py-2 text-micro text-fg-muted hover:text-fg disabled:opacity-50"
            >
              {loadingMore ? 'Carregando histórico...' : `Carregar mais histórico (${activity.historico.length} de ${activity.totals.historico})`}
            </button>
          )}
          {loadError && <p role="alert" className="text-micro text-rose-200">{loadError}</p>}
        </div>
      )}
      {agentSlug && activity.centralOk === false && (
        <p className="rounded-[var(--r-md)] border border-amber-500/30 bg-amber-500/10 p-3 text-body text-fg-muted">
          Não consegui ler o histórico de envios do banco central dos agentes agora. O número de toques
          enviados pode estar menor que o real.
        </p>
      )}
      {agentSlug === 'gramadoplazza' && (
        <p className="text-micro text-fg-subtle">
          Gramado Plazza: o motor de follow-up roda no servidor da Gabi e hoje espelha aqui só o último
          toque enviado de cada pessoa. Os toques ainda por vir não aparecem nesta lista.
        </p>
      )}
      {agentSlug && agentSlug !== 'gramadoplazza' && (
        <p className="text-micro text-fg-subtle">
          O worker Hermes central não publica uma fila por pessoa no SAC: este painel mostra a configuração do
          bot e os envios registrados. “Na fila” e “retornos” acima são fontes SAC/CRM separadas.
        </p>
      )}
    </div>
  )
}
