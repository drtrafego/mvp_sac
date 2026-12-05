// Testes da Fatia 11 (11B): editor livre, bloco "Verificar compra", arrastar para reordenar, canvas interativo.
// Sem banco e sem rede. @xyflow/react NÃO é carregado aqui: a lógica está em módulos puros e o canvas é conferido por texto.
// Rodar: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/automations-fatia11-ui.test.tsx
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import { MAX_AUTOMATION_STEPS, MAX_FLOW_STEPS, FlowSaveSchema, type FlowView } from '../src/lib/automations/schemas'
import {
  allowedBlockKinds,
  blockLabel,
  canAddBlock,
  countMessages,
  messageNumber,
} from '../src/lib/automations/flow-steps'
import { computeDropIndex, lockHorizontal, viewportGesturesFor } from '../src/components/automations/flow-drag'
import {
  computeFlowLayout,
  flowReducer,
  fromApiFlow,
  stepNodeHeight,
  toApiFlow,
  STEP_NODE_HEIGHT,
  STEP_TOOLBAR_HEIGHT,
  VERIFY_EXTRA_HEIGHT,
  type EditorState,
} from '../src/components/automations/flow-reducer'
import { RulesPanel } from '../src/components/automations/rules-panel'
import { VerifyPanel } from '../src/components/automations/verify-panel'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
}

type Layout = Array<'verify' | 'text'>

function makeView(
  layout: Layout,
  overrides: Partial<FlowView> = {},
  evento: FlowView['gatilho']['evento'] = 'boleto_gerado',
): FlowView {
  return {
    id: 7,
    status: 'rascunho',
    revisao: 3,
    nome: 'Recuperação de boleto',
    criadoEm: '2026-12-01T12:00:00.000Z',
    atualizadoEm: '2026-12-01T12:00:00.000Z',
    gatilho: { plataforma: 'hotmart', evento, produtoIds: [] },
    regras: {
      janela: null,
      pararQuando: { pagamento: false, reembolso: true, resposta: false },
      maxPor24h: 2,
    },
    etapas: layout.map((tipo, i) =>
      tipo === 'verify'
        ? {
            chave: uuid(i + 1),
            esperarMinutos: i === 0 ? 30 : 0,
            ativo: true,
            tipo: 'verificar_compra' as const,
            minutosDesdeEvento: 30,
            modeloConferido: null,
          }
        : {
            chave: uuid(i + 1),
            esperarMinutos: 0,
            ativo: true,
            tipo: 'texto' as const,
            texto: `Mensagem ${i + 1}`,
            minutosDesdeEvento: 30,
            modeloConferido: null,
          },
    ),
    ...overrides,
  }
}

const stateOf = (layout: Layout, evento: FlowView['gatilho']['evento'] = 'boleto_gerado'): EditorState =>
  fromApiFlow(makeView(layout, {}, evento))

const tipos = (state: EditorState) => state.etapas.map(e => e.tipo)
const chaves = (state: EditorState) => state.etapas.map(e => e.chave)

describe('Fatia 11 · regras puras dos blocos (flow-steps)', () => {
  test('F11-U1: contagem, numeração e rótulos contam mensagens sem contar Verificar compra', () => {
    const etapas = [
      { tipo: 'verificar_compra' as const },
      { tipo: 'texto' as const },
      { tipo: 'verificar_compra' as const },
      { tipo: 'modelo' as const },
    ]
    assert.equal(countMessages(etapas), 2)
    assert.equal(messageNumber(etapas, 0), null)
    assert.equal(messageNumber(etapas, 1), 1)
    assert.equal(messageNumber(etapas, 3), 2)
    assert.equal(blockLabel(etapas, 1), 'Mensagem 1')
    assert.equal(blockLabel(etapas, 3), 'Mensagem 2')
    assert.equal(blockLabel(etapas, 0), 'Verificar compra 1')
    assert.equal(blockLabel(etapas, 2), 'Verificar compra 2')
    assert.equal(blockLabel([{ tipo: 'verificar_compra' as const }], 0), 'Verificar compra')
    assert.equal(blockLabel([], 3), 'Bloco')
  })

  test('F11-U1b: limites 12 blocos e 8 mensagens, e Verificar compra só em recuperação', () => {
    const oitoMensagens = Array.from({ length: 8 }, () => ({ tipo: 'texto' as const }))
    const a = allowedBlockKinds(oitoMensagens, 'boleto_gerado')
    assert.equal(a.mensagem, false)
    assert.equal(a.verificar, true)
    assert.match(a.motivoMensagem ?? '', /8 mensagens/)

    const doze = [
      ...Array.from({ length: 4 }, () => ({ tipo: 'verificar_compra' as const })),
      ...oitoMensagens,
    ]
    assert.equal(doze.length, MAX_FLOW_STEPS)
    const b = allowedBlockKinds(doze, 'boleto_gerado')
    assert.equal(b.mensagem, false)
    assert.equal(b.verificar, false)
    assert.match(b.motivoVerificar ?? '', /12 blocos/)

    const c = allowedBlockKinds([], 'compra_aprovada')
    assert.equal(c.mensagem, true)
    assert.equal(c.verificar, false)
    assert.equal(canAddBlock([], 'verificar', 'compra_aprovada'), false)
    assert.equal(canAddBlock([], 'verificar', 'pix_gerado'), true)
    assert.equal(canAddBlock([], 'modelo', 'compra_aprovada'), true)
    assert.equal(MAX_AUTOMATION_STEPS, 8)
  })
})

