import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { FlowSaveSchema, type FlowView } from '../src/lib/automations/schemas'
import {
  ADD_EDGE_GAP,
  computeCumulativeDelays,
  computeFlowLayout,
  flowReducer,
  fromApiFlow,
  inferWaitUnit,
  minutesToUnitValue,
  toApiFlow,
  unitValueToMinutes,
  type CatalogProductPlatformRef,
  type EditorState,
} from '../src/components/automations/flow-reducer'

const UUID_1 = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'
const UUID_3 = '33333333-3333-4333-8333-333333333333'
const UUID_NEW = '44444444-4444-4444-8444-444444444444'

function makeUuid(index: number): string {
  return `bbbbbbbb-bbbb-4bbb-8bbb-${String(index).padStart(12, '0')}`
}

function makeSampleView(overrides: Partial<FlowView> = {}): FlowView {
  return {
    id: 101,
    status: 'rascunho',
    revisao: 2,
    nome: 'Boleto Hotmart — Curso X',
    gatilho: {
      plataforma: 'hotmart',
      evento: 'boleto_gerado',
      produtoIds: [10, 11],
    },
    regras: {
      janela: {
        dias: [1, 2, 3, 4, 5, 6],
        inicio: '08:00',
        fim: '21:00',
      },
      pararQuando: {
        pagamento: true,
        reembolso: true,
        resposta: false,
      },
      maxPor24h: 2,
    },
    etapas: [
      {
        chave: UUID_1,
        esperarMinutos: 30,
        ativo: true,
        tipo: 'modelo',
        modelo: {
          nome: 'boleto_lembrete',
          idioma: 'pt_BR',
          variaveis: { '1': '{primeiro_nome}', '2': '{boleto_url}' },
        },
        minutosDesdeEvento: 30,
        modeloConferido: null,
      },
      {
        chave: UUID_2,
        esperarMinutos: 1440,
        ativo: true,
        tipo: 'texto',
        texto: 'Oi {primeiro_nome}, seu boleto ainda está em aberto.',
        minutosDesdeEvento: 1470,
        modeloConferido: null,
      },
    ],
    criadoEm: '2026-12-01T10:00:00.000Z',
    atualizadoEm: '2026-12-04T15:00:00.000Z',
    ...overrides,
  }
}

const SAMPLE_PRODUCTS: readonly CatalogProductPlatformRef[] = [
  { id: 10, platform: 'hotmart' },
  { id: 11, platform: 'hotmart' },
  { id: 20, platform: 'kiwify' },
  { id: 30, platform: 'greenn' },
]

describe('flow-reducer · conversão e carregamento (fromApiFlow / toApiFlow)', () => {
  test('infere unidades de espera e converte entre minutos e unidades corretamente', () => {
    assert.equal(inferWaitUnit(0), 'min')
    assert.equal(inferWaitUnit(30), 'min')
    assert.equal(inferWaitUnit(60), 'h')
    assert.equal(inferWaitUnit(180), 'h')
    assert.equal(inferWaitUnit(1440), 'd')
    assert.equal(inferWaitUnit(4320), 'd')
    assert.equal(inferWaitUnit(1470), 'min')

    assert.equal(minutesToUnitValue(1440, 'd'), 1)
    assert.equal(minutesToUnitValue(180, 'h'), 3)
    assert.equal(unitValueToMinutes(2, 'd'), 2880)
    assert.equal(unitValueToMinutes(-5, 'min'), 0)
  })

  test('fromApiFlow e toApiFlow preservam dados e produzem payload válido no FlowSaveSchema', () => {
    const view = makeSampleView()
    const state = fromApiFlow(view)

    assert.equal(state.sujo, false)
    assert.equal(state.salvando, false)
    assert.equal(state.erroSalvar, null)
    assert.equal(state.selecionado, null)
    assert.equal(state.etapas[0].unidade, 'min')
    assert.equal(state.etapas[1].unidade, 'd')

    const apiFlow = toApiFlow(state)
    assert.equal('unidade' in apiFlow.etapas[0], false)
    assert.equal(FlowSaveSchema.safeParse(apiFlow).success, true)
  })

  test('CARREGAR reseta estado sujo e erros anteriores', () => {
    let state = fromApiFlow(makeSampleView())
    state = flowReducer(state, { type: 'RENOMEAR', nome: 'Alterado' })
    state = flowReducer(state, { type: 'ERRO_SALVAR', mensagem: 'Falha temporária' })
    assert.equal(state.sujo, true)
    assert.equal(state.erroSalvar, 'Falha temporária')

    const reloaded = flowReducer(state, {
      type: 'CARREGAR',
      view: makeSampleView({ revisao: 5, nome: 'Versão nova' }),
    })
    assert.equal(reloaded.revisao, 5)
    assert.equal(reloaded.nome, 'Versão nova')
    assert.equal(reloaded.sujo, false)
    assert.equal(reloaded.erroSalvar, null)
  })
})

