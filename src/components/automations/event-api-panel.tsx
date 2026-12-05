'use client'

import { useRef, useState, type RefObject } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  Loader2,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import type { ApiEventName } from '@/lib/automations/api-events/fields'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import {
  CENTS_NOTE_TEXT,
  ERROR_DOCS,
  EVENT_DOCS,
  FIELD_DOCS,
  MAX_BODY_KB,
  PLACEHOLDER_TOKEN,
  PLATFORM_NOTICE_TEXT,
  RATE_LIMIT_PER_MINUTE,
  RETRY_NOTE_TEXT,
  buildCurlExample,
  buildEndpoint,
} from './event-api-docs'
import type { EngineState } from './types'
import {
  EVENT_API_ERROR_LOAD,
  useEventApiToken,
  type EventApiActionState,
  type EventApiTokenState,
} from './use-event-api-token'

export const ENGINE_DISABLED_API_MESSAGE =
  'O motor de automações está desligado para esta empresa. Os eventos são recebidos e gravados, mas nenhuma mensagem é agendada até ele ser ligado.'

export const ENGINE_EXCLUDED_API_MESSAGE =
  'Esta empresa está fora do motor de automações por decisão fixa. A API de eventos não está disponível aqui.'

export const CONSENT_REQUIRED_MESSAGE =
  'Esta empresa exige consentimento: envie cliente.consentimento_whatsapp = true. Sem isso o evento é gravado, mas não entra na automação.'

export const CONSENT_WAIVED_MESSAGE =
  'Esta empresa foi liberada para avisar sem consentimento explícito. Opt-out continua valendo.'

export const CONSENT_DEFAULT_MESSAGE =
  'Por padrão a API exige cliente.consentimento_whatsapp = true.'

const BR_DATE_FORMATTER = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

export function getEventApiEngineBannerMessage(motor: EngineState): string | null {
  if (motor === 'ligado') return null
  if (motor === 'excluida') return ENGINE_EXCLUDED_API_MESSAGE
  return ENGINE_DISABLED_API_MESSAGE
}

export function getConsentDocMessage(
  exigeConsentimento: boolean | null,
  existeChave: boolean,
): string {
  if (!existeChave || exigeConsentimento === null) {
    return CONSENT_DEFAULT_MESSAGE
  }
  return exigeConsentimento ? CONSENT_REQUIRED_MESSAGE : CONSENT_WAIVED_MESSAGE
}

export function formatTokenDateBr(iso: string | null, fallback = 'nunca'): string {
  if (!iso) return fallback
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return fallback
  return BR_DATE_FORMATTER.format(parsed)
}

export function isKeyActionDisabled(motor: EngineState, acao: EventApiActionState): boolean {
  return motor === 'excluida' || acao !== 'nenhuma'
}

export function getConfirmDialogCopy(kind: 'trocar' | 'revogar'): {
  titulo: string
  descricao: string
  confirmarRotulo: string
  ocupadoRotulo: string
  destrutivo: boolean
} {
  if (kind === 'trocar') {
    return {
      titulo: 'Gerar uma nova chave?',
      descricao:
        'A chave atual deixa de funcionar na hora. Atualize o seu sistema com a nova chave antes de enviar novos eventos.',
      confirmarRotulo: 'Gerar nova chave',
      ocupadoRotulo: 'Gerando...',
      destrutivo: false,
    }
  }
  return {
    titulo: 'Revogar a chave?',
    descricao: 'O seu sistema para de conseguir enviar eventos até você gerar outra chave.',
    confirmarRotulo: 'Revogar chave',
    ocupadoRotulo: 'Revogando...',
    destrutivo: true,
  }
}

export function getHttpStatusBadgeClass(status: number): string {
  if (status >= 200 && status < 300) {
    return 'border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
  }
  if (status >= 500) {
    return 'border-rose-500/25 bg-rose-500/10 text-rose-800 dark:text-rose-200'
  }
  return 'border-amber-500/25 bg-amber-500/10 text-amber-800 dark:text-amber-200'
}

