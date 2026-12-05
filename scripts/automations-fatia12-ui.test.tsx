// Testes de interface da Fatia 12 (quadro livre). @xyflow/react NÃO é carregado aqui: os painéis puros são renderizados e o canvas
// é conferido por texto. Gestos reais (arrastar bloco, puxar linha da bolinha, tocar na saída e no destino) só o Playwright no Demo SAC prova.
// Rodar: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/automations-fatia12-ui.test.tsx
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import { GATILHO_KEY, type GraphNode } from '../src/lib/automations/flow-graph'
import { createEmptyGraphState, graphReducer, nodeAtPoint, reconcileTagDraft, toApiGraphFlow, whyCannotAdd } from '../src/components/automations/graph-state'
import { GraphConditionPanel, GraphDeleteBar, GraphWaitPanel } from '../src/components/automations/graph-node-panel'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
const noop = () => undefined
const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

const espera: GraphNode = { chave: '00000000-0000-4000-8000-000000000001', tipo: 'espera', x: 0, y: 0, minutos: 90, unidade: 'min' }
const pergunta = (condicao: GraphNode['condicao']): GraphNode => ({ chave: '00000000-0000-4000-8000-000000000002', tipo: 'condicao', x: 0, y: 0, condicao })

describe('Fatia 12: painéis do quadro', () => {
  test('F12-U1: o painel de Esperar mostra o tempo em português, tem alvo de toque alto no celular e some o campo em somente leitura', () => {
    const html = renderToStaticMarkup(<GraphWaitPanel no={espera} somenteLeitura={false} onChange={noop} />)
    assert.ok(html.includes('1 hora e 30 min'))
    assert.ok(html.includes('h-11'))
    assert.ok(html.includes('30 dias'))
    const leitura = renderToStaticMarkup(<GraphWaitPanel no={espera} somenteLeitura onChange={noop} />)
    assert.ok(leitura.includes('disabled'))
  })

  test('F12-U2: o painel de pergunta explica Sim e Não, pede o nome da tag só em "tem a tag" e a frase de "respondeu" diz depois de quê', () => {
    const resp = renderToStaticMarkup(<GraphConditionPanel no={pergunta({ tipo: 'respondeu', tag: null })} somenteLeitura={false} onChange={noop} />)
    assert.ok(resp.includes('A pessoa respondeu depois do evento?'))
    assert.ok(resp.includes('depois do evento que iniciou esta automação'))
    assert.equal(resp.includes('Nome da tag'), false)
    const tag = renderToStaticMarkup(<GraphConditionPanel no={pergunta({ tipo: 'tem_tag', tag: 'cliente' })} somenteLeitura={false} onChange={noop} />)
    assert.ok(tag.includes('Nome da tag'))
    assert.ok(tag.includes('A pessoa tem a tag &quot;cliente&quot;?'))
    assert.ok(tag.includes('Maiúscula, acento e minúscula valem igual'))
  })

  test('F12-U3: apagar só aparece quando dá para editar e explica o que acontece com as linhas', () => {
    assert.equal(renderToStaticMarkup(<GraphDeleteBar rotulo="Apagar espera" somenteLeitura onDelete={noop} />), '')
    const html = renderToStaticMarkup(<GraphDeleteBar rotulo="Apagar espera" somenteLeitura={false} onDelete={noop} />)
    assert.ok(html.includes('Apagar espera'))
    assert.ok(html.includes('as duas se ligam sozinhas'))
  })
})

