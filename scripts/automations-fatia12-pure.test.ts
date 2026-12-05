// Testes puros da Fatia 12: quadro em grafo (modelo, ligações, caminhos, salvar, validar e simular). O estado do editor e o texto novo ficam em automations-fatia12-ui.test.tsx.
// Sem banco, sem rede e sem @xyflow/react (o canvas só é conferido por texto em automations-fatia12-ui.test.tsx).
// Rodar: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/automations-fatia12-pure.test.ts
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  GATILHO_KEY,
  GRAPH_LIMITS,
  GraphSchema,
  addNode,
  asChain,
  autoLayout,
  branchLabel,
  checkStructure,
  chainToGraph,
  connect,
  describeWait,
  disconnect,
  edgeId,
  enumeratePaths,
  firstStep,
  graphMatchesChain,
  longestPathMinutes,
  moveNode,
  nextFrom,
  projectBlocks,
  removeNode,
  setCondition,
  setWait,
  validateGraphContent,
  type Graph,
  type GraphNode,
  type HandleId,
} from '../src/lib/automations/flow-graph'
import { FlowSaveV2Schema, planGraphSave, type FlowSaveV2 } from '../src/lib/automations/graph-save'
import { graphForView } from '../src/lib/automations/graph-view'
import { simulateGraph } from '../src/lib/automations/graph-simulation'
import { validateGraphFlow } from '../src/lib/automations/graph-validate'
import { MAX_FLOW_STEPS, type Step } from '../src/lib/automations/schemas'
import type { ValidateFlowContext } from '../src/lib/automations/validate'

const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const T0 = new Date('2026-12-07T13:00:00.000Z')

const no = (n: number, tipo: GraphNode['tipo'], extra: Partial<GraphNode> = {}): GraphNode => ({ chave: uuid(n), tipo, x: 40 * n, y: 40 * n, ...extra })
const gatilho: GraphNode = { chave: GATILHO_KEY, tipo: 'gatilho', x: 0, y: 0 }
const liga = (de: string, saida: HandleId, para: string) => ({ id: edgeId(de, saida), de, saida, para })
const espera = (n: number, minutos: number): GraphNode => no(n, 'espera', { minutos, unidade: 'min' })

/** Boleto de exemplo do Gastão: gatilho, espera 30 min, verificar compra; Não: mensagem 1; Sim: fim. */
function fluxoBoleto(): Graph {
  return {
    v: 2,
    nos: [gatilho, espera(1, 30), no(2, 'verificar_compra'), no(3, 'mensagem')],
    arestas: [liga(GATILHO_KEY, 'saida', uuid(1)), liga(uuid(1), 'saida', uuid(2)), liga(uuid(2), 'nao', uuid(3))],
  }
}

/** Com pergunta: depois da mensagem, espera 1 dia, "respondeu?": Sim encerra, Não manda a mensagem 2. */
function fluxoComPergunta(): Graph {
  return {
    v: 2,
    nos: [gatilho, no(1, 'mensagem'), espera(2, 1440), no(3, 'condicao', { condicao: { tipo: 'respondeu', tag: null } }), no(4, 'mensagem')],
    arestas: [
      liga(GATILHO_KEY, 'saida', uuid(1)),
      liga(uuid(1), 'saida', uuid(2)),
      liga(uuid(2), 'saida', uuid(3)),
      liga(uuid(3), 'nao', uuid(4)),
    ],
  }
}

const texto = (n: number, esperarMinutos = 0): Step => ({ chave: uuid(n), esperarMinutos, ativo: true, tipo: 'texto', texto: 'Oi {primeiro_nome}, seu boleto: {boleto_url}' })
const verifica = (n: number): Step => ({ chave: uuid(n), esperarMinutos: 0, ativo: true, tipo: 'verificar_compra' })

function corpo(grafo: Graph, etapas: Step[]): FlowSaveV2 {
  return {
    revisao: 1,
    nome: 'Recuperação de boleto',
    gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
    regras: { janela: null, pararQuando: { pagamento: false, reembolso: true, resposta: false }, maxPor24h: 2 },
    etapas,
    grafo,
  }
}

const CTX: ValidateFlowContext = { modelos: new Map(), produtos: [], whatsappProvider: 'uazapi' }

