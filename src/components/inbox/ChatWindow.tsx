'use client'

import { useState, useEffect, useLayoutEffect, useRef, useCallback, useReducer } from 'react'
import {
  ArrowLeft,
  RefreshCw,
  Send,
  Pause,
  Play,
  Loader2,
  X,
  ExternalLink,
  Sparkles,
  Bot,
  UserCog,
  CalendarDays,
  ChevronUp,
  Pencil,
  Zap,
  FileText,
  CheckCircle2,
  Clock,
  AlertCircle,
  Trash2,
  Plus,
  MessageSquare,
  ChevronDown,
  UserCheck,
  Megaphone,
} from 'lucide-react'
import Link from 'next/link'
import { MessageList, type InboxMessage } from './MessageBubble'
import { ConversationAiPanel } from './ConversationAiPanel'
import { LeadTags } from './LeadTags'
import { LeadOriginView, useLeadOrigin } from './LeadOrigin'
import { contextVersionAdvanced, initialInboundMark, isAdTrackingSource, nextInboundMark, originEditReducer, persistedStageChanged } from '@/lib/lead-origin-details'
import { TemplateVariableMapping } from '@/components/leads/TemplateVariableMapping'
import { ChannelIcon, ChannelBadge, PlatformBadge, BotStatusPill, EmailEngagementBadge } from './ChannelBadge'
import { SOURCE_OPTIONS } from '@/components/leads/AddLeadModal'
import { MetaWindowBadge, MetaWindowBanner, getMetaWindowInfo } from './MetaWindowBadge'
import { cn } from '@/lib/utils'
import { buildContextPatch, canStartComposerIntent, contextFromLead, draftAfterAccepted, fillReplyTemplate, formatPendingDueAt, mergeContextDraft, unresolvedReplyVariables, upsertInboxMessages, type ComposerIntent, type SacContextDraft } from './sac-inbox-state'
import { renderTemplateVariableText, resolveTemplateVariableSource, templateVariableMapKey } from '@/lib/lead-template-variables'
import type { EmailEngagement } from '@/lib/email-engagement'
import { attentionMessageReferenceHref, isAttentionReturnHref, persistedSacContextSummary, type ConversationBaseHref, type ConversationReturnHref } from '@/lib/sac-attention-navigation'
import type { InboxThreadChannel } from '@/lib/inbox-messages'
import { ATTACHMENT_REQUEST_PREFIX, attachmentFormat, attachmentSizeError } from '@/lib/whatsapp/attachment'
import {
  AttachmentControls, AttachmentPreview, checkComposerAttachmentIntent, definitiveComposerAttachmentResponse,
  forgetComposerAttachment, rememberComposerAttachment, uploadComposerAttachment, useComposerRecording, type AttachmentDraft,
} from './ComposerAttachments'

const ACTIVE_CHAT_POLL_MS = 5_000
const DEFAULT_PIPELINE_COLUMNS = [
  { id: 'novo_contato', label: 'Novo Contato' }, { id: 'em_atendimento', label: 'Em Atendimento' },
  { id: 'qualificado', label: 'Qualificado' }, { id: 'agendado', label: 'Agendado / Reserva' },
  { id: 'compareceu', label: 'Compareceu' }, { id: 'fechado', label: 'Fechado / Ganho' },
  { id: 'perdido', label: 'Perdido' },
]
type ApprovedReply = { id: number; title: string; shortcut: string | null; body: string; variables: string[] | null; approvalState?: string }
type ApprovedMetaTemplate = { id: string; nome: string; categoria: string; idioma: string; status: 'APPROVED'; corpo: string; variaveis: string[] }
type PendingItem = { id: number; leadId: number; ruleType?: string | null; reason: string; dueAt: string | null; dueHasTime?: boolean | null; followUpHasTime?: boolean | null; leadName?: string | null; leadPhone?: string | null }

export interface ChatLead {
  id: number
  phone: string
  name: string | null
  email: string | null
  company: string | null
  jobTitle?: string | null
  notes: string | null
  eventType: string
  status: string | null
  priority?: number | null
  productName: string | null
  productValue: number | null
  platform: string | null
  channel: string
  botPaused: boolean
  botPausedAt: string | null
  botPausedBy: string | null
  trackingSource: string | null
  utmCampaign: string | null
  adsetName: string | null
  adName: string | null
  createdAt: string | null
  firstContactAt: string | null
  lastMessageAt?: string | null
  lastInboundAt?: string | null
  lastOutboundAt?: string | null
  // Nome de persona do bot desta empresa (ex.: "Clara" pro Dr. Lucas), vindo
  // de companies.agentDisplayName via sync-agents.ts. Nulo = nenhum agente
  // resolvido ainda; a UI cai no fallback genérico "Bot IA" (22/09/2026).
  agentDisplayName?: string | null
  emailEngagement?: EmailEngagement | null
  agentConversationId?: string | null
  agentCostUsd?: string | null
  agentInputTokens?: number | null
  agentOutputTokens?: number | null
  agentSyncedAt?: string | null
  requestSummary?: string | null
  requestMessageId?: number | null
  commitment?: string | null
  nextAction?: string | null
  humanOwnerMemberId?: number | null
  humanOwnerName?: string | null
  humanOwnerUserId?: string | null
  contextVersion?: number
  nextActionDueAt?: string | null
  sacCaseState?: string | null
  pipelineStage?: string | null
  responsibleAgent?: string | null
  followUpDate?: string | null
  followUpHasTime?: boolean
  followUpNote?: string | null
  reservation?: {
    id: string
    date: string
    reservedTime: string | null
    arrivalTime: string | null
    people: number | null
    totalValue: string | null
    status: string
    notes: string | null
    unifiedTables: boolean | null
    updatedAt: string | null
  } | null
}

export interface MirroredAppointment {
  nativeId: string
  consultationAt: string
  status: string
  origin: string | null
  cancelledAt: string | null
}

