// Fatia 3.1 (fatia 3 corrigida + 1.3): gravação do card do Kanban só com os
// campos editados e a versão, posição do resumo do selo, nova tentativa,
// Copiar WhatsApp só com telefone válido, lista de Leads sem resposta antiga,
// e o ChatWindow acompanhando etapa e origem gravadas.
// Uso: node --experimental-test-module-mocks --import tsx --test scripts/crm-sac-f31.test.tsx
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

type MockModuleFn = (specifier: string, options: { namedExports: Record<string, unknown> }) => void
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule('next/navigation', { namedExports: { useRouter: () => ({ refresh() {}, push() {} }), usePathname: () => '/pipeline', useSearchParams: () => new URLSearchParams() } })

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

const LEAD = {
  id: 7, name: 'Bruna', phone: '5511988887777', email: null, company: null, notes: null, productName: null, productValue: 12345,
  eventType: 'atendimento', status: 'pending', stage: 'novo_contato', trackingSource: null, followUpDate: null, followUpNote: null,
  responsibleAgent: null, contextVersion: 4,
}

test('[1] Kanban manda só o que foi editado, com a versão; sem edição não grava', async () => {
  const { kanbanFormFromLead, kanbanDirtyFields, kanbanPatchBody } = await import('../src/components/pipeline/kanban-card-save')
  const original = kanbanFormFromLead(LEAD as never)
  assert.equal(original.productValue, '123,45')
  assert.equal(original.trackingSource, '', 'sem origem não vira "Meta Ads"')
  // Só Observações: a etapa NÃO vai no corpo (antes ia tudo, e a etapa velha sobrescrevia a da conversa).
  const notesOnly = { ...original, notes: 'ligar à tarde' }
  const dirty = kanbanDirtyFields(original, notesOnly)
  assert.deepEqual(dirty, ['notes'])
  assert.deepEqual(kanbanPatchBody(notesOnly, dirty, 4), { expectedContextVersion: 4, notes: 'ligar à tarde' })
  // Espaço nas pontas não é edição.
  assert.deepEqual(kanbanDirtyFields(original, { ...original, name: '  Bruna ' }), [])
  // Valor, data e etapa convertidos como a rota espera.
  const edited = { ...original, productValue: '1.500,00', followUpDate: '2026-12-20', stage: 'agendado', company: '' }
  const body = kanbanPatchBody(edited, kanbanDirtyFields(original, edited), 4)
  assert.deepEqual(body, { expectedContextVersion: 4, productValue: 150000, stage: 'agendado', followUpDate: '2026-12-20T15:00:00.000Z' })
})

test('[1] 409: card recarregado mantém o que a pessoa editou e pega o resto do servidor', async () => {
  const { kanbanFormFromLead, rebaseKanbanForm, kanbanLeadFromRow, applyKanbanEdits } = await import('../src/components/pipeline/kanban-card-save')
  const original = kanbanFormFromLead(LEAD as never)
  const edited = { ...original, notes: 'minha nota' }
  const fresh = kanbanLeadFromRow({ ...LEAD, pipelineStage: 'agendado', contextVersion: 5, rawPayload: null, followUpDate: '2026-12-20T15:00:00.000Z' } as never)
  assert.equal(fresh.stage, 'agendado')
  assert.equal(fresh.contextVersion, 5)
  const rebased = rebaseKanbanForm(kanbanFormFromLead(fresh), edited, ['notes'])
  assert.equal(rebased.stage, 'agendado', 'etapa salva na conversa aparece')
  assert.equal(rebased.notes, 'minha nota', 'edição local não se perde')
  assert.equal(rebased.followUpDate, '2026-12-20')
  // Etapa inferida igual à da página (compra aprovada sem pipeline_stage = fechado).
  assert.equal(kanbanLeadFromRow({ ...LEAD, pipelineStage: null, eventType: 'compra_aprovada' } as never).stage, 'fechado')
  // Otimista: só os campos editados mudam no card.
  const card = applyKanbanEdits(LEAD as never, edited, ['notes'])
  assert.equal(card.notes, 'minha nota')
  assert.equal(card.stage, 'novo_contato')
})