describe('flow-reducer · adicionar, mover e apagar mensagens', () => {
  test('ADICIONAR_MENSAGEM depois de Regras (depoisDe: null) insere na 1ª posição com 30 min e seleciona a nova', () => {
    const initial = fromApiFlow(makeSampleView())
    const next = flowReducer(initial, {
      type: 'ADICIONAR_MENSAGEM',
      depoisDe: null,
      tipo: 'texto',
      chave: UUID_NEW,
    })

    assert.equal(next.etapas.length, 3)
    assert.equal(next.etapas[0].chave, UUID_NEW)
    assert.equal(next.etapas[0].tipo, 'texto')
    assert.equal(next.etapas[0].esperarMinutos, 30)
    assert.equal(next.etapas[0].unidade, 'min')
    assert.equal(next.selecionado, `mensagem:${UUID_NEW}`)
    assert.equal(next.sujo, true)
  })

  test('ADICIONAR_MENSAGEM na 1ª posição em compra_aprovada nasce com 0 min', () => {
    const initial = fromApiFlow(
      makeSampleView({
        gatilho: { plataforma: 'hotmart', evento: 'compra_aprovada', produtoIds: [] },
        etapas: [],
      }),
    )
    const next = flowReducer(initial, {
      type: 'ADICIONAR_MENSAGEM',
      depoisDe: null,
      tipo: 'modelo',
      chave: UUID_NEW,
    })

    assert.equal(next.etapas.length, 1)
    assert.equal(next.etapas[0].esperarMinutos, 0)
    assert.equal(next.etapas[0].unidade, 'min')
    assert.equal(next.etapas[0].tipo, 'modelo')
  })

  test('ADICIONAR_MENSAGEM depois de uma mensagem insere logo após com espera padrão de 1 dia (1440 min)', () => {
    const initial = fromApiFlow(makeSampleView())
    const next = flowReducer(initial, {
      type: 'ADICIONAR_MENSAGEM',
      depoisDe: UUID_1,
      tipo: 'modelo',
      chave: UUID_NEW,
    })

    assert.deepEqual(
      next.etapas.map(e => e.chave),
      [UUID_1, UUID_NEW, UUID_2],
    )
    assert.equal(next.etapas[1].esperarMinutos, 1440)
    assert.equal(next.etapas[1].unidade, 'd')
    assert.equal(next.etapas[1].tipo, 'modelo')
    assert.equal(next.selecionado, `mensagem:${UUID_NEW}`)
  })

  test('ADICIONAR_MENSAGEM não ultrapassa o limite de 8 etapas', () => {
    const eightStepsView = makeSampleView({
      etapas: Array.from({ length: 8 }, (_, idx) => ({
        chave: makeUuid(idx + 1),
        esperarMinutos: idx === 0 ? 30 : 60,
        ativo: true,
        tipo: 'texto' as const,
        texto: `Msg ${idx + 1}`,
        minutosDesdeEvento: 30 + idx * 60,
        modeloConferido: null,
      })),
    })

    const initial = fromApiFlow(eightStepsView)
    const next = flowReducer(initial, {
      type: 'ADICIONAR_MENSAGEM',
      depoisDe: makeUuid(8),
      tipo: 'texto',
      chave: UUID_NEW,
    })

    assert.equal(next, initial)
    assert.equal(next.etapas.length, 8)
  })

  test('MOVER desloca a etapa inteira levando a espera junto e preserva seleção', () => {
    const threeStepsView = makeSampleView({
      etapas: [
        ...makeSampleView().etapas,
        {
          chave: UUID_3,
          esperarMinutos: 2880,
          ativo: true,
          tipo: 'texto',
          texto: 'Terceira mensagem',
          minutosDesdeEvento: 4350,
          modeloConferido: null,
        },
      ],
    })

    let state = fromApiFlow(threeStepsView, `mensagem:${UUID_3}`)
    // Move etapa 3 (2 dias = 2880 min) para cima (posição 2)
    state = flowReducer(state, { type: 'MOVER', chave: UUID_3, direcao: -1 })

    assert.deepEqual(
      state.etapas.map(e => ({ chave: e.chave, esperarMinutos: e.esperarMinutos, unidade: e.unidade })),
      [
        { chave: UUID_1, esperarMinutos: 30, unidade: 'min' },
        { chave: UUID_3, esperarMinutos: 2880, unidade: 'd' },
        { chave: UUID_2, esperarMinutos: 1440, unidade: 'd' },
      ],
    )
    assert.deepEqual(computeCumulativeDelays(state.etapas), [30, 2910, 4350])
    assert.equal(state.selecionado, `mensagem:${UUID_3}`)
    assert.equal(state.sujo, true)

    // Movimento fora dos limites é ignorado
    const same = flowReducer(state, { type: 'MOVER', chave: UUID_1, direcao: -1 })
    assert.equal(same, state)
  })

  test('APAGAR remove mensagem e espera e move seleção para vizinha ou regras', () => {
    let state = fromApiFlow(makeSampleView(), `mensagem:${UUID_2}`)
    state = flowReducer(state, { type: 'APAGAR', chave: UUID_2 })

    assert.deepEqual(
      state.etapas.map(e => e.chave),
      [UUID_1],
    )
    assert.equal(state.selecionado, `mensagem:${UUID_1}`)
    assert.equal(state.sujo, true)

    // Apagar a última mensagem selecionada (mesmo estando na espera dela) seleciona 'regras'
    state = flowReducer(state, { type: 'SELECIONAR', alvo: `espera:${UUID_1}` })
    state = flowReducer(state, { type: 'APAGAR', chave: UUID_1 })
    assert.equal(state.etapas.length, 0)
    assert.equal(state.selecionado, 'regras')
  })
})

