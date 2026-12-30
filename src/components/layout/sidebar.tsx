'use client'

import { useState, useEffect } from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { ErrorBoundary } from '@/components/ui/error-boundary'
import {
  Activity,
  MessageSquare,
  Columns3,
  Users,
  Send,
  MoreHorizontal,
  Settings,
  Webhook,
  BookOpen,
  Building2,
  LogOut,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Bot,
  Code2,
  Mail,
  PlayCircle,
  Workflow,
  BarChart3,
  CalendarDays,
} from 'lucide-react'
import { useUser } from '@stackframe/stack'
import { cn } from '@/lib/utils'

export interface ActiveConnections {
  whatsappOfficial?: boolean
  hotmart?: boolean
  kiwify?: boolean
  greenn?: boolean
  zouti?: boolean
  instagram?: boolean
  email?: boolean
  instagramCommentAutomation?: boolean
  mineracao?: boolean
}

// These defaults match the controls shown in Configurações. They control
// discoverability only; activeConnections remains the operational capability
// gate used by Inbox filters and by the routes themselves.
const DEFAULT_MENU_VISIBILITY = {
  apiOficial: false,
  hotmart: true,
  kiwify: true,
  greenn: true,
  zouti: true,
  instagram: true,
  email: false,
  mineracao: true,
} as const

type NavigationRequirement = 'instagramCommentAutomation' | 'whatsappOfficial'

interface ConditionalNavigationItem {
  requires?: NavigationRequirement
  configKey?: keyof SidebarMenuConfig
}

export function filterAvailableNavItems<T extends ConditionalNavigationItem>(
  items: readonly T[],
  activeConnections?: ActiveConnections,
): T[] {
  return items.filter(item => {
    if (!item.requires) return true
    // A visual preference cannot release an operational route or a route that
    // redirects when its credential/capability is absent. Safe checkout setup
    // uses resolveSidebarVisibility separately.
    return activeConnections?.[item.requires] === true
  })
}

export function resolveSidebarVisibility(
  activeConnections: ActiveConnections | undefined,
  sidebarConfig: SidebarMenuConfig | null | undefined,
) {
  const showWhenConfigured = (connected: boolean, configured: boolean | undefined, defaultVisible: boolean) => {
    if (configured === false) return false
    if (configured === true) return true
    return defaultVisible || connected
  }

  return {
    // API Oficial is opt-in in Configurações. An omitted legacy key renders as
    // an unchecked toggle, so an active credential must not make this group
    // visible by default (including for the global admin session).
    apiOficial: activeConnections?.whatsappOfficial === true && sidebarConfig?.showApiOficial === true,
    hotmart: showWhenConfigured(activeConnections?.hotmart === true, sidebarConfig?.showHotmart, DEFAULT_MENU_VISIBILITY.hotmart),
    kiwify: showWhenConfigured(activeConnections?.kiwify === true, sidebarConfig?.showKiwify, DEFAULT_MENU_VISIBILITY.kiwify),
    greenn: showWhenConfigured(activeConnections?.greenn === true, sidebarConfig?.showGreenn, DEFAULT_MENU_VISIBILITY.greenn),
    zouti: showWhenConfigured(activeConnections?.zouti === true, sidebarConfig?.showZouti, DEFAULT_MENU_VISIBILITY.zouti),
    instagram: showWhenConfigured(!!activeConnections?.instagram, sidebarConfig?.showInstagram, DEFAULT_MENU_VISIBILITY.instagram),
    email: showWhenConfigured(!!activeConnections?.email, sidebarConfig?.showEmail, DEFAULT_MENU_VISIBILITY.email),
    mineracao: showWhenConfigured(activeConnections?.mineracao === true, sidebarConfig?.showMineracao, DEFAULT_MENU_VISIBILITY.mineracao),
  }
}

export function getVisibleChannelNavItems<T extends { label: string }>(
  items: readonly T[],
  showSection: boolean,
): T[] {
  return showSection ? [...items] : []
}

export function MetaInfinityIcon({ size = 15, className = 'text-sky-400' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className={cn('shrink-0', className)}>
      <path d="M18.178 8c5.096 0 5.096 8 0 8-5.095 0-7.26-8-12.355-8-5.096 0-5.096 8 0 8 5.095 0 7.26-8 12.355-8z" />
    </svg>
  )
}

