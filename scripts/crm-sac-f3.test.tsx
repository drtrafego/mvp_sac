// Fatia 3 (UI do CRM antigo dentro do SAC): card e diálogo do Kanban,
// ordenação e Copiar telefone em Leads, etapa na conversa, gaveta móvel e
// evento de etapa no Histórico.
// Uso: node --experimental-test-module-mocks --import tsx --test scripts/crm-sac-f3.test.tsx
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

type MockModuleFn = (specifier: string, options: { namedExports: Record<string, unknown> }) => void
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule('next/navigation', { namedExports: { useRouter: () => ({ refresh() {}, push() {} }), usePathname: () => '/pipeline', useSearchParams: () => new URLSearchParams() } })

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('[E] de/para da etapa: usa a etapa EFETIVA (inferida) e ignora gravação sem mudança', async () => {
  const { pipelineStageChange, stageLabel } = await import('../src/lib/pipeline-stage-audit')
  assert.deepEqual(pipelineStageChange({ pipelineStage: 'novo_contato' }, { pipelineStage: 'qualificado' }), { from: 'novo_contato', to: 'qualificado' })
  // Sem pipeline_stage gravado, o Kanban mostra "fechado" para compra aprovada: o "de" é esse.
  assert.deepEqual(pipelineStageChange({ pipelineStage: null, eventType: 'compra_aprovada' }, { pipelineStage: 'perdido' }), { from: 'fechado', to: 'perdido' })
  assert.equal(pipelineStageChange({ pipelineStage: 'qualificado' }, { pipelineStage: 'qualificado' }), null)
  assert.equal(pipelineStageChange({ pipelineStage: 'qualificado' }, { name: 'x' } as never), null)
  assert.equal(stageLabel('proposta', [{ id: 'proposta', label: 'Proposta Enviada', color: '#000' }]), 'Proposta Enviada')
  assert.equal(stageLabel('agendado', null), 'Agendado / Reserva')
  assert.equal(stageLabel('coluna_x', []), 'coluna_x')
})

test('[E] Histórico mostra o evento de etapa com de/para, autor e canal; não duplica o context_updated', async () => {
  const { buildLeadTimeline } = await import('../src/lib/lead-origin-details')
  const base = { lead: { createdAt: '2026-12-01T10:00:00Z', originTitle: 'x', firstHumanMessageAt: null, firstHumanMessageChannel: null }, messages: { firstInbound: null, firstOutbound: null }, activity: [], tags: [], conversions: [] }
  const { items } = buildLeadTimeline({
    ...base,
    auditEvents: [
      { id: 1, type: 'pipeline_stage_changed', actorType: 'human', actorName: 'Ana', payload: { from: 'novo_contato', to: 'qualificado', fromLabel: 'Novo Contato', toLabel: 'Qualificado', via: 'kanban' }, occurredAt: '2026-12-02T10:00:00Z' },
      { id: 2, type: 'pipeline_stage_changed', actorType: 'human', actorName: 'Bruno', payload: { from: 'qualificado', to: 'perdido', fromLabel: 'Qualificado', toLabel: 'Perdido', via: 'inbox', contextVersion: 7 }, occurredAt: '2026-12-03T10:00:00Z' },
      { id: 3, type: 'context_updated', actorType: 'human', actorName: 'Bruno', payload: { updatedFields: ['pipelineStage'], contextVersion: 7 }, occurredAt: '2026-12-03T10:00:01Z' },
      { id: 4, type: 'context_updated', actorType: 'human', actorName: 'Bruno', payload: { updatedFields: ['nextAction'], contextVersion: 8 }, occurredAt: '2026-12-03T10:00:02Z' },
      // Fatia 3.1: outra gravação só de etapa, 2 s depois, SEM evento de etapa da mesma versão: não some (antes a janela de 5 s escondia).
      { id: 5, type: 'context_updated', actorType: 'human', actorName: 'Caio', payload: { updatedFields: ['pipelineStage'], contextVersion: 9 }, occurredAt: '2026-12-03T10:00:03Z' },
    ],
  } as never)
  const stage = items.filter(i => i.kind === 'etapa')
  assert.deepEqual(stage.map(i => [i.title, i.detail]), [
    ['Etapa: Qualificado → Perdido (por Bruno)', 'Pela conversa (Inbox)'],
    ['Etapa: Novo Contato → Qualificado (por Ana)', 'Pelo Kanban'],
  ])
  assert.equal(items.filter(i => i.title.startsWith('Card de contexto atualizado')).length, 2, 'some só o context_updated da MESMA versão do evento de etapa')
})