describe('flow-reducer · gatilho, regras, espera, etapa e salvamento', () => {
  test('trocar o evento do gatilho não liga nem desliga pararQuando.pagamento (a escolha é da pessoa)', () => {
    let state = fromApiFlow(makeSampleView())
    assert.equal(state.regras.pararQuando.pagamento, true)

    state = flowReducer(state, {
      type: 'MUDAR_GATILHO',
      parcial: { evento: 'compra_aprovada' },
    })
    assert.equal(state.gatilho.evento, 'compra_aprovada')
    assert.equal(state.regras.pararQuando.pagamento, true)
    assert.equal(state.regras.pararQuando.reembolso, true)
    assert.equal(state.sujo, true)

    state = flowReducer(state, {
      type: 'MUDAR_REGRAS',
      parcial: { pararQuando: { pagamento: false } },
    })
    state = flowReducer(state, {
      type: 'MUDAR_GATILHO',
      parcial: { evento: 'pix_gerado' },
    })
    assert.equal(state.gatilho.evento, 'pix_gerado')
    assert.equal(state.regras.pararQuando.pagamento, false)
  })

  test('trocar plataforma remove produtos de outra plataforma usando o catálogo', () => {
    const initial = fromApiFlow(
      makeSampleView({
        gatilho: { plataforma: null, evento: 'boleto_gerado', produtoIds: [10, 20, 30] },
      }),
    )

    const onlyKiwify = flowReducer(initial, {
      type: 'MUDAR_GATILHO',
      parcial: { plataforma: 'kiwify' },
      produtosCatalogo: SAMPLE_PRODUCTS,
    })
    assert.equal(onlyKiwify.gatilho.plataforma, 'kiwify')
    assert.deepEqual(onlyKiwify.gatilho.produtoIds, [20])

    // Trocar de kiwify para hotmart descarta produto 20 (da kiwify)
    const onlyHotmart = flowReducer(onlyKiwify, {
      type: 'MUDAR_GATILHO',
      parcial: { plataforma: 'hotmart' },
      produtosCatalogo: SAMPLE_PRODUCTS,
    })
    assert.deepEqual(onlyHotmart.gatilho.produtoIds, [])

    // Trocar para "Qualquer plataforma" (null) mantém os produtos já selecionados
    const hotmartWithProducts = fromApiFlow(makeSampleView())
    const anyPlatform = flowReducer(hotmartWithProducts, {
      type: 'MUDAR_GATILHO',
      parcial: { plataforma: null },
      produtosCatalogo: SAMPLE_PRODUCTS,
    })
    assert.equal(anyPlatform.gatilho.plataforma, null)
    assert.deepEqual(anyPlatform.gatilho.produtoIds, [10, 11])
  })

  test('MUDAR_ESPERA atualiza minutos e unidade corretamente', () => {
    const initial = fromApiFlow(makeSampleView())
    const next = flowReducer(initial, {
      type: 'MUDAR_ESPERA',
      chave: UUID_2,
      valor: 3,
      unidade: 'h',
    })
    assert.equal(next.etapas[1].esperarMinutos, 180)
    assert.equal(next.etapas[1].unidade, 'h')
    assert.equal(next.sujo, true)
  })

  test('MUDAR_ETAPA alterna entre modelo e texto preservando estrutura válida no FlowSaveSchema', () => {
    let state = fromApiFlow(makeSampleView())

    // Trocar etapa 1 de modelo para texto
    state = flowReducer(state, {
      type: 'MUDAR_ETAPA',
      chave: UUID_1,
      parcial: { tipo: 'texto', texto: 'Olá {primeiro_nome}' },
    })
    assert.equal(state.etapas[0].tipo, 'texto')
    if (state.etapas[0].tipo === 'texto') {
      assert.equal(state.etapas[0].texto, 'Olá {primeiro_nome}')
    }
    assert.equal('modelo' in state.etapas[0], false)

    // Trocar etapa 2 de texto para modelo e desligar ativo
    state = flowReducer(state, {
      type: 'MUDAR_ETAPA',
      chave: UUID_2,
      parcial: { tipo: 'modelo', ativo: false },
    })
    assert.equal(state.etapas[1].tipo, 'modelo')
    assert.equal(state.etapas[1].ativo, false)
    if (state.etapas[1].tipo === 'modelo') {
      assert.equal(state.etapas[1].modelo, null)
    }
    assert.equal('texto' in state.etapas[1], false)

    assert.equal(FlowSaveSchema.safeParse(toApiFlow(state)).success, true)
  })

  test('MUDAR_REGRAS e SALVO atualizam revisão, limpam sujo e preservam unidade escolhida', () => {
    let state: EditorState = fromApiFlow(makeSampleView(), `espera:${UUID_1}`)
    // Usuário configura 60 minutos mantendo unidade em 'min'
    state = flowReducer(state, {
      type: 'MUDAR_ESPERA',
      chave: UUID_1,
      valor: 60,
      unidade: 'min',
    })
    state = flowReducer(state, {
      type: 'MUDAR_REGRAS',
      parcial: { janela: null, maxPor24h: 4, pararQuando: { resposta: true } },
    })
    state = flowReducer(state, { type: 'SALVANDO' })
    assert.equal(state.salvando, true)

    const savedView = makeSampleView({
      revisao: 3,
      regras: {
        janela: null,
        pararQuando: { pagamento: true, reembolso: true, resposta: true },
        maxPor24h: 4,
      },
      etapas: [
        {
          ...makeSampleView().etapas[0],
          esperarMinutos: 60,
          minutosDesdeEvento: 60,
        },
        makeSampleView().etapas[1],
      ],
    })

    state = flowReducer(state, { type: 'SALVO', view: savedView })
    assert.equal(state.revisao, 3)
    assert.equal(state.sujo, false)
    assert.equal(state.salvando, false)
    assert.equal(state.selecionado, `espera:${UUID_1}`)
    // Como esperarMinutos (60) não mudou, preserva a unidade 'min' escolhida pela usuária
    assert.equal(state.etapas[0].unidade, 'min')
  })

  test('SALVO com edição feita durante o salvamento mantém a edição e continua sujo', () => {
    let state: EditorState = fromApiFlow(makeSampleView(), null)
    state = flowReducer(state, { type: 'MUDAR_REGRAS', parcial: { maxPor24h: 4 } })
    const enviado = toApiFlow(state)
    state = flowReducer(state, { type: 'SALVANDO' })
    // a pessoa muda outra coisa enquanto o servidor ainda responde
    state = flowReducer(state, { type: 'MUDAR_REGRAS', parcial: { maxPor24h: 2 } })
    const savedView = makeSampleView({
      revisao: 3,
      regras: { ...makeSampleView().regras, maxPor24h: 4 },
    })
    state = flowReducer(state, { type: 'SALVO', view: savedView, enviado })
    assert.equal(state.revisao, 3)
    assert.equal(state.regras.maxPor24h, 2, 'a edição feita durante o salvamento não pode sumir')
    assert.equal(state.sujo, true)
    assert.equal(state.salvando, false)
  })

  test('SALVO sem edição nova substitui pelo que o servidor devolveu e limpa sujo', () => {
    let state: EditorState = fromApiFlow(makeSampleView(), null)
    state = flowReducer(state, { type: 'MUDAR_REGRAS', parcial: { maxPor24h: 4 } })
    const enviado = toApiFlow(state)
    state = flowReducer(state, { type: 'SALVANDO' })
    state = flowReducer(state, { type: 'SALVO', view: makeSampleView({ revisao: 3, regras: { ...makeSampleView().regras, maxPor24h: 4 } }), enviado })
    assert.equal(state.sujo, false)
    assert.equal(state.regras.maxPor24h, 4)
  })
})