describe('Fatia 11 · reducer do editor com Verificar compra', () => {
  test('F11-U2: adicionar Verificar compra em qualquer posição, várias vezes, com espera padrão e seleção', () => {
    let state = stateOf([])
    state = flowReducer(state, { type: 'ADICIONAR_MENSAGEM', depoisDe: null, tipo: 'verificar', chave: uuid(1) })
    assert.deepEqual(tipos(state), ['verificar_compra'])
    assert.equal(state.etapas[0].esperarMinutos, 30, 'primeira posição em boleto nasce com 30 min')
    assert.equal(state.selecionado, `mensagem:${uuid(1)}`)
    assert.equal(state.sujo, true)

    // Mensagem logo depois de Verificar compra nasce com espera 0
    state = flowReducer(state, { type: 'ADICIONAR_MENSAGEM', depoisDe: uuid(1), tipo: 'texto', chave: uuid(2) })
    assert.equal(state.etapas[1].esperarMinutos, 0)
    assert.equal(state.etapas[1].unidade, 'min')

    // Outra mensagem depois da mensagem: 1 dia
    state = flowReducer(state, { type: 'ADICIONAR_MENSAGEM', depoisDe: uuid(2), tipo: 'modelo', chave: uuid(3) })
    assert.equal(state.etapas[2].esperarMinutos, 1440)

    // Segundo Verificar compra no meio e um terceiro no começo
    state = flowReducer(state, { type: 'ADICIONAR_MENSAGEM', depoisDe: uuid(2), tipo: 'verificar', chave: uuid(4) })
    state = flowReducer(state, { type: 'ADICIONAR_MENSAGEM', depoisDe: null, tipo: 'verificar', chave: uuid(5) })
    assert.deepEqual(tipos(state), ['verificar_compra', 'verificar_compra', 'texto', 'verificar_compra', 'modelo'])
    assert.equal(state.etapas[3].esperarMinutos, 1440, 'Verificar compra no meio nasce com 1 dia')
    assert.equal(countMessages(state.etapas), 2)
  })

  test('F11-U2b: Verificar compra não é adicionado em compra_aprovada nem acima dos limites', () => {
    const compra = stateOf([], 'compra_aprovada')
    const semMudanca = flowReducer(compra, { type: 'ADICIONAR_MENSAGEM', depoisDe: null, tipo: 'verificar' })
    assert.equal(semMudanca, compra)

    const oito = stateOf(Array.from({ length: 8 }, () => 'text' as const))
    assert.equal(flowReducer(oito, { type: 'ADICIONAR_MENSAGEM', depoisDe: null, tipo: 'texto' }), oito)
    const nove = flowReducer(oito, { type: 'ADICIONAR_MENSAGEM', depoisDe: null, tipo: 'verificar', chave: uuid(99) })
    assert.equal(nove.etapas.length, 9)

    let cheio = nove
    for (let i = 0; i < 3; i++) {
      cheio = flowReducer(cheio, { type: 'ADICIONAR_MENSAGEM', depoisDe: null, tipo: 'verificar', chave: uuid(100 + i) })
    }
    assert.equal(cheio.etapas.length, MAX_FLOW_STEPS)
    assert.equal(flowReducer(cheio, { type: 'ADICIONAR_MENSAGEM', depoisDe: null, tipo: 'verificar' }), cheio)
  })

  test('F11-U2c: editar espera e ligar/desligar vale, mas o tipo do bloco nunca muda por edição', () => {
    const state = stateOf(['verify', 'text'])
    const verificar = uuid(1)
    const mensagem = uuid(2)

    const editado = flowReducer(state, {
      type: 'MUDAR_ETAPA',
      chave: verificar,
      parcial: { tipo: 'verificar_compra', esperarMinutos: 90, ativo: false },
    })
    assert.equal(editado.etapas[0].tipo, 'verificar_compra')
    assert.equal(editado.etapas[0].esperarMinutos, 90)
    assert.equal(editado.etapas[0].ativo, false)

    // Tentar trocar Verificar compra por texto, ou mensagem por Verificar compra: ignora
    assert.equal(flowReducer(state, { type: 'MUDAR_ETAPA', chave: verificar, parcial: { tipo: 'texto' } }), state)
    assert.equal(flowReducer(state, { type: 'MUDAR_ETAPA', chave: mensagem, parcial: { tipo: 'verificar_compra' } }), state)

    // Texto solto num patch sem tipo não vaza para o Verificar compra
    const solto = flowReducer(state, { type: 'MUDAR_ETAPA', chave: verificar, parcial: { texto: 'x' } })
    assert.equal(solto.etapas[0].tipo, 'verificar_compra')
    assert.equal('texto' in solto.etapas[0], false)
  })

  test('F11-U2d: ida e volta com a API: toApiFlow valida no FlowSaveSchema e preserva a ordem', () => {
    const state = stateOf(['verify', 'text', 'verify', 'text'])
    const save = toApiFlow(state)
    assert.deepEqual(save.etapas.map(e => e.tipo), ['verificar_compra', 'texto', 'verificar_compra', 'texto'])
    assert.equal(FlowSaveSchema.safeParse(save).success, true)
    const volta = fromApiFlow(makeView(['verify', 'text', 'verify', 'text']))
    assert.deepEqual(chaves(volta), chaves(state))
  })

  test('F11-U2e: trocar o gatilho NÃO liga nem desliga "A pessoa pagar" (fim do forçar)', () => {
    let state = stateOf(['text'])
    assert.equal(state.regras.pararQuando.pagamento, false)
    state = flowReducer(state, { type: 'MUDAR_GATILHO', parcial: { evento: 'compra_aprovada' } })
    assert.equal(state.regras.pararQuando.pagamento, false)
    state = flowReducer(state, { type: 'MUDAR_REGRAS', parcial: { pararQuando: { pagamento: true } } })
    state = flowReducer(state, { type: 'MUDAR_GATILHO', parcial: { evento: 'pix_gerado' } })
    assert.equal(state.regras.pararQuando.pagamento, true, 'a escolha da pessoa continua depois de trocar o evento')
    state = flowReducer(state, { type: 'MUDAR_GATILHO', parcial: { evento: 'compra_aprovada' } })
    assert.equal(state.regras.pararQuando.pagamento, true)
  })

  test('F11-U3: MOVER_PARA leva o bloco com a espera, limita nas pontas e ignora valores inválidos', () => {
    const state = stateOf(['verify', 'text', 'text', 'verify'])
    const [a, b, c, d] = chaves(state)

    const p1 = flowReducer(state, { type: 'MOVER_PARA', chave: a, indice: 2 })
    assert.deepEqual(chaves(p1), [b, c, a, d])
    assert.equal(p1.sujo, true)
    assert.equal(p1.etapas[2].esperarMinutos, state.etapas[0].esperarMinutos, 'a espera acompanha o bloco')

    const p2 = flowReducer(state, { type: 'MOVER_PARA', chave: d, indice: -5 })
    assert.deepEqual(chaves(p2), [d, a, b, c])

    const p3 = flowReducer(state, { type: 'MOVER_PARA', chave: a, indice: 99 })
    assert.deepEqual(chaves(p3), [b, c, d, a])

    assert.equal(flowReducer(state, { type: 'MOVER_PARA', chave: b, indice: 1 }), state, 'mesma posição não muda nada')
    assert.equal(flowReducer(state, { type: 'MOVER_PARA', chave: b, indice: Number.NaN }), state)
    assert.equal(flowReducer(state, { type: 'MOVER_PARA', chave: 'nao-existe', indice: 0 }), state)

    const selecionado = flowReducer(state, { type: 'SELECIONAR', alvo: `mensagem:${a}` })
    assert.equal(flowReducer(selecionado, { type: 'MOVER_PARA', chave: a, indice: 3 }).selecionado, `mensagem:${a}`)
  })

  test('F11-U3b: MOVER (setas) continua andando de um em um e APAGAR de Verificar compra seleciona a vizinha', () => {
    let state = stateOf(['verify', 'text', 'text'])
    const [a, b] = chaves(state)
    state = flowReducer(state, { type: 'MOVER', chave: a, direcao: 1 })
    assert.deepEqual(chaves(state).slice(0, 2), [b, a])

    state = flowReducer(state, { type: 'SELECIONAR', alvo: `mensagem:${a}` })
    state = flowReducer(state, { type: 'APAGAR', chave: a })
    assert.equal(state.etapas.length, 2)
    assert.match(state.selecionado ?? '', /^mensagem:/)
    assert.equal(state.etapas.some(e => e.chave === a), false)
  })
})

