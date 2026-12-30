'use client'

import { PageHeader } from '@/components/ui/page-header'
import { useState, useEffect, useCallback } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTheme } from 'next-themes'
import { Activity, Eye, EyeOff, Save, Copy, Check, Users, UserPlus, Trash2, Crown, Clock, Shield, Sun, Moon, Monitor, Palette, Columns3, CalendarClock, ChevronRight, PauseCircle, PlayCircle, AlertTriangle, Loader2, Settings } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { GoogleSheetsSection } from '@/components/settings/GoogleSheetsSection'
import { HealthFeaturesSection } from '@/components/settings/HealthFeaturesSection'
import { HomeLayoutSection } from '@/components/settings/HomeLayoutSection'
import { homeLayoutFromRow, type HomeLayout } from '@/lib/dashboard/home-layout'
import { ExperienceSection } from '@/components/settings/ExperienceSection'
import { LeadIntakeSection } from '@/components/settings/LeadIntakeSection'
import { experienceFromRow, type Experience } from '@/lib/dashboard/experience'

const GABI_AVISO = 'A pausa valeu no SAC, mas a Gabi (WhatsApp do restaurante) NÃO foi avisada. Repita a ação em instantes; o sistema também tenta refazer sozinho.'

/*
  Os selects do Base UI mostram o valor cru no gatilho quando o Root não recebe
  `items`, então o cargo aparecia como "membro" e o provedor como "meta".
*/
const ROLE_OPTIONS: Record<string, string> = {
  admin: 'Administrador',
  membro: 'Membro',
}

const PROVIDER_OPTIONS: Record<string, string> = {
  meta: 'Meta Cloud API (oficial)',
  uazapi: 'UazAPI (não-oficial)',
}

interface SettingsData {
  companySlug: string
  webhookUrlToken?: string | null
  hotmartEnabled: boolean
  hotmartWebhookToken: string
  hotmartClientId: string
  hotmartClientSecret: string
  greennEnabled: boolean
  greennWebhookToken: string
  greennPublicKey: string
  greennApiKey: string
  zoutiEnabled: boolean
  zoutiWebhookToken: string
  zoutiApiKey: string
  kiwifyEnabled: boolean
  kiwifyWebhookToken: string
  whatsappProvider: string
  metaPhoneNumberId: string
  metaAccessToken: string
  metaVerifyToken: string
  metaWabaId: string
  metaAppSecret: string
  metaAdsAccessToken: string
  metaAdsAccountId: string
  metaPixelId: string
  ga4Enabled: boolean
  ga4MeasurementId: string
  ga4ApiSecret: string
  googleAdsCustomerId: string
  googleAdsConversionActionId: string
  uazapiBaseUrl: string
  uazapiInstanceToken: string
  notificationPhone: string
  notificationEmail: string
  brevoApiKey: string
  brevoSenderEmail: string
  brevoSenderName: string
  instagramUsername: string
  instagramAccountId: string
  instagramAccessToken: string
  instagramVerifyToken: string
  facebookPageId: string
  metaLeadsPageId: string
  metaLeadsPageAccessToken: string
  metaLeadsEnabled: boolean
  instagramAppSecret: string
  instagramInboxPlacement: 'general' | 'exclusive'
  // Tela inicial da empresa (Configurações > Tela inicial). Nulo = a primeira tela de sempre.
  homeLayout: HomeLayout | null
  // Modo CRM (Configurações > Modo CRM). Nulo = SAC completo, como hoje.
  experience: Experience | null
  sidebarConfig?: {
    showVisaoGeral?: boolean
    showConversas?: boolean
    showPipeline?: boolean
    showLeads?: boolean
    showAutomacoesVenda?: boolean
    showAnalise?: boolean
    showApiOficial?: boolean
    showHotmart?: boolean
    showKiwify?: boolean
    showGreenn?: boolean
    showZouti?: boolean
    showInstagram?: boolean
    showMineracao?: boolean
    showConfiguracoes?: boolean
    showApiDocs?: boolean
    showWebhooksLog?: boolean
    showBiblioteca?: boolean
    showAgente?: boolean
  } | null
}

interface Member {
  id: number
  email: string
  name: string | null
  role: string
  status: string
  inviteToken: string | null
  createdAt: string
}

interface MembersData {
  owner: { email: string | null; name: string | null; stackAuthUserId: string | null }
  members: Member[]
}

const defaults: SettingsData = {
  companySlug: '',
  webhookUrlToken: null,
  hotmartEnabled: true,
  hotmartWebhookToken: '',
  hotmartClientId: '',
  hotmartClientSecret: '',
  greennEnabled: true,
  greennWebhookToken: '',
  greennPublicKey: '',
  greennApiKey: '',
  zoutiEnabled: true,
  zoutiWebhookToken: '',
  zoutiApiKey: '',
  kiwifyEnabled: true,
  kiwifyWebhookToken: '',
  whatsappProvider: 'meta',
  metaPhoneNumberId: '',
  metaAccessToken: '',
  metaVerifyToken: '',
  metaWabaId: '',
  metaAppSecret: '',
  metaAdsAccessToken: '',
  metaAdsAccountId: '',
  metaPixelId: '',
  ga4Enabled: false,
  ga4MeasurementId: '',
  ga4ApiSecret: '',
  googleAdsCustomerId: '',
  googleAdsConversionActionId: '',
  uazapiBaseUrl: '',
  uazapiInstanceToken: '',
  notificationPhone: '',
  notificationEmail: '',
  brevoApiKey: '',
  brevoSenderEmail: '',
  brevoSenderName: '',
  instagramUsername: '',
  instagramAccountId: '',
  instagramAccessToken: '',
  instagramVerifyToken: '',
  facebookPageId: '',
  metaLeadsPageId: '',
  metaLeadsPageAccessToken: '',
  metaLeadsEnabled: false,
  instagramAppSecret: '',
  instagramInboxPlacement: 'general',
  homeLayout: null,
  experience: null,
}

function SecretInput({ id, value, onChange, placeholder }: { id?: string; value: string; onChange: (v: string) => void; placeholder?: string }) {
  const [show, setShow] = useState(false)
  return (
    <div className="relative">
      <Input
        id={id}
        type={show ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="bg-surface-inset border-line-subtle h-11 lg:h-9 pr-12 lg:pr-10 max-w-[var(--w-form)]"
      />
      <button type="button" onClick={() => setShow(s => !s)} className="focus-ring absolute right-0 lg:right-3 top-1/2 -translate-y-1/2 flex items-center justify-center min-w-11 min-h-11 lg:min-w-0 lg:min-h-0 text-fg-subtle hover:text-fg">
        {show ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  )
}

function WebhookUrlBox({ url, label }: { url: string | null; label: string }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    if (!url) return
    await navigator.clipboard.writeText(url)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }
  if (!url) return (
    <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle p-3 max-w-[var(--w-form)]">
      <p className="text-micro text-fg-subtle italic">URL gerada após salvar as configurações.</p>
    </div>
  )
  return (
    <div className="space-y-1 max-w-[var(--w-form)]">
      <p className="text-label uppercase text-fg-subtle">{label}</p>
      <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle p-3 flex items-center gap-2">
        <code className="num flex-1 text-micro text-fg-muted truncate">{url}</code>
        <button onClick={copy} className="focus-ring text-fg-subtle hover:text-fg transition-colors p-3 lg:p-1 -my-2 lg:my-0 shrink-0" title="Copiar URL">
          {copied ? <Check size={15} className="text-brand-ink" /> : <Copy size={15} />}
        </button>
      </div>
    </div>
  )
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }
  return (
    <button onClick={copy} className="focus-ring text-fg-subtle hover:text-fg transition-colors p-3 lg:p-1 -my-2 lg:my-0 shrink-0" title="Copiar link">
      {copied ? <Check size={14} className="text-brand-ink" /> : <Copy size={14} />}
    </button>
  )
}

