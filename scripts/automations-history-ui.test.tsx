import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  HISTORY_GRUPOS,
  type AutomationCounterDto,
  type AutomationHistoryItemDto,
  type AutomationHistoryResponse,
  type AutomationHistorySummaryDto,
} from '../src/lib/automations/history-types'
import { AutomationCounters } from '../src/components/automations/automation-counters'
import {
  AutomationHistoryView,
  hasActiveHistoryFilters,
  shouldShowHistoryEngineBanner,
} from '../src/components/automations/automation-history'
import { AutomationTabs } from '../src/components/automations/automation-tabs'
import {
  getSituacaoFilterCount,
  HistoryFilters,
} from '../src/components/automations/history-filters'
import {
  formatLoadedCountLabel,
  getEmptyHistoryMessage,
  HISTORY_FIXED_NOTE,
  HistoryList,
  HistoryStatusPill,
} from '../src/components/automations/history-list'
import {
  describeWhen,
  formatDateTimeBr,
  formatMessageMeta,
  GRUPO_ESTILO,
} from '../src/components/automations/history-style'
import { AutomationListCard } from '../src/components/automations/list-card'
import type { AutomationListItemDto } from '../src/components/automations/types'
import {
  buildHistoryUrl,
  canLoadMoreHistory,
  createInitialHistoryState,
  HISTORY_ERROR_CURSOR,
  HISTORY_ERROR_FORBIDDEN,
  HISTORY_ERROR_GENERIC,
  HISTORY_ERROR_NOT_FOUND,
  historyReducer,
  mapHistoryHttpError,
  type HistoryState,
} from '../src/components/automations/use-automation-history'

const noop = () => {}

function makeSummary(
  overrides: Partial<AutomationHistorySummaryDto> = {},
): AutomationHistorySummaryDto {
  return {
    agendadas: 10,
    enviadas: 33,
    canceladas: 9,
    canceladasPagou: 7,
    bloqueadas: 2,
    falhas: 1,
    total: 55,
    inscricoesAtivas: 4,
    ...overrides,
  }
}

function makeCounter(
  overrides: Partial<AutomationCounterDto> = {},
): AutomationCounterDto {
  return {
    automacaoId: 10,
    agendadas: 0,
    enviadas: 12,
    canceladas: 9,
    canceladasPagou: 7,
    bloqueadas: 0,
    falhas: 1,
    inscricoesAtivas: 4,
    ...overrides,
  }
}

function makeHistoryItem(
  overrides: Partial<AutomationHistoryItemDto> = {},
): AutomationHistoryItemDto {
  return {
    id: 101,
    inscricaoId: 50,
    grupo: 'cancelada',
    situacao: 'Cancelada porque pagou',
    motivo: 'A pessoa pagou, então as mensagens que ainda faltavam foram canceladas.',
    codigo: 'pagou',
    mensagem: {
      ordem: 3,
      tipo: 'modelo',
      modelo: 'boleto_lembrete_3',
    },
    contato: {
      nome: 'Maria S.',
      telefone: '(11) 9****-0001',
    },
    produto: 'Curso Exemplo',
    eventoEm: '2026-12-07T13:00:00.000Z',
    agendadaPara: '2026-12-07T13:30:00.000Z',
    enviadaEm: null,
    canceladaEm: '2026-12-07T14:00:00.000Z',
    ...overrides,
  }
}

function makeHistoryResponse(
  overrides: Partial<AutomationHistoryResponse> = {},
): AutomationHistoryResponse {
  return {
    automacao: {
      id: 7,
      nome: 'Recuperação de boleto',
      status: 'ativa',
    },
    motor: { estado: 'ligado' },
    filtros: {
      situacao: 'todas',
      periodo: '7d',
    },
    consultadoEm: '2026-12-07T15:00:00.000Z',
    itens: [makeHistoryItem()],
    temMais: false,
    proximoCursor: null,
    resumo: makeSummary(),
    ...overrides,
  }
}

function makeListItem(
  overrides: Partial<AutomationListItemDto> = {},
): AutomationListItemDto {
  return {
    id: 10,
    nome: 'Recuperação de boleto',
    status: 'ativa',
    plataforma: 'hotmart',
    evento: 'boleto_gerado',
    eventoRotulo: 'Boleto gerado',
    produtos: [{ id: 1, nome: 'Curso Exemplo' }],
    etapas: 3,
    resumoTempos: '30 min, 1 dia',
    erros: 0,
    avisos: 0,
    atualizadoEm: '2026-12-07T15:00:00.000Z',
    ...overrides,
  }
}

function extractButtonsHtml(html: string): string[] {
  return html.match(/<button\b[\s\S]*?<\/button>/g) ?? []
}

function extractLinksHtml(html: string): string[] {
  return html.match(/<a\b[\s\S]*?<\/a>/g) ?? []
}

function isButtonDisabled(buttonHtml: string): boolean {
  const openTagMatch = buttonHtml.match(/^<button\b[^>]*>/)
  if (!openTagMatch) return false
  const withoutClass = openTagMatch[0].replace(/\bclass="[^"]*"/, '')
  return /\sdisabled(?:=""|(?=\s|>))/.test(withoutClass)
}

function stripSvgElements(html: string): string {
  return html.replace(/<svg\b[\s\S]*?<\/svg>/g, '')
}

