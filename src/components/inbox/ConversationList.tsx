'use client'

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  Search,
  RefreshCw,
  MessageSquare,
  X,
  SlidersHorizontal,
  AlertCircle,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import {
  ChannelIcon,
  PlatformBadge,
  BotStatusPill,
  EmailEngagementBadge,
} from './ChannelBadge'
import { MetaWindowBadge } from './MetaWindowBadge'
import {
  classifyAnuncioSubcategory,
  classifyChannelInMemory,
  classifyMineracaoSubchannel,
  matchesPhoneSearch,
} from '@/lib/inbox-channel-filter'
import { matchesInboxSourceFilter } from '@/lib/inbox-source-filter'
import { isInstagramDelivery } from '@/lib/lead-delivery-channel'
import type { ConversationSummary, InboxPage } from '@/lib/inbox-conversations'
import { inboxClientErrorMessage, mergeInboxPage, readInboxResponse } from '@/lib/inbox-client'
import type { ActiveConnections } from '@/components/layout/sidebar'
export type { ConversationSummary } from '@/lib/inbox-conversations'

const CONVERSATION_LIST_POLL_MS = 15_000
const CONVERSATION_COUNTS_POLL_MS = 30_000

function formatMessageTimestamp(dateStr: string | null | undefined): { time: string; full: string; relative: string } {
  if (!dateStr) return { time: '', full: '', relative: '' }
  const d = new Date(dateStr)
  if (isNaN(d.getTime())) return { time: '', full: '', relative: '' }

  const timeOnly = d.toLocaleTimeString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit',
  })

  const dateBR = d.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
  })

  const now = new Date()
  const todayBR = now.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
  })

  const yesterday = new Date(now.getTime() - 86_400_000)
  const yesterdayBR = yesterday.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
  })

  const diffMs = now.getTime() - d.getTime()
  const diffMins = Math.floor(diffMs / 60_000)
  let relative = 'agora'
  if (diffMins >= 1 && diffMins < 60) relative = `${diffMins}m`
  else if (diffMins >= 60 && diffMins < 1440) relative = `${Math.floor(diffMins / 60)}h`
  else if (diffMins >= 1440) relative = `${Math.floor(diffMins / 1440)}d`

  let display = ''
  if (dateBR === todayBR) {
    display = timeOnly
  } else if (dateBR === yesterdayBR) {
    display = `ontem ${timeOnly}`
  } else {
    display = `${dateBR} ${timeOnly}`
  }

  return {
    time: display,
    full: `${dateBR} às ${timeOnly}`,
    relative,
  }
}

type ChannelFilter = 'all' | 'whatsapp' | 'instagram' | 'email' | 'mineracao' | 'anuncio'
type StatusFilter = 'all' | 'paused' | 'active' | 'unread'
// Sub-filtro de canal REAL de contato, só relevante quando channelFilter é
// 'mineracao': 'all' mostra tudo dentro de mineração (comportamento de
// sempre), os outros três restringem ao sub-canal. Aparece como um segundo
// nível de aba (mesmo padrão visual já usado no filtro de Status abaixo),
// não como abas novas na fileira principal.
type MineracaoSubFilter = 'all' | 'email' | 'whatsapp' | 'instagram'
type AnuncioSubFilter = 'all' | 'meta_ads' | 'google_ads'

// classifyChannel é só um adaptador fino pra classifyChannelInMemory
// (src/lib/inbox-channel-filter.ts), que é a ÚNICA fonte da verdade da
// heurística de canal, compartilhada com o WHERE do banco
// (channelWhereCondition). Não reimplementar a lógica aqui: SQL e memória
// não têm mais como divergir porque leem a mesma lista de regras.
function classifyChannel(c: Pick<ConversationSummary, 'channel' | 'platform' | 'trackingSource' | 'phone'>) {
  return classifyChannelInMemory(c)
}

export function isInboxChannelAvailable(
  channel: Exclude<ChannelFilter, 'all' | 'anuncio'>,
  activeConnections: ActiveConnections,
): boolean {
  if (channel === 'whatsapp') return activeConnections.whatsappOfficial === true
  if (channel === 'instagram') return activeConnections.instagram === true
  if (channel === 'email') return activeConnections.email === true
  return activeConnections.mineracao === true
}