function EquipeSection() {
  const [data, setData] = useState<MembersData | null>(null)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState('admin')
  const [inviting, setInviting] = useState(false)
  const [inviteResult, setInviteResult] = useState<{ url: string; email: string } | null>(null)
  const [error, setError] = useState('')

  const origin = typeof window !== 'undefined' ? window.location.origin : ''

  useEffect(() => {
    fetch('/api/members')
      .then(r => r.json())
      .then(setData)
  }, [])

  async function handleInvite() {
    setError('')
    setInviteResult(null)
    if (!inviteEmail.trim()) return
    setInviting(true)

    const res = await fetch('/api/members', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole }),
    })
    const json = await res.json()
    setInviting(false)

    if (!res.ok) {
      setError(json.error ?? 'Erro ao convidar.')
      return
    }

    setInviteResult({ url: json.inviteUrl, email: inviteEmail.trim() })
    setInviteEmail('')
    setData(prev => prev ? { ...prev, members: [...prev.members, json.member] } : prev)
  }

  async function handleRemove(id: number) {
    if (!confirm('Remover este membro?')) return
    const res = await fetch(`/api/members/${id}`, { method: 'DELETE' })
    if (res.ok) {
      setData(prev => prev ? { ...prev, members: prev.members.filter(m => m.id !== id) } : prev)
    } else {
      const json = await res.json().catch(() => ({}))
      setError(json.error ?? 'Falha ao remover membro.')
    }
  }

  async function handleRoleChange(id: number, role: string) {
    const res = await fetch(`/api/members/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role }),
    })
    if (res.ok) {
      setData(prev => prev ? { ...prev, members: prev.members.map(m => m.id === id ? { ...m, role } : m) } : prev)
    } else {
      const json = await res.json().catch(() => ({}))
      setError(json.error ?? 'Falha ao alterar função do membro.')
    }
  }

  return (
    <section className="panel space-y-4 p-[var(--space-card)]">
      <div className="flex items-center gap-2">
        <Users size={16} className="text-fg-subtle" />
        <h2 className="text-h2 text-fg">Equipe</h2>
      </div>
      <Separator className="bg-line-subtle" />
      <p className="text-body text-fg-muted">
        Adicione pessoas para administrar esta empresa junto com você. Elas terão acesso completo ao painel.
      </p>

      {/* Lista de membros */}
      <div className="space-y-2">
        {/* Proprietário */}
        {data?.owner && (
          <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle px-4 py-3 flex items-center gap-3">
            <div
              className="w-8 h-8 rounded-full flex items-center justify-center shrink-0"
              style={{
                background: 'color-mix(in oklch, var(--st-atencao) 12%, transparent)',
                border: '1px solid color-mix(in oklch, var(--st-atencao) 22%, transparent)',
              }}
            >
              <Crown size={14} className="text-st-atencao" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-h3 text-fg truncate">{data.owner.name ?? data.owner.email ?? 'Proprietário'}</p>
              {data.owner.name && <p className="text-micro text-fg-subtle truncate">{data.owner.email}</p>}
            </div>
            <span className="text-micro text-st-atencao font-medium shrink-0">Proprietário</span>
          </div>
        )}

        {/* Membros convidados */}
        {data?.members
          .filter(m => !data.owner?.email || m.email.toLowerCase() !== data.owner.email.toLowerCase())
          .map(member => {
          const inviteUrl = member.inviteToken ? `${origin}/invite/membro/${member.inviteToken}` : null
          return (
            <div key={member.id} className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle px-4 py-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
              <div className="flex items-center gap-3 min-w-0 sm:flex-1">
                <div
                  className="w-8 h-8 rounded-full flex items-center justify-center shrink-0"
                  style={{
                    background: 'color-mix(in oklch, var(--st-info) 12%, transparent)',
                    border: '1px solid color-mix(in oklch, var(--st-info) 22%, transparent)',
                  }}
                >
                  {member.status === 'ativo'
                    ? <Shield size={14} className="text-st-info" />
                    : <Clock size={14} className="text-fg-subtle" />
                  }
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-h3 text-fg truncate">{member.name ?? member.email}</p>
                  {member.name && <p className="text-micro text-fg-subtle truncate">{member.email}</p>}
                  {member.status === 'pending' && (
                    <p className="text-micro text-st-atencao">Convite pendente</p>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2 flex-wrap sm:shrink-0">
                <Select value={member.role} onValueChange={v => v && handleRoleChange(member.id, v)} items={ROLE_OPTIONS}>
                  <SelectTrigger className="focus-ring h-11 lg:h-9 text-micro bg-surface-overlay border-line-subtle w-28">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="bg-surface-overlay border-line-subtle">
                    {Object.entries(ROLE_OPTIONS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>{label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {member.status === 'pending' && inviteUrl && (
                  <CopyButton text={inviteUrl} />
                )}
                <button
                  onClick={() => handleRemove(member.id)}
                  className="focus-ring text-fg-subtle hover:text-st-negativo transition-colors p-3 lg:p-1"
                  title="Remover membro"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          )
        })}

        {data && data.members.length === 0 && (
          <p className="text-micro text-fg-faint italic">Nenhum membro convidado ainda.</p>
        )}
      </div>

      {/* Formulário de convite */}
      <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle p-4 space-y-3">
        <p className="text-label uppercase text-fg-subtle flex items-center gap-1.5">
          <UserPlus size={13} />
          Convidar pessoa
        </p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            value={inviteEmail}
            onChange={e => setInviteEmail(e.target.value)}
            placeholder="email@exemplo.com"
            className="bg-surface-overlay border-line-subtle h-11 lg:h-9 text-base lg:text-sm w-full sm:flex-1"
            onKeyDown={e => e.key === 'Enter' && handleInvite()}
          />
          <Select value={inviteRole} onValueChange={v => v && setInviteRole(v)} items={ROLE_OPTIONS}>
            <SelectTrigger className="focus-ring bg-surface-overlay border-line-subtle h-11 lg:h-9 w-full sm:w-36 text-sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-surface-overlay border-line-subtle">
              {Object.entries(ROLE_OPTIONS).map(([value, label]) => (
                <SelectItem key={value} value={value}>{label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button onClick={handleInvite} disabled={inviting || !inviteEmail.trim()} className="focus-ring h-11 lg:h-9 bg-brand-solid text-on-accent">
            {inviting ? 'Gerando...' : 'Convidar'}
          </Button>
        </div>
        {error && <p className="text-micro text-st-negativo">{error}</p>}
        {inviteResult && (
          <div className="space-y-1">
            <p className="text-micro text-st-positivo">Convite gerado para {inviteResult.email}. Copie o link abaixo e envie:</p>
            <div className="rounded-[var(--r-sm)] bg-surface-overlay border border-line-subtle p-2 flex items-center gap-2">
              <code className="num flex-1 text-micro text-fg-muted truncate">{inviteResult.url}</code>
              <CopyButton text={inviteResult.url} />
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

interface PauseAllCounts {
  total: number
  paused: number
  pausedByMassAction: number
  pausedIndividually: number
  // Chave persistente da empresa (company_pause_switches, escopo 'all').
  switchActive: boolean
}

interface ChannelCounts {
  total: number
  active: number
  paused: number
  pausedByChannel: number
  pausedByGeneral: number
  // Pausas manuais/outras (atendente, opt-out, anti-loop). Não inclui as
  // pausas do canal nem da pausa geral.
  pausedIndividually: number
  // Chave persistente do canal: leads novos e comentários automáticos entram pausados.
  switchActive: boolean
}

const EMPTY_CHANNEL_COUNTS: ChannelCounts = {
  total: 0, active: 0, paused: 0, pausedByChannel: 0, pausedByGeneral: 0, pausedIndividually: 0, switchActive: false,
}

function SwitchBadge({ active, loading, scopeLabel }: { active: boolean; loading: boolean; scopeLabel: string }) {
  if (loading) return <p className="text-micro text-fg-subtle">Verificando a chave…</p>
  return active ? (
    <p className="text-micro font-semibold text-st-atencao" data-testid={`pause-switch-${scopeLabel}`}>
      {scopeLabel === 'ig'
        ? 'Chave LIGADA: leads novos entram pausados e o bot não envia comentário automático nem mensagem no Instagram.'
        : 'Chave LIGADA: leads novos entram pausados e o bot de IA não responde. Lotes, campanhas, templates aprovados e mensagens humanas continuam disponíveis; opt-out do contato continua bloqueando o envio.'}
    </p>
  ) : (
    <p className="text-micro text-fg-subtle" data-testid={`pause-switch-${scopeLabel}`}>
      Chave desligada: leads novos entram com o bot ativo.
    </p>
  )
}

function BotPauseExemptTagsEditor() {
  const [tags, setTags] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [input, setInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    fetch('/api/settings')
      .then(res => res.json())
      .then(data => {
        if (active && Array.isArray(data?.botPauseExemptTags)) setTags(data.botPauseExemptTags)
      })
      .catch(() => {})
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [])

  const salvar = useCallback(async (next: string[]): Promise<boolean> => {
    setSaving(true)
    setError('')
    const previous = tags
    setTags(next)
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ botPauseExemptTags: next }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        setTags(previous)
        setError(data?.error || 'Não deu pra salvar.')
        return false
      }
      if (Array.isArray(data?.botPauseExemptTags)) setTags(data.botPauseExemptTags)
      return true
    } catch {
      setTags(previous)
      setError('Não deu pra salvar.')
      return false
    } finally {
      setSaving(false)
    }
  }, [tags])

  const adicionar = useCallback(async () => {
    const valor = input.trim().toLowerCase()
    if (!valor || tags.includes(valor)) { setInput(''); return }
    const ok = await salvar([...tags, valor])
    if (ok) setInput('')
  }, [input, tags, salvar])

  const remover = useCallback((tag: string) => {
    salvar(tags.filter(t => t !== tag))
  }, [tags, salvar])

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-body font-semibold text-fg">Tags de exceção da pausa</h3>
        <p className="text-micro text-fg-subtle mt-0.5 max-w-[var(--w-form)]">
          Lead com uma dessas tags continua recebendo o bot normalmente mesmo com a empresa (ou o canal) pausada. Não afeta pausa individual feita por atendente, opt-out nem leads já pausados antes de a tag existir.
        </p>
      </div>

      {loading ? (
        <p className="text-micro text-fg-subtle">Carregando…</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            {tags.length === 0 && <p className="text-micro text-fg-subtle">Nenhuma tag de exceção cadastrada.</p>}
            {tags.map(tag => (
              <span
                key={tag}
                className="inline-flex items-center gap-1.5 rounded-full border border-line-default bg-surface-inset px-3 py-1 text-micro font-medium text-fg"
              >
                {tag}
                <button
                  type="button"
                  onClick={() => remover(tag)}
                  disabled={saving}
                  className="focus-ring rounded-full text-fg-subtle hover:text-st-negativo"
                  aria-label={`Remover tag ${tag}`}
                >
                  ×
                </button>
              </span>
            ))}
          </div>

          <div className="flex items-center gap-2 max-w-[var(--w-form)]">
            <Input
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); adicionar() } }}
              placeholder="Ex.: vip, mineracao-autonomia"
              className="bg-surface-inset border-line-subtle"
              disabled={saving}
            />
            <Button onClick={adicionar} disabled={saving || !input.trim()} variant="outline" className="h-9 border-line-default shrink-0">
              Adicionar
            </Button>
          </div>
          {error && <p className="text-micro text-st-negativo">{error}</p>}
        </>
      )}
    </div>
  )
}

function PausarTudoSection({ slug }: { slug: string }) {
  const [counts, setCounts] = useState<PauseAllCounts | null>(null)
  const [channelCounts, setChannelCounts] = useState<Record<string, ChannelCounts> | null>(null)
  const [loadingCounts, setLoadingCounts] = useState(true)
  const [reason, setReason] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [confirmTarget, setConfirmTarget] = useState<'all' | 'whatsapp' | 'instagram'>('all')
  const [confirmAction, setConfirmAction] = useState<'pause' | 'unpause' | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')

  const fetchCounts = useCallback(async () => {
    if (!slug) return
    try {
      const [allRes, chanRes] = await Promise.all([
        fetch(`/api/v1/companies/${slug}/pause-all`),
        fetch(`/api/v1/companies/${slug}/pause-channel`),
      ])
      if (allRes.ok) {
        const json = await allRes.json()
        setCounts({
          total: json.total ?? 0,
          paused: json.paused ?? 0,
          pausedByMassAction: json.pausedByMassAction ?? 0,
          pausedIndividually: json.pausedIndividually ?? 0,
          switchActive: json.switchActive === true,
        })
      }
      if (chanRes.ok) {
        const chanJson = await chanRes.json()
        if (chanJson.channels) {
          setChannelCounts(chanJson.channels)
        }
      }
    } catch {
      // silencioso: contadores voltam na próxima tentativa
    } finally {
      setLoadingCounts(false)
    }
  }, [slug])

  useEffect(() => {
    // Só consulta os contadores com a aba visível e a pessoa ativa nos últimos 10 min.
    // Uma aba esquecida aberta consultava o banco a cada 15 s a noite toda e impedia o
    // Neon de suspender (medido em 04/12/2026: ~1.650 chamadas entre 02h e 05h UTC).
    const IDLE_MS = 10 * 60_000
    let lastActivity = Date.now()
    const visible = () => document.visibilityState === 'visible'
    const onActivity = () => {
      const estavaParada = Date.now() - lastActivity >= IDLE_MS
      lastActivity = Date.now()
      if (estavaParada && visible()) void fetchCounts()
    }
    const onVisibility = () => { if (visible()) onActivity() }
    fetchCounts()
    const interval = setInterval(() => {
      if (visible() && Date.now() - lastActivity < IDLE_MS) void fetchCounts()
    }, 15000)
    const eventos = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'mousemove'] as const
    eventos.forEach((ev) => window.addEventListener(ev, onActivity, { passive: true }))
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(interval)
      eventos.forEach((ev) => window.removeEventListener(ev, onActivity))
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [fetchCounts])

  function openConfirm(target: 'all' | 'whatsapp' | 'instagram', action: 'pause' | 'unpause') {
    setError('')
    setFeedback('')
    setConfirmTarget(target)
    setConfirmAction(action)
    setConfirmOpen(true)
  }

  async function handleConfirm() {
    if (!confirmAction || !slug) return
    setSubmitting(true)
    setError('')
    setFeedback('')

    try {
      if (confirmTarget === 'all') {
        const body: Record<string, unknown> = { action: confirmAction }
        if (confirmAction === 'pause') {
          body.confirm = true
          if (reason.trim()) body.reason = reason.trim()
        }
        const res = await fetch(`/api/v1/companies/${slug}/pause-all`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const json = await res.json()
        if (!res.ok) {
          setError(json.error || 'Erro ao processar a ação.')
          setSubmitting(false)
          return
        }
        setFeedback(
          confirmAction === 'pause'
            ? `Atendimento pausado para todos os canais (${json.affected} lead(s) atuais). Leads novos também entram pausados.`
            : `Atendimento reativado para todos os canais (${json.affected} lead(s)). Leads novos voltam a entrar com o bot ativo.`
        )
        // Gramado Plaza: a Gabi roda fora do SAC e lê a pausa no banco central.
        if (json.gabi && json.gabi.ok === false) setError(`${json.gabi.detail || ''} ${GABI_AVISO}`.trim())
      } else {
        const body: Record<string, unknown> = {
          action: confirmAction,
          channel: confirmTarget,
          confirm: true,
        }
        if (reason.trim()) body.reason = reason.trim()
        const res = await fetch(`/api/v1/companies/${slug}/pause-channel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const json = await res.json()
        if (!res.ok) {
          setError(json.error || 'Erro ao processar a ação por canal.')
          setSubmitting(false)
          return
        }
        const targetLabel = confirmTarget === 'whatsapp' ? 'WhatsApp' : 'Instagram'
        setFeedback(
          confirmAction === 'pause'
            ? `Bot pausado no canal ${targetLabel} (${json.affected} lead(s) atuais). Leads novos também entram pausados.`
            : `Bot reativado no canal ${targetLabel} (${json.affected} lead(s)). Leads novos voltam a entrar com o bot ativo.`
        )
        if (json.gabi && json.gabi.ok === false) setError(`${json.gabi.detail || ''} ${GABI_AVISO}`.trim())
      }

      setReason('')
      setConfirmOpen(false)
      await fetchCounts()
    } catch {
      setError('Erro de rede ao processar a ação.')
    } finally {
      setSubmitting(false)
    }
  }

  const activeCount = counts ? counts.total - counts.paused : 0
  const wa = channelCounts?.whatsapp || EMPTY_CHANNEL_COUNTS
  const ig = channelCounts?.instagram || EMPTY_CHANNEL_COUNTS
  const generalSwitchActive = counts?.switchActive === true
  const instagramOperationalStatus = ig.switchActive || generalSwitchActive
    ? 'Bot pausado (chave ligada)'
    : ig.total === 0
      ? 'Sem conversas'
      : ig.active === 0
        ? 'Bot pausado'
        : ig.paused === 0
          ? 'Bot ativo'
          : 'Pausa parcial'

  const targetTitle =
    confirmTarget === 'all'
      ? confirmAction === 'pause'
        ? 'Pausar todo o atendimento?'
        : 'Reativar todo o atendimento?'
      : confirmAction === 'pause'
      ? `Pausar atendimento do ${confirmTarget === 'whatsapp' ? 'WhatsApp' : 'Instagram'}?`
      : `Reativar atendimento do ${confirmTarget === 'whatsapp' ? 'WhatsApp' : 'Instagram'}?`

  return (
    <section className="panel space-y-4 p-[var(--space-card)]">
      <div className="flex items-center gap-2">
        <PauseCircle size={16} className="text-st-negativo" />
        <h2 className="text-h2 text-fg">Pausar atendimento (por canal ou geral)</h2>
      </div>
      <Separator className="bg-line-subtle" />
      <p className="text-body text-fg-muted">
        Controle o bot de IA de forma isolada por canal (apenas WhatsApp ou apenas Instagram) ou para a empresa inteira.
        Pausas manuais feitas individualmente por atendentes continuam preservadas e nunca são sobrescritas.
        Ao pausar, a chave fica ligada: <strong className="text-fg">leads novos entram pausados</strong> e o bot também
        não envia resposta automática do agente até você reativar.{' '}
        Lotes, campanhas, templates aprovados e mensagens humanas continuam disponíveis; o opt-out do contato continua bloqueando o envio.
      </p>

      {/* Seção por Canal */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
        {/* Card WhatsApp */}
        <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" />
              <h3 className="text-body font-semibold text-fg">WhatsApp</h3>
            </div>
            <span className="text-micro text-fg-subtle">
              Total: {loadingCounts ? '—' : wa.total}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
            <div className="p-2 rounded bg-surface border border-line-subtle">
              <p className="text-micro text-fg-subtle uppercase">Ativos</p>
              <p className="num text-body font-bold text-st-positivo">{loadingCounts ? '—' : wa.active}</p>
            </div>
            <div className="p-2 rounded bg-surface border border-line-subtle">
              <p className="text-micro text-fg-subtle uppercase">Pausa do canal</p>
              <p className="num text-body font-bold text-st-atencao">{loadingCounts ? '—' : wa.pausedByChannel}</p>
            </div>
            <div className="p-2 rounded bg-surface border border-line-subtle">
              <p className="text-micro text-fg-subtle uppercase">Pausa geral</p>
              <p className="num text-body font-bold text-st-atencao">{loadingCounts ? '—' : wa.pausedByGeneral}</p>
            </div>
            <div className="p-2 rounded bg-surface border border-line-subtle" title="Pausados por um atendente, opt-out ou anti-loop. Não inclui a pausa do canal nem a pausa geral.">
              <p className="text-micro text-fg-subtle uppercase">Manual / outras</p>
              <p className="num text-body font-bold text-fg">{loadingCounts ? '—' : wa.pausedIndividually}</p>
            </div>
          </div>
          <SwitchBadge active={wa.switchActive || generalSwitchActive} loading={loadingCounts} scopeLabel="wa" />

          <div className="flex items-center gap-2 pt-1">
            <Button
              size="sm"
              onClick={() => openConfirm('whatsapp', 'pause')}
              disabled={loadingCounts || wa.switchActive}
              className="flex-1 focus-ring h-9 bg-st-negativo text-white hover:bg-st-negativo/90"
            >
              <PauseCircle size={14} />
              Pausar WhatsApp
            </Button>
            <Button
              size="sm"
              onClick={() => openConfirm('whatsapp', 'unpause')}
              disabled={loadingCounts || !(wa.switchActive || wa.pausedByChannel > 0)}
              variant="outline"
              className="flex-1 focus-ring h-9 border-line-default"
            >
              <PlayCircle size={14} />
              Reativar {wa.pausedByChannel > 0 ? `(${wa.pausedByChannel})` : ''}
            </Button>
          </div>
        </div>

        {/* Card Instagram */}
        <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className={`w-2.5 h-2.5 rounded-full ${ig.active === 0 ? 'bg-st-atencao' : 'bg-emerald-500'}`} />
              <h3 className="text-body font-semibold text-fg">Instagram</h3>
            </div>
            <span className={`text-micro font-semibold ${ig.active === 0 ? 'text-st-atencao' : 'text-st-positivo'}`}>
              {loadingCounts ? 'Verificando…' : instagramOperationalStatus}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
            <div className="p-2 rounded bg-surface border border-line-subtle">
              <p className="text-micro text-fg-subtle uppercase">Ativos</p>
              <p className="num text-body font-bold text-st-positivo">{loadingCounts ? '—' : ig.active}</p>
            </div>
            <div className="p-2 rounded bg-surface border border-line-subtle">
              <p className="text-micro text-fg-subtle uppercase">Pausa do canal</p>
              <p className="num text-body font-bold text-st-atencao">{loadingCounts ? '—' : ig.pausedByChannel}</p>
            </div>
            <div className="p-2 rounded bg-surface border border-line-subtle">
              <p className="text-micro text-fg-subtle uppercase">Pausa geral</p>
              <p className="num text-body font-bold text-st-atencao">{loadingCounts ? '—' : ig.pausedByGeneral}</p>
            </div>
            <div className="p-2 rounded bg-surface border border-line-subtle" title="Pausados por um atendente, opt-out ou anti-loop. Não inclui a pausa do canal nem a pausa geral.">
              <p className="text-micro text-fg-subtle uppercase">Manual / outras</p>
              <p className="num text-body font-bold text-fg">{loadingCounts ? '—' : ig.pausedIndividually}</p>
            </div>
          </div>
          <SwitchBadge active={ig.switchActive || generalSwitchActive} loading={loadingCounts} scopeLabel="ig" />

          <div className="flex items-center gap-2 pt-1">
            <Button
              size="sm"
              onClick={() => openConfirm('instagram', 'pause')}
              disabled={loadingCounts || ig.switchActive}
              className="flex-1 focus-ring h-9 bg-st-negativo text-white hover:bg-st-negativo/90"
            >
              <PauseCircle size={14} />
              Pausar Instagram
            </Button>
            <Button
              size="sm"
              onClick={() => openConfirm('instagram', 'unpause')}
              disabled={loadingCounts || !(ig.switchActive || ig.pausedByChannel > 0)}
              variant="outline"
              className="flex-1 focus-ring h-9 border-line-default"
            >
              <PlayCircle size={14} />
              Reativar {ig.pausedByChannel > 0 ? `(${ig.pausedByChannel})` : ''}
            </Button>
          </div>
        </div>
      </div>

      <Separator className="bg-line-subtle my-2" />

      {/* Pausa Geral (Todos os Canais) */}
      <div className="space-y-3">
        <h3 className="text-body font-semibold text-fg">Pausa Geral (Todos os canais)</h3>
        <SwitchBadge active={generalSwitchActive} loading={loadingCounts} scopeLabel="all" />
        {/* Contadores ao vivo */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle p-3">
            <p className="text-micro text-fg-subtle uppercase">Ativos (Geral)</p>
            <p className="num text-h2 text-st-positivo">{loadingCounts ? '—' : activeCount}</p>
          </div>
          <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle p-3">
            <p className="text-micro text-fg-subtle uppercase">Pausados (total)</p>
            <p className="num text-h2 text-fg">{loadingCounts ? '—' : counts?.paused ?? 0}</p>
          </div>
          <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle p-3">
            <p className="text-micro text-fg-subtle uppercase">Pausados em massa</p>
            <p className="num text-h2 text-st-atencao">{loadingCounts ? '—' : counts?.pausedByMassAction ?? 0}</p>
          </div>
          <div className="rounded-[var(--r-md)] bg-surface-inset border border-line-subtle p-3">
            <p className="text-micro text-fg-subtle uppercase" title="Pausados por atendente, por canal, opt-out ou anti-loop (tudo que não veio da pausa geral)">Manual / por canal</p>
            <p className="num text-h2 text-fg">{loadingCounts ? '—' : counts?.pausedIndividually ?? 0}</p>
          </div>
        </div>

        <div className="space-y-1.5">
          <Label>Motivo (opcional)</Label>
          <Textarea
            value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder="Ex.: manutenção programada, suspensão de campanha..."
            className="bg-surface-inset border-line-subtle max-w-[var(--w-form)]"
            rows={2}
          />
        </div>

        {feedback && <p className="text-micro text-st-positivo font-medium">{feedback}</p>}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            onClick={() => openConfirm('all', 'pause')}
            disabled={loadingCounts || generalSwitchActive}
            className="focus-ring h-11 lg:h-9 bg-st-negativo text-white hover:bg-st-negativo/90"
          >
            <PauseCircle size={15} />
            Pausar tudo (todos os canais)
          </Button>
          <Button
            onClick={() => openConfirm('all', 'unpause')}
            disabled={loadingCounts || !(generalSwitchActive || counts?.pausedByMassAction)}
            variant="outline"
            className="focus-ring h-11 lg:h-9 border-line-default"
          >
            <PlayCircle size={15} />
            Reativar tudo {counts?.pausedByMassAction ? `(${counts.pausedByMassAction})` : ''}
          </Button>
        </div>
      </div>

      <Separator className="bg-line-subtle my-2" />

      <BotPauseExemptTagsEditor />

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle size={18} className="text-st-atencao" />
              {targetTitle}
            </DialogTitle>
            <DialogDescription>
              {confirmAction === 'pause' ? (
                confirmTarget === 'all' ? (
                  <>
                    O bot de IA vai parar de responder <strong className="text-fg">{activeCount}</strong> lead(s)
                    ativo(s) em todos os canais e a chave geral fica ligada: leads novos também entram pausados.
                    Quem já está pausado por decisão individual não é afetado. O Pausar tudo vale só para o bot de IA: automações de venda, lotes, campanhas, templates aprovados e mensagens humanas continuam disponíveis; opt-out continua bloqueando o envio.
                  </>
                ) : (
                  <>
                    O bot de IA vai parar de responder <strong className="text-fg">{confirmTarget === 'whatsapp' ? wa.active : ig.active}</strong> lead(s)
                    ativo(s) no canal <strong className="text-fg">{confirmTarget === 'whatsapp' ? 'WhatsApp' : 'Instagram'}</strong>.
                    A chave do canal fica ligada: leads novos desse canal também entram pausados.
                    Os demais canais e pausas individuais não serão afetados. Lotes, campanhas, templates aprovados e mensagens humanas continuam disponíveis; opt-out continua bloqueando o envio.
                  </>
                )
              ) : confirmTarget === 'all' ? (
                <>
                  Vai reverter a pausa de <strong className="text-fg">{counts?.pausedByMassAction ?? 0}</strong>{' '}
                  lead(s) pausado(s) por esta ação geral e desliga a chave geral do bot. Pausas individuais feitas por humanos não são revertidas.{' '}
                  O Pausar tudo vale só para o bot de IA: automações de venda, lotes e campanhas não são afetados.
                </>
              ) : (
                <>
                  Vai reverter a pausa de <strong className="text-fg">{confirmTarget === 'whatsapp' ? wa.pausedByChannel : ig.pausedByChannel}</strong>{' '}
                  lead(s) pausado(s) pela ação em lote do <strong className="text-fg">{confirmTarget === 'whatsapp' ? 'WhatsApp' : 'Instagram'}</strong>.
                  Pausas individuais feitas por humanos não são revertidas.
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          {error && <p className="text-micro text-st-negativo">{error}</p>}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={submitting} className="h-9">
              Cancelar
            </Button>
            <Button
              onClick={handleConfirm}
              disabled={submitting}
              className={cn(
                'h-9 text-white',
                confirmAction === 'pause' ? 'bg-st-negativo hover:bg-st-negativo/90' : 'bg-st-positivo hover:bg-st-positivo/90'
              )}
            >
              {submitting ? <Loader2 size={14} className="animate-spin" /> : null}
              {confirmAction === 'pause' ? 'Sim, pausar' : 'Sim, reativar'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  )
}

function AparenciaSection() {
  const [mounted, setMounted] = useState(false)
  const { theme, resolvedTheme, setTheme } = useTheme()

  useEffect(() => setMounted(true), [])

  const options = [
    {
      id: 'light',
      label: 'Tema Claro',
      desc: 'Fundo branco e cinza claro com alto contraste, ideal para o dia a dia e ambientes iluminados.',
      icon: Sun,
      iconColor: 'text-amber-500 bg-amber-500/10 border-amber-500/20',
      preview: (
        <div className="w-full h-14 rounded-lg bg-white border border-neutral-200 p-2 flex flex-col justify-between shadow-xs">
          <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 rounded-full bg-neutral-300" />
            <div className="w-8 h-1.5 rounded bg-neutral-200" />
          </div>
          <div className="flex gap-1">
            <div className="w-1/3 h-4 rounded bg-neutral-100 border border-neutral-200" />
            <div className="w-2/3 h-4 rounded bg-emerald-100 border border-emerald-300" />
          </div>
        </div>
      ),
    },
    {
      id: 'dark',
      label: 'Tema Escuro',
      desc: 'Fundo escuro profundo (#08090a), reduz a fadiga visual e economiza bateria.',
      icon: Moon,
      iconColor: 'text-sky-400 bg-sky-500/10 border-sky-500/20',
      preview: (
        <div className="w-full h-14 rounded-lg bg-[#0c0e10] border border-white/10 p-2 flex flex-col justify-between shadow-xs">
          <div className="flex items-center gap-1.5">
            <div className="w-2 h-2 rounded-full bg-white/30" />
            <div className="w-8 h-1.5 rounded bg-white/20" />
          </div>
          <div className="flex gap-1">
            <div className="w-1/3 h-4 rounded bg-white/5 border border-white/10" />
            <div className="w-2/3 h-4 rounded bg-emerald-500/20 border border-emerald-500/30" />
          </div>
        </div>
      ),
    },
    {
      id: 'system',
      label: 'Sistema (Automático)',
      desc: 'Acompanha dinamicamente a preferência do seu computador ou smartphone.',
      icon: Monitor,
      iconColor: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20',
      preview: (
        <div className="w-full h-14 rounded-lg border border-line-subtle overflow-hidden flex shadow-xs">
          <div className="w-1/2 h-full bg-white p-2 flex flex-col justify-between border-r border-neutral-200">
            <div className="w-4 h-1.5 rounded bg-neutral-300" />
            <div className="w-full h-4 rounded bg-emerald-100" />
          </div>
          <div className="w-1/2 h-full bg-[#0c0e10] p-2 flex flex-col justify-between">
            <div className="w-4 h-1.5 rounded bg-white/30" />
            <div className="w-full h-4 rounded bg-emerald-500/20" />
          </div>
        </div>
      ),
    },
  ]

  const changeTheme = (newTheme: string) => {
    const root = document.documentElement
    root.style.transition = 'background-color 200ms ease, color 200ms ease'
    setTheme(newTheme)
    window.setTimeout(() => {
      root.style.transition = ''
    }, 250)
  }

  return (
    <section className="panel space-y-4 p-[var(--space-card)]">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Palette size={16} className="text-brand-ink" />
          <h2 className="text-h2 text-fg">Aparência & Tema</h2>
        </div>
        {mounted && (
          <span className="text-micro text-fg-subtle font-medium">
            Ativo no momento: <strong className="text-brand-ink capitalize">{theme === 'system' ? `Sistema (${resolvedTheme === 'dark' ? 'Escuro' : 'Claro'})` : theme === 'dark' ? 'Escuro' : 'Claro'}</strong>
          </span>
        )}
      </div>
      <Separator className="bg-line-subtle" />
      <p className="text-body text-fg-muted">
        Escolha o modo visual do sistema. A preferência é salva no seu navegador e aplicada instantaneamente em todas as telas.
      </p>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
        {options.map((opt) => {
          const active = mounted && theme === opt.id
          const Icon = opt.icon
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={active}
              onClick={() => changeTheme(opt.id)}
              className={cn(
                'focus-ring group relative w-full text-left rounded-2xl border p-4 flex flex-col justify-between space-y-3 cursor-pointer transition-all duration-200',
                active
                  ? 'border-brand-solid bg-brand-glow/10 shadow-md ring-1 ring-brand-solid/50'
                  : 'border-line-subtle bg-surface-inset hover:border-line-default hover:bg-surface-raised'
              )}
            >
              <div className="space-y-3">
                {/* Miniatura visual */}
                {opt.preview}

                {/* Cabeçalho do Card */}
                <div className="flex items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-2">
                    <div className={cn('p-1.5 rounded-lg border', opt.iconColor)}>
                      <Icon size={15} />
                    </div>
                    <span className="text-body font-bold text-fg">{opt.label}</span>
                  </div>
                  {active && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold text-on-accent bg-brand-solid px-2 py-0.5 rounded-full shadow-xs">
                      <Check size={11} strokeWidth={3} />
                      Ativo
                    </span>
                  )}
                </div>

                <p className="text-micro text-fg-subtle leading-relaxed">
                  {opt.desc}
                </p>
              </div>
            </button>
          )
        })}
      </div>
    </section>
  )
}

const metaLeadFields = ['metaLeadsEnabled', 'metaLeadsPageId', 'metaLeadsPageAccessToken'] as const
type MetaLeadSettings = Pick<SettingsData, (typeof metaLeadFields)[number]>

export default function ConfiguracoesPage() {
  const router = useRouter()
  const [form, setForm] = useState<SettingsData>(defaults)
  const [loadedMetaLeadSettings, setLoadedMetaLeadSettings] = useState<MetaLeadSettings | null>(null)
  const [loadedNotificationEmail, setLoadedNotificationEmail] = useState<string | null>(null)
  const [canManageIntegrations, setCanManageIntegrations] = useState(false)
  const [sheetsCompanyId, setSheetsCompanyId] = useState<number | null>(null)
  const [activeSettingsTab, setActiveSettingsTab] = useState<'geral' | 'saude'>('geral')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const slug = form.companySlug

  // Todo webhook exige o token da barreira na query. Para o admin a API devolve
  // o valor e a URL sai pronta para colar; para o cliente comum ela sai sem o
  // token, porque o segredo é global e valeria para o slug de qualquer empresa.
  const tokenQuery = form.webhookUrlToken ? `?token=${encodeURIComponent(form.webhookUrlToken)}` : ''
  const webhookUrl = (plataforma: string) =>
    slug ? `${origin}/api/webhooks/${plataforma}/${slug}${tokenQuery}` : null

  const hotmartWebhookUrl = webhookUrl('hotmart')
  const greennWebhookUrl = webhookUrl('greenn')
  const zoutiWebhookUrl = webhookUrl('zouti')
  const kiwifyWebhookUrl = webhookUrl('kiwify')
  const metaWebhookUrl = slug ? `${origin}/api/webhooks/whatsapp` : null
  // Instagram usa o endpoint GLOBAL (igual ao WhatsApp), nunca o por-slug: a Meta permite
  // só UMA URL de webhook por App, e é o endpoint global que resolve a empresa pelo
  // Instagram Business User ID do payload e já dispara a resposta automática da IA.
  const instagramWebhookUrl = slug ? `${origin}/api/webhooks/instagram` : null

  const loadSettings = useCallback(async () => {
    const r = await fetch('/api/settings')
    const data = await r.json()
    setCanManageIntegrations(r.ok && data.canManageIntegrations === true)
    if (r.ok && typeof data.companyId === 'number') {
      const companyId = data.companyId
      setSheetsCompanyId(initialCompanyId => initialCompanyId ?? companyId)
    }
    const metaLeadSettings = {
      metaLeadsPageId: data.metaLeadsPageId ?? '',
      metaLeadsPageAccessToken: data.metaLeadsPageAccessToken ?? '',
      metaLeadsEnabled: data.metaLeadsEnabled === true,
    }
    const notificationEmail = data.notificationEmail ?? ''
    setLoadedNotificationEmail(r.ok ? notificationEmail : null)
    setLoadedMetaLeadSettings(r.ok ? metaLeadSettings : null)
    setForm({
        companySlug: data.companySlug ?? '',
        webhookUrlToken: data.webhookUrlToken ?? null,
        hotmartEnabled: data.hotmartEnabled ?? true,
        hotmartWebhookToken: data.hotmartWebhookToken ?? '',
        hotmartClientId: data.hotmartClientId ?? '',
        hotmartClientSecret: data.hotmartClientSecret ?? '',
        greennEnabled: data.greennEnabled ?? true,
        greennWebhookToken: data.greennWebhookToken ?? '',
        greennPublicKey: data.greennPublicKey ?? '',
        greennApiKey: data.greennApiKey ?? '',
        zoutiEnabled: data.zoutiEnabled ?? true,
        zoutiWebhookToken: data.zoutiWebhookToken ?? '',
        zoutiApiKey: data.zoutiApiKey ?? '',
        kiwifyEnabled: data.kiwifyEnabled ?? true,
        kiwifyWebhookToken: data.kiwifyWebhookToken ?? '',
        whatsappProvider: data.whatsappProvider ?? 'meta',
        metaPhoneNumberId: data.metaPhoneNumberId ?? '',
        metaAccessToken: data.metaAccessToken ?? '',
        metaVerifyToken: data.metaVerifyToken ?? '',
        metaWabaId: data.metaWabaId ?? '',
        metaAppSecret: data.metaAppSecret ?? '',
        metaAdsAccessToken: data.metaAdsAccessToken ?? '',
        metaAdsAccountId: data.metaAdsAccountId ?? '',
        metaPixelId: data.metaPixelId ?? '',
        ga4Enabled: data.ga4Enabled ?? false,
        ga4MeasurementId: data.ga4MeasurementId ?? '',
        ga4ApiSecret: data.ga4ApiSecret ?? '',
        googleAdsCustomerId: data.googleAdsCustomerId ?? '',
        googleAdsConversionActionId: data.googleAdsConversionActionId ?? '',
        uazapiBaseUrl: data.uazapiBaseUrl ?? '',
        uazapiInstanceToken: data.uazapiInstanceToken ?? '',
        notificationPhone: data.notificationPhone ?? '',
        notificationEmail,
        brevoApiKey: data.brevoApiKey ?? '',
        brevoSenderEmail: data.brevoSenderEmail ?? '',
        brevoSenderName: data.brevoSenderName ?? '',
        instagramUsername: data.instagramUsername ?? '',
        instagramAccountId: data.instagramAccountId ?? '',
        instagramAccessToken: data.instagramAccessToken ?? '',
        instagramVerifyToken: data.instagramVerifyToken ?? '',
        facebookPageId: data.facebookPageId ?? data.instagramPageId ?? '',
        ...metaLeadSettings,
        instagramAppSecret: data.instagramAppSecret ?? '',
        instagramInboxPlacement: data.instagramInboxPlacement === 'exclusive' ? 'exclusive' : 'general',
        homeLayout: homeLayoutFromRow(data.homeLayout),
        experience: experienceFromRow(data.experience),
        sidebarConfig: data.sidebarConfig ?? null,
      })
  }, [])

  useEffect(() => {
    loadSettings()
  }, [loadSettings])

  type CheckoutProvider = 'hotmart' | 'greenn' | 'kiwify' | 'zouti'
  type CheckoutEnabledField = 'hotmartEnabled' | 'greennEnabled' | 'kiwifyEnabled' | 'zoutiEnabled'
  const enabledFieldByProvider: Record<CheckoutProvider, CheckoutEnabledField> = {
    hotmart: 'hotmartEnabled',
    greenn: 'greennEnabled',
    kiwify: 'kiwifyEnabled',
    zouti: 'zoutiEnabled',
  }
  const [toggleBusy, setToggleBusy] = useState<Record<CheckoutProvider, boolean>>({
    hotmart: false,
    greenn: false,
    kiwify: false,
    zouti: false,
  })
  const [toggleError, setToggleError] = useState<Record<CheckoutProvider, string | null>>({
    hotmart: null,
    greenn: null,
    kiwify: null,
    zouti: null,
  })
  const anyToggleBusy = Object.values(toggleBusy).some(Boolean)

  // Salva o toggle IMEDIATAMENTE (não espera o botão "Salvar" geral do
  // formulário, que só grava no submit manual) e, depois de confirmado pelo
  // servidor, REFAZ o fetch de /api/settings em vez de confiar só no estado
  // local otimista — pra tela nunca mostrar "desligado" quando o banco
  // ainda está "ligado" (ou vice-versa) por causa de uma falha de rede que
  // o optimistic update escondeu.
  async function handleProviderToggle(provider: CheckoutProvider, next: boolean) {
    const field = enabledFieldByProvider[provider]
    setToggleError(errors => ({ ...errors, [provider]: null }))
    setToggleBusy(busy => ({ ...busy, [provider]: true }))
    setForm(f => ({ ...f, [field]: next }))
    try {
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [field]: next }),
      })
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}))
        setToggleError(errors => ({ ...errors, [provider]: errData.error || 'Falha ao salvar. Recarregando estado real.' }))
      }
    } catch {
      setToggleError(errors => ({ ...errors, [provider]: 'Erro de conexão ao salvar. Recarregando estado real.' }))
    } finally {
      // Sempre reconfere no servidor, com sucesso ou erro: o valor exibido
      // depois desta linha é o que o banco tem de verdade, nunca o palpite
      // otimista de cima.
      await loadSettings()
      router.refresh()
      setToggleBusy(busy => ({ ...busy, [provider]: false }))
    }
  }

  function set<K extends keyof SettingsData>(key: K, value: SettingsData[K]) {
    setForm(f => ({ ...f, [key]: value }))
  }

  const [saveError, setSaveError] = useState<string | null>(null)

  async function handleSave() {
    setSaving(true)
    setSaveError(null)
    try {
      const settingsToSave: Partial<SettingsData> = { ...form }
      if (!canManageIntegrations || loadedNotificationEmail === null || form.notificationEmail === loadedNotificationEmail) {
        delete settingsToSave.notificationEmail
      }
      for (const key of metaLeadFields) {
        if (!canManageIntegrations || !loadedMetaLeadSettings || form[key] === loadedMetaLeadSettings[key]) {
          delete settingsToSave[key]
        }
      }
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settingsToSave),
      })
      if (res.ok) {
        await loadSettings()
        router.refresh()
        setSaved(true)
        setTimeout(() => setSaved(false), 2500)
      } else {
        const errData = await res.json().catch(() => ({}))
        setSaveError(errData.error || 'Falha ao salvar as configurações.')
      }
    } catch {
      setSaveError('Erro de conexão ao salvar as configurações.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="max-w-[880px] flex flex-col gap-[var(--space-section)]">
      <PageHeader
        icon={<Settings size={22} />}
        title="Configurações"
        description="Aparência do sistema, credenciais das plataformas de pagamento, do WhatsApp e da sua equipe."
      />

      <div role="tablist" aria-label="Seções de configurações" className="inline-flex w-fit items-center gap-1 rounded-[var(--r-md)] border border-line-subtle bg-surface-inset p-1">
        <button
          type="button"
          role="tab"
          aria-selected={activeSettingsTab === 'geral'}
          onClick={() => setActiveSettingsTab('geral')}
          className={cn('focus-ring rounded-[var(--r-md)] px-3 py-2 text-micro font-semibold transition-colors', activeSettingsTab === 'geral' ? 'bg-surface-panel text-fg shadow-sm' : 'text-fg-subtle hover:text-fg')}
        >
          Geral
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSettingsTab === 'saude'}
          onClick={() => setActiveSettingsTab('saude')}
          className={cn('focus-ring flex items-center gap-1.5 rounded-[var(--r-md)] px-3 py-2 text-micro font-semibold transition-colors', activeSettingsTab === 'saude' ? 'bg-surface-panel text-fg shadow-sm' : 'text-fg-subtle hover:text-fg')}
        >
          <Activity size={14} /> Saúde / Funcionalidades
        </button>
      </div>

      {activeSettingsTab === 'saude' ? <HealthFeaturesSection /> : <>

      {/* Aparência & Tema */}
      <AparenciaSection />

      {/* Tela inicial (Início) desta empresa: escolha manual */}
      <HomeLayoutSection value={form.homeLayout} onChange={next => set('homeLayout', next)} />

      {/* Modo CRM: visão simplificada, estilo o CRM antigo. Esconde menus inteiros, então é campo administrativo. */}
      {canManageIntegrations && <ExperienceSection value={form.experience} onChange={next => set('experience', next)} />}

      {/* Pausar Tudo */}
      {slug && <PausarTudoSection slug={slug} />}

      {/* Equipe */}
      <EquipeSection />

      {/* Agente: nome do bot, agenda e follow-up (consolidados na aba Agente) */}
      <Link href="/agente" className="focus-ring block">
        <section className="panel p-[var(--space-card)] flex items-center justify-between gap-3 hover:bg-surface-raised transition-colors cursor-pointer">
          <div className="flex items-center gap-3">
            <div
              className="w-9 h-9 rounded-full flex items-center justify-center shrink-0"
              style={{
                background: 'color-mix(in oklch, var(--brand-solid) 12%, transparent)',
                border: '1px solid color-mix(in oklch, var(--brand-solid) 22%, transparent)',
              }}
            >
              <CalendarClock size={16} className="text-brand-ink" />
            </div>
            <div>
              <h2 className="text-h2 text-fg">Agente</h2>
              <p className="text-body text-fg-muted mt-0.5">
                Nome do bot, horário de atendimento, bloqueios de agenda e status do follow-up.
              </p>
            </div>
          </div>
          <ChevronRight size={18} className="text-fg-subtle shrink-0" />
        </section>
      </Link>

      {/* Personalização dos Menus da Barra Lateral (Simplificação por Cliente) */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-h2 text-fg flex items-center gap-2">
              <Columns3 size={18} className="text-brand-ink" />
              Menus da Barra Lateral (Sidebar)
            </h2>
            <p className="text-body text-fg-muted mt-0.5">
              Escolha exatamente quais menus e ferramentas ficam visíveis para esta empresa. Ideal para simplificar o acesso de clientes que não precisam de recursos técnicos.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setForm(f => ({
                  ...f,
                  sidebarConfig: {
                    showVisaoGeral: true,
                    showConversas: true,
                    showPipeline: true,
                    showLeads: true,
                    showAutomacoesVenda: false,
                    showAnalise: false,
                    showApiOficial: false,
                    showHotmart: true,
                    showKiwify: false,
                    showGreenn: false,
                    showZouti: false,
                    showInstagram: false,
                    showMineracao: false,
                    showConfiguracoes: true,
                    showWebhooksLog: false,
                    showBiblioteca: false,
                    showAgente: true,
                  },
                }))
              }}
              className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-surface-inset border border-line-subtle text-fg-subtle hover:text-fg hover:bg-surface-raised transition-colors cursor-pointer"
            >
              ✨ Perfil Simplificado
            </button>
            <button
              type="button"
              onClick={() => {
                setForm(f => ({
                  ...f,
                  sidebarConfig: {
                    showVisaoGeral: true,
                    showConversas: true,
                    showPipeline: true,
                    showLeads: true,
                    showAutomacoesVenda: f.sidebarConfig?.showAutomacoesVenda === true,
                    showAnalise: true,
                    showApiOficial: true,
                    showHotmart: true,
                    showKiwify: true,
                    showGreenn: true,
                    showZouti: true,
                    showInstagram: true,
                    showMineracao: true,
                    showConfiguracoes: true,
                    showWebhooksLog: true,
                    showBiblioteca: true,
                    showAgente: true,
                  },
                }))
              }}
              className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-surface-inset border border-line-subtle text-fg-subtle hover:text-fg hover:bg-surface-raised transition-colors cursor-pointer"
            >
              🌟 Perfil Completo
            </button>
          </div>
        </div>

        <Separator className="bg-line-subtle" />

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Coluna 1: Atendimento & Análise */}
          <div className="space-y-4">
            <div className="rounded-xl bg-surface-inset border border-line-subtle p-3.5 space-y-3">
              <span className="text-label uppercase text-fg-subtle font-bold tracking-wider text-[10px]">
                1. Módulos de Atendimento
              </span>
              <div className="space-y-2">
                {[
                  { key: 'showVisaoGeral', label: 'Início' },
                  { key: 'showConversas', label: 'Conversas (Inbox / WhatsApp Direct)' },
                  { key: 'showPipeline', label: 'CRM (Kanban de Vendas)' },
                  { key: 'showLeads', label: 'Leads Recentes (Tabela & Filtros)' },
                ].map(({ key, label }) => {
                  const cfg = form.sidebarConfig ?? {}
                  const checked = (cfg as any)[key] !== false
                  return (
                    <label key={key} className="flex items-center justify-between p-2 rounded-lg bg-surface-base/60 border border-line-subtle/50 hover:border-line-subtle cursor-pointer transition-colors">
                      <span className="text-body text-fg text-xs font-medium">{label}</span>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={e => {
                          const nextVal = e.target.checked
                          setForm(f => ({
                            ...f,
                            sidebarConfig: { ...(f.sidebarConfig ?? {}), [key]: nextVal },
                          }))
                        }}
                        className="h-4 w-4 rounded border-line-default text-brand-solid focus:ring-brand-solid"
                      />
                    </label>
                  )
                })}
              </div>
            </div>

            <div className="rounded-xl bg-surface-inset border border-line-subtle p-3.5 space-y-3">
              <span className="text-label uppercase text-fg-subtle font-bold tracking-wider text-[10px]">
                2. Métricas & Gestão Comercial
              </span>
              <div className="space-y-2">
                {[
                  { key: 'showAnalise', label: 'Seção de Análise (Analytics, Canais, Origens, SLA)' },
                  { key: 'showApiOficial', label: 'Meta API Oficial (Modelos, Campanhas, Follow-up)' },
                  { key: 'showAutomacoesVenda', label: 'Automações de venda (mensagens por evento de compra)' },
                ].map(({ key, label }) => {
                  const cfg = form.sidebarConfig ?? {}
                  const checked = (cfg as any)[key] === true
                  return (
                    <label key={key} className="flex items-center justify-between p-2 rounded-lg bg-surface-base/60 border border-line-subtle/50 hover:border-line-subtle cursor-pointer transition-colors">
                      <span className="text-body text-fg text-xs font-medium">{label}</span>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={e => {
                          const nextVal = e.target.checked
                          setForm(f => ({
                            ...f,
                            sidebarConfig: { ...(f.sidebarConfig ?? {}), [key]: nextVal },
                          }))
                        }}
                        className="h-4 w-4 rounded border-line-default text-brand-solid focus:ring-brand-solid"
                      />
                    </label>
                  )
                })}
              </div>
            </div>
          </div>

          {/* Coluna 2: Plataformas & Sistema */}
          <div className="space-y-4">
            <div className="rounded-xl bg-surface-inset border border-line-subtle p-3.5 space-y-3">
              <span className="text-label uppercase text-fg-subtle font-bold tracking-wider text-[10px]">
                3. Plataformas & Canais de Venda
              </span>
              <div className="space-y-2">
                {[
                  { key: 'showHotmart', label: 'Hotmart (Carrinho, Boleto, Pix, Cartão)' },
                  { key: 'showKiwify', label: 'Kiwify (Checkouts e Recuperação)' },
                  { key: 'showGreenn', label: 'Greenn (Eventos e Vendas)' },
                  { key: 'showZouti', label: 'Zouti (Checkouts e Pedidos)' },
                  { key: 'showInstagram', label: 'Instagram Direct' },
                  { key: 'showMineracao', label: 'Mineração & Prospecção B2B' },
                ].map(({ key, label }) => {
                  const cfg = form.sidebarConfig ?? {}
                  const checked = (cfg as any)[key] === true || (cfg as any)[key] === undefined
                  return (
                    <label key={key} className="flex items-center justify-between p-2 rounded-lg bg-surface-base/60 border border-line-subtle/50 hover:border-line-subtle cursor-pointer transition-colors">
                      <span className="text-body text-fg text-xs font-medium">{label}</span>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={e => {
                          const nextVal = e.target.checked
                          setForm(f => ({
                            ...f,
                            sidebarConfig: { ...(f.sidebarConfig ?? {}), [key]: nextVal },
                          }))
                        }}
                        className="h-4 w-4 rounded border-line-default text-brand-solid focus:ring-brand-solid"
                      />
                    </label>
                  )
                })}
              </div>
            </div>

            <div className="rounded-xl bg-surface-inset border border-line-subtle p-3.5 space-y-3">
              <span className="text-label uppercase text-fg-subtle font-bold tracking-wider text-[10px]">
                4. Ferramentas & Sistema
              </span>
              <div className="space-y-2">
                {[
                  { key: 'showAgente', label: 'Agente (cérebro do bot)' },
                  { key: 'showConfiguracoes', label: 'Configurações' },
                  { key: 'showApiDocs', label: 'Documentação da API do SAC' },
                  { key: 'showBiblioteca', label: 'Biblioteca de Modelos & Prompts' },
                  { key: 'showWebhooksLog', label: 'Webhooks Log (Técnico)' },
                ].map(({ key, label }) => {
                  const cfg = form.sidebarConfig ?? {}
                  const checked = (cfg as any)[key] !== false
                  return (
                    <label key={key} className="flex items-center justify-between p-2 rounded-lg bg-surface-base/60 border border-line-subtle/50 hover:border-line-subtle cursor-pointer transition-colors">
                      <span className="text-body text-fg text-xs font-medium">{label}</span>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={e => {
                          const nextVal = e.target.checked
                          setForm(f => ({
                            ...f,
                            sidebarConfig: { ...(f.sidebarConfig ?? {}), [key]: nextVal },
                          }))
                        }}
                        className="h-4 w-4 rounded border-line-default text-brand-solid focus:ring-brand-solid"
                      />
                    </label>
                  )
                })}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Hotmart */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-h2 text-fg">Hotmart</h2>
          <div className="flex items-center gap-3 bg-surface-inset px-3 py-1.5 rounded-[var(--r-md)] border border-line-subtle shrink-0">
            <span className="text-micro font-medium text-fg">
              {form.hotmartEnabled ? 'Integração Ativa' : 'Integração Desabilitada'}
            </span>
            <Switch
              checked={form.hotmartEnabled}
              onCheckedChange={next => handleProviderToggle('hotmart', next)}
              disabled={anyToggleBusy}
            />
          </div>
        </div>
        <Separator className="bg-line-subtle" />
        {toggleError.hotmart && (
          <p className="text-micro text-st-negativo">{toggleError.hotmart}</p>
        )}
        <p className="text-body text-fg-muted">
          Configure em: Produto, Configurações, Notificações, Webhook v2.0.0.
        </p>
        {!form.hotmartEnabled && (
          <p className="text-micro text-st-atencao max-w-[var(--w-form)]">
            Com a integração desabilitada, qualquer webhook que a Hotmart mandar pra sua URL é recusado (mesmo com token preenchido). Isso não impede a Hotmart de continuar chamando essa URL do lado dela; só bloqueia o processamento aqui.
          </p>
        )}
        <WebhookUrlBox url={hotmartWebhookUrl} label="URL do Webhook" />
        <div className="space-y-1.5">
          <Label>Token de Segurança (Hottok)</Label>
          <SecretInput value={form.hotmartWebhookToken} onChange={v => set('hotmartWebhookToken', v)} placeholder="Opcional: valida o token enviado pela Hotmart" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Se preenchido, rejeita requisições com token diferente.</p>
        </div>
        <div className="space-y-1.5">
          <Label>Client ID</Label>
          <Input value={form.hotmartClientId} onChange={e => set('hotmartClientId', e.target.value)} className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
        </div>
        <div className="space-y-1.5">
          <Label>Client Secret</Label>
          <SecretInput value={form.hotmartClientSecret} onChange={v => set('hotmartClientSecret', v)} />
        </div>
      </section>

      {/* Greenn */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-h2 text-fg">Greenn</h2>
          <div className="flex items-center gap-3 bg-surface-inset px-3 py-1.5 rounded-[var(--r-md)] border border-line-subtle shrink-0">
            <span className="text-micro font-medium text-fg">
              {form.greennEnabled ? 'Integração Ativa' : 'Integração Desabilitada'}
            </span>
            <Switch
              checked={form.greennEnabled}
              onCheckedChange={next => handleProviderToggle('greenn', next)}
              disabled={anyToggleBusy}
            />
          </div>
        </div>
        <Separator className="bg-line-subtle" />
        {toggleError.greenn && (
          <p className="text-micro text-st-negativo">{toggleError.greenn}</p>
        )}
        <p className="text-body text-fg-muted">
          No painel Greenn: Sistema, Controle de Acesso, Integração e Tokens. Cole a URL abaixo no campo Webhook da Greenn e copie o Webhook Token para o campo abaixo.
        </p>
        {!form.greennEnabled && (
          <p className="text-micro text-st-atencao max-w-[var(--w-form)]">
            Com a integração desabilitada, qualquer webhook que a Greenn mandar pra sua URL é recusado (mesmo com token preenchido). Isso não impede a Greenn de continuar chamando essa URL do lado dela; só bloqueia o processamento aqui.
          </p>
        )}
        <WebhookUrlBox url={greennWebhookUrl} label="URL do Webhook (colar na Greenn)" />
        <div className="space-y-1.5">
          <Label>Webhook Token</Label>
          <SecretInput value={form.greennWebhookToken} onChange={v => set('greennWebhookToken', v)} placeholder="Token gerado pela Greenn em Integração e Tokens" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Copie o Webhook Token da Greenn e cole aqui para validar as requisições.</p>
        </div>
        <div className="space-y-1.5">
          <Label>Public Key</Label>
          <Input value={form.greennPublicKey} onChange={e => set('greennPublicKey', e.target.value)} placeholder="Chave pública da Greenn" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Chave pública disponível em Chaves de Acesso no painel Greenn.</p>
        </div>
        <div className="space-y-1.5">
          <Label>API Key</Label>
          <SecretInput value={form.greennApiKey} onChange={v => set('greennApiKey', v)} placeholder="Chave de API da Greenn" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">API Key disponível em Chaves de Acesso no painel Greenn.</p>
        </div>
      </section>

      {/* Zouti */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-h2 text-fg">Zouti</h2>
          <div className="flex items-center gap-3 bg-surface-inset px-3 py-1.5 rounded-[var(--r-md)] border border-line-subtle shrink-0">
            <span className="text-micro font-medium text-fg">
              {form.zoutiEnabled ? 'Integração Ativa' : 'Integração Desabilitada'}
            </span>
            <Switch
              checked={form.zoutiEnabled}
              onCheckedChange={next => handleProviderToggle('zouti', next)}
              disabled={anyToggleBusy}
            />
          </div>
        </div>
        <Separator className="bg-line-subtle" />
        {toggleError.zouti && (
          <p className="text-micro text-st-negativo">{toggleError.zouti}</p>
        )}
        <p className="text-body text-fg-muted">
          No painel Zouti: Integrações, Webhooks, Criar Webhook. Cole a URL abaixo no campo URL do site e selecione os eventos (pedido pago, aguardando pagamento, cartão recusado, carrinho abandonado).
        </p>
        {!form.zoutiEnabled && (
          <p className="text-micro text-st-atencao max-w-[var(--w-form)]">
            Com a integração desabilitada, qualquer webhook que a Zouti mandar pra sua URL é recusado (mesmo com token preenchido). Isso não impede a Zouti de continuar chamando essa URL do lado dela; só bloqueia o processamento aqui.
          </p>
        )}
        <WebhookUrlBox url={zoutiWebhookUrl} label="URL do Webhook (colar na Zouti)" />
        <div className="space-y-1.5">
          <Label>Signing Secret</Label>
          <SecretInput value={form.zoutiWebhookToken} onChange={v => set('zoutiWebhookToken', v)} placeholder="Secret gerado pela Zouti ao criar o webhook" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Cole o secret que a Zouti gerou. O sistema valida a assinatura HMAC-SHA256 (header x-zouti-signature) de cada requisição e rejeita as expiradas. Deixe vazio para aceitar sem validar.</p>
        </div>
        <div className="space-y-1.5">
          <Label>API Key</Label>
          <SecretInput value={form.zoutiApiKey} onChange={v => set('zoutiApiKey', v)} placeholder="Chave de API da Zouti (opcional)" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Usada para consultas futuras à API da Zouti. Opcional.</p>
        </div>
      </section>

      {/* Kiwify */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-h2 text-fg">Kiwify</h2>
          <div className="flex items-center gap-3 bg-surface-inset px-3 py-1.5 rounded-[var(--r-md)] border border-line-subtle shrink-0">
            <span className="text-micro font-medium text-fg">
              {form.kiwifyEnabled ? 'Integração Ativa' : 'Integração Desabilitada'}
            </span>
            <Switch
              checked={form.kiwifyEnabled}
              onCheckedChange={next => handleProviderToggle('kiwify', next)}
              disabled={anyToggleBusy}
            />
          </div>
        </div>
        <Separator className="bg-line-subtle" />
        {toggleError.kiwify && (
          <p className="text-micro text-st-negativo">{toggleError.kiwify}</p>
        )}
        <p className="text-body text-fg-muted">
          No painel Kiwify: Apps, Webhooks, Criar Webhook. Em Produtos selecione{' '}
          <strong className="font-semibold text-fg">Todos os produtos</strong>{' '}
          (a Kiwify aceita um produto só por webhook, se escolher um, os demais ficam mudos). Marque os eventos Boleto gerado, Pix gerado, Carrinho abandonado, Compra recusada e{' '}
          <strong className="font-semibold text-fg">Compra aprovada</strong>. Compra aprovada é obrigatório: é ele que faz o sistema parar de cobrar quem já pagou.
        </p>
        {!form.kiwifyEnabled && (
          <p className="text-micro text-st-atencao max-w-[var(--w-form)]">
            Com a integração desabilitada, qualquer webhook que a Kiwify mandar pra sua URL é recusado (mesmo com token preenchido). Isso não impede a Kiwify de continuar chamando essa URL do lado dela; só bloqueia o processamento aqui.
          </p>
        )}
        <WebhookUrlBox url={kiwifyWebhookUrl} label="URL do Webhook (colar na Kiwify)" />
        <div className="space-y-1.5">
          <Label>Token do Webhook</Label>
          <SecretInput value={form.kiwifyWebhookToken} onChange={v => set('kiwifyWebhookToken', v)} placeholder="Token gerado pela Kiwify ao criar o webhook" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Cole o token que a Kiwify gerou ao criar o webhook. O sistema valida a assinatura HMAC-SHA1 do corpo de cada requisição. Deixe vazio para aceitar sem validar.</p>
        </div>
      </section>

      {/* WhatsApp */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <h2 className="text-h2 text-fg">WhatsApp</h2>
        <Separator className="bg-line-subtle" />
        <div className="space-y-1.5">
          <Label>Provedor</Label>
          <Select value={form.whatsappProvider} onValueChange={v => v && set('whatsappProvider', v)} items={PROVIDER_OPTIONS}>
            <SelectTrigger className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-surface-overlay border-line-subtle">
              {Object.entries(PROVIDER_OPTIONS).map(([value, label]) => (
                <SelectItem key={value} value={value}>{label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </section>

      {form.whatsappProvider === 'meta' && (
        <section className="panel space-y-4 p-[var(--space-card)]">
          <h2 className="text-h2 text-fg">Meta Cloud API</h2>
          <Separator className="bg-line-subtle" />
          <Tabs defaultValue="configurar" className="w-full">
            <TabsList className="w-full justify-start overflow-x-auto bg-surface-inset">
              <TabsTrigger value="configurar">Configurar Webhook</TabsTrigger>
            </TabsList>

            <TabsContent value="configurar" className="mt-5 space-y-4">
              <WebhookUrlBox url={metaWebhookUrl} label="URL do Webhook (configurar na Meta)" />
              <div className="space-y-1.5">
                <Label>Phone Number ID</Label>
                <Input value={form.metaPhoneNumberId} onChange={e => set('metaPhoneNumberId', e.target.value)} placeholder="123456789012345" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
                <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Meta Business, WhatsApp, Configuração, Phone Number ID</p>
              </div>
              <div className="space-y-1.5">
                <Label>Access Token</Label>
                <SecretInput value={form.metaAccessToken} onChange={v => set('metaAccessToken', v)} placeholder="EAAxxxxxxx..." />
                <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Token permanente do System User com permissão whatsapp_business_messaging</p>
              </div>
              <div className="space-y-1.5">
                <Label>Verify Token (Webhook)</Label>
                <Input value={form.metaVerifyToken} onChange={e => set('metaVerifyToken', e.target.value)} placeholder="meu_token_secreto" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
                <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Qualquer texto que você escolher. Use o mesmo ao configurar o webhook na Meta.</p>
              </div>
              <div className="space-y-1.5">
                <Label>WABA ID (para templates)</Label>
                <Input value={form.metaWabaId} onChange={e => set('metaWabaId', e.target.value)} placeholder="123456789012345" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
                <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">WhatsApp Business Account ID. Necessário para listar e enviar templates aprovados.</p>
              </div>
            </TabsContent>

          </Tabs>
        </section>
      )}

      {/* Meta / Segurança de Webhook (App Secret, validação HMAC) */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <h2 className="text-h2 text-fg">Meta / Segurança de Webhook</h2>
        <Separator className="bg-line-subtle" />
        <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
          Usado para validar a assinatura (HMAC) dos webhooks de WhatsApp e Instagram que a Meta envia. Deixe vazio para usar o App Secret compartilhado padrão. Preencha só se esta empresa tiver o PRÓPRIO app criado no Meta for Developers.
        </p>
        <div className="space-y-1.5">
          <Label>App Secret (opcional, app próprio na Meta)</Label>
          <SecretInput value={form.metaAppSecret} onChange={v => set('metaAppSecret', v)} placeholder="Deixe vazio para usar o App Secret compartilhado" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Encontrado em Meta for Developers, no seu App, em Configurações do App &gt; Básico &gt; Chave Secreta do Aplicativo.
          </p>
        </div>
      </section>

      {/* Meta Ads (Conversions API) */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center gap-2">
          <h2 className="text-h2 text-fg">Meta Ads (Conversions API)</h2>
          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-400 border border-blue-500/20">
            Eventos de Conversão
          </span>
        </div>
        <Separator className="bg-line-subtle" />
        <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
          Usado para mandar eventos de conversão real (compra aprovada) pro Meta Ads, melhorando a otimização dos seus anúncios. Preencha o Pixel ID e o Access Token abaixo para ativar.
        </p>
        <div className="space-y-1.5">
          <Label>Pixel ID</Label>
          <Input value={form.metaPixelId} onChange={e => set('metaPixelId', e.target.value)} placeholder="1234567890123456" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Encontrado no Gerenciador de Eventos do Meta Ads (Events Manager), na aba Fontes de Dados.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label>Access Token do Meta Ads</Label>
          <SecretInput value={form.metaAdsAccessToken} onChange={v => set('metaAdsAccessToken', v)} placeholder="EAAxxxxxxx..." />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Token do System User com permissão ads_management, gerado em Meta Business, Configurações do Negócio, Usuários do Sistema.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label>ID da Conta de Anúncios</Label>
          <Input value={form.metaAdsAccountId} onChange={e => set('metaAdsAccountId', e.target.value)} placeholder="act_1234567890123" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Formato act_XXXXXXXXXXXX, visível na URL do Gerenciador de Anúncios.
          </p>
        </div>
      </section>

      {/* Google Analytics 4 (Measurement Protocol) */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center gap-2">
          <h2 className="text-h2 text-fg">Google Analytics 4</h2>
          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-orange-500/10 text-orange-400 border border-orange-500/20">
            Measurement Protocol
          </span>
        </div>
        <Separator className="bg-line-subtle" />
        <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
          Envia reservas confirmadas do SAC para o GA4 como <strong>generate_lead</strong>. As compras permanecem nos gateways de pagamento e não são reenviadas pelo SAC. Depois de o evento aparecer no GA4, marque-o como evento principal e importe-o no Google Ads. O Google Ads começa a contar somente a partir da importação, sem backfill; a conversão importada nasce como Secundária e precisa ser marcada como Primária para entrar nos lances.
        </p>
        <div className="flex items-center gap-3">
          <Switch checked={form.ga4Enabled} onCheckedChange={v => set('ga4Enabled', v)} />
          <Label>Ativar envio de eventos para esta empresa</Label>
        </div>
        <div className="space-y-1.5">
          <Label>Measurement ID</Label>
          <Input value={form.ga4MeasurementId} onChange={e => set('ga4MeasurementId', e.target.value)} placeholder="G-XXXXXXXXXX" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">No GA4: Administrador &gt; Fluxos de dados &gt; fluxo Web &gt; Measurement ID.</p>
        </div>
        <div className="space-y-1.5">
          <Label>API Secret</Label>
          <SecretInput value={form.ga4ApiSecret} onChange={v => set('ga4ApiSecret', v)} placeholder="Secret do fluxo Web no GA4" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">No GA4: Administrador &gt; Fluxos de dados &gt; fluxo Web &gt; Measurement Protocol API secrets. O valor fica mascarado depois de salvo.</p>
        </div>
      </section>

      {/* Google Ads (identificadores preservados do CRM antigo) */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center gap-2">
          <h2 className="text-h2 text-fg">Google Ads</h2>
          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-green-500/10 text-green-400 border border-green-500/20">
            Identificação
          </span>
        </div>
        <Separator className="bg-line-subtle" />
        <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
          Guarda a conta e a ação de conversão do Google Ads copiadas do CRM antigo. O SAC ainda não envia conversões por estes campos; nenhum anúncio é ativado.
        </p>
        <div className="space-y-1.5">
          <Label>Customer ID da conta</Label>
          <Input value={form.googleAdsCustomerId} onChange={e => set('googleAdsCustomerId', e.target.value)} placeholder="1234567890" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">ID numérico da conta do Google Ads, com ou sem hífens.</p>
        </div>
        <div className="space-y-1.5">
          <Label>ID da ação de conversão</Label>
          <Input value={form.googleAdsConversionActionId} onChange={e => set('googleAdsConversionActionId', e.target.value)} placeholder="123456789" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">ID da ação que recebe a conversão de contrato fechado.</p>
        </div>
      </section>

      {/* Planilhas Google (Meta Lead Ads) */}
      {canManageIntegrations && sheetsCompanyId !== null && <GoogleSheetsSection companyId={sheetsCompanyId} />}
      {canManageIntegrations && <LeadIntakeSection />}

      {form.whatsappProvider === 'uazapi' && (
        <section className="panel space-y-4 p-[var(--space-card)]">
          <h2 className="text-h2 text-fg">UazAPI</h2>
          <Separator className="bg-line-subtle" />
          <div className="space-y-1.5">
            <Label>URL da Instância</Label>
            <Input value={form.uazapiBaseUrl} onChange={e => set('uazapiBaseUrl', e.target.value)} placeholder="https://focus.uazapi.com" className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]" />
            <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">URL base do seu servidor UazAPI</p>
          </div>
          <div className="space-y-1.5">
            <Label>Instance Token</Label>
            <SecretInput value={form.uazapiInstanceToken} onChange={v => set('uazapiInstanceToken', v)} placeholder="seu_token_aqui" />
            <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">Token de autenticação da instância no painel UazAPI</p>
          </div>
        </section>
      )}

      {/* Notificações internas */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <h2 className="text-h2 text-fg">Notificações internas</h2>
        <Separator className="bg-line-subtle" />
        <div className="space-y-1.5">
          <Label>Telefone para notificações</Label>
          <Input
            value={form.notificationPhone}
            onChange={e => set('notificationPhone', e.target.value)}
            placeholder="5511999999999"
            className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]"
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Quando chegar uma nova venda ou lead, o sistema envia uma mensagem WhatsApp para este número com o resumo do evento. Formato: DDI + DDD + número (ex: 5511999998888).
          </p>
        </div>
      </section>

      {/* Brevo (E-mail Transacional & Automação) */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center gap-2">
          <h2 className="text-h2 text-fg">Brevo (E-mail Transacional)</h2>
          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
            E-mail API
          </span>
        </div>
        <Separator className="bg-line-subtle" />
        <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
          Utilizado para envio de notificações por e-mail, entrega de boletos/Pix por e-mail e sequências de e-mail marketing transacional da sua empresa.
        </p>
        <div className="space-y-1.5">
          <Label htmlFor="notification-email">E-mail de aviso de lead novo</Label>
          <Input
            id="notification-email"
            value={form.notificationEmail}
            onChange={e => set('notificationEmail', e.target.value)}
            placeholder="voce@exemplo.com"
            disabled={!canManageIntegrations}
            aria-describedby="notification-email-help"
            className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]"
          />
          <p id="notification-email-help" className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Pode colocar vários emails separados por vírgula. Em branco, os avisos vão automaticamente para o dono ou administrador da empresa.
            Limite de 5 endereços.
            A primeira sincronização da planilha e as cargas históricas não disparam email.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label>Chave de API da Brevo (API Key v3)</Label>
          <SecretInput
            value={form.brevoApiKey}
            onChange={v => set('brevoApiKey', v)}
            placeholder="xkeysib-..."
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Obtenha no painel da Brevo em: Configurações &gt; Chaves de API &gt; Gerar nova chave.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label>E-mail do Remetente (Verificado na Brevo)</Label>
          <Input
            value={form.brevoSenderEmail}
            onChange={e => set('brevoSenderEmail', e.target.value)}
            placeholder="contato@suaempresa.com.br"
            className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]"
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            O endereço de e-mail precisa estar com domínio autenticado (SPF/DKIM) na Brevo.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label>Nome do Remetente</Label>
          <Input
            value={form.brevoSenderName}
            onChange={e => set('brevoSenderName', e.target.value)}
            placeholder="SAC Casal do Tráfego - Suporte"
            className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]"
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Nome que aparecerá para o destinatário na caixa de entrada.
          </p>
        </div>
      </section>

      {/* Instagram Direct (Meta Graph API) */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center gap-2">
          <h2 className="text-h2 text-fg">Instagram Direct & Mensagens</h2>
          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-pink-500/10 text-pink-400 border border-pink-500/20">
            Meta Graph API
          </span>
        </div>
        <Separator className="bg-line-subtle" />
        <div className="text-micro text-fg-muted space-y-1.5 max-w-[var(--w-form)]">
          <p>
            Permite receber DMs do Instagram, responder leads de prospecção/mineração e automatizar o atendimento direto na sua conta do Instagram.
          </p>
          <div className="p-3 rounded-[var(--r-md)] bg-surface-inset border border-line-subtle space-y-1 text-fg-subtle">
            <p className="font-semibold text-fg">📋 Como conectar seu Instagram:</p>
            <ol className="list-decimal list-inside space-y-0.5">
              <li>Converta sua conta do Instagram para <strong>Comercial / Profissional</strong>.</li>
              <li>Use o Instagram Business User ID, o token próprio do Instagram e o webhook do produto Instagram.</li>
              <li>Copie a <strong>URL do Webhook do Instagram</strong> abaixo e cadastre em seu App no Meta for Developers (produto <em>Instagram</em>, campo <em>messages</em>).</li>
              <li>Preencha seu <strong>Token de Acesso</strong> e <strong>Instagram Account ID</strong> abaixo.</li>
            </ol>
          </div>
        </div>

        <WebhookUrlBox url={instagramWebhookUrl} label="URL do Webhook (configurar no Meta Developers > Instagram Webhook)" />

        <div className="space-y-1.5 rounded-[var(--r-md)] border border-line-subtle bg-surface-inset p-3.5 max-w-[var(--w-form)]">
            <Label htmlFor="instagram-inbox-placement">Onde mostrar as conversas do Instagram</Label>
            <Select
              value={form.instagramInboxPlacement}
              onValueChange={value => {
                if (value === 'general' || value === 'exclusive') {
                  setForm(current => ({ ...current, instagramInboxPlacement: value }))
                }
              }}
              items={{ general: 'Caixa geral e Instagram', exclusive: 'Somente área Instagram' }}
            >
              <SelectTrigger id="instagram-inbox-placement" className="focus-ring h-11 lg:h-9 bg-surface-base border-line-subtle max-w-[var(--w-form)]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="bg-surface-overlay border-line-subtle">
                <SelectItem value="general">Caixa geral e Instagram</SelectItem>
                <SelectItem value="exclusive">Somente área Instagram</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-micro text-fg-subtle">
              Esta escolha só altera a visualização. Nenhuma conversa ou histórico é movido ou removido.
            </p>
        </div>

        <div className="space-y-1.5">
          <Label>@ Usuário do Instagram</Label>
          <Input
            value={form.instagramUsername}
            onChange={e => set('instagramUsername', e.target.value)}
            placeholder="@suaempresa"
            className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]"
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Nome de usuário do perfil oficial da sua empresa no Instagram.
          </p>
        </div>

        <div className="space-y-1.5">
          <Label>Instagram Business Account ID</Label>
          <Input
            value={form.instagramAccountId}
            onChange={e => set('instagramAccountId', e.target.value)}
            placeholder="17841400000000000"
            className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]"
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Obtido no Meta Graph API Explorer ou no painel do Meta Business Suite associado à conta.
          </p>
        </div>

        <div className="space-y-1.5">
          <Label>Token de Acesso do Instagram (Instagram Login / IGAA)</Label>
          <SecretInput
            value={form.instagramAccessToken}
            onChange={v => set('instagramAccessToken', v)}
            placeholder="IGAAxxxxxxx..."
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Use o token emitido pela configuração da API com login empresarial no Instagram do app, com as permissões de mensagens e comentários necessárias. Este campo aceita o token IGAA do Instagram Login; não use App Access Token, token de Página, App Secret ou Verify Token. O SAC envia por graph.instagram.com.
          </p>
        </div>

        <div className="space-y-1.5">
          <Label>Verify Token do Webhook do Instagram</Label>
          <SecretInput
            value={form.instagramVerifyToken}
            onChange={v => set('instagramVerifyToken', v)}
            placeholder="meu_token_instagram_secreto"
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Token secreto definido por você para validação do webhook no portal Meta for Developers.
          </p>
        </div>

        <div className="space-y-1.5">
          <Label>Chave Secreta do App do Instagram (App Secret)</Label>
          <SecretInput
            value={form.instagramAppSecret}
            onChange={v => set('instagramAppSecret', v)}
            placeholder="ex: 1b5a7f9b6c6054312a81def36"
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            Chave secreta do APP DO INSTAGRAM (Meta for Developers &gt; Configurações da API com login empresarial no Instagram &gt; &quot;Chave secreta do app&quot;) — diferente da chave secreta do app principal do WhatsApp. Sem isso, o webhook recebe a mensagem da Meta mas recusa por assinatura inválida (401).
          </p>
        </div>
      </section>

      {/* Facebook Page resources, kept independent from Instagram Direct */}
      <section className="panel space-y-4 p-[var(--space-card)]">
        <div className="flex items-center gap-2">
          <h2 className="text-h2 text-fg">Página do Facebook</h2>
          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-400 border border-blue-500/20">
            Recursos próprios da Página
          </span>
        </div>
        <Separator className="bg-line-subtle" />
        <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
          Cadastro opcional para recursos próprios da Página do Facebook. Este ID não é requisito nem identificador do Instagram Direct, comentários, DMs, verificação de seguir ou webhook do Instagram.
        </p>
        <div className="space-y-1.5">
          <Label>ID da Página do Facebook (Page ID)</Label>
          <Input
            value={form.facebookPageId}
            onChange={e => set('facebookPageId', e.target.value)}
            placeholder="100234567890123"
            className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]"
          />
          <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
            O valor existente é preservado para integrações específicas da Página. O SAC não o usa para operar o Instagram.
          </p>
        </div>
        {canManageIntegrations && (
          <div className="space-y-3 border-t border-line-subtle pt-4">
            <div className="flex items-center gap-3">
              <Switch
                id="meta-leads-enabled"
                checked={form.metaLeadsEnabled}
                onCheckedChange={value => set('metaLeadsEnabled', value)}
              />
              <Label htmlFor="meta-leads-enabled">Buscar leads de formulário</Label>
            </div>
            <p className="text-micro text-fg-subtle max-w-[var(--w-form)]">
              O SAC consulta os formulários desta Página por agendamento. Use um token da Página com a permissão leads_retrieval.
            </p>
            <div className="space-y-1.5">
              <Label htmlFor="meta-leads-page-id">ID da Página dos formulários</Label>
              <Input
                id="meta-leads-page-id"
                inputMode="numeric"
                value={form.metaLeadsPageId}
                onChange={event => set('metaLeadsPageId', event.target.value)}
                className="bg-surface-inset border-line-subtle h-11 lg:h-9 max-w-[var(--w-form)]"
              />
            </div>
            <div className="space-y-1.5 max-w-[var(--w-form)]">
              <Label htmlFor="meta-leads-page-token">Token da Página dos formulários</Label>
              <SecretInput
                id="meta-leads-page-token"
                value={form.metaLeadsPageAccessToken}
                onChange={value => set('metaLeadsPageAccessToken', value)}
              />
            </div>
          </div>
        )}
      </section>

      {/* No celular a barra de salvar fica fixa logo acima da barra de abas, com o mesmo deslocamento do editor de automações (components/automations/save-bar.tsx); no computador volta a ser a linha de sempre. */}
      <div className="sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 flex flex-wrap items-center gap-3 rounded-2xl border border-line-subtle bg-surface-panel/95 p-3 shadow-lg backdrop-blur-sm lg:static lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:pt-2 lg:shadow-none lg:backdrop-blur-none">
        <Button onClick={handleSave} disabled={saving} className="focus-ring flex h-11 items-center gap-2 bg-brand-solid text-on-accent lg:h-9 cursor-pointer">
          <Save size={15} />
          {saving ? 'Salvando...' : saved ? 'Salvo com Sucesso!' : 'Salvar Configurações'}
        </Button>
        {saveError && (
          <p className="text-micro text-rose-400 font-medium animate-in fade-in duration-200">
            ⚠️ {saveError}
          </p>
        )}
      </div>
      </>}
    </div>
  )
}