function selectNodeText(element: HTMLElement | null): void {
  if (!element || typeof window === 'undefined' || typeof document === 'undefined') return
  const selection = window.getSelection()
  if (!selection) return
  const range = document.createRange()
  range.selectNodeContents(element)
  selection.removeAllRanges()
  selection.addRange(range)
}

export function EventApiEngineBanner({
  motor,
  className,
}: {
  motor: EngineState
  className?: string
}) {
  const message = getEventApiEngineBannerMessage(motor)
  if (!message) return null

  return (
    <div
      role="status"
      className={cn(
        'flex items-start gap-2.5 rounded-2xl border border-amber-500/25 bg-amber-500/10 p-4 text-micro text-amber-800 dark:text-amber-200',
        className,
      )}
    >
      <AlertTriangle
        size={16}
        className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5"
        aria-hidden="true"
      />
      <span>{message}</span>
    </div>
  )
}

function EventApiConfirmAlert({ erro }: { erro: string | null }) {
  if (!erro) return null
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-micro text-rose-800 dark:text-rose-200"
    >
      <AlertCircle
        size={15}
        className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5"
        aria-hidden="true"
      />
      <span>{erro}</span>
    </div>
  )
}

function EventApiConfirmActions({
  kind,
  busy,
  onCancel,
  onConfirm,
}: {
  kind: 'trocar' | 'revogar'
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const copy = getConfirmDialogCopy(kind)

  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={onCancel}
        disabled={busy}
        className="focus-ring h-11 md:h-9 cursor-pointer"
      >
        Cancelar
      </Button>
      <Button
        type="button"
        onClick={onConfirm}
        disabled={busy}
        className={cn(
          'focus-ring h-11 md:h-9 cursor-pointer',
          copy.destrutivo
            ? 'bg-rose-600 text-white hover:bg-rose-500'
            : 'bg-brand-solid text-on-accent',
        )}
      >
        {busy ? (
          <>
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            <span>{copy.ocupadoRotulo}</span>
          </>
        ) : (
          <span>{copy.confirmarRotulo}</span>
        )}
      </Button>
    </>
  )
}

export interface EventApiConfirmDialogContentProps {
  kind: 'trocar' | 'revogar'
  busy: boolean
  erro: string | null
  onCancel: () => void
  onConfirm: () => void
}

/**
 * Corpo renderizável do diálogo de confirmação (trocar ou revogar chave) para testes
 * em renderToStaticMarkup, compartilhando o mesmo conteúdo e ações do Dialog real.
 */
export function EventApiConfirmDialogContent({
  kind,
  busy,
  erro,
  onCancel,
  onConfirm,
}: EventApiConfirmDialogContentProps) {
  const copy = getConfirmDialogCopy(kind)

  return (
    <div className="space-y-4">
      <DialogHeader>
        <h2 className="font-heading text-h2 text-fg">{copy.titulo}</h2>
        <p className="text-sm text-fg-muted leading-relaxed">{copy.descricao}</p>
      </DialogHeader>

      <EventApiConfirmAlert erro={erro} />

      <DialogFooter>
        <EventApiConfirmActions
          kind={kind}
          busy={busy}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      </DialogFooter>
    </div>
  )
}

function KeyCardLoadingSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Carregando chave de acesso"
      className="space-y-3 animate-pulse"
    >
      <span className="sr-only">Carregando chave de acesso</span>
      <div className="h-4 w-64 max-w-full rounded bg-surface-inset" />
      <div className="h-4 w-48 max-w-full rounded bg-surface-inset" />
      <div className="flex flex-wrap gap-2 pt-1">
        <div className="h-11 md:h-9 w-36 rounded-lg bg-surface-inset" />
      </div>
    </div>
  )
}

export interface EventApiPanelViewProps {
  baseUrl: string
  slug: string
  motor: EngineState
  state: EventApiTokenState
  selectedEvent: ApiEventName
  onSelectEvent: (evento: ApiEventName) => void
  onRecarregar: () => void
  onGerarPrimeiraChave: () => void
  onAbrirTrocar: () => void
  onAbrirRevogar: () => void
  onCopiarChave: () => void
  onEsquecerChave: () => void
  onCopiarCurl: () => void
  generatedKeyRef?: RefObject<HTMLElement | null>
  curlCodeRef?: RefObject<HTMLElement | null>
}