export function ConversationList({
  initial,
  initialCursor = null,
  initialHasMore = false,
  initialError = null,
  basePath = '/inbox',
  fixedChannel,
  title = 'Conversas',
  activeConnections,
}: {
  initial: ConversationSummary[]
  initialCursor?: string | null
  initialHasMore?: boolean
  initialError?: string | null
  basePath?: '/inbox' | '/instagram'
  fixedChannel?: Extract<ChannelFilter, 'instagram'>
  title?: string
  activeConnections: ActiveConnections
}) {
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const sourceFilter = searchParams.get('source')?.trim() || ''

  // A área /instagram fixa o canal sem duplicar lista, paginação ou busca.
  // No Inbox genérico, os demais filtros ainda podem chegar por query string.
  const initialChannelParam = searchParams.get('channel')?.trim() || ''
  const initialChannelFilter: ChannelFilter = fixedChannel ?? (
    initialChannelParam.startsWith('mineracao')
      ? 'mineracao'
      : initialChannelParam.startsWith('anuncio')
      ? 'anuncio'
      : initialChannelParam === 'whatsapp' || initialChannelParam === 'email' || initialChannelParam === 'instagram'
      ? initialChannelParam
      : 'all'
  )
  const availableInitialChannel = initialChannelFilter === 'all' || initialChannelFilter === 'anuncio'
    || isInboxChannelAvailable(initialChannelFilter, activeConnections)
  const safeInitialChannelFilter: ChannelFilter = availableInitialChannel ? initialChannelFilter : 'all'
  const initialMineracaoSub = initialChannelParam.startsWith('mineracao_')
    ? initialChannelParam.slice('mineracao_'.length)
    : ''
  const initialAnuncioSub = initialChannelParam.startsWith('anuncio_')
    ? initialChannelParam.slice('anuncio_'.length)
    : ''

  const [convs, setConvs] = useState<ConversationSummary[]>(initial)
  const [nextCursor, setNextCursor] = useState<string | null>(initialCursor)
  const [hasMore, setHasMore] = useState(initialHasMore)
  const [error, setError] = useState<string | null>(initialError)
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [loadedSearch, setLoadedSearch] = useState('')
  const [channelFilter, setChannelFilter] = useState<ChannelFilter>(safeInitialChannelFilter)
  const [mineracaoSubFilter, setMineracaoSubFilter] = useState<MineracaoSubFilter>(
    initialMineracaoSub === 'email' || initialMineracaoSub === 'whatsapp' || initialMineracaoSub === 'instagram'
      ? initialMineracaoSub
      : 'all'
  )
  const [anuncioSubFilter, setAnuncioSubFilter] = useState<AnuncioSubFilter>(
    initialAnuncioSub === 'meta_ads' || initialAnuncioSub === 'google_ads' ? initialAnuncioSub : 'all'
  )
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [initialLoading, setInitialLoading] = useState(initial.length === 0 && !initialError)
  const requestSequence = useRef(0)
  const requestAbort = useRef<AbortController | null>(null)

  // Busca no backend já filtrada pelo canal selecionado: a aba "Todos" não
  // manda parâmetro (mesmo comportamento de sempre), as abas de canal
  // específico mandam ?channel=X, reaproveitando o chFilter que o backend já
  // sabia interpretar mas que o front nunca enviava. Sem isso, a lista corta
  // em 200 registros misturando todos os canais antes de filtrar, e um canal
  // de baixo volume por conversa (e-mail) pode nunca aparecer.
  // Canal composto pra mandar ao backend: 'mineracao' + sub-filtro vira
  // 'mineracao_email'/'mineracao_whatsapp'/'mineracao_instagram', que
  // channelWhereCondition (src/lib/inbox-channel-filter.ts) já sabe
  // interpretar como "mineracao E, dentro dela, este canal real".
  // 'anuncio' segue o mesmo padrão com 'anuncio_meta_ads'/'anuncio_google_ads'.
  const effectiveChannelParam = fixedChannel
    ? 'instagram_direct'
    : channelFilter === 'mineracao' && mineracaoSubFilter !== 'all'
      ? `mineracao_${mineracaoSubFilter}`
      : channelFilter === 'anuncio' && anuncioSubFilter !== 'all'
      ? `anuncio_${anuncioSubFilter}`
      : channelFilter

  useEffect(() => {
    const timeout = setTimeout(() => setDebouncedSearch(search.trim()), 300)
    return () => clearTimeout(timeout)
  }, [search])

  const fetchPage = useCallback(
    async ({
      silent = true,
      cursor = null,
      append = false,
      merge = false,
    }: { silent?: boolean; cursor?: string | null; append?: boolean; merge?: boolean } = {}) => {
      const requestId = ++requestSequence.current
      requestAbort.current?.abort()
      const controller = new AbortController()
      requestAbort.current = controller
      const timeout = setTimeout(() => controller.abort(), 12_000)
      if (!silent) setRefreshing(true)
      if (append) setLoadingMore(true)
      try {
        const params = new URLSearchParams()
        if (effectiveChannelParam !== 'all') params.set('channel', effectiveChannelParam)
        if (sourceFilter) params.set('source', sourceFilter)
        if (statusFilter !== 'all') params.set('status', statusFilter)
        if (debouncedSearch) params.set('q', debouncedSearch)
        if (cursor) params.set('cursor', cursor)
        const qs = params.toString()
        const res = await fetch(`/api/inbox${qs ? `?${qs}` : ''}`, { cache: 'no-store', signal: controller.signal })
        if (requestId !== requestSequence.current) return
        const data: InboxPage = await readInboxResponse(res)
        setLoadedSearch(debouncedSearch)
        const mode = append ? 'append' : merge ? 'poll' : 'replace'
        setConvs(current => mergeInboxPage(current, data.conversations, mode))
        if (!merge) {
          setNextCursor(data.nextCursor)
          setHasMore(data.hasMore)
        }
        setError(null)
      } catch (error) {
        if (requestId !== requestSequence.current) return
        setError(inboxClientErrorMessage(error))
      } finally {
        clearTimeout(timeout)
        if (requestId === requestSequence.current) setInitialLoading(false)
        if (!silent) setRefreshing(false)
        if (append) setLoadingMore(false)
      }
    },
    [debouncedSearch, effectiveChannelParam, sourceFilter, statusFilter]
  )

  const refresh = useCallback((silent = true) => fetchPage({ silent }), [fetchPage])
  const loadMore = useCallback(() => {
    if (nextCursor && !loadingMore) fetchPage({ cursor: nextCursor, append: true })
  }, [fetchPage, loadingMore, nextCursor])

  // Refetch imediato ao trocar de aba (não espera o poll de 15s). A carga
  // inicial do Inbox geral vem sem filtros de query; a da área dedicada já
  // chega filtrada pelo transporte Instagram. Um source no deep link exige
  // refetch também na área dedicada, pois o Server Component não recebe a URL.
  const didMountRef = useRef(false)
  const hasDeepLinkFilterRef = useRef(Boolean(sourceFilter) || (!fixedChannel && initialChannelFilter !== 'all'))
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true
      if (!hasDeepLinkFilterRef.current) return
    }
    refresh(true)
  }, [refresh, sourceFilter])

  useEffect(() => {
    let timer: NodeJS.Timeout | null = null

    const startPolling = () => {
      if (timer) clearInterval(timer)
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
          fetchPage({ merge: true })
        }
      }, CONVERSATION_LIST_POLL_MS)
    }

    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        fetchPage({ merge: true })
      }
    }

    const firstRefresh = setTimeout(() => fetchPage({ merge: true }), 0)
    startPolling()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility)
    }
    return () => {
      clearTimeout(firstRefresh)
      if (timer) clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility)
      }
    }
  }, [fetchPage])

  // Contagem por aba: vem de /api/inbox/counts (COUNT real no banco, empresa
  // inteira). O cálculo local abaixo é só o palpite inicial antes do fetch
  // responder (evita "0" piscando na primeira renderização); depois disso
  // quem manda é sempre a resposta do endpoint, nunca o array já cortado em
  // 200 e filtrado por canal, que mostraria só o total daquele canal e
  // zeraria os outros.
  const [counts, setCounts] = useState(() => {
    const initialCounts = {
      all: initial.length,
      whatsapp: 0,
      instagram: 0,
      email: 0,
      mineracao: 0,
      mineracaoEmail: 0,
      mineracaoWhatsapp: 0,
      mineracaoInstagram: 0,
      anuncio: 0,
      anuncioMetaAds: 0,
      anuncioGoogleAds: 0,
    }
    initial.forEach(c => {
      const { isInstagram, isEmail, isMineracao, isAnuncio, isWhatsapp } = classifyChannel(c)
      if (isInstagram) initialCounts.instagram++
      else if (isEmail) initialCounts.email++
      else if (isMineracao) {
        initialCounts.mineracao++
        const sub = classifyMineracaoSubchannel(c)
        if (sub === 'email') initialCounts.mineracaoEmail++
        else if (sub === 'instagram') initialCounts.mineracaoInstagram++
        else initialCounts.mineracaoWhatsapp++
      } else if (isAnuncio) {
        initialCounts.anuncio++
        const sub = classifyAnuncioSubcategory(c)
        if (sub === 'google_ads') initialCounts.anuncioGoogleAds++
        else initialCounts.anuncioMetaAds++
      } else if (isWhatsapp) initialCounts.whatsapp++
    })
    return initialCounts
  })

  const fetchCounts = useCallback(async () => {
    try {
      const qs = sourceFilter ? `?source=${encodeURIComponent(sourceFilter)}` : ''
      const res = await fetch(`/api/inbox/counts${qs}`, { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        setCounts(data)
      }
    } catch {
      // mantém a última contagem conhecida (calculada localmente na primeira carga)
    }
  }, [sourceFilter])

  useEffect(() => {
    fetchCounts() // eslint-disable-line react-hooks/set-state-in-effect -- fetch assíncrono, setState só corre depois do await, não durante o corpo do effect
    let timer: NodeJS.Timeout | null = null

    const startPolling = () => {
      if (timer) clearInterval(timer)
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
          fetchCounts()
        }
      }, CONVERSATION_COUNTS_POLL_MS)
    }

    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        fetchCounts()
      }
    }

    startPolling()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility)
    }
    return () => {
      if (timer) clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility)
      }
    }
  }, [fetchCounts])

  // Troca de aba principal: sair de "Mineração" limpa o sub-filtro de canal
  // real (senão o usuário voltaria pra "WhatsApp", por exemplo, com um
  // sub-filtro fantasma que não se aplica mais a nenhuma aba visível).
  const selectChannelFilter = useCallback((next: ChannelFilter) => {
    setChannelFilter(next)
    if (next !== 'mineracao') setMineracaoSubFilter('all')
    if (next !== 'anuncio') setAnuncioSubFilter('all')
  }, [])

  const clearSourceFilter = useCallback(() => {
    const params = new URLSearchParams(searchParams.toString())
    params.delete('source')
    const qs = params.toString()
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
  }, [pathname, router, searchParams])

  const activeId = pathname.split(`${basePath}/`)[1]?.split('/')[0] || ''

  const filtered = useMemo(() => {
    return convs.filter(c => {
      // 0. Filtro por origem recebido via /inbox?source=...
      if (!matchesInboxSourceFilter(c, sourceFilter)) return false

      // 1. Filtro por canal
      if (fixedChannel) {
        if (!isInstagramDelivery(c)) return false
      } else if (channelFilter !== 'all') {
        const { isInstagram, isEmail, isMineracao, isAnuncio, isWhatsapp } = classifyChannel(c)
        if (channelFilter === 'instagram' && !isInstagram) return false
        if (channelFilter === 'email' && !isEmail) return false
        if (channelFilter === 'mineracao') {
          if (!isMineracao) return false
          // 1b. Dentro de mineração, sub-filtro pelo canal REAL de contato.
          if (mineracaoSubFilter !== 'all' && classifyMineracaoSubchannel(c) !== mineracaoSubFilter) return false
        }
        if (channelFilter === 'anuncio') {
          if (!isAnuncio) return false
          if (anuncioSubFilter !== 'all' && classifyAnuncioSubcategory(c) !== anuncioSubFilter) return false
        }
        if (channelFilter === 'whatsapp' && !isWhatsapp) return false
      }

      // 2. Filtro por status do bot / leitura
      if (statusFilter === 'paused' && !c.botPaused) return false
      if (statusFilter === 'active' && c.botPaused) return false
      if (statusFilter === 'unread' && (!c.unread || c.unread === 0)) return false

      // 3. Busca por texto
      if (!search.trim()) return true
      const q = search.trim().toLowerCase()
      return (
        c.name?.toLowerCase().includes(q) ||
        matchesPhoneSearch(c.phone, q) ||
        c.email?.toLowerCase().includes(q) ||
        c.productName?.toLowerCase().includes(q) ||
        c.lastMessage?.toLowerCase().includes(q) ||
        (loadedSearch === search.trim() && Boolean(c.matchedMessageId || c.matchedSnippet))
      )
    })
  }, [convs, sourceFilter, fixedChannel, channelFilter, mineracaoSubFilter, anuncioSubFilter, statusFilter, search, loadedSearch])

  const filtersActive = (!fixedChannel && channelFilter !== 'all') || statusFilter !== 'all' || Boolean(sourceFilter)

  return (
    <aside
      aria-label={title}
      className={cn(
        'studio-conversation-list h-full min-h-0 min-w-0 w-full shrink-0 flex-col overflow-hidden border-r border-line-subtle bg-surface-panel lg:w-[clamp(268px,22vw,344px)]',
        activeId ? 'hidden lg:flex' : 'flex'
      )}
    >
      <div className="studio-conversation-list-header shrink-0 overflow-y-auto overscroll-contain border-b border-line-subtle">
        <div className="flex items-center gap-1">
          <h2 className="min-w-0 truncate text-h3 text-fg" title={title}>{title}</h2>
          <span className="mr-auto rounded-full bg-surface-inset px-2 py-0.5 font-mono text-micro text-fg-subtle" aria-label={`${filtered.length} conversas na lista`}>
            {filtered.length}
          </span>
          <button
            type="button"
            aria-expanded={filtersOpen}
            aria-controls="conversation-filters"
            onClick={() => setFiltersOpen(!filtersOpen)}
            className={cn('focus-ring inline-flex min-h-11 items-center gap-1 rounded-lg px-2 text-micro font-semibold hover:bg-surface-inset', filtersActive ? 'text-brand-ink' : 'text-fg-muted')}
          >
            <SlidersHorizontal size={15} /> {filtersActive ? 'Filtros ativos' : 'Filtros'}
          </button>
          <button
            onClick={() => refresh(false)}
            disabled={refreshing}
            title="Atualizar conversas"
            aria-label="Atualizar conversas"
            className="focus-ring flex size-11 shrink-0 items-center justify-center rounded-lg text-fg-subtle hover:bg-surface-inset hover:text-fg disabled:opacity-40"
          >
            <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
          </button>
        </div>
        <div className="relative">
          <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-subtle" />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            aria-label="Buscar conversas"
            placeholder="Buscar conversas"
            className="focus-ring h-11 w-full rounded-xl border border-line-subtle bg-surface-inset pl-10 pr-11 text-base text-fg placeholder:text-fg-subtle lg:text-sm"
          />
          {search && (
            <button
              type="button"
              aria-label="Limpar busca"
              onClick={() => setSearch('')}
              className="focus-ring absolute inset-y-0 right-0 grid w-11 place-items-center rounded-lg text-fg-subtle hover:text-fg"
            >
              <X size={15} />
            </button>
          )}
        </div>
        <div id="conversation-filters" hidden={!filtersOpen}>
          <div className="studio-list-filters">
            {!fixedChannel && (
              <label>Canal da conversa
                <select aria-label="Canal da conversa" value={channelFilter} onChange={e => selectChannelFilter(e.target.value as ChannelFilter)}>
                  <option value="all">Todos ({counts.all})</option>
                  {isInboxChannelAvailable('whatsapp', activeConnections) && <option value="whatsapp">WhatsApp ({counts.whatsapp})</option>}
                  {isInboxChannelAvailable('email', activeConnections) && <option value="email">E-mail ({counts.email})</option>}
                  {isInboxChannelAvailable('instagram', activeConnections) && <option value="instagram">Instagram ({counts.instagram})</option>}
                  {isInboxChannelAvailable('mineracao', activeConnections) && <option value="mineracao">Mineração ({counts.mineracao})</option>}
                  <option value="anuncio">Anúncio ({counts.anuncio})</option>
                </select>
              </label>
            )}
            <label>Status
              <select aria-label="Status" value={statusFilter} onChange={e => setStatusFilter(e.target.value as StatusFilter)}>
                <option value="all">Todos</option>
                <option value="paused">Pausados</option>
                <option value="active">Bot ativo</option>
                <option value="unread">Não lidos</option>
              </select>
            </label>
            {channelFilter === 'mineracao' && (
              <label>Contato minerado
                <select aria-label="Contato minerado" value={mineracaoSubFilter} onChange={e => setMineracaoSubFilter(e.target.value as MineracaoSubFilter)}>
                  <option value="all">Todos</option>
                  <option value="whatsapp">WhatsApp ({counts.mineracaoWhatsapp})</option>
                  <option value="email">E-mail ({counts.mineracaoEmail})</option>
                  {(mineracaoSubFilter === 'instagram' || counts.mineracaoInstagram > 0) && <option value="instagram">Instagram ({counts.mineracaoInstagram})</option>}
                </select>
              </label>
            )}
            {channelFilter === 'anuncio' && (
              <label>Origem paga
                <select aria-label="Origem paga" value={anuncioSubFilter} onChange={e => setAnuncioSubFilter(e.target.value as AnuncioSubFilter)}>
                  <option value="all">Todos</option>
                  <option value="meta_ads">Meta Ads ({counts.anuncioMetaAds})</option>
                  <option value="google_ads">Google Ads ({counts.anuncioGoogleAds})</option>
                </select>
              </label>
            )}
          </div>
          {sourceFilter && (
            <div className="flex items-center justify-between gap-2 rounded-lg bg-brand-glow pl-2 text-micro text-brand-ink">
              <span className="truncate" title={sourceFilter}>Origem: {sourceFilter}</span>
              <button type="button" onClick={clearSourceFilter} aria-label="Limpar filtro de origem" className="focus-ring grid size-11 shrink-0 place-items-center">
                <X size={15} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Banner de Erro de Conexão com o Banco de Dados */}
      {error && (
        <div className="mx-2 mb-2 p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-400 text-xs flex items-center justify-between">
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertCircle size={14} className="shrink-0" />
            <span className="truncate">{error}</span>
          </div>
          <button
            type="button"
            onClick={() => refresh(false)}
            className="text-micro font-bold underline shrink-0 hover:text-rose-300 cursor-pointer ml-2"
          >
            Tentar de novo
          </button>
        </div>
      )}

      {/* Lista de Conversas com Scroll */}
      <div aria-label="Lista de conversas" role="region" tabIndex={0} className="scroll-thin min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-2">
        {initialLoading ? (
          <div role="status" className="flex flex-col gap-2 px-2 py-4">
            <span className="text-micro font-semibold text-fg-muted">Carregando conversas…</span>
            {[0, 1, 2].map(item => <div key={item} className="skeleton h-20 w-full rounded-xl" />)}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-16 text-fg-faint text-center px-4">
            <MessageSquare size={28} className="opacity-40" />
            <p className="text-body font-semibold text-fg-muted">Nenhuma conversa encontrada</p>
            <p className="text-micro text-fg-subtle">
              {search || sourceFilter || channelFilter !== 'all' || statusFilter !== 'all'
                ? 'Tente ajustar os filtros ou termo de busca acima.'
                : 'Novos leads e mensagens recebidas aparecerão aqui em tempo real.'}
            </p>
          </div>
        ) : (
          <>
          {filtered.map(conv => {
            const isActive = String(conv.id) === activeId
            const displayName = conv.name || conv.phone
            const initials = displayName.split(' ').slice(0, 2).map(n => n[0]).join('').toUpperCase()
            const timeInfo = formatMessageTimestamp(conv.lastMessageAt || conv.createdAt)

            const href = conv.matchedMessageId
              ? `${basePath}/${conv.id}?aroundMessageId=${conv.matchedMessageId}${sourceFilter ? `&source=${encodeURIComponent(sourceFilter)}` : ''}`
              : sourceFilter
              ? `${basePath}/${conv.id}?source=${encodeURIComponent(sourceFilter)}`
              : `${basePath}/${conv.id}`

            return (
              <Link
                key={conv.id}
                href={href}
                aria-current={isActive ? 'page' : undefined}
                scroll={false}
                className="focus-ring block rounded-xl"
              >
                <div
                  className={cn(
                    'studio-conversation-item relative flex flex-col gap-1.5 rounded-xl p-2.5 transition-all cursor-pointer border',
                    isActive
                      ? 'is-active bg-surface-raised border-brand-solid/40 shadow-xs'
                      : 'border-transparent hover:border-line-subtle hover:bg-surface-inset/70'
                  )}
                >
                  {/* Linha 1: Nome, Hora do Último Envio e Ícone do Canal */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="studio-conversation-avatar flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-inset border border-line-subtle text-[11px] font-bold text-fg-muted">
                        {initials}
                      </div>
                      <span className="truncate text-body font-semibold text-fg leading-tight">
                        {displayName}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <ChannelIcon channel={conv.channel} size={13} />
                      {timeInfo.time ? (
                        <span suppressHydrationWarning className="text-[11px] text-fg-subtle font-mono font-medium" title={timeInfo.full}>
                          {timeInfo.time}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  {/* Linha 2: Badges de Origem, Janela Meta (24h/72h) e Status do Bot */}
                  <div className="flex flex-wrap items-center gap-1">
                    <PlatformBadge
                      origins={conv.allOrigins}
                      platform={conv.platform}
                      trackingSource={conv.trackingSource}
                      eventType={conv.eventType}
                    />
                    <MetaWindowBadge lead={conv} />
                    <EmailEngagementBadge engagement={conv.emailEngagement} />
                    {conv.botPaused && (
                      <BotStatusPill paused={true} compact />
                    )}
                    {conv.unread > 0 && (
                      <span className="ml-auto inline-flex items-center justify-center bg-brand-solid text-on-accent text-[10px] font-bold h-4 min-w-4 px-1 rounded-full">
                        {conv.unread}
                      </span>
                    )}
                  </div>

                  {/* Linha 3: Prévia da última mensagem e tempo relativo */}
                  <div className="text-micro text-fg-subtle truncate flex items-center justify-between gap-2">
                    <div className="truncate flex items-center gap-1 min-w-0">
                      {conv.lastDirection === 'outbound' && (
                        <span className="text-fg-faint shrink-0 font-semibold">Você:</span>
                      )}
                      <span className="truncate">{conv.lastMessage || 'Conversa iniciada'}</span>
                    </div>
                    {timeInfo.relative && timeInfo.relative !== 'agora' && (
                      <span suppressHydrationWarning className="text-[10px] text-fg-faint shrink-0 font-mono">
                        {timeInfo.relative}
                      </span>
                    )}
                  </div>

                  {/* SAC Lote 1: Trecho seguro encontrado na busca textual */}
                  {conv.matchedSnippet && (
                    <div className="text-[11px] text-brand-ink bg-brand-glow px-2 py-0.5 rounded border border-brand-solid/20 flex items-center gap-1.5 truncate mt-0.5" title={conv.matchedSnippet}>
                      <Search size={10} className="shrink-0" />
                      <span className="truncate font-medium">Busca: “{conv.matchedSnippet}”</span>
                    </div>
                  )}
                </div>
              </Link>
            )
          })}
          {hasMore && (
            <button
              type="button"
              onClick={loadMore}
              disabled={loadingMore}
              className="focus-ring mt-2 flex h-9 w-full items-center justify-center rounded-xl border border-line-subtle bg-surface-inset text-micro font-bold text-fg-muted transition-colors hover:bg-surface-raised hover:text-fg disabled:cursor-wait disabled:opacity-60"
            >
              {loadingMore ? 'Carregando…' : 'Carregar mais conversas'}
            </button>
          )}
          </>
        )}
      </div>
    </aside>
  )
}