test('[A/B] Copiar: só dígitos do telefone, sem lançar quando a área de transferência falha', async () => {
  const { copyToClipboard, phoneForCopy } = await import('../src/components/shared/copy-button')
  assert.equal(phoneForCopy('+55 (11) 98888-7777'), '5511988887777')
  const written: string[] = []
  assert.equal(await copyToClipboard(' Maria ', { writeText: async t => { written.push(t) } }), true)
  assert.deepEqual(written, ['Maria'])
  assert.equal(await copyToClipboard('x', { writeText: async () => { throw new Error('negado') } }), false)
  assert.equal(await copyToClipboard('   ', { writeText: async () => {} }), false)
  assert.equal(await copyToClipboard('x', undefined), false)
})

test('[B] ordenação: lista fechada validada, padrão igual ao de antes, clique alterna', async () => {
  const { parseLeadSort, nextLeadSort, DEFAULT_LEAD_SORT } = await import('../src/lib/lead-list-sort')
  assert.deepEqual(parseLeadSort(new URLSearchParams()), { ok: true, value: DEFAULT_LEAD_SORT })
  assert.deepEqual(parseLeadSort(new URLSearchParams('sort=last_contact&dir=asc')), { ok: true, value: { field: 'last_contact', dir: 'asc' } })
  for (const bad of ['sort=phone', 'sort=name;drop', 'dir=up', 'sort=created_at']) assert.equal(parseLeadSort(new URLSearchParams(bad)).ok, false, bad)
  assert.deepEqual(nextLeadSort(DEFAULT_LEAD_SORT, 'created'), { field: 'created', dir: 'asc' })
  assert.deepEqual(nextLeadSort(DEFAULT_LEAD_SORT, 'name'), { field: 'name', dir: 'asc' })
  assert.deepEqual(nextLeadSort({ field: 'name', dir: 'asc' }, 'name'), { field: 'name', dir: 'desc' })
  assert.deepEqual(nextLeadSort({ field: 'name', dir: 'asc' }, 'value'), { field: 'value', dir: 'desc' })
})

test('[D] gaveta móvel fecha ao tocar em link (inclusive a rota atual), não em botão de grupo nem em nova aba', async () => {
  const { shouldCloseDrawerOnClick } = await import('../src/components/layout/mobile-tabbar')
  const anchor = (target?: string) => ({ getAttribute: (n: string) => (n === 'target' ? target ?? null : null) })
  const el = (a: unknown) => ({ closest: (sel: string) => (sel === 'a[href]' ? a : null) }) as unknown as EventTarget
  assert.equal(shouldCloseDrawerOnClick({ target: el(anchor()), button: 0 }), true)
  assert.equal(shouldCloseDrawerOnClick({ target: el(anchor('_self')) }), true)
  assert.equal(shouldCloseDrawerOnClick({ target: el(null) }), false, 'botão de expandir grupo')
  assert.equal(shouldCloseDrawerOnClick({ target: el(anchor('_blank')) }), false)
  assert.equal(shouldCloseDrawerOnClick({ target: el(anchor()), ctrlKey: true }), false)
  assert.equal(shouldCloseDrawerOnClick({ target: el(anchor()), button: 1 }), false)
  const tabbar = read('src/components/layout/mobile-tabbar.tsx')
  assert.match(tabbar, /onClickCapture=\{event => \{ if \(shouldCloseDrawerOnClick\(event\)\) setOpen\(false\) \}\}/)
})

const LEAD = {
  id: 73837, name: 'Maria Teste', phone: '+55 11 98888-7777', email: 'maria@exemplo.com', company: 'Loja X', notes: 'Prefere tarde',
  productName: 'Mentoria', productValue: 45000, eventType: 'atendimento', platform: 'sac', status: null, stage: 'novo_contato',
  channel: 'whatsapp' as const, trackingSource: 'meta_ads', utmCampaign: null, utmContent: null,
}

test('[A] card do Kanban: copiar nome/WhatsApp/e-mail, selo clicável e atalho para a conversa no SAC', async () => {
  const { KanbanBoard } = await import('../src/components/pipeline/kanban-board')
  const html = renderToStaticMarkup(<KanbanBoard initialLeads={[LEAD]} />)
  assert.match(html, /data-testid="card-copy-actions"/)
  for (const label of ['Copiar nome', 'Copiar WhatsApp', 'Copiar e-mail']) assert.ok(html.includes(`aria-label="${label}"`), label)
  assert.match(html, /href="\/inbox\/73837"/)
  assert.match(html, /data-testid="lead-origin-badge"/)
  // Popover e histórico continuam sob demanda.
  assert.doesNotMatch(html, /lead-origin-popover/)
  // Lead sem e-mail não ganha botão vazio.
  const noEmail = renderToStaticMarkup(<KanbanBoard initialLeads={[{ ...LEAD, email: null }]} />)
  assert.ok(!noEmail.includes('aria-label="Copiar e-mail"'))
})