describe('Fatia 12: modelo do quadro (flow-graph)', () => {
  test('F12-P1: o gatilho tem uma saída, a verificação e a pergunta têm Sim e Não, e a estrutura boa não tem problema', () => {
    assert.deepEqual(checkStructure(fluxoBoleto()), [])
    assert.deepEqual(checkStructure(fluxoComPergunta()), [])
    assert.equal(GraphSchema.safeParse(fluxoBoleto()).success, true)
    // saída que o bloco não tem
    const ruim: Graph = { ...fluxoBoleto(), arestas: [...fluxoBoleto().arestas, liga(uuid(3), 'sim', uuid(1))] }
    assert.ok(checkStructure(ruim).some(item => item.codigo === 'GRAFO_LIGACAO_INVALIDA'))
  })

  test('F12-P2: ligar troca a linha da mesma saída, recusa ciclo, volta ao gatilho e ligação em si mesmo', () => {
    const base = fluxoBoleto()
    const nova = no(4, 'mensagem')
    const comNova = addNode(base, nova)
    assert.equal(comNova.ok, true)
    if (!comNova.ok) return
    const trocou = connect(comNova.grafo, { de: uuid(2), saida: 'nao', para: uuid(4) })
    assert.equal(trocou.ok, true)
    if (trocou.ok) {
      assert.equal(trocou.substituiu, true)
      assert.equal(trocou.grafo.arestas.filter(aresta => aresta.de === uuid(2) && aresta.saida === 'nao').length, 1)
    }
    const ciclo = connect(base, { de: uuid(3), saida: 'saida', para: uuid(1) })
    assert.equal(ciclo.ok, false)
    if (!ciclo.ok) assert.match(ciclo.motivo, /voltar para um bloco que já passou/)
    assert.equal(connect(base, { de: uuid(3), saida: 'saida', para: GATILHO_KEY }).ok, false)
    assert.equal(connect(base, { de: uuid(3), saida: 'saida', para: uuid(3) }).ok, false)
    assert.equal(connect(base, { de: uuid(3), saida: 'sim', para: uuid(1) }).ok, false, 'mensagem não tem a saída Sim')
  })

  test('F12-P3: apagar bloco do meio religa a linha que chegava na que saía; pergunta apagada só tira as linhas', () => {
    const sem = removeNode(fluxoBoleto(), uuid(1))
    assert.ok(sem.arestas.some(aresta => aresta.de === GATILHO_KEY && aresta.para === uuid(2)), 'a fila se mantém')
    const semPergunta = removeNode(fluxoComPergunta(), uuid(3))
    assert.equal(semPergunta.arestas.some(aresta => aresta.de === uuid(3) || aresta.para === uuid(3)), false)
    assert.equal(removeNode(fluxoBoleto(), GATILHO_KEY).nos.length, fluxoBoleto().nos.length, 'o gatilho não sai')
    assert.equal(disconnect(fluxoBoleto(), edgeId(uuid(2), 'nao')).arestas.length, 2)
  })

  test('F12-P4: caminhos somam as esperas em fila, a espera sem destino acaba o caminho e a pergunta abre dois ramos', () => {
    assert.deepEqual(firstStep(fluxoBoleto()), { tipo: 'no', chave: uuid(2), esperaMinutos: 30 })
    assert.deepEqual(nextFrom(fluxoBoleto(), uuid(2), 'sim'), { tipo: 'fim' })
    const { caminhos, truncado } = enumeratePaths(fluxoBoleto())
    assert.equal(truncado, false)
    assert.equal(caminhos.length, 2)
    const nao = caminhos.find(caminho => caminho.passos[0].ramo === 'nao')
    assert.deepEqual(nao?.passos.map(passo => passo.chave), [uuid(2), uuid(3)])
    assert.equal(longestPathMinutes(fluxoBoleto()), 30)
    assert.equal(longestPathMinutes(fluxoComPergunta()), 1440)
    // duas esperas em fila somam
    const duas: Graph = {
      v: 2,
      nos: [gatilho, espera(1, 10), espera(2, 20), no(3, 'mensagem')],
      arestas: [liga(GATILHO_KEY, 'saida', uuid(1)), liga(uuid(1), 'saida', uuid(2)), liga(uuid(2), 'saida', uuid(3))],
    }
    assert.deepEqual(firstStep(duas), { tipo: 'no', chave: uuid(3), esperaMinutos: 30 })
  })

  test('F12-P5: o limite de caminhos trunca e avisa; o limite de blocos recusa o 13º', () => {
    let grafo: Graph = { v: 2, nos: [gatilho], arestas: [] }
    let anterior = GATILHO_KEY
    let saida: HandleId = 'saida'
    for (let i = 1; i <= 6; i++) {
      const pergunta = no(i, 'condicao', { condicao: { tipo: 'respondeu', tag: null } })
      grafo = { ...grafo, nos: [...grafo.nos, pergunta], arestas: [...grafo.arestas, liga(anterior, saida, pergunta.chave)] }
      anterior = pergunta.chave
      saida = 'nao'
    }
    const { truncado } = enumeratePaths(grafo, 3)
    assert.equal(truncado, true)
    let cheio: Graph = { v: 2, nos: [gatilho], arestas: [] }
    for (let i = 1; i <= GRAPH_LIMITS.maxBlocos; i++) {
      const adicionado = addNode(cheio, no(i, i % 2 ? 'mensagem' : 'verificar_compra'))
      assert.equal(adicionado.ok, true, `bloco ${i}`)
      if (adicionado.ok) cheio = adicionado.grafo
    }
    const treze = addNode(cheio, no(50, 'verificar_compra'))
    assert.equal(treze.ok, false)
    assert.equal(MAX_FLOW_STEPS, GRAPH_LIMITS.maxBlocos)
  })

  test('F12-P6: fila de sempre vira quadro em coluna e volta idêntica (cadeia), e o quadro com pergunta não é fila', () => {
    const passos = [
      { chave: uuid(1), tipo: 'verificar_compra' as const, esperarMinutos: 30 },
      { chave: uuid(2), tipo: 'mensagem' as const, esperarMinutos: 0 },
      { chave: uuid(3), tipo: 'mensagem' as const, esperarMinutos: 1440 },
    ]
    const grafo = chainToGraph(passos)
    assert.deepEqual(checkStructure(grafo), [])
    assert.equal(graphMatchesChain(grafo, passos), true)
    assert.deepEqual(asChain(grafo)?.map(passo => [passo.chave, passo.tipo, passo.esperarMinutos]), passos.map(passo => [passo.chave, passo.tipo, passo.esperarMinutos]))
    assert.equal(asChain(fluxoComPergunta()), null)
    assert.equal(asChain(fluxoBoleto()) !== null, true, 'verificar com Não ligado e Sim vazio é fila')
    // uma linha no Sim da verificação já não é fila (o motor v1 não sabe seguir o Sim)
    const comSim: Graph = { ...fluxoBoleto(), arestas: [...fluxoBoleto().arestas, liga(uuid(2), 'sim', uuid(3))] }
    assert.equal(asChain(comSim), null)
  })

  test('F12-P7: o espelho em linhas segue a menor espera até cada bloco; ordem de desempate pela posição no grafo', () => {
    const blocos = projectBlocks(fluxoComPergunta())
    assert.deepEqual(blocos.map(bloco => [bloco.chave, bloco.tipo, bloco.atrasoMinutos]), [
      [uuid(1), 'mensagem', 0],
      [uuid(3), 'condicao', 1440],
      [uuid(4), 'mensagem', 1440],
    ])
  })

  test('F12-P8: mover, esperar e condição mexem só no que devem; tag é aparada e posição fica no limite', () => {
    const movido = moveNode(fluxoBoleto(), uuid(3), 1e9, -1e9)
    const bloco = movido.nos.find(item => item.chave === uuid(3))
    assert.equal(bloco?.x, GRAPH_LIMITS.coordenadaMax)
    assert.equal(bloco?.y, -GRAPH_LIMITS.coordenadaMax)
    const intacto = fluxoBoleto()
    assert.equal(moveNode(intacto, uuid(3), Number.NaN, 4), intacto, 'coordenada inválida não mexe em nada')
    assert.equal(setWait(fluxoBoleto(), uuid(1), 90, 'min').nos.find(item => item.chave === uuid(1))?.minutos, 90)
    assert.equal(setWait(fluxoBoleto(), uuid(1), -5, 'min').nos.find(item => item.chave === uuid(1))?.minutos, 0)
    const tag = setCondition(fluxoComPergunta(), uuid(3), { tipo: 'tem_tag', tag: '  cliente  ' })
    assert.equal(tag.nos.find(item => item.chave === uuid(3))?.condicao?.tag, 'cliente')
    assert.equal(describeWait(90), '1 hora e 30 min')
    assert.equal(branchLabel(fluxoComPergunta().nos[3], 'sim'), 'Respondeu')
    assert.equal(branchLabel(fluxoBoleto().nos[2], 'nao'), 'Ainda não comprou')
  })

  test('F12-P9: organizar só muda x e y e põe o Sim à esquerda e o Não à direita', () => {
    const organizado = autoLayout(fluxoComPergunta())
    assert.deepEqual(organizado.arestas, fluxoComPergunta().arestas)
    assert.deepEqual(organizado.nos.map(item => [item.chave, item.tipo]), fluxoComPergunta().nos.map(item => [item.chave, item.tipo]))
    const ramificado: Graph = {
      v: 2,
      nos: [gatilho, no(1, 'condicao', { condicao: { tipo: 'respondeu', tag: null } }), no(2, 'mensagem'), no(3, 'mensagem')],
      arestas: [liga(GATILHO_KEY, 'saida', uuid(1)), liga(uuid(1), 'sim', uuid(2)), liga(uuid(1), 'nao', uuid(3))],
    }
    const lay = autoLayout(ramificado)
    const x = (n: number) => lay.nos.find(item => item.chave === uuid(n))?.x ?? 0
    assert.ok(x(2) < x(3), 'Sim à esquerda, Não à direita')
  })

  test('F12-P10: validação em português: gatilho solto, bloco solto, tag vazia, sem mensagem e verificação fora de recuperação', () => {
    const solto = validateGraphContent({ v: 2, nos: [gatilho, no(1, 'mensagem')], arestas: [] }, { recuperacao: true })
    assert.ok(solto.some(item => item.codigo === 'GRAFO_GATILHO_SOLTO' && item.gravidade === 'erro'))
    assert.ok(solto.some(item => item.codigo === 'GRAFO_BLOCO_SOLTO' && item.gravidade === 'aviso'))
    const tag: Graph = {
      v: 2,
      nos: [gatilho, no(1, 'condicao', { condicao: { tipo: 'tem_tag', tag: '' } }), no(2, 'mensagem')],
      arestas: [liga(GATILHO_KEY, 'saida', uuid(1)), liga(uuid(1), 'sim', uuid(2))],
    }
    assert.ok(validateGraphContent(tag, { recuperacao: true }).some(item => item.codigo === 'GRAFO_TAG_VAZIA' && item.gravidade === 'erro'))
    const semMensagem: Graph = { v: 2, nos: [gatilho, espera(1, 5)], arestas: [liga(GATILHO_KEY, 'saida', uuid(1))] }
    assert.ok(validateGraphContent(semMensagem, { recuperacao: true }).some(item => item.codigo === 'GRAFO_SEM_MENSAGEM_ALCANCAVEL'))
    assert.ok(validateGraphContent(fluxoBoleto(), { recuperacao: false }).some(item => item.codigo === 'GRAFO_PERGUNTA_FORA_DO_GATILHO'))
    assert.equal(validateGraphContent(fluxoBoleto(), { recuperacao: true }).length, 0)
    const resp = validateGraphContent(fluxoComPergunta(), { recuperacao: true, pararAoResponder: true })
    assert.ok(resp.some(item => item.codigo === 'GRAFO_RESPOSTA_ENCERRA' && item.mensagem.includes('Parar quando a pessoa responder')))
    assert.equal(validateGraphContent(fluxoComPergunta(), { recuperacao: true, pararAoResponder: false }).some(item => item.codigo === 'GRAFO_RESPOSTA_ENCERRA'), false)
  })
})