function formatBRL(centavos: number | null | undefined) {
  if (centavos == null) return 'R$ 0,00'
  return (centavos / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

export function ChatWindow({
  lead,
  initialMessages,
  appointments = [],
  initialHistory,
  backHref = '/inbox',
  conversationHref,
  initialContextOpen = false,
  highlightMessageId,
  threadChannel,
  availableThreadChannels,
}: {
  lead: ChatLead
  initialMessages: InboxMessage[]
  appointments?: MirroredAppointment[]
  initialHistory: { hasMore: boolean; nextCursor: string | null }
  backHref?: ConversationReturnHref
  conversationHref?: ConversationBaseHref
  initialContextOpen?: boolean
  highlightMessageId?: number | null
  threadChannel: InboxThreadChannel
  availableThreadChannels: InboxThreadChannel[]
}) {
  const [messages, setMessages] = useState<InboxMessage[]>(initialMessages)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [attachment, setAttachment] = useState<AttachmentDraft | null>(null)
  const [attachmentCaption, setAttachmentCaption] = useState('')
  const [attachmentProgress, setAttachmentProgress] = useState<string | null>(null)
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [attachmentPending, setAttachmentPending] = useState(false)
  const [pendingAttachment, setPendingAttachment] = useState<InboxMessage>()
  const attachmentUrlRef = useRef<string | null>(null)
  const sendingAttachmentRef = useRef(false)
  const submittedAttachmentRef = useRef<{ draft: AttachmentDraft; requestId: string } | null>(null)

  const clearAttachment = useCallback(() => {
    if (attachmentUrlRef.current) URL.revokeObjectURL(attachmentUrlRef.current)
    attachmentUrlRef.current = null
    setAttachment(null)
    setAttachmentCaption('')
  }, [])

  useEffect(() => () => {
    if (attachmentUrlRef.current) URL.revokeObjectURL(attachmentUrlRef.current)
  }, [])


  function selectAttachment(file: File) {
    const format = attachmentFormat(file.name)
    const error = !format ? 'Formato de arquivo não aceito.' : file.name.length > 200
      ? 'O nome do arquivo deve ter até 200 caracteres.' : format.kind === 'image' && file.size > 0 ? null : attachmentSizeError(format.kind, file.size)
    if (error || !format) {
      setAttachmentError(error)
      return
    }
    clearAttachment()
    const url = URL.createObjectURL(file.slice(0, file.size, format.mime))
    attachmentUrlRef.current = url
    setAttachment({ file, kind: format.kind, url })
    setAttachmentError(null)
    setSendError(null)
  }

  const recording = useComposerRecording(selectAttachment, setAttachmentError)
  const [refreshing, setRefreshing] = useState(false)
  const [showDetails, setShowDetails] = useState(initialContextOpen)
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false)
  const [hasMoreHistory, setHasMoreHistory] = useState(initialHistory.hasMore)
  const [historyCursor, setHistoryCursor] = useState(initialHistory.nextCursor)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [leadName, setLeadName] = useState(lead.name)
  const [isEditingName, setIsEditingName] = useState(false)
  const [editingName, setEditingName] = useState(lead.name ?? '')
  const [savingName, setSavingName] = useState(false)
  const [nameError, setNameError] = useState<string | null>(null)
  // Origem editável: o bloco Detalhes só rebusca depois do PATCH gravar
  // (refreshKey sobe no 'saved'); em erro o valor anterior volta.
  const [originEdit, dispatchOrigin] = useReducer(originEditReducer, { value: lead.trackingSource, previous: null, saving: false, refreshKey: 0 })
  const originValue = originEdit.value
  // Origem do lead buscada AO ABRIR a conversa (uma requisição por conversa,
  // nunca na lista) e compartilhada pelo selo do topo e pela aba Detalhes.
  // Falha é silenciosa para o chat: sem selo, e o erro só aparece em Detalhes.
  // Revalida (mantendo o valor anterior na tela) ao abrir a aba Detalhes e ao
  // chegar mensagem recebida nova do contato com a conversa aberta. O contador
  // sobe só em handler de clique e no retorno do polling, nunca em effect.
  const [originRevalidate, setOriginRevalidate] = useState(0)
  const inboundMarkRef = useRef<number | null>(initialInboundMark(initialMessages))
  // Etapa gravada que o Histórico já mostra; mudou no servidor (Kanban, outra aba), rebusca.
  const persistedStageRef = useRef<string | null>(lead.pipelineStage ?? null)
  // Versão gravada vista por último: mover e devolver o card entre dois polls
  // deixa a etapa igual, mas a versão avança e o Histórico tem eventos novos (3.2).
  const persistedVersionRef = useRef<number | null>(lead.contextVersion ?? null)
  const leadOrigin = useLeadOrigin(lead.id, `${originEdit.refreshKey}:${originRevalidate}`)
  const [savingOrigin, setSavingOrigin] = useState(false)
  const [originError, setOriginError] = useState<string | null>(null)

  // Controle de Pausa do Bot
  const [botPaused, setBotPaused] = useState(lead.botPaused)
  const [pauseLoading, setPauseLoading] = useState(false)
  const [pauseToast, setPauseToast] = useState<string | null>(null)

  // SAC Lote 1: Abas do Painel Lateral
  const [sidePanelTab, setSidePanelTab] = useState<'ai' | 'context' | 'notes' | 'pending' | 'info'>('context')

  // SAC Lote 1: Card de Contexto e Próxima Ação
  // The compact summary only reflects confirmed server data, never a local edit.
  const [persistedLead, setPersistedLead] = useState<ChatLead>(lead)
  const [contextDraft, setContextDraft] = useState(() => contextFromLead(lead))
  const { requestSummary, commitment, nextAction, nextActionDueAt, pipelineStage, followUpDate, followUpTime, followUpNote, sacCaseState, jobTitle } = contextDraft
  const contextDraftRef = useRef(contextDraft)
  const dirtyContextRef = useRef(new Set<keyof SacContextDraft>())
  const contextVersionRef = useRef(lead.contextVersion ?? 1)
  const savingContextRef = useRef(false)
  const [contextError, setContextError] = useState<string | null>(null)
  const [requestMessageId, setRequestMessageId] = useState(lead.requestMessageId ?? null)
  const [responsibleAgent, setResponsibleAgent] = useState(lead.responsibleAgent ?? null)
  const [humanOwner, setHumanOwner] = useState<string | number | null>(lead.humanOwnerName ?? lead.humanOwnerMemberId ?? lead.humanOwnerUserId ?? null)
  const [isEditingContext, setIsEditingContext] = useState(false)
  const [savingContext, setSavingContext] = useState(false)
  const [claiming, setClaiming] = useState(false)
  const [pipelineColumns, setPipelineColumns] = useState<Array<{ id: string; label: string }> | null>(null)
  const [historyMode, setHistoryMode] = useState(Boolean(highlightMessageId))
  useEffect(() => {
    if (threadChannel !== 'whatsapp' || historyMode) return
    let active = true
    const refreshAttachmentState = () => {
      if (sendingAttachmentRef.current) return
      void checkComposerAttachmentIntent(lead.id, false).then(status => {
        if (!active || sendingAttachmentRef.current) return
        setPendingAttachment(status.pending)
        setAttachmentPending(Boolean(status.message && !status.reconciled))
      }).catch(() => undefined)
    }
    refreshAttachmentState()
    window.addEventListener('focus', refreshAttachmentState)
    return () => {
      active = false
      window.removeEventListener('focus', refreshAttachmentState)
    }
  }, [lead.id, threadChannel, historyMode])
  const highlightedOnceRef = useRef(false)
  const [pendingItems, setPendingItems] = useState<PendingItem[]>([])
  const [loadingPending, setLoadingPending] = useState(false)
  const [pendingError, setPendingError] = useState<string | null>(null)
  const [variableReply, setVariableReply] = useState<ApprovedReply | null>(null)
  const [replyVariables, setReplyVariables] = useState<Record<string, string>>({})

  function editContextField(field: keyof SacContextDraft, value: string) {
    dirtyContextRef.current.add(field)
    contextDraftRef.current = { ...contextDraftRef.current, [field]: value }
    setContextDraft(contextDraftRef.current)
  }
  const setRequestSummary = (value: string) => editContextField('requestSummary', value)
  const setCommitment = (value: string) => editContextField('commitment', value)
  const setNextAction = (value: string) => editContextField('nextAction', value)
  const setNextActionDueAt = (value: string) => editContextField('nextActionDueAt', value)
  const setFollowUpNote = (value: string) => editContextField('followUpNote', value)

  const hydrateContext = useCallback((incoming: Partial<ChatLead>) => {
    const stageMoved = persistedStageChanged(persistedStageRef.current, incoming)
    const versionMoved = contextVersionAdvanced(persistedVersionRef.current, incoming)
    if (stageMoved) persistedStageRef.current = incoming.pipelineStage ?? null
    if (versionMoved) persistedVersionRef.current = incoming.contextVersion ?? null
    if (stageMoved || versionMoved) setOriginRevalidate(n => n + 1)
    // Selo e Detalhes acompanham a origem gravada (1.3b), sem pisar em edição pendente.
    if ('trackingSource' in incoming) dispatchOrigin({ type: 'server', value: incoming.trackingSource ?? null })
    setPersistedLead(previous => ({ ...previous, ...incoming }))
    const serverContext = contextFromLead(incoming)
    if (dirtyContextRef.current.size === 0) contextVersionRef.current = incoming.contextVersion ?? contextVersionRef.current
    contextDraftRef.current = mergeContextDraft(contextDraftRef.current, serverContext, dirtyContextRef.current)
    setContextDraft(contextDraftRef.current)
    setRequestMessageId(incoming.requestMessageId ?? null)
    setResponsibleAgent(incoming.responsibleAgent ?? null)
    setHumanOwner(incoming.humanOwnerName ?? incoming.humanOwnerMemberId ?? incoming.humanOwnerUserId ?? null)
  }, [])

  // SAC Lote 1: Notas Internas
  const [internalNotes, setInternalNotes] = useState<Array<{ id: number; body: string; authorName: string | null; createdAt: string | null }>>([])
  const [newNoteText, setNewNoteText] = useState('')
  const [loadingNotes, setLoadingNotes] = useState(false)
  const [savingNote, setSavingNote] = useState(false)

  // SAC Lote 1: Respostas Aprovadas
  const [showApprovedReplies, setShowApprovedReplies] = useState(false)
  const [approvedReplies, setApprovedReplies] = useState<ApprovedReply[]>([])
  const [loadingReplies, setLoadingReplies] = useState(false)
  const [replyFilter, setReplyFilter] = useState('')
  const [replyError, setReplyError] = useState<string | null>(null)
  const [approvedMetaTemplates, setApprovedMetaTemplates] = useState<ApprovedMetaTemplate[]>([])
  const [metaTemplatesMessage, setMetaTemplatesMessage] = useState<string | null>(null)
  const [loadingComposerOptions, setLoadingComposerOptions] = useState(false)
  const [selectedMetaTemplate, setSelectedMetaTemplate] = useState<ApprovedMetaTemplate | null>(null)
  const [metaTemplateVariables, setMetaTemplateVariables] = useState<Record<string, string>>({})

  // SAC Lote 2: Copiloto no Editor
  const [copilotLoading, setCopilotLoading] = useState(false)
  const [copilotError, setCopilotError] = useState<string | null>(null)
  const [copilotResult, setCopilotResult] = useState<{
    draft: string
    sources: Array<{ id?: number; title: string }>
    missingInfo: string[]
  } | null>(null)

  async function handleGenerateCopilotDraft() {
    setCopilotLoading(true)
    setCopilotError(null)
    try {
      const res = await fetch(`/api/inbox/${lead.id}/copilot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operatorDraft: text }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Falha ao gerar sugestão.')
      setCopilotResult({
        draft: data.draft,
        sources: data.sources || [],
        missingInfo: data.missingInfo || [],
      })
    } catch (err: unknown) {
      setCopilotError(err instanceof Error ? err.message : 'Erro ao gerar sugestão do Copiloto.')
    } finally {
      setCopilotLoading(false)
    }
  }

  function handleApplyCopilotDraft() {
    if (!copilotResult) return
    setText(current => current.trim() ? `${current.trim()}\n\n${copilotResult.draft}` : copilotResult.draft)
    setCopilotResult(null)
    textareaRef.current?.focus()
  }

  const messagesContainerRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const loadingHistoryRef = useRef(false)
  const didInitialScrollRef = useRef(false)
  const shouldScrollToBottomRef = useRef(true)
  const prependScrollHeightRef = useRef<number | null>(null)
  const pendingIntentRef = useRef<ComposerIntent | null>(null)

  const reconcileSendOutcome = useCallback((incoming: InboxMessage[]) => {
    const intent = pendingIntentRef.current
    if (!intent) return
    const outcome = incoming.find(message => message.clientRequestId === intent.clientRequestId)
    if (outcome?.sendState === 'accepted') {
      pendingIntentRef.current = null
      setText(current => draftAfterAccepted(current, intent.content))
      setSendError(null)
    } else if (outcome?.sendState === 'failed') {
      pendingIntentRef.current = { ...intent, state: 'failed' }
    }
  }, [])

  const refresh = useCallback(
    async (silent = false) => {
      if (!silent) setRefreshing(true)
      try {
        const params = new URLSearchParams({ thread: threadChannel })
        if (historyMode && highlightMessageId) params.set('aroundMessageId', String(highlightMessageId))
        const res = await fetch(`/api/inbox/${lead.id}?${params.toString()}`, { cache: 'no-store' })
        if (res.ok) {
          const data = await res.json()
          if (data.messages) {
            const container = messagesContainerRef.current
            shouldScrollToBottomRef.current = !!container
              && container.scrollHeight - container.scrollTop - container.clientHeight < 120
            setMessages(prev => upsertInboxMessages(prev, data.messages as InboxMessage[]))
            reconcileSendOutcome(data.messages as InboxMessage[])
            const inbound = nextInboundMark(inboundMarkRef.current, data.messages as InboxMessage[])
            inboundMarkRef.current = inbound.mark
            if (inbound.revalidate) setOriginRevalidate(n => n + 1)
          }
          if (data.lead) hydrateContext(data.lead)
          if (data.lead && typeof data.lead.botPaused === 'boolean') {
            setBotPaused(data.lead.botPaused)
          }
          if (data.lead && 'name' in data.lead) {
            setLeadName(data.lead.name ?? null)
          }
        }
      } catch {
        /* silencioso */
      } finally {
        if (!silent) setRefreshing(false)
      }
    },
    [lead.id, historyMode, highlightMessageId, threadChannel, hydrateContext, reconcileSendOutcome]
  )

  useEffect(() => {
    if (historyMode || !shouldScrollToBottomRef.current || !messagesContainerRef.current) return
    messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight
    shouldScrollToBottomRef.current = false
    didInitialScrollRef.current = true
  }, [messages, historyMode])

  useEffect(() => {
    if (!historyMode || !highlightMessageId || highlightedOnceRef.current) return
    const target = messagesContainerRef.current?.querySelector<HTMLElement>(`[data-message-id="${highlightMessageId}"]`)
    if (!target) return
    target.scrollIntoView({ block: 'center' })
    highlightedOnceRef.current = true
    didInitialScrollRef.current = true
  }, [messages, historyMode, highlightMessageId])

  useEffect(() => {
    let cancelled = false
    fetch('/api/pipeline/columns', { cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error('Não foi possível carregar as etapas do CRM.')
      const data = await response.json()
      if (cancelled) return
      const columns = Array.isArray(data.columns) ? data.columns : DEFAULT_PIPELINE_COLUMNS
      setPipelineColumns(columns.filter((column: { id?: unknown; label?: unknown }) => typeof column.id === 'string' && typeof column.label === 'string'))
    }).catch(error => { if (!cancelled) setContextError(error.message) })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!showDetails) return
    const handler = (event: KeyboardEvent) => { if (event.key === 'Escape') setShowDetails(false) }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [showDetails])

  useEffect(() => {
    const t = setTimeout(() => {
      setLeadName(lead.name)
      setEditingName(lead.name ?? '')
      setIsEditingName(false)
      setNameError(null)
    }, 0)
    return () => clearTimeout(t)
  }, [lead.id, lead.name])

  useEffect(() => {
    if (isEditingName) {
      nameInputRef.current?.focus()
      nameInputRef.current?.select()
    }
  }, [isEditingName])

  // Preserva exatamente a mensagem que estava no topo quando um lote antigo
  // é prependado. useLayoutEffect roda depois do DOM novo e antes do paint,
  // evitando salto visual e uma segunda paginação disparada pelo scrollTop=0.
  useLayoutEffect(() => {
    const previousHeight = prependScrollHeightRef.current
    const container = messagesContainerRef.current
    if (previousHeight == null || !container) return
    container.scrollTop += container.scrollHeight - previousHeight
    prependScrollHeightRef.current = null
  }, [messages])

  useEffect(() => {
    if (historyMode) return
    const firstRefresh = setTimeout(() => refresh(true), 0)
    // Aba escondida (ex.: fixada no navegador durante a noite) não consulta o banco;
    // ao voltar a ficar visível, atualiza na hora.
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') refresh(true)
    }, ACTIVE_CHAT_POLL_MS)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh(true)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearTimeout(firstRefresh)
      clearInterval(t)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [refresh, historyMode])

  const loadOlderMessages = useCallback(async () => {
    if (!historyCursor || !hasMoreHistory || loadingHistoryRef.current) return
    const container = messagesContainerRef.current
    const previousHeight = container?.scrollHeight ?? 0
    loadingHistoryRef.current = true
    setLoadingHistory(true)
    try {
      const params = new URLSearchParams({ before: historyCursor, thread: threadChannel })
      const res = await fetch(`/api/inbox/${lead.id}?${params.toString()}`, { cache: 'no-store' })
      if (!res.ok) return
      const data = await res.json()
      const older = (data.messages || []) as InboxMessage[]
      prependScrollHeightRef.current = previousHeight
      setMessages(prev => {
        const merged = new Map(older.map(message => [message.id, message]))
        for (const message of prev) merged.set(message.id, message)
        return [...merged.values()].sort((a, b) => {
          const timeDiff = new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
          return timeDiff || a.id - b.id
        })
      })
      setHasMoreHistory(Boolean(data.history?.hasMore))
      setHistoryCursor(data.history?.nextCursor ?? null)
    } finally {
      loadingHistoryRef.current = false
      setLoadingHistory(false)
    }
  }, [hasMoreHistory, historyCursor, lead.id, threadChannel])

  const handleMessagesScroll = useCallback(() => {
    const container = messagesContainerRef.current
    if (
      didInitialScrollRef.current
      && container
      && container.scrollHeight > container.clientHeight
      && container.scrollTop < 120
    ) loadOlderMessages()
  }, [loadOlderMessages])


  async function handleToggleBotPause() {
    if (pauseLoading) return
    setPauseLoading(true)
    const nextState = !botPaused
    try {
      const res = await fetch(`/api/inbox/${lead.id}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: nextState }),
      })
      if (res.ok) {
        const data = await res.json()
        setBotPaused(data.botPaused)
        // Gramado Plaza: se a gravação no banco da Gabi falhou, não mostrar sucesso.
        setPauseToast(
          data.gabi?.ok === false
            ? '⚠️ Pausa salva no SAC, mas a Gabi NÃO foi avisada. Repita em instantes.'
            : data.botPaused
              ? '⏸️ Bot pausado! O atendimento foi assumido por operador humano.'
              : '🟢 Bot retomado! O assistente virtual voltará a responder automaticamente.'
        )
        setTimeout(() => setPauseToast(null), data.gabi?.ok === false ? 9000 : 4000)
      } else {
        const errData = await res.json().catch(() => ({}))
        setPauseToast(`❌ ${errData.error || 'Não foi possível alterar a pausa do bot.'}`)
        setTimeout(() => setPauseToast(null), 4000)
      }
    } catch {
      setPauseToast('❌ Erro de conexão ao alterar pausa do bot.')
      setTimeout(() => setPauseToast(null), 4000)
    } finally {
      setPauseLoading(false)
    }
  }

  async function saveLeadOrigin(next: string) {
    if (savingOrigin || next === (originValue ?? '')) return
    dispatchOrigin({ type: 'start', next })
    setOriginError(null)
    setSavingOrigin(true)
    try {
      const res = await fetch(`/api/leads/${lead.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackingSource: next }),
      })
      if (!res.ok) throw new Error('Falha ao salvar a origem')
      dispatchOrigin({ type: 'saved' })
    } catch {
      dispatchOrigin({ type: 'failed' })
      setOriginError('Não foi possível salvar a origem.')
    } finally {
      setSavingOrigin(false)
    }
  }

  function startEditingName() {
    if (savingName) return
    setEditingName(leadName ?? '')
    setNameError(null)
    setIsEditingName(true)
  }

  function cancelEditingName() {
    setEditingName(leadName ?? '')
    setIsEditingName(false)
    setNameError(null)
  }

  async function saveLeadName() {
    if (savingName) return
    const nextName = editingName.trim()
    const previousName = leadName

    if (!nextName) {
      setEditingName(previousName ?? '')
      setIsEditingName(false)
      setNameError('Nome obrigatório')
      return
    }

    if (nextName === (previousName ?? '').trim()) {
      setIsEditingName(false)
      setNameError(null)
      return
    }

    setLeadName(nextName)
    setIsEditingName(false)
    setNameError(null)
    setSavingName(true)

    try {
      const res = await fetch(`/api/leads/${lead.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: nextName }),
      })

      if (!res.ok) throw new Error('Falha ao salvar o nome')
      const data = await res.json()
      setLeadName(data.lead?.name ?? nextName)
    } catch {
      setLeadName(previousName)
      setEditingName(previousName ?? '')
      setNameError('Não foi possível salvar')
    } finally {
      setSavingName(false)
    }
  }

  // ── SAC Lote 1: Handlers de Notas Internas ─────────────────────────────────
  const loadNotes = useCallback(async () => {
    setLoadingNotes(true)
    try {
      const res = await fetch(`/api/inbox/${lead.id}/notes`)
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Não foi possível carregar as notas internas.')
      setInternalNotes(data.notes || [])
    } catch (error) {
      setContextError(error instanceof Error ? error.message : 'Erro de conexão ao carregar notas.')
    } finally {
      setLoadingNotes(false)
    }
  }, [lead.id])

  async function handleCreateNote(e: React.FormEvent) {
    e.preventDefault()
    if (!newNoteText.trim() || savingNote) return
    const submittedNote = newNoteText.trim()
    setSavingNote(true)
    try {
      const res = await fetch(`/api/inbox/${lead.id}/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: submittedNote }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Não foi possível salvar a nota interna.')
      setNewNoteText(current => draftAfterAccepted(current, submittedNote))
      await loadNotes()
    } catch (error) {
      setContextError(error instanceof Error ? error.message : 'Erro de conexão ao salvar nota.')
    } finally {
      setSavingNote(false)
    }
  }

  async function handleDeleteNote(noteId: number) {
    try {
      const res = await fetch(`/api/inbox/${lead.id}/notes/${noteId}`, { method: 'DELETE' })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Não foi possível excluir a nota interna.')
      setInternalNotes(prev => prev.filter(n => n.id !== noteId))
    } catch (error) {
      setContextError(error instanceof Error ? error.message : 'Erro de conexão ao excluir nota.')
    }
  }

  // ── Composer: respostas SAC e templates Meta da empresa atual ─────────────
  const loadComposerOptions = useCallback(async () => {
    setLoadingReplies(true)
    setLoadingComposerOptions(true)
    setReplyError(null)
    try {
      const res = await fetch(`/api/inbox/${lead.id}/composer-options?thread=${encodeURIComponent(threadChannel)}`, { cache: 'no-store' })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Não foi possível carregar as mensagens aprovadas.')
      setApprovedReplies((data.replies || []).filter((reply: ApprovedReply) => reply.approvalState === 'approved'))
      setApprovedMetaTemplates(data.templates || [])
      setMetaTemplatesMessage(data.metaMessage || null)
    } catch (error) {
      setReplyError(error instanceof Error ? error.message : 'Erro de conexão ao carregar mensagens aprovadas.')
    } finally {
      setLoadingReplies(false)
      setLoadingComposerOptions(false)
    }
  }, [lead.id, threadChannel])

  function insertPreparedReply(body: string) {
    setSelectedMetaTemplate(null)
    setMetaTemplateVariables({})
    setText(previous => previous.trim() ? `${previous}\n\n${body}` : body)
    setVariableReply(null)
    setReplyVariables({})
    setShowApprovedReplies(false)
    textareaRef.current?.focus()
  }

  function handleInsertReply(reply: ApprovedReply) {
    const metaWindow = getMetaWindowInfo(persistedLead)
    if (metaWindow.requiresTemplate && threadChannel === 'whatsapp') {
      setReplyError(`A janela de ${metaWindow.windowHours}h está fechada. Nesta conversa, selecione um template Meta aprovado.`)
      return
    }
    const prepared = fillReplyTemplate(reply.body, { nome: leadName, produto: lead.productName })
    const missing = unresolvedReplyVariables(prepared)
    if (missing.length) {
      setVariableReply({ ...reply, body: prepared })
      setReplyVariables(Object.fromEntries(missing.map(variable => [variable, ''])))
      return
    }
    insertPreparedReply(prepared)
  }

  function templatePreview(template: ApprovedMetaTemplate, variables: Record<string, string>) {
    return renderTemplateVariableText(template.corpo, variables, {
      name: leadName ?? lead.name ?? '',
      email: lead.email ?? '',
      phone: lead.phone,
      productName: lead.productName ?? '',
    })
  }

  function handleSelectMetaTemplate(template: ApprovedMetaTemplate) {
    if (threadChannel !== 'whatsapp') return
    const variables = Object.fromEntries(template.variaveis.map(variable => [templateVariableMapKey(variable), '']))
    setSelectedMetaTemplate(template)
    setMetaTemplateVariables(variables)
    setReplyError(null)
    setText(templatePreview(template, variables))
  }

  const selectedTemplateComplete = !selectedMetaTemplate || selectedMetaTemplate.variaveis.every(variable => Boolean(metaTemplateVariables[templateVariableMapKey(variable)]?.trim()))

  async function loadPending() {
    setLoadingPending(true)
    setPendingError(null)
    try {
      const response = await fetch('/api/inbox/pending', { cache: 'no-store' })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Não foi possível carregar as pendências.')
      setPendingItems(data.items || data.pending || [])
    } catch (error) {
      setPendingError(error instanceof Error ? error.message : 'Erro de conexão.')
    } finally {
      setLoadingPending(false)
    }
  }

  async function resolvePending(id: number, state: 'resolvido' | 'descartado') {
    try {
      const response = await fetch(`/api/inbox/pending/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ state }) })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Não foi possível atualizar a pendência.')
      setPendingItems(previous => previous.filter(item => item.id !== id))
    } catch (error) {
      setPendingError(error instanceof Error ? error.message : 'Erro de conexão.')
    }
  }

  async function returnToCurrentHistory() {
    try {
      const response = await fetch(`/api/inbox/${lead.id}?thread=${encodeURIComponent(threadChannel)}`, { cache: 'no-store' })
      if (!response.ok) throw new Error('Não foi possível carregar a conversa atual.')
      const data = await response.json()
      shouldScrollToBottomRef.current = true
      setMessages(data.messages || [])
      const inbound = nextInboundMark(inboundMarkRef.current, (data.messages || []) as InboxMessage[])
      inboundMarkRef.current = inbound.mark
      if (inbound.revalidate) setOriginRevalidate(n => n + 1)
      setHasMoreHistory(Boolean(data.history?.hasMore))
      setHistoryCursor(data.history?.nextCursor ?? null)
      setHistoryMode(false)
      if (data.lead) hydrateContext(data.lead)
    } catch (error) {
      setSendError(error instanceof Error ? error.message : 'Erro de conexão.')
    }
  }

  const filteredReplies = approvedReplies.filter(r => {
    if (!replyFilter.trim()) return true
    const q = replyFilter.toLowerCase()
    return (
      r.title.toLowerCase().includes(q) ||
      (r.shortcut && r.shortcut.toLowerCase().includes(q)) ||
      r.body.toLowerCase().includes(q)
    )
  })
  const filteredMetaTemplates = approvedMetaTemplates.filter(template => {
    if (!replyFilter.trim()) return true
    const q = replyFilter.toLowerCase()
    return template.nome.toLowerCase().includes(q)
      || template.idioma.toLowerCase().includes(q)
      || template.categoria.toLowerCase().includes(q)
      || template.corpo.toLowerCase().includes(q)
  })

  // ── SAC Lote 1: Handlers de Atendimento Humano & Contexto ──────────────────
  async function handleClaim() {
    setClaiming(true)
    setContextError(null)
    try {
      const response = await fetch(`/api/inbox/${lead.id}/claim`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedContextVersion: contextVersionRef.current }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Não foi possível assumir este atendimento.')
      if (data.lead) hydrateContext(data.lead)
      setBotPaused(data.lead?.botPaused ?? data.botPaused ?? botPaused)
      setPauseToast(data.gabi?.ok === false
        ? '⚠️ Atendimento assumido no SAC, mas a Gabi NÃO foi avisada. Pause a conversa de novo em instantes.'
        : 'Atendimento assumido pelo responsável autenticado.')
      setTimeout(() => setPauseToast(null), data.gabi?.ok === false ? 9000 : 3500)
    } catch (error) {
      setContextError(error instanceof Error ? error.message : 'Erro de conexão ao assumir o atendimento.')
    } finally {
      setClaiming(false)
    }
  }

  async function saveContextFields(fields = new Set(dirtyContextRef.current)): Promise<boolean> {
    if (!fields.size) return true
    if (savingContextRef.current) return false
    savingContextRef.current = true
    setSavingContext(true)
    setContextError(null)
    const sentDraft = { ...contextDraftRef.current }
    try {
      const patch = buildContextPatch(sentDraft, fields, contextVersionRef.current)
      if ('followUpDate' in patch && !('followUpHasTime' in patch)) {
        patch.followUpHasTime = Boolean(sentDraft.followUpDate.trim() && sentDraft.followUpTime.trim())
      }
      const response = await fetch(`/api/inbox/${lead.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const data = await response.json()
      if (!response.ok) {
        if (response.status === 409) {
          setContextError('Outro operador atualizou este atendimento. Sua edição foi mantida. Recarregue o contexto antes de salvar novamente.')
        } else setContextError(data.error || 'Não foi possível salvar o contexto. Sua edição foi mantida.')
        return false
      }
      for (const field of fields) {
        if (contextDraftRef.current[field] === sentDraft[field]) dirtyContextRef.current.delete(field)
      }
      contextVersionRef.current = data.lead?.contextVersion ?? contextVersionRef.current + 1
      if (data.lead) hydrateContext(data.lead)
      // Fatia 3: etapa gravada vira evento no Histórico; rebusca a origem (sem piscar).
      if (fields.has('pipelineStage')) setOriginRevalidate(n => n + 1)
      setPauseToast('Contexto atualizado com sucesso!')
      setTimeout(() => setPauseToast(null), 3000)
      return true
    } catch {
      setContextError('Erro de conexão ao salvar. Sua edição foi mantida.')
      return false
    } finally {
      savingContextRef.current = false
      setSavingContext(false)
    }
  }

  async function handleSaveContext() {
    if (await saveContextFields()) setIsEditingContext(false)
  }

  async function changeSavedContext(field: keyof SacContextDraft, value: string) {
    if (savingContextRef.current) return
    const previous = contextDraftRef.current[field]
    editContextField(field, value)
    if (!await saveContextFields(new Set([field]))) {
      contextDraftRef.current = { ...contextDraftRef.current, [field]: previous }
      dirtyContextRef.current.delete(field)
      setContextDraft(contextDraftRef.current)
    }
  }

  async function changeFollowUpDate(nextDate: string) {
    if (savingContextRef.current) return
    const previousDate = contextDraftRef.current.followUpDate
    const previousTime = contextDraftRef.current.followUpTime
    editContextField('followUpDate', nextDate)
    if (!nextDate) editContextField('followUpTime', '')
    const fieldsToSave = new Set<keyof SacContextDraft>(
      !nextDate || contextDraftRef.current.followUpTime ? ['followUpDate', 'followUpTime'] : ['followUpDate'],
    )
    if (!await saveContextFields(fieldsToSave)) {
      contextDraftRef.current = { ...contextDraftRef.current, followUpDate: previousDate, followUpTime: previousTime }
      dirtyContextRef.current.delete('followUpDate')
      dirtyContextRef.current.delete('followUpTime')
      setContextDraft(contextDraftRef.current)
    }
  }

  async function changeFollowUpTime(nextTime: string) {
    if (savingContextRef.current || !contextDraftRef.current.followUpDate) return
    const previousTime = contextDraftRef.current.followUpTime
    editContextField('followUpTime', nextTime)
    if (!await saveContextFields(new Set(['followUpDate', 'followUpTime']))) {
      contextDraftRef.current = { ...contextDraftRef.current, followUpTime: previousTime }
      dirtyContextRef.current.delete('followUpTime')
      setContextDraft(contextDraftRef.current)
    }
  }

  function showAttachmentMessage(message?: InboxMessage) {
    if (!message || !Number.isSafeInteger(message.id) || message.leadId !== lead.id) return
    setMessages(previous => upsertInboxMessages(previous, [message]))
    shouldScrollToBottomRef.current = true
  }

  async function handleAttachmentSend(draft?: AttachmentDraft) {
    if (sendingAttachmentRef.current) return
    sendingAttachmentRef.current = true
    setSending(true)
    setSendError(null)
    let finalStarted = false
    try {
      const status = await checkComposerAttachmentIntent(lead.id)
      setPendingAttachment(status.pending)
      const localPending = Boolean(status.message && !status.reconciled)
      showAttachmentMessage(status.message ?? status.pending)
      setAttachmentPending(localPending)
      if (localPending) {
        setSendError('O envio está em processamento ou incerto. Aguarde dez minutos a partir da tentativa para enviar o mesmo anexo.')
        return
      }
      if (status.reconciled) {
        if (status.message?.sendState === 'accepted') {
          const submitted = submittedAttachmentRef.current
          if (submitted?.draft === attachment && submitted?.requestId === status.message.clientRequestId) clearAttachment()
        } else setSendError(status.message?.sendError || 'O envio anterior foi encerrado. Você pode enviar o anexo novamente.')
        return
      }
      if (!draft) return

      const caption = draft.kind === 'audio' ? '' : attachmentCaption.trim()
      const requestId = ATTACHMENT_REQUEST_PREFIX + (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}_${Math.random().toString(36).slice(2)}`)
      const { response, data } = await uploadComposerAttachment(
        lead.id, draft, requestId, lead.phone, caption, status.scope, () => {
          setAttachmentProgress('Enviando anexo…')
          // Grava antes da primeira requisição que pode chegar ao provedor.
          rememberComposerAttachment(lead.id, status.scope, requestId)
          submittedAttachmentRef.current = { draft, requestId }
          finalStarted = true
        },
      )
      const message = data.message as InboxMessage | undefined
      showAttachmentMessage(message)
      if (message?.sendState === 'uncertain' || message?.sendState === 'pending') setPendingAttachment(message)
      const definitive = definitiveComposerAttachmentResponse(response, data, requestId)
      if (finalStarted && definitive) forgetComposerAttachment(lead.id, { scope: status.scope, requestId })
      if (response.status === 409) {
        const latest = await checkComposerAttachmentIntent(lead.id).catch(() => null)
        if (latest) setPendingAttachment(latest.pending)
      }
      if (definitive && response.ok && message?.sendState === 'accepted' && message.clientRequestId === requestId) {
        clearAttachment()
      } else {
        setAttachmentPending(finalStarted && !definitive)
        setSendError(data.error || 'Não foi possível confirmar o envio do anexo. Confira seu estado antes de tentar novamente.')
      }
    } catch {
      if (finalStarted) setAttachmentPending(true)
      setSendError(finalStarted ? 'O envio do anexo está incerto. Confira seu estado antes de tentar novamente.'
        : 'Não foi possível consultar ou carregar o anexo. Tente novamente.')
    } finally {
      sendingAttachmentRef.current = false
      setSending(false)
      setAttachmentProgress(null)
    }
  }

  async function handleSend() {
    if (recording.phase !== 'idle' || sending) return
    if (attachment && threadChannel === 'whatsapp' && !selectedMetaTemplate && !historyMode) {
      if (!attachmentPending) return handleAttachmentSend(attachment)
      return
    }
    if (!text.trim() && !selectedMetaTemplate) return
    if (historyMode) {
      setSendError('Volte para a conversa atual antes de enviar uma mensagem.')
      return
    }
    const content = text.trim()
    const metaWindow = getMetaWindowInfo(persistedLead)
    if (threadChannel === 'whatsapp' && metaWindow.requiresTemplate && !selectedMetaTemplate) {
      setSendError(`A janela de ${metaWindow.windowHours}h está fechada. Selecione um template Meta aprovado antes de enviar.`)
      return
    }
    if (selectedMetaTemplate) {
      const missingTemplateVariables = selectedMetaTemplate.variaveis
        .map(variable => templateVariableMapKey(variable))
        .filter(index => !metaTemplateVariables[index]?.trim())
      if (missingTemplateVariables.length) {
        setSendError(`Preencha as variáveis obrigatórias: ${missingTemplateVariables.map(index => `{{${index}}}`).join(', ')}.`)
        return
      }
    } else {
      const missingVariables = unresolvedReplyVariables(content)
      if (missingVariables.length) {
        setSendError(`Preencha as variáveis antes de enviar: ${missingVariables.join(', ')}.`)
        return
      }
    }
    if (!canStartComposerIntent(pendingIntentRef.current, content)) {
      setSendError('Há um envio anterior em processamento ou com resultado incerto. Verifique seu estado antes de enviar outro texto; seu rascunho foi mantido.')
      return
    }
    setSending(true)
    setSendError(null)
    const previousIntent = pendingIntentRef.current
    const intent: ComposerIntent = previousIntent?.content === content ? previousIntent : {
      clientRequestId: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `req_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      content, state: 'pending',
    }
    pendingIntentRef.current = intent
    try {
      const conversationLead = {
        name: leadName ?? lead.name ?? '',
        email: lead.email ?? '',
        phone: lead.phone,
        productName: lead.productName ?? '',
      }
      const response = await fetch(`/api/inbox/${lead.id}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client-Request-Id': intent.clientRequestId },
        body: JSON.stringify({
          content: intent.content,
          clientRequestId: intent.clientRequestId,
          threadChannel,
          ...(selectedMetaTemplate ? {
            messageType: 'template',
            templateName: selectedMetaTemplate.nome,
            templateLanguage: selectedMetaTemplate.idioma,
            templateVariables: Object.fromEntries(selectedMetaTemplate.variaveis.map(variable => {
              const key = templateVariableMapKey(variable)
              return [key, resolveTemplateVariableSource(metaTemplateVariables[key], conversationLead)]
            })),
          } : {}),
        }),
      })
      const data = await response.json().catch(() => ({}))
      const message = data.message ?? (Number.isInteger(data.id) ? data : null)
      if (message && Number.isInteger(message.id)) setMessages(previous => upsertInboxMessages(previous, [message as InboxMessage]))
      const state = message?.sendState ?? data.sendState
      if (response.status === 202 || state === 'pending' || state === 'uncertain') {
        pendingIntentRef.current = { ...intent, state: state === 'uncertain' ? 'uncertain' : 'pending' }
        setSendError(data.error || (state === 'uncertain' ? 'O resultado do envio é incerto. Verifique o estado antes de tentar novamente.' : 'Envio em processamento. Aguardando confirmação do transporte.'))
      } else if (response.ok && state !== 'failed') {
        setText(current => draftAfterAccepted(current, intent.content))
        setSelectedMetaTemplate(null)
        setMetaTemplateVariables({})
        pendingIntentRef.current = null
        shouldScrollToBottomRef.current = true
      } else {
        // Um conflito conserva a intenção original: não permite trocar seu payload por acidente.
        pendingIntentRef.current = { ...intent, state: response.status === 409 ? 'uncertain' : 'failed' }
        setSendError(data.error || 'Falha no transporte. Seu rascunho foi mantido.')
      }
    } catch {
      pendingIntentRef.current = { ...intent, state: 'uncertain' }
      setSendError('Erro de conexão: o resultado do envio é incerto. Seu rascunho foi mantido.')
    } finally {
      setSending(false)
    }
  }

  function handleComposerKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      handleSend()
    }
  }

  function handleNameKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault()
      saveLeadName()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancelEditingName()
    }
  }

  const displayName = leadName || lead.phone
  // Selo "Anúncio:" no topo: mesmo resultado da aba Detalhes
  // (origin.confirmedAdName: anúncio com evidência ligada a esta empresa).
  // Na rebusca após editar a origem o valor anterior fica até chegar o novo,
  // sem piscar; em erro, sem selo. Guarda de origem: só com a origem ATUAL
  // (inclusive editada) de anúncio.
  const adSummary = isAdTrackingSource(originValue) ? (leadOrigin.details?.origin?.confirmedAdName ?? null) : null
  const initials = displayName.split(' ').slice(0, 2).map(n => n[0]).join('').toUpperCase()
  // Fallback genérico preservado quando a empresa ainda não tem nome de
  // agente resolvido (companies.agentDisplayName nulo), pra nunca quebrar a
  // tela por falta desse dado.
  const agentLabel = lead.agentDisplayName?.trim() || 'Bot IA'
  const composerMetaWindow = getMetaWindowInfo(persistedLead)
  const showAttachmentControls = threadChannel === 'whatsapp' && !historyMode
  const activeAttachment = showAttachmentControls && !selectedMetaTemplate ? attachment : null
  const showWindowInfo = threadChannel === 'whatsapp' && persistedLead.lastInboundAt !== undefined
  const conversationBaseHref = conversationHref ?? (backHref === '/instagram' ? '/instagram' : '/inbox')
  const summary = persistedSacContextSummary(persistedLead)
  const savedContext = contextFromLead(persistedLead)
  const hasUnsavedContext = (Object.keys(contextDraft) as Array<keyof SacContextDraft>)
    .some(field => contextDraft[field] !== savedContext[field])
  const fromAttention = isAttentionReturnHref(backHref)
  const openContextPanel = () => { setShowDetails(true); setSidePanelTab('context') }
  const threadHref = (channel: InboxThreadChannel) => {
    const params = new URLSearchParams({ thread: channel })
    if (fromAttention) {
      params.set('from', 'attention')
      params.set('context', '1')
      if (backHref.includes('?')) {
        const returnQuery = new URLSearchParams(backHref.split('?')[1])
        params.set('attentionView', returnQuery.get('view') || 'all')
        params.set('attentionPage', returnQuery.get('page') || '1')
      }
    }
    return `${conversationBaseHref}/${lead.id}?${params.toString()}`
  }

  const channelLabel =
    threadChannel === 'instagram'
      ? 'Instagram Direct'
      : threadChannel === 'email'
        ? 'E-mail'
        : 'WhatsApp'

  const threadLabel = (channel: InboxThreadChannel) => (
    channel === 'instagram' ? 'Instagram' : channel === 'email' ? 'E-mail' : 'WhatsApp'
  )

  return (
    <div className="relative flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden bg-surface-base">
      {/* Coluna Principal do Chat */}
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Toast Notificação de Pausa do Bot */}
        {pauseToast && (
          <div className="absolute top-16 left-1/2 -translate-x-1/2 z-50 bg-surface-panel border border-brand-solid/30 text-fg px-4 py-2 rounded-xl shadow-lg flex items-center gap-2 text-micro font-medium animate-in fade-in slide-in-from-top-2">
            <Sparkles size={14} className="text-brand-ink" />
            <span>{pauseToast}</span>
          </div>
        )}

        {/* 1. Cabeçalho do Atendimento */}
        {fromAttention && <div className="shrink-0 border-b border-line-subtle bg-surface-panel px-3.5 py-2"><Link href={backHref} className="focus-ring inline-flex items-center gap-1.5 rounded-md text-micro font-semibold text-brand-ink hover:underline"><ArrowLeft size={13} />Voltar para Atender agora</Link></div>}
        <div className="studio-chat-header flex shrink-0 items-center gap-2 border-b border-line-subtle bg-surface-panel">
          <div className="studio-chat-identity flex min-w-0 flex-1 items-center gap-2">
            <Link
              href={backHref}
              aria-label="Voltar para conversas"
              className={cn('focus-ring lg:hidden flex items-center justify-center h-11 w-11 shrink-0 rounded-lg text-fg-muted transition-colors hover:text-fg hover:bg-surface-inset', fromAttention && 'hidden')}
            >
              <ArrowLeft size={18} />
            </Link>

            <div className="hidden size-10 shrink-0 items-center justify-center rounded-xl border border-line-subtle bg-surface-inset text-micro font-bold text-fg-muted sm:flex">
              {initials}
            </div>

            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-x-2">
                {isEditingName ? (
                  <input
                    ref={nameInputRef}
                    value={editingName}
                    onChange={e => setEditingName(e.target.value)}
                    onBlur={saveLeadName}
                    onKeyDown={handleNameKeyDown}
                    disabled={savingName}
                    aria-label="Nome do lead"
                    className="focus-ring min-w-0 max-w-[220px] rounded-md border border-line-subtle bg-surface-inset px-1.5 py-0.5 text-body font-bold leading-tight text-fg outline-none disabled:opacity-60"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={startEditingName}
                    disabled={savingName}
                    title="Editar nome"
                    className="group inline-flex min-w-0 max-w-[220px] items-center gap-1 text-left text-body font-bold leading-tight text-fg disabled:opacity-60"
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{displayName}</span>
                      <span className="mt-0.5 block truncate text-[11px] font-normal text-fg-subtle">
                        <span className="sm:hidden">{threadLabel(threadChannel)} · </span>{lead.phone}
                        {lead.productName && <span> · {lead.productName}</span>}
                      </span>
                    </span>
                    {savingName ? (
                      <Loader2 size={12} className="shrink-0 animate-spin text-fg-subtle" />
                    ) : (
                      <Pencil size={12} className="shrink-0 text-fg-faint opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
                    )}
                  </button>
                )}
                <div className="studio-chat-badges hidden flex-wrap items-center gap-1.5 sm:flex">
                  <ChannelBadge channel={threadChannel} />
                  <PlatformBadge platform={lead.platform || lead.trackingSource} eventType={lead.eventType} />
                  <EmailEngagementBadge engagement={lead.emailEngagement} />
                </div>
              </div>
              {nameError && (
                <p className="mt-0.5 text-[10px] font-medium text-red-500">
                  {nameError}
                </p>
              )}
            </div>
          </div>

          {/* Ações do Topo: acesso explícito ao contexto, bot, pendências e atualização */}
          <div className="studio-chat-actions ml-auto flex shrink-0 items-center gap-1">
            <button type="button" onClick={() => { setShowDetails(true); setSidePanelTab('pending'); void loadPending() }} title="Pendências de atendimento" aria-label="Abrir pendências de atendimento" className="hidden h-8 w-8 rounded-lg border border-line-subtle sm:flex items-center justify-center text-fg-muted hover:text-fg"><Clock size={14} /></button>
            <button type="button" onClick={() => { setShowDetails(true); setSidePanelTab('ai') }} title="Abrir camada de IA do atendimento" aria-label="Abrir camada de IA do atendimento" className={cn('hidden h-8 sm:inline-flex items-center gap-1.5 rounded-xl border px-2.5 text-micro font-semibold transition-colors cursor-pointer', showDetails && sidePanelTab === 'ai' ? 'border-brand-solid/40 bg-brand-glow text-brand-ink' : 'border-brand-solid/30 bg-brand-glow/50 text-brand-ink hover:bg-brand-glow')}><Sparkles size={14} /><span>IA</span></button>
            {/* BOTÃO PAUSAR / RETOMAR BOT */}
            <button
              type="button"
              aria-label={botPaused ? 'Retomar Bot' : 'Pausar Bot'}
              onClick={handleToggleBotPause}
              disabled={pauseLoading}
              title={botPaused ? 'Clique para retomar o robô de IA' : 'Clique para pausar o robô e assumir o atendimento manual'}
              className={cn(
                'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-[11px] font-bold transition-all cursor-pointer shadow-2xs select-none disabled:opacity-50',
                botPaused
                  ? 'border-amber-500/40 bg-amber-500/15 text-amber-600 dark:text-amber-400 hover:bg-amber-500/25'
                  : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/25'
              )}
            >
              {pauseLoading ? (
                <Loader2 size={13} className="animate-spin" />
              ) : botPaused ? (
                <Play size={13} className="fill-current" />
              ) : (
                <Pause size={13} className="fill-current" />
              )}
              <span className="hidden sm:inline">{botPaused ? 'Retomar Bot' : 'Pausar Bot'}</span>
            </button>

            {/* Contexto existente: abre diretamente a aba do card, sem alternar outra aba. */}
            <button
              type="button"
              onClick={openContextPanel}
              aria-expanded={showDetails && sidePanelTab === 'context'}
              aria-controls={`sac-context-panel-${lead.id}`}
              aria-label="Abrir contexto do atendimento"
              title="Abrir card de contexto do atendimento"
              className={cn(
                'focus-ring h-8 px-2.5 flex items-center justify-center gap-1.5 rounded-xl border text-micro font-semibold text-fg-subtle transition-colors hover:text-fg cursor-pointer',
                showDetails && sidePanelTab === 'context'
                  ? 'border-brand-solid/40 bg-surface-raised text-brand-ink'
                  : 'border-line-subtle bg-surface-inset hover:bg-surface-raised'
              )}
            >
              <FileText size={14} />
              <span className="hidden lg:inline">Contexto</span>
            </button>

            {/* Botão de Atualizar */}
            <button
              onClick={() => refresh(false)}
              disabled={refreshing}
              aria-label="Atualizar mensagens"
              title="Atualizar mensagens"
              className="hidden h-8 w-8 items-center justify-center rounded-xl border border-line-subtle bg-surface-inset text-fg-subtle transition-colors hover:text-fg hover:bg-surface-raised disabled:opacity-40 sm:flex"
            >
              <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        <details className="studio-chat-details shrink-0 overflow-y-auto overscroll-contain border-b border-line-subtle bg-surface-panel">
          <summary className="focus-ring flex min-h-11 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1 text-micro text-fg-muted">
            <ChevronDown size={15} className="studio-details-chevron shrink-0" />
            <span className="mr-auto font-semibold">Dados da conversa</span>
            {/* 26/12/2026 (Gastão): visível também no mobile — ele precisa saber de
                qual anúncio a pessoa veio pra conversar melhor com ela. */}
            {adSummary && (
              <span data-testid="lead-ad-summary" title={adSummary} className="inline-flex max-w-[240px] items-center gap-1.5 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 font-semibold text-amber-700 dark:text-amber-300">
                <Megaphone size={12} className="shrink-0" />
                <span className="truncate">Anúncio: {adSummary}</span>
              </span>
            )}
            <span className={cn('hidden items-center gap-1.5 rounded-full border px-2 py-0.5 font-semibold sm:inline-flex', summary.state === 'resolvido' ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'border-line-subtle bg-surface-inset text-fg')}>
              {summary.state === 'resolvido' ? <CheckCircle2 size={12} /> : <MessageSquare size={12} />}
              {summary.stateLabel}
            </span>
            {showWindowInfo && <MetaWindowBadge lead={persistedLead} />}
          </summary>
          <section aria-label="Resumo salvo do atendimento" className="space-y-2 border-t border-line-subtle px-3 py-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-micro">
              <span className="sm:hidden">{summary.stateLabel}</span>
              <span className="inline-flex min-w-0 items-center gap-1.5 text-fg-muted"><UserCheck size={12} className="shrink-0" /><span className="max-w-[220px] truncate" title={summary.owner}>{summary.owner}</span></span>
              {summary.dueLabel && <span className={cn('inline-flex items-center gap-1.5 font-semibold', summary.overdue ? 'text-rose-700 dark:text-rose-300' : 'text-fg-subtle')}><Clock size={12} />{summary.overdue ? 'Prazo vencido' : 'Prazo'}: {summary.dueLabel}</span>}
            </div>
            <p className="break-words text-micro text-fg-muted" title={summary.nextAction}><span className="font-semibold text-fg-subtle">Próxima ação: </span>{summary.nextAction}</p>
            {hasUnsavedContext && <p className="text-[10px] text-fg-subtle">O resumo mantém os dados salvos. Há alterações ainda não salvas no card.</p>}
            <label className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10px] text-fg-subtle">
              <span className="font-semibold uppercase tracking-wider text-fg-faint">Origem:</span>
              <select
                aria-label="Origem do lead"
                data-testid="lead-origin-select"
                value={originValue ?? ''}
                disabled={savingOrigin}
                onChange={event => void saveLeadOrigin(event.target.value)}
                className="h-11 min-w-0 max-w-full rounded-md border border-line-subtle bg-surface-inset px-1.5 py-0.5 text-[11px] text-fg disabled:opacity-60"
              >
                {originValue && !(originValue in SOURCE_OPTIONS) && (
                  <option value={originValue}>{originValue} (atual)</option>
                )}
                {!originValue && <option value="">Sem origem</option>}
                {Object.entries(SOURCE_OPTIONS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
              {savingOrigin && <Loader2 size={11} className="animate-spin" />}
              {originError && <span className="font-medium text-red-500">{originError}</span>}
            </label>
            {/* Fatia 3: etapa do funil também aqui (antes só na aba Contexto). Mesmo
                estado e mesma gravação versionada do seletor da aba Contexto
                (PATCH /api/inbox/:id), que grava o evento de etapa no Histórico. */}
            <label className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10px] text-fg-subtle">
              <span className="font-semibold uppercase tracking-wider text-fg-faint">Etapa do funil:</span>
              <select
                aria-label="Etapa do funil"
                data-testid="lead-stage-select"
                value={pipelineStage}
                disabled={!pipelineColumns || savingContext}
                onChange={event => void changeSavedContext('pipelineStage', event.target.value)}
                className="h-11 min-w-0 max-w-full rounded-md border border-line-subtle bg-surface-inset px-1.5 py-0.5 text-[11px] text-fg disabled:opacity-60"
              >
                {(!pipelineColumns || !pipelineColumns.some(column => column.id === pipelineStage)) && <option value={pipelineStage}>{pipelineStage}</option>}
                {pipelineColumns?.map(column => <option key={column.id} value={column.id}>{column.label}</option>)}
              </select>
              {savingContext && <Loader2 size={11} className="animate-spin" />}
              {contextError && <span className="font-medium text-red-500">{contextError}</span>}
            </label>
            {availableThreadChannels.length > 1 && (
              <div className="mt-2 flex flex-wrap items-center gap-1" aria-label="Conversas por canal">
                <span className="mr-1 text-[9px] font-semibold uppercase tracking-wider text-fg-faint">Conversas:</span>
                {availableThreadChannels.map(channel => (
                  <Link
                    key={channel}
                    href={threadHref(channel)}
                    scroll={false}
                    className={cn(
                      'inline-flex min-h-11 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold transition-colors',
                      channel === threadChannel
                        ? 'border-brand-solid/40 bg-brand-glow text-brand-ink'
                        : 'border-line-subtle bg-surface-inset text-fg-muted hover:text-fg',
                    )}
                  >
                    <ChannelIcon channel={channel} size={10} />
                    {threadLabel(channel)}
                  </Link>
                ))}
              </div>
            )}
          </section>
          {showWindowInfo && <MetaWindowBanner lead={persistedLead} />}
        </details>

        {historyMode && (
          <div role="status" className="border-b border-amber-500/20 bg-amber-500/10 px-3 py-2 text-micro text-fg flex flex-wrap items-center justify-between gap-2">
            <span>Histórico ao redor da mensagem #{highlightMessageId}. Atualizações e envio estão suspensos nesta visualização.</span>
            <button type="button" onClick={() => void returnToCurrentHistory()} className="font-semibold text-brand-ink underline">Voltar à conversa atual</button>
          </div>
        )}
        {/* 2. Área de Mensagens */}
        <div
          role="region"
          aria-label="Histórico da conversa"
          tabIndex={0}
          ref={messagesContainerRef}
          onScroll={handleMessagesScroll}
          className="studio-chat-thread scroll-thin min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain bg-surface-base"
        >
          {(hasMoreHistory || loadingHistory) && (
            <div className="flex justify-center pb-3">
              <button
                type="button"
                onClick={loadOlderMessages}
                disabled={loadingHistory}
                className="inline-flex items-center gap-1.5 rounded-full border border-line-subtle bg-surface-panel px-3 py-1.5 text-[11px] font-semibold text-fg-muted shadow-xs hover:text-fg disabled:opacity-60"
              >
                {loadingHistory ? <Loader2 size={12} className="animate-spin" /> : <ChevronUp size={12} />}
                {loadingHistory ? 'Carregando…' : 'Carregar mensagens anteriores'}
              </button>
            </div>
          )}
          <MessageList messages={messages} contactName={leadName} agentName={agentLabel} highlightMessageId={historyMode ? highlightMessageId : null} />
        </div>

        {/* 3. Área de Envio da Mensagem */}
        <div className="studio-chat-composer min-h-0 max-h-[min(65vh,calc(100dvh-10rem))] overflow-y-auto overscroll-contain scroll-thin border-t border-line-subtle bg-surface-panel p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] lg:pb-3 shrink-0 space-y-2">
          {sendError && (
            <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-400 text-micro flex items-center justify-between gap-2">
              <span className="flex-1">⚠️ {sendError}</span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleSend}
                  disabled={sending || recording.phase !== 'idle'}
                  className="font-semibold underline hover:text-rose-300 text-micro cursor-pointer disabled:opacity-50"
                >
                  Tentar de novo
                </button>
                <button
                  type="button"
                  onClick={() => setSendError(null)}
                  aria-label="Fechar aviso de envio"
                  className="text-fg-subtle hover:text-fg font-bold px-1"
                >
                  ×
                </button>
              </div>
            </div>
          )}
          {/* SAC Lote 1 e Lote 2: Atalhos para Respostas Aprovadas e Copiloto */}
          <div id="conversation-composer-tools" className={cn('studio-chat-composer-tools items-center justify-between gap-2 px-1 lg:flex', mobileToolsOpen ? 'flex' : 'hidden')}>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => { if (!showApprovedReplies) void loadComposerOptions(); setShowApprovedReplies(prev => !prev) }}
                disabled={loadingComposerOptions}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-line-subtle bg-surface-inset hover:bg-surface-raised text-fg-muted hover:text-fg text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
              >
                <Zap size={12} className="text-amber-400" />
                <span>Mensagens aprovadas</span>
                <ChevronDown size={11} className={cn("transition-transform", showApprovedReplies && "rotate-180")} />
              </button>

              <button
                type="button"
                onClick={handleGenerateCopilotDraft}
                disabled={copilotLoading}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-brand-solid/30 bg-brand-glow hover:bg-brand-solid/20 text-brand-ink text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
                title="Sugerir resposta contextual baseada nas fontes e respostas aprovadas"
              >
                {copilotLoading ? <Loader2 size={12} className="animate-spin text-brand-ink" /> : <Sparkles size={12} className="text-brand-ink" />}
                <span>{copilotLoading ? 'Gerando rascunho...' : 'Copiloto'}</span>
              </button>
            </div>
            <div className="hidden min-w-0 flex-wrap items-center justify-end gap-x-3 text-micro text-fg-subtle lg:flex">
              <span className="flex items-center gap-1.5">
                <ChannelIcon channel={lead.channel} size={12} />
                <span>Canal: <strong className="text-fg font-semibold">{channelLabel}</strong></span>
              </span>

              <span className="flex items-center gap-1 font-mono">
                {botPaused ? (
                  <span className="text-amber-500 font-semibold flex items-center gap-1">
                    <UserCog size={12} /> Bot pausado
                  </span>
                ) : (
                  <span className="text-emerald-500 font-semibold flex items-center gap-1">
                    <Bot size={12} /> {agentLabel} liberado
                  </span>
                )}
              </span>
            </div>
          </div>

          {/* Painel do Copiloto com Fontes e Inserção no Rascunho */}
          {copilotResult && (
            <div className="rounded-xl border border-brand-solid/40 bg-surface-panel p-3 shadow-xl space-y-2.5 animate-in fade-in duration-150">
              <div className="flex items-center justify-between pb-1.5 border-b border-line-subtle">
                <span className="text-[11px] font-bold text-fg flex items-center gap-1.5 uppercase tracking-wider">
                  <Sparkles size={13} className="text-brand-ink" />
                  Sugestão do Copiloto
                </span>
                <button
                  type="button"
                  onClick={() => setCopilotResult(null)}
                  aria-label="Descartar sugestão"
                  className="text-fg-subtle hover:text-fg p-0.5 rounded cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>

              {copilotResult.sources.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  {copilotResult.sources.map((s, i) => (
                    <span key={i} className="text-[10px] bg-surface-inset border border-line-subtle px-1.5 py-0.5 rounded text-fg-muted font-medium">
                      Fonte: {s.title}
                    </span>
                  ))}
                </div>
              )}

              {copilotResult.missingInfo.length > 0 && (
                <div className="text-[11px] bg-amber-500/10 border border-amber-500/20 text-amber-400 px-2.5 py-1 rounded-lg font-medium">
                  Atenção: confirme ou preencha as variáveis antes de enviar: {copilotResult.missingInfo.join(', ')}
                </div>
              )}

              <div className="bg-surface-inset border border-line-subtle rounded-lg p-2.5 text-[12px] text-fg whitespace-pre-wrap leading-relaxed select-text">
                {copilotResult.draft}
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setCopilotResult(null)}
                  className="px-2.5 py-1 text-micro text-fg-muted hover:text-fg rounded-lg transition-colors cursor-pointer"
                >
                  Descartar
                </button>
                <button
                  type="button"
                  onClick={handleApplyCopilotDraft}
                  className="px-3 py-1 bg-brand-solid text-on-accent text-micro font-semibold rounded-lg hover:opacity-90 transition-opacity cursor-pointer"
                >
                  Inserir no editor
                </button>
              </div>
            </div>
          )}

          {copilotError && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-2 text-micro text-rose-400 flex items-center justify-between">
              <span>{copilotError}</span>
              <button type="button" onClick={() => setCopilotError(null)} className="text-rose-400 hover:text-rose-300">
                <X size={12} />
              </button>
            </div>
          )}

          {showApprovedReplies && (
            <div className="max-h-[min(62vh,calc(100dvh-12rem))] min-h-0 overflow-y-auto overscroll-contain scroll-thin rounded-xl border border-line-subtle bg-surface-panel p-3 shadow-xl space-y-2 animate-in fade-in duration-150">
              <div className="flex items-center justify-between pb-1.5 border-b border-line-subtle">
                <span className="text-[11px] font-bold text-fg flex items-center gap-1.5 uppercase tracking-wider">
                  <Zap size={12} className="text-amber-400" />
                  Respostas Aprovadas (SAC)
                </span>
                <button
                  type="button"
                  onClick={() => setShowApprovedReplies(false)}
                  aria-label="Fechar respostas aprovadas"
                  className="text-fg-subtle hover:text-fg p-0.5 rounded cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>

              <input
                type="text"
                value={replyFilter}
                onChange={e => setReplyFilter(e.target.value)}
                placeholder="Buscar por nome, idioma ou conteúdo..."
                className="w-full bg-surface-inset border border-line-subtle rounded-lg px-2.5 py-1.5 text-micro text-fg placeholder:text-fg-faint focus:outline-none focus:border-brand-solid"
              />

              {replyError && <p role="alert" className="text-micro text-rose-400">{replyError}</p>}
              {composerMetaWindow.requiresTemplate && threadChannel === 'whatsapp' && (
                <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-micro text-amber-300">
                  A janela de {composerMetaWindow.windowHours}h está fechada: somente templates Meta APPROVED podem ser enviados nesta conversa.
                </p>
              )}
              {variableReply && (
                <form className="p-3 border-b border-line-subtle space-y-2" onSubmit={event => {
                  event.preventDefault()
                  const prepared = fillReplyTemplate(variableReply.body, replyVariables)
                  if (!unresolvedReplyVariables(prepared).length) insertPreparedReply(prepared)
                }}>
                  <p className="text-micro font-semibold text-fg">Preencha os dados de “{variableReply.title}”</p>
                  {Object.keys(replyVariables).map(variable => <label key={variable} className="block text-micro text-fg-muted">{variable}<input required value={replyVariables[variable]} onChange={event => setReplyVariables(previous => ({ ...previous, [variable]: event.target.value }))} className="mt-1 block w-full rounded-lg border border-line-subtle bg-surface-inset p-2 text-fg" /></label>)}
                  <div className="flex gap-3"><button type="submit" disabled={Object.values(replyVariables).some(value => !value.trim())} className="text-brand-ink font-semibold text-micro disabled:opacity-40">Inserir no rascunho</button><button type="button" onClick={() => setVariableReply(null)} className="text-fg-muted text-micro">Cancelar</button></div>
                </form>
              )}
              <div className="max-h-48 overflow-y-auto scroll-thin space-y-1 divide-y divide-line-subtle/50">
                {loadingReplies ? (
                  <p className="text-[11px] text-fg-muted p-2 text-center">Carregando respostas...</p>
                ) : filteredReplies.length === 0 ? (
                  <p className="text-[11px] text-fg-muted p-2 text-center">Nenhuma resposta encontrada.</p>
                ) : (
                  filteredReplies.map(reply => (
                    <button
                      key={reply.id}
                      type="button"
                      onClick={() => handleInsertReply(reply)}
                      disabled={composerMetaWindow.requiresTemplate && threadChannel === 'whatsapp'}
                      className="w-full text-left p-2 rounded-lg hover:bg-surface-inset transition-colors flex flex-col gap-0.5 cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-body font-semibold text-fg text-[12px]">{reply.title}</span>
                        {reply.shortcut && (
                          <span className="text-[10px] font-mono font-bold px-1.5 py-0.2 rounded bg-surface-raised border border-line-subtle text-amber-400">
                            {reply.shortcut}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-fg-muted truncate">{reply.body}</p>
                    </button>
                  ))
                )}
              </div>

              {threadChannel === 'whatsapp' && (
                <div className="space-y-2 border-t border-line-subtle pt-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-fg-subtle">Templates Meta aprovados</span>
                    <span className="text-[10px] text-fg-faint">WhatsApp · WABA da empresa</span>
                  </div>
                  {selectedMetaTemplate && (
                    <div className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 p-2 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-micro font-semibold text-fg">{selectedMetaTemplate.nome}</span>
                        <span className="text-[10px] text-cyan-300">{selectedMetaTemplate.status} · {selectedMetaTemplate.categoria} · {selectedMetaTemplate.idioma}</span>
                      </div>
                      <p className="text-[10px] font-mono text-fg-faint">Meta ID {selectedMetaTemplate.id || 'ausente'}</p>
                      <TemplateVariableMapping
                        variables={selectedMetaTemplate.variaveis}
                        values={metaTemplateVariables}
                        onChange={next => {
                          setMetaTemplateVariables(next)
                          setText(templatePreview(selectedMetaTemplate, next))
                        }}
                        preview={templatePreview(selectedMetaTemplate, metaTemplateVariables)}
                        idPrefix="conversation-template-variable"
                      />
                      <button type="button" onClick={() => { setSelectedMetaTemplate(null); setMetaTemplateVariables({}); setText('') }} className="text-micro text-fg-muted underline">Cancelar template</button>
                    </div>
                  )}
                  {loadingComposerOptions ? (
                    <p className="text-[11px] text-fg-muted p-2 text-center">Consultando templates da WABA...</p>
                  ) : filteredMetaTemplates.length === 0 ? (
                    <p className="text-[11px] text-fg-muted p-2 text-center">{metaTemplatesMessage || 'Nenhum template Meta APPROVED disponível para esta empresa.'}</p>
                  ) : (
                    <div className="max-h-48 overflow-y-auto scroll-thin space-y-1 divide-y divide-line-subtle/50">
                      {filteredMetaTemplates.map(template => (
                        <button key={`${template.nome}:${template.idioma}`} type="button" onClick={() => handleSelectMetaTemplate(template)} className="w-full text-left p-2 rounded-lg hover:bg-surface-inset transition-colors flex flex-col gap-1 cursor-pointer">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[12px] font-semibold text-fg">{template.nome}</span>
                            <span className="text-[10px] font-mono text-emerald-400">APPROVED · {template.idioma}</span>
                          </div>
                          <span className="text-[10px] text-fg-faint">{template.categoria}</span>
                          <p className="max-h-24 overflow-y-auto text-[11px] text-fg-muted whitespace-pre-wrap">{template.corpo || 'Template sem prévia textual.'}</p>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {activeAttachment && <AttachmentPreview
            attachment={activeAttachment} caption={attachmentCaption} disabled={sending} captionLocked={attachmentPending}
            onCaption={setAttachmentCaption} onKeyDown={handleComposerKeyDown}
            onRemove={() => { clearAttachment(); setAttachmentError(null); setSendError(null) }}
          />}
          {showAttachmentControls && (attachmentPending || pendingAttachment) && (
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" disabled={sending} onClick={() => handleAttachmentSend()}
                className="focus-ring w-fit px-2 py-1 text-micro text-fg-muted underline">
                Conferir estado do anexo
              </button>
            </div>
          )}
          {showAttachmentControls && attachmentError && (
            <div role="alert" className="flex items-center justify-between gap-2 text-micro text-rose-500">
              {attachmentError}
              <button type="button" aria-label="Fechar aviso de anexo" onClick={() => setAttachmentError(null)} className="size-8 shrink-0">
                <X size={14} />
              </button>
            </div>
          )}
          {(attachmentProgress || recording.phase !== 'idle') && (
            <p role="status" className="px-1 text-micro text-fg-muted">{attachmentProgress ?? (
              recording.phase === 'recording' ? 'Gravando áudio…' : 'Preparando gravação…'
            )}</p>
          )}
          {showAttachmentControls && recording.hint && !activeAttachment && (
            <p className="px-1 text-micro text-fg-muted">{recording.hint}</p>
          )}
          <div className="flex items-end gap-1 sm:gap-2">
            <button
              type="button"
              aria-label="Ferramentas de resposta"
              aria-expanded={mobileToolsOpen}
              aria-controls="conversation-composer-tools"
              onClick={() => setMobileToolsOpen(!mobileToolsOpen)}
              className="focus-ring grid size-11 shrink-0 place-items-center rounded-xl border border-line-subtle text-fg-muted lg:hidden"
            >
              <Plus size={19} className={mobileToolsOpen ? 'rotate-45' : undefined} />
            </button>
            {!activeAttachment && <textarea
              ref={textareaRef}
              value={text}
              onChange={e => { setSelectedMetaTemplate(null); setMetaTemplateVariables({}); setText(e.target.value) }}
              onKeyDown={handleComposerKeyDown}
              aria-label="Mensagem"
              placeholder="Escreva aqui..."
              rows={1}
              disabled={Boolean(selectedMetaTemplate)}
              className="focus-ring min-w-0 flex-1 resize-none rounded-xl border border-line-subtle bg-surface-inset px-4 py-2.5 text-body text-fg placeholder:text-fg-subtle outline-none max-h-32 overflow-y-auto scroll-thin leading-relaxed"
              style={{ minHeight: 44 }}
            />}
            {activeAttachment && <div className="flex-1" />}
            {showAttachmentControls && <AttachmentControls
              disabled={sending || Boolean(selectedMetaTemplate)} recordingSupported={recording.supported}
              phase={recording.phase} onFile={selectAttachment} onRecord={recording.start} onStop={recording.stop}
            />}
            <button
              onClick={handleSend}
              disabled={sending || historyMode || recording.phase !== 'idle' || Boolean(activeAttachment && attachmentPending) || (!activeAttachment && (
                (!text.trim() && !selectedMetaTemplate) || !selectedTemplateComplete || (composerMetaWindow.requiresTemplate && !selectedMetaTemplate)
              ))}
              aria-label="Enviar mensagem"
              title={`Enviar mensagem via ${channelLabel}`}
              className="focus-ring flex items-center justify-center h-11 w-11 shrink-0 rounded-xl bg-brand-solid text-on-accent transition-opacity hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shadow-xs"
            >
              {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
            </button>
          </div>
        </div>
      </div>

      {/* Painel Lateral com Contexto SAC, Notas Internas e Detalhes */}
      {showDetails && <button type="button" aria-label="Fechar painel de atendimento" onClick={() => setShowDetails(false)} className="absolute inset-0 z-40 bg-black/40 2xl:hidden" />}
      {showDetails && (
        <aside id={`sac-context-panel-${lead.id}`} aria-label="Painel de atendimento SAC" className="studio-chat-context absolute inset-y-0 right-0 z-50 w-full max-w-[360px] 2xl:relative 2xl:w-84 2xl:max-w-none shrink-0 border-l border-line-subtle bg-surface-panel p-4 overflow-y-auto scroll-thin flex flex-col gap-4 animate-in slide-in-from-right duration-200">
          <div className="flex items-center justify-between pb-2 border-b border-line-subtle">
            <h3 className="text-body font-bold text-fg">Atendimento SAC</h3>
            <button
              onClick={() => setShowDetails(false)}
              aria-label="Fechar painel de atendimento"
              className="text-fg-subtle hover:text-fg p-1 rounded-lg hover:bg-surface-inset cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>

          {/* Navegação entre Abas do Painel */}
          <div className="flex items-center border-b border-line-subtle gap-1 pb-1">
            <button type="button" onClick={() => setSidePanelTab('ai')} className={cn('flex-1 py-1.5 text-[11px] font-bold rounded-lg transition-colors text-center cursor-pointer flex items-center justify-center gap-1', sidePanelTab === 'ai' ? 'bg-brand-glow text-brand-ink border border-brand-solid/30' : 'text-fg-subtle hover:text-fg hover:bg-surface-inset')}><Sparkles size={11} /> IA</button>
            <button
              type="button"
              onClick={() => setSidePanelTab('context')}
              className={cn(
                "flex-1 py-1.5 text-[11px] font-bold rounded-lg transition-colors text-center cursor-pointer",
                sidePanelTab === 'context'
                  ? "bg-surface-raised text-brand-ink border border-brand-solid/30"
                  : "text-fg-subtle hover:text-fg hover:bg-surface-inset"
              )}
            >
              Contexto
            </button>
            <button
              type="button"
              onClick={() => {
                setSidePanelTab('notes')
                loadNotes()
              }}
              className={cn(
                "flex-1 py-1.5 text-[11px] font-bold rounded-lg transition-colors text-center cursor-pointer flex items-center justify-center gap-1",
                sidePanelTab === 'notes'
                  ? "bg-surface-raised text-brand-ink border border-brand-solid/30"
                  : "text-fg-subtle hover:text-fg hover:bg-surface-inset"
              )}
            >
              Notas {internalNotes.length > 0 && <span className="text-[10px] px-1.5 bg-surface-inset rounded-full">{internalNotes.length}</span>}
            </button>
            <button type="button" onClick={() => { setSidePanelTab('pending'); void loadPending() }} className={cn('flex-1 py-1.5 text-[11px] font-bold rounded-lg cursor-pointer', sidePanelTab === 'pending' ? 'bg-surface-raised text-brand-ink' : 'text-fg-subtle')}>Pendências</button>
            <button
              type="button"
              onClick={() => {
                // Abrir Detalhes revalida a origem (o histórico pode ter mudado
                // desde que a conversa abriu); clicar de novo na aba já aberta não.
                if (sidePanelTab !== 'info') setOriginRevalidate(n => n + 1)
                setSidePanelTab('info')
              }}
              className={cn(
                "flex-1 py-1.5 text-[11px] font-bold rounded-lg transition-colors text-center cursor-pointer",
                sidePanelTab === 'info'
                  ? "bg-surface-raised text-brand-ink border border-brand-solid/30"
                  : "text-fg-subtle hover:text-fg hover:bg-surface-inset"
              )}
            >
              Detalhes
            </button>
          </div>

          {contextError && <div role="alert" className="p-2 rounded-lg border border-rose-500/30 bg-rose-500/10 text-micro text-fg space-y-2"><p>{contextError}</p><button type="button" disabled={savingContext} className="text-brand-ink underline" onClick={async () => {
            const response = await fetch(`/api/inbox/${lead.id}`, { cache: 'no-store' })
            if (!response.ok) return
            const data = await response.json()
            if (data.lead) { dirtyContextRef.current.clear(); hydrateContext(data.lead); setIsEditingContext(false); setContextError(null) }
          }}>Recarregar contexto e descartar minha edição</button></div>}
          {sidePanelTab === 'ai' && <ConversationAiPanel leadId={lead.id} />}
          {sidePanelTab === 'pending' && <div className="space-y-3">
            <p className="text-micro text-fg-muted">Pendências da empresa. Resolver este alerta não encerra o atendimento nem altera a etapa comercial.</p>
            <button type="button" onClick={() => void loadPending()} disabled={loadingPending} className="text-micro text-brand-ink underline">{loadingPending ? 'Carregando...' : 'Atualizar pendências'}</button>
            {pendingError && <p role="alert" className="text-micro text-rose-400">{pendingError}</p>}
            {!loadingPending && !pendingError && pendingItems.length === 0 && <p className="text-micro text-fg-muted">Nenhuma pendência encontrada.</p>}
            {pendingItems.map(item => <div key={item.id} className="rounded-xl border border-line-subtle bg-surface-inset p-3 space-y-2"><Link href={`/inbox/${item.leadId}`} className="text-micro font-semibold text-brand-ink">{item.leadName || item.leadPhone || `Atendimento #${item.leadId}`}</Link><p className="text-micro text-fg">{item.reason}</p>{item.dueAt && <p className="text-[11px] text-fg-muted">Prazo: {formatPendingDueAt(item, persistedLead)}</p>}<div className="flex gap-3"><button type="button" onClick={() => void resolvePending(item.id, 'resolvido')} className="text-micro text-brand-ink">Resolver alerta</button><button type="button" onClick={() => void resolvePending(item.id, 'descartado')} className="text-micro text-fg-muted">Dispensar</button></div></div>)}
          </div>}

          {/* ── ABA 1: CONTEXTO SAC (CARD APROVADO) ─────────────────────────── */}
          {sidePanelTab === 'context' && (
            <div className="space-y-3.5">
              {/* Bloco de Atendimento Humano & Bot */}
              <div className="rounded-xl border border-line-subtle bg-surface-inset p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-micro font-bold uppercase text-fg-subtle">Controle Bot:</span>
                  <BotStatusPill paused={botPaused} agentName={agentLabel} />
                </div>
                {humanOwner ? (
                  <p className="text-[11px] text-amber-500 font-medium flex items-center gap-1">
                    <UserCheck size={12} /> Responsável Humano: {humanOwner}
                  </p>
                ) : (
                  <button
                    type="button"
                    onClick={handleClaim}
                    disabled={claiming}
                    className="w-full mt-1 py-1.5 px-3 rounded-lg bg-brand-solid hover:opacity-90 text-on-accent text-micro font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50"
                  >
                    {claiming ? <Loader2 size={12} className="animate-spin" /> : <UserCheck size={12} />}
                    Assumir Atendimento
                  </button>
                )}
              </div>

              {/* Card de Contexto e Próxima Ação */}
              <div className="p-3.5 bg-surface-inset border border-line-subtle rounded-xl space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-micro font-bold uppercase text-fg-subtle flex items-center gap-1.5">
                    <FileText size={12} /> Card de Contexto
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (isEditingContext) handleSaveContext()
                      else setIsEditingContext(true)
                    }}
                    disabled={savingContext}
                    className="text-[11px] text-brand-ink font-bold hover:underline cursor-pointer flex items-center gap-1"
                  >
                    {savingContext ? <Loader2 size={11} className="animate-spin" /> : isEditingContext ? <CheckCircle2 size={11} /> : <Pencil size={11} />}
                    {isEditingContext ? 'Salvar' : 'Editar'}
                  </button>
                </div>

                {/* Pedido */}
                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase text-fg-faint block">Pedido do Cliente</label>
                  {isEditingContext ? (
                    <textarea
                      value={requestSummary}
                      onChange={e => setRequestSummary(e.target.value)}
                      placeholder="O que o cliente precisa..."
                      rows={2}
                      className="w-full bg-surface-panel border border-line-subtle rounded-lg p-2 text-micro text-fg focus:outline-none focus:border-brand-solid"
                    />
                  ) : (
                    <p className="text-micro text-fg font-medium bg-surface-panel/60 p-2 rounded-lg border border-line-subtle/50 min-h-[2.5rem]">
                      {requestSummary || <span className="text-fg-faint italic">Nenhum pedido registrado</span>}
                    </p>
                  )}
                  {requestMessageId && <Link href={attentionMessageReferenceHref(conversationBaseHref, lead.id, requestMessageId, backHref)} className="text-[11px] text-brand-ink underline block">Abrir mensagem de referência #{requestMessageId}</Link>}
                </div>

                {/* Compromisso */}
                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase text-fg-faint block">Compromisso Acordado</label>
                  {isEditingContext ? (
                    <input
                      type="text"
                      value={commitment}
                      onChange={e => setCommitment(e.target.value)}
                      placeholder="Ex: Enviar orçamento até 16h..."
                      className="w-full bg-surface-panel border border-line-subtle rounded-lg px-2.5 py-1.5 text-micro text-fg focus:outline-none focus:border-brand-solid"
                    />
                  ) : (
                    <p className="text-micro text-fg bg-surface-panel/60 p-2 rounded-lg border border-line-subtle/50">
                      {commitment || <span className="text-fg-faint italic">Sem compromisso registrado</span>}
                    </p>
                  )}
                </div>

                {/* Próxima Ação */}
                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase text-fg-faint block">Próxima Ação</label>
                  {isEditingContext ? (
                    <div className="space-y-1.5">
                      <input
                        type="text"
                        value={nextAction}
                        onChange={e => setNextAction(e.target.value)}
                        placeholder="Ex: Ligar para confirmar..."
                        className="w-full bg-surface-panel border border-line-subtle rounded-lg px-2.5 py-1.5 text-micro text-fg focus:outline-none focus:border-brand-solid"
                      />
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] text-fg-faint">Prazo:</span>
                        <input
                          type="date"
                          value={nextActionDueAt}
                          onChange={e => setNextActionDueAt(e.target.value)}
                          className="bg-surface-panel border border-line-subtle rounded-lg px-2 py-1 text-micro text-fg focus:outline-none focus:border-brand-solid"
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="bg-surface-panel/60 p-2 rounded-lg border border-line-subtle/50 space-y-1">
                      <p className="text-micro text-fg font-medium">
                        {nextAction || <span className="text-fg-faint italic">Nenhuma ação pendente</span>}
                      </p>
                      {nextActionDueAt && (
                        <p className="text-[10px] text-fg-subtle flex items-center gap-1 font-mono">
                          <Clock size={10} /> Prazo: {new Date(nextActionDueAt + 'T12:00:00').toLocaleDateString('pt-BR')}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Etapa Comercial */}
              <div className="p-3 bg-surface-inset border border-line-subtle rounded-xl space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-micro font-bold uppercase text-fg-subtle">Etapa do CRM</span>
                  <a
                    href="/pipeline"
                    className="text-[10px] text-brand-ink hover:underline font-semibold flex items-center gap-1"
                  >
                    Ver Funil <ExternalLink size={10} />
                  </a>
                </div>
                <select
                  value={pipelineStage}
                  disabled={!pipelineColumns || savingContext}
                  onChange={event => void changeSavedContext('pipelineStage', event.target.value)}
                  className="w-full bg-surface-panel border border-line-subtle rounded-xl px-3 py-1.5 text-micro text-fg focus:outline-none focus:border-brand-solid cursor-pointer font-medium"
                >
                  {(!pipelineColumns || !pipelineColumns.some(column => column.id === pipelineStage)) && <option value={pipelineStage}>{pipelineStage}</option>}
                  {pipelineColumns?.map(column => <option key={column.id} value={column.id}>{column.label}</option>)}
                </select>
              </div>

              <div className="p-3 bg-surface-inset border border-line-subtle rounded-xl space-y-2"><label className="text-micro font-bold uppercase text-fg-subtle block" htmlFor={`case-state-${lead.id}`}>Estado do atendimento</label><select id={`case-state-${lead.id}`} value={sacCaseState} disabled={savingContext} onChange={event => void changeSavedContext('sacCaseState', event.target.value)} className="w-full rounded-lg border border-line-subtle bg-surface-panel p-2 text-micro text-fg">{['aberto', 'em_atendimento', 'aguardando_retorno', 'transbordo', 'resolvido', 'reaberto'].map(state => <option key={state} value={state}>{state.replaceAll('_', ' ')}</option>)}</select><p className="text-[10px] text-fg-muted">Conclusão do atendimento é independente da venda e da pausa do bot.</p></div>

              {/* Lembrete de Retorno (Follow-up) */}
              <div className="p-3 bg-blue-500/5 border border-blue-500/20 rounded-xl space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-micro font-bold text-blue-400 uppercase tracking-wider flex items-center gap-1.5">
                    <Clock size={12} /> Retorno / Follow-up
                  </span>
                  {followUpDate && (
                    <button
                      type="button"
                      disabled={savingContext}
                      onClick={async () => {
                        const previous = { ...contextDraftRef.current }
                        editContextField('followUpDate', '')
                        editContextField('followUpTime', '')
                        editContextField('followUpNote', '')
                        if (!await saveContextFields(new Set(['followUpDate', 'followUpTime', 'followUpNote']))) {
                          contextDraftRef.current = {
                            ...contextDraftRef.current,
                            followUpDate: previous.followUpDate,
                            followUpTime: previous.followUpTime,
                            followUpNote: previous.followUpNote,
                          }
                          dirtyContextRef.current.delete('followUpDate')
                          dirtyContextRef.current.delete('followUpTime')
                          dirtyContextRef.current.delete('followUpNote')
                          setContextDraft(contextDraftRef.current)
                        }
                      }}
                      className="text-[10px] text-red-400 hover:underline cursor-pointer"
                    >
                      Limpar
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="date"
                    aria-label="Data do retorno"
                    value={followUpDate}
                    disabled={savingContext}
                    onChange={event => void changeFollowUpDate(event.target.value)}
                    className="bg-surface-panel border border-line-subtle rounded-lg px-2 py-1 text-micro text-fg focus:outline-none focus:border-brand-solid"
                  />
                  <input
                    type="time"
                    aria-label="Horário do retorno (opcional)"
                    value={followUpTime}
                    disabled={savingContext || !followUpDate}
                    onChange={event => void changeFollowUpTime(event.target.value)}
                    className="bg-surface-panel border border-line-subtle rounded-lg px-2 py-1 text-micro text-fg focus:outline-none focus:border-brand-solid disabled:opacity-50"
                  />
                </div>
                <input
                  type="text"
                  value={followUpNote}
                  onChange={e => setFollowUpNote(e.target.value)}
                  disabled={savingContext}
                  onBlur={() => { if (dirtyContextRef.current.has('followUpNote')) void saveContextFields(new Set(['followUpNote'])) }}
                  placeholder="Motivo..."
                  className="w-full bg-surface-panel border border-line-subtle rounded-lg px-2 py-1 text-micro text-fg focus:outline-none focus:border-brand-solid placeholder:text-fg-faint"
                />
              </div>

              {/* Executor IA */}
              {responsibleAgent && (
                <div className="p-2.5 bg-surface-inset border border-line-subtle rounded-xl flex items-center justify-between text-micro">
                  <span className="text-fg-faint">Executor IA associado:</span>
                  <span className="font-semibold text-fg flex items-center gap-1">
                    <Sparkles size={11} className="text-brand-ink" /> {responsibleAgent}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* ── ABA 2: NOTAS INTERNAS ───────────────────────────────────────── */}
          {sidePanelTab === 'notes' && (
            <div className="space-y-3">
              <div className="p-2 rounded-lg bg-surface-inset border border-line-subtle text-[11px] text-fg-subtle flex items-center gap-1.5">
                <AlertCircle size={13} className="shrink-0 text-amber-400" />
                <span>Notas internas nunca são enviadas ao cliente.</span>
              </div>

              {/* Formulário para adicionar nova nota */}
              <form onSubmit={handleCreateNote} className="space-y-2">
                <textarea
                  value={newNoteText}
                  onChange={e => setNewNoteText(e.target.value)}
                  placeholder="Escreva uma orientação interna para a equipe..."
                  rows={2}
                  className="w-full bg-surface-inset border border-line-subtle rounded-xl p-2.5 text-micro text-fg placeholder:text-fg-faint focus:outline-none focus:border-brand-solid resize-none"
                />
                <button
                  type="submit"
                  disabled={!newNoteText.trim() || savingNote}
                  className="w-full py-1.5 rounded-lg bg-brand-solid text-on-accent text-micro font-bold hover:opacity-90 transition-all disabled:opacity-50 cursor-pointer flex items-center justify-center gap-1"
                >
                  {savingNote ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                  Adicionar Nota
                </button>
              </form>

              {/* Lista de Notas */}
              <div className="space-y-2">
                {loadingNotes ? (
                  <p className="text-[11px] text-fg-muted p-2 text-center">Carregando notas...</p>
                ) : internalNotes.length === 0 ? (
                  <p className="text-[11px] text-fg-muted p-4 text-center border border-dashed border-line-subtle rounded-xl">
                    Nenhuma nota interna registrada.
                  </p>
                ) : (
                  internalNotes.map(n => (
                    <div
                      key={n.id}
                      className="p-2.5 rounded-xl border border-line-subtle bg-surface-inset space-y-1 text-micro relative group"
                    >
                      <div className="flex items-center justify-between text-[10px] text-fg-faint">
                        <span className="font-semibold text-fg-subtle">{n.authorName || 'Equipe'}</span>
                        <div className="flex items-center gap-1.5">
                          <span>{n.createdAt ? new Date(n.createdAt).toLocaleString('pt-BR') : ''}</span>
                          <button
                            type="button"
                            onClick={() => handleDeleteNote(n.id)}
                            className="text-fg-faint hover:text-red-400 p-0.5 rounded cursor-pointer opacity-70 hover:opacity-100"
                            title="Excluir nota"
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </div>
                      <p className="text-fg whitespace-pre-wrap">{n.body}</p>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* ── ABA 3: INFO & AUDITORIA ─────────────────────────────────────── */}
          {sidePanelTab === 'info' && (
            <div className="space-y-4">
              {/* Origem do lead (anúncio, formulário, LP, Instagram ou direto) e histórico */}
              <LeadOriginView details={leadOrigin.details} loading={leadOrigin.loading} error={leadOrigin.error} onRetry={leadOrigin.retry} />

              {/* Tags do lead */}
              <LeadTags leadId={lead.id} botPaused={botPaused} onBotPausedChange={setBotPaused} />

              {/* Consultas reais espelhadas */}
              {appointments.length > 0 && (
                <div className="space-y-2">
                  <h4 className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-fg-subtle">
                    <CalendarDays size={13} /> Consultas
                  </h4>
                  <div className="rounded-xl border border-line-subtle bg-surface-inset divide-y divide-line-subtle">
                    {appointments.map(appointment => {
                      const cancelled = Boolean(appointment.cancelledAt) || appointment.status.toLowerCase().includes('cancel')
                      return (
                        <div key={appointment.nativeId} className="p-3 space-y-1.5 text-micro">
                          <div className="flex items-start justify-between gap-2">
                            <span className="text-fg font-semibold">
                              {new Date(appointment.consultationAt).toLocaleString('pt-BR', {
                                timeZone: 'America/Sao_Paulo',
                                dateStyle: 'short',
                                timeStyle: 'short',
                              })}
                            </span>
                            <span className={cn(
                              'rounded-full border px-2 py-0.5 text-[10px] font-bold capitalize',
                              cancelled
                                ? 'border-red-500/30 bg-red-500/10 text-red-500'
                                : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                            )}>
                              {appointment.status}
                            </span>
                          </div>
                          {appointment.origin && <p className="text-fg-faint">Origem: {appointment.origin.replace(/_/g, ' ')}</p>}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* Janela Meta API */}
              {(() => {
                const win = getMetaWindowInfo(lead)
                return (
                  <div className="rounded-xl border border-line-subtle bg-surface-inset p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-micro font-bold uppercase text-fg-subtle">Janela Meta API:</span>
                      <span className={cn('text-[10px] font-bold px-2 py-0.5 rounded-full border', win.badgeClass)}>
                        {win.typeLabel}
                      </span>
                    </div>
                    <div className="text-micro space-y-1">
                      <div className="flex justify-between">
                        <span className="text-fg-faint">Status:</span>
                        <span className="text-fg font-semibold">
                          {win.status === 'active'
                            ? `Aberta (${win.remainingHours}h ${win.remainingMinutes}m restantes)`
                            : win.status === 'expiring_soon'
                            ? `Expirando (${win.remainingHours}h ${win.remainingMinutes}m)`
                            : win.status === 'expired'
                            ? 'Expirada (Requer Template)'
                            : 'Aguardando resposta'}
                        </span>
                      </div>
                    </div>
                  </div>
                )
              })()}

              {/* CRM & Venda */}
              <div className="space-y-2">
                <h4 className="text-[11px] font-bold uppercase tracking-wider text-fg-subtle">CRM & Venda</h4>
                <div className="rounded-xl border border-line-subtle bg-surface-inset p-3 space-y-2 text-micro">
                  <div>
                    <span className="text-fg-faint block uppercase text-[9px]">Empresa:</span>
                    <span className="text-fg font-semibold">{persistedLead.company || '—'}</span>
                  </div>
                  <div>
                    <label htmlFor={`inbox-lead-job-title-${lead.id}`} className="text-fg-faint block uppercase text-[9px] mb-0.5">Cargo:</label>
                    <input
                      id={`inbox-lead-job-title-${lead.id}`}
                      type="text"
                      maxLength={120}
                      value={jobTitle}
                      disabled={savingContext}
                      onChange={event => editContextField('jobTitle', event.target.value)}
                      onBlur={() => { if (dirtyContextRef.current.has('jobTitle')) void saveContextFields(new Set(['jobTitle'])) }}
                      onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }}
                      placeholder="Ex: Diretor Comercial"
                      className="w-full bg-surface-panel border border-line-subtle rounded-lg px-2 py-1 text-micro font-medium text-fg focus:outline-none focus:border-brand-solid placeholder:text-fg-faint disabled:opacity-50"
                    />
                  </div>
                  <div>
                    <span className="text-fg-faint block uppercase text-[9px]">Produto:</span>
                    <span className="text-fg font-semibold">{lead.productName || 'Não especificado'}</span>
                  </div>
                  <div>
                    <span className="text-fg-faint block uppercase text-[9px]">Valor:</span>
                    <span className="text-brand-ink font-bold font-mono">{formatBRL(lead.productValue)}</span>
                  </div>
                  <div>
                    <span className="text-fg-faint block uppercase text-[9px]">Telefone:</span>
                    <span className="text-fg font-mono">{lead.phone}</span>
                  </div>
                  <div>
                    <span className="text-fg-faint block uppercase text-[9px]">E-mail:</span>
                    <span className="text-fg font-mono truncate block">{lead.email || '—'}</span>
                  </div>
                </div>
              </div>
            </div>
          )}
        </aside>
      )}
    </div>
  )
}
