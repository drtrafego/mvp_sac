'use client'

// Ferramentas do card e do diálogo do Kanban (fatia 3: "essa parte dos cards,
// copiar a parte do histórico lá do CRM"). Reaproveita a origem da fatia 1
// (/api/inbox/[leadId]/origin): o anúncio só aparece quando a regra de
// evidência da fatia 1 confirmou, nunca direto das colunas do lead.
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { Loader2, Megaphone, MessageSquareText } from 'lucide-react'
import { cn } from '@/lib/utils'
export { CopyButton, copyToClipboard, phoneForCopy } from '@/components/shared/copy-button'
import { CreativeMediaPreview, fetchLeadOrigin, useLeadOrigin, LeadOriginView } from '@/components/inbox/LeadOrigin'
import type { LeadOriginDetails, LeadOriginRow } from '@/lib/lead-origin-details'

export function OpenConversationLink({ leadId, compact = false }: { leadId: number; compact?: boolean }) {
  return (
    <Link
      href={`/inbox/${leadId}`}
      onClick={event => event.stopPropagation()}
      title="Abrir conversa no SAC"
      aria-label="Abrir conversa no SAC"
      data-testid="open-conversation"
      className={cn(
        'inline-flex items-center gap-1 rounded border border-brand-solid/25 bg-brand-glow/60 font-semibold text-brand-ink transition-colors hover:bg-brand-glow',
        compact ? 'px-1.5 py-0.5 text-[11px]' : 'min-h-9 px-3 text-[12px]',
      )}
    >
      <MessageSquareText size={compact ? 11 : 14} />
      {compact ? 'Conversa' : 'Abrir conversa'}
    </Link>
  )
}

/** Linhas do anúncio que o selo do card resume (na ordem). */
const AD_SUMMARY_KEYS = ['ad', 'campaign', 'adset', 'headline', 'ad_body', 'source_url']
/** Linhas do Rastreio (só leitura, vindas da integração). */
export const TRACKING_KEYS = ['campaign', 'adset', 'ad', 'headline', 'ad_body', 'source_url', 'placement', 'form_name', 'form', 'leadgen', 'landing', 'referrer', 'utms', 'gclid', 'platform', 'channel']

export function pickRows(details: LeadOriginDetails | null | undefined, keys: string[]): LeadOriginRow[] {
  const rows = Array.isArray(details?.origin?.rows) ? details.origin.rows : []
  return keys.flatMap(key => rows.filter(row => row && row.key === key))
}

/**
 * Selo de origem clicável do card: abre um resumo com o título da origem e o
 * anúncio confirmado. A busca só acontece ao abrir (nada por card na lista).
 */
export type PopoverPlacement = { left: number; width: number; maxHeight: number } & ({ top: number; bottom?: undefined } | { bottom: number; top?: undefined })

/** Altura que o resumo costuma ocupar (título, 3 a 5 linhas e o botão). */
export const POPOVER_COMFORT_HEIGHT = 260
const POPOVER_MARGIN = 8

/**
 * Onde abrir o resumo do selo: embaixo do selo se couber; senão do lado com
 * mais espaço (acima, crescendo para cima). A altura máxima é o espaço do lado
 * escolhido, e o conteúdo rola por dentro.
 */
export function placeOriginPopover(rect: { top: number; bottom: number; left: number }, viewport: { width: number; height: number }): PopoverPlacement {
  const width = Math.min(288, viewport.width - POPOVER_MARGIN * 2)
  const left = Math.max(POPOVER_MARGIN, Math.min(rect.left, viewport.width - width - POPOVER_MARGIN))
  const below = viewport.height - rect.bottom - 4 - POPOVER_MARGIN
  const above = rect.top - 4 - POPOVER_MARGIN
  if (below >= POPOVER_COMFORT_HEIGHT || below >= above) return { left, width, top: rect.bottom + 4, maxHeight: Math.max(96, below) }
  return { left, width, bottom: viewport.height - rect.top + 4, maxHeight: Math.max(96, above) }
}