test('Kanban e Leads mostram os nomes confirmados com tooltip e omitem os campos ausentes', async () => {
  const { KanbanBoard } = await import('../src/components/pipeline/kanban-board')
  const { kanbanLeadFromRow } = await import('../src/components/pipeline/kanban-card-save')
  const { LeadAdOriginLines } = await import('../src/components/leads/lead-ad-origin')
  const { buildConfirmedLeadAdOrigin } = await import('../src/lib/lead-origin-details')
  const names = { campaign: 'Captação de dezembro', adset: 'Público da Serra', ad: 'IMG A time 11/12' }
  const metaAdId = '120000000000000001'
  const headline = 'Anúncio no Status'
  const adOrigin = buildConfirmedLeadAdOrigin({
    platform: 'sac', utmCampaign: names.campaign, adsetName: names.adset, adName: headline, metaAdId,
    metaFormId: null, metaLeadgenId: null, createdAt: '2026-12-12T10:00:00Z',
    acceptedReferralAt: '2026-12-12T10:00:00Z', acceptedReferralCreatedLead: true,
    storedReferral: { sourceId: metaAdId, adName: names.ad, resolvedAt: '2026-12-13T10:00:00Z', headline,
      campaignName: 'Campanha do referral', adsetName: 'Conjunto do referral', body: null, sourceUrl: null },
  })
  assert.deepEqual(adOrigin, names)
  const row = { ...LEAD, utmCampaign: 'utm-legada' }
  const lead = kanbanLeadFromRow({ ...row, adOrigin })
  assert.deepEqual(lead.adOrigin, adOrigin)
  const html = renderToStaticMarkup(<KanbanBoard initialLeads={[lead]} />)
  for (const [label, name] of [['Campanha', adOrigin.campaign], ['Conjunto', adOrigin.adset], ['Anúncio', adOrigin.ad]]) {
    assert.ok(html.includes(`${label}</dt><dd class="min-w-0 truncate" title="${name}">${name}</dd>`))
  }
  assert.equal(html.split(`title="${adOrigin.campaign}"`).length - 1, 2, 'campanha também no selo')
  assert.doesNotMatch(html, /utm-legada/)
  assert.doesNotMatch(html, /Anúncio no Status/)

  const withoutOrigin = renderToStaticMarkup(<KanbanBoard initialLeads={[kanbanLeadFromRow(row)]} />)
  assert.match(withoutOrigin, /title="utm-legada"/)
  assert.doesNotMatch(withoutOrigin, /<dl|Campanha<\/dt>/)
  assert.equal(renderToStaticMarkup(<LeadAdOriginLines origin={null} />), '')
  const partial = renderToStaticMarkup(<LeadAdOriginLines origin={{ ...adOrigin, campaign: null, adset: null }} />)
  assert.match(partial, /Anúncio<\/dt>/)
  assert.doesNotMatch(partial, /Campanha|Conjunto/)
  const leadsPage = read('src/app/(dashboard)/leads/page.tsx')
  assert.equal(leadsPage.match(/<LeadAdOriginLines origin=\{lead\.adOrigin\} \/>/g)?.length, 2, 'desktop e celular')
})

