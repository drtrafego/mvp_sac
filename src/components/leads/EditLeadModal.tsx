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
} from "lucide-react"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { SOURCE_OPTIONS } from "./AddLeadModal"
import { LeadTagsField } from "./LeadTagsField"
import { normalizeTag } from "@/lib/lead-tags"
import Link from "next/link"

export interface LeadForEdit {
  id: number
  phone: string
  name?: string | null
  email?: string | null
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
  followUpNote?: string | null
  requestSummary?: string | null
  commitment?: string | null
  nextAction?: string | null
  nextActionDueAt?: string | null
  sacCaseState?: string | null
  createdAt?: string | null
  tags?: string[]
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
  const [followUpNote, setFollowUpNote] = useState("")

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [successMsg, setSuccessMsg] = useState("")
  const [deleteConfirming, setDeleteConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (!lead) return
    // O modal é um formulário controlado por um lead externo; a sincronização
    // ocorre apenas quando a seleção recebida muda.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setName(lead.name || "")
    setPhone(lead.phone || "")
    setEmail(lead.email || "")
    setProductName(lead.productName || "")
    setProductValue(lead.productValue != null ? (lead.productValue / 100).toFixed(2).replace('.', ',') : "")
    setEventType(lead.eventType || "mentoria")
    setStatus(lead.status || "pending")
    setPipelineStage(lead.pipelineStage || "")
    setPaymentType(lead.paymentType || "pix")
    setTrackingSource(lead.trackingSource || "indicacao")
    setTrackingSourceTouched(false)
    setPlatform(lead.platform || "")
    setNotes(lead.notes || "")
    setTags(lead.tags || [])
    setRequestSummary(lead.requestSummary || "")
    setCommitment(lead.commitment || "")
    setNextAction(lead.nextAction || "")
    setNextActionDueAt(lead.nextActionDueAt ? lead.nextActionDueAt.slice(0, 10) : "")
    setFollowUpDate(lead.followUpDate ? lead.followUpDate.slice(0, 10) : "")
    setFollowUpNote(lead.followUpNote || "")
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

    setSaving(true)

    try {
      const res = await fetch(`/api/leads/${lead!.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim() || null,
          phone: phone.trim(),
          email: email.trim() || null,
          productName: productName.trim() || null,
          productValue: productValue.trim() || null,
          eventType,
          status,
          pipelineStage: pipelineStage || undefined,
          paymentType,
          // Só envia a origem se a pessoa mudou: lead sem origem não vira "Indicação" por editar outro campo.
          ...(trackingSourceTouched ? { trackingSource } : {}),
          platform: platform.trim() || null,
          notes: notes.trim() || null,
          requestSummary: requestSummary.trim() || null,
          commitment: commitment.trim() || null,
          nextAction: nextAction.trim() || null,
          nextActionDueAt: nextActionDueAt || null,
          followUpDate: followUpDate || null,
          followUpNote: followUpNote.trim() || null,
        }),
      })

      const data = await res.json()

      if (!res.ok) {
        setError(data.error || "Erro ao salvar alterações do lead.")
        setSaving(false)
        return
      }

      // Atualiza tags por delta usando as rotas canônicas. Assim, outras tags
      // gravadas no lead sobrevivem e a tag especial "pessoa" mantém seu
      // comportamento de pausar somente o agente automático.
      if (currentLead.tags) {
        const previous = new Set(currentLead.tags.map(normalizeTag).filter(Boolean))
        const next = new Set(tags.map(normalizeTag).filter(Boolean))
        const added = [...next].filter(tag => !previous.has(tag))
        const removed = [...previous].filter(tag => !next.has(tag))
        const tagResults = await Promise.all([
          ...added.map(tag => fetch(`/api/leads/${currentLead.id}/tags`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tag }),
          })),
          ...removed.map(tag => fetch(`/api/leads/${currentLead.id}/tags/${encodeURIComponent(tag)}`, { method: "DELETE" })),
        ])
        const failedTagUpdate = tagResults.find(result => !result.ok)
        if (failedTagUpdate) {
          throw new Error("Os dados do lead foram salvos, mas não foi possível atualizar todas as tags.")
        }
      }

      setSuccessMsg("Lead atualizado com sucesso!")
      setTimeout(() => {
        closeModal()
        onSuccess()
      }, 600)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Erro de conexão ao salvar lead.")
    } finally {
      setSaving(false)
    }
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
      <DialogContent className="sm:max-w-2xl md:max-w-3xl w-[96vw] bg-surface-overlay border border-line-subtle p-0 overflow-hidden shadow-2xl rounded-2xl max-h-[92vh] flex flex-col">
        {/* Header com ações rápidas */}
        <DialogHeader className="px-5 py-4 sm:px-6 sm:py-4.5 bg-surface-panel border-b border-line-subtle shrink-0">
          <div className="flex items-center justify-between gap-3 pr-8">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-xl bg-brand-glow border border-brand-solid/30 flex items-center justify-center text-brand-ink shrink-0">
                <Edit size={20} />
              </div>
              <div>
                <DialogTitle className="text-base sm:text-lg text-fg font-bold leading-tight">
                  Editar Lead #{lead.id}
                </DialogTitle>
                <p className="text-micro text-fg-subtle mt-0.5 font-mono">
                  {lead.phone} {lead.name ? `• ${lead.name}` : ""}
                </p>
              </div>
            </div>

            <Link
              href={`/inbox/${lead.id}`}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-raised border border-line-subtle text-micro font-semibold text-brand-ink hover:bg-surface-inset transition-colors shrink-0"
            >
              <MessageSquare size={14} />
              <span>Abrir no Inbox</span>
              <ExternalLink size={12} />
            </Link>
          </div>
        </DialogHeader>

        {/* Formulário com Scroll */}
        <form id="edit-lead-form" onSubmit={handleSubmit} className="px-5 py-4 sm:px-6 sm:py-5 space-y-4 overflow-y-auto flex-1 overscroll-contain">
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

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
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
                  <Calendar size={13} className="text-purple-400" /> Data de Retorno
                </Label>
                <Input
                  type="date"
                  value={followUpDate}
                  onChange={(e) => setFollowUpDate(e.target.value)}
                  className="bg-surface-inset border-line-subtle h-10 text-sm"
                />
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
      </DialogContent>
    </Dialog>
  )
}
