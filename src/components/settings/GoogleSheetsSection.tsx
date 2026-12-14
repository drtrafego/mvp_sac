'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  Loader2,
  Plus,
  RefreshCw,
  SearchCheck,
  Trash2,
  XCircle,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { SHEET_SHARING_REQUIRED, SHEETS_COMPANY_CHANGED } from '@/lib/sheets-messages'

interface SheetsIntegrationItem {
  id: number
  companyId: number
  spreadsheetId: string | null
  sheetName: string | null
  title: string | null
  isActive: boolean
  lastSyncedAt: string | null
  lastSyncStatus: string | null
  lastSyncCount: number
  lastSyncError: string | null
  createdAt: string
  updatedAt: string
}

interface TestPreviewResult {
  leadsEncontrados: number
  cabecalhosMapeados: string[]
}

type TestResult = { id: number } & ({ error: string } | { preview: TestPreviewResult })

const HEADER_LABELS: Record<string, string> = {
  name: 'Nome', firstName: 'Primeiro nome', lastName: 'Sobrenome', phone: 'Telefone',
  email: 'E-mail', company: 'Empresa', jobTitle: 'Cargo',
}

function formatDateTime(value: string | null): string {
  if (!value) return 'Nunca sincronizada'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Nunca sincronizada'
  return new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(date)
}

