'use client'

import { useEffect, useRef } from 'react'
import {
  AlertCircle,
  Ban,
  CheckCheck,
  Clock,
  Loader2,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react'
import type { AutomationStatus } from '@/lib/automations/catalog'
import type { AutomationHistoryItemDto, HistoryGrupo } from '@/lib/automations/history-types'
import { Button } from '@/components/ui/button'
import { MobileRowCard } from '@/components/ui/mobile-row-card'
import { cn } from '@/lib/utils'
import {
  describeWhenParts,
  formatDateTimeBr,
  formatMessageMeta,
  GRUPO_ESTILO,
  type HistoryGrupoIcon,
} from './history-style'
import type { HistoryFase, HistoryMaisFase } from './use-automation-history'

export const HISTORY_FIXED_NOTE =
  'Horário de Brasília. Aqui aparecem os envios que chegaram a ser agendados. Eventos que nem entraram na automação, por exemplo de quem já tinha pedido para não receber, não aparecem.'

export function getEmptyHistoryMessage(
  statusAutomacao: AutomationStatus | null,
  filtrosAtivos: boolean,
): string {
  if (filtrosAtivos) {
    return 'Nada encontrado com estes filtros.'
  }
  if (statusAutomacao === 'rascunho') {
    return 'Esta automação ainda é um rascunho e não enviou nada.'
  }
  if (statusAutomacao === 'ativa') {
    return 'Nenhum envio ainda. Quando acontecer um evento que se encaixe nesta automação, ele aparece aqui.'
  }
  return 'Esta automação não tem envios registrados neste período.'
}

export function formatLoadedCountLabel(count: number): string {
  if (count === 0) return 'Nenhum item'
  if (count === 1) return '1 item carregado'
  return `${count} itens carregados`
}

function HistoryStatusIcon({
  icone,
  className,
}: {
  icone: HistoryGrupoIcon
  className: string
}) {
  const iconClass = cn('shrink-0', className)
  switch (icone) {
    case 'clock':
      return <Clock size={13} className={iconClass} aria-hidden="true" />
    case 'check':
      return <CheckCheck size={13} className={iconClass} aria-hidden="true" />
    case 'ban':
      return <Ban size={13} className={iconClass} aria-hidden="true" />
    case 'shield':
      return <ShieldAlert size={13} className={iconClass} aria-hidden="true" />
    case 'alert':
      return <AlertCircle size={13} className={iconClass} aria-hidden="true" />
  }
}

export function HistoryStatusPill({
  grupo,
  situacao,
}: {
  grupo: HistoryGrupo
  situacao: string
}) {
  const estilo = GRUPO_ESTILO[grupo]
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-micro font-medium leading-snug',
        estilo.pill,
      )}
    >
      <HistoryStatusIcon icone={estilo.icone} className={estilo.iconeClasse} />
      <span className="break-words">{situacao}</span>
    </span>
  )
}

export interface HistoryListProps {
  itens: AutomationHistoryItemDto[]
  fase: HistoryFase
  maisFase: HistoryMaisFase
  temMais: boolean
  erro: string | null
  filtrosAtivos: boolean
  statusAutomacao: AutomationStatus | null
  onCarregarMais: () => void
  onRecarregar: () => void
  onLimparFiltros: () => void
  novoPrimeiroId: number | null
}

