"use client"

import { useState, useEffect } from "react"
import {
  User,
  Phone,
  Mail,
  DollarSign,
  Package,
  CheckCircle2,
  AlertCircle,
  Tag,
  Compass,
  MessageSquare,
  Clock,
  FileText,
  Calendar,
  ExternalLink,
  CreditCard,
  Edit,
  Trash2,
  Briefcase,
  X,
} from "lucide-react"
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { SOURCE_OPTIONS } from "./AddLeadModal"
import { LeadTagsField } from "./LeadTagsField"
import { LeadDialogOrigin, LeadDialogSections } from "./lead-dialog-sections"
import { normalizeTag } from "@/lib/lead-tags"
import { followupDayKey, followupTimeKey, parseFollowUpDateTime } from "@/lib/sac-followup-date"
import Link from "next/link"

export interface LeadForEdit {
  id: number
  phone: string
  name?: string | null
  email?: string | null
  jobTitle?: string | null
  productName?: string | null
  productValue?: number | null
  paymentType?: string | null
  eventType?: string
  status?: string | null
  platform?: string | null
  trackingSource?: string | null
  utmMedium?: string | null
  pipelineStage?: string | null
  notes?: string | null
  followUpDate?: string | null
  followUpHasTime?: boolean | null
  followUpNote?: string | null
  requestSummary?: string | null
  commitment?: string | null
  nextAction?: string | null
  nextActionDueAt?: string | null
  sacCaseState?: string | null
  contextVersion?: number | null
  createdAt?: string | null
  tags?: string[]
}

export interface EditLeadForm {
  name: string
  phone: string
  email: string
  jobTitle: string
  productName: string
  productValue: string
  eventType: string
  status: string
  pipelineStage: string
  paymentType: string
  trackingSource: string
  platform: string
  notes: string
  requestSummary: string
  commitment: string
  nextAction: string
  nextActionDueAt: string
  followUpDate: string
  followUpTime: string
  followUpNote: string
}

export function editLeadFormFromLead(lead: LeadForEdit): EditLeadForm {
  return {
    name: lead.name || "",
    phone: lead.phone || "",
    email: lead.email || "",
    jobTitle: lead.jobTitle || "",
    productName: lead.productName || "",
    productValue: lead.productValue != null ? (lead.productValue / 100).toFixed(2).replace(".", ",") : "",
    eventType: lead.eventType || "mentoria",
    status: lead.status || "pending",
    pipelineStage: lead.pipelineStage || "",
    paymentType: lead.paymentType || "pix",
    trackingSource: lead.trackingSource || "indicacao",
    platform: lead.platform || "",
    notes: lead.notes || "",
    requestSummary: lead.requestSummary || "",
    commitment: lead.commitment || "",
    nextAction: lead.nextAction || "",
    nextActionDueAt: lead.nextActionDueAt ? (followupDayKey(lead.nextActionDueAt) ?? "") : "",
    followUpDate: lead.followUpDate ? (followupDayKey(lead.followUpDate) ?? "") : "",
    followUpTime: lead.followUpDate && lead.followUpHasTime ? followupTimeKey(lead.followUpDate, true) : "",
    followUpNote: lead.followUpNote || "",
  }
}