describe('Fatia 11 · desenho do fluxo (computeFlowLayout)', () => {
  test('F11-U4: só os blocos de etapa são arrastáveis, pela alça, e cada um tem a altura certa', () => {
    const state = stateOf(['verify', 'text'])
    const layout = computeFlowLayout(state)

    const porId = new Map(layout.nodes.map(n => [n.id, n]))
    for (const id of ['gatilho', 'regras', 'fim']) assert.equal(porId.get(id)?.draggable, false)
    const verificar = porId.get(`step:${uuid(1)}`)
    const mensagem = porId.get(`step:${uuid(2)}`)
    assert.equal(verificar?.draggable, true)
    assert.equal(mensagem?.draggable, true)
    assert.equal(verificar?.dragHandle, '.flow-drag-handle')
    assert.equal(verificar?.selectable, false)
    assert.equal(verificar?.connectable, false)

    assert.equal(verificar?.type === 'step' && verificar.data.altura, STEP_NODE_HEIGHT + STEP_TOOLBAR_HEIGHT + VERIFY_EXTRA_HEIGHT)
    assert.equal(mensagem?.type === 'step' && mensagem.data.altura, STEP_NODE_HEIGHT + STEP_TOOLBAR_HEIGHT)
    assert.equal(verificar?.type === 'step' && verificar.data.rotulo, 'Verificar compra')
    assert.equal(mensagem?.type === 'step' && mensagem.data.rotulo, 'Mensagem 1')
    assert.equal(mensagem?.type === 'step' && mensagem.data.numeroMensagem, 1)
    assert.equal(verificar?.type === 'step' && verificar.data.numeroMensagem, null)

    // Sem sobreposição: o próximo bloco começa depois da altura reservada do anterior
    const ys = layout.nodes.map(n => n.position.y)
    for (let i = 1; i < ys.length; i++) assert.ok(ys[i] > ys[i - 1])
    assert.ok((mensagem?.position.y ?? 0) - (verificar?.position.y ?? 0) >= STEP_NODE_HEIGHT + STEP_TOOLBAR_HEIGHT + VERIFY_EXTRA_HEIGHT)

    // Fim conta só mensagens
    const fim = porId.get('fim')
    assert.equal(fim?.type === 'end' && fim.data.totalEtapas, 1)
    assert.equal(fim?.type === 'end' && fim.data.totalBlocos, 2)
    assert.equal(stepNodeHeight({ tipo: 'texto' }, true), STEP_NODE_HEIGHT)
  })

  test('F11-U4b: somente leitura não arrasta, não mostra "+" e mantém a altura sem a faixa da alça', () => {
    const state = fromApiFlow(makeView(['verify', 'text'], { status: 'arquivada' }))
    const layout = computeFlowLayout(state)
    assert.equal(layout.nodes.every(n => n.draggable === false), true)
    assert.equal(layout.edges.every(e => e.data?.showAdd === false), true)
    const verificar = layout.nodes.find(n => n.id === `step:${uuid(1)}`)
    assert.equal(verificar?.type === 'step' && verificar.data.editavel, false)
    assert.equal(verificar?.type === 'step' && verificar.data.altura, STEP_NODE_HEIGHT + VERIFY_EXTRA_HEIGHT)
  })

  test('F11-U4c: o "+" oferece só o que cabe (8 mensagens: só Verificar compra; 12 blocos: nada)', () => {
    const oito = computeFlowLayout(stateOf(Array.from({ length: 8 }, () => 'text' as const)))
    assert.equal(oito.edges.filter(e => e.data?.showAdd).length, oito.edges.length - 1)
    const comMais = oito.edges.filter(e => e.data?.showAdd)
    assert.equal(comMais.every(e => e.data?.podeMensagem === false && e.data?.podeVerificar === true), true)

    const doze = computeFlowLayout(stateOf(['verify', 'verify', 'verify', 'verify', ...Array.from({ length: 8 }, () => 'text' as const)]))
    assert.equal(doze.edges.every(e => e.data?.showAdd === false), true)

    const compra = computeFlowLayout(stateOf(['text'], 'compra_aprovada'))
    const abertas = compra.edges.filter(e => e.data?.showAdd)
    assert.ok(abertas.length > 0)
    assert.equal(abertas.every(e => e.data?.podeMensagem === true && e.data?.podeVerificar === false), true)
  })

  test('F11-U4d: ordem de foco e rótulo anterior da aresta usam o nome do bloco', () => {
    const layout = computeFlowLayout(stateOf(['verify', 'text']))
    assert.deepEqual(layout.focusOrder, [
      'gatilho',
      'regras',
      `espera:${uuid(1)}`,
      `mensagem:${uuid(1)}`,
      `espera:${uuid(2)}`,
      `mensagem:${uuid(2)}`,
      'fim',
    ])
    const depoisDoVerificar = layout.edges.find(e => e.target === `step:${uuid(2)}`)
    assert.equal(depoisDoVerificar?.data?.afterLabel, 'Verificar compra')
    const final = layout.edges.find(e => e.target === 'fim')
    assert.equal(final?.data?.afterLabel, 'Mensagem 1')
  })
})

