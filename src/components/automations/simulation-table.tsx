'use client'

import { useState } from 'react'
import { formatDurationPtBr } from '@/lib/automations/mapping'
import type {
  SimulatedSend,
  SimulationResult,
  SimulationScenario,
} from '@/lib/automations/simulation'
import { cn } from '@/lib/utils'

export interface SimulationTableProps {
  simulacao: SimulationResult
}

function getDelaySituationLabel(envio: SimulatedSend): string {
  if (!envio.adiado) return 'No horário'
  if (envio.motivoAdiamento === 'fora_do_horario') {
    return 'Adiado: fora do horário de envio'
  }
  if (envio.motivoAdiamento === 'limite_24h') {
    return 'Adiado: limite por contato em 24 horas'
  }
  if (envio.motivoAdiamento === 'intervalo_minimo') {
    return 'Adiado: intervalo mínimo entre mensagens'
  }
  return 'Adiado'
}

function formatSnippet(texto: string): string {
  const normalized = texto.replace(/\s+/g, ' ').trim()
  if (!normalized) return 'Sem texto disponível'
  if (normalized.length <= 80) return normalized
  return `${normalized.slice(0, 80).trimEnd()}...`
}

function formatBeyondHorizon(count: number): string {
  if (count === 1) return '+1 mensagem depois de 7 dias, não listada.'
  return `+${count} mensagens depois de 7 dias, não listadas.`
}

function SituationCell({ envio }: { envio: SimulatedSend }) {
  const situationLabel = getDelaySituationLabel(envio)
  const missingVarsText =
    envio.variaveisSemValor.length > 0
      ? `Seria cancelada: falta ${envio.variaveisSemValor.join(', ')}`
      : null

  return (
    <div className="space-y-1 text-micro">
      <p
        className={
          envio.adiado
            ? 'font-medium text-amber-800 dark:text-amber-200'
            : 'font-medium text-emerald-800 dark:text-emerald-200'
        }
      >
        {situationLabel}
      </p>
      {missingVarsText ? (
        <p className="font-medium text-rose-800 dark:text-rose-200">{missingVarsText}</p>
      ) : null}
      {envio.semCorpoDoModelo ? (
        <p className="font-medium text-rose-800 dark:text-rose-200">
          Modelo sem texto conferido
        </p>
      ) : null}
      {envio.confereSePagou ? (
        <p className="text-fg-muted">Confere se já pagou antes de enviar</p>
      ) : null}
    </div>
  )
}

function MessagePreviewDetails({ envio }: { envio: SimulatedSend }) {
  if (envio.semCorpoDoModelo) {
    return (
      <p className="mt-1 text-micro text-rose-800 dark:text-rose-200">
        Modelo sem texto conferido
      </p>
    )
  }

  return (
    <details className="mt-1">
      <summary className="focus-ring cursor-pointer rounded text-micro text-fg-muted hover:text-fg">
        {formatSnippet(envio.texto)}
      </summary>
      <p className="mt-1.5 rounded-lg border border-line-subtle bg-surface-inset p-2.5 text-micro text-fg whitespace-pre-wrap break-words">
        {envio.texto}
      </p>
    </details>
  )
}

