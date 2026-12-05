import Link from 'next/link'

/** Uses counts already loaded by the dashboard; no extra request or invented KPI. */
export function DashboardFocus({ awaiting, pendingMessages, checkout = false }: { awaiting: number; pendingMessages: number; checkout?: boolean }) {
  return <section className="dashboard-focus" aria-label="Acesso à operação de hoje">
    <div className="dashboard-focus-secondary">{!checkout && <div><span>Aguardando atendimento</span><strong>{awaiting}</strong><Link href="/inbox">Abrir conversas ↗</Link></div>}<div><span>Mensagens pendentes</span><strong>{pendingMessages}</strong><Link href="/operacao">Ver fila de envio ↗</Link></div></div>
  </section>
}