export function EventApiPanelView({
  baseUrl,
  slug,
  motor,
  state,
  selectedEvent,
  onSelectEvent,
  onRecarregar,
  onGerarPrimeiraChave,
  onAbrirTrocar,
  onAbrirRevogar,
  onCopiarChave,
  onEsquecerChave,
  onCopiarCurl,
  generatedKeyRef,
  curlCodeRef,
}: EventApiPanelViewProps) {
  const effectiveMotor = state.status?.motor ?? motor
  const actionsDisabled = isKeyActionDisabled(effectiveMotor, state.acao)
  const endpointUrl = buildEndpoint(baseUrl, slug)
  const curlExample = buildCurlExample(baseUrl, slug, selectedEvent)
  const existeChave = state.status?.existe ?? false
  const consentMessage = getConsentDocMessage(
    state.status?.exigeConsentimento ?? null,
    existeChave,
  )

  return (
    <div className="space-y-6">
      <EventApiEngineBanner motor={effectiveMotor} />

      <div role="status" aria-live="polite" className="sr-only">
        {state.copiado === 'chave'
          ? 'Chave copiada para a área de transferência.'
          : state.copiado === 'curl'
            ? 'Exemplo curl copiado para a área de transferência.'
            : state.avisoCopia ?? ''}
      </div>

      {/* Área 1: Cartão da chave de acesso */}
      <section
        aria-label="Chave de acesso"
        className="rounded-2xl border border-line-subtle bg-surface-raised p-5 sm:p-6 space-y-4"
      >
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <KeyRound size={18} className="shrink-0 text-fg-muted" aria-hidden="true" />
            <h2 className="text-h2 font-semibold text-fg">Chave de acesso</h2>
          </div>
          <p className="text-body text-fg-muted">
            Quem tiver esta chave consegue enviar eventos em nome da sua empresa. Guarde como senha.
          </p>
        </div>

        {state.erro && state.carga !== 'erro' && state.confirmar === 'nenhuma' ? (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-micro text-rose-800 dark:text-rose-200"
          >
            <AlertCircle
              size={16}
              className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5"
              aria-hidden="true"
            />
            <span>{state.erro}</span>
          </div>
        ) : null}

        {state.carga === 'carregando' ? (
          <KeyCardLoadingSkeleton />
        ) : state.carga === 'erro' ? (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-micro text-rose-800 dark:text-rose-200"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle
                size={16}
                className="shrink-0 text-rose-600 dark:text-rose-400 mt-0.5"
                aria-hidden="true"
              />
              <span>{state.erro ?? EVENT_API_ERROR_LOAD}</span>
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
          </div>
        ) : (
          <div className="space-y-4">
            {state.gerada ? (
              <div
                aria-label="Chave recém-gerada"
                className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 space-y-3"
              >
                <p className="text-micro font-medium text-emerald-800 dark:text-emerald-200">
                  Copie e guarde esta chave agora. Por segurança ela não será mostrada de novo. Se
                  perder, gere outra.
                </p>

                <div className="rounded-lg border border-line-subtle bg-surface-raised p-3">
                  <code
                    ref={generatedKeyRef}
                    className="block font-mono text-sm text-fg break-all select-all"
                  >
                    {state.gerada.token}
                  </code>
                </div>

                {state.avisoCopia ? (
                  <p
                    role="status"
                    className="text-micro font-medium text-amber-800 dark:text-amber-200"
                  >
                    {state.avisoCopia}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={onCopiarChave}
                    className="focus-ring h-11 md:h-9 cursor-pointer"
                  >
                    {state.copiado === 'chave' ? (
                      <>
                        <Check size={14} aria-hidden="true" />
                        <span>Copiado</span>
                      </>
                    ) : (
                      <>
                        <Copy size={14} aria-hidden="true" />
                        <span>Copiar</span>
                      </>
                    )}
                  </Button>
                  <Button
                    type="button"
                    onClick={onEsquecerChave}
                    className="focus-ring h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
                  >
                    <span>Já guardei a chave</span>
                  </Button>
                </div>
              </div>
            ) : null}

            {existeChave && state.status ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2 text-body text-fg">
                  <span className="inline-flex items-center rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-micro font-medium text-emerald-800 dark:text-emerald-200">
                    Ativa
                  </span>
                  <span className="font-medium">
                    Chave ativa:{' '}
                    <code className="rounded bg-surface-inset px-1.5 py-0.5 font-mono text-xs text-fg">
                      {`${state.status.prefixo ?? ''}…`}
                    </code>
                  </span>
                </div>
                <p className="text-micro text-fg-muted">
                  {`Criada em ${formatTokenDateBr(state.status.criadaEm, 'data indisponível')}. Último uso: ${formatTokenDateBr(state.status.ultimoUsoEm, 'nunca')}.`}
                </p>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={onAbrirTrocar}
                    disabled={actionsDisabled}
                    className="focus-ring h-11 md:h-9 cursor-pointer"
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    <span>Gerar nova chave</span>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={onAbrirRevogar}
                    disabled={actionsDisabled}
                    className="focus-ring h-11 md:h-9 border-rose-500/30 bg-rose-500/10 text-rose-800 dark:text-rose-200 hover:bg-rose-500/20 cursor-pointer"
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>Revogar chave</span>
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-body text-fg-muted">
                  Você ainda não tem uma chave. Gere uma para começar a enviar eventos.
                </p>
                <div>
                  <Button
                    type="button"
                    onClick={onGerarPrimeiraChave}
                    disabled={actionsDisabled}
                    className="focus-ring h-11 md:h-9 bg-brand-solid text-on-accent cursor-pointer"
                  >
                    {state.acao === 'gerando' ? (
                      <>
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                        <span>Gerando...</span>
                      </>
                    ) : (
                      <>
                        <KeyRound size={14} aria-hidden="true" />
                        <span>Gerar chave</span>
                      </>
                    )}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Área 2: Documentação completa */}
      <div className="space-y-6">
        {/* 1. Endereço */}
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-5 sm:p-6 space-y-3">
          <h2 className="text-h2 font-semibold text-fg">Endereço</h2>
          <p className="text-body text-fg-muted">
            Envie cada evento com uma chamada HTTP <code className="font-mono text-xs text-fg">POST</code>{' '}
            para o endereço exclusivo da sua empresa abaixo.
          </p>
          <div className="overflow-x-auto rounded-xl border border-line-subtle bg-surface-inset p-3.5">
            <code className="font-mono text-xs sm:text-sm text-fg whitespace-nowrap">
              {`POST ${endpointUrl}`}
            </code>
          </div>
          <p className="text-micro text-fg-muted">
            Envie sempre o cabeçalho{' '}
            <code className="font-mono text-xs text-fg">Content-Type: application/json</code> e
            mantenha o corpo abaixo de {MAX_BODY_KB} KB.
          </p>
        </section>

        {/* 2. Autenticação */}
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-5 sm:p-6 space-y-3">
          <h2 className="text-h2 font-semibold text-fg">Autenticação</h2>
          <p className="text-body text-fg-muted">
            Toda chamada precisa levar a chave da sua empresa no cabeçalho{' '}
            <code className="font-mono text-xs text-fg">Authorization</code>. Nunca envie a chave na
            URL nem compartilhe com terceiros.
          </p>
          <div className="overflow-x-auto rounded-xl border border-line-subtle bg-surface-inset p-3.5">
            <code className="font-mono text-xs sm:text-sm text-fg whitespace-nowrap">
              {`Authorization: Bearer ${PLACEHOLDER_TOKEN}`}
            </code>
          </div>
          <p className="text-micro text-fg-muted">
            Esta chave só permite enviar eventos para a sua empresa. Se vazar ou se você perder o
            valor, gere uma nova chave acima para invalidar a anterior na hora.
          </p>
        </section>

        {/* 3. Formato do evento */}
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-5 sm:p-6 space-y-4">
          <div className="space-y-1.5">
            <h2 className="text-h2 font-semibold text-fg">Formato do evento</h2>
            <p className="text-body text-fg-muted">
              O corpo é um objeto JSON estrito: qualquer campo fora desta tabela gera erro 422.{' '}
              {CENTS_NOTE_TEXT}
            </p>
          </div>

          <div className="overflow-x-auto rounded-xl border border-line-subtle">
            <table className="w-full text-sm">
              <caption className="sr-only">Campos aceitos no corpo JSON do evento</caption>
              <thead className="bg-surface-inset text-left text-label uppercase text-fg-subtle">
                <tr>
                  <th scope="col" className="px-3.5 py-2.5">
                    Campo
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Tipo
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Obrigatório
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Regra
                  </th>
                </tr>
              </thead>
              <tbody>
                {FIELD_DOCS.map(field => (
                  <tr
                    key={field.campo}
                    className="border-t border-line-subtle align-top"
                  >
                    <td className="px-3.5 py-2.5 whitespace-nowrap">
                      <code className="font-mono text-xs text-fg">{field.campo}</code>
                    </td>
                    <td className="px-3.5 py-2.5 text-micro text-fg-muted whitespace-nowrap">
                      {field.tipo}
                    </td>
                    <td className="px-3.5 py-2.5 text-micro text-fg whitespace-nowrap">
                      {field.obrigatorio}
                    </td>
                    <td className="px-3.5 py-2.5 text-micro text-fg-muted">{field.regra}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* 4. Eventos aceitos */}
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-5 sm:p-6 space-y-4">
          <div className="space-y-1.5">
            <h2 className="text-h2 font-semibold text-fg">Eventos aceitos</h2>
            <p className="text-body text-fg-muted">
              Escolha o evento certo para cada momento da compra. Os campos obrigatórios abaixo são
              exigidos para que nenhuma mensagem saia com variáveis vazias.
            </p>
          </div>

          <div
            role="note"
            className="rounded-xl border border-sky-500/25 bg-sky-500/10 p-3.5 text-micro text-sky-800 dark:text-sky-200"
          >
            {PLATFORM_NOTICE_TEXT}
          </div>

          <div className="overflow-x-auto rounded-xl border border-line-subtle">
            <table className="w-full text-sm">
              <caption className="sr-only">Eventos aceitos pela API e campos obrigatórios</caption>
              <thead className="bg-surface-inset text-left text-label uppercase text-fg-subtle">
                <tr>
                  <th scope="col" className="px-3.5 py-2.5">
                    Evento
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Quando usar
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Campos obrigatórios
                  </th>
                </tr>
              </thead>
              <tbody>
                {EVENT_DOCS.map(doc => (
                  <tr key={doc.evento} className="border-t border-line-subtle align-top">
                    <td className="px-3.5 py-3 whitespace-nowrap space-y-1">
                      <div className="font-medium text-fg">{doc.rotulo}</div>
                      <code className="inline-block rounded bg-surface-inset px-1.5 py-0.5 font-mono text-xs text-fg-muted">
                        {doc.evento}
                      </code>
                    </td>
                    <td className="px-3.5 py-3 text-micro text-fg-muted">{doc.descricao}</td>
                    <td className="px-3.5 py-3">
                      <div className="flex flex-wrap gap-1.5">
                        {doc.obrigatorios.map(fieldPath => (
                          <code
                            key={fieldPath}
                            className="rounded-md border border-line-subtle bg-surface-inset px-1.5 py-0.5 font-mono text-[11px] text-fg"
                          >
                            {fieldPath}
                          </code>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* 5. Exemplo para copiar */}
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-5 sm:p-6 space-y-4">
          <div className="space-y-1.5">
            <h2 className="text-h2 font-semibold text-fg">Exemplo para copiar</h2>
            <p className="text-body text-fg-muted">
              Selecione um evento para ver um comando pronto com dados fictícios. Troque{' '}
              <code className="font-mono text-xs text-fg">{PLACEHOLDER_TOKEN}</code> pela chave
              gerada no cartão acima.
            </p>
          </div>

          <div
            role="group"
            aria-label="Escolher evento de exemplo"
            className="flex flex-wrap gap-2"
          >
            {EVENT_DOCS.map(doc => {
              const active = doc.evento === selectedEvent
              return (
                <button
                  key={doc.evento}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectEvent(doc.evento)}
                  className={cn(
                    'focus-ring inline-flex items-center justify-center h-11 md:h-9 px-3 rounded-lg border text-micro font-medium transition-colors cursor-pointer',
                    active
                      ? 'border-brand-solid bg-brand-solid text-on-accent'
                      : 'border-line-subtle bg-surface-inset text-fg hover:bg-surface-overlay',
                  )}
                >
                  {doc.rotulo}
                </button>
              )
            })}
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-micro font-medium text-fg-muted">
                Comando curl ({selectedEvent})
              </span>
              <Button
                type="button"
                variant="outline"
                onClick={onCopiarCurl}
                className="focus-ring h-11 md:h-9 cursor-pointer"
              >
                {state.copiado === 'curl' ? (
                  <>
                    <Check size={14} aria-hidden="true" />
                    <span>Copiado</span>
                  </>
                ) : (
                  <>
                    <Copy size={14} aria-hidden="true" />
                    <span>Copiar</span>
                  </>
                )}
              </Button>
            </div>

            {state.avisoCopia && !state.gerada ? (
              <p
                role="status"
                className="text-micro font-medium text-amber-800 dark:text-amber-200"
              >
                {state.avisoCopia}
              </p>
            ) : null}

            <pre className="overflow-x-auto max-w-full rounded-xl border border-line-subtle bg-surface-inset p-4 text-xs leading-relaxed text-fg">
              <code ref={curlCodeRef} className="font-mono">
                {curlExample}
              </code>
            </pre>
          </div>
        </section>

        {/* 6. Respostas e erros */}
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-5 sm:p-6 space-y-4">
          <div className="space-y-1.5">
            <h2 className="text-h2 font-semibold text-fg">Respostas e erros</h2>
            <p className="text-body text-fg-muted">
              A resposta nunca devolve dados pessoais do cliente nem a sua chave. Em caso de
              sucesso (200), ela traz <code className="font-mono text-xs text-fg">ok</code>,{' '}
              <code className="font-mono text-xs text-fg">duplicado</code>,{' '}
              <code className="font-mono text-xs text-fg">lead_id</code>, o resumo em{' '}
              <code className="font-mono text-xs text-fg">automacao</code> e as contagens de{' '}
              <code className="font-mono text-xs text-fg">paradas</code>.
            </p>
          </div>

          <div className="overflow-x-auto rounded-xl border border-line-subtle">
            <table className="w-full text-sm">
              <caption className="sr-only">Códigos de resposta HTTP da API de eventos</caption>
              <thead className="bg-surface-inset text-left text-label uppercase text-fg-subtle">
                <tr>
                  <th scope="col" className="px-3.5 py-2.5">
                    Status
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Código
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Quando acontece
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    O que fazer
                  </th>
                </tr>
              </thead>
              <tbody>
                {ERROR_DOCS.map(item => (
                  <tr key={item.status} className="border-t border-line-subtle align-top">
                    <td className="px-3.5 py-2.5 whitespace-nowrap">
                      <span
                        className={cn(
                          'inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-xs font-semibold',
                          getHttpStatusBadgeClass(item.status),
                        )}
                      >
                        {item.status}
                      </span>
                    </td>
                    <td className="px-3.5 py-2.5 whitespace-nowrap">
                      <code className="font-mono text-xs text-fg">{item.codigo}</code>
                    </td>
                    <td className="px-3.5 py-2.5 text-micro text-fg-muted">{item.quando}</td>
                    <td className="px-3.5 py-2.5 text-micro text-fg-muted">{item.oQueFazer}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* 7. Reenvio e repetição */}
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-5 sm:p-6 space-y-3">
          <h2 className="text-h2 font-semibold text-fg">Reenvio e repetição</h2>
          <p className="text-body text-fg-muted">{RETRY_NOTE_TEXT}</p>
          <p className="text-micro text-fg-muted">
            Nunca troque o valor de <code className="font-mono text-xs text-fg">transacao</code> ao
            tentar de novo o mesmo evento. O limite de uso é de {RATE_LIMIT_PER_MINUTE} chamadas por
            minuto por chave; ao receber 429, respeite o cabeçalho{' '}
            <code className="font-mono text-xs text-fg">Retry-After</code> (60 segundos).
          </p>
        </section>

        {/* 8. Consentimento */}
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-5 sm:p-6 space-y-3">
          <h2 className="text-h2 font-semibold text-fg">Consentimento</h2>
          <p className="text-body text-fg">{consentMessage}</p>
          <p className="text-micro text-fg-muted">
            Eventos de parada (<code className="font-mono text-xs text-fg">compra_aprovada</code> e{' '}
            <code className="font-mono text-xs text-fg">reembolso</code>) sempre encerram
            recuperações abertas, mesmo sem consentimento. Se a pessoa pediu para não receber
            mensagens no WhatsApp (opt-out), o bloqueio sempre prevalece.
          </p>
        </section>
      </div>
    </div>
  )
}

export interface EventApiPanelProps {
  baseUrl: string
  slug: string
  motor: EngineState
}

export function EventApiPanel({ baseUrl, slug, motor }: EventApiPanelProps) {
  const {
    state,
    recarregar,
    abrirConfirmacao,
    fecharConfirmacao,
    gerarChave,
    revogarChave,
    esquecerChave,
    marcarCopiado,
    marcarCopiaFalhou,
    limparCopiado,
  } = useEventApiToken(motor)

  const [selectedEvent, setSelectedEvent] = useState<ApiEventName>('boleto_gerado')
  const generatedKeyRef = useRef<HTMLElement | null>(null)
  const curlCodeRef = useRef<HTMLElement | null>(null)

  async function copyTextWithFallback(
    text: string,
    qual: 'chave' | 'curl',
    targetRef: RefObject<HTMLElement | null>,
  ) {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        selectNodeText(targetRef.current)
        marcarCopiaFalhou()
        return
      }
      await navigator.clipboard.writeText(text)
      marcarCopiado(qual)
    } catch {
      selectNodeText(targetRef.current)
      marcarCopiaFalhou()
    }
  }

  function handleSelectEvent(evento: ApiEventName) {
    setSelectedEvent(evento)
    if (state.copiado === 'curl' || state.avisoCopia) {
      limparCopiado()
    }
  }

  const confirmKind = state.confirmar === 'nenhuma' ? null : state.confirmar
  const confirmBusy = state.acao !== 'nenhuma'
  const confirmCopy = confirmKind ? getConfirmDialogCopy(confirmKind) : null

  return (
    <>
      <EventApiPanelView
        baseUrl={baseUrl}
        slug={slug}
        motor={motor}
        state={state}
        selectedEvent={selectedEvent}
        onSelectEvent={handleSelectEvent}
        onRecarregar={recarregar}
        onGerarPrimeiraChave={() => void gerarChave()}
        onAbrirTrocar={() => abrirConfirmacao('trocar')}
        onAbrirRevogar={() => abrirConfirmacao('revogar')}
        onCopiarChave={() => {
          if (!state.gerada) return
          void copyTextWithFallback(state.gerada.token, 'chave', generatedKeyRef)
        }}
        onEsquecerChave={esquecerChave}
        onCopiarCurl={() => {
          const curlText = buildCurlExample(baseUrl, slug, selectedEvent)
          void copyTextWithFallback(curlText, 'curl', curlCodeRef)
        }}
        generatedKeyRef={generatedKeyRef}
        curlCodeRef={curlCodeRef}
      />

      <Dialog
        open={confirmKind !== null}
        onOpenChange={open => {
          if (!open && !confirmBusy) {
            fecharConfirmacao()
          }
        }}
      >
        {confirmKind && confirmCopy ? (
          <DialogContent
            className="sm:max-w-md"
            aria-busy={confirmBusy}
            showCloseButton={!confirmBusy}
          >
            <DialogHeader>
              <DialogTitle>{confirmCopy.titulo}</DialogTitle>
              <DialogDescription>{confirmCopy.descricao}</DialogDescription>
            </DialogHeader>

            <EventApiConfirmAlert erro={state.erro} />

            <DialogFooter>
              <EventApiConfirmActions
                kind={confirmKind}
                busy={confirmBusy}
                onCancel={fecharConfirmacao}
                onConfirm={() => {
                  if (confirmKind === 'trocar') {
                    void gerarChave()
                  } else {
                    void revogarChave()
                  }
                }}
              />
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  )
}