test('Pipeline cresce no main com snap horizontal no celular e alvos de arrastar nas colunas', async () => {
  const { KanbanBoard } = await import('../src/components/pipeline/kanban-board')
  const html = renderToStaticMarkup(<KanbanBoard initialLeads={[LEAD]} />)
  assert.match(html, /class="pipeline-scroll-chain [^"]*overflow-x-auto[^"]*max-sm:snap-x max-sm:snap-mandatory/)
  assert.match(html, /class="studio-pipeline-column [^"]*snap-start/)
  assert.doesNotMatch(html, /overflow-y-auto|h-full|dvh/)
  assert.match(html, /draggable="true"/)
  assert.match(read('src/components/pipeline/kanban-board.tsx'), /onDrop=\{\(\) => handleDrop\(stage\.id\)\}/)
  assert.doesNotMatch(read('src/app/(dashboard)/pipeline/page.tsx'), /h-full|dvh|overflow-hidden/)
  const css = read('src/app/globals.css')
  assert.doesNotMatch(css, /\.workspace-page\[data-page-mode=['"]board/)
  assert.match(css, /\.scroll-thin\.pipeline-scroll-chain \{[^}]*overscroll-behavior-y: auto/)
  assert.match(read('src/app/(dashboard)/layout.tsx'), /'flex-1 min-h-0 overflow-y-auto/)
})

test('[A] diálogo do Kanban abre o Histórico pelo selo e usa a origem compartilhada ao abrir', () => {
  const src = read('src/components/pipeline/kanban-board.tsx')
  assert.match(src, /onOpenHistory=\{\(\) => openEditModal\(lead, 'historico'\)\}/)
  assert.match(src, /tab === 'rastreio' \? 'detalhes' : tab/)
  assert.match(src, /<LeadDialogSections [^>]*leadId=\{selectedLead.id\} initialTab=\{initialDialogTab\}/)
  assert.match(src, /<form onSubmit=\{handleSaveModal\}[\s\S]*<LeadDialogOrigin state=\{origin\}>/)
  const sections = read('src/components/leads/lead-dialog-sections.tsx')
  assert.equal(sections.match(/useLeadOrigin\(leadId\)/g)?.length, 1)
  assert.match(sections, /<Tabs.Panel value="detalhes" keepMounted/)
  const save = read('src/components/pipeline/kanban-card-save.ts')
  assert.match(save, /'company', 'notes'/)
  assert.match(save, /trackingSource: lead\.trackingSource \|\| ''/)
  assert.doesNotMatch(src + save, /(setModalTrackingSource\(|trackingSource: )lead\.trackingSource \|\| 'Meta Ads'|useState<string>\('Meta Ads'\)/)
  assert.match(save, /company: row\.company \?\? null,\n\s+notes: row\.notes \?\? null,/)
  const tools = read('src/components/pipeline/lead-card-tools.tsx')
  assert.doesNotMatch(tools, /lead\.adName|metaAdId/)
  assert.match(tools, /if \(!state \|\| !state\.details \|\| state\.error\) await load\(\)/)
  const page = read('src/app/(dashboard)/pipeline/page.tsx')
  assert.match(page, /rawLeads\.map\(lead => kanbanLeadFromRow\(\{ \.\.\.lead, adOrigin: adOrigins\.get\(lead\.id\) \}\)\)/)
})

test('[B] Leads: cabeçalhos clicáveis com aria-sort, ordem enviada ao servidor e Copiar telefone na linha', () => {
  const page = read('src/app/(dashboard)/leads/page.tsx')
  for (const field of ['name', 'value', 'status', 'created', 'last_contact']) assert.match(page, new RegExp(`sort: '${field}'`))
  assert.match(page, /aria-sort=\{active/)
  assert.match(page, /params\.set\('sort', sort\.field\)/)
  assert.match(page, /const changeSort = \(field: LeadSortField\) => \{ setSort\(current => nextLeadSort\(current, field\)\); setPage\(0\) \}/)
  assert.match(page, /\n    sort,\n  \]\)/, 'fetchLeads depende da ordem')
  assert.equal(page.match(/<CopyButton [^>]*value=\{phoneForCopy\(lead\.phone\)\} label="Copiar telefone"/g)?.length, 2, 'desktop e celular')
  const route = read('src/app/api/leads/route.ts')
  assert.match(route, /if \(!sort\.ok\) return NextResponse\.json\(\{ error: sort\.error \}, \{ status: 400 \}\)/)
  assert.match(route, /\.orderBy\(\.\.\.leadOrderBy\(sort\.value\)\)/)
})

test('[C] conversa: seletor de Etapa em Dados da conversa usa a gravação versionada da aba Contexto', () => {
  const chat = read('src/components/inbox/ChatWindow.tsx')
  const i = chat.indexOf('data-testid="lead-stage-select"')
  assert.ok(i > 0)
  const block = chat.slice(i, i + 400)
  assert.match(block, /onChange=\{event => void changeSavedContext\('pipelineStage', event\.target\.value\)\}/)
  assert.ok(chat.indexOf('Dados da conversa') < i && i < chat.indexOf("sidePanelTab === 'context' && ("), 'fica no bloco Dados da conversa')
  assert.match(chat, /if \(fields\.has\('pipelineStage'\)\) setOriginRevalidate\(n => n \+ 1\)/, 'Histórico aberto mostra a mudança de etapa')
})