export function HotmartLogoIcon({ size = 15, className = 'text-orange-500' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn('shrink-0', className)}>
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" fill="currentColor" fillOpacity="0.1" />
      <path d="M8.5 8v8M15.5 8v8M8.5 12h7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

export function KiwifyLogoIcon({ size = 15, className = 'text-cyan-400' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn('shrink-0', className)}>
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" fill="currentColor" fillOpacity="0.1" />
      <path d="M8.5 8v8M15 8.5l-5 4.5 5.5 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function GreennLogoIcon({ size = 15, className = 'text-emerald-400' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn('shrink-0', className)}>
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" fill="currentColor" fillOpacity="0.1" />
      <path d="M12 7c-3 0-5 2-5 5 0 3.5 3 6 5 6s5-2.5 5-6c0-3-2-5-5-5zm0 2v7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

export function ZoutiLogoIcon({ size = 15, className = 'text-purple-400' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={cn('shrink-0', className)}>
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" fill="currentColor" fillOpacity="0.1" />
      <path d="M8.5 8.5h7l-7 7h7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function InstagramLogoIcon({ size = 15, className = 'text-pink-400' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className={cn('shrink-0', className)}>
      <rect width="20" height="20" x="2" y="2" rx="5" ry="5" />
      <path d="M16 11.37A4 4 0 1 1 12.63 8 4 4 0 0 1 16 11.37z" />
      <line x1="17.5" x2="17.51" y1="6.5" y2="6.5" />
    </svg>
  )
}

export function MineracaoLogoIcon({ size = 15, className = 'text-amber-400' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className={cn('shrink-0', className)}>
      <path d="m14 7 3-3 4 4-3 3" />
      <path d="m2 22 9-9" />
      <path d="M12 10a5 5 0 0 0-4-4l-4 4a5 5 0 0 0 4 4l4-4z" />
    </svg>
  )
}

export const atendimentoNav: Array<{
  label: string
  href: string
  icon: typeof Activity
  requires?: NavigationRequirement
  configKey?: keyof SidebarMenuConfig
}> = [
  { label: 'Início', href: '/', icon: Activity, configKey: 'showVisaoGeral' },
  { label: 'Conversas', href: '/inbox', icon: MessageSquare, configKey: 'showConversas' },
  { label: 'CRM', href: '/pipeline', icon: Columns3, configKey: 'showPipeline' },
  { label: 'Leads', href: '/leads', icon: Users, configKey: 'showLeads' },
  // SaaS CRM (pedido do Gastão, 17-18/12/2026): primeira versão do Analytics, só pra quem está no modo.
  { label: 'Analytics', href: '/crm-analytics', icon: BarChart3, configKey: 'showAnalyticsCrm' },
  // Calendário de retornos (CRM antigo: kanban/calendar), pedido do Gastão em 30/12/2026. Mesma chave do Analytics: aparece no modo CRM.
  { label: 'Calendário', href: '/calendario', icon: CalendarDays, configKey: 'showAnalyticsCrm' },
  { label: 'Automações de venda', href: '/automacoes', icon: Workflow, configKey: 'showAutomacoesVenda' },
  // Ordem do Gastão em 04/12/2026: Comentário → DM fica só dentro do submenu Instagram, não no principal.
  { label: 'Agente', href: '/agente', icon: Bot, configKey: 'showAgente' },
  { label: 'Configuração', href: '/configuracoes', icon: Settings, configKey: 'showConfiguracoes' },
]

export const apiOficialNav = [
  { label: 'Mensagens', href: '/inbox?channel=whatsapp' },
  { label: 'Mensagens aprovadas', href: '/api-modelos' },
  { label: 'Campanhas ativas', href: '/api-campanhas' },
  { label: 'Follow-up', href: '/api-followup' },
]

// Os 4 checkouts (Hotmart/Kiwify/Greenn/Zouti) compartilham as MESMAS 5 telas
// genéricas de recuperação (/carrinho, /boleto, /pix, /cartao-recusado,
// /compra-aprovada). Sem ?platform=, clicar em "Boleto Kiwify" abria a
// mesma tela que "Boleto Bancário" (Hotmart), misturando lead de plataforma
// nenhuma com todas as outras. ?platform= é lido pela SequencePage
// (src/components/recovery/sequence-page.tsx) e filtra via coluna `platform`
// de recovery_leads (valor exato gravado por cada webhook, não texto livre).
export const hotmartNav = [
  { label: 'Mensagens', href: '/inbox?source=hotmart' },
  { label: 'Carrinho abandonado', href: '/carrinho?platform=hotmart' },
  { label: 'Boleto Bancário', href: '/boleto?platform=hotmart' },
  { label: 'Pix Pendente', href: '/pix?platform=hotmart' },
  { label: 'Cartão recusado', href: '/cartao-recusado?platform=hotmart' },
  { label: 'Compra aprovada', href: '/compra-aprovada?platform=hotmart' },
]

export const kiwifyNav = [
  { label: 'Mensagens', href: '/inbox?source=kiwify' },
  { label: 'Carrinho Kiwify', href: '/carrinho?platform=kiwify' },
  { label: 'Boleto Kiwify', href: '/boleto?platform=kiwify' },
  { label: 'Pix Kiwify', href: '/pix?platform=kiwify' },
  { label: 'Cartão Kiwify', href: '/cartao-recusado?platform=kiwify' },
  { label: 'Compra aprovada', href: '/compra-aprovada?platform=kiwify' },
]

export const greennNav = [
  { label: 'Mensagens', href: '/inbox?source=greenn' },
  { label: 'Carrinho Greenn', href: '/carrinho?platform=greenn' },
  { label: 'Boleto Greenn', href: '/boleto?platform=greenn' },
  { label: 'Pix Greenn', href: '/pix?platform=greenn' },
  { label: 'Cartão Greenn', href: '/cartao-recusado?platform=greenn' },
  { label: 'Compra aprovada', href: '/compra-aprovada?platform=greenn' },
]

export const zoutiNav = [
  { label: 'Mensagens', href: '/inbox?source=zouti' },
  { label: 'Carrinho Zouti', href: '/carrinho?platform=zouti' },
  { label: 'Boleto Zouti', href: '/boleto?platform=zouti' },
  { label: 'Pix Zouti', href: '/pix?platform=zouti' },
  { label: 'Cartão Zouti', href: '/cartao-recusado?platform=zouti' },
  { label: 'Compra aprovada', href: '/compra-aprovada?platform=zouti' },
]

// Conversas Direct tem rota própria; ?source= continua sendo o mesmo filtro
// lido por /leads, reaproveitando a classificação única de
// src/lib/inbox-channel-filter.ts e src/lib/origins.ts.
export const instagramNav: Array<{
  label: string
  href: string
  requires?: NavigationRequirement
}> = [
  { label: 'Mensagens', href: '/instagram' },
  {
    label: 'Comentário → DM',
    href: '/comentarios-instagram',
    requires: 'instagramCommentAutomation',
  },
  { label: 'Conversas Direct', href: '/instagram' },
  { label: 'Leads Instagram', href: '/leads?source=instagram' },
]

export const mineracaoNav = [
  { label: 'Mensagens', href: '/inbox?channel=mineracao' },
  { label: 'Leads Minerados', href: '/leads?source=mineracao' },
  { label: 'CRM Prospecção', href: '/pipeline?source=mineracao' },
]

export const emailNav = [
  { label: 'Mensagens', href: '/inbox?channel=email' },
]

// Ordem do Gastão em 16/11/2026: recursos auxiliares recolhidos e só para admin.
export const maisNav = [
  { label: 'Documentação API', href: '/api-docs', icon: Code2, key: 'apiDocs' },
  { label: 'Webhooks Log', href: '/webhooks-log', icon: Webhook, key: 'webhooks' },
  // Ordem do Gastão em 04/12/2026: o disparo em massa é só um log, então fica em Mais, ao lado dos logs, e não no principal.
  { label: 'Disparo em massa', href: '/disparo-em-massa', icon: Send, key: 'disparo' },
  { label: 'Biblioteca', href: '/biblioteca', icon: BookOpen, key: 'biblioteca' },
  { label: 'Aprenda a Usar', href: '/aprenda-a-usar', icon: PlayCircle, key: 'aprenda' },
]

export interface SidebarMenuConfig {
  // Principal
  showVisaoGeral?: boolean
  showConversas?: boolean
  showPipeline?: boolean
  showLeads?: boolean
  showAnalyticsCrm?: boolean
  showAutomacoesVenda?: boolean

  // Configuração legada preservada por compatibilidade, sem grupo no menu.
  showAnalise?: boolean
  showAnalyticsVendas?: boolean
  showCanais?: boolean
  showOrigens?: boolean
  showOperacao?: boolean
  showRecuperadorAdmin?: boolean

  // API Oficial
  showApiOficial?: boolean
  showApiDocs?: boolean

  // Integrações / Plataformas
  showHotmart?: boolean
  showKiwify?: boolean
  showGreenn?: boolean
  showZouti?: boolean
  showInstagram?: boolean
  showEmail?: boolean
  showMineracao?: boolean
  showHotmartMessages?: boolean
  showGreennMessages?: boolean
  showZoutiMessages?: boolean
  showMineracaoMessages?: boolean

  // Ajustes
  showAgente?: boolean
  showConfiguracoes?: boolean
  showWebhooksLog?: boolean
  showBiblioteca?: boolean
  showAprenda?: boolean
}

export interface SidebarProps {
  isAdmin?: boolean
  activeConnections?: ActiveConnections
  sidebarConfig?: SidebarMenuConfig | null
}

function StudioBrandMark() {
  return <svg viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="M7 5h9a6 6 0 0 1 6 6v4a6 6 0 0 1-6 6h-3l-5 3v-5a6 6 0 0 1-5-6v-2a6 6 0 0 1 4-6Z" stroke="currentColor" strokeWidth="1.7" /><path d="M9 10h9M9 14h6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
}

export function SidebarBrand({ collapsed = false }: { collapsed?: boolean }) {
  return (
    <div className={cn('flex items-center', collapsed ? 'justify-center w-full' : 'gap-3')}>
      <div className="studio-brandmark">
        <StudioBrandMark />
      </div>
      {!collapsed && (
        <div className="flex flex-col min-w-0">
          <span className="studio-brand-name">SAC</span>
          <span className="studio-brand-caption">Casal do Tráfego</span>
        </div>
      )}
    </div>
  )
}

const SECTIONS_STORAGE_KEY = 'sac_sidebar_sections_open'

export function SidebarNavContent({
  hideMain = false,
  className,
  isAdmin,
  collapsed = false,
  activeConnections,
  sidebarConfig,
}: {
  hideMain?: boolean
  className?: string
  isAdmin?: boolean
  collapsed?: boolean
  activeConnections?: ActiveConnections
  sidebarConfig?: SidebarMenuConfig | null
}) {
  const pathname = usePathname()
  const searchParams = useSearchParams()

  // Agora que instagramNav/mineracaoNav/hotmartNav/kiwifyNav/greennNav/zoutiNav
  // levam ?channel=/?source=/?platform= (mesmo destino de rota, filtro
  // diferente), comparar só o pathname faria 4 itens de menu diferentes
  // (ex.: "Boleto Hotmart" e "Boleto Kiwify", mesmo /boleto) acenderem juntos.
  // Sem query no href, comportamento idêntico ao de antes (só pathname).
  const isActive = (href: string) => {
    const [hrefPath, hrefQuery] = href.split('?')
    if (hrefPath === '/') return pathname === '/' && !hrefQuery
    if (!pathname.startsWith(hrefPath)) return false
    if (!hrefQuery) return true
    const hrefParams = new URLSearchParams(hrefQuery)
    for (const [key, value] of hrefParams) {
      if (searchParams.get(key) !== value) return false
    }
    return true
  }

  // Estado de recolhimento de cada seção da sidebar
  const [sectionsOpen, setSectionsOpen] = useState<{ [key: string]: boolean }>({
    atendimento: true,
    api_oficial: true,
    hotmart: true,
    kiwify: true,
    greenn: true,
    zouti: true,
    instagram: true,
    email: true,
    mineracao: true,
    mais: false,
  })

  // Carrega a preferência de seções recolhidas/expandidas salva no navegador.
  // Sem isso, toda seção que o usuário fechava (Hotmart, Mais etc.) voltava
  // a aparecer aberta ao recarregar a página, porque o estado só vivia em memória.
  useEffect(() => {
    try {
      const saved = localStorage.getItem(SECTIONS_STORAGE_KEY)
      if (saved) {
        // A preferência só existe no navegador e precisa ser restaurada após a hidratação.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setSectionsOpen(prev => ({ ...prev, ...JSON.parse(saved) }))
      }
    } catch {
      // localStorage indisponível (modo privado, SSR etc.) — segue com o padrão
    }
  }, [])

  // Garantir que a seção ativa esteja sempre aberta
  useEffect(() => {
    if (atendimentoNav.some(item => isActive(item.href))) {
      // A fila diária também fica acessível quando a seção foi recolhida antes.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSectionsOpen(prev => ({ ...prev, atendimento: true }))
    }
    if (apiOficialNav.some(item => isActive(item.href))) {
      setSectionsOpen(prev => ({ ...prev, api_oficial: true }))
    }
    if (emailNav.some(item => isActive(item.href))) {
      setSectionsOpen(prev => ({ ...prev, email: true }))
    }
    // Pathname puro (ignora ?platform=) de propósito: as 5 telas de
    // recuperação são compartilhadas pelas 4 plataformas, então estar em
    // QUALQUER uma delas (independente de qual platform está selecionado)
    // deve abrir as 4 seções, exatamente como antes de hotmartNav/kiwifyNav/
    // greennNav/zoutiNav ganharem ?platform=. Usar isActive aqui (que agora
    // exige o platform bater) faria só a seção da plataforma-alvo abrir.
    if (hotmartNav.some(item => pathname.startsWith(item.href.split('?')[0]))) {
      setSectionsOpen(prev => ({ ...prev, hotmart: true, kiwify: true, greenn: true, zouti: true }))
    }
    if (maisNav.some(item => isActive(item.href))) {
      setSectionsOpen(prev => ({ ...prev, mais: true }))
    }
    // isActive também depende de searchParams; pathname é a dependência histórica
    // deliberada para abrir seções apenas durante navegação entre rotas.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname])

  const toggleSection = (key: string) => {
    setSectionsOpen(prev => {
      const next = { ...prev, [key]: !prev[key] }
      try {
        localStorage.setItem(SECTIONS_STORAGE_KEY, JSON.stringify(next))
      } catch {
        // localStorage indisponível — a sessão atual ainda funciona, só não persiste
      }
      return next
    })
  }

  // Filtragem de seções baseada em sidebarConfig ou conexões ativas
  const visibility = resolveSidebarVisibility(activeConnections, sidebarConfig)
  // Checkout pages are safe setup surfaces and may be discovered by the
  // visual toggle. Operational/credential-gated sections must still require
  // the live capability, even when their toggle is marked.
  const showApiOficial = visibility.apiOficial && activeConnections?.whatsappOfficial === true
  const showHotmart = visibility.hotmart
  const showKiwify = visibility.kiwify
  const showGreenn = visibility.greenn
  const showZouti = visibility.zouti
  const showInstagram = visibility.instagram && activeConnections?.instagram === true
  const showEmail = visibility.email && activeConnections?.email === true
  const showMineracao = visibility.mineracao && activeConnections?.mineracao === true
  const visibleHotmartNav = getVisibleChannelNavItems(hotmartNav, showHotmart)
  const visibleGreennNav = getVisibleChannelNavItems(greennNav, showGreenn)
  const visibleZoutiNav = getVisibleChannelNavItems(zoutiNav, showZouti)
  const visibleMineracaoNav = getVisibleChannelNavItems(mineracaoNav, showMineracao)

  const visibleAtendimentoNav = filterAvailableNavItems(atendimentoNav, activeConnections)
    .filter(item => {
      if (!item.configKey) return true
      // Disparo em massa belongs to the opt-in API Oficial capability. The
      // settings UI treats an omitted key as unchecked, so it must not leak
      // into Principal while the API Oficial group is hidden.
      if (item.configKey === "showApiOficial") return visibility.apiOficial
      // Aba nova: desligada por padrão em todas as empresas; só aparece com a chave ligada nas Configurações.
      if (item.configKey === 'showAutomacoesVenda') return sidebarConfig?.showAutomacoesVenda === true
      // Aba nova (SaaS CRM): mesma regra, só aparece ligada de propósito — hoje só no sidebarConfig do próprio modo.
      if (item.configKey === 'showAnalyticsCrm') return sidebarConfig?.showAnalyticsCrm === true
      return sidebarConfig?.[item.configKey] !== false
    })
  const visibleInstagramNav = filterAvailableNavItems(instagramNav, activeConnections)

  const showWebhooksLog = sidebarConfig?.showWebhooksLog !== undefined ? sidebarConfig.showWebhooksLog : true
  const showBiblioteca = sidebarConfig?.showBiblioteca !== undefined ? sidebarConfig.showBiblioteca : true
  const showAprenda = sidebarConfig?.showAprenda !== undefined ? sidebarConfig.showAprenda : true
  const showApiDocs = sidebarConfig?.showApiDocs !== undefined ? sidebarConfig.showApiDocs : true

  const visibleMaisNav = maisNav.filter(item => {
    if (item.key === 'apiDocs') return showApiDocs
    if (item.key === 'webhooks') return showWebhooksLog
    // Mesma regra de antes: capacidade da API oficial ativa e grupo API Oficial visível.
    if (item.key === 'disparo') return visibility.apiOficial && activeConnections?.whatsappOfficial === true
    if (item.key === 'biblioteca') return showBiblioteca
    if (item.key === 'aprenda') return showAprenda
    return true
  })

  return (
    <nav className={cn('scroll-thin min-h-0 overflow-y-auto px-2 py-3 space-y-3', className)}>
      {/* Super Admin */}
      {isAdmin && (
        <div className="space-y-1">
          {!collapsed ? (
            <div className="flex items-center justify-between px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-amber-500 dark:text-amber-400 font-semibold">
              <span>Gestão SaaS</span>
              <span className="text-[9px] text-amber-600 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.2 rounded border border-amber-500/20 font-bold">Master</span>
            </div>
          ) : (
            <div className="h-px bg-amber-500/20 my-2 mx-1" />
          )}
          <Link
            href="/empresas"
            title="Empresas & Clientes"
            className={cn(
              'nav-item group flex items-center rounded-xl transition-all duration-150 cursor-pointer',
              collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-3 py-2 text-[0.8125rem]',
              isActive('/empresas')
                ? 'bg-surface-raised text-amber-600 dark:text-amber-400 font-semibold shadow-sm'
                : 'text-fg-subtle hover:text-fg hover:bg-surface-raised'
            )}
          >
            <div className={cn('flex items-center min-w-0', collapsed ? 'justify-center' : 'gap-2.5')}>
              <Building2 size={16} className={cn('shrink-0', isActive('/empresas') ? 'text-amber-500 dark:text-amber-400' : 'text-fg-faint')} />
              {!collapsed && <span className="truncate">Empresas & Clientes</span>}
            </div>
          </Link>
        </div>
      )}

      {/* Ordem do Gastão em 16/11/2026: cabeçalho Principal, sem grupo Análise. */}
      {!hideMain && (
        <div className="space-y-1">
          {!collapsed ? (
            <button
              type="button"
              onClick={() => toggleSection('atendimento')}
              className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors group cursor-pointer"
            >
              <span>Principal</span>
              <ChevronDown
                size={13}
                className={cn('text-fg-faint group-hover:text-fg-muted transition-transform duration-200', !sectionsOpen.atendimento && '-rotate-90')}
              />
            </button>
          ) : (
            <div className="h-px bg-line-subtle my-2 mx-1" />
          )}

          {(collapsed || sectionsOpen.atendimento) && (
            <div className="space-y-0.5">
              {visibleAtendimentoNav.map(({ label, href, icon: Icon }) => {
                const active = isActive(href)
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={isActive(href) ? 'page' : undefined}
                    title={label}
                    className={cn(
                      'focus-ring nav-item group flex items-center rounded-xl transition-all duration-150 cursor-pointer',
                      collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-3 py-2 text-[0.8125rem]',
                      active
                        ? 'bg-surface-raised text-fg font-semibold shadow-sm border border-line-subtle/60'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-raised/60'
                    )}
                  >
                    <div className={cn('flex items-center min-w-0', collapsed ? 'justify-center' : 'gap-2.5')}>
                      <Icon
                        size={15}
                        className={cn(
                          'shrink-0 transition-colors',
                          active ? 'text-brand-ink font-bold' : 'text-fg-faint group-hover:text-fg-muted'
                        )}
                      />
                      {!collapsed && <span className="truncate">{label}</span>}
                    </div>
                  </Link>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 3. SEÇÃO API OFICIAL (META & UAZAPI) */}
      {showApiOficial && <div className="space-y-1">
        {!collapsed ? (
          <button
            type="button"
            onClick={() => toggleSection('api_oficial')}
            className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors group cursor-pointer"
          >
            <div className="flex items-center gap-2">
              <MetaInfinityIcon size={14} className="text-sky-500 dark:text-sky-400" />
              <span>API Oficial</span>
            </div>
            <ChevronDown
              size={13}
              className={cn('text-fg-faint group-hover:text-fg-muted transition-transform duration-200', !sectionsOpen.api_oficial && '-rotate-90')}
            />
          </button>
        ) : (
          <div className="h-px bg-line-subtle my-2 mx-1" />
        )}

        {(collapsed || sectionsOpen.api_oficial) && (
          <div className={cn('space-y-0.5', !collapsed && 'border-l-2 border-sky-500/80 ml-3 pl-2.5')}>
            {apiOficialNav.map(({ label, href }) => {
              const active = isActive(href)
              return (
                <Link
                  key={href}
                  href={href}
                    aria-current={isActive(href) ? 'page' : undefined}
                  title={label}
                  className={cn(
                    'nav-item group flex items-center rounded-lg transition-all duration-150 cursor-pointer',
                    collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-2.5 py-1.5 text-[0.8125rem]',
                    active
                      ? 'bg-surface-raised text-fg font-semibold'
                      : 'text-fg-muted hover:text-fg hover:bg-surface-raised/50'
                  )}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', active ? 'bg-sky-500 dark:bg-sky-400' : 'bg-fg-faint')} />
                    {!collapsed && <span className="truncate">{label}</span>}
                  </div>
                  {!collapsed && <span className="h-1.5 w-1.5 rounded-full bg-amber-500/90 dark:bg-amber-400/90 shrink-0" />}
                </Link>
              )
            })}
          </div>
        )}
      </div>}

      {/* 4. SEÇÃO HOTMART (Se ativa) */}
      {showHotmart && (
        <div className="space-y-1">
          {!collapsed ? (
            <button
              type="button"
              onClick={() => toggleSection('hotmart')}
              className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors group cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <HotmartLogoIcon size={14} className="text-orange-500" />
                <span>Hotmart</span>
              </div>
              <ChevronDown
                size={13}
                className={cn('text-fg-faint group-hover:text-fg-muted transition-transform duration-200', !sectionsOpen.hotmart && '-rotate-90')}
              />
            </button>
          ) : (
            <div className="h-px bg-line-subtle my-2 mx-1" />
          )}

          {(collapsed || sectionsOpen.hotmart) && (
            <div className={cn('space-y-0.5', !collapsed && 'border-l-2 border-orange-500/80 ml-3 pl-2.5')}>
              {visibleHotmartNav.map(({ label, href }) => {
                const active = isActive(href)
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={isActive(href) ? 'page' : undefined}
                    title={label}
                    className={cn(
                      'nav-item group flex items-center rounded-lg transition-all duration-150 cursor-pointer',
                      collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-2.5 py-1.5 text-[0.8125rem]',
                      active
                        ? 'bg-surface-raised text-fg font-semibold'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-raised/50'
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', active ? 'bg-orange-500 dark:bg-orange-400' : 'bg-fg-faint')} />
                      {!collapsed && <span className="truncate">{label}</span>}
                    </div>
                    {!collapsed && <span className="h-1.5 w-1.5 rounded-full bg-amber-500/90 dark:bg-amber-400/90 shrink-0" />}
                  </Link>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 5. SEÇÃO KIWIFY (Se ativa) */}
      {showKiwify && (
        <div className="space-y-1">
          {!collapsed ? (
            <button
              type="button"
              onClick={() => toggleSection('kiwify')}
              className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors group cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <KiwifyLogoIcon size={14} className="text-cyan-500 dark:text-cyan-400" />
                <span>Kiwify</span>
              </div>
              <ChevronDown
                size={13}
                className={cn('text-fg-faint group-hover:text-fg-muted transition-transform duration-200', !sectionsOpen.kiwify && '-rotate-90')}
              />
            </button>
          ) : (
            <div className="h-px bg-line-subtle my-2 mx-1" />
          )}

          {(collapsed || sectionsOpen.kiwify) && (
            <div className={cn('space-y-0.5', !collapsed && 'border-l-2 border-cyan-500/80 ml-3 pl-2.5')}>
              {kiwifyNav.map(({ label, href }) => {
                const active = isActive(href)
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={isActive(href) ? 'page' : undefined}
                    title={label}
                    className={cn(
                      'nav-item group flex items-center rounded-lg transition-all duration-150 cursor-pointer',
                      collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-2.5 py-1.5 text-[0.8125rem]',
                      active
                        ? 'bg-surface-raised text-fg font-semibold'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-raised/50'
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', active ? 'bg-cyan-500 dark:bg-cyan-400' : 'bg-fg-faint')} />
                      {!collapsed && <span className="truncate">{label}</span>}
                    </div>
                    {!collapsed && <span className="h-1.5 w-1.5 rounded-full bg-amber-500/90 dark:bg-amber-400/90 shrink-0" />}
                  </Link>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 6. SEÇÃO GREENN (Se ativa) */}
      {showGreenn && (
        <div className="space-y-1">
          {!collapsed ? (
            <button
              type="button"
              onClick={() => toggleSection('greenn')}
              className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors group cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <GreennLogoIcon size={14} className="text-emerald-500 dark:text-emerald-400" />
                <span>Greenn</span>
              </div>
              <ChevronDown
                size={13}
                className={cn('text-fg-faint group-hover:text-fg-muted transition-transform duration-200', !sectionsOpen.greenn && '-rotate-90')}
              />
            </button>
          ) : (
            <div className="h-px bg-line-subtle my-2 mx-1" />
          )}

          {(collapsed || sectionsOpen.greenn) && (
            <div className={cn('space-y-0.5', !collapsed && 'border-l-2 border-emerald-500/80 ml-3 pl-2.5')}>
              {visibleGreennNav.map(({ label, href }) => {
                const active = isActive(href)
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={isActive(href) ? 'page' : undefined}
                    title={label}
                    className={cn(
                      'nav-item group flex items-center rounded-lg transition-all duration-150 cursor-pointer',
                      collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-2.5 py-1.5 text-[0.8125rem]',
                      active
                        ? 'bg-surface-raised text-fg font-semibold'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-raised/50'
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', active ? 'bg-emerald-500 dark:bg-emerald-400' : 'bg-fg-faint')} />
                      {!collapsed && <span className="truncate">{label}</span>}
                    </div>
                    {!collapsed && <span className="h-1.5 w-1.5 rounded-full bg-amber-500/90 dark:bg-amber-400/90 shrink-0" />}
                  </Link>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 7. SEÇÃO ZOUTI (Se ativa) */}
      {showZouti && (
        <div className="space-y-1">
          {!collapsed ? (
            <button
              type="button"
              onClick={() => toggleSection('zouti')}
              className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors group cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <ZoutiLogoIcon size={14} className="text-purple-500 dark:text-purple-400" />
                <span>Zouti</span>
              </div>
              <ChevronDown
                size={13}
                className={cn('text-fg-faint group-hover:text-fg-muted transition-transform duration-200', !sectionsOpen.zouti && '-rotate-90')}
              />
            </button>
          ) : (
            <div className="h-px bg-line-subtle my-2 mx-1" />
          )}

          {(collapsed || sectionsOpen.zouti) && (
            <div className={cn('space-y-0.5', !collapsed && 'border-l-2 border-purple-500/80 ml-3 pl-2.5')}>
              {visibleZoutiNav.map(({ label, href }) => {
                const active = isActive(href)
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={isActive(href) ? 'page' : undefined}
                    title={label}
                    className={cn(
                      'nav-item group flex items-center rounded-lg transition-all duration-150 cursor-pointer',
                      collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-2.5 py-1.5 text-[0.8125rem]',
                      active
                        ? 'bg-surface-raised text-fg font-semibold'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-raised/50'
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', active ? 'bg-purple-500 dark:bg-purple-400' : 'bg-fg-faint')} />
                      {!collapsed && <span className="truncate">{label}</span>}
                    </div>
                    {!collapsed && <span className="h-1.5 w-1.5 rounded-full bg-amber-500/90 dark:bg-amber-400/90 shrink-0" />}
                  </Link>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 8. SEÇÃO INSTAGRAM DIRECT (Se ativa) */}
      {showInstagram && (
        <div className="space-y-1">
          {!collapsed ? (
            <button
              type="button"
              onClick={() => toggleSection('instagram')}
              className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors group cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <InstagramLogoIcon size={14} className="text-pink-500 dark:text-pink-400" />
                <span>Instagram</span>
              </div>
              <ChevronDown
                size={13}
                className={cn('text-fg-faint group-hover:text-fg-muted transition-transform duration-200', !sectionsOpen.instagram && '-rotate-90')}
              />
            </button>
          ) : (
            <div className="h-px bg-line-subtle my-2 mx-1" />
          )}

          {(collapsed || sectionsOpen.instagram) && (
            <div className={cn('space-y-0.5', !collapsed && 'border-l-2 border-pink-500/80 ml-3 pl-2.5')}>
              {visibleInstagramNav.map(({ label, href }) => {
                const active = isActive(href)
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={isActive(href) ? 'page' : undefined}
                    title={label}
                    className={cn(
                      'nav-item group flex items-center rounded-lg transition-all duration-150 cursor-pointer',
                      collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-2.5 py-1.5 text-[0.8125rem]',
                      active
                        ? 'bg-surface-raised text-fg font-semibold'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-raised/50'
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', active ? 'bg-pink-500 dark:bg-pink-400' : 'bg-fg-faint')} />
                      {!collapsed && <span className="truncate">{label}</span>}
                    </div>
                  </Link>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 9. SEÇÃO E-MAIL (Se ativa) */}
      {showEmail && (
        <div className="space-y-1">
          {!collapsed ? (
            <button
              type="button"
              onClick={() => toggleSection('email')}
              className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors group cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <Mail size={14} className="text-indigo-500 dark:text-indigo-400" />
                <span>E-mail</span>
              </div>
              <ChevronDown
                size={13}
                className={cn('text-fg-faint group-hover:text-fg-muted transition-transform duration-200', !sectionsOpen.email && '-rotate-90')}
              />
            </button>
          ) : (
            <div className="h-px bg-line-subtle my-2 mx-1" />
          )}

          {(collapsed || sectionsOpen.email) && (
            <div className={cn('space-y-0.5', !collapsed && 'border-l-2 border-indigo-500/80 ml-3 pl-2.5')}>
              {emailNav.map(({ label, href }) => {
                const active = isActive(href)
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={active ? 'page' : undefined}
                    title={label}
                    className={cn(
                      'nav-item group flex items-center rounded-lg transition-all duration-150 cursor-pointer',
                      collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-2.5 py-1.5 text-[0.8125rem]',
                      active
                        ? 'bg-surface-raised text-fg font-semibold'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-raised/50'
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', active ? 'bg-indigo-500 dark:bg-indigo-400' : 'bg-fg-faint')} />
                      {!collapsed && <span className="truncate">{label}</span>}
                    </div>
                  </Link>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 10. SEÇÃO MINERAÇÃO & PROSPECÇÃO (Se ativa) */}
      {showMineracao && (
        <div className="space-y-1">
          {!collapsed ? (
            <button
              type="button"
              onClick={() => toggleSection('mineracao')}
              className="w-full flex items-center justify-between px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors group cursor-pointer"
            >
              <div className="flex items-center gap-2">
                <MineracaoLogoIcon size={14} className="text-amber-500 dark:text-amber-400" />
                <span>Mineração</span>
              </div>
              <ChevronDown
                size={13}
                className={cn('text-fg-faint group-hover:text-fg-muted transition-transform duration-200', !sectionsOpen.mineracao && '-rotate-90')}
              />
            </button>
          ) : (
            <div className="h-px bg-line-subtle my-2 mx-1" />
          )}

          {(collapsed || sectionsOpen.mineracao) && (
            <div className={cn('space-y-0.5', !collapsed && 'border-l-2 border-amber-500/80 ml-3 pl-2.5')}>
              {visibleMineracaoNav.map(({ label, href }) => {
                const active = isActive(href)
                return (
                  <Link
                    key={href}
                    href={href}
                    aria-current={isActive(href) ? 'page' : undefined}
                    title={label}
                    className={cn(
                      'nav-item group flex items-center rounded-lg transition-all duration-150 cursor-pointer',
                      collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-2.5 py-1.5 text-[0.8125rem]',
                      active
                        ? 'bg-surface-raised text-fg font-semibold'
                        : 'text-fg-muted hover:text-fg hover:bg-surface-raised/50'
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', active ? 'bg-amber-500 dark:bg-amber-400' : 'bg-fg-faint')} />
                      {!collapsed && <span className="truncate">{label}</span>}
                    </div>
                  </Link>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Mais inicia recolhido, inclusive na barra compacta. */}
      {isAdmin && visibleMaisNav.length > 0 && <div className="space-y-1">
        <button
          type="button"
          onClick={() => toggleSection('mais')}
          title="Mais"
          aria-label="Mais"
          aria-expanded={sectionsOpen.mais}
          className={cn(
            'w-full flex items-center text-[11px] font-bold uppercase tracking-wider text-fg-subtle hover:text-fg transition-colors cursor-pointer',
            collapsed ? 'justify-center h-10' : 'justify-between px-2.5 py-1'
          )}
        >
          {collapsed ? <MoreHorizontal size={16} /> : <span>Mais</span>}
          {!collapsed && <ChevronDown size={13} className={cn('transition-transform duration-200', !sectionsOpen.mais && '-rotate-90')} />}
        </button>

        {sectionsOpen.mais && (
          <div className="space-y-0.5">
            {visibleMaisNav.map(({ label, href, icon: Icon }) => {
              const active = isActive(href)
              return (
                <Link
                  key={href}
                  href={href}
                    aria-current={isActive(href) ? 'page' : undefined}
                  title={label}
                  className={cn(
                    'nav-item group flex items-center rounded-xl transition-all duration-150 cursor-pointer',
                    collapsed ? 'justify-center w-10 h-10 mx-auto px-0' : 'justify-between px-3 py-2 text-[0.8125rem]',
                    active
                      ? 'bg-surface-raised text-fg font-semibold shadow-sm border border-line-subtle/60'
                      : 'text-fg-muted hover:text-fg hover:bg-surface-raised/60'
                  )}
                >
                  <div className={cn('flex items-center min-w-0', collapsed ? 'justify-center' : 'gap-2.5')}>
                    <Icon
                      size={15}
                      className={cn(
                        'shrink-0 transition-colors',
                        active ? 'text-brand-ink font-bold' : 'text-fg-faint group-hover:text-fg-muted'
                      )}
                    />
                    {!collapsed && <span className="truncate">{label}</span>}
                  </div>
                </Link>
              )
            })}
          </div>
        )}
      </div>}
    </nav>
  )
}

/** Rodapé com Card de Cliente, Perfil, Tema e LogOut */
export function SidebarFooter({ isAdmin, collapsed = false }: SidebarProps & { collapsed?: boolean }) {
  const user = useUser()

  const displayName = user?.displayName || user?.primaryEmail?.split('@')[0] || 'Usuário'
  const email = user?.primaryEmail || 'Sessão Ativa'

  return (
    <div className={cn('py-3 border-t border-line-subtle space-y-2 shrink-0 bg-surface-panel', collapsed ? 'px-1.5' : 'px-2.5')}>
      {/* Cartão de Perfil do Usuário */}
      {user && (
        <div className={cn('flex items-center rounded-xl bg-surface-base border border-line-subtle', collapsed ? 'justify-center p-1.5' : 'gap-2.5 p-2')}>
          <div className="w-8 h-8 rounded-full bg-brand-glow border border-brand-solid/30 flex items-center justify-center text-brand-ink font-bold text-micro shrink-0 overflow-hidden" title={`${displayName} (${email})`}>
            {user.profileImageUrl ? (
              // A URL vem do provedor de identidade e não possui host estático configurável no next/image.
              // eslint-disable-next-line @next/next/no-img-element
              <img src={user.profileImageUrl} alt={displayName} className="w-full h-full object-cover" />
            ) : (
              displayName.slice(0, 2).toUpperCase()
            )}
          </div>
          {!collapsed && (
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1">
                <span className="text-micro font-bold text-fg truncate">{displayName}</span>
                {isAdmin && (
                  <span className="text-[9px] uppercase font-bold text-amber-600 dark:text-amber-400 bg-amber-500/10 px-1 py-0.2 rounded border border-amber-500/20">
                    Admin
                  </span>
                )}
              </div>
              <p className="text-[11px] text-fg-faint truncate font-mono">{email}</p>
            </div>
          )}
        </div>
      )}

      <div>
        <button
          onClick={() => user?.signOut()}
          title="Sair da Conta"
          className={cn(
            'nav-item focus-ring flex items-center rounded-[var(--r-md)] text-fg-subtle hover:text-fg hover:bg-surface-raised transition-colors duration-150 ease-out text-[0.8125rem] cursor-pointer',
            collapsed ? 'justify-center w-10 h-10 mx-auto' : 'gap-2.5 px-3 py-2 w-full'
          )}
        >
          <LogOut size={16} className="shrink-0" />
          {!collapsed && <span className="nav-label">Sair da Conta</span>}
        </button>
      </div>
    </div>
  )
}

export function Sidebar({ isAdmin, activeConnections, sidebarConfig }: SidebarProps) {
  const pathname = usePathname()
  const conversationNav = /^\/(inbox|instagram)(\/|$)/.test(pathname)
  const [collapsed, setCollapsed] = useState(false)

  useEffect(() => {
    const compact = window.matchMedia('(max-width: 1439px)')
    function syncWidth() {
      const saved = localStorage.getItem('sac_sidebar_collapsed')
      setCollapsed(saved === null ? conversationNav && compact.matches : saved === 'true')
    }
    syncWidth()
    compact.addEventListener('change', syncWidth)
    return () => compact.removeEventListener('change', syncWidth)
  }, [conversationNav])

  const toggleCollapsed = () => {
    localStorage.setItem('sac_sidebar_collapsed', String(!collapsed))
    setCollapsed(!collapsed)
  }

  return (
    <aside
      data-collapsed={collapsed}
      className={cn(
        'sidebar-rail relative hidden h-full shrink-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)_auto] border-r border-line-subtle bg-surface-panel lg:grid',
        collapsed ? 'w-[68px]' : conversationNav ? 'w-[clamp(184px,16vw,224px)]' : 'w-[252px]'
      )}
    >
      <div className={cn('nav-brand h-16 flex items-center border-b border-line-subtle px-3 relative', collapsed ? 'justify-center' : 'justify-between')}>
        {!collapsed && (
          <div className="flex min-w-0 items-center gap-2">
            <div className="studio-brandmark"><StudioBrandMark /></div>
            <div className="flex flex-col min-w-0">
              <span className="studio-brand-name">SAC</span>
              <span className="studio-brand-caption">Casal do Tráfego</span>
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={toggleCollapsed}
          title={collapsed ? 'Expandir Menu' : 'Recolher Menu'}
          aria-label={collapsed ? 'Expandir menu' : 'Recolher menu'}
          aria-expanded={!collapsed}
          className={cn(
            'focus-ring relative inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-surface-raised hover:text-fg',
            collapsed && 'studio-brandmark'
          )}
        >
          {collapsed ? <><StudioBrandMark /><ChevronRight size={12} className="absolute -right-1 rounded-full bg-surface-panel text-fg" /></> : <ChevronLeft size={16} />}
        </button>
      </div>

      <SidebarNavContent
        isAdmin={isAdmin}
        collapsed={collapsed}
        activeConnections={activeConnections}
        sidebarConfig={sidebarConfig}
      />

      <ErrorBoundary fallback={null}>
        <SidebarFooter isAdmin={isAdmin} collapsed={collapsed} />
      </ErrorBoundary>
    </aside>
  )
}