export function GoogleSheetsSection({ companyId }: { companyId: number }) {
  const [loading, setLoading] = useState(true)
  const [configured, setConfigured] = useState(false)
  const [canManageLinks, setCanManageLinks] = useState(false)
  const [serviceAccountEmail, setServiceAccountEmail] = useState<string | null>(null)
  const [integrations, setIntegrations] = useState<SheetsIntegrationItem[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)

  const [copiedEmail, setCopiedEmail] = useState(false)

  // Formulário de nova planilha
  const [spreadsheetUrl, setSpreadsheetUrl] = useState('')
  const [sheetName, setSheetName] = useState('')
  const [adding, setAdding] = useState(false)
  const [formFeedback, setFormFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  // Ações por item / lote
  const [syncingAll, setSyncingAll] = useState(false)
  const [syncingId, setSyncingId] = useState<number | null>(null)
  const [togglingId, setTogglingId] = useState<number | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [testingId, setTestingId] = useState<number | null>(null)
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  const [actionFeedback, setActionFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  const load = useCallback(async () => {
    setLoadError(null)
    try {
      const res = await fetch('/api/settings/sheets', { cache: 'no-store' })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || 'Falha ao carregar planilhas Google.')
      }
      if (data.companyId !== companyId) {
        throw new Error(SHEETS_COMPANY_CHANGED)
      }
      setServiceAccountEmail(data.serviceAccountEmail ?? null)
      setConfigured(Boolean(data.configured))
      setCanManageLinks(data.canManageLinks === true)
      setIntegrations(Array.isArray(data.integrations) ? data.integrations : [])
    } catch (err) {
      setCanManageLinks(false)
      setLoadError(err instanceof Error ? err.message : 'Falha ao carregar planilhas Google.')
    } finally {
      setLoading(false)
    }
  }, [companyId])

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const handleCopyEmail = async () => {
    if (!serviceAccountEmail) return
    try {
      await navigator.clipboard.writeText(serviceAccountEmail)
      setCopiedEmail(true)
      window.setTimeout(() => setCopiedEmail(false), 2000)
    } catch {
      setActionFeedback({ kind: 'error', text: 'Não foi possível copiar o e-mail para a área de transferência.' })
    }
  }

  const sheetError = (message: string) => message === SHEET_SHARING_REQUIRED && serviceAccountEmail
    ? `Compartilhe a planilha como Leitor com ${serviceAccountEmail}.`
    : message

  const handleTestConnection = async (integration: SheetsIntegrationItem) => {
    setTestResult(null)
    setTestingId(integration.id)
    try {
      const res = await fetch('/api/settings/sheets/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          companyId,
          spreadsheetUrl: integration.spreadsheetId,
          sheetName: integration.sheetName,
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Não foi possível testar a conexão com a planilha.')
      }
      setTestResult({
        id: integration.id,
        preview: {
          leadsEncontrados: Number(data.leadsEncontrados) || 0,
          cabecalhosMapeados: Array.isArray(data.cabecalhosMapeados) ? data.cabecalhosMapeados : [],
        },
      })
    } catch (err) {
      setTestResult({
        id: integration.id,
        error: err instanceof Error ? err.message : 'Não foi possível testar a conexão com a planilha.',
      })
    } finally {
      setTestingId(null)
    }
  }

  const handleAddSpreadsheet = async (e: React.FormEvent) => {
    e.preventDefault()
    setFormFeedback(null)
    if (!spreadsheetUrl.trim()) {
      setFormFeedback({ kind: 'error', text: 'Informe o link ou ID da planilha do Google Sheets.' })
      return
    }
    setAdding(true)
    try {
      const res = await fetch('/api/settings/sheets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          companyId,
          spreadsheetUrl: spreadsheetUrl.trim(),
          sheetName: sheetName.trim() || undefined,
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Não foi possível adicionar a planilha.')
      }
      setSpreadsheetUrl('')
      setSheetName('')
      setFormFeedback({ kind: 'success', text: 'Planilha adicionada com sucesso.' })
      await load()
    } catch (err) {
      setFormFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Não foi possível adicionar a planilha.',
      })
    } finally {
      setAdding(false)
    }
  }

  const handleSync = async (integrationId?: number) => {
    setActionFeedback(null)
    if (integrationId !== undefined) setSyncingId(integrationId)
    else setSyncingAll(true)

    try {
      const res = await fetch('/api/settings/sheets/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ companyId, integrationId }),
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || 'Falha ao sincronizar planilha.')
      }
      if (data.ok) {
        const conflicts = data.conflicts ? ` ${data.conflicts} conflito(s) de identificação.` : ''
        setActionFeedback({
          kind: 'success',
          text: data.partial
            ? `Importados ${data.created} lead(s). A sincronização será retomada na próxima execução.${conflicts}`
            : `Sincronização concluída: ${data.created} novo(s), ${data.skipped} já existente(s) (total lido: ${data.total}).${conflicts}`,
        })
      } else {
        setActionFeedback({
          kind: 'error',
          text: data.error || 'A sincronização terminou com erros.',
        })
      }
      await load()
    } catch (err) {
      setActionFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Falha ao sincronizar planilha.',
      })
    } finally {
      setSyncingId(null)
      setSyncingAll(false)
    }
  }

  const handleToggleActive = async (integration: SheetsIntegrationItem, nextActive: boolean) => {
    setActionFeedback(null)
    setTogglingId(integration.id)
    try {
      const res = await fetch(`/api/settings/sheets/${integration.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isActive: nextActive }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Não foi possível alterar o status da planilha.')
      }
      setIntegrations(prev =>
        prev.map(item => (item.id === integration.id ? data.integration : item)),
      )
    } catch (err) {
      setActionFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Não foi possível alterar o status da planilha.',
      })
    } finally {
      setTogglingId(null)
    }
  }

  const handleDelete = async (integrationId: number) => {
    setActionFeedback(null)
    setDeletingId(integrationId)
    try {
      const res = await fetch(`/api/settings/sheets/${integrationId}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ companyId }),
      })
      const data = await res.json()
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Não foi possível remover a planilha.')
      }
      setConfirmDeleteId(null)
      setIntegrations(prev => prev.filter(item => item.id !== integrationId))
      setActionFeedback({
        kind: 'success',
        text: 'Planilha removida. Os leads já importados foram preservados.',
      })
    } catch (err) {
      setActionFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Não foi possível remover a planilha.',
      })
    } finally {
      setDeletingId(null)
    }
  }

  const hasActiveIntegrations = integrations.some(item => item.isActive && item.spreadsheetId)

  return (
    <section className="space-y-4" aria-labelledby="google-sheets-section-title">
      <div className="panel border border-line-subtle bg-surface-panel rounded-[var(--r-lg)] p-[var(--space-card)] space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <FileSpreadsheet size={18} className="text-brand-ink" aria-hidden="true" />
              <h2 id="google-sheets-section-title" className="text-h2 text-fg">
                Planilhas Google (Meta Lead Ads)
              </h2>
            </div>
            <p className="text-micro text-fg-subtle mt-1 max-w-2xl">
              Importe leads automaticamente de planilhas do Google Sheets com mapeamento completo de
              Meta Lead Ads. Sincronização automática a cada 10 minutos no horário de operação.
            </p>
          </div>

          {hasActiveIntegrations && (
            <Button
              type="button"
              variant="outline"
              className="h-9 gap-2"
              disabled={syncingAll || syncingId !== null}
              onClick={() => void handleSync()}
            >
              {syncingAll ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              Sincronizar todas
            </Button>
          )}
        </div>

        {/* Credencial da Service Account */}
        {loading ? (
          <div className="flex items-center gap-2 rounded-[var(--r-md)] border border-line-subtle bg-surface-inset p-3 text-micro text-fg-subtle">
            <Loader2 size={14} className="animate-spin" />
            Carregando configuração do Google Sheets...
          </div>
        ) : configured && serviceAccountEmail ? (
          <div className="rounded-[var(--r-md)] border border-line-subtle bg-surface-inset p-3 space-y-2">
            <p className="text-micro text-fg-muted">
              Compartilhe cada planilha como <strong className="text-fg">Leitor</strong> com a conta de serviço abaixo:
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <code className="flex-1 min-w-0 truncate rounded-[var(--r-sm)] border border-line-subtle bg-surface-panel px-2.5 py-1.5 text-micro text-fg">
                {serviceAccountEmail}
              </code>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5"
                onClick={() => void handleCopyEmail()}
              >
                {copiedEmail ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} />}
                {copiedEmail ? 'Copiado' : 'Copiar'}
              </Button>
            </div>
          </div>
        ) : !configured ? (
          <div className="flex items-start gap-2.5 rounded-[var(--r-md)] border border-amber-500/25 bg-amber-500/10 p-3 text-micro text-amber-300">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold text-amber-200">Credenciais do Google Sheets ainda não configuradas</p>
              <p className="mt-0.5 text-amber-300/90">
                Configure as variáveis de ambiente <code className="font-mono">GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL</code> e{' '}
                <code className="font-mono">GOOGLE_SHEETS_PRIVATE_KEY</code> no servidor para habilitar o teste de conexão e a sincronização.
              </p>
            </div>
          </div>
        ) : null}

        {loadError && (
          <div className="rounded-[var(--r-md)] border border-rose-500/20 bg-rose-500/10 p-3 text-micro text-rose-300">
            {loadError}
          </div>
        )}

        {actionFeedback && (
          <div
            className={
              actionFeedback.kind === 'success'
                ? 'rounded-[var(--r-md)] border border-emerald-500/20 bg-emerald-500/10 p-3 text-micro text-emerald-300'
                : 'rounded-[var(--r-md)] border border-rose-500/20 bg-rose-500/10 p-3 text-micro text-rose-300'
            }
          >
            {sheetError(actionFeedback.text)}
          </div>
        )}
      </div>

      {/* Lista de planilhas conectadas */}
      <div className="panel border border-line-subtle bg-surface-panel rounded-[var(--r-lg)] p-[var(--space-card)] space-y-3">
        <h3 className="text-body font-semibold text-fg">
          Planilhas conectadas ({integrations.length})
        </h3>

        {!loading && integrations.length === 0 ? (
          <p className="rounded-[var(--r-md)] border border-line-subtle bg-surface-inset p-4 text-center text-micro text-fg-subtle">
            Nenhuma planilha conectada.
          </p>
        ) : (
          <div className="space-y-3">
            {integrations.map(item => {
              const sheetUrl = item.spreadsheetId ? `https://docs.google.com/spreadsheets/d/${item.spreadsheetId}` : null
              const isSyncingThis = syncingId === item.id || syncingAll
              const isConfirmingDelete = confirmDeleteId === item.id
              const connectionTest = testResult?.id === item.id ? testResult : null

              return (
                <div
                  key={item.id}
                  className="rounded-[var(--r-md)] border border-line-subtle bg-surface-inset p-3.5 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-body font-semibold text-fg">
                          {item.title || item.spreadsheetId || 'Planilha indisponível'}
                        </span>
                        {sheetUrl && (
                          <Badge variant="secondary">{item.sheetName || 'Primeira aba'}</Badge>
                        )}
                        {!item.isActive && (
                          <Badge variant="outline">Pausada</Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-micro text-fg-subtle">
                        {sheetUrl && (
                          <a
                            href={sheetUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-brand-ink hover:underline"
                          >
                            Abrir planilha
                            <ExternalLink size={12} />
                          </a>
                        )}
                        <span>Última sincronização: {formatDateTime(item.lastSyncedAt)}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <label className="inline-flex items-center gap-2 text-micro text-fg-muted">
                        <Switch
                          checked={item.isActive}
                          disabled={togglingId === item.id}
                          onCheckedChange={checked => void handleToggleActive(item, checked)}
                          aria-label={item.isActive ? 'Pausar planilha' : 'Ativar planilha'}
                        />
                        <span>{item.isActive ? 'Ativa' : 'Pausada'}</span>
                      </label>

                      {canManageLinks && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="gap-1.5"
                          disabled={!sheetUrl || !configured || testingId !== null}
                          onClick={() => void handleTestConnection(item)}
                        >
                          {testingId === item.id ? <Loader2 size={13} className="animate-spin" /> : <SearchCheck size={13} />}
                          Testar conexão
                        </Button>
                      )}

                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="gap-1.5"
                        disabled={!sheetUrl || isSyncingThis}
                        onClick={() => void handleSync(item.id)}
                      >
                        {isSyncingThis ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <RefreshCw size={13} />
                        )}
                        Sincronizar agora
                      </Button>

                      {canManageLinks && (isConfirmingDelete ? (
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            disabled={deletingId === item.id}
                            onClick={() => void handleDelete(item.id)}
                          >
                            {deletingId === item.id ? (
                              <Loader2 size={13} className="animate-spin" />
                            ) : (
                              'Confirmar'
                            )}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={deletingId === item.id}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancelar
                          </Button>
                        </div>
                      ) : (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="text-rose-400 hover:text-rose-300"
                          onClick={() => setConfirmDeleteId(item.id)}
                        >
                          <Trash2 size={14} />
                          <span className="sr-only">Remover planilha</span>
                        </Button>
                      ))}
                    </div>
                  </div>

                  {/* Último resultado / erro */}
                  {item.lastSyncStatus === 'success' && (
                    <div className="flex items-center gap-1.5 text-micro text-emerald-400">
                      <CheckCircle2 size={14} />
                      <span>
                        Última execução bem-sucedida ({item.lastSyncCount} lead(s) importado(s)).
                      </span>
                    </div>
                  )}

                  {item.lastSyncStatus === 'partial' && (
                    <p className="text-micro text-fg-subtle">
                      Sincronização parcial. {item.lastSyncCount} lead(s) importado(s) até agora.
                    </p>
                  )}

                  {(item.lastSyncStatus === 'success' || item.lastSyncStatus === 'partial') && item.lastSyncError && (
                    <p className="text-micro text-amber-300">{item.lastSyncError}</p>
                  )}

                  {item.lastSyncStatus === 'error' && (
                    <div className="flex items-start gap-1.5 rounded-[var(--r-sm)] border border-rose-500/20 bg-rose-500/10 p-2.5 text-micro text-rose-300">
                      <XCircle size={14} className="mt-0.5 shrink-0" />
                      <span className="break-words">
                        {sheetError(item.lastSyncError || 'Erro na última sincronização.')}
                      </span>
                    </div>
                  )}

                  {sheetUrl && connectionTest && ('error' in connectionTest ? (
                    <p className="rounded-[var(--r-sm)] border border-rose-500/20 bg-rose-500/10 p-2.5 text-micro text-rose-300" role="alert">
                      {sheetError(connectionTest.error)}
                    </p>
                  ) : (
                    <div className="rounded-[var(--r-md)] border border-line-subtle p-3 space-y-2" role="status">
                      <p className="text-body text-fg">
                        Conexão validada. {connectionTest.preview.leadsEncontrados} lead(s) válido(s) encontrado(s).
                      </p>
                      {connectionTest.preview.cabecalhosMapeados.length > 0 && (
                        <p className="text-micro text-fg-subtle">
                          Cabeçalhos mapeados · {connectionTest.preview.cabecalhosMapeados.map(field => HEADER_LABELS[field] ?? field).join(', ')}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {canManageLinks ? (
        <form
          onSubmit={e => void handleAddSpreadsheet(e)}
          className="panel border border-line-subtle bg-surface-panel rounded-[var(--r-lg)] p-[var(--space-card)] space-y-4"
        >
          <div>
            <h3 className="text-body font-semibold text-fg">Adicionar nova planilha</h3>
            <p className="text-micro text-fg-subtle mt-0.5">
              Cole o link completo do Google Sheets ou apenas o ID da planilha. Se não informar a aba, a primeira aba será lida.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2 space-y-1.5">
              <label htmlFor="sheets-url-input" className="block text-micro font-medium text-fg-muted">
                Link ou ID da planilha
              </label>
              <Input
                id="sheets-url-input"
                value={spreadsheetUrl}
                onChange={e => setSpreadsheetUrl(e.target.value)}
                placeholder="https://docs.google.com/spreadsheets/d/..."
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="sheets-tab-input" className="block text-micro font-medium text-fg-muted">
                Nome da aba (opcional)
              </label>
              <Input
                id="sheets-tab-input"
                value={sheetName}
                onChange={e => setSheetName(e.target.value)}
                placeholder="Ex.: Leads Meta"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={adding} className="gap-1.5">
              {adding ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
              Adicionar planilha
            </Button>
          </div>

          {formFeedback && (
            <div
              className={
                formFeedback.kind === 'success'
                  ? 'rounded-[var(--r-md)] border border-emerald-500/20 bg-emerald-500/10 p-3 text-micro text-emerald-300'
                  : 'rounded-[var(--r-md)] border border-rose-500/20 bg-rose-500/10 p-3 text-micro text-rose-300'
              }
            >
              {formFeedback.text}
            </div>
          )}
        </form>
      ) : !loading && !loadError && (
        <p className="panel border border-line-subtle bg-surface-panel rounded-[var(--r-lg)] p-[var(--space-card)] text-micro text-fg-muted">
          Pedir ao administrador da plataforma para vincular a planilha
        </p>
      )}
    </section>
  )
}