describe('flow-reducer · computeFlowLayout (React Flow vertical)', () => {
  test('gera nós customizados Gatilho, Regras, Esperar+Mensagem e Fim sem sobreposição, com só os blocos de etapa arrastáveis', () => {
    const state = fromApiFlow(makeSampleView())
    const layout = computeFlowLayout(state)

    assert.deepEqual(
      layout.nodes.map(n => n.type),
      ['trigger', 'rules', 'step', 'step', 'end'],
    )
    assert.deepEqual(
      layout.nodes.map(n => n.id),
      ['gatilho', 'regras', `step:${UUID_1}`, `step:${UUID_2}`, 'fim'],
    )

    // Só os blocos de etapa são arrastáveis (pela alça); Gatilho, Regras e Fim são fixos. y estritamente crescente
    for (let i = 0; i < layout.nodes.length; i++) {
      assert.equal(layout.nodes[i].draggable, layout.nodes[i].type === 'step')
      assert.equal(layout.nodes[i].position.x, 0)
      if (i > 0) {
        assert.ok(
          layout.nodes[i].position.y > layout.nodes[i - 1].position.y + ADD_EDGE_GAP,
          `Nó ${layout.nodes[i].id} deve ficar abaixo de ${layout.nodes[i - 1].id} com folga`,
        )
      }
    }

    // Arestas: sem "+" entre Gatilho->Regras; com "+" após Regras e após cada mensagem
    assert.deepEqual(
      layout.edges.map(e => ({
        source: e.source,
        target: e.target,
        showAdd: e.data?.showAdd,
        depoisDe: e.data?.depoisDe,
      })),
      [
        { source: 'gatilho', target: 'regras', showAdd: false, depoisDe: null },
        { source: 'regras', target: `step:${UUID_1}`, showAdd: true, depoisDe: null },
        { source: `step:${UUID_1}`, target: `step:${UUID_2}`, showAdd: true, depoisDe: UUID_1 },
        { source: `step:${UUID_2}`, target: 'fim', showAdd: true, depoisDe: UUID_2 },
      ],
    )

    assert.deepEqual(layout.focusOrder, [
      'gatilho',
      'regras',
      `espera:${UUID_1}`,
      `mensagem:${UUID_1}`,
      `espera:${UUID_2}`,
      `mensagem:${UUID_2}`,
      'fim',
    ])
    assert.deepEqual(layout.cumulativeDelays, [30, 1470])
  })

  test('com 8 mensagens o "+" só oferece Verificar compra e em modo somente leitura some em todas as arestas', () => {
    const eightStepsState = fromApiFlow(
      makeSampleView({
        etapas: Array.from({ length: 8 }, (_, idx) => ({
          chave: makeUuid(idx + 1),
          esperarMinutos: idx === 0 ? 30 : 60,
          ativo: true,
          tipo: 'texto' as const,
          texto: `Msg ${idx + 1}`,
          minutosDesdeEvento: 30 + idx * 60,
          modeloConferido: null,
        })),
      }),
    )

    const fullLayout = computeFlowLayout(eightStepsState)
    const comMais = fullLayout.edges.filter(e => e.data?.showAdd)
    assert.ok(comMais.length > 0, 'Verificar compra ainda cabe (limite é 12 blocos)')
    assert.equal(
      comMais.every(e => e.data?.podeMensagem === false && e.data?.podeVerificar === true),
      true,
    )

    const archivedState = fromApiFlow(makeSampleView({ status: 'arquivada' }))
    const archivedLayout = computeFlowLayout(archivedState)
    assert.equal(archivedLayout.edges.every(e => e.data?.showAdd === false), true)
  })
})