describe('Fatia 12: salvar, abrir e validar com o conteúdo das mensagens', () => {
  test('F12-P11: a fila vira versão 1 com as esperas nas etapas, sem linhas de pergunta', () => {
    const plano = planGraphSave(corpo(fluxoBoleto(), [verifica(2), texto(3)]))
    assert.equal(plano.ok, true)
    if (!plano.ok) return
    assert.equal(plano.extra.schemaVersion, 1)
    assert.deepEqual(plano.extra.linhasCondicao, [])
    assert.deepEqual(plano.flow.etapas.map(etapa => [etapa.chave, etapa.esperarMinutos]), [[uuid(2), 30], [uuid(3), 0]])
  })

  test('F12-P12: o quadro com pergunta vira versão 2, a pergunta ganha uma linha condition e o tempo vem das esperas', () => {
    const plano = planGraphSave(corpo(fluxoComPergunta(), [texto(1), texto(4)]))
    assert.equal(plano.ok, true)
    if (!plano.ok) return
    assert.equal(plano.extra.schemaVersion, 2)
    assert.deepEqual(plano.flow.etapas.map(etapa => [etapa.chave, etapa.esperarMinutos]), [[uuid(1), 0], [uuid(4), 1440]])
    assert.equal(plano.extra.linhasCondicao.length, 1)
    const linha = plano.extra.linhasCondicao[0]
    assert.equal(linha.message_type, 'condition')
    assert.equal(linha.step_key, uuid(3))
    assert.equal(linha.position, 3)
    assert.equal(linha.delay_minutes, 1440)
    assert.deepEqual(JSON.parse(linha.content), { tipo: 'respondeu', tag: null })
  })

  test('F12-P13: conteúdo sem bloco, bloco sem conteúdo, tipo trocado e grafo inválido são recusados com frase em português', () => {
    const faltando = planGraphSave(corpo(fluxoBoleto(), [verifica(2)]))
    assert.equal(faltando.ok, false)
    const sobrando = planGraphSave(corpo(fluxoBoleto(), [verifica(2), texto(3), texto(9)]))
    assert.equal(sobrando.ok, false)
    const trocado = planGraphSave(corpo(fluxoBoleto(), [texto(2), texto(3)]))
    assert.equal(trocado.ok, false)
    if (!trocado.ok) assert.match(trocado.erros[0], /Recarregue a página/)
    const ciclo: Graph = { ...fluxoComPergunta(), arestas: [...fluxoComPergunta().arestas, liga(uuid(4), 'saida', uuid(1))] }
    const comCiclo = planGraphSave(corpo(ciclo, [texto(1), texto(4)]))
    assert.equal(comCiclo.ok, false)
    if (!comCiclo.ok) assert.match(comCiclo.erros.join(' '), /voltar para um bloco que já passou/)
  })

  test('F12-P14: o corpo do PUT em grafo é estrito, recusa chave de etapa repetida e grafo com campo a mais', () => {
    assert.equal(FlowSaveV2Schema.safeParse(corpo(fluxoComPergunta(), [texto(1), texto(4)])).success, true)
    assert.equal(FlowSaveV2Schema.safeParse(corpo(fluxoComPergunta(), [texto(1), texto(1)])).success, false)
    const extra = { ...corpo(fluxoComPergunta(), [texto(1), texto(4)]), grafo: { ...fluxoComPergunta(), segredo: 1 } }
    assert.equal(FlowSaveV2Schema.safeParse(extra).success, false)
  })

  test('F12-P15: abrir regra antiga (fila) posiciona em coluna sem gravar; versão 2 inválida reconstrói; versão 2 boa usa o desenho salvo', () => {
    const etapas = [
      { chave: uuid(1), tipo: 'verificar_compra' as const, esperarMinutos: 30, ativo: true },
      { chave: uuid(2), tipo: 'texto' as const, esperarMinutos: 0, ativo: true },
    ]
    const fila = graphForView({ flowSchemaVersion: 1, flowGraph: null }, etapas)
    assert.equal(fila.origem, 'fila')
    assert.equal(fila.versao, 1)
    assert.deepEqual(checkStructure(fila.grafo), [])
    const quebrada = graphForView({ flowSchemaVersion: 2, flowGraph: { v: 2, nos: 'x' } }, etapas)
    assert.equal(quebrada.origem, 'reconstruido')
    const salvo = graphForView({ flowSchemaVersion: 2, flowGraph: fluxoComPergunta() }, etapas)
    assert.equal(salvo.origem, 'salvo')
    assert.equal(salvo.versao, 2)
  })

  test('F12-P16: validar o quadro soma os problemas do conteúdo (mensagem vazia) aos do quadro, sem os avisos de espera do v1', () => {
    const plano = planGraphSave(corpo(fluxoComPergunta(), [{ ...texto(1), texto: '' } as Step, texto(4)]))
    assert.equal(plano.ok, true)
    if (!plano.ok) return
    const problemas = validateGraphFlow(fluxoComPergunta(), plano.flow, CTX)
    assert.ok(problemas.some(item => item.bloco === uuid(1) && item.gravidade === 'erro'))
    assert.equal(problemas.some(item => item.codigo === 'ESPERA_CURTA' || item.codigo === 'PRIMEIRA_ESPERA_CURTA'), false)
  })

  test('F12-P17: a simulação mostra um caminho por ramo, cada um com as mensagens que ele manda', () => {
    const plano = planGraphSave(corpo(fluxoBoleto(), [verifica(2), texto(3)]))
    assert.equal(plano.ok, true)
    if (!plano.ok) return
    const resultado = simulateGraph({
      grafo: fluxoBoleto(),
      fluxo: plano.flow,
      templateBodies: new Map(),
      produto: { nome: 'Curso', id: 1, preco: 9700 } as never,
      now: T0,
    })
    assert.equal(resultado.caminhos.length, 2)
    assert.deepEqual(resultado.caminhos.map(caminho => caminho.mensagens).sort(), [0, 1])
    assert.ok(resultado.notas.every(nota => !nota.includes('\u2014')))
  })
})