describe('Fatia 11 · arrastar e gestos (flow-drag)', () => {
  const slots = [
    { chave: 'a', y: 0, altura: 200 },
    { chave: 'b', y: 300, altura: 200 },
    { chave: 'c', y: 600, altura: 200 },
  ]

  test('F11-U5: posição de soltura pelo centro do bloco', () => {
    assert.equal(computeDropIndex(slots, 'a', 0), 0, 'solto onde estava')
    assert.equal(computeDropIndex(slots, 'a', 250), 0, 'centro 350 ainda não passou do centro de b (400)')
    assert.equal(computeDropIndex(slots, 'a', 330), 1, 'centro 430 passou do centro de b (400)')
    assert.equal(computeDropIndex(slots, 'a', 700), 2, 'foi para o fim')
    assert.equal(computeDropIndex(slots, 'c', -400), 0, 'foi para o começo')
    assert.equal(computeDropIndex(slots, 'c', 300), 1)
    assert.equal(computeDropIndex(slots, 'x', 0), -1)
  })

  test('F11-U5b: o bloco só sobe e desce', () => {
    assert.deepEqual(lockHorizontal({ x: 55, y: 120 }, 0), { x: 0, y: 120 })
  })

  test('F11-U5c: gestos: mouse arrasta o fundo e a roda rola a página; celular rola com um dedo e dá zoom com dois', () => {
    const mouse = viewportGesturesFor(false)
    assert.equal(mouse.panOnDrag, true)
    assert.equal(mouse.zoomOnScroll, false, 'roda do mouse não pode prender a rolagem da página')
    assert.equal(mouse.preventScrolling, false)
    assert.equal(mouse.zoomOnPinch, true)

    const celular = viewportGesturesFor(true)
    assert.equal(celular.panOnDrag, false, 'um dedo no fundo rola a página')
    assert.equal(celular.zoomOnPinch, true, 'dois dedos dão zoom')
    assert.equal(celular.preventScrolling, false)
    assert.equal(celular.panOnScroll, false)
  })
})