export function SimulationTable({ simulacao }: SimulationTableProps) {
  const [selectedScenarioId, setSelectedScenarioId] =
    useState<SimulationScenario['id']>('agora')

  const scenario =
    simulacao.cenarios.find(item => item.id === selectedScenarioId) ??
    simulacao.cenarios[0] ??
    null

  if (!scenario) return null

  return (
    <div className="space-y-3">
      {simulacao.cenarios.length > 1 ? (
        <div
          role="group"
          aria-label="Cenário da simulação"
          className="flex flex-wrap items-center gap-2"
        >
          {simulacao.cenarios.map(item => {
            const pressed = item.id === scenario.id
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={pressed}
                onClick={() => setSelectedScenarioId(item.id)}
                className={cn(
                  'focus-ring inline-flex items-center justify-center h-11 md:h-9 px-3.5 rounded-[var(--r-md)] border text-micro font-medium transition-colors cursor-pointer',
                  pressed
                    ? 'border-brand-solid bg-brand-solid text-on-accent'
                    : 'border-line-subtle bg-surface-raised text-fg-muted hover:text-fg hover:bg-surface-inset',
                )}
              >
                {item.rotulo}
              </button>
            )
          })}
        </div>
      ) : null}

      {scenario.semHorarioPossivel ? (
        <p
          role="status"
          className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-micro font-medium text-rose-800 dark:text-rose-200"
        >
          A janela escolhida não deixa nenhum horário livre.
        </p>
      ) : scenario.envios.length === 0 ? (
        <p className="rounded-xl border border-line-subtle bg-surface-inset p-4 text-micro text-fg-muted">
          Nenhum envio nos próximos 7 dias neste cenário.
        </p>
      ) : (
        <>
          <table className="hidden md:table w-full border-collapse text-left rounded-xl border border-line-subtle overflow-hidden">
            <caption className="sr-only">
              Simulação dos próximos 7 dias para o cenário {scenario.rotulo}
            </caption>
            <thead>
              <tr className="border-b border-line-subtle bg-surface-inset text-micro font-semibold text-fg">
                <th scope="col" className="px-3 py-2.5">
                  Mensagem
                </th>
                <th scope="col" className="px-3 py-2.5 whitespace-nowrap">
                  Quando (Brasília)
                </th>
                <th scope="col" className="px-3 py-2.5 whitespace-nowrap">
                  Depois do evento
                </th>
                <th scope="col" className="px-3 py-2.5">
                  Situação
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-subtle bg-surface-raised">
              {scenario.envios.map(envio => (
                <tr key={`${envio.chaveEtapa}-${envio.ordem}`} className="align-top">
                  <td className="px-3 py-3 text-micro">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-fg">
                        Mensagem {envio.posicaoEtapa}
                      </span>
                      <span className="text-[10px] uppercase font-bold px-2 py-0.5 rounded-full border border-line-subtle bg-surface-inset text-fg-subtle">
                        {envio.tipo === 'modelo' ? 'Modelo' : 'Texto'}
                      </span>
                    </div>
                    <MessagePreviewDetails envio={envio} />
                  </td>
                  <td className="px-3 py-3 text-micro text-fg whitespace-nowrap">
                    {envio.previstoEmBrasilia}
                  </td>
                  <td className="px-3 py-3 text-micro text-fg-muted whitespace-nowrap">
                    {formatDurationPtBr(envio.minutosDesdeEvento)}
                  </td>
                  <td className="px-3 py-3">
                    <SituationCell envio={envio} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="md:hidden space-y-3">
            {scenario.envios.map(envio => (
              <article
                key={`${envio.chaveEtapa}-${envio.ordem}`}
                className="rounded-xl border border-line-subtle bg-surface-raised p-3.5 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <span className="text-micro font-semibold text-fg">
                      Mensagem {envio.posicaoEtapa}
                    </span>
                    <span className="text-[10px] uppercase font-bold px-2 py-0.5 rounded-full border border-line-subtle bg-surface-inset text-fg-subtle">
                      {envio.tipo === 'modelo' ? 'Modelo' : 'Texto'}
                    </span>
                  </div>
                  <span className="text-micro text-fg-muted">
                    {formatDurationPtBr(envio.minutosDesdeEvento)}
                  </span>
                </div>

                <div className="space-y-1 text-micro">
                  <p className="text-fg">
                    <span className="font-semibold">Quando (Brasília):</span>{' '}
                    {envio.previstoEmBrasilia}
                  </p>
                  <SituationCell envio={envio} />
                </div>

                <MessagePreviewDetails envio={envio} />
              </article>
            ))}
          </div>
        </>
      )}

      {scenario.alemDoHorizonte > 0 ? (
        <p className="text-micro text-fg-muted">
          {formatBeyondHorizon(scenario.alemDoHorizonte)}
        </p>
      ) : null}

      {simulacao.notas.length > 0 ? (
        <ul className="space-y-1 border-t border-line-subtle pt-3 text-micro text-fg-muted">
          {simulacao.notas.map((nota, index) => (
            <li key={index}>{nota}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