export function HistoryList({
  itens,
  fase,
  maisFase,
  temMais,
  erro,
  filtrosAtivos,
  statusAutomacao,
  onCarregarMais,
  onRecarregar,
  onLimparFiltros,
  novoPrimeiroId,
}: HistoryListProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (novoPrimeiroId === null || !containerRef.current) return
    const candidates = containerRef.current.querySelectorAll<HTMLElement>(
      `[data-history-row-id="${novoPrimeiroId}"]`,
    )
    for (const element of candidates) {
      if (element.offsetParent !== null) {
        element.focus()
        return
      }
    }
    candidates[0]?.focus()
  }, [novoPrimeiroId])

  if (fase === 'carregando') {
    return (
      <div
        role="status"
        aria-live="polite"
        className="rounded-2xl border border-line-subtle bg-surface-raised p-4 space-y-3"
      >
        <span className="sr-only">Carregando o histórico</span>
        {Array.from({ length: 5 }).map((_, index) => (
          <div
            key={index}
            aria-hidden="true"
            className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 py-2.5 border-b border-line-subtle/60 last:border-b-0 animate-pulse"
          >
            <div className="h-5 w-44 rounded-full bg-surface-inset" />
            <div className="h-4 w-32 rounded bg-surface-inset" />
            <div className="h-4 w-48 rounded bg-surface-inset" />
          </div>
        ))}
      </div>
    )
  }

  if (fase === 'erro') {
    return (
      <section
        role="alert"
        className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-rose-800 dark:text-rose-200"
      >
        <div className="flex items-start gap-3">
          <AlertCircle
            size={18}
            className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5"
            aria-hidden="true"
          />
          <p className="text-body">
            {erro || 'Não foi possível carregar o histórico agora. Tente de novo.'}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={onRecarregar}
          className="focus-ring h-11 md:h-9 shrink-0 cursor-pointer"
        >
          <RefreshCw size={14} aria-hidden="true" />
          <span>Tentar de novo</span>
        </Button>
      </section>
    )
  }

  if (itens.length === 0) {
    return (
      <div className="space-y-4">
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-8 text-center space-y-3">
          <p className="text-body text-fg-muted max-w-xl mx-auto">
            {getEmptyHistoryMessage(statusAutomacao, filtrosAtivos)}
          </p>
          {filtrosAtivos ? (
            <div>
              <Button
                type="button"
                variant="outline"
                onClick={onLimparFiltros}
                className="focus-ring h-11 md:h-9 cursor-pointer"
              >
                Limpar filtros
              </Button>
            </div>
          ) : null}
        </section>
        <p className="text-micro text-fg-subtle leading-relaxed">{HISTORY_FIXED_NOTE}</p>
      </div>
    )
  }

  return (
    <div ref={containerRef} className="space-y-4">
      <div className="xl:rounded-2xl xl:border xl:border-line-subtle xl:bg-surface-raised xl:overflow-hidden">
        <table className="hidden xl:table w-full table-fixed text-left">
          <caption className="sr-only">Histórico de envios da automação</caption>
          <thead className="bg-surface-inset/70 border-b border-line-subtle">
            <tr className="text-micro font-semibold text-fg-muted">
              <th scope="col" className="w-[17%] px-4 py-3">
                Situação
              </th>
              <th scope="col" className="w-[13%] px-3 py-3">
                Mensagem
              </th>
              <th scope="col" className="w-[15%] px-3 py-3">
                Contato
              </th>
              <th scope="col" className="w-[13%] px-3 py-3">
                Produto
              </th>
              <th scope="col" className="w-[9%] px-3 py-3">
                Evento
              </th>
              <th scope="col" className="w-[11%] px-3 py-3">
                Envio
              </th>
              <th scope="col" className="w-[22%] px-4 py-3">
                Motivo
              </th>
            </tr>
          </thead>
          <tbody>
            {itens.map((item, index) => {
              const previous = index > 0 ? itens[index - 1] : null
              const startsGroup =
                index > 0 &&
                (item.inscricaoId === null || item.inscricaoId !== previous?.inscricaoId)
              const msg = formatMessageMeta(item.mensagem)
              const whenParts = describeWhenParts(item)
              const eventoTexto = formatDateTimeBr(item.eventoEm)

              return (
                <tr
                  key={item.id}
                  tabIndex={-1}
                  data-history-row-id={item.id}
                  className={cn(
                    'align-top outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                    index === 0
                      ? ''
                      : startsGroup
                        ? 'border-t-2 border-line-subtle'
                        : 'border-t border-line-subtle/40',
                  )}
                >
                  <td className="px-4 py-3">
                    <HistoryStatusPill grupo={item.grupo} situacao={item.situacao} />
                  </td>
                  <td className="px-3 py-3 text-micro">
                    <div className="font-medium text-fg break-words">{msg.titulo}</div>
                    {msg.detalhe ? (
                      <div className="text-fg-muted break-words mt-0.5">{msg.detalhe}</div>
                    ) : null}
                  </td>
                  <td className="px-3 py-3 text-micro">
                    <div className="font-medium text-fg break-words">
                      {item.contato.nome || 'Contato sem nome'}
                    </div>
                    {item.contato.telefone ? (
                      <div className="text-fg-subtle break-words mt-0.5">
                        {item.contato.telefone}
                      </div>
                    ) : null}
                  </td>
                  <td className="px-3 py-3 text-micro text-fg-muted break-words">
                    {item.produto || '-'}
                  </td>
                  <td className="px-3 py-3 text-micro text-fg-muted">
                    {item.eventoEm && eventoTexto !== '-' ? (
                      <time dateTime={item.eventoEm}>{eventoTexto}</time>
                    ) : (
                      '-'
                    )}
                  </td>
                  <td className="px-3 py-3 text-micro text-fg-muted">
                    {whenParts.iso ? (
                      <div>
                        {whenParts.prefixo ? <span>{whenParts.prefixo} </span> : null}
                        <time dateTime={whenParts.iso}>{whenParts.dataTexto}</time>
                      </div>
                    ) : (
                      '-'
                    )}
                  </td>
                  <td className="px-4 py-3 text-micro text-fg-muted break-words leading-relaxed">
                    {item.motivo || '-'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <div className="xl:hidden grid grid-cols-1 md:grid-cols-2 gap-3">
        {itens.map(item => {
          const msg = formatMessageMeta(item.mensagem)
          const whenParts = describeWhenParts(item)
          const eventoTexto = formatDateTimeBr(item.eventoEm)

          return (
            <article
              key={item.id}
              tabIndex={-1}
              data-history-row-id={item.id}
              className="outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-2xl min-w-0"
            >
              <MobileRowCard
                title={item.contato.nome || 'Contato sem nome'}
                subtitle={item.contato.telefone || undefined}
                meta={
                  <>
                    <span className="break-words">{msg.compacto}</span>
                    {item.produto ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="break-words">{item.produto}</span>
                      </>
                    ) : null}
                    {item.eventoEm && eventoTexto !== '-' ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>
                          Evento <time dateTime={item.eventoEm}>{eventoTexto}</time>
                        </span>
                      </>
                    ) : null}
                    {whenParts.iso ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>
                          {whenParts.prefixo ? `${whenParts.prefixo} ` : ''}
                          <time dateTime={whenParts.iso}>{whenParts.dataTexto}</time>
                        </span>
                      </>
                    ) : null}
                  </>
                }
                badges={<HistoryStatusPill grupo={item.grupo} situacao={item.situacao} />}
              >
                {item.motivo ? (
                  <p className="mt-2 text-micro text-fg-muted break-words leading-relaxed">
                    {item.motivo}
                  </p>
                ) : null}
              </MobileRowCard>
            </article>
          )
        })}
      </div>

      <div className="space-y-3 pt-1">
        {maisFase === 'erro' ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-800 dark:text-rose-200"
          >
            <AlertCircle
              size={15}
              className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5"
              aria-hidden="true"
            />
            <span>
              Não foi possível carregar mais itens. O que já apareceu continua na tela.
            </span>
          </div>
        ) : null}

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p role="status" aria-live="polite" className="text-micro text-fg-muted">
            {formatLoadedCountLabel(itens.length)}
          </p>

          {temMais ? (
            <Button
              type="button"
              variant="outline"
              disabled={maisFase === 'carregando'}
              onClick={onCarregarMais}
              className="focus-ring w-full sm:w-auto h-11 md:h-9 cursor-pointer"
            >
              {maisFase === 'carregando' ? (
                <>
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  <span>Carregando...</span>
                </>
              ) : maisFase === 'erro' ? (
                <>
                  <RefreshCw size={14} aria-hidden="true" />
                  <span>Tentar de novo</span>
                </>
              ) : (
                <span>Carregar mais</span>
              )}
            </Button>
          ) : (
            <p className="text-micro text-fg-subtle">Fim do histórico.</p>
          )}
        </div>
      </div>

      <p className="text-micro text-fg-subtle leading-relaxed">{HISTORY_FIXED_NOTE}</p>
    </div>
  )
}