test('[1] código do Kanban: versão no arrastar e no salvar; 409 recarrega o lead e avisa; colunas intactas', () => {
  const src = read('src/components/pipeline/kanban-board.tsx')
  assert.match(src, /body: JSON\.stringify\(\{ stage: newStage, expectedContextVersion: targetLead\.contextVersion \?\? 1 \}\)/)
  assert.match(src, /kanbanPatchBody\(edited, dirty, selectedLead\.contextVersion \?\? 1\)/)
  assert.equal(src.match(/res\.status === 409/g)?.length, 2)
  assert.match(src, /fetch\(`\/api\/leads\/\$\{leadId\}`, \{ cache: 'no-store' \}\)/)
  assert.match(src, /router\.refresh\(\)\n\s+return fresh/)
  assert.match(src, /data-testid="kanban-conflict"/)
  // Salvamento de colunas continua o mesmo caminho atômico.
  assert.match(src, /savePipelineColumns/)
  const page = read('src/app/(dashboard)/pipeline/page.tsx')
  assert.match(page, /rawLeads\.map\(lead => kanbanLeadFromRow\(\{ \.\.\.lead, adOrigin: adOrigins\.get\(lead\.id\) \}\)\)/)
  const save = read('src/components/pipeline/kanban-card-save.ts')
  assert.match(save, /contextVersion: row\.contextVersion \?\? 1/)
})

test('[3] resumo do selo: abre para cima quando não cabe embaixo, com altura máxima', async () => {
  const { placeOriginPopover, POPOVER_COMFORT_HEIGHT } = await import('../src/components/pipeline/lead-card-tools')
  // Card perto do rodapé no celular 390x740 (caso do qa: abria em top=756).
  const low = placeOriginPopover({ top: 700, bottom: 724, left: 20 }, { width: 390, height: 740 })
  assert.equal(low.top, undefined)
  assert.equal(low.bottom, 740 - 700 + 4)
  assert.equal(low.maxHeight, 700 - 4 - 8)
  assert.ok(low.left >= 8 && low.left + low.width <= 390 - 8)
  // No alto da tela abre embaixo, limitado ao espaço até o rodapé.
  const high = placeOriginPopover({ top: 100, bottom: 124, left: 300 }, { width: 390, height: 740 })
  assert.equal(high.top, 128)
  assert.equal(high.maxHeight, 740 - 124 - 4 - 8)
  assert.equal(high.left, 390 - high.width - 8)
  // Pouco espaço nos dois lados: o maior, e o conteúdo rola por dentro.
  const tight = placeOriginPopover({ top: 150, bottom: 170, left: 10 }, { width: 390, height: 320 })
  assert.ok(tight.maxHeight < POPOVER_COMFORT_HEIGHT)
  const src = read('src/components/pipeline/lead-card-tools.tsx')
  assert.match(src, /overflow-y-auto/)
  assert.match(src, /if \(event\.target instanceof Node && pop\.current\?\.contains\(event\.target\)\) return/)
})

test('[4] selo: erro não fica para sempre (reabrir e "Tentar de novo" buscam de novo)', () => {
  const src = read('src/components/pipeline/lead-card-tools.tsx')
  assert.match(src, /if \(!state \|\| !state\.details \|\| state\.error\) await load\(\)/)
  assert.match(src, /data-testid="lead-origin-retry"/)
})

test('[6] Copiar WhatsApp só com telefone válido; botões com 36 px', async () => {
  const { phoneForCopy, CopyButton } = await import('../src/components/shared/copy-button')
  assert.equal(phoneForCopy('+55 (11) 98888-7777'), '5511988887777')
  assert.equal(phoneForCopy('ig_17841400000000000'), '', 'IGSID não vira telefone')
  assert.equal(phoneForCopy('fb:123456789012'), '')
  assert.equal(phoneForCopy('12345'), '', 'curto demais')
  assert.equal(phoneForCopy('1234567890123456'), '', 'longo demais')
  assert.equal(renderToStaticMarkup(<CopyButton compact value={phoneForCopy('ig_178414')} label="Copiar WhatsApp" />), '')
  const html = renderToStaticMarkup(<CopyButton compact value="5511988887777" label="Copiar WhatsApp" />)
  assert.match(html, /h-9 w-9/)
  const { KanbanBoard } = await import('../src/components/pipeline/kanban-board')
  const card = renderToStaticMarkup(<KanbanBoard initialLeads={[{ ...LEAD, phone: 'ig_17841400000000000', channel: 'instagram' } as never]} />)
  assert.ok(!card.includes('aria-label="Copiar WhatsApp"'))
  assert.ok(card.includes('aria-label="Copiar nome"'))
  assert.ok(!card.includes('wa.me/'), 'IGSID também não vira link "Zap"')
  const wa = renderToStaticMarkup(<KanbanBoard initialLeads={[LEAD as never]} />)
  assert.ok(wa.includes('href="https://wa.me/5511988887777"'))
})