/** Monta PATCH só com os campos alterados no modal + expectedContextVersion (retorna null se nada mudou). */
export function buildEditLeadPatch(
  original: EditLeadForm,
  edited: EditLeadForm,
  expectedContextVersion?: number | null,
  options?: { trackingSourceTouched?: boolean },
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {}
  const changed = (key: keyof EditLeadForm) => original[key].trim() !== edited[key].trim()

  const nullableTextKeys = [
    "name", "email", "jobTitle", "productName", "productValue",
    "platform", "notes", "requestSummary", "commitment", "nextAction",
    "nextActionDueAt", "followUpNote",
  ] as const
  for (const key of nullableTextKeys) {
    if (changed(key)) patch[key] = edited[key].trim() || null
  }
  if (changed("phone")) patch.phone = edited.phone.trim()
  if (changed("eventType")) patch.eventType = edited.eventType
  if (changed("status")) patch.status = edited.status
  if (changed("pipelineStage") && edited.pipelineStage.trim()) patch.pipelineStage = edited.pipelineStage.trim()
  if (changed("paymentType")) patch.paymentType = edited.paymentType
  if (options?.trackingSourceTouched || changed("trackingSource")) {
    patch.trackingSource = edited.trackingSource
  }

  if (changed("followUpDate") || changed("followUpTime")) {
    const trimmedDate = edited.followUpDate.trim()
    const trimmedTime = edited.followUpTime.trim()
    const parsed = parseFollowUpDateTime(trimmedDate && trimmedTime ? `${trimmedDate}T${trimmedTime}` : trimmedDate)
    patch.followUpDate = parsed.iso
    patch.followUpHasTime = parsed.hasTime
  }

  if (Object.keys(patch).length === 0) return null
  return {
    ...(expectedContextVersion != null ? { expectedContextVersion } : {}),
    ...patch,
  }
}

export interface ExecuteEditLeadSaveParams {
  lead: LeadForEdit
  originalForm: EditLeadForm
  currentForm: EditLeadForm
  committedVersion: number
  committedTags: string[] | null
  nextTags: string[]
  trackingSourceTouched: boolean
  fetchImpl?: typeof fetch
}

export interface ExecuteEditLeadSaveResult {
  ok: boolean
  nothingChanged?: boolean
  error?: string
  originalForm: EditLeadForm
  committedVersion: number
  committedTags: string[] | null
}

/**
 * Persiste alterações do modal em duas fases seguras contra 409 em retry:
 * 1) Grava PATCH do lead e atualiza imediatamente `originalForm` e `committedVersion`
 *    com o retorno do servidor ANTES de tentar atualizar as tags.
 * 2) Aplica o delta de tags e preserva no snapshot as tags que já foram gravadas,
 *    permitindo clicar em "Salvar" novamente sem reenviar versão antiga (409).
 */