describe('HUI-1: AutomationTabs', () => {
  test('status rascunho retorna vazio', () => {
    const html = renderToStaticMarkup(
      <AutomationTabs automacaoId={7} atual="fluxo" status="rascunho" />,
    )
    assert.equal(html, '')
  })

  test('status ativa com atual historico mostra dois links com aria-current só em Histórico', () => {
    const html = renderToStaticMarkup(
      <AutomationTabs automacaoId={7} atual="historico" status="ativa" />,
    )
    assert.ok(html.includes('<nav'), 'deve renderizar elemento nav')
    assert.ok(
      html.includes('aria-label="Seções da automação"'),
      'nav deve ter aria-label acessível',
    )

    const links = extractLinksHtml(html)
    assert.equal(links.length, 2, 'deve renderizar exatamente 2 abas')

    const fluxoLink = links.find(link => link.includes('href="/automacoes/7"'))
    const historicoLink = links.find(link => link.includes('href="/automacoes/7/historico"'))
    assert.ok(fluxoLink, 'link Fluxo ausente')
    assert.ok(historicoLink, 'link Histórico ausente')

    assert.ok(!fluxoLink.includes('aria-current="page"'), 'Fluxo não deve ter aria-current')
    assert.ok(historicoLink.includes('aria-current="page"'), 'Histórico deve ter aria-current="page"')
    assert.ok(fluxoLink.includes('h-11'), 'aba Fluxo deve ter alvo h-11 no celular')
    assert.ok(historicoLink.includes('h-11'), 'aba Histórico deve ter alvo h-11 no celular')
  })

  test('status null também renderiza os dois links e atual fluxo marca Fluxo', () => {
    const html = renderToStaticMarkup(
      <AutomationTabs automacaoId={7} atual="fluxo" status={null} />,
    )
    const links = extractLinksHtml(html)
    assert.equal(links.length, 2)
    const fluxoLink = links.find(link => link.includes('href="/automacoes/7"'))
    const historicoLink = links.find(link => link.includes('href="/automacoes/7/historico"'))
    assert.ok(fluxoLink?.includes('aria-current="page"'))
    assert.ok(!historicoLink?.includes('aria-current="page"'))
  })
})

describe('HUI-2: HistoryFilters', () => {
  test('6 botões com aria-pressed só no ativo, contagens do resumo, select nativo e Atualizar', () => {
    const html = renderToStaticMarkup(
      <HistoryFilters
        situacao="enviada"
        periodo="7d"
        resumo={makeSummary()}
        desabilitado={false}
        onSituacao={noop}
        onPeriodo={noop}
        onAtualizar={noop}
        atualizando={false}
      />,
    )

    assert.ok(html.includes('role="group"'), 'filtros de situação devem usar role="group"')
    assert.ok(html.includes('aria-label="Filtrar por situação"'))

    const groupMatch = html.match(/<div[^>]*role="group"[^>]*>([\s\S]*?)<\/div>/)
    assert.ok(groupMatch, 'contêiner role="group" ausente')
    const filterButtons = extractButtonsHtml(groupMatch[1])
    assert.equal(filterButtons.length, 6, 'deve haver exatamente 6 botões de situação')

    const pressedTrue = filterButtons.filter(btn => btn.includes('aria-pressed="true"'))
    const pressedFalse = filterButtons.filter(btn => btn.includes('aria-pressed="false"'))
    assert.equal(pressedTrue.length, 1, 'somente o botão ativo deve ter aria-pressed="true"')
    assert.equal(pressedFalse.length, 5, 'os demais 5 botões devem ter aria-pressed="false"')
    assert.ok(pressedTrue[0].includes('Enviadas') && pressedTrue[0].includes('33'))

    for (const btn of filterButtons) {
      assert.ok(btn.includes('h-11'), `botão de filtro sem h-11: ${btn}`)
    }

    const labelMatch = html.match(/<label[^>]*\bfor="([^"]+)"[^>]*>Período<\/label>/)
    assert.ok(labelMatch, 'label de Período com atributo for ausente')
    const selectId = labelMatch[1]
    const escapedSelectId = selectId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    assert.match(
      html,
      new RegExp(`<select\\b[^>]*\\bid="${escapedSelectId}"`),
      'select nativo deve estar ligado ao id do label',
    )

    const expectedOptions = [
      ['1d', 'Últimas 24 horas'],
      ['7d', 'Últimos 7 dias'],
      ['30d', 'Últimos 30 dias'],
      ['90d', 'Últimos 90 dias'],
      ['tudo', 'Tudo'],
    ] as const
    for (const [value, label] of expectedOptions) {
      assert.match(
        html,
        new RegExp(`<option\\b[^>]*\\bvalue="${value}"[^>]*>${label}<\\/option>`),
        `opção de período ausente: ${value} (${label})`,
      )
    }

    const allButtons = extractButtonsHtml(html)
    const refreshBtn = allButtons.find(btn => btn.includes('>Atualizar<'))
    assert.ok(refreshBtn, 'botão Atualizar ausente')
    assert.ok(refreshBtn.includes('h-11'), 'botão Atualizar deve ter h-11')

    assert.equal(getSituacaoFilterCount('enviada', makeSummary()), 33)
    assert.equal(getSituacaoFilterCount('todas', makeSummary()), 55)
    assert.equal(getSituacaoFilterCount('enviada', null), null)
  })

  test('sem resumo não mostra números nos botões de situação', () => {
    const html = renderToStaticMarkup(
      <HistoryFilters
        situacao="todas"
        periodo="30d"
        resumo={null}
        desabilitado={false}
        onSituacao={noop}
        onPeriodo={noop}
        onAtualizar={noop}
        atualizando={false}
      />,
    )
    const groupMatch = html.match(/<div[^>]*role="group"[^>]*>([\s\S]*?)<\/div>/)
    assert.ok(groupMatch)
    const filterButtons = extractButtonsHtml(groupMatch[1])
    assert.equal(filterButtons.length, 6)
    for (const btn of filterButtons) {
      assert.ok(!/>\d+<\/span>/.test(btn), `não deveria exibir contagem sem resumo: ${btn}`)
    }
  })
})