describe('Fatia 11 · painéis e texto da tela', () => {
  test('F11-U6: VerifyPanel mostra as duas saídas e avisa quando o gatilho não precisa dele', () => {
    const step = fromApiFlow(makeView(['verify'])).etapas[0]
    assert.equal(step.tipo, 'verificar_compra')
    if (step.tipo !== 'verificar_compra') return
    const html = renderToStaticMarkup(
      <VerifyPanel step={step} evento="boleto_gerado" somenteLeitura={false} onChangeStep={() => {}} />,
    )
    assert.ok(html.includes('Sim: encerra'))
    assert.ok(html.includes('Não: segue'))
    assert.ok(html.includes('Este bloco não envia nada.'))
    assert.equal(html.includes('já comprou. O bloco passa direto'), false)
    assert.equal(html.toLowerCase().includes('está enviando'), false)
    assert.equal(html.includes('\u2014'), false)

    const compra = renderToStaticMarkup(
      <VerifyPanel step={step} evento="compra_aprovada" somenteLeitura={false} onChangeStep={() => {}} />,
    )
    assert.ok(compra.includes('O bloco passa direto e não encerra nada.'))
  })

  test('F11-U6b: RulesPanel deixa "A pessoa pagar" ligar e desligar em lembrete de pagamento', () => {
    const regras = { janela: null, pararQuando: { pagamento: false, reembolso: true, resposta: false }, maxPor24h: 2 }
    const html = renderToStaticMarkup(
      <RulesPanel regras={regras} evento="boleto_gerado" somenteLeitura={false} onChangeRules={() => {}} />,
    )
    assert.ok(html.includes('A pessoa pagar'))
    assert.ok(html.includes('use o bloco Verificar compra'))
    assert.equal(html.includes('Sempre ligado em lembretes de pagamento'), false)
    const rules = read('src/components/automations/rules-panel.tsx')
    assert.equal(rules.includes('disabled={true}'), false, 'a opção não pode mais vir travada')
    assert.ok(rules.includes('onChangeRules({ pararQuando: { pagamento: checked } })'))
  })
})

