'use client'

// Simulação por CAMINHOS (fatia 12). Cada pergunta do quadro abre dois caminhos (Sim e Não). Aqui cada caminho é uma linha que abre a
// mesma tabela de simulação de sempre. Nenhuma mensagem real é criada nem enviada.
import type { GraphSimulationResult } from '@/lib/automations/graph-simulation'
import { SimulationTable } from './simulation-table'

export interface GraphSimulationListProps {
  caminhos: GraphSimulationResult
}

function legendaMensagens(total: number): string {
  if (total === 0) return 'nenhuma mensagem'
  return total === 1 ? '1 mensagem' : `${total} mensagens`
}

export function GraphSimulationList({ caminhos }: GraphSimulationListProps) {
  return (
    <div className="space-y-2.5">
      <ul className="space-y-1 text-micro text-fg-muted">
        {caminhos.notas.map(nota => (
          <li key={nota}>{nota}</li>
        ))}
      </ul>
      <div className="space-y-2">
        {caminhos.caminhos.map((caminho, indice) => (
          <details
            key={caminho.id}
            open={indice === 0}
            className="rounded-xl border border-line-subtle bg-surface-raised"
          >
            <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 px-3.5 py-2 text-body font-semibold text-fg">
              <span className="min-w-0 truncate">{caminho.rotulo}</span>
              <span className="shrink-0 text-micro font-normal text-fg-muted">{legendaMensagens(caminho.mensagens)}</span>
            </summary>
            <div className="border-t border-line-subtle p-3">
              {caminho.erro ? (
                <p className="text-micro text-amber-800 dark:text-amber-200">{caminho.erro}</p>
              ) : caminho.simulacao ? (
                <SimulationTable simulacao={caminho.simulacao} />
              ) : (
                <p className="text-micro text-fg-muted">Este caminho não envia nada.</p>
              )}
            </div>
          </details>
        ))}
      </div>
    </div>
  )
}