describe('HUI-3: HistoryList estados carregando, erro e vazio', () => {
  test('estado carregando exibe role=status e texto sr-only', () => {
    const html = renderToStaticMarkup(
      <HistoryList
        itens={[]}
        fase="carregando"
        maisFase="ocioso"
        temMais={false}
        erro={null}
        filtrosAtivos={false}
        statusAutomacao="ativa"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    assert.ok(html.includes('role="status"'))
    assert.ok(html.includes('Carregando o histórico'))
  })

  test('estado erro exibe role=alert, mensagem e botão Tentar de novo', () => {
    const html = renderToStaticMarkup(
      <HistoryList
        itens={[]}
        fase="erro"
        maisFase="ocioso"
        temMais={false}
        erro={HISTORY_ERROR_GENERIC}
        filtrosAtivos={false}
        statusAutomacao="ativa"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    assert.ok(html.includes('role="alert"'))
    assert.ok(html.includes(HISTORY_ERROR_GENERIC))
    assert.ok(html.includes('Tentar de novo'))
  })

  test('estado vazio sem filtro exibe frase específica para ativa, rascunho e pausada', () => {
    const activeHtml = renderToStaticMarkup(
      <HistoryList
        itens={[]}
        fase="pronto"
        maisFase="ocioso"
        temMais={false}
        erro={null}
        filtrosAtivos={false}
        statusAutomacao="ativa"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    assert.ok(
      activeHtml.includes(
        'Nenhum envio ainda. Quando acontecer um evento que se encaixe nesta automação, ele aparece aqui.',
      ),
    )
    assert.ok(!activeHtml.includes('Limpar filtros'))

    const draftHtml = renderToStaticMarkup(
      <HistoryList
        itens={[]}
        fase="pronto"
        maisFase="ocioso"
        temMais={false}
        erro={null}
        filtrosAtivos={false}
        statusAutomacao="rascunho"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    assert.ok(draftHtml.includes('Esta automação ainda é um rascunho e não enviou nada.'))

    const pausedHtml = renderToStaticMarkup(
      <HistoryList
        itens={[]}
        fase="pronto"
        maisFase="ocioso"
        temMais={false}
        erro={null}
        filtrosAtivos={false}
        statusAutomacao="pausada"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    assert.ok(pausedHtml.includes('Esta automação não tem envios registrados neste período.'))

    assert.equal(
      getEmptyHistoryMessage('arquivada', false),
      'Esta automação não tem envios registrados neste período.',
    )
  })

  test('estado vazio com filtro exibe frase de filtros e botão Limpar filtros', () => {
    const html = renderToStaticMarkup(
      <HistoryList
        itens={[]}
        fase="pronto"
        maisFase="ocioso"
        temMais={false}
        erro={null}
        filtrosAtivos={true}
        statusAutomacao="ativa"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    assert.ok(html.includes('Nada encontrado com estes filtros.'))
    assert.ok(html.includes('Limpar filtros'))
  })
})

describe('HUI-4: HistoryList com itens (tabela, cartões, dados mascarados e acessibilidade)', () => {
  test('renderiza tabela hidden xl:table, cartões xl:hidden, colunas, time, Mensagem 3 e contato mascarado', () => {
    const item = makeHistoryItem({
      id: 201,
      grupo: 'cancelada',
      situacao: 'Cancelada porque pagou',
      motivo: 'A pessoa pagou, então as mensagens que ainda faltavam foram canceladas.',
      mensagem: { ordem: 3, tipo: 'modelo', modelo: 'boleto_3' },
      contato: { nome: 'Maria S.', telefone: '(11) 9****-0001' },
    })

    const html = renderToStaticMarkup(
      <HistoryList
        itens={[item]}
        fase="pronto"
        maisFase="ocioso"
        temMais={false}
        erro={null}
        filtrosAtivos={false}
        statusAutomacao="ativa"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )

    assert.match(
      html,
      /<table[^>]*class="[^"]*\bhidden\s+xl:table\b/,
      'tabela deve ficar escondida abaixo de xl (hidden xl:table)',
    )
    assert.ok(html.includes('xl:hidden'), 'cartões móveis devem aparecer abaixo de xl')
    assert.ok(
      html.includes('<caption class="sr-only">Histórico de envios da automação</caption>'),
      'tabela deve ter caption sr-only',
    )

    const columns = ['Situação', 'Mensagem', 'Contato', 'Produto', 'Evento', 'Envio', 'Motivo']
    for (const col of columns) {
      assert.match(
        html,
        new RegExp(`<th\\b[^>]*scope="col"[^>]*>${col}<\\/th>`),
        `coluna th scope="col" ausente: ${col}`,
      )
    }

    assert.match(html, /<time\b[^>]*\bdateTime="2026-12-07T13:00:00\.000Z"/)
    assert.match(html, /<time\b[^>]*\bdateTime="2026-12-07T14:00:00\.000Z"/)
    assert.ok(html.includes('Mensagem 3'))
    assert.ok(html.includes('Modelo boleto_3'))
    assert.ok(html.includes('(11) 9****-0001'))
    assert.ok(html.includes('Maria S.'))
    assert.ok(html.includes('Cancelada porque pagou'))
    assert.ok(
      html.includes('A pessoa pagou, então as mensagens que ainda faltavam foram canceladas.'),
    )
    assert.ok(html.includes(HISTORY_FIXED_NOTE), 'nota fixa de Brasília e eventos ignorados ausente')

    assert.ok(!html.includes('5511999990001'), 'telefone inteiro nunca pode aparecer')
    assert.ok(!html.includes('999990001'), 'sequência de dígitos do telefone não pode vazar')
    assert.ok(!/[\u2014\u2013]/.test(html), 'nenhum travessão permitido no HTML')
  })
})

describe('HUI-5: HistoryList rodapé e Carregar mais', () => {
  const twoItems = [
    makeHistoryItem({ id: 1, inscricaoId: 10 }),
    makeHistoryItem({ id: 2, inscricaoId: 10, grupo: 'enviada', situacao: 'Enviada, lida', motivo: null, enviadaEm: '2026-12-07T13:31:00.000Z', canceladaEm: null }),
  ]

  test('com temMais ocioso mostra botão Carregar mais habilitado e contagem em role=status', () => {
    const html = renderToStaticMarkup(
      <HistoryList
        itens={twoItems}
        fase="pronto"
        maisFase="ocioso"
        temMais={true}
        erro={null}
        filtrosAtivos={false}
        statusAutomacao="ativa"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    assert.match(html, /role="status"[^>]*>2 itens carregados</)
    const loadMoreBtn = extractButtonsHtml(html).find(btn => btn.includes('>Carregar mais<'))
    assert.ok(loadMoreBtn, 'botão Carregar mais ausente')
    assert.equal(isButtonDisabled(loadMoreBtn), false)
    assert.ok(loadMoreBtn.includes('h-11') && loadMoreBtn.includes('w-full'))
    assert.ok(!html.includes('Fim do histórico.'))
  })

  test('maisFase carregando desabilita botão e mostra Carregando...', () => {
    const html = renderToStaticMarkup(
      <HistoryList
        itens={twoItems}
        fase="pronto"
        maisFase="carregando"
        temMais={true}
        erro={null}
        filtrosAtivos={false}
        statusAutomacao="ativa"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    const loadingBtn = extractButtonsHtml(html).find(btn => btn.includes('Carregando...'))
    assert.ok(loadingBtn, 'botão Carregando... ausente')
    assert.equal(isButtonDisabled(loadingBtn), true, 'botão deve ficar desabilitado enquanto carrega')
  })

  test('maisFase erro mostra aviso role=alert, mantém itens e troca botão para Tentar de novo', () => {
    const html = renderToStaticMarkup(
      <HistoryList
        itens={twoItems}
        fase="pronto"
        maisFase="erro"
        temMais={true}
        erro={HISTORY_ERROR_GENERIC}
        filtrosAtivos={false}
        statusAutomacao="ativa"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    assert.ok(html.includes('role="alert"'))
    assert.ok(
      html.includes('Não foi possível carregar mais itens. O que já apareceu continua na tela.'),
    )
    assert.ok(html.includes('Enviada, lida'), 'itens já carregados precisam continuar na tela')
    const retryBtn = extractButtonsHtml(html).find(btn => btn.includes('>Tentar de novo<'))
    assert.ok(retryBtn, 'botão deve virar Tentar de novo no erro de carregar mais')
    assert.equal(isButtonDisabled(retryBtn), false)
  })

  test('sem temMais mostra Fim do histórico. e esconde Carregar mais', () => {
    const html = renderToStaticMarkup(
      <HistoryList
        itens={twoItems}
        fase="pronto"
        maisFase="ocioso"
        temMais={false}
        erro={null}
        filtrosAtivos={false}
        statusAutomacao="ativa"
        onCarregarMais={noop}
        onRecarregar={noop}
        onLimparFiltros={noop}
        novoPrimeiroId={null}
      />,
    )
    assert.ok(html.includes('Fim do histórico.'))
    assert.ok(!html.includes('>Carregar mais<'))
    assert.equal(formatLoadedCountLabel(0), 'Nenhum item')
    assert.equal(formatLoadedCountLabel(1), '1 item carregado')
    assert.equal(formatLoadedCountLabel(2), '2 itens carregados')
  })
})

describe('HUI-6: Contraste claro/escuro em todas as pills e componentes novos', () => {
  test('cada grupo usa o par de contraste exato e nenhum componente novo usa text-X-300/400/600 fora de svg', () => {
    const expectedPairs: Record<string, [string, string]> = {
      agendada: ['text-sky-800', 'dark:text-sky-200'],
      enviada: ['text-emerald-800', 'dark:text-emerald-200'],
      cancelada: ['text-fg', 'bg-surface-inset'],
      bloqueada: ['text-amber-800', 'dark:text-amber-200'],
      falha: ['text-rose-800', 'dark:text-rose-200'],
    }

    const allRenderedParts: string[] = []

    for (const grupo of HISTORY_GRUPOS) {
      const [lightCls, darkCls] = expectedPairs[grupo]
      assert.ok(
        GRUPO_ESTILO[grupo].pill.includes(lightCls),
        `grupo ${grupo} sem classe clara ${lightCls}`,
      )
      assert.ok(
        GRUPO_ESTILO[grupo].pill.includes(darkCls),
        `grupo ${grupo} sem classe escura ${darkCls}`,
      )
      const pillHtml = renderToStaticMarkup(
        <HistoryStatusPill grupo={grupo} situacao={`Situação ${grupo}`} />,
      )
      assert.ok(pillHtml.includes(lightCls), `HTML da pill ${grupo} sem ${lightCls}`)
      assert.ok(pillHtml.includes(darkCls), `HTML da pill ${grupo} sem ${darkCls}`)
      allRenderedParts.push(pillHtml)
    }

    allRenderedParts.push(
      renderToStaticMarkup(<AutomationTabs automacaoId={7} atual="historico" status="ativa" />),
      renderToStaticMarkup(
        <HistoryFilters
          situacao="bloqueada"
          periodo="7d"
          resumo={makeSummary()}
          desabilitado={false}
          onSituacao={noop}
          onPeriodo={noop}
          onAtualizar={noop}
          atualizando={false}
        />,
      ),
      renderToStaticMarkup(
        <HistoryList
          itens={HISTORY_GRUPOS.map((grupo, idx) =>
            makeHistoryItem({ id: idx + 1, grupo, situacao: `Teste ${grupo}` }),
          )}
          fase="pronto"
          maisFase="erro"
          temMais={true}
          erro={HISTORY_ERROR_GENERIC}
          filtrosAtivos={false}
          statusAutomacao="ativa"
          onCarregarMais={noop}
          onRecarregar={noop}
          onLimparFiltros={noop}
          novoPrimeiroId={null}
        />,
      ),
      renderToStaticMarkup(
        <HistoryList
          itens={[]}
          fase="erro"
          maisFase="ocioso"
          temMais={false}
          erro={HISTORY_ERROR_GENERIC}
          filtrosAtivos={false}
          statusAutomacao="ativa"
          onCarregarMais={noop}
          onRecarregar={noop}
          onLimparFiltros={noop}
          novoPrimeiroId={null}
        />,
      ),
      renderToStaticMarkup(
        <AutomationCounters
          estado="ok"
          contador={makeCounter({ agendadas: 3, bloqueadas: 2 })}
          dias={7}
          status="ativa"
        />,
      ),
      renderToStaticMarkup(
        <AutomationHistoryView
          automacaoId={7}
          state={{
            ...createInitialHistoryState(),
            fase: 'pronto',
            automacao: { id: 7, nome: 'Boleto', status: 'ativa' },
            motor: { estado: 'desligado' },
            resumo: makeSummary(),
            itens: [makeHistoryItem({ grupo: 'bloqueada', situacao: 'Bloqueada: pediu para não receber mensagens' })],
          }}
          onSituacao={noop}
          onPeriodo={noop}
          onLimparFiltros={noop}
          onRecarregar={noop}
          onCarregarMais={noop}
        />,
      ),
    )

    const withoutSvgs = stripSvgElements(allRenderedParts.join('\n'))
    const forbiddenMatches = withoutSvgs.match(
      /text-(sky|emerald|amber|rose)-(300|400|600)(?![0-9])/g,
    )
    assert.equal(
      forbiddenMatches,
      null,
      `cores proibidas fora de svg no tema claro: ${JSON.stringify(forbiddenMatches)}`,
    )
  })
})

describe('HUI-7: AutomationCounters', () => {
  test('rascunho retorna vazio; carregando usa role=status; erro exibe texto silencioso', () => {
    assert.equal(
      renderToStaticMarkup(
        <AutomationCounters estado="ok" contador={makeCounter()} dias={7} status="rascunho" />,
      ),
      '',
    )

    const loadingHtml = renderToStaticMarkup(
      <AutomationCounters estado="carregando" contador={null} dias={7} status="ativa" />,
    )
    assert.ok(loadingHtml.includes('role="status"'))
    assert.ok(loadingHtml.includes('Carregando números'))

    const errorHtml = renderToStaticMarkup(
      <AutomationCounters estado="erro" contador={null} dias={7} status="ativa" />,
    )
    assert.ok(errorHtml.includes('Números indisponíveis agora.'))
    assert.ok(!errorHtml.includes('role="alert"'), 'erro de contadores não deve abrir alerta')
  })

  test('zeros mostra mensagem sem envios e inscrições ativas quando existirem', () => {
    const zeroHtml = renderToStaticMarkup(
      <AutomationCounters
        estado="ok"
        contador={makeCounter({
          agendadas: 0,
          enviadas: 0,
          canceladas: 0,
          canceladasPagou: 0,
          bloqueadas: 0,
          falhas: 0,
          inscricoesAtivas: 3,
        })}
        dias={7}
        status="ativa"
      />,
    )
    assert.ok(zeroHtml.includes('Sem envios nos últimos 7 dias.'))
    assert.ok(zeroHtml.includes('3 inscrições ativas'))
    assert.ok(!zeroHtml.includes('<dl'))
  })

  test('valores renderiza somente chips não zero, subtexto porque pagou e inscrições ativas', () => {
    const html = renderToStaticMarkup(
      <AutomationCounters estado="ok" contador={makeCounter()} dias={7} status="ativa" />,
    )
    assert.ok(html.includes('Últimos 7 dias'))
    assert.ok(html.includes('<dl'))
    assert.ok(html.includes('Enviadas') && html.includes('>12<'))
    assert.ok(html.includes('Canceladas') && html.includes('>9<'))
    assert.ok(html.includes('7 porque pagou'))
    assert.ok(html.includes('Falhas') && html.includes('>1<'))
    assert.ok(html.includes('Inscrições ativas') && html.includes('>4<'))

    assert.ok(!html.includes('Agendadas'), 'chip zerado Agendadas não deve aparecer')
    assert.ok(!html.includes('Bloqueadas'), 'chip zerado Bloqueadas não deve aparecer')

    const noPaidHtml = renderToStaticMarkup(
      <AutomationCounters
        estado="ok"
        contador={makeCounter({ canceladasPagou: 0 })}
        dias={7}
        status="ativa"
      />,
    )
    assert.ok(!noPaidHtml.includes('porque pagou'))
  })
})

describe('HUI-8: historyReducer e funções puras de decisão', () => {
  test('FILTRAR zera lista e sobe geracao; resposta com geracao antiga é descartada', () => {
    const initial = createInitialHistoryState()
    assert.equal(initial.geracao, 1)

    const loaded = historyReducer(initial, {
      type: 'CARREGOU_PRIMEIRA',
      geracao: 1,
      payload: makeHistoryResponse({
        itens: [makeHistoryItem({ id: 10 })],
        temMais: true,
        proximoCursor: 'cursor_1',
      }),
    })
    assert.equal(loaded.fase, 'pronto')
    assert.equal(loaded.itens.length, 1)

    const filtered = historyReducer(loaded, {
      type: 'FILTRAR',
      situacao: 'bloqueada',
    })
    assert.equal(filtered.fase, 'carregando')
    assert.deepEqual(filtered.itens, [])
    assert.equal(filtered.filtros.situacao, 'bloqueada')
    assert.equal(filtered.geracao, 2)
    assert.equal(filtered.proximoCursor, null)

    const staleAttempt = historyReducer(filtered, {
      type: 'CARREGOU_PRIMEIRA',
      geracao: 1,
      payload: makeHistoryResponse({
        itens: [makeHistoryItem({ id: 999 })],
      }),
    })
    assert.equal(staleAttempt, filtered, 'resposta velha de geração anterior deve ser descartada')
    assert.equal(staleAttempt.fase, 'carregando')
    assert.deepEqual(staleAttempt.itens, [])

    const staleFailure = historyReducer(filtered, {
      type: 'FALHOU_PRIMEIRA',
      geracao: 1,
      erro: 'erro velho',
    })
    assert.equal(staleFailure, filtered)
  })

  test('CARREGOU_MAIS acrescenta ignorando ids repetidos e atualiza cursor; FALHOU_MAIS mantém itens', () => {
    const initial = createInitialHistoryState()
    const page1 = historyReducer(initial, {
      type: 'CARREGOU_PRIMEIRA',
      geracao: 1,
      payload: makeHistoryResponse({
        itens: [makeHistoryItem({ id: 10 }), makeHistoryItem({ id: 20 })],
        temMais: true,
        proximoCursor: 'cursor_p1',
        resumo: makeSummary({ total: 55 }),
      }),
    })

    const loadingMore = historyReducer(page1, { type: 'MAIS_CARREGANDO', geracao: 1 })
    assert.equal(loadingMore.maisFase, 'carregando')
    assert.equal(canLoadMoreHistory(loadingMore), false, 'bloqueia clique duplo enquanto carrega')

    const page2 = historyReducer(loadingMore, {
      type: 'CARREGOU_MAIS',
      geracao: 1,
      payload: makeHistoryResponse({
        itens: [makeHistoryItem({ id: 20 }), makeHistoryItem({ id: 30 }), makeHistoryItem({ id: 40 })],
        temMais: true,
        proximoCursor: 'cursor_p2',
        resumo: null,
      }),
    })
    assert.deepEqual(
      page2.itens.map(item => item.id),
      [10, 20, 30, 40],
      'id repetido 20 deve ser ignorado sem duplicar linha',
    )
    assert.equal(page2.novoPrimeiroId, 30, 'foco deve apontar para o primeiro item realmente novo')
    assert.equal(page2.proximoCursor, 'cursor_p2')
    assert.equal(page2.temMais, true)
    assert.equal(page2.resumo?.total, 55, 'resumo da página 1 deve ser preservado')

    const failedMore = historyReducer(page2, {
      type: 'FALHOU_MAIS',
      geracao: 1,
      erro: HISTORY_ERROR_GENERIC,
    })
    assert.equal(failedMore.maisFase, 'erro')
    assert.deepEqual(
      failedMore.itens.map(item => item.id),
      [10, 20, 30, 40],
      'itens carregados devem permanecer em tela após falha no carregar mais',
    )
    assert.equal(canLoadMoreHistory(failedMore), true, 'permite tentar de novo após falha')

    const reloaded = historyReducer(failedMore, { type: 'RECARREGAR' })
    assert.equal(reloaded.fase, 'carregando')
    assert.deepEqual(reloaded.itens, [])
    assert.equal(reloaded.geracao, 2)
    assert.deepEqual(reloaded.filtros, failedMore.filtros)

    const staleMore = historyReducer(reloaded, {
      type: 'CARREGOU_MAIS',
      geracao: 1,
      payload: makeHistoryResponse({ itens: [makeHistoryItem({ id: 50 })] }),
    })
    assert.equal(staleMore, reloaded)
  })

  test('funções puras: URL, mapeamento HTTP, banner do motor, datas de Brasília e descrição de envio', () => {
    assert.equal(
      buildHistoryUrl({ automacaoId: 7, situacao: 'todas', periodo: '7d' }),
      '/api/automacoes/7/historico?situacao=todas&periodo=7d&limite=25',
    )
    assert.equal(
      buildHistoryUrl({
        automacaoId: 7,
        situacao: 'bloqueada',
        periodo: '30d',
        limite: 10,
        cursor: 'abc_123',
      }),
      '/api/automacoes/7/historico?situacao=bloqueada&periodo=30d&limite=10&cursor=abc_123',
    )

    assert.deepEqual(mapHistoryHttpError(404), {
      erro: HISTORY_ERROR_NOT_FOUND,
      naoEncontrada: true,
      recarregarPorCursor: false,
    })
    assert.deepEqual(mapHistoryHttpError(401), {
      erro: HISTORY_ERROR_FORBIDDEN,
      naoEncontrada: false,
      recarregarPorCursor: false,
    })
    assert.deepEqual(mapHistoryHttpError(403), {
      erro: HISTORY_ERROR_FORBIDDEN,
      naoEncontrada: false,
      recarregarPorCursor: false,
    })
    assert.deepEqual(mapHistoryHttpError(400, 'CURSOR_INVALIDO'), {
      erro: HISTORY_ERROR_CURSOR,
      naoEncontrada: false,
      recarregarPorCursor: true,
    })
    assert.deepEqual(mapHistoryHttpError(500), {
      erro: HISTORY_ERROR_GENERIC,
      naoEncontrada: false,
      recarregarPorCursor: false,
    })

    assert.equal(shouldShowHistoryEngineBanner('ativa', 'desligado'), true)
    assert.equal(shouldShowHistoryEngineBanner('pausada', 'excluida'), true)
    assert.equal(shouldShowHistoryEngineBanner('ativa', 'ligado'), false)
    assert.equal(shouldShowHistoryEngineBanner('rascunho', 'desligado'), false)
    assert.equal(shouldShowHistoryEngineBanner('arquivada', 'desligado'), false)

    assert.equal(hasActiveHistoryFilters('todas', '7d'), false)
    assert.equal(hasActiveHistoryFilters('enviada', '7d'), true)
    assert.equal(hasActiveHistoryFilters('todas', 'tudo'), true)

    const ref2026 = new Date('2026-12-10T12:00:00.000Z')
    assert.equal(formatDateTimeBr('2026-12-07T13:30:00.000Z', ref2026), '07/12 10:30')
    assert.equal(formatDateTimeBr('2025-12-07T13:30:00.000Z', ref2026), '07/12/2025 10:30')
    assert.equal(formatDateTimeBr(null, ref2026), '-')
    assert.equal(formatDateTimeBr('invalida', ref2026), '-')

    assert.equal(
      describeWhen(
        {
          grupo: 'enviada',
          enviadaEm: '2026-12-07T13:31:00.000Z',
          canceladaEm: null,
          agendadaPara: '2026-12-07T13:30:00.000Z',
        },
        ref2026,
      ),
      'Enviada em 07/12 10:31',
    )
    assert.equal(
      describeWhen(
        {
          grupo: 'agendada',
          enviadaEm: null,
          canceladaEm: null,
          agendadaPara: '2026-12-07T13:30:00.000Z',
        },
        ref2026,
      ),
      'Para 07/12 10:30',
    )
    assert.equal(
      describeWhen(
        {
          grupo: 'cancelada',
          enviadaEm: null,
          canceladaEm: '2026-12-03T21:02:00.000Z',
          agendadaPara: '2026-12-07T13:30:00.000Z',
        },
        ref2026,
      ),
      'Em 03/12 18:02',
    )
    assert.equal(
      describeWhen(
        {
          grupo: 'bloqueada',
          enviadaEm: null,
          canceladaEm: null,
          agendadaPara: '2026-12-07T13:30:00.000Z',
        },
        ref2026,
      ),
      'Agendada para 07/12 10:30',
    )

    assert.deepEqual(formatMessageMeta({ ordem: 3, tipo: 'modelo', modelo: 'boleto_3' }), {
      titulo: 'Mensagem 3',
      detalhe: 'Modelo boleto_3',
      compacto: 'Mensagem 3 - Modelo boleto_3',
    })
    assert.deepEqual(formatMessageMeta({ ordem: 1, tipo: 'texto', modelo: null }), {
      titulo: 'Mensagem 1',
      detalhe: 'Texto',
      compacto: 'Mensagem 1 - Texto',
    })
  })

  test('AutomationHistoryView mostra EngineBanner com motor desligado, 404 e abre para ativa/pausada/arquivada', () => {
    const baseState: HistoryState = {
      ...createInitialHistoryState(),
      fase: 'pronto',
      automacao: { id: 7, nome: 'Recuperação', status: 'ativa' },
      motor: { estado: 'desligado' },
      resumo: makeSummary(),
      itens: [makeHistoryItem()],
    }

    const disabledEngineHtml = renderToStaticMarkup(
      <AutomationHistoryView
        automacaoId={7}
        state={baseState}
        onSituacao={noop}
        onPeriodo={noop}
        onLimparFiltros={noop}
        onRecarregar={noop}
        onCarregarMais={noop}
      />,
    )
    assert.ok(
      disabledEngineHtml.includes(
        'Regra ativa, mas o motor está desligado para esta empresa. Nada é enviado até ele ser ligado.',
      ),
      'deve exibir EngineBanner quando motor está desligado',
    )
    assert.ok(disabledEngineHtml.includes('pb-6'), 'contêiner deve ter pb-6')

    for (const status of ['ativa', 'pausada', 'arquivada'] as const) {
      const statusHtml = renderToStaticMarkup(
        <AutomationHistoryView
          automacaoId={7}
          state={{
            ...baseState,
            automacao: { id: 7, nome: 'Recuperação', status },
            motor: { estado: 'ligado' },
          }}
          onSituacao={noop}
          onPeriodo={noop}
          onLimparFiltros={noop}
          onRecarregar={noop}
          onCarregarMais={noop}
        />,
      )
      assert.ok(
        statusHtml.includes('href="/automacoes/7/historico"'),
        `abas devem aparecer para status ${status}`,
      )
      assert.ok(
        !statusHtml.includes('o motor está desligado'),
        `banner do motor não deve aparecer ligado em ${status}`,
      )
    }

    const notFoundHtml = renderToStaticMarkup(
      <AutomationHistoryView
        automacaoId={999}
        state={{
          ...createInitialHistoryState(),
          fase: 'erro',
          erro: HISTORY_ERROR_NOT_FOUND,
          naoEncontrada: true,
        }}
        onSituacao={noop}
        onPeriodo={noop}
        onLimparFiltros={noop}
        onRecarregar={noop}
        onCarregarMais={noop}
      />,
    )
    assert.ok(notFoundHtml.includes('Automação não encontrada'))
    assert.ok(notFoundHtml.includes('Voltar para a lista'))
  })
})

describe('HUI-9: list-card.tsx compatibilidade retroativa, faixa de contadores e Ver histórico', () => {
  const draftItem = makeListItem({ id: 9, nome: 'Rascunho Pix', status: 'rascunho' })
  const activeItem = makeListItem({ id: 10, nome: 'Boleto Ativo', status: 'ativa' })

  test('sem as props novas, rascunho e ativo preservam o rodapé e o corpo idênticos ao estado anterior', () => {
    const draftHtml = renderToStaticMarkup(
      <AutomationListCard automacao={draftItem} onArchive={noop} />,
    )
    const activeHtml = renderToStaticMarkup(
      <AutomationListCard automacao={activeItem} onArchive={noop} />,
    )

    for (const html of [draftHtml, activeHtml]) {
      assert.ok(!html.includes('Ver histórico'), 'sem props novas não deve alterar o cartão')
      assert.ok(!html.includes('/historico'), 'sem props novas não deve incluir link de histórico')
      assert.ok(!html.includes('Últimos 7 dias'), 'sem props novas não deve renderizar contadores')
      assert.ok(!html.includes('Sem envios nos últimos'))
      assert.ok(!html.includes('Números indisponíveis'))
      assert.ok(!html.includes('<dl'))
    }

    // Rodapé exato anterior à edição (sem ícones, independente da ordem de atributos do Link)
    const footerMatch = activeHtml.match(
      /<div class="flex items-center justify-between gap-2 pt-3 border-t border-line-subtle text-micro text-fg-subtle">([\s\S]*?)<\/div><\/article>$/,
    )
    assert.ok(footerMatch, 'rodapé do cartão ativo sem props novas deve manter estrutura exata')
    const footerInner = footerMatch[1]
    assert.match(
      footerInner,
      /^<span>Atualizada em \d{2}\/\d{2}\/\d{4}<\/span><a\b[^>]*>Abrir editor<\/a>$/,
      'rodapé sem props novas deve conter somente a data e o link Abrir editor',
    )
    assert.ok(footerInner.includes('href="/automacoes/10"'))
    assert.ok(
      footerInner.includes(
        'class="focus-ring inline-flex items-center gap-1 font-semibold text-fg hover:text-cyan-600 dark:hover:text-cyan-400 transition-colors py-1 px-1.5 -mr-1.5 rounded-md"',
      ),
    )

    // Rascunho com props novas continua byte a byte idêntico ao rascunho sem props novas
    const draftWithCountersHtml = renderToStaticMarkup(
      <AutomationListCard
        automacao={draftItem}
        onArchive={noop}
        contadoresEstado="ok"
        contadores={makeCounter({ automacaoId: 9 })}
        contadoresDias={7}
      />,
    )
    assert.equal(
      draftWithCountersHtml,
      draftHtml,
      'rascunho nunca exibe faixa de contadores nem Ver histórico',
    )
  })

  test('com contadoresEstado ok em cartão ativo exibe faixa de contadores e link Ver histórico com h-11', () => {
    const html = renderToStaticMarkup(
      <AutomationListCard
        automacao={activeItem}
        onArchive={noop}
        contadoresEstado="ok"
        contadores={makeCounter({ automacaoId: 10 })}
        contadoresDias={7}
      />,
    )

    assert.ok(html.includes('Últimos 7 dias'))
    assert.ok(html.includes('Enviadas') && html.includes('>12<'))
    assert.ok(html.includes('7 porque pagou'))

    const historyLink = extractLinksHtml(html).find(link =>
      link.includes('href="/automacoes/10/historico"'),
    )
    assert.ok(historyLink, 'link Ver histórico ausente no cartão ativo')
    assert.ok(historyLink.includes('Ver histórico'))
    assert.ok(historyLink.includes('h-11'), 'link Ver histórico deve ter alvo h-11 no celular')
  })
})

describe('HUI-10: Pureza e segurança estática dos componentes novos', () => {
  const rootDir = process.cwd()
  const newComponentFiles = [
    'src/components/automations/automation-tabs.tsx',
    'src/components/automations/history-style.ts',
    'src/components/automations/history-filters.tsx',
    'src/components/automations/history-list.tsx',
    'src/components/automations/automation-history.tsx',
    'src/components/automations/automation-counters.tsx',
    'src/components/automations/use-automation-history.ts',
  ]

  test('nenhum componente novo importa módulos de servidor nem usa travessão ou dangerouslySetInnerHTML', () => {
    const bannedImportPattern =
      /history-labels|history-map|history-repository|history-cursor|['"][^'"]*\/policy['"]|@\/lib\/db/

    for (const relPath of newComponentFiles) {
      const content = readFileSync(path.join(rootDir, relPath), 'utf8')
      assert.ok(
        !bannedImportPattern.test(content),
        `import proibido encontrado em ${relPath}`,
      )
      assert.ok(
        !content.includes('dangerouslySetInnerHTML'),
        `dangerouslySetInnerHTML proibido em ${relPath}`,
      )
      assert.ok(
        !/[\u2014\u2013]/.test(content),
        `travessão proibido encontrado em ${relPath}`,
      )
    }
  })

  test('automation-history.tsx não contém elemento fixed e page.tsx não importa @xyflow/react', () => {
    const historyContainerContent = readFileSync(
      path.join(rootDir, 'src/components/automations/automation-history.tsx'),
      'utf8',
    )
    assert.ok(!historyContainerContent.includes('position: fixed'))
    assert.ok(!historyContainerContent.includes('fixed '))
    assert.ok(!/className="[^"]*\bfixed\b/.test(historyContainerContent))
    assert.ok(!historyContainerContent.includes('dangerouslySetInnerHTML'))

    const pageContent = readFileSync(
      path.join(rootDir, 'src/app/(dashboard)/automacoes/[id]/historico/page.tsx'),
      'utf8',
    )
    assert.ok(
      !pageContent.includes('@xyflow/react'),
      'página de histórico nunca deve importar CSS ou código do React Flow',
    )
    assert.ok(!/[\u2014\u2013]/.test(pageContent), 'travessão proibido na página de histórico')
  })
})