export function LeadOriginBadgeButton({ leadId, children, onOpenHistory }: { leadId: number; children: React.ReactNode; onOpenHistory: () => void }) {
  // A coluna do Kanban rola sozinha (overflow): o resumo vai num portal com
  // posição fixa para não ser cortado pela coluna.
  const [anchor, setAnchor] = useState<PopoverPlacement | null>(null)
  const open = anchor !== null
  const setOpen = (value: boolean) => { if (!value) setAnchor(null) }
  const [state, setState] = useState<{ details: LeadOriginDetails | null; error: string | null } | null>(null)
  const requestRef = useRef(0)
  const box = useRef<HTMLDivElement>(null)
  const pop = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (box.current?.contains(target) || pop.current?.contains(target)) return
      setAnchor(null)
    }
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setAnchor(null) }
    // Rolar a página ou a coluna fecha (o selo saiu do lugar); rolar DENTRO do
    // resumo não fecha, senão o fim dele ficaria inalcançável.
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && pop.current?.contains(event.target)) return
      setAnchor(null)
    }
    const onResize = () => setAnchor(null)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); window.removeEventListener('scroll', onScroll, true); window.removeEventListener('resize', onResize) }
  }, [open])

  const toggle = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (open) { setAnchor(null); return }
    setAnchor(placeOriginPopover(event.currentTarget.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }))
    // Erro anterior não fica para sempre: reabrir busca de novo.
    // Toda reabertura revalida (3.2: a origem pode ter sido corrigida no card).
    // Com resumo já carregado, ele fica na tela durante a busca; erro na
    // revalidação não apaga um resumo válido. Erro anterior busca do zero.
    if (!state || !state.details || state.error) await load()
    else await load(true)
  }

  const load = async (keepDetails = false) => {
    const request = ++requestRef.current
    if (!keepDetails) setState(null)
    const next = await fetchLeadOrigin(leadId)
    if (request === requestRef.current && (!keepDetails || next.details)) setState(next)
  }

  const origin = state?.details?.origin
  const rows = pickRows(state?.details, AD_SUMMARY_KEYS)
  return (
    <div ref={box} className="relative" onClick={event => event.stopPropagation()}>
      <button type="button" onClick={toggle} aria-expanded={open} aria-haspopup="dialog" title="Ver origem do lead" data-testid="lead-origin-badge" className="rounded-full cursor-pointer focus-ring">
        {children}
      </button>
      {anchor && createPortal(
        <div ref={pop} role="dialog" aria-label="Origem do lead" data-testid="lead-origin-popover" onClick={event => event.stopPropagation()} data-placement={anchor.top !== undefined ? 'below' : 'above'} style={{ top: anchor.top, bottom: anchor.bottom, left: anchor.left, width: anchor.width, maxHeight: anchor.maxHeight }} className="fixed z-[9000] space-y-2 overflow-y-auto overscroll-contain rounded-xl border border-line-subtle bg-surface-panel p-3 text-micro shadow-2xl scroll-thin">
          {!state ? (
            <p className="flex items-center gap-1.5 text-fg-subtle"><Loader2 size={12} className="animate-spin" /> Carregando origem...</p>
          ) : !origin || state.error ? (
            <div className="space-y-1.5">
              <p className="text-fg-subtle">{state.error ?? 'Não foi possível carregar a origem do lead.'}</p>
              <button type="button" onClick={() => { void load() }} data-testid="lead-origin-retry" className="min-h-9 rounded-lg border border-line-subtle px-2 py-1 font-semibold text-fg hover:text-brand-ink cursor-pointer">Tentar de novo</button>
            </div>
          ) : (
            <>
              <p className="flex items-start gap-1.5 font-semibold text-fg"><Megaphone size={12} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-300" /><span className="break-words">{origin.title}</span></p>
              {rows.length > 0 ? (
                <dl className="space-y-1">
                  {rows.map(row => (
                    <div key={row.key}>
                      <dt className="text-[10px] uppercase tracking-wider text-fg-faint">{row.label}</dt>
                      <dd className="break-words text-fg">{row.value}</dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-fg-subtle">Sem anúncio confirmado para este lead.</p>
              )}
            </>
          )}
          <button type="button" onClick={() => { setOpen(false); onOpenHistory() }} className="min-h-9 w-full rounded-lg border border-line-subtle bg-surface-inset px-2 py-1.5 font-semibold text-fg hover:text-brand-ink cursor-pointer">
            Ver rastreio e histórico
          </button>
        </div>,
        document.body,
      )}
    </div>
  )
}

/**
 * Rastreio e Histórico do diálogo do Kanban: UMA busca por abertura de diálogo
 * (montado só quando a pessoa abre uma dessas abas), compartilhada pelas duas.
 */
export function LeadDialogOrigin({ leadId, tab }: { leadId: number; tab: 'rastreio' | 'historico' }) {
  const origin = useLeadOrigin(leadId)
  if (tab === 'historico') {
    return <LeadOriginView details={origin.details} loading={origin.loading} error={origin.error} onRetry={origin.retry} />
  }
  const rows = pickRows(origin.details, TRACKING_KEYS)
  return (
    <section aria-label="Rastreio da origem" data-testid="lead-tracking" className="space-y-2">
      {origin.loading && !origin.details ? (
        <p className="flex items-center gap-1.5 text-micro text-fg-subtle"><Loader2 size={12} className="animate-spin" /> Carregando rastreio...</p>
      ) : origin.error && !origin.details ? (
        <p className="text-micro text-fg-subtle">{origin.error} <button type="button" onClick={origin.retry} className="font-semibold text-brand-ink underline cursor-pointer">Tentar de novo</button></p>
      ) : (
        <>
          {origin.details?.origin?.title && <p className="text-body font-semibold text-fg">{origin.details.origin.title}</p>}
          {origin.details?.origin?.creativeMedia && (
            <div className="max-w-xs">
              <CreativeMediaPreview media={origin.details.origin.creativeMedia} />
            </div>
          )}
          {rows.length ? (
            <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {rows.map(row => (
                <div key={row.key} className="rounded-lg border border-line-subtle bg-surface-inset px-3 py-2">
                  <dt className="text-[10px] font-bold uppercase tracking-wider text-fg-faint">{row.label}</dt>
                  <dd className="break-words text-micro text-fg">
                    {row.href ? <a href={row.href} target="_blank" rel="noopener noreferrer" className="text-brand-ink underline">{row.value}</a> : row.value}
                  </dd>
                  {row.hint && <p className="mt-0.5 text-[10px] text-fg-subtle">{row.hint}</p>}
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-micro text-fg-subtle">Nenhum dado de campanha, anúncio, página ou UTM registrado para este lead.</p>
          )}
          <p className="text-[10px] text-fg-subtle">Campanha, anúncio, criativo, página e UTMs vêm da integração e ficam só para leitura. O anúncio só aparece quando a origem foi confirmada.</p>
        </>
      )}
    </section>
  )
}