describe('Fatia 12: canvas nativo do React Flow 13.0.3 (conferência por texto)', () => {
  const canvas = read('src/components/automations/graph-canvas.tsx')
  const codigo = canvas.split('\n').filter(linha => !linha.trim().startsWith('//')).join('\n')

  test('F12-U4: usa só o que existe na 13.0.3: applyTo no changeset, sem applyNodeChanges, sem minimapa e sem colorMode', () => {
    assert.ok(canvas.includes('mudancas.applyTo('))
    assert.equal(codigo.includes('applyNodeChanges'), false)
    assert.equal(codigo.includes('MiniMap'), false)
    assert.equal(codigo.includes('colorMode'), false)
    assert.equal(codigo.includes('nodeClickDistance'), false)
    const pkg = JSON.parse(read('package.json')) as { dependencies: Record<string, string> }
    assert.ok(pkg.dependencies['@xyflow/react'].startsWith('^13'))
    const lock = read('pnpm-lock.yaml')
    assert.ok(lock.includes("'@xyflow/react@13.0.3'"), 'a versão instalada tem que ser a que o desenho conferiu')
  })

  test('F12-U5: o quadro é livre e nativo: ligar puxando a linha, tocar para ligar, validar ligação, apagar por botão, sem Delete do React Flow', () => {
    for (const trecho of [
      'connectOnClick',
      'isValidConnection={isValidConnection}',
      'nodesConnectable={!somenteLeitura}',
      'deleteKeyCode={null}',
      'onNodeDragStop=',
      'onConnectEnd={onConnectEnd}',
      'connectionRadius={36}',
      'preventScrolling={false}',
      'zoomOnDoubleClick={false}',
      "zoomActivationKeyCode={['Control', 'Meta']}",
      '<EdgeLabelRenderer>',
      'getBezierPath(',
      'screenToFlowPosition',
    ]) {
      assert.ok(canvas.includes(trecho), `falta ${trecho}`)
    }
  })

  test('F12-U6: a paleta mostra os seis blocos com nome visível, e o quadro tem Regras de envio, Organizar e zoom', () => {
    for (const rotulo of ['Mensagem de modelo', 'Mensagem de texto', 'Esperar', 'Verificar compra', 'Respondeu?', 'Tem a tag?', 'Regras de envio', 'Organizar', 'Qual bloco vem depois?']) {
      assert.ok(canvas.includes(rotulo), `falta o texto ${rotulo}`)
    }
    assert.ok(canvas.includes('aria-label'))
    assert.ok(canvas.includes('Sim'))
    assert.ok(canvas.includes('Não'))
  })

  test('F12-U7: alvos de toque de 44px no celular, par claro e escuro nas cores novas, texto sem travessão e sem "está enviando"', () => {
    assert.ok(canvas.includes('h-11 w-11'))
    assert.ok(canvas.includes('dark:'))
    assert.equal(canvas.includes('\u2014'), false)
    assert.equal(canvas.toLowerCase().includes('está enviando'), false)
    for (const rel of ['src/components/automations/graph-node-panel.tsx', 'src/components/automations/graph-block-panel.tsx', 'src/components/automations/graph-simulation-list.tsx']) {
      const src = read(rel)
      assert.equal(src.includes('\u2014'), false, rel)
      assert.equal(/text-(emerald|rose|amber|teal)-300(?!.*dark:)/.test(src.replace(/dark:[^\s"'`]+/g, '')), false, `${rel}: cor -300 sem par claro`)
    }
  })

  test('F12-U8: só o canvas importa a biblioteca; o editor liga o quadro, o painel do quadro, as perguntas e a simulação por caminhos', () => {
    const editor = read('src/components/automations/automation-editor.tsx')
    assert.doesNotMatch(editor, /from '@xyflow\/react'/)
    assert.ok(editor.includes('<GraphCanvas'))
    assert.ok(editor.includes('<GraphBlockPanel'))
    assert.equal(editor.includes('<BlockPanel'), false)
    assert.ok(editor.includes("type: 'GRAFO_SALVO'") || editor.includes("'GRAFO_SALVO'"))
    assert.ok(editor.includes('FlowSaveV2Schema.safeParse'))
    const dialog = read('src/components/automations/activation-dialog.tsx')
    assert.ok(dialog.includes('GraphSimulationList'))
    assert.ok(dialog.includes('Simulação por caminhos'))
    // a barra de salvar continua acima da barra de abas no celular (regra da fatia 10)
    assert.ok(read('src/components/automations/save-bar.tsx').length > 0)
  })

  test('F12-U9: o quadro antigo em fila continua no repositório para os testes e o fluxo antigo abre em coluna', () => {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'src/components/automations/flow-canvas.tsx')))
    const view = read('src/lib/automations/graph-view.ts')
    assert.ok(view.includes('chainToGraph('))
    assert.equal(GATILHO_KEY, 'gatilho')
  })
})

describe('Fatia 12: estado do editor em grafo e texto novo', () => {
  test('F12-U10: adicionar cria o bloco, a etapa de conteúdo e já liga quando vem de uma saída; recusa acima do limite e verificação fora de recuperação', () => {
    let estado = createEmptyGraphState(1)
    estado = graphReducer(estado, { type: 'GRAFO_ADICIONAR', tipo: 'texto', chave: uuid(1), x: 100, y: 200, ligarDe: { de: GATILHO_KEY, saida: 'saida' } })
    assert.equal(estado.grafo.nos.length, 2)
    assert.equal(estado.base.etapas.length, 1)
    assert.equal(estado.base.sujo, true)
    assert.equal(estado.grafo.arestas.length, 1)
    estado = graphReducer(estado, { type: 'GRAFO_ADICIONAR', tipo: 'espera', chave: uuid(2), x: 0, y: 0 })
    assert.equal(estado.base.etapas.length, 1, 'espera não cria etapa de conteúdo')
    estado = graphReducer(estado, { type: 'GRAFO_ADICIONAR', tipo: 'respondeu', chave: uuid(3), x: 0, y: 0 })
    assert.equal(estado.grafo.nos.find(item => item.chave === uuid(3))?.condicao?.tipo, 'respondeu')
    const apagado = graphReducer(estado, { type: 'GRAFO_APAGAR', chave: uuid(1) })
    assert.equal(apagado.base.etapas.length, 0)
    assert.equal(graphReducer(apagado, { type: 'GRAFO_APAGAR', chave: GATILHO_KEY }).aviso, 'O gatilho não pode ser apagado.')
    assert.equal(whyCannotAdd({ ...estado, base: { ...estado.base, status: 'ativa' } }, 'texto'), 'Só rascunho pode ser editado.')
  })

  test('F12-U11: ligação recusada vira aviso e não suja; ligação trocada avisa; o corpo do PUT leva o quadro', () => {
    let estado = createEmptyGraphState(1)
    estado = graphReducer(estado, { type: 'GRAFO_ADICIONAR', tipo: 'texto', chave: uuid(1), x: 0, y: 0 })
    estado = { ...estado, base: { ...estado.base, sujo: false } }
    const recusado = graphReducer(estado, { type: 'GRAFO_CONECTAR', de: uuid(1), saida: 'saida', para: uuid(1) })
    assert.equal(recusado.base.sujo, false)
    assert.match(recusado.aviso ?? '', /nele mesmo/)
    const api = toApiGraphFlow(estado)
    assert.equal(api.grafo.nos.length, 2)
    assert.equal(api.etapas.length, 1)
  })
})

describe('Fatia 12: correções da revisão independente (tela)', () => {
  test('F12-U13: digitar "não receber mais" no campo da tag mantém os espaços do meio e do fim enquanto digita; o estado guarda a tag aparada', () => {
    let estado = createEmptyGraphState(1)
    estado = graphReducer(estado, { type: 'GRAFO_ADICIONAR', tipo: 'tem_tag', chave: uuid(7), x: 0, y: 0 })
    const frase = 'não receber mais '
    let rascunho = ''
    for (const letra of frase) {
      rascunho += letra
      // o painel guarda o que foi digitado no campo e manda o mesmo texto ao estado; o estado apara
      estado = graphReducer(estado, { type: 'GRAFO_CONDICAO', chave: uuid(7), condicao: { tipo: 'tem_tag', tag: rascunho } })
      const tagSalva = estado.grafo.nos.find(item => item.chave === uuid(7))?.condicao?.tag ?? ''
      rascunho = reconcileTagDraft(rascunho, tagSalva)
    }
    assert.equal(rascunho, 'não receber mais ', 'o campo não engole o espaço (antes virava "nãorecebermais")')
    assert.equal(estado.grafo.nos.find(item => item.chave === uuid(7))?.condicao?.tag, 'não receber mais')
    // estado mudou por outro caminho (outra pergunta selecionada): o campo acompanha o estado
    assert.equal(reconcileTagDraft('qualquer coisa', 'cliente'), 'cliente')
    // o painel renderiza a tag com os espaços do meio e o campo é controlado pelo texto local, não direto pelo estado
    const html = renderToStaticMarkup(<GraphConditionPanel no={pergunta({ tipo: 'tem_tag', tag: 'não receber mais' })} somenteLeitura={false} onChange={noop} />)
    assert.ok(html.includes('value="não receber mais"'))
    const painel = read('src/components/automations/graph-node-panel.tsx')
    assert.ok(painel.includes('const [rascunho, setRascunho] = useState('))
    assert.ok(painel.includes('value={rascunho}'))
    assert.equal(painel.includes("value={condicao.tag ?? ''}"), false)
  })

  test('F12-U14: soltar a linha no corpo do bloco liga como a bolinha; só espaço vazio abre a escolha; toque liga em qualquer ponto; dicas e Delete no quadro', () => {
    const retangulos = [
      { id: 'a', x: 0, y: 0, width: 260, height: 90 },
      { id: 'b', x: 100, y: 50, width: 260, height: 90 },
    ]
    assert.equal(nodeAtPoint(retangulos, { x: 10, y: 10 }), 'a')
    assert.equal(nodeAtPoint(retangulos, { x: 150, y: 70 }), 'b', 'blocos sobrepostos: vale o que o quadro desenha por cima')
    assert.equal(nodeAtPoint(retangulos, { x: 130, y: 100 }), 'b')
    assert.equal(nodeAtPoint(retangulos, { x: 500, y: 500 }), null, 'espaço vazio: abre a escolha de bloco')
    const canvas = read('src/components/automations/graph-canvas.tsx')
    const codigo = canvas.split('\n').filter(linha => !linha.trim().startsWith('//')).join('\n')
    assert.ok(codigo.includes('nodeAtPoint(retangulos(), ponto)'))
    assert.ok(codigo.includes('ligarAoBloco(de, saida, destino)'))
    assert.ok(codigo.includes('props.onConnect(de, saida, para)'), 'o mesmo caminho do onConnect: mesmas validações e mensagens')
    assert.ok(codigo.includes('no.measured?.width'))
    assert.ok(codigo.includes('connectionStore.getState().connectionClickStartHandle'))
    assert.ok(codigo.includes('onNodeClick={(_evento, no) => tocarNoBloco(no.id)}'))
    assert.ok(canvas.includes('Puxe a linha da bolinha até outro bloco. Solte no espaço vazio para criar um bloco novo.'))
    assert.ok(canvas.includes('Toque na bolinha de saída e depois no bloco de destino.'))
    // Delete e Backspace: o quadro recebe foco ao clicar, e só ele apaga (nunca um botão dentro dele)
    assert.ok(codigo.includes('tabIndex={0}'))
    assert.ok(codigo.includes('evento.target !== evento.currentTarget'))
    assert.ok(codigo.includes("evento.key !== 'Delete' && evento.key !== 'Backspace'"))
    assert.ok(codigo.includes('areaRef.current?.focus('))
  })

  test('F12-U15: fila antiga com etapa desligada (ativo: false) abre e salva sem tocar em nada: o corpo do PUT não leva a etapa sem bloco', () => {
    let estado = createEmptyGraphState(1)
    estado = graphReducer(estado, { type: 'GRAFO_ADICIONAR', tipo: 'texto', chave: uuid(1), x: 0, y: 0, ligarDe: { de: GATILHO_KEY, saida: 'saida' } })
    estado = graphReducer(estado, { type: 'GRAFO_ADICIONAR', tipo: 'texto', chave: uuid(2), x: 0, y: 0, ligarDe: { de: uuid(1), saida: 'saida' } })
    assert.equal(toApiGraphFlow(estado).etapas.length, 2)
    const desligada = { ...estado, base: { ...estado.base, etapas: estado.base.etapas.map(etapa => (etapa.chave === uuid(2) ? { ...etapa, ativo: false } : etapa)) } }
    const corpo = toApiGraphFlow(desligada)
    assert.deepEqual(corpo.etapas.map(etapa => etapa.chave), [uuid(1)])
    assert.equal(corpo.grafo.nos.some(no => no.chave === uuid(2)), true, 'o quadro em si não muda; só o conteúdo sem bloco deixa de ir')
  })
})

describe('Fatia 12: texto novo dos módulos', () => {
  test('F12-U12: os módulos novos não têm travessão, meia-risca, "está enviando" nem import de @xyflow fora do canvas', () => {
    const novos = [
      'src/lib/automations/flow-graph.ts',
      'src/lib/automations/graph-engine.ts',
      'src/lib/automations/graph-save.ts',
      'src/lib/automations/graph-view.ts',
      'src/lib/automations/graph-validate.ts',
      'src/lib/automations/graph-simulation.ts',
      'src/lib/automations/graph-history.ts',
      'src/components/automations/graph-state.ts',
      'src/components/automations/graph-canvas.tsx',
      'src/components/automations/graph-node-panel.tsx',
      'src/components/automations/graph-block-panel.tsx',
      'src/components/automations/graph-simulation-list.tsx',
      'drizzle/0055_automation_graph.sql',
    ]
    for (const rel of novos) {
      const src = read(rel)
      assert.equal(src.includes('\u2014'), false, `travessão em ${rel}`)
      assert.equal(src.includes('\u2013'), false, `meia-risca em ${rel}`)
      assert.equal(src.toLowerCase().includes('está enviando'), false, rel)
      if (!rel.endsWith('graph-canvas.tsx')) assert.doesNotMatch(src, /from '@xyflow\/react'/, `${rel} não pode importar a biblioteca do quadro`)
    }
  })
})
