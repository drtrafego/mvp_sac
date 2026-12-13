'use client'

import { useState, useEffect, useCallback, useMemo, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import {
  MessageSquare,
  Mail,
  Sparkles,
  Filter,
  Plus,
  Pencil,
  Trash2,
  Megaphone,
  Clock,
  CheckCircle2,
  X,
  ChevronLeft,
  ChevronRight,
  Check,
  Globe,
  DollarSign,
  User,
  Phone,
  ShoppingBag,
  Building2,
  Briefcase,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { followupDayKey, formatFollowUpLocal, isFollowUpOverdue, isFollowUpToday } from '@/lib/sac-followup-date'
import { savePipelineColumns } from './pipeline-column-save'
import { CopyButton, LeadDialogOrigin, LeadOriginBadgeButton, OpenConversationLink, phoneForCopy } from './lead-card-tools'
import { KANBAN_CONFLICT_MESSAGE, applyKanbanEdits, kanbanDirtyFields, kanbanFormFromLead, kanbanLeadFromRow, kanbanPatchBody, rebaseKanbanForm, type KanbanForm } from './kanban-card-save'

const subscribeHydration = () => () => {}

function InstagramIcon({ size = 13, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      <rect width="20" height="20" x="2" y="2" rx="5" ry="5"/>
      <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z"/>
      <line x1="17.5" x2="17.51" y1="6.5" y2="6.5"/>
    </svg>
  )
}

export interface KanbanLead {
  id: number
  name: string | null
  phone: string
  email?: string | null
  company?: string | null
  jobTitle?: string | null
  notes?: string | null
  productName?: string | null
  productValue?: number | null
  eventType: string
  platform?: string | null
  status?: string | null
  stage: string
  channel?: 'whatsapp' | 'instagram' | 'email'
  trackingSource?: string | null
  utmCampaign?: string | null
  utmContent?: string | null
  followUpDate?: string | null
  followUpHasTime?: boolean
  followUpNote?: string | null
  responsibleAgent?: string | null
  lastActionBy?: string | null
  lastActionAt?: string | Date | null
  updatedAt?: string | Date | null
  /** Versão do card (recovery_leads.context_version) enviada em toda gravação. */
  contextVersion?: number | null
}

type LeadDialogTab = 'dados' | 'rastreio' | 'historico'

export interface KanbanStage {
  id: string
  label: string
  color: string
}

const DEFAULT_STAGES: KanbanStage[] = [
  { id: 'novo_contato', label: 'Novo Contato', color: '#3987e5' },
  { id: 'em_atendimento', label: 'Em Atendimento', color: '#d95926' },
  { id: 'qualificado', label: 'Qualificado', color: '#199e70' },
  { id: 'agendado', label: 'Agendado / Reserva', color: '#9085e9' },
  { id: 'compareceu', label: 'Compareceu', color: '#14b8a6' },
  { id: 'fechado', label: 'Fechado / Ganho', color: '#008300' },
  { id: 'perdido', label: 'Perdido', color: '#ef4444' },
]

function formatBRL(cents: number | null | undefined): string {
  if (!cents) return 'R$ 0,00'
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

function getChannelIcon(channel?: string) {
  switch (channel) {
    case 'instagram':
      return <InstagramIcon size={13} className="text-pink-400" />
    case 'email':
      return <Mail size={13} className="text-blue-400" />
    default:
      return <MessageSquare size={13} className="text-emerald-400" />
  }
}

function getLeadOriginBadge(lead: KanbanLead) {
  const badges: React.ReactNode[] = []
  const seenKeys = new Set<string>()

  const src = (lead.trackingSource || '').toLowerCase()
  const plat = (lead.platform || '').toLowerCase()
  const ev = (lead.eventType || '').toLowerCase()
  const ch = (lead.channel || '').toLowerCase()

  // 1. Mineração (AutonomIA)
  if (src.includes('miner') || ev.includes('prospeccao') || src.includes('prospeccao')) {
    seenKeys.add('mineracao')
    badges.push(
      <span key="min" className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/30">
        <span>⛏️</span>
        <span>Mineração</span>
      </span>
    )
  }

  // 2. Meta Ads / Tráfego Pago
  if (!src.includes('unattributed') && (src.includes('meta') || src.includes('facebook') || src.includes('ads') || lead.utmCampaign) && !seenKeys.has('meta')) {
    seenKeys.add('meta')
    const label = lead.utmCampaign ? lead.utmCampaign.slice(0, 18) : (lead.trackingSource || 'Meta Ads')
    badges.push(
      <span
        key="meta"
        title={lead.utmCampaign || lead.trackingSource || 'Meta Ads'}
        className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-400 border border-blue-500/30"
      >
        <Megaphone size={11} className="text-blue-400" />
        <span className="truncate max-w-[130px]">{label}</span>
      </span>
    )
  }

  // 3. Google Ads
  if (src.includes('google') && !seenKeys.has('google')) {
    seenKeys.add('google')
    badges.push(
      <span key="google" className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-500/15 text-red-400 border border-red-500/30">
        <Globe size={11} className="text-red-400" />
        <span>Google Ads</span>
      </span>
    )
  }

  // 4. Plataformas de Checkout (Hotmart / Kiwify / Greenn / Zouti)
  if (plat.includes('hotmart') && !seenKeys.has('hotmart')) {
    seenKeys.add('hotmart')
    badges.push(<span key="hot" className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-orange-500/10 text-orange-400 border border-orange-500/20">Hotmart</span>)
  }
  if (plat.includes('kiwify') && !seenKeys.has('kiwify')) {
    seenKeys.add('kiwify')
    badges.push(<span key="kiw" className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">Kiwify</span>)
  }
  if (plat.includes('greenn') && !seenKeys.has('greenn')) {
    seenKeys.add('greenn')
    badges.push(<span key="grn" className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-green-500/10 text-green-400 border border-green-500/20">Greenn</span>)
  }
  if (plat.includes('zouti') && !seenKeys.has('zouti')) {
    seenKeys.add('zouti')
    badges.push(<span key="zou" className="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-purple-500/10 text-purple-400 border border-purple-500/20">Zouti</span>)
  }

  // 5. Instagram Direct
  if ((ch === 'instagram' || src.includes('instagram')) && !seenKeys.has('instagram')) {
    seenKeys.add('instagram')
    badges.push(
      <span key="ig" className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-pink-500/15 text-pink-400 border border-pink-500/30">
        Instagram DM
      </span>
    )
  }

  // 6. WhatsApp Reserva / Presencial
  if (src.includes('reserva') && !seenKeys.has('reserva')) {
    seenKeys.add('reserva')
    badges.push(<span key="res" className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-purple-500/15 text-purple-400 border border-purple-500/30">Reserva</span>)
  }

  // Se não teve nenhuma identificada, usa trackingSource ou Direto
  if (badges.length === 0) {
    const defaultLabel = lead.trackingSource || 'Direto'
    badges.push(
      <span key="def" className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-surface-inset text-fg-subtle border border-line-subtle truncate max-w-[120px]">
        {defaultLabel}
      </span>
    )
  }

  return <div className="flex flex-wrap items-center gap-1">{badges}</div>
}

export function KanbanBoard({
  initialLeads = [],
  companySlug = 'default',
}: {
  initialLeads: KanbanLead[]
  companySlug?: string
}) {
  const router=useRouter()
  const mounted=useSyncExternalStore(subscribeHydration,()=>true,()=>false)
  // An optimistic edit belongs to one server snapshot. A refresh renders fresh
  // props immediately without an effect copying props into state afterward.
  const [leadState,setLeadState]=useState({base:initialLeads,value:initialLeads})
  const leads=leadState.base===initialLeads ? leadState.value : initialLeads
  const setLeads=useCallback((update:React.SetStateAction<KanbanLead[]>)=> {
    setLeadState(current=> {
      const previous=current.base===initialLeads ? current.value : initialLeads
      return {base:initialLeads,value:typeof update==='function' ? update(previous) : update}
    })
  },[initialLeads])
  const [stages, setStages] = useState<KanbanStage[]>(DEFAULT_STAGES)

  // Carregar etapas da API ou localStorage
  useEffect(() => {
    async function loadStages() {
      try {
        const res = await fetch('/api/pipeline/columns')
        if (res.ok) {
          const data = await res.json()
          if (Array.isArray(data.columns) && data.columns.length > 0) {
            setStages(data.columns)
            return
          }
        }
      } catch {}

      try {
        const saved = localStorage.getItem(`mvp_sac_pipeline_stages_${companySlug}`)
        if (saved) {
          const parsed = JSON.parse(saved)
          if (Array.isArray(parsed) && parsed.length > 0) {
            setStages(parsed)
          }
        }
      } catch {}
    }
    loadStages()
  }, [companySlug])

  const [filterChannel, setFilterChannel] = useState<string>('all')
  const [filterOrigin, setFilterOrigin] = useState<string>('all')
  const [filterAgent, setFilterAgent] = useState<string>('all')
  const [draggedId, setDraggedId] = useState<number | null>(null)
  const [selectedLead, setSelectedLead] = useState<KanbanLead | null>(null)

  // Estados 100% editáveis do modal do lead
  const [modalName, setModalName] = useState<string>('')
  const [modalPhone, setModalPhone] = useState<string>('')
  const [modalEmail, setModalEmail] = useState<string>('')
  const [modalProductName, setModalProductName] = useState<string>('')
  const [modalProductValue, setModalProductValue] = useState<string>('')
  const [modalTrackingSource, setModalTrackingSource] = useState<string>('')
  const [modalStage, setModalStage] = useState<string>('novo_contato')
  const [modalFollowUpDate, setModalFollowUpDate] = useState<string>('')
  const [modalFollowUpTime, setModalFollowUpTime] = useState<string>('')
  const [modalFollowUpNote, setModalFollowUpNote] = useState<string>('')
  const [modalResponsibleAgent, setModalResponsibleAgent] = useState<string>('')
  const [modalCompany, setModalCompany] = useState<string>('')
  const [modalJobTitle, setModalJobTitle] = useState<string>('')
  const [modalNotes, setModalNotes] = useState<string>('')
  // Abas do diálogo. Rastreio e Histórico buscam a origem (fatia 1) só quando
  // uma delas é aberta pela primeira vez, uma vez por abertura do diálogo.
  const [dialogTab, setDialogTab] = useState<LeadDialogTab>('dados')
  const [originRequested, setOriginRequested] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [savedToast, setSavedToast] = useState<string | null>(null)
  // Formulário como estava ao abrir o card: só o que mudar em relação a ele é enviado.
  const [modalOriginal, setModalOriginal] = useState<KanbanForm | null>(null)
  const [conflictNotice, setConflictNotice] = useState<string | null>(null)
  // 409 com o card aberto: aviso fica no formulário até salvar de novo ou reabrir.
  const [dialogConflict, setDialogConflict] = useState(false)

  // Estados de Edição Inline de Coluna
  const [inlineEditingStageId, setInlineEditingStageId] = useState<string | null>(null)
  const [inlineEditingLabel, setInlineEditingLabel] = useState('')

  // Estados do modal de criação de nova etapa
  const [showAddStageModal, setShowAddStageModal] = useState(false)
  const [newStageLabel, setNewStageLabel] = useState('')
  const [newStageColor, setNewStageColor] = useState('#3987e5')

  // Estados do modal de edição de etapa existente
  const [editingStage, setEditingStage] = useState<KanbanStage | null>(null)
  const [editStageLabel, setEditStageLabel] = useState('')
  const [editStageColor, setEditStageColor] = useState('#3987e5')

  // Salvar etapas no banco e localStorage
  const persistStages = useCallback(async (newStages: KanbanStage[], migrateFromColumn?: string, migrateToColumn?: string) => {
    const result=await savePipelineColumns({columns:newStages,expectedColumns:stages,migrateFromColumn,migrateToColumn})
    if (!result.ok) {
      try {
        const response=await fetch('/api/pipeline/columns',{cache:'no-store'})
        const data=await response.json()
        if (response.ok) setStages(Array.isArray(data.columns) && data.columns.length ? data.columns : DEFAULT_STAGES)
      } catch {}
      router.refresh()
      alert(result.message)
      return false
    }
    setStages(newStages)
    try { localStorage.setItem(`mvp_sac_pipeline_stages_${companySlug}`,JSON.stringify(newStages)) } catch {}
    router.refresh()
    return true
  }, [companySlug,stages,router])

  async function handleCreateStage(e: React.FormEvent) {
    e.preventDefault()
    if (!newStageLabel.trim()) return
    const id = newStageLabel.toLowerCase().replace(/[^a-z0-9]+/g, '_') + '_' + Date.now().toString().slice(-4)
    const newStages = [...stages, { id, label: newStageLabel.trim(), color: newStageColor }]
    if (!await persistStages(newStages)) return
    setNewStageLabel('')
    setShowAddStageModal(false)
    setSavedToast(`Nova etapa "${newStageLabel}" criada!`)
    setTimeout(() => setSavedToast(null), 3000)
  }

  function startInlineEdit(stage: KanbanStage) {
    setInlineEditingStageId(stage.id)
    setInlineEditingLabel(stage.label)
  }

  async function saveInlineEdit(stageId: string) {
    if (!inlineEditingLabel.trim()) {
      setInlineEditingStageId(null)
      return
    }
    const newStages = stages.map(s => s.id === stageId ? { ...s, label: inlineEditingLabel.trim() } : s)
    if (!await persistStages(newStages)) return
    setInlineEditingStageId(null)
    setSavedToast(`Coluna renomeada para "${inlineEditingLabel.trim()}"`)
    setTimeout(() => setSavedToast(null), 3000)
  }

  function openEditStage(stage: KanbanStage) {
    setEditingStage(stage)
    setEditStageLabel(stage.label)
    setEditStageColor(stage.color)
  }

  async function handleSaveEditStage(e: React.FormEvent) {
    e.preventDefault()
    if (!editingStage || !editStageLabel.trim()) return

    const newStages = stages.map(s =>
      s.id === editingStage.id
        ? { ...s, label: editStageLabel.trim(), color: editStageColor }
        : s
    )
    if (!await persistStages(newStages)) return
    const oldName = editingStage.label
    setEditingStage(null)
    setSavedToast(`Etapa "${oldName}" atualizada com sucesso!`)
    setTimeout(() => setSavedToast(null), 3000)
  }

  function moveColumn(index: number, direction: 'left' | 'right') {
    const targetIndex = direction === 'left' ? index - 1 : index + 1
    if (targetIndex < 0 || targetIndex >= stages.length) return

    const newStages = [...stages]
    const [moved] = newStages.splice(index, 1)
    newStages.splice(targetIndex, 0, moved)
    persistStages(newStages)
  }

  async function handleDeleteStage(stageId: string) {
    if (stages.length <= 1) {
      alert('Você precisa ter pelo menos uma etapa no CRM.')
      return
    }
    const stageToDelete = stages.find(s => s.id === stageId)
    if (!confirm(`Tem certeza que deseja excluir a etapa "${stageToDelete?.label || stageId}"? Os leads nela serão movidos para a primeira coluna.`)) {
      return
    }

    const fallbackStageId = stages.find(s => s.id !== stageId)?.id || 'novo_contato'

    const newStages = stages.filter(s => s.id !== stageId)
    if (!await persistStages(newStages,stageId,fallbackStageId)) return
    // Only show migrated leads after the server accepted the atomic change.
    setLeads(prev =>
      prev.map(l => (l.stage === stageId ? { ...l, stage: fallbackStageId } : l))
    )

    setSavedToast(`Etapa excluída. Leads movidos para a coluna inicial.`)
    setTimeout(() => setSavedToast(null), 3000)
  }

  // Atalhos de Data de Retorno
  const setFollowUpShortcut = (days: number) => {
    const d = new Date()
    d.setDate(d.getDate() + days)
    setModalFollowUpDate(followupDayKey(d) ?? '')
  }

  // Filtragem dos leads
  const filteredLeads = useMemo(() => {
    return leads.filter((lead) => {
      // Filtro de canal
      if (filterChannel !== 'all' && lead.channel !== filterChannel) return false

      // Filtro de origem
      if (filterOrigin !== 'all') {
        const src = (lead.trackingSource || '').toLowerCase()
        const plat = (lead.platform || '').toLowerCase()

        if (filterOrigin === 'meta' && (src.includes('unattributed') || (!src.includes('meta') && !src.includes('facebook') && !lead.utmCampaign))) return false
        if (filterOrigin === 'google' && !src.includes('google')) return false
        if (filterOrigin === 'checkout' && !plat.includes('hotmart') && !plat.includes('kiwify') && !plat.includes('greenn') && !plat.includes('zouti')) return false
      }

      // Filtro de Agente IA
      if (filterAgent !== 'all') {
        const agent = (lead.responsibleAgent || '').toLowerCase()
        if (filterAgent === 'bia' && agent !== 'bia') return false
        if (filterAgent === 'luana' && agent !== 'luana') return false
        if (filterAgent === 'unassigned' && agent !== '') return false
      }

      return true
    })
  }, [leads, filterChannel, filterOrigin, filterAgent])

  const handleDragStart = (id: number) => {
    setDraggedId(id)
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
  }

  const handleDrop = async (newStage: string) => {
    if (draggedId === null) return

    const previousLeads = leads
    const targetLead = leads.find(l => l.id === draggedId)
    if (!targetLead || targetLead.stage === newStage) {
      setDraggedId(null)
      return
    }

    setLeads((prev) =>
      prev.map((l) => (l.id === draggedId ? { ...l, stage: newStage } : l))
    )

    try {
      const res = await fetch(`/api/pipeline/${draggedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage: newStage, expectedContextVersion: targetLead.contextVersion ?? 1 }),
      })
      if (res.status === 409) {
        // Card desatualizado (outra tela gravou antes): não sobrescreve, recarrega.
        setLeads(previousLeads)
        await reloadLead(targetLead.id)
        showConflict()
        return
      }
      if (!res.ok) {
        setLeads(previousLeads)
        alert('Erro ao atualizar etapa do lead. Alteração revertida.')
        return
      }
      const data = await res.json().catch(() => null) as { lead?: { contextVersion?: number | null } } | null
      const version = data?.lead?.contextVersion
      if (typeof version === 'number') setLeads(prev => prev.map(l => (l.id === targetLead.id ? { ...l, contextVersion: version } : l)))
    } catch (err) {
      console.error('Erro ao mover lead:', err)
      setLeads(previousLeads)
      alert('Erro de conexão ao mover lead. Alteração revertida.')
    } finally {
      setDraggedId(null)
    }
  }

  function showConflict() {
    setConflictNotice(KANBAN_CONFLICT_MESSAGE)
    setTimeout(() => setConflictNotice(null), 6000)
  }

  /** Busca o lead atual no servidor, troca o card no quadro e pede o quadro novo. */
  async function reloadLead(leadId: number): Promise<KanbanLead | null> {
    let fresh: KanbanLead | null = null
    try {
      const res = await fetch(`/api/leads/${leadId}`, { cache: 'no-store' })
      if (res.ok) fresh = kanbanLeadFromRow(await res.json())
    } catch {
      fresh = null
    }
    if (fresh) {
      const card = fresh
      setLeads(prev => prev.map(l => (l.id === card.id ? card : l)))
    }
    router.refresh()
    return fresh
  }

  function fillModal(form: KanbanForm) {
    setModalName(form.name)
    setModalPhone(form.phone)
    setModalEmail(form.email)
    setModalCompany(form.company)
    setModalJobTitle(form.jobTitle)
    setModalNotes(form.notes)
    setModalProductName(form.productName)
    setModalProductValue(form.productValue)
    setModalTrackingSource(form.trackingSource)
    setModalStage(form.stage)
    setModalFollowUpDate(form.followUpDate)
    setModalFollowUpTime(form.followUpTime)
    setModalFollowUpNote(form.followUpNote)
    setModalResponsibleAgent(form.responsibleAgent)
  }

  const currentModalForm = (): KanbanForm => ({
    name: modalName, phone: modalPhone, email: modalEmail, company: modalCompany, jobTitle: modalJobTitle, notes: modalNotes,
    productName: modalProductName, productValue: modalProductValue, trackingSource: modalTrackingSource,
    stage: modalStage, followUpDate: modalFollowUpDate, followUpTime: modalFollowUpTime, followUpNote: modalFollowUpNote, responsibleAgent: modalResponsibleAgent,
  })

  const openEditModal = (lead: KanbanLead, tab: LeadDialogTab = 'dados') => {
    setSelectedLead(lead)
    setDialogTab(tab)
    setOriginRequested(tab !== 'dados')
    const form = kanbanFormFromLead(lead)
    setDialogConflict(false)
    setModalOriginal(form)
    fillModal(form)
  }

  const handleSaveModal = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedLead) return

    const original = modalOriginal ?? kanbanFormFromLead(selectedLead)
    const edited = currentModalForm()
    const dirty = kanbanDirtyFields(original, edited)
    if (!dirty.length) {
      setSelectedLead(null)
      return
    }
    let body: Record<string, unknown>
    try {
      body = kanbanPatchBody(edited, dirty, selectedLead.contextVersion ?? 1)
      if ('followUpDate' in body && !('followUpHasTime' in body)) {
        body = { ...body, followUpHasTime: Boolean(edited.followUpDate.trim() && edited.followUpTime.trim()) }
      }
    } catch {
      alert('Data ou horário de retorno inválidos.')
      return
    }

    setIsSaving(true)
    const updatedLead = applyKanbanEdits(selectedLead, edited, dirty)
    const previousLeads = leads
    setLeads((prev) => prev.map((l) => (l.id === selectedLead.id ? updatedLead : l)))

    try {
      const res = await fetch(`/api/pipeline/${selectedLead.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      if (res.status === 409) {
        // Outra tela gravou antes: recarrega o card, mantém o que a pessoa
        // editou no formulário e pede para conferir antes de salvar de novo.
        setLeads(previousLeads)
        const fresh = await reloadLead(selectedLead.id)
        if (fresh) {
          const freshForm = kanbanFormFromLead(fresh)
          setSelectedLead(fresh)
          setModalOriginal(freshForm)
          fillModal(rebaseKanbanForm(freshForm, edited, dirty))
        }
        setDialogConflict(true)
        // O aviso fica no topo do formulário: traz ele para a vista (o botão Salvar está no fim).
        requestAnimationFrame(() => document.querySelector('[data-testid="kanban-conflict"]')?.scrollIntoView({ block: 'nearest' }))
        setIsSaving(false)
        return
      }
      if (!res.ok) {
        setLeads(previousLeads)
        const errData = await res.json().catch(() => ({}))
        alert(`Erro ao salvar lead: ${errData.error || 'Falha na requisição'}`)
        setIsSaving(false)
        return
      }
      setDialogConflict(false)
      const data = await res.json().catch(() => null) as { lead?: { contextVersion?: number | null } } | null
      const version = data?.lead?.contextVersion
      if (typeof version === 'number') setLeads(prev => prev.map(l => (l.id === updatedLead.id ? { ...l, contextVersion: version } : l)))
    } catch (err) {
      console.error('Erro ao salvar lead:', err)
      setLeads(previousLeads)
      alert('Erro de rede ao salvar lead.')
      setIsSaving(false)
      return
    }

    setIsSaving(false)
    const name = updatedLead.name || 'Contato'
    setSelectedLead(null)
    setSavedToast(`Card de ${name} atualizado com sucesso!`)
    setTimeout(() => setSavedToast(null), 3000)
  }

  const PRESET_COLORS = ['#3987e5', '#199e70', '#d95926', '#9085e9', '#008300', '#e11d48', '#06b6d4', '#eab308']

  return (
    <div className="flex flex-col h-full w-full gap-3 overflow-hidden">
      {/* Toast Notification */}
      {savedToast && (
        <div className="fixed bottom-[calc(4rem+env(safe-area-inset-bottom)+8px)] right-6 lg:bottom-6 z-[10000] bg-surface-panel border border-brand-solid/40 text-brand-ink px-4 py-2.5 rounded-xl shadow-2xl flex items-center gap-2 text-body font-medium animate-in fade-in slide-in-from-bottom-3">
          <Sparkles size={16} />
          {savedToast}
        </div>
      )}

      {conflictNotice && (
        <div role="alert" data-testid="kanban-conflict" className="fixed top-4 left-1/2 z-[10000] w-[min(92vw,30rem)] -translate-x-1/2 rounded-xl border border-amber-500/30 bg-surface-panel px-4 py-3 text-body font-medium text-amber-800 shadow-2xl dark:text-amber-200">
          {conflictNotice}
        </div>
      )}

      {/* Barra Superior: Filtros e Botão + Nova Etapa */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 sm:gap-3 bg-surface-raised border border-line-subtle rounded-[var(--r-md)] p-2 sm:p-3">
        <div className="pipeline-scroll-chain flex max-w-full items-center gap-2 max-sm:flex-nowrap max-sm:overflow-x-auto max-sm:pb-1 sm:flex-wrap scroll-thin">
          <span className="hidden items-center gap-1.5 text-micro font-medium uppercase text-fg-subtle mr-1 sm:inline-flex">
            <Filter size={13} />
            Filtros:
          </span>

          {/* Filtro de Origem */}
          <div className="flex shrink-0 items-center gap-1 bg-surface-base border border-line-subtle rounded-[var(--r-sm)] p-1 max-sm:min-h-11 text-micro">
            <select
              value={filterOrigin}
              onChange={(e) => setFilterOrigin(e.target.value)}
              className="bg-transparent text-fg text-micro font-medium focus:outline-none cursor-pointer px-1 max-sm:min-h-11"
            >
              <option value="all" className="bg-surface-raised text-fg">Todas as Origens</option>
              <option value="meta" className="bg-surface-raised text-fg">Meta Ads</option>
              <option value="google" className="bg-surface-raised text-fg">Google Ads</option>
              <option value="checkout" className="bg-surface-raised text-fg">Checkouts (Hotmart/Kiwify)</option>
            </select>
          </div>

          {/* Filtro de Canais */}
          <div className="flex shrink-0 items-center gap-1 bg-surface-base border border-line-subtle rounded-[var(--r-sm)] p-1 max-sm:min-h-11 text-micro">
            <select
              value={filterChannel}
              onChange={(e) => setFilterChannel(e.target.value)}
              className="bg-transparent text-fg text-micro font-medium focus:outline-none cursor-pointer px-1 max-sm:min-h-11"
            >
              <option value="all" className="bg-surface-raised text-fg">Todos os Canais</option>
              <option value="whatsapp" className="bg-surface-raised text-fg">WhatsApp</option>
              <option value="instagram" className="bg-surface-raised text-fg">Instagram DM</option>
              <option value="email" className="bg-surface-raised text-fg">E-mail</option>
            </select>
          </div>

          {/* Filtro por Agente IA */}
          <div className="flex shrink-0 items-center gap-1 bg-surface-base border border-line-subtle rounded-[var(--r-sm)] p-1 max-sm:min-h-11 text-micro">
            <select
              value={filterAgent}
              onChange={(e) => setFilterAgent(e.target.value)}
              className="bg-transparent text-fg text-micro font-medium focus:outline-none cursor-pointer px-1 max-sm:min-h-11"
            >
              <option value="all" className="bg-surface-raised text-fg">Todos os Agentes</option>
              <option value="bia" className="bg-surface-raised text-fg">✨ Bia (Amanda)</option>
              <option value="luana" className="bg-surface-raised text-fg">✨ Luana (Gastão)</option>
              <option value="unassigned" className="bg-surface-raised text-fg">Sem Agente Vinculado</option>
            </select>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowAddStageModal(true)}
            className="inline-flex items-center gap-1.5 text-micro font-bold bg-brand-glow text-brand-ink hover:bg-brand-solid hover:text-black border border-brand-solid/30 px-3 py-1.5 max-sm:min-h-11 rounded-lg transition-all cursor-pointer shadow-sm"
          >
            <Plus size={14} />
            Nova Etapa do Funil
          </button>
        </div>
      </div>

      {/* Quadro de Colunas Kanban com Altura Total e Rolagem Suave */}
      <div className="pipeline-scroll-chain flex-1 min-h-0 flex gap-3 overflow-x-auto pb-2 scroll-thin items-stretch max-sm:snap-x max-sm:snap-mandatory">
        {stages.map((stage, index) => {
          const stageLeads = filteredLeads.filter((l) => l.stage === stage.id)
          const stageTotalValue = stageLeads.reduce((acc, curr) => acc + (curr.productValue || 0), 0)
          const isInlineEditing = inlineEditingStageId === stage.id

          return (
            <div
              key={stage.id}
              onDragOver={handleDragOver}
              onDrop={() => handleDrop(stage.id)}
              className="studio-pipeline-column flex flex-[1_1_0%] min-w-[78vw] sm:min-w-[240px] snap-start shrink-0 flex-col rounded-[var(--r-md)] bg-surface-base border border-line-subtle h-full overflow-hidden shadow-xs"
            >
              {/* Topo da Coluna com Controles de Reordenação e Edição */}
              <div
                className="p-3 border-b border-line-subtle flex items-center justify-between shrink-0 bg-surface-raised/40"
                style={{ borderTop: `3px solid ${stage.color}` }}
              >
                <div className="min-w-0 pr-1 flex-1">
                  {isInlineEditing ? (
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={inlineEditingLabel}
                        onChange={(e) => setInlineEditingLabel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') saveInlineEdit(stage.id)
                          if (e.key === 'Escape') setInlineEditingStageId(null)
                        }}
                        autoFocus
                        className="w-full bg-surface-panel border border-brand-solid text-fg px-2 py-0.5 rounded text-body font-bold outline-none"
                      />
                      <button
                        onClick={() => saveInlineEdit(stage.id)}
                        className="p-1 text-emerald-400 hover:bg-emerald-500/20 rounded"
                      >
                        <Check size={14} />
                      </button>
                      <button
                        onClick={() => setInlineEditingStageId(null)}
                        className="p-1 text-rose-400 hover:bg-rose-500/20 rounded"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ) : (
                    <>
                      <h3
                        onDoubleClick={() => startInlineEdit(stage)}
                        onClick={() => openEditStage(stage)}
                        title="Clique duplo para renomear ou clique para editar cor"
                        className="text-body font-bold text-fg truncate cursor-pointer hover:text-brand-ink transition-colors flex items-center gap-1"
                      >
                        <span>{stage.label}</span>
                        <Pencil size={11} className="opacity-0 hover:opacity-100 text-fg-faint" />
                      </h3>
                      <p className="text-micro font-medium text-brand-ink">
                        {formatBRL(stageTotalValue)}
                      </p>
                    </>
                  )}
                </div>

                <div className="flex items-center gap-0.5 shrink-0">
                  <span className="num flex h-6 w-6 items-center justify-center rounded-full bg-surface-raised border border-line-subtle text-micro font-bold text-fg mr-1">
                    {stageLeads.length}
                  </span>

                  {/* Mover Coluna para Esquerda */}
                  {index > 0 && (
                    <button
                      type="button"
                      onClick={() => moveColumn(index, 'left')}
                      title="Mover coluna para a esquerda"
                      className="p-1 text-fg-faint hover:text-fg hover:bg-surface-inset rounded transition-colors cursor-pointer"
                    >
                      <ChevronLeft size={13} />
                    </button>
                  )}

                  {/* Mover Coluna para Direita */}
                  {index < stages.length - 1 && (
                    <button
                      type="button"
                      onClick={() => moveColumn(index, 'right')}
                      title="Mover coluna para a direita"
                      className="p-1 text-fg-faint hover:text-fg hover:bg-surface-inset rounded transition-colors cursor-pointer"
                    >
                      <ChevronRight size={13} />
                    </button>
                  )}

                  {/* Editar Nome e Cor da Coluna */}
                  <button
                    type="button"
                    onClick={() => openEditStage(stage)}
                    title="Editar coluna"
                    className="p-1 text-fg-faint hover:text-brand-ink hover:bg-surface-inset rounded transition-colors cursor-pointer"
                  >
                    <Pencil size={12} />
                  </button>

                  {/* Excluir Coluna */}
                  <button
                    type="button"
                    onClick={() => handleDeleteStage(stage.id)}
                    title="Excluir coluna"
                    className="p-1 text-fg-faint hover:text-red-400 hover:bg-surface-inset rounded transition-colors cursor-pointer"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>

              {/* Lista de Cards da Coluna com rolagem independente */}
              <div className="pipeline-scroll-chain flex-1 p-2 space-y-2 overflow-y-auto scroll-thin">
                {stageLeads.length === 0 ? (
                  <div className="flex items-center justify-center h-28 border border-dashed border-line-subtle rounded-[var(--r-sm)] text-micro text-fg-faint select-none">
                    Arraste leads para cá
                  </div>
                ) : (
                  stageLeads.map((lead) => (
                    <div
                      key={lead.id}
                      draggable
                      onDragStart={() => handleDragStart(lead.id)}
                      onClick={() => openEditModal(lead)}
                      className="studio-pipeline-card card bg-surface-raised border border-line-subtle p-3 rounded-[var(--r-sm)] shadow-xs hover:border-brand-ink/60 hover:-translate-y-0.5 transition-all cursor-pointer space-y-2 group select-none"
                    >
                      {/* Selos de Origem, Canal e Agente */}
                      <div className="flex items-center justify-between gap-1 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <LeadOriginBadgeButton leadId={lead.id} onOpenHistory={() => openEditModal(lead, 'rastreio')}>
                            {getLeadOriginBadge(lead)}
                          </LeadOriginBadgeButton>
                          {lead.responsibleAgent && (
                            <span
                              title={`Agente: ${lead.responsibleAgent} (${lead.responsibleAgent === 'Bia' ? 'Amanda' : lead.responsibleAgent === 'Luana' ? 'Gastão' : 'Operação'})`}
                              className={cn(
                                "inline-flex items-center gap-1 text-[10px] font-black px-2 py-0.5 rounded-full border shadow-2xs",
                                lead.responsibleAgent === 'Bia'
                                  ? "bg-rose-500/15 text-rose-400 border-rose-500/30"
                                  : lead.responsibleAgent === 'Luana'
                                  ? "bg-purple-500/15 text-purple-400 border-purple-500/30"
                                  : "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                              )}
                            >
                              <Sparkles size={10} className={lead.responsibleAgent === 'Bia' ? "text-rose-400" : "text-purple-400"} />
                              {lead.responsibleAgent} {lead.responsibleAgent === 'Bia' ? '(Amanda)' : lead.responsibleAgent === 'Luana' ? '(Gastão)' : ''}
                            </span>
                          )}
                        </div>
                        <span className="flex items-center gap-1 text-[11px] text-fg-subtle shrink-0">
                          {getChannelIcon(lead.channel)}
                          <span className="capitalize">{lead.channel || 'WhatsApp'}</span>
                        </span>
                      </div>

                      {/* Dados do Contato */}
                      <div>
                        <h4 className="text-body font-semibold text-fg truncate group-hover:text-brand-ink transition-colors">
                          {lead.name || 'Contato sem nome'}
                        </h4>
                        {lead.jobTitle && (
                          <p title={lead.jobTitle} className="text-[11px] text-fg-subtle truncate">
                            {lead.jobTitle}{lead.company ? ` · ${lead.company}` : ''}
                          </p>
                        )}
                        <div className="flex items-center justify-between gap-2 text-micro text-fg-subtle">
                          <span className="min-w-0 truncate">{lead.productName || 'Interesse Comercial'}</span>
                          {/* Botões de 36 px (toque) na linha do produto, para o nome não ser cortado; "Copiar WhatsApp" só com telefone válido. */}
                          <span className="-my-1 flex shrink-0 items-center gap-0.5" data-testid="card-copy-actions">
                            <CopyButton compact value={lead.name} label="Copiar nome" />
                            <CopyButton compact value={phoneForCopy(lead.phone)} label="Copiar WhatsApp" />
                            <CopyButton compact value={lead.email} label="Copiar e-mail" />
                          </span>
                        </div>
                        {lead.lastActionBy && (
                          <p title={lead.lastActionBy} className="text-[10px] text-fg-faint truncate">
                            {lead.lastActionBy}
                          </p>
                        )}
                      </div>

                      {/* Follow-up / Lembrete (se configurado) */}
                      {lead.followUpDate && (() => {
                        const isOverdue = isFollowUpOverdue(lead.followUpDate, lead.followUpHasTime)
                        const isToday = isFollowUpToday(lead.followUpDate, lead.followUpHasTime)
                        const formatted = formatFollowUpLocal(lead.followUpDate, lead.followUpHasTime)

                        return (
                          <div
                            title={lead.followUpNote ? `Retorno: ${lead.followUpNote}` : 'Retorno agendado'}
                            className={cn(
                              "px-2 py-1 text-[10px] font-bold rounded-md border flex items-center gap-1.5 transition-all",
                              isOverdue && "bg-red-500/10 text-red-400 border-red-500/30",
                              isToday && "bg-amber-500/10 text-amber-400 border-amber-500/30",
                              !isOverdue && !isToday && "bg-blue-500/10 text-blue-400 border-blue-500/30"
                            )}
                          >
                            <span className={cn(
                              "h-1.5 w-1.5 rounded-full shrink-0",
                              isOverdue && "bg-red-500 animate-pulse",
                              isToday && "bg-amber-500 animate-pulse",
                              !isOverdue && !isToday && "bg-blue-400"
                            )} />
                            <Clock size={11} className="shrink-0" />
                            <span className="truncate">
                              {isOverdue ? `Atrasado: ${formatted}` : formatted}
                              {lead.followUpNote && ` · ${lead.followUpNote}`}
                            </span>
                          </div>
                        )
                      })()}

                      {/* Valor e Ações Rápidas */}
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 text-micro pt-1 border-t border-line-subtle">
                        <span className="num font-bold text-brand-ink flex items-center">
                          {formatBRL(lead.productValue)}
                        </span>

                        <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                          <OpenConversationLink compact leadId={lead.id} />
                          {/* ig_<IGSID> e outros identificadores de canal não viram link de WhatsApp. */}
                          {phoneForCopy(lead.phone) && (
                            <a
                              href={`https://wa.me/${phoneForCopy(lead.phone)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] text-emerald-400 hover:text-emerald-300 font-medium px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20"
                            >
                              <MessageSquare size={11} />
                              Zap
                            </a>
                          )}
                          <button
                            onClick={() => openEditModal(lead)}
                            className="text-[10px] text-brand-ink bg-brand-glow px-2 py-0.5 rounded border border-brand-solid/20 hover:bg-brand-solid hover:text-black font-semibold transition-all cursor-pointer"
                          >
                            Editar
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}

                {/* Sentinela real no DOM que compensa a bottom tab bar mobile.
                    Esta coluna tem scroll PRÓPRIO (overflow-y-auto) e não herda
                    o BottomNavSpacer do Shell em (dashboard)/layout.tsx, que só
                    cobre o <main> externo. Sem isto o último card nasce embaixo
                    do viewport e fica inacessível via toque/scroll. */}
                <div
                  aria-hidden
                  className="shrink-0 h-[calc(4rem+1px+env(safe-area-inset-bottom)+24px)] lg:hidden"
                />
              </div>
            </div>
          )
        })}

        {/* Botão para Criar Nova Etapa no Final do Kanban */}
        <div className="min-w-[200px] shrink-0 flex items-start pt-2">
          <button
            onClick={() => setShowAddStageModal(true)}
            className="w-full flex items-center justify-center gap-2 p-4 rounded-xl border border-dashed border-line-subtle hover:border-brand-solid text-fg-subtle hover:text-brand-ink text-body font-semibold transition-all hover:bg-surface-raised/40 cursor-pointer"
          >
            <Plus size={16} />
            <span>Adicionar Coluna</span>
          </button>
        </div>
      </div>

      {/* MODAL DE EDIÇÃO 100% COMPLETO E EDITÁVEL DO LEAD */}
      {mounted &&
        selectedLead &&
        createPortal(
          <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/80 backdrop-blur-md p-4 animate-in fade-in duration-150">
            <div className="bg-surface-panel border border-line-subtle rounded-2xl w-full max-w-xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
              {/* Topo do Modal */}
              <div className="p-4 sm:p-5 border-b border-line-subtle flex items-center justify-between bg-surface-raised/50">
                <div className="min-w-0 pr-2">
                  <p className="text-[11px] uppercase tracking-wider text-brand-ink font-bold">Editar Lead no Funil</p>
                  <h3 className="text-h3 text-fg font-bold truncate mt-0.5">{selectedLead.name || 'Contato'}</h3>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedLead(null)}
                  aria-label="Fechar"
                  className="p-1.5 text-fg-subtle hover:text-fg hover:bg-surface-inset rounded-lg transition-colors cursor-pointer"
                >
                  <X size={18} />
                </button>
              </div>

              {/* Abas do diálogo (CRM antigo): Dados do contato, Rastreio e Histórico */}
              <div role="tablist" aria-label="Seções do lead" className="flex shrink-0 gap-1 border-b border-line-subtle bg-surface-raised/30 px-3 py-2">
                {([['dados', 'Dados do contato'], ['rastreio', 'Rastreio'], ['historico', 'Histórico']] as const).map(([tab, label]) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={dialogTab === tab}
                    data-testid={`lead-dialog-tab-${tab}`}
                    onClick={() => { setDialogTab(tab); if (tab !== 'dados') setOriginRequested(true) }}
                    className={cn(
                      'min-h-9 flex-1 rounded-lg px-2 text-[12px] font-bold transition-colors cursor-pointer',
                      dialogTab === tab ? 'bg-brand-glow text-brand-ink border border-brand-solid/30' : 'text-fg-subtle hover:text-fg hover:bg-surface-inset'
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* Formulário com todos os campos 100% editáveis */}
              <form onSubmit={handleSaveModal} className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1 scroll-thin">
                {dialogConflict && (
                  <div role="alert" data-testid="kanban-conflict" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] font-medium text-amber-800 dark:text-amber-200">
                    {KANBAN_CONFLICT_MESSAGE}
                  </div>
                )}
                {dialogTab === 'dados' && (<>
                {/* Linha 1: Nome e Telefone */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-micro font-bold text-fg mb-1 flex items-center gap-1">
                      <User size={12} className="text-fg-subtle" />
                      Nome do Contato
                      <CopyButton compact value={modalName} label="Copiar nome" className="ml-auto -my-2" />
                    </label>
                    <input
                      type="text"
                      value={modalName}
                      onChange={(e) => setModalName(e.target.value)}
                      placeholder="Nome completo..."
                      className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid"
                    />
                  </div>

                  <div>
                    <label className="block text-micro font-bold text-fg mb-1 flex items-center gap-1">
                      <Phone size={12} className="text-fg-subtle" />
                      Telefone / WhatsApp
                      <CopyButton compact value={phoneForCopy(modalPhone)} label="Copiar WhatsApp" className="ml-auto -my-2" />
                    </label>
                    <input
                      type="text"
                      required
                      value={modalPhone}
                      onChange={(e) => setModalPhone(e.target.value)}
                      placeholder="5575999999999"
                      className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid font-mono text-[13px]"
                    />
                  </div>
                </div>

                {/* Linha 2: Empresa, Cargo e E-mail (a Origem foi para a aba Rastreio) */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="kanban-lead-company" className="block text-micro font-bold text-fg mb-1 flex items-center gap-1">
                      <Building2 size={12} className="text-fg-subtle" />
                      Empresa
                    </label>
                    <input
                      id="kanban-lead-company"
                      type="text"
                      maxLength={200}
                      value={modalCompany}
                      onChange={(e) => setModalCompany(e.target.value)}
                      placeholder="Empresa do contato"
                      className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid"
                    />
                  </div>

                  <div>
                    <label htmlFor="kanban-lead-job-title" className="block text-micro font-bold text-fg mb-1 flex items-center gap-1">
                      <Briefcase size={12} className="text-fg-subtle" />
                      Cargo
                    </label>
                    <input
                      id="kanban-lead-job-title"
                      type="text"
                      maxLength={120}
                      value={modalJobTitle}
                      onChange={(e) => setModalJobTitle(e.target.value)}
                      placeholder="Ex: Diretor Comercial"
                      className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label className="block text-micro font-bold text-fg mb-1 flex items-center gap-1">
                      <Mail size={12} className="text-fg-subtle" />
                      E-mail (opcional)
                      <CopyButton compact value={modalEmail} label="Copiar e-mail" className="ml-auto -my-2" />
                    </label>
                    <input
                      type="email"
                      value={modalEmail}
                      onChange={(e) => setModalEmail(e.target.value)}
                      placeholder="contato@exemplo.com"
                      className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid"
                    />
                  </div>
                </div>

                {/* Linha 3: Valor e Produto/Interesse */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-micro font-bold text-fg mb-1 flex items-center gap-1">
                      <DollarSign size={12} className="text-emerald-400" />
                      Valor Previsto / Fechamento (R$)
                    </label>
                    <input
                      type="text"
                      value={modalProductValue}
                      onChange={(e) => setModalProductValue(e.target.value)}
                      placeholder="Ex: 450,00"
                      className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid font-mono font-bold text-emerald-400"
                    />
                  </div>

                  <div>
                    <label className="block text-micro font-bold text-fg mb-1 flex items-center gap-1">
                      <ShoppingBag size={12} className="text-fg-subtle" />
                      Produto / Interesse
                    </label>
                    <input
                      type="text"
                      value={modalProductName}
                      onChange={(e) => setModalProductName(e.target.value)}
                      placeholder="Ex: Consulta Dermatológica..."
                      className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid"
                    />
                  </div>
                </div>

                {/* Linha 4: Etapa do CRM */}
                <div>
                  <label className="block text-micro font-bold text-fg mb-1">
                    Etapa do CRM
                  </label>
                  <select
                    value={modalStage}
                    onChange={(e) => setModalStage(e.target.value)}
                    className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid cursor-pointer"
                  >
                    {stages.map((st) => (
                      <option key={st.id} value={st.id} className="bg-surface-panel text-fg">
                        {st.label}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Bloco de Follow-up / Lembrete de Retorno com Atalhos */}
                <div className="p-3.5 bg-blue-500/5 border border-blue-500/20 rounded-xl space-y-3">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <span className="text-micro font-bold text-blue-400 flex items-center gap-1.5 uppercase tracking-wider">
                      <Clock size={13} />
                      Lembrete de Retorno (Follow-up)
                    </span>
                    {modalFollowUpDate && (
                      <button
                        type="button"
                        onClick={() => { setModalFollowUpDate(''); setModalFollowUpTime('') }}
                        className="text-[11px] text-red-400 hover:underline cursor-pointer"
                      >
                        Limpar lembrete
                      </button>
                    )}
                  </div>

                  {/* Atalhos Rápidos */}
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[11px] text-fg-subtle">Atalhos:</span>
                    <button
                      type="button"
                      onClick={() => setFollowUpShortcut(0)}
                      className="px-2 py-0.5 rounded-lg text-[11px] font-bold bg-surface-raised hover:bg-surface-inset border border-line-subtle text-fg cursor-pointer transition-colors"
                    >
                      Hoje
                    </button>
                    <button
                      type="button"
                      onClick={() => setFollowUpShortcut(1)}
                      className="px-2 py-0.5 rounded-lg text-[11px] font-bold bg-surface-raised hover:bg-surface-inset border border-line-subtle text-fg cursor-pointer transition-colors"
                    >
                      Amanhã
                    </button>
                    <button
                      type="button"
                      onClick={() => setFollowUpShortcut(3)}
                      className="px-2 py-0.5 rounded-lg text-[11px] font-bold bg-surface-raised hover:bg-surface-inset border border-line-subtle text-fg cursor-pointer transition-colors"
                    >
                      Em 3 dias
                    </button>
                    <button
                      type="button"
                      onClick={() => setFollowUpShortcut(7)}
                      className="px-2 py-0.5 rounded-lg text-[11px] font-bold bg-surface-raised hover:bg-surface-inset border border-line-subtle text-fg cursor-pointer transition-colors"
                    >
                      Próxima semana
                    </button>
                    <button
                      type="button"
                      onClick={() => setFollowUpShortcut(15)}
                      className="px-2 py-0.5 rounded-lg text-[11px] font-bold bg-surface-raised hover:bg-surface-inset border border-line-subtle text-fg cursor-pointer transition-colors"
                    >
                      Em 15 dias
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="kanban-followup-date" className="block text-[11px] font-bold text-fg mb-1">
                        Data agendada:
                      </label>
                      <input
                        id="kanban-followup-date"
                        type="date"
                        value={modalFollowUpDate}
                        onChange={(e) => {
                          setModalFollowUpDate(e.target.value)
                          if (!e.target.value) setModalFollowUpTime('')
                        }}
                        className="w-full bg-surface-base border border-line-subtle rounded-xl px-3 py-1.5 text-body text-fg focus:outline-none focus:border-brand-solid"
                      />
                    </div>

                    <div>
                      <label htmlFor="kanban-followup-time" className="block text-[11px] font-bold text-fg mb-1">
                        Horário (opcional):
                      </label>
                      <input
                        id="kanban-followup-time"
                        type="time"
                        value={modalFollowUpTime}
                        disabled={!modalFollowUpDate}
                        onChange={(e) => setModalFollowUpTime(e.target.value)}
                        className="w-full bg-surface-base border border-line-subtle rounded-xl px-3 py-1.5 text-body text-fg focus:outline-none focus:border-brand-solid disabled:opacity-50"
                      />
                    </div>
                  </div>

                  <div>
                    <label htmlFor="kanban-followup-note" className="block text-[11px] font-bold text-fg mb-1">
                      Motivo do retorno:
                    </label>
                    <input
                      id="kanban-followup-note"
                      type="text"
                      value={modalFollowUpNote}
                      onChange={(e) => setModalFollowUpNote(e.target.value)}
                      placeholder="Ex: Ligar para confirmar procedimento..."
                      className="w-full bg-surface-base border border-line-subtle rounded-xl px-3 py-1.5 text-body text-fg focus:outline-none focus:border-brand-solid placeholder:text-fg-faint"
                    />
                  </div>
                </div>

                {/* Observações */}
                <div>
                  <label htmlFor="kanban-lead-notes" className="block text-micro font-bold text-fg mb-1">Observações</label>
                  <textarea
                    id="kanban-lead-notes"
                    rows={3}
                    maxLength={5000}
                    value={modalNotes}
                    onChange={(e) => setModalNotes(e.target.value)}
                    placeholder="Anotações sobre o contato..."
                    className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid placeholder:text-fg-faint"
                  />
                </div>
                </>)}

                {dialogTab === 'rastreio' && (
                  <div>
                    <label htmlFor="kanban-lead-source" className="block text-micro font-bold text-fg mb-1 flex items-center gap-1">
                      <Megaphone size={12} className="text-fg-subtle" />
                      Fonte (origem gravada, editável)
                    </label>
                    <input
                      id="kanban-lead-source"
                      type="text"
                      value={modalTrackingSource}
                      onChange={(e) => setModalTrackingSource(e.target.value)}
                      placeholder="Ex: meta_ads, google_ads, instagram..."
                      className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid"
                    />
                  </div>
                )}
                {/* Montado na primeira abertura de Rastreio/Histórico e mantido até fechar o diálogo: uma busca só. */}
                {originRequested && (
                  <div className={dialogTab === 'dados' ? 'hidden' : undefined}>
                    <LeadDialogOrigin leadId={selectedLead.id} tab={dialogTab === 'historico' ? 'historico' : 'rastreio'} />
                  </div>
                )}

                {/* Rodapé com Ações: Abrir conversa, Abrir WhatsApp, Cancelar, Salvar */}
                <div className="pt-3 border-t border-line-subtle flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex flex-wrap items-center gap-2">
                    <OpenConversationLink leadId={selectedLead.id} />
                    {phoneForCopy(modalPhone) && (
                      <a
                        href={`https://wa.me/${phoneForCopy(modalPhone)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 text-[12px] text-emerald-400 hover:text-emerald-300 font-bold px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 transition-colors"
                      >
                        <MessageSquare size={14} />
                        Abrir WhatsApp
                      </a>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedLead(null)}
                      className="px-4 py-2 rounded-xl text-body font-medium text-fg-subtle hover:bg-surface-inset transition-colors cursor-pointer"
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      disabled={isSaving}
                      className="px-5 py-2 rounded-xl text-body font-bold bg-emerald-600 hover:bg-emerald-500 text-white transition-all disabled:opacity-50 cursor-pointer shadow-md"
                    >
                      {isSaving ? 'Salvando...' : 'Salvar Alterações'}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL DE CRIAÇÃO DE NOVA ETAPA */}
      {mounted &&
        showAddStageModal &&
        createPortal(
          <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in duration-150">
            <div className="bg-surface-panel border border-line-subtle rounded-2xl w-full max-w-md shadow-2xl overflow-hidden flex flex-col">
              <div className="p-5 border-b border-line-subtle flex items-center justify-between">
                <div>
                  <p className="text-[11px] uppercase tracking-wider text-brand-ink font-bold">Personalização do Funil</p>
                  <h3 className="text-h3 text-fg font-bold mt-0.5">Criar Nova Coluna</h3>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAddStageModal(false)}
                  className="p-1.5 text-fg-subtle hover:text-fg hover:bg-surface-inset rounded-lg transition-colors cursor-pointer"
                >
                  <X size={18} />
                </button>
              </div>

              <form onSubmit={handleCreateStage} className="p-5 space-y-4">
                <div>
                  <label className="block text-micro font-bold text-fg mb-1.5">
                    Nome da Nova Coluna / Etapa
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="Ex: Proposta Enviada, Visita Agendada..."
                    value={newStageLabel}
                    onChange={(e) => setNewStageLabel(e.target.value)}
                    className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid placeholder:text-fg-faint"
                  />
                </div>

                <div>
                  <label className="block text-micro font-bold text-fg mb-1.5">
                    Cor Indicadora da Coluna
                  </label>
                  <div className="flex items-center gap-2 flex-wrap mb-2">
                    {PRESET_COLORS.map((col) => (
                      <button
                        key={col}
                        type="button"
                        onClick={() => setNewStageColor(col)}
                        style={{ backgroundColor: col }}
                        className={cn(
                          "w-7 h-7 rounded-full transition-transform cursor-pointer flex items-center justify-center",
                          newStageColor === col ? "scale-125 ring-2 ring-white" : "hover:scale-110"
                        )}
                      >
                        {newStageColor === col && <CheckCircle2 size={14} className="text-white" />}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="pt-3 border-t border-line-subtle flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddStageModal(false)}
                    className="px-4 py-2 rounded-xl text-body font-medium text-fg-subtle hover:bg-surface-inset transition-colors cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    className="px-5 py-2 rounded-xl text-body font-bold bg-brand-solid text-on-accent hover:opacity-90 transition-opacity cursor-pointer shadow-sm"
                  >
                    Criar Coluna
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}

      {/* MODAL DE EDIÇÃO DE ETAPA EXISTENTE */}
      {mounted &&
        editingStage &&
        createPortal(
          <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in duration-150">
            <div className="bg-surface-panel border border-line-subtle rounded-2xl w-full max-w-md shadow-2xl overflow-hidden flex flex-col">
              <div className="p-5 border-b border-line-subtle flex items-center justify-between">
                <div>
                  <p className="text-[11px] uppercase tracking-wider text-fg-subtle font-bold">Editar Coluna</p>
                  <h3 className="text-h3 text-fg font-bold mt-0.5">{editingStage.label}</h3>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingStage(null)}
                  className="p-1.5 text-fg-subtle hover:text-fg hover:bg-surface-inset rounded-lg transition-colors cursor-pointer"
                >
                  <X size={18} />
                </button>
              </div>

              <form onSubmit={handleSaveEditStage} className="p-5 space-y-4">
                <div>
                  <label className="block text-micro font-bold text-fg mb-1.5">
                    Nome da Etapa
                  </label>
                  <input
                    type="text"
                    required
                    value={editStageLabel}
                    onChange={(e) => setEditStageLabel(e.target.value)}
                    className="w-full bg-surface-inset border border-line-subtle rounded-xl px-3 py-2 text-body text-fg focus:outline-none focus:border-brand-solid"
                  />
                </div>

                <div>
                  <label className="block text-micro font-bold text-fg mb-1.5">
                    Cor Indicadora
                  </label>
                  <div className="flex items-center gap-2 flex-wrap mb-2">
                    {PRESET_COLORS.map((col) => (
                      <button
                        key={col}
                        type="button"
                        onClick={() => setEditStageColor(col)}
                        style={{ backgroundColor: col }}
                        className={cn(
                          "w-7 h-7 rounded-full transition-transform cursor-pointer flex items-center justify-center",
                          editStageColor === col ? "scale-125 ring-2 ring-white" : "hover:scale-110"
                        )}
                      >
                        {editStageColor === col && <CheckCircle2 size={14} className="text-white" />}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="pt-3 border-t border-line-subtle flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingStage(null)}
                    className="px-4 py-2 rounded-xl text-body font-medium text-fg-subtle hover:bg-surface-inset transition-colors cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    className="px-5 py-2 rounded-xl text-body font-bold bg-brand-solid text-on-accent hover:opacity-90 transition-opacity cursor-pointer shadow-sm"
                  >
                    Salvar Etapa
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}