test('[4] Leads: resposta antiga descartada (AbortController + id do pedido) e asOf nas páginas seguintes', () => {
  const page = read('src/app/(dashboard)/leads/page.tsx')
  assert.match(page, /listAbort\.current\?\.abort\(\)/)
  assert.match(page, /const seq = \+\+listSeq\.current/)
  assert.match(page, /if \(seq !== listSeq\.current\) return/)
  assert.match(page, /if \(pg > 0 && listAsOf\.current\) params\.set\('asOf', listAsOf\.current\)/)
  assert.match(page, /if \(pg === 0\) listAsOf\.current = res\.headers\.get\(LIST_AS_OF_HEADER\)/)
})

test('[5] ChatWindow: marca inicial pelas mensagens de abertura (0 → 1 revalida), etapa e origem gravadas acompanham o servidor', async () => {
  const { initialInboundMark, nextInboundMark, persistedStageChanged, originEditReducer } = await import('../src/lib/lead-origin-details')
  // 1.3a: abriu sem resposta do contato; a primeira resposta revalida.
  const mark = initialInboundMark([{ id: 3, direction: 'outbound' }])
  assert.equal(mark, 0)
  assert.deepEqual(nextInboundMark(mark, [{ id: 3, direction: 'outbound' }, { id: 9, direction: 'inbound' }]), { mark: 9, revalidate: true })
  assert.equal(initialInboundMark([{ id: 5, direction: 'inbound' }]), 5)
  assert.deepEqual(nextInboundMark(5, [{ id: 5, direction: 'inbound' }]), { mark: 5, revalidate: false })
  // Etapa gravada mudou (ex.: Kanban) = Histórico tem evento novo.
  assert.equal(persistedStageChanged('novo_contato', { pipelineStage: 'agendado' }), true)
  assert.equal(persistedStageChanged('agendado', { pipelineStage: 'agendado' }), false)
  assert.equal(persistedStageChanged('agendado', { name: 'x' } as never), false)
  // 1.3b: origem do servidor sincroniza o selo; edição local pendente vence.
  const idle = { value: null, previous: null, saving: false, refreshKey: 0 }
  assert.deepEqual(originEditReducer(idle, { type: 'server', value: 'meta_ads' }), { value: 'meta_ads', previous: null, saving: false, refreshKey: 1 })
  assert.equal(originEditReducer({ ...idle, value: 'meta_ads' }, { type: 'server', value: 'meta_ads' }).refreshKey, 0)
  const pending = { value: 'google_ads', previous: null, saving: true, refreshKey: 0 }
  assert.equal(originEditReducer(pending, { type: 'server', value: 'meta_ads' }), pending)
  const chat = read('src/components/inbox/ChatWindow.tsx')
  assert.match(chat, /useRef<number \| null>\(initialInboundMark\(initialMessages\)\)/)
  assert.match(chat, /const stageMoved = persistedStageChanged\(persistedStageRef\.current, incoming\)/)
  assert.match(chat, /dispatchOrigin\(\{ type: 'server', value: incoming\.trackingSource \?\? null \}\)/)
})

test('[2][6] Histórico: autor gravado com e-mail aparece como "Atendente"; auditActorName nunca devolve e-mail', async () => {
  const { auditActorName } = await import('../src/lib/pipeline-stage-audit')
  assert.equal(auditActorName('ana@example.com'), 'Atendente')
  assert.equal(auditActorName('  '), 'Atendente')
  assert.equal(auditActorName(null), 'Atendente')
  assert.equal(auditActorName('Ana Lima'), 'Ana Lima')
  const { buildLeadTimeline } = await import('../src/lib/lead-origin-details')
  const { items } = buildLeadTimeline({
    lead: { createdAt: '2026-12-01T10:00:00Z', originTitle: 'x', firstHumanMessageAt: null, firstHumanMessageChannel: null },
    messages: { firstInbound: null, firstOutbound: null }, activity: [], tags: [], conversions: [],
    auditEvents: [{ id: 1, type: 'pipeline_stage_changed', actorType: 'human', actorName: 'velho@example.com', payload: { fromLabel: 'A', toLabel: 'B', via: 'kanban', contextVersion: 2 }, occurredAt: '2026-12-02T10:00:00Z' }],
  } as never)
  assert.ok(items.some(i => i.title === 'Etapa: A → B (por Atendente)'))
  assert.ok(!JSON.stringify(items).includes('@'))
})