describe('Fatia 12: correções da revisão independente (regras puras)', () => {
  test('F12-P18: o limite da tag é 50 (o mesmo das rotas de tags); 51 caracteres é recusado na validação e no esquema, 50 passa', () => {
    assert.equal(GRAPH_LIMITS.maxTag, 50)
    const comTag = (tag: string): Graph => ({
      v: 2,
      nos: [gatilho, no(1, 'condicao', { condicao: { tipo: 'tem_tag', tag } }), no(2, 'mensagem')],
      arestas: [liga(GATILHO_KEY, 'saida', uuid(1)), liga(uuid(1), 'sim', uuid(2))],
    })
    const longa = validateGraphContent(comTag('a'.repeat(51)), { recuperacao: true })
    assert.ok(longa.some(item => item.codigo === 'GRAFO_TAG_LONGA' && item.gravidade === 'erro' && item.mensagem.includes('50 caracteres')))
    assert.equal(validateGraphContent(comTag('a'.repeat(50)), { recuperacao: true }).some(item => item.codigo === 'GRAFO_TAG_LONGA'), false)
    assert.equal(GraphSchema.safeParse(comTag('a'.repeat(51))).success, false)
    assert.equal(GraphSchema.safeParse(comTag('a'.repeat(50))).success, true)
  })

  test('F12-P19: aviso quando "Parar quando a pessoa pagar" está ligada e há linha na saída Sim de Verificar compra; só aviso, nunca erro', () => {
    const comSim: Graph = {
      v: 2,
      nos: [gatilho, espera(1, 30), no(2, 'verificar_compra'), no(3, 'mensagem'), no(4, 'mensagem')],
      arestas: [liga(GATILHO_KEY, 'saida', uuid(1)), liga(uuid(1), 'saida', uuid(2)), liga(uuid(2), 'nao', uuid(3)), liga(uuid(2), 'sim', uuid(4))],
    }
    const ligado = validateGraphContent(comSim, { recuperacao: true, pararAoPagar: true })
    const aviso = ligado.find(item => item.codigo === 'GRAFO_PAGOU_ENCERRA')
    assert.ok(aviso)
    assert.equal(aviso?.gravidade, 'aviso')
    assert.equal(aviso?.bloco, uuid(2))
    assert.ok(aviso?.mensagem.includes('Parar quando a pessoa pagar'))
    assert.ok(aviso?.mensagem.includes('Sim'))
    assert.equal(aviso?.mensagem.includes('\u2014'), false)
    assert.equal(validateGraphContent(comSim, { recuperacao: true, pararAoPagar: false }).some(item => item.codigo === 'GRAFO_PAGOU_ENCERRA'), false)
    assert.equal(validateGraphContent(comSim, { recuperacao: true }).some(item => item.codigo === 'GRAFO_PAGOU_ENCERRA'), false)
    // Sim sem linha (o fluxo do boleto de sempre): nada a avisar
    assert.equal(validateGraphContent(fluxoBoleto(), { recuperacao: true, pararAoPagar: true }).some(item => item.codigo === 'GRAFO_PAGOU_ENCERRA'), false)
  })
})