export async function executeEditLeadSave({
  lead,
  originalForm,
  currentForm,
  committedVersion,
  committedTags,
  nextTags,
  trackingSourceTouched,
  fetchImpl = fetch,
}: ExecuteEditLeadSaveParams): Promise<ExecuteEditLeadSaveResult> {
  let nextOriginalForm = originalForm
  let nextCommittedVersion = committedVersion
  let nextCommittedTags = committedTags ? [...committedTags] : null

  const previousTagSet = new Set((nextCommittedTags || []).map(normalizeTag).filter(Boolean))
  const desiredTagSet = new Set(nextTags.map(normalizeTag).filter(Boolean))
  const addedTags = nextCommittedTags ? [...desiredTagSet].filter(tag => !previousTagSet.has(tag)) : []
  const removedTags = nextCommittedTags ? [...previousTagSet].filter(tag => !desiredTagSet.has(tag)) : []
  const hasTagChanges = addedTags.length > 0 || removedTags.length > 0

  try {
    const patchBody = buildEditLeadPatch(originalForm, currentForm, committedVersion, { trackingSourceTouched })
    if (!patchBody && !hasTagChanges) {
      return {
        ok: true,
        nothingChanged: true,
        originalForm: nextOriginalForm,
        committedVersion: nextCommittedVersion,
        committedTags: nextCommittedTags,
      }
    }

    if (patchBody) {
      const res = await fetchImpl(`/api/leads/${lead.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patchBody),
      })
      const data = await res.json().catch(() => ({})) as { error?: string; lead?: Partial<LeadForEdit> }
      if (!res.ok) {
        return {
          ok: false,
          error: res.status === 409
            ? (data.error || "Este lead foi alterado em outro lugar. Feche, atualize a lista e tente novamente.")
            : (data.error || "Erro ao salvar alterações do lead."),
          originalForm: nextOriginalForm,
          committedVersion: nextCommittedVersion,
          committedTags: nextCommittedTags,
        }
      }
      if (typeof data?.lead?.contextVersion === "number") {
        nextCommittedVersion = data.lead.contextVersion
      }
      // Usa o formulário enviado como nova base de comparação (não a linha do servidor),
      // para que uma nova tentativa nunca reenvie valores antigos de campos editados por outro atendente.
      nextOriginalForm = { ...currentForm }
    }

    if (hasTagChanges && nextCommittedTags) {
      const tagOps = [
        ...addedTags.map(async (tag) => {
          const res = await fetchImpl(`/api/leads/${lead.id}/tags`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tag }),
          })
          return { kind: "add" as const, tag, ok: res.ok }
        }),
        ...removedTags.map(async (tag) => {
          const res = await fetchImpl(`/api/leads/${lead.id}/tags/${encodeURIComponent(tag)}`, { method: "DELETE" })
          return { kind: "remove" as const, tag, ok: res.ok }
        }),
      ]
      const outcomes = await Promise.all(tagOps)
      const updatedTagSet = new Set(previousTagSet)
      let hadFailure = false
      for (const outcome of outcomes) {
        if (!outcome.ok) {
          hadFailure = true
        } else if (outcome.kind === "add") {
          updatedTagSet.add(outcome.tag)
        } else {
          updatedTagSet.delete(outcome.tag)
        }
      }
      nextCommittedTags = [...updatedTagSet]
      if (hadFailure) {
        return {
          ok: false,
          error: "Os dados do lead foram salvos, mas não foi possível atualizar todas as tags.",
          originalForm: nextOriginalForm,
          committedVersion: nextCommittedVersion,
          committedTags: nextCommittedTags,
        }
      }
    }

    return {
      ok: true,
      originalForm: nextOriginalForm,
      committedVersion: nextCommittedVersion,
      committedTags: nextCommittedTags,
    }
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Erro de conexão ao salvar lead.",
      originalForm: nextOriginalForm,
      committedVersion: nextCommittedVersion,
      committedTags: nextCommittedTags,
    }
  }
}

interface EditLeadModalProps {
  lead: LeadForEdit | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onSuccess: () => void
}

const STATUS_SELECT_OPTIONS: Record<string, string> = {
  pending: "Aguardando Abordagem",
  in_progress: "Em Atendimento",
  converted: "Convertido / Venda Fechada",
  completed: "Sem Conversão / Concluído",
  failed: "Falhou / Descartado",
}

const PAYMENT_TYPE_OPTIONS: Record<string, string> = {
  pix: "⚡ Pix",
  cartao_credito: "💳 Cartão de Crédito",
  boleto: "📄 Boleto Bancário",
  debit_card: "💳 Cartão de Débito",
  paypal: "🌐 PayPal",
  outro: "Outro",
}

export function EditLeadModal({ lead, open, onOpenChange, onSuccess }: EditLeadModalProps) {
  const [name, setName] = useState("")
  const [phone, setPhone] = useState("")
  const [email, setEmail] = useState("")
  const [jobTitle, setJobTitle] = useState("")
  const [productName, setProductName] = useState("")
  const [productValue, setProductValue] = useState("")
  const [eventType, setEventType] = useState("mentoria")
  const [status, setStatus] = useState("pending")
  const [pipelineStage, setPipelineStage] = useState("")
  const [paymentType, setPaymentType] = useState("pix")
  const [trackingSource, setTrackingSource] = useState("indicacao")
  const [trackingSourceTouched, setTrackingSourceTouched] = useState(false)
  const [platform, setPlatform] = useState("")
  const [notes, setNotes] = useState("")
  const [tags, setTags] = useState<string[]>([])

  // Contexto SAC
  const [requestSummary, setRequestSummary] = useState("")
  const [commitment, setCommitment] = useState("")
  const [nextAction, setNextAction] = useState("")
  const [nextActionDueAt, setNextActionDueAt] = useState("")
  const [followUpDate, setFollowUpDate] = useState("")
  const [followUpTime, setFollowUpTime] = useState("")
  const [followUpNote, setFollowUpNote] = useState("")

  const [originalForm, setOriginalForm] = useState<EditLeadForm | null>(null)
  const [committedVersion, setCommittedVersion] = useState<number>(1)
  const [committedTags, setCommittedTags] = useState<string[] | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [successMsg, setSuccessMsg] = useState("")
  const [deleteConfirming, setDeleteConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (!lead) return
    const initial = editLeadFormFromLead(lead)
    // O modal é um formulário controlado por um lead externo; a sincronização
    // ocorre apenas quando a seleção recebida muda.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOriginalForm(initial)
    setCommittedVersion(lead.contextVersion ?? 1)
    setCommittedTags(lead.tags ? [...lead.tags] : null)
    setName(initial.name)
    setPhone(initial.phone)
    setEmail(initial.email)
    setJobTitle(initial.jobTitle)
    setProductName(initial.productName)
    setProductValue(initial.productValue)
    setEventType(initial.eventType)
    setStatus(initial.status)
    setPipelineStage(initial.pipelineStage)
    setPaymentType(initial.paymentType)
    setTrackingSource(initial.trackingSource)
    setTrackingSourceTouched(false)
    setPlatform(initial.platform)
    setNotes(initial.notes)
    setTags(lead.tags || [])
    setRequestSummary(initial.requestSummary)
    setCommitment(initial.commitment)
    setNextAction(initial.nextAction)
    setNextActionDueAt(initial.nextActionDueAt)
    setFollowUpDate(initial.followUpDate)
    setFollowUpTime(initial.followUpTime)
    setFollowUpNote(initial.followUpNote)
    setError("")
    setSuccessMsg("")
    setDeleteConfirming(false)
    setDeleting(false)
  }, [lead])

  if (!lead) return null

  function closeModal() {
    setDeleteConfirming(false)
    setDeleting(false)
    setError("")
    onOpenChange(false)
  }

  function handleModalOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setDeleteConfirming(false)
      setDeleting(false)
      setError("")
    }
    onOpenChange(nextOpen)
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const currentLead = lead
    if (!currentLead) return
    setError("")
    setSuccessMsg("")

    if (!phone.trim()) {
      setError("O telefone / WhatsApp é obrigatório.")
      return
    }

    const baseForm = originalForm ?? editLeadFormFromLead(currentLead)
    const currentForm: EditLeadForm = {
      name,
      phone,
      email,
      jobTitle,
      productName,
      productValue,
      eventType,
      status,
      pipelineStage,
      paymentType,
      trackingSource,
      platform,
      notes,
      requestSummary,
      commitment,
      nextAction,
      nextActionDueAt,
      followUpDate,
      followUpTime,
      followUpNote,
    }

    setSaving(true)
    const result = await executeEditLeadSave({
      lead: currentLead,
      originalForm: baseForm,
      currentForm,
      committedVersion,
      committedTags,
      nextTags: tags,
      trackingSourceTouched,
    })

    // Sempre sincroniza o baseline salvo e a versão mais recente (mesmo se tags falharem),
    // evitando 409 ao tentar salvar de novo.
    setOriginalForm(result.originalForm)
    setCommittedVersion(result.committedVersion)
    setCommittedTags(result.committedTags)
    if (result.originalForm !== baseForm) {
      setTrackingSourceTouched(false)
    }
    setSaving(false)

    if (result.nothingChanged) {
      closeModal()
      return
    }
    if (!result.ok) {
      setError(result.error || "Erro ao salvar alterações do lead.")
      return
    }

    setSuccessMsg("Lead atualizado com sucesso!")
    setTimeout(() => {
      closeModal()
      onSuccess()
    }, 600)
  }

  async function handleDelete() {
    if (!lead || deleting) return
    if (!deleteConfirming) {
      setError("")
      setDeleteConfirming(true)
      return
    }

    setDeleting(true)
    setError("")
    try {
      const res = await fetch(`/api/leads/${lead.id}`, { method: "DELETE" })
      const raw = await res.text()
      let data: { error?: string } = {}
      if (raw.trim()) {
        try { data = JSON.parse(raw) as typeof data } catch { /* mensagem abaixo */ }
      }
      if (!res.ok) {
        setError(data.error || `Não foi possível excluir o lead (HTTP ${res.status}).`)
        setDeleteConfirming(false)
        return
      }
      closeModal()
      onSuccess()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Erro de conexão ao excluir lead.")
      setDeleteConfirming(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleModalOpenChange}>
      <DialogContent showCloseButton={false} className="flex max-h-[calc(100dvh-2rem)] w-[96vw] flex-col gap-0 overflow-hidden rounded-2xl border border-line-subtle bg-surface-overlay p-0 shadow-2xl sm:max-w-2xl md:max-w-3xl">
        {/* Header com ações rápidas */}
        <DialogHeader className="px-5 py-4 sm:px-6 sm:py-4.5 bg-surface-panel border-b border-line-subtle shrink-0">
          <div className="flex min-w-0 items-center justify-between gap-2 pr-7 sm:gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="h-10 w-10 rounded-xl bg-brand-glow border border-brand-solid/30 flex items-center justify-center text-brand-ink shrink-0">
                <Edit size={20} />
              </div>
              <div className="min-w-0">
                <DialogTitle className="text-base sm:text-lg text-fg font-bold leading-tight">
                  Editar Lead #{lead.id}
                </DialogTitle>
                <p className="mt-0.5 truncate font-mono text-micro text-fg-subtle">
                  {lead.phone} {lead.name ? `• ${lead.name}` : ""}
                </p>
              </div>
            </div>

            <Link
              href={`/inbox/${lead.id}`}
              aria-label="Abrir no Inbox"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-raised border border-line-subtle text-micro font-semibold text-brand-ink hover:bg-surface-inset transition-colors shrink-0"
            >
              <MessageSquare size={14} />
              <span className="max-[400px]:sr-only">Abrir no Inbox</span>
              <ExternalLink size={12} className="max-[400px]:hidden" />
            </Link>
          </div>
          <DialogClose aria-label="Fechar" className="absolute right-2 top-2 cursor-pointer rounded-lg p-2 text-fg-subtle hover:bg-surface-inset hover:text-fg">
            <X size={18} />
          </DialogClose>
        </DialogHeader>

        <LeadDialogSections key={lead.id} leadId={lead.id}>
          {origin => (
            <>
              <form id="edit-lead-form" onSubmit={handleSubmit} className="px-5 py-4 sm:px-6 sm:py-5 min-h-0 space-y-4 overflow-y-auto flex-1 overscroll-contain">
                {error && (
                  <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-micro flex items-center gap-2">
                    <AlertCircle size={15} className="shrink-0" />
                    <span>{error}</span>
                  </div>
                )}

                {successMsg && (
                  <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-micro flex items-center gap-2">
                    <CheckCircle2 size={15} className="shrink-0" />
                    <span>{successMsg}</span>
                  </div>
                )}

                {/* Seção 1: Contato e Identificação */}
                <div className="p-3.5 sm:p-4 rounded-xl bg-surface-panel border border-line-subtle space-y-3">
                  <span className="text-[11px] font-bold text-brand-ink uppercase tracking-wider block">
                    1. Dados do Contato
                  </span>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1.5 sm:col-span-1">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <User size={13} className="text-fg-subtle" /> Nome
                      </Label>
                      <Input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder="Nome do cliente"
                        className="bg-surface-inset border-line-subtle h-10 text-sm"
                      />
                    </div>

                    <div className="space-y-1.5 sm:col-span-1">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <Phone size={13} className="text-emerald-400" /> WhatsApp / Tel <span className="text-red-400">*</span>
                      </Label>
                      <Input
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        placeholder="Ex: 5511999998888"
                        className="bg-surface-inset border-line-subtle h-10 text-sm font-mono"
                        required
                      />
                    </div>

                    <div className="space-y-1.5 sm:col-span-1">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <Mail size={13} className="text-indigo-400" /> E-mail
                      </Label>
                      <Input
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="cliente@email.com"
                        className="bg-surface-inset border-line-subtle h-10 text-sm"
                      />
                    </div>

                    <div className="space-y-1.5 sm:col-span-1">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <Briefcase size={13} className="text-fg-subtle" /> Cargo
                      </Label>
                      <Input
                        value={jobTitle}
                        maxLength={120}
                        onChange={(e) => setJobTitle(e.target.value)}
                        placeholder="Ex: Diretor Comercial"
                        className="bg-surface-inset border-line-subtle h-10 text-sm"
                      />
                    </div>
                  </div>
                </div>

                {/* Seção 2: Produto, Valor e Status Comercial */}
                <div className="p-3.5 sm:p-4 rounded-xl bg-surface-panel border border-line-subtle space-y-3">
                  <span className="text-[11px] font-bold text-brand-ink uppercase tracking-wider block">
                    2. Venda, Produto & Status
                  </span>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="space-y-1.5">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <Package size={13} className="text-fg-subtle" /> Produto / Oferta
                      </Label>
                      <Input
                        value={productName}
                        onChange={(e) => setProductName(e.target.value)}
                        placeholder="Ex: Mentoria VIP"
                        className="bg-surface-inset border-line-subtle h-10 text-sm"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <DollarSign size={13} className="text-brand-ink" /> Valor (R$)
                      </Label>
                      <Input
                        value={productValue}
                        onChange={(e) => setProductValue(e.target.value)}
                        placeholder="Ex: 1500,00"
                        className="bg-surface-inset border-line-subtle h-10 text-sm font-mono"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <Tag size={13} className="text-amber-400" /> Status Comercial
                      </Label>
                      <Select value={status} onValueChange={(v) => v && setStatus(v)} items={STATUS_SELECT_OPTIONS}>
                        <SelectTrigger className="bg-surface-inset border-line-subtle h-10 text-xs sm:text-sm w-full font-medium">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="bg-surface-overlay border-line-subtle">
                          {Object.entries(STATUS_SELECT_OPTIONS).map(([val, label]) => (
                            <SelectItem key={val} value={val} className="text-xs sm:text-sm py-2">
                              {label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="space-y-1.5">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <CreditCard size={13} className="text-cyan-400" /> Forma de Pagamento
                      </Label>
                      <Select value={paymentType} onValueChange={(v) => v && setPaymentType(v)} items={PAYMENT_TYPE_OPTIONS}>
                        <SelectTrigger className="bg-surface-inset border-line-subtle h-10 text-xs sm:text-sm w-full font-medium">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="bg-surface-overlay border-line-subtle">
                          {Object.entries(PAYMENT_TYPE_OPTIONS).map(([val, label]) => (
                            <SelectItem key={val} value={val} className="text-xs sm:text-sm py-2">
                              {label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                  </div>

                  <LeadTagsField value={tags} onChange={setTags} id="edit-lead-tags" disabled={saving} />
                </div>

                {/* Seção 3: Card de Contexto SAC & Operação */}
                <div className="p-3.5 sm:p-4 rounded-xl bg-surface-panel border border-line-subtle space-y-3">
                  <span className="text-[11px] font-bold text-brand-ink uppercase tracking-wider block">
                    3. Atendimento & Contexto SAC
                  </span>

                  <div className="space-y-1.5">
                    <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                      <FileText size={13} className="text-fg-subtle" /> Pedido do Cliente (O que ele precisa)
                    </Label>
                    <Input
                      value={requestSummary}
                      onChange={(e) => setRequestSummary(e.target.value)}
                      placeholder="Ex: Quer agendar para terça ou parcelar via Pix"
                      className="bg-surface-inset border-line-subtle h-10 text-sm"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <CheckCircle2 size={13} className="text-emerald-400" /> Compromisso Assumido
                      </Label>
                      <Input
                        value={commitment}
                        onChange={(e) => setCommitment(e.target.value)}
                        placeholder="Ex: Enviar link com desconto até 16h"
                        className="bg-surface-inset border-line-subtle h-10 text-sm"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <Clock size={13} className="text-amber-400" /> Próxima Ação
                      </Label>
                      <Input
                        value={nextAction}
                        onChange={(e) => setNextAction(e.target.value)}
                        placeholder="Ex: Cobrar retorno do link"
                        className="bg-surface-inset border-line-subtle h-10 text-sm"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <Calendar size={13} className="text-blue-400" /> Prazo da Ação
                      </Label>
                      <Input
                        type="date"
                        value={nextActionDueAt}
                        onChange={(e) => setNextActionDueAt(e.target.value)}
                        className="bg-surface-inset border-line-subtle h-10 text-sm"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                        <Calendar size={13} className="text-purple-400" /> Retorno (Data e Horário opcional)
                      </Label>
                      <div className="grid grid-cols-2 gap-2">
                        <Input
                          type="date"
                          aria-label="Data de Retorno"
                          value={followUpDate}
                          onChange={(e) => {
                            setFollowUpDate(e.target.value)
                            if (!e.target.value) setFollowUpTime("")
                          }}
                          className="bg-surface-inset border-line-subtle h-10 text-sm"
                        />
                        <Input
                          type="time"
                          aria-label="Horário de Retorno (opcional)"
                          value={followUpTime}
                          disabled={!followUpDate}
                          onChange={(e) => setFollowUpTime(e.target.value)}
                          className="bg-surface-inset border-line-subtle h-10 text-sm disabled:opacity-50"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                      <Clock size={13} className="text-purple-400" /> Motivo do Retorno
                    </Label>
                    <Input
                      value={followUpNote}
                      onChange={(e) => setFollowUpNote(e.target.value)}
                      placeholder="Ex: Aguardar pagamento"
                      className="bg-surface-inset border-line-subtle h-10 text-sm"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                      Observações Gerais do CRM
                    </Label>
                    <textarea
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      rows={2}
                      placeholder="Anotações internas sobre o lead..."
                      className="w-full rounded-lg bg-surface-inset border border-line-subtle p-2.5 text-sm text-fg focus:outline-none focus:border-brand-solid"
                    />
                  </div>
                </div>
                <LeadDialogOrigin state={origin}>
                  <div className="space-y-1.5">
                    <Label className="text-micro font-semibold text-fg flex items-center gap-1.5">
                      <Compass size={13} className="text-blue-400" /> Origem
                    </Label>
                    <Select value={trackingSource} onValueChange={(v) => { if (v) { setTrackingSource(v); setTrackingSourceTouched(true) } }} items={SOURCE_OPTIONS}>
                      <SelectTrigger className="bg-surface-inset border-line-subtle h-10 text-xs sm:text-sm w-full font-medium">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="bg-surface-overlay border-line-subtle max-h-64">
                        {Object.entries(SOURCE_OPTIONS).map(([val, label]) => (
                          <SelectItem key={val} value={val} className="text-xs sm:text-sm py-2">
                            {label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </LeadDialogOrigin>
              </form>

              {/* Footer Fixo */}
              <div className="px-5 py-3.5 sm:px-6 sm:py-4 bg-surface-panel border-t border-line-subtle shrink-0 flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleDelete}
                    disabled={saving || deleting}
                    className={deleteConfirming
                      ? "border-red-500/50 bg-red-500/15 text-red-300 hover:bg-red-500/25 h-10 px-3 text-xs sm:text-sm font-bold"
                      : "border-red-500/30 bg-red-500/5 text-red-400 hover:bg-red-500/15 h-10 px-3 text-xs sm:text-sm font-medium"}
                  >
                    <Trash2 size={15} />
                    {deleting ? "Excluindo..." : deleteConfirming ? "Confirmar exclusão" : "Excluir lead"}
                  </Button>
                  {deleteConfirming && (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => { setDeleteConfirming(false); setError("") }}
                      disabled={deleting}
                      className="h-10 px-2 text-xs text-fg-muted hover:text-fg"
                    >
                      Não excluir
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-2.5">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={closeModal}
                    disabled={deleting}
                    className="border-line-subtle bg-surface-inset hover:bg-surface-panel text-fg h-10 px-4 text-xs sm:text-sm font-medium"
                  >
                    Cancelar
                  </Button>
                  <Button
                    type="submit"
                    form="edit-lead-form"
                    disabled={saving || deleting || !phone.trim()}
                    className="bg-brand-solid hover:bg-brand-solid/90 text-on-accent font-bold h-10 px-5 gap-1.5 text-xs sm:text-sm shadow-sm"
                  >
                    <CheckCircle2 size={16} />
                    {saving ? "Salvando..." : "Salvar Alterações"}
                  </Button>
                </div>
              </div>
            </>
          )}
        </LeadDialogSections>
      </DialogContent>
    </Dialog>
  )
}
