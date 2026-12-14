import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { LeadOriginDetails } from '../src/lib/lead-origin-details'

const LEAD = { id: 73837, phone: '5511988887777', name: 'Maria Teste' }
const QUESTION = 'Qual é a sua dúvida?'
const ANSWER = 'Preço e duração.\nPrefiro à tarde.'
const ORIGIN: LeadOriginDetails = {
  leadId: LEAD.id,
  timelineTruncated: false,
  origin: {
    kind: 'ctwa',
    title: 'Anúncio no WhatsApp',
    paid: true,
    confirmedAdName: 'Vídeo de dezembro',
    creativeMedia: { mediaType: 'video', thumbnailUrl: 'https://scontent.xx.fbcdn.net/video.jpg' },
    rows: [
      { key: 'campaign', label: 'Campanha', value: 'Captação de dezembro' },
      { key: 'adset', label: 'Conjunto', value: 'Público local' },
      { key: 'ad', label: 'Anúncio / criativo', value: 'Vídeo de dezembro' },
    ],
    notes: [],
  },
  timeline: [
    { key: 'form-old', kind: 'formulario', title: 'Primeiro formulário enviado', at: '2026-12-01T13:00:00Z',
      answers: [{ label: 'Seu horário?', value: 'À noite' }, { label: QUESTION, value: ANSWER }] },
    { key: 'form-new', kind: 'formulario', title: 'Último formulário enviado', at: '2026-12-02T13:04:00Z', detail: 'Formulário do anúncio',
      answers: [{ label: QUESTION, value: ANSWER }, { label: 'Seu horário?', value: 'À tarde' }] },
    { key: 'lead-created', kind: 'entrada', title: 'Entrada no SAC', at: '2026-12-01T12:00:00Z' },
  ],
}

let details = ORIGIN
const requested: number[] = []

before(async () => {
  // O portal e a consulta no cliente não executam durante a renderização estática.
  const { CreativeMediaPreview } = await import('../src/components/inbox/LeadOrigin')
  const dialog = await import('../src/components/ui/dialog')
  type MockModuleFn = (specifier: string, options: { namedExports: Record<string, unknown> }) => void
  const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
  mockModule('../src/components/inbox/LeadOrigin.tsx', { namedExports: {
    CreativeMediaPreview,
    useLeadOrigin: (id: number) => {
      requested.push(id)
      return { details, loading: false, error: null, retry() {} }
    },
  } })
  mockModule('../src/components/ui/dialog.tsx', { namedExports: {
    ...dialog,
    DialogContent: ({ children }: React.PropsWithChildren) => <section>{children}</section>,
  } })
})

test('Formulário mostra cartões com perguntas e respostas deduplicadas, com o envio mais recente primeiro', async () => {
  const { formAnswersFromOrigin, LeadFormularioPanel } = await import('../src/components/leads/lead-dialog-sections')
  const answers = formAnswersFromOrigin(ORIGIN)
  assert.deepEqual(answers.map(answer => answer.value), [ANSWER, 'À tarde', 'À noite'])
  assert.equal(ORIGIN.timeline[0].key, 'form-old', 'preserva a ordem do histórico recebido')
  const html = renderToStaticMarkup(<LeadFormularioPanel answers={answers} />)
  assert.match(html, /<div class="rounded-lg border[^"]*"><dt class="[^"]*text-xs font-semibold[^"]*">Qual é a sua dúvida\?<\/dt><dd class="whitespace-pre-wrap[^"]*">Preço e duração\.\nPrefiro à tarde\.<\/dd><\/div>/)
  assert.match(renderToStaticMarkup(<LeadFormularioPanel answers={[]} />), /Nenhuma resposta de formulário registrada\./)
})

test('Histórico fica aberto com a origem no topo, miniatura, selo Pago, eventos e datas em pt-BR', async () => {
  const { LeadHistoricoTimeline } = await import('../src/components/leads/lead-dialog-sections')
  const retry = () => {}
  const html = renderToStaticMarkup(<LeadHistoricoTimeline state={{ details: ORIGIN, loading: false, error: null, retry }} />)
  assert.match(html, /<ol [^>]*class="[^"]*border-l-2[^"]*"><li [^>]*data-kind="origem"><span class="[^"]*bg-pink-500/)
  assert.ok(html.indexOf('Origem do lead') < html.indexOf('Primeiro formulário enviado'))
  assert.doesNotMatch(html, /<(details|summary)[ >]/)
  for (const value of ['Anúncio no WhatsApp', 'Pago', 'Captação de dezembro', 'Público local', 'Vídeo de dezembro', '02 de dezembro às 10:04', 'Formulário do anúncio']) {
    assert.ok(html.includes(value), value)
  }
  assert.match(html, /<img [^>]*alt="Miniatura do vídeo do anúncio"/)
  assert.match(renderToStaticMarkup(<LeadHistoricoTimeline state={{ details: null, loading: true, error: null, retry }} />), /Carregando histórico/)
  const failed = renderToStaticMarkup(<LeadHistoricoTimeline state={{ details: null, loading: false, error: 'Origem indisponível', retry }} />)
  assert.match(failed, /role="alert"[^>]*><p>Origem indisponível<\/p><button type="button"[^>]*>[\s\S]*Tentar de novo/)
})

test('EditLeadModal renderiza as abas Detalhes, Formulário e Histórico com Rastreio ao fim do formulário', async () => {
  const { EditLeadModal } = await import('../src/components/leads/EditLeadModal')
  const modal = <EditLeadModal lead={LEAD} open onOpenChange={() => {}} onSuccess={() => {}} />
  const html = renderToStaticMarkup(modal)
  assert.match(html, /role="tablist"[^>]*class="[^"]*overflow-x-auto/)
  for (const [id, label] of [['detalhes', 'Detalhes'], ['formulario', 'Formulário'], ['historico', 'Histórico']]) {
    assert.match(html, new RegExp(`data-testid="lead-dialog-tab-${id}"[^>]*>${label}<`))
  }
  assert.match(html, /<form id="edit-lead-form"[\s\S]*Observações Gerais do CRM[\s\S]*data-testid="lead-tracking"[\s\S]*>Rastreio<[^]*<\/form>/)
  assert.match(html, /form="edit-lead-form"[^>]*>[\s\S]*Salvar Alterações/)
  assert.deepEqual(requested, [LEAD.id])

  details = { ...ORIGIN, timeline: [{ ...ORIGIN.timeline[0], answers: [] }] }
  const withoutAnswers = renderToStaticMarkup(modal)
  assert.doesNotMatch(withoutAnswers, /lead-dialog-tab-formulario/)
  assert.match(withoutAnswers, /lead-dialog-tab-detalhes/)
  assert.match(withoutAnswers, /lead-dialog-tab-historico/)
})