describe('Fatia 11 · canvas interativo (conferência por texto, sem a biblioteca)', () => {
  const canvas = read('src/components/automations/flow-canvas.tsx')
  const connector = read('src/components/automations/connector.tsx')
  const editor = read('src/components/automations/automation-editor.tsx')
  const blockPanel = read('src/components/automations/block-panel.tsx')

  test('F11-U7: sem "Zoom travado", com arrastar, zoom e arraste livres por padrão', () => {
    assert.equal(canvas.includes('Zoom travado'), false)
    assert.equal(canvas.includes('Zoom livre'), false)
    assert.equal(canvas.includes('zoomUnlocked'), false)
    assert.equal(canvas.includes('Unlock'), false)
    assert.ok(canvas.includes('nodesDraggable={!somenteLeitura}'))
    assert.equal(canvas.includes('nodesDraggable={false}'), false)
    assert.equal(canvas.includes('zoomOnScroll={false}'), false, 'o valor vem de viewportGesturesFor')
    assert.ok(canvas.includes('zoomOnScroll={gestures.zoomOnScroll}'))
    assert.ok(canvas.includes('zoomOnPinch={gestures.zoomOnPinch}'))
    assert.ok(canvas.includes('panOnDrag={gestures.panOnDrag}'))
    assert.ok(canvas.includes('preventScrolling={gestures.preventScrolling}'))
    assert.ok(canvas.includes("zoomActivationKeyCode={['Control', 'Meta']}"))
    assert.ok(canvas.includes('onNodeDragStop={handleNodeDragStop}'))
    assert.ok(canvas.includes('onNodesChange={handleNodesChange}'))
    assert.ok(canvas.includes('computeDropIndex('))
    assert.ok(canvas.includes('onMoveTo('))
    assert.ok(canvas.includes('(pointer: coarse)'))
  })

  test('F11-U7b: zoom e arraste do fundo valem também em somente leitura (só o arrastar de bloco some)', () => {
    const inicio = canvas.indexOf('<ReactFlow<AutomationFlowNode')
    const fim = canvas.indexOf('</ReactFlow>')
    assert.ok(inicio > 0 && fim > inicio)
    const props = canvas.slice(inicio, fim)
    const usos = props.split('somenteLeitura').length - 1
    assert.equal(usos, 1, 'somenteLeitura só pode aparecer em nodesDraggable')
    assert.ok(props.includes('elementsSelectable={false}'))
    assert.ok(props.includes('nodesConnectable={false}'))
  })

  test('F11-U7c: alça, apagar e saídas do Verificar compra no desenho', () => {
    assert.ok(canvas.includes('flow-drag-handle'))
    assert.ok(canvas.includes('touch-none'), 'só a alça segura o dedo no celular')
    assert.ok(canvas.includes('min-h-11 md:min-h-8'), 'alvo de toque h-11 no celular')
    assert.ok(canvas.includes('<span>Sim: encerra</span>'), 'saída do desenho, fora da descrição do bloco')
    assert.ok(canvas.includes('<span>Não: segue</span>'))
    assert.ok(canvas.includes('Não: segue'))
    assert.ok(canvas.includes('>Fim<') || canvas.includes('Fim\n'), 'saída visível "Fim"')
    assert.ok(canvas.includes('aria-label={`Apagar ${rotulo}`}'))
    assert.ok(canvas.includes('ctx.onRequestDelete(step.chave)'))
    assert.ok(canvas.includes("event.key === 'Delete'"), 'atalho Delete mantido')
    assert.ok(canvas.includes('event.altKey'), 'atalho Alt+setas mantido')
    assert.ok(canvas.includes('Teclado: setas navegam'), 'dica de teclado mantida')
    assert.ok(canvas.includes('Arraste a alça do bloco para mudar a ordem'))
    // O resumo do fluxo da fatia 10 não pode se perder
    assert.ok(canvas.includes("'Sem restrição de horário'"))
    assert.ok(canvas.includes("'Sem limite por contato'"))
  })

  test('F11-U7d: o "+" tem as três opções e o editor liga tudo', () => {
    assert.ok(connector.includes('Mensagem com modelo aprovado'))
    assert.equal(connector.includes('sm:flex-row'), false, 'as 3 opções ficam empilhadas: em linha estouravam o painel estreito do editor')
    assert.ok(connector.includes('flex-col'))
    assert.ok(connector.includes('Mensagem de texto'))
    assert.ok(connector.includes('Verificar compra'))
    assert.ok(connector.includes("onAddMessage(depoisDe, 'verificar')"))
    assert.ok(connector.includes('podeVerificar'))
    assert.ok(connector.includes('min-h-11 md:min-h-8'))
    // Fatia 12: o editor usa o quadro livre (GraphCanvas). A ordem vem das linhas, então não há mais mover para cima ou para baixo
    // no editor; flow-canvas.tsx e o reducer em fila continuam existindo e testados por este arquivo.
    assert.ok(editor.includes('<GraphCanvas'))
    assert.ok(editor.includes('whyCannotAdd(graphState, tipo)'))
    assert.equal(editor.includes('onMoveTo={handleMoveStepTo}'), false)
    assert.ok(blockPanel.includes('<VerifyPanel'))
    assert.ok(blockPanel.includes('confereAoPagar='))
  })

  test('F11-U8: texto novo em pt-BR sem travessão e sem "está enviando", com par claro/escuro', () => {
    const novos = [
      'src/components/automations/verify-panel.tsx',
      'src/components/automations/flow-drag.ts',
      'src/lib/automations/flow-steps.ts',
    ]
    for (const rel of novos) {
      const src = read(rel)
      assert.equal(src.includes('\u2014'), false, `travessão em ${rel}`)
      assert.equal(src.includes('\u2013'), false, `meia-risca em ${rel}`)
      assert.equal(src.toLowerCase().includes('está enviando'), false, rel)
    }
    const verify = read('src/components/automations/verify-panel.tsx')
    assert.ok(verify.includes('text-emerald-800 dark:text-emerald-200'))
    assert.ok(verify.includes('text-amber-800 dark:text-amber-200'))
    // emerald-300 só é legível no tema escuro: sozinho (sem o prefixo dark:) seria texto claro sobre fundo claro.
    assert.doesNotMatch(verify, /(?:^|[\s"'`])text-emerald-300/)
    assert.ok(connector.includes('text-teal-800 dark:text-teal-300'))
    assert.ok(canvas.includes('text-emerald-800 dark:text-emerald-300'))
  })
})
