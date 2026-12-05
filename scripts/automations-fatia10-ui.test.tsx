// Testes de interface da Fatia 10 (T4: F10-U1 a F10-U6 e a parte de telas do F10-P11).
// Sem banco e sem rede; renderização estática com renderToStaticMarkup e checagens estáticas em src/components/automations/.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { templateMapKey } from '../src/lib/automations/mapping'
import type { FlowSave, Rules } from '../src/lib/automations/schemas'
import {
  buildActivationSummary,
  simulateActivation,
  type SimulationResult,
  type SummaryLine,
} from '../src/lib/automations/simulation'
import { ActivationDialogBody } from '../src/components/automations/activation-dialog'
import type { EditorStep } from '../src/components/automations/flow-reducer'
import {
  getPauseBannerMessage,
  PauseBanner,
  readPausaGeralFromMotor,
  shouldShowEditorPauseBanner,
  shouldShowListPauseBanner,
  type PauseBannerVariant,
} from '../src/components/automations/pause-banner'
import { RulesPanel } from '../src/components/automations/rules-panel'
import { SimulationTable } from '../src/components/automations/simulation-table'
import type { ActivationPreviewDto } from '../src/components/automations/types'
import { WaitPanel } from '../src/components/automations/wait-panel'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const noop = () => {}

const UUID_1 = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'

// Segunda-feira 07/12/2026 10:00 America/Sao_Paulo (sem horário de verão).
const TEST_T0 = new Date('2026-12-07T13:00:00.000Z')

const FIXED_NOTES = [
  'Simulação com uma venda de exemplo. Nenhuma mensagem real é criada nem enviada.',
  'Cada envio pode atrasar até 5 minutos, porque o envio roda a cada 5 minutos.',
  'Os horários seguem o horário de Brasília.',
]

function collectTsFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full))
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      out.push(full)
    }
  }
  return out.sort()
}

function makeRules(overrides: Partial<Rules> = {}): Rules {
  return {
    janela: null,
    pararQuando: {
      pagamento: true,
      reembolso: true,
      resposta: false,
    },
    maxPor24h: 2,
    ...overrides,
  }
}

function makeWaitStep(overrides: Partial<Extract<EditorStep, { tipo: 'modelo' }>> = {}): EditorStep {
  return {
    chave: UUID_1,
    esperarMinutos: 30,
    ativo: true,
    tipo: 'modelo',
    modelo: {
      nome: 'boleto_lembrete',
      idioma: 'pt_BR',
      variaveis: { '1': '{primeiro_nome}' },
    },
    unidade: 'min',
    ...overrides,
  }
}

function makeFlow(overrides: Partial<FlowSave> = {}): FlowSave {
  return {
    revisao: 1,
    nome: 'Lembrete boleto Hotmart',
    gatilho: {
      plataforma: 'hotmart',
      evento: 'boleto_gerado',
      produtoIds: [],
    },
    regras: makeRules(),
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
      },
    ],
    ...overrides,
  }
}

function makeSimulation(overrides: Partial<SimulationResult> = {}): SimulationResult {
  return {
    cenarios: [
      {
        id: 'agora',
        rotulo: 'Venda agora',
        eventoEmUtc: '2026-12-07T13:00:00.000Z',
        eventoEmBrasilia: 'seg 07/12/2026 10:00',
        envios: [
          {
            ordem: 1,
            chaveEtapa: UUID_1,
            posicaoEtapa: 1,
            tipo: 'modelo',
            minutosDesdeEvento: 30,
            previstoEmUtc: '2026-12-07T13:30:00.000Z',
            previstoEmBrasilia: 'seg 07/12/2026 10:30',
            adiado: false,
            motivoAdiamento: null,
            adiadoParaTexto: null,
            texto: 'Olá Maria Silva, seu boleto está pronto (contato 5511999990001).',
            variaveisSemValor: [],
            semCorpoDoModelo: false,
            confereSePagou: true,
          },
          {
            ordem: 2,
            chaveEtapa: UUID_2,
            posicaoEtapa: 2,
            tipo: 'modelo',
            minutosDesdeEvento: 1470,
            previstoEmUtc: '2026-12-08T12:00:00.000Z',
            previstoEmBrasilia: 'ter 08/12/2026 09:00',
            adiado: true,
            motivoAdiamento: 'fora_do_horario',
            adiadoParaTexto:
              'Adiado: fora do horário de envio desta automação (09:00 às 18:00 de Brasília).',
            texto: 'Olá Maria Silva, lembrete do boleto (contato 5511999990001).',
            variaveisSemValor: [],
            semCorpoDoModelo: false,
            confereSePagou: false,
          },
        ],
        alemDoHorizonte: 0,
        semHorarioPossivel: false,
      },
    ],
    notas: FIXED_NOTES,
    ...overrides,
  }
}

function makePreview(overrides: Partial<ActivationPreviewDto> = {}): ActivationPreviewDto {
  const defaultSummary: SummaryLine[] = buildActivationSummary({
    flow: makeFlow(),
    produtos: [],
    motor: 'desligado',
    plataformaTemMotor: true,
  })
  return {
    revisao: 1,
    statusAtual: 'rascunho',
    acao: 'ativar',
    podeAtivar: true,
    bloqueios: [],
    avisos: [],
    resumo: defaultSummary,
    simulacao: makeSimulation(),
    motor: { estado: 'desligado' },
    ...overrides,
  }
}

describe('Fatia 10 T4: testes de interface e estáticos de tela', () => {
  test('F10-U1: RulesPanel mostra horário sem restrição, janela própria e limite só em lembretes de pagamento', () => {
    // 1. Regra sem janela em boleto_gerado
    const boletoSemJanelaHtml = renderToStaticMarkup(
      <RulesPanel
        regras={makeRules({ janela: null })}
        evento="boleto_gerado"
        somenteLeitura={false}
        onChangeRules={noop}
      />,
    )
    assert.ok(
      boletoSemJanelaHtml.includes('Sem restrição de horário'),
      'regra sem janela deve mostrar "Sem restrição de horário"',
    )
    assert.ok(
      boletoSemJanelaHtml.includes('Cada mensagem sai no momento previsto, de dia ou de noite.'),
      'regra sem janela deve explicar envio a qualquer hora',
    )
    assert.equal(
      boletoSemJanelaHtml.toLowerCase().includes('horário de atendimento da empresa'),
      false,
      'não pode mais mencionar horário de atendimento da empresa',
    )
    assert.ok(
      boletoSemJanelaHtml.includes('Fora do horário, a mensagem espera a próxima abertura.'),
      'opção de janela deve avisar que fora do horário espera a próxima abertura',
    )
    assert.ok(
      boletoSemJanelaHtml.includes('Limite de lembretes de pagamento por pessoa'),
      'boleto_gerado deve mostrar o rótulo de limite de lembretes de pagamento',
    )
    assert.equal(
      boletoSemJanelaHtml.includes('Compra aprovada sai na hora'),
      false,
      'boleto_gerado não deve mostrar frase de compra aprovada',
    )
    assert.equal(
      boletoSemJanelaHtml.toLowerCase().includes('está enviando'),
      false,
      'nenhum texto pode afirmar envio em andamento',
    )

    // 2. Regra com janela própria (09:00 às 18:00) em boleto_gerado
    const comJanelaHtml = renderToStaticMarkup(
      <RulesPanel
        regras={makeRules({
          janela: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
        })}
        evento="boleto_gerado"
        somenteLeitura={false}
        onChangeRules={noop}
      />,
    )
    assert.ok(comJanelaHtml.includes('Só neste horário'))
    assert.ok(comJanelaHtml.includes('09:00'), 'deve renderizar o horário de início da janela')
    assert.ok(comJanelaHtml.includes('18:00'), 'deve renderizar o horário de fim da janela')
    assert.ok(comJanelaHtml.includes('Limite de lembretes de pagamento por pessoa'))
    assert.ok(comJanelaHtml.includes('h-11'), 'inputs de horário devem manter h-11 no celular')
    assert.ok(comJanelaHtml.includes('min-h-11'), 'botões de dias devem manter min-h-11 no celular')

    // 3. Regra em compra_aprovada: sem seletor de limite, mostra frase de envio imediato
    const compraAprovadaHtml = renderToStaticMarkup(
      <RulesPanel
        regras={makeRules({
          janela: null,
          pararQuando: { pagamento: false, reembolso: true, resposta: false },
        })}
        evento="compra_aprovada"
        somenteLeitura={false}
        onChangeRules={noop}
      />,
    )
    assert.equal(
      compraAprovadaHtml.includes('Limite de lembretes de pagamento por pessoa'),
      false,
      'compra_aprovada não deve exibir o rótulo de limite por pessoa',
    )
    assert.equal(
      compraAprovadaHtml.includes('Limite de mensagens automáticas por pessoa'),
      false,
      'rótulo antigo de limite não pode aparecer em compra_aprovada',
    )
    assert.ok(
      compraAprovadaHtml.includes(
        'Compra aprovada sai na hora e não entra no limite de mensagens por pessoa.',
      ),
      'compra_aprovada deve informar que sai na hora e não entra no limite',
    )
  })

  test('F10-U2: WaitPanel mostra conferência de pagamento em lembretes e oculta em compra_aprovada (cobre M28)', () => {
    const boletoEtapa0Html = renderToStaticMarkup(
      <WaitPanel
        step={makeWaitStep({ esperarMinutos: 30 })}
        stepIndex={0}
        evento="boleto_gerado"
        minutosDesdeEvento={30}
        totalFlowMinutes={30}
        problemas={[]}
        somenteLeitura={false}
        onChangeWait={noop}
      />,
    )
    assert.ok(
      boletoEtapa0Html.includes('e verifica se já pagou'),
      'boleto_gerado deve mostrar conferência de pagamento',
    )
    assert.ok(
      boletoEtapa0Html.includes('Espera 30 min e verifica se já pagou. Se pagou, não envia nada.'),
      'frase completa da primeira etapa em boleto_gerado deve aparecer',
    )
    assert.ok(
      boletoEtapa0Html.includes('text-cyan-800 dark:text-cyan-200'),
      'caixa de conferência deve manter contraste claro e escuro',
    )
    assert.equal(boletoEtapa0Html.toLowerCase().includes('está enviando'), false)

    // Piso de 30 minutos na 1a etapa quando minutosDesdeEvento < 30
    const boletoAbaixoDoPisoHtml = renderToStaticMarkup(
      <WaitPanel
        step={makeWaitStep({ esperarMinutos: 10 })}
        stepIndex={0}
        evento="boleto_gerado"
        minutosDesdeEvento={10}
        totalFlowMinutes={10}
        problemas={[]}
        somenteLeitura={false}
        onChangeWait={noop}
      />,
    )
    assert.ok(
      boletoAbaixoDoPisoHtml.includes(
        'Espera 30 min e verifica se já pagou. Se pagou, não envia nada.',
      ),
      'primeira etapa de recuperação deve respeitar piso de 30 minutos na frase',
    )

    // compra_aprovada (etapa 0 com 0 min e também com 30 min): nunca mostra a conferência
    const compra0Html = renderToStaticMarkup(
      <WaitPanel
        step={makeWaitStep({ esperarMinutos: 0 })}
        stepIndex={0}
        evento="compra_aprovada"
        minutosDesdeEvento={0}
        totalFlowMinutes={0}
        problemas={[]}
        somenteLeitura={false}
        onChangeWait={noop}
      />,
    )
    assert.equal(
      compra0Html.includes('e verifica se já pagou'),
      false,
      'compra_aprovada (0 min) não deve mostrar conferência de pagamento',
    )
    assert.equal(compra0Html.includes('Se pagou, não envia nada.'), false)
    assert.equal(
      compra0Html.includes('border-cyan-500/20'),
      false,
      'compra_aprovada não pode deixar a caixa de conferência vazia na tela',
    )

    const compra30Html = renderToStaticMarkup(
      <WaitPanel
        step={makeWaitStep({ esperarMinutos: 30 })}
        stepIndex={0}
        evento="compra_aprovada"
        minutosDesdeEvento={30}
        totalFlowMinutes={30}
        problemas={[]}
        somenteLeitura={false}
        onChangeWait={noop}
      />,
    )
    assert.equal(
      compra30Html.includes('e verifica se já pagou'),
      false,
      'compra_aprovada (30 min) não deve mostrar conferência de pagamento',
    )
  })

  test('F10-U3: PauseBanner exibe Pausar tudo e role=status nas 3 variantes, sem afirmar envio (cobre M29)', () => {
    const variants: PauseBannerVariant[] = ['editor', 'dialog', 'lista']
    const messages = new Set<string>()

    for (const variant of variants) {
      const msg = getPauseBannerMessage(variant)
      messages.add(msg)
      assert.ok(msg.includes('Pausar tudo'), `mensagem da variante ${variant} deve citar Pausar tudo`)
      assert.equal(
        msg.toLowerCase().includes('está enviando'),
        false,
        `mensagem da variante ${variant} não pode dizer "está enviando"`,
      )
      assert.equal(msg.includes('\u2014'), false, 'sem travessão em PauseBanner')
      assert.equal(msg.includes('\u2013'), false, 'sem meia-risca em PauseBanner')

      const html = renderToStaticMarkup(<PauseBanner variant={variant} />)
      assert.ok(html.length > 0, `PauseBanner(${variant}) não pode devolver vazio`)
      assert.ok(html.includes('role="status"'), `PauseBanner(${variant}) precisa de role="status"`)
      assert.ok(
        html.includes('Pausar tudo'),
        `HTML de PauseBanner(${variant}) deve conter Pausar tudo`,
      )
      assert.equal(
        html.toLowerCase().includes('está enviando'),
        false,
        `HTML de PauseBanner(${variant}) não pode conter "está enviando"`,
      )
      assert.ok(
        html.includes('text-amber-800 dark:text-amber-200'),
        `PauseBanner(${variant}) deve manter contraste claro/escuro`,
      )
    }

    assert.equal(messages.size, 3, 'getPauseBannerMessage deve devolver texto distinto por variante')
    assert.ok(
      getPauseBannerMessage('dialog').includes('nada será enviado até reativar'),
      'variante dialog deve seguir R-G7 ("nada será enviado até reativar")',
    )
  })

  test('F10-U4: SimulationTable exibe marca de conferência de pagamento só quando confereSePagou é true e integra simulateActivation (cobre M27)', () => {
    // 1. Fixture direta: linha 1 com confereSePagou=true, linha 2 adiada por fora_do_horario com confereSePagou=false
    const mixedHtml = renderToStaticMarkup(<SimulationTable simulacao={makeSimulation()} />)
    assert.ok(
      mixedHtml.includes('Confere se já pagou antes de enviar'),
      'envio com confereSePagou true deve mostrar a marca na situação',
    )
    assert.ok(
      mixedHtml.includes('Adiado: fora do horário de envio'),
      'linha adiada por fora_do_horario deve continuar mostrando o rótulo de adiamento',
    )

    // 2. Fixture onde confereSePagou é false ou ausente: não pode aparecer
    const withoutCheckSim = makeSimulation({
      cenarios: [
        {
          id: 'agora',
          rotulo: 'Venda agora',
          eventoEmUtc: '2026-12-07T13:00:00.000Z',
          eventoEmBrasilia: 'seg 07/12/2026 10:00',
          envios: [
            {
              ordem: 1,
              chaveEtapa: UUID_1,
              posicaoEtapa: 1,
              tipo: 'texto',
              minutosDesdeEvento: 0,
              previstoEmUtc: '2026-12-07T13:00:00.000Z',
              previstoEmBrasilia: 'seg 07/12/2026 10:00',
              adiado: false,
              motivoAdiamento: null,
              adiadoParaTexto: null,
              texto: 'Olá Maria Silva, obrigado pela compra (contato 5511999990001).',
              variaveisSemValor: [],
              semCorpoDoModelo: false,
              confereSePagou: false,
            },
            {
              ordem: 2,
              chaveEtapa: UUID_2,
              posicaoEtapa: 2,
              tipo: 'texto',
              minutosDesdeEvento: 10,
              previstoEmUtc: '2026-12-07T13:10:00.000Z',
              previstoEmBrasilia: 'seg 07/12/2026 10:10',
              adiado: false,
              motivoAdiamento: null,
              adiadoParaTexto: null,
              texto: 'Olá Maria Silva, seu acesso está disponível.',
              variaveisSemValor: [],
              semCorpoDoModelo: false,
            },
          ],
          alemDoHorizonte: 0,
          semHorarioPossivel: false,
        },
      ],
    })
    const withoutCheckHtml = renderToStaticMarkup(<SimulationTable simulacao={withoutCheckSim} />)
    assert.equal(
      withoutCheckHtml.includes('Confere se já pagou antes de enviar'),
      false,
      'confereSePagou false ou ausente não deve mostrar a marca de conferência',
    )

    // 3. Integração real com simulateActivation (mata M27 diretamente em T4)
    const templateBodies = new Map<string, string | null>([
      [templateMapKey('boleto_lembrete', 'pt_BR'), 'Olá {{1}}, seu boleto está em {{2}}.'],
    ])
    const realBoletoSim = simulateActivation({
      flow: makeFlow(),
      templateBodies,
      produto: null,
      now: TEST_T0,
    })
    assert.equal(realBoletoSim.cenarios[0].envios[0]?.confereSePagou, true)
    const realBoletoHtml = renderToStaticMarkup(<SimulationTable simulacao={realBoletoSim} />)
    assert.ok(
      realBoletoHtml.includes('Confere se já pagou antes de enviar'),
      'SimulationTable alimentada por simulateActivation(boleto_gerado) deve exibir a marca',
    )

    const realCompraSim = simulateActivation({
      flow: makeFlow({
        gatilho: { plataforma: 'hotmart', evento: 'compra_aprovada', produtoIds: [] },
        regras: makeRules({
          pararQuando: { pagamento: false, reembolso: true, resposta: false },
        }),
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 0,
            ativo: true,
            tipo: 'texto',
            texto: 'Olá {primeiro_nome}, compra confirmada.',
          },
        ],
      }),
      templateBodies,
      produto: null,
      now: TEST_T0,
    })
    assert.equal(realCompraSim.cenarios[0].envios[0]?.confereSePagou, false)
    const realCompraHtml = renderToStaticMarkup(<SimulationTable simulacao={realCompraSim} />)
    assert.equal(
      realCompraHtml.includes('Confere se já pagou antes de enviar'),
      false,
      'SimulationTable alimentada por simulateActivation(compra_aprovada) não deve exibir a marca',
    )
  })

  test('F10-U5: ActivationDialogBody mostra PauseBanner quando pausaGeral=true e oculta quando false, além do resumo atualizado (cobre M29 e M30)', () => {
    const preview = makePreview()

    const withPauseHtml = renderToStaticMarkup(
      <ActivationDialogBody
        pausaGeral={true}
        acao="ativar"
        fase="pronto"
        previa={preview}
        erro={null}
        confirmado={false}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(
      withPauseHtml.includes('O motor está desligado para esta empresa.'),
      'aviso do motor deve continuar aparecendo junto do aviso de pausa',
    )
    assert.ok(
      withPauseHtml.includes('Pausar tudo'),
      'com pausaGeral=true o diálogo deve mostrar o PauseBanner',
    )
    assert.ok(
      withPauseHtml.includes('Você pode ativar, mas nada será enviado até reativar tudo.'),
      'variante dialog do PauseBanner deve aparecer no corpo do diálogo',
    )
    assert.ok(
      withPauseHtml.includes(
        'Sem restrição de horário: cada mensagem sai no momento previsto, de dia ou de noite.',
      ),
      'resumo dentro do diálogo deve exibir o texto novo da linha horario (cobre M30)',
    )
    assert.ok(
      withPauseHtml.includes('Confere se pagou'),
      'resumo de boleto_gerado no diálogo deve mostrar a linha Confere se pagou',
    )
    assert.equal(
      withPauseHtml.toLowerCase().includes('horário de atendimento da empresa'),
      false,
      'resumo no diálogo não pode voltar ao texto antigo de horário',
    )
    assert.equal(
      withPauseHtml.toLowerCase().includes('está enviando'),
      false,
      'diálogo não pode afirmar envio em andamento',
    )

    const withoutPauseHtml = renderToStaticMarkup(
      <ActivationDialogBody
        pausaGeral={false}
        acao="ativar"
        fase="pronto"
        previa={preview}
        erro={null}
        confirmado={false}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(withoutPauseHtml.includes('O motor está desligado para esta empresa.'))
    assert.equal(
      withoutPauseHtml.includes('Pausar tudo'),
      false,
      'com pausaGeral=false o PauseBanner não pode aparecer',
    )

    const defaultPauseHtml = renderToStaticMarkup(
      <ActivationDialogBody
        acao="ativar"
        fase="pronto"
        previa={preview}
        erro={null}
        confirmado={false}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.equal(
      defaultPauseHtml.includes('Pausar tudo'),
      false,
      'com pausaGeral omitida o PauseBanner não pode aparecer',
    )
  })

  test('F10-U7: decisão do aviso de Pausar tudo (lista, editor e leitura da resposta) em funções puras', () => {
    // Leitura da resposta: só `true` explícito liga o aviso. Ausente (motor desligado ou leitura que falhou) = sem aviso.
    assert.equal(readPausaGeralFromMotor({ pausaGeral: true }), true)
    assert.equal(readPausaGeralFromMotor({ pausaGeral: false }), false)
    assert.equal(readPausaGeralFromMotor({}), false)
    assert.equal(readPausaGeralFromMotor(undefined), false)
    assert.equal(readPausaGeralFromMotor(null), false)

    // Lista: precisa de pausa ligada E de ao menos uma automação ativa.
    assert.equal(shouldShowListPauseBanner(true, ['ativa', 'rascunho']), true)
    assert.equal(shouldShowListPauseBanner(true, ['rascunho', 'pausada']), false)
    assert.equal(shouldShowListPauseBanner(true, []), false)
    assert.equal(shouldShowListPauseBanner(false, ['ativa']), false)

    // Editor: só automação ativa ou pausada; rascunho e arquivada não mostram.
    assert.equal(shouldShowEditorPauseBanner(true, 'ativa'), true)
    assert.equal(shouldShowEditorPauseBanner(true, 'pausada'), true)
    assert.equal(shouldShowEditorPauseBanner(true, 'rascunho'), false)
    assert.equal(shouldShowEditorPauseBanner(true, 'arquivada'), false)
    assert.equal(shouldShowEditorPauseBanner(false, 'ativa'), false)
  })

  test('F10-U6b: pausaGeral passa por todos os níveis do diálogo de ativação e lista e editor usam as funções puras', () => {
    const dialogSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/activation-dialog.tsx'),
      'utf8',
    )
    // Dialog -> Session e Session -> Body: duas passagens `pausaGeral={pausaGeral}`.
    assert.equal(
      dialogSrc.split('pausaGeral={pausaGeral}').length - 1,
      2,
      'pausaGeral deve ser repassada do Dialog para a Session e da Session para o Body',
    )
    assert.equal(
      dialogSrc.split('pausaGeral?: boolean').length - 1,
      3,
      'Props do Body, da Session e do Dialog devem declarar pausaGeral',
    )
    const listSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/automation-list.tsx'),
      'utf8',
    )
    assert.ok(listSrc.includes('readPausaGeralFromMotor(payload.motor)'))
    assert.ok(listSrc.includes('shouldShowListPauseBanner(pausaGeral'))
    const editorSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/automation-editor.tsx'),
      'utf8',
    )
    assert.ok(editorSrc.includes('readPausaGeralFromMotor(catalogPayload.motor)'))
    assert.ok(editorSrc.includes('shouldShowEditorPauseBanner(pausaGeral, state.status)'))
    assert.ok(editorSrc.includes('pausaGeral={pausaGeral}'), 'o editor deve repassar pausaGeral ao diálogo')

    // Resumo do desenho do fluxo: o limite por contato só vale para lembretes de pagamento (a rota do canvas não roda aqui).
    const canvasSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/flow-canvas.tsx'),
      'utf8',
    )
    assert.match(
      canvasSrc,
      /const limitText = isRecoveryTrigger\(data\.evento\)\s*\?\s*`Máx\. \$\{data\.regras\.maxPor24h\}\/24h`\s*:\s*'Sem limite por contato'/,
      'o limite do resumo do canvas só pode aparecer em gatilho de recuperação',
    )
  })

  test('F10-U6: contraste claro/escuro nas classes novas, alvo h-11 no celular e save-bar acima da barra de abas', () => {
    const pauseBannerSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/pause-banner.tsx'),
      'utf8',
    )
    assert.ok(
      pauseBannerSrc.includes('text-amber-800 dark:text-amber-200'),
      'pause-banner.tsx deve usar par claro/escuro text-amber-800 dark:text-amber-200',
    )
    assert.ok(
      pauseBannerSrc.includes('text-amber-600 dark:text-amber-400'),
      'ícone de pause-banner.tsx deve usar par claro/escuro text-amber-600 dark:text-amber-400',
    )
    assert.equal(
      pauseBannerSrc.includes('text-amber-300'),
      false,
      'pause-banner.tsx não pode usar text-amber-300 no tema claro',
    )
    assert.ok(pauseBannerSrc.includes('role="status"'))
    assert.equal(pauseBannerSrc.toLowerCase().includes('está enviando'), false)

    const waitPanelSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/wait-panel.tsx'),
      'utf8',
    )
    assert.ok(
      waitPanelSrc.includes('text-cyan-800 dark:text-cyan-200'),
      'caixa de conferência em wait-panel.tsx deve usar text-cyan-800 dark:text-cyan-200',
    )
    assert.ok(
      waitPanelSrc.includes('text-cyan-600 dark:text-cyan-400'),
      'ícone da caixa de conferência em wait-panel.tsx deve usar text-cyan-600 dark:text-cyan-400',
    )
    assert.ok(
      waitPanelSrc.includes('h-11 md:h-9'),
      'controles em wait-panel.tsx devem manter h-11 no celular',
    )

    const rulesPanelSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/rules-panel.tsx'),
      'utf8',
    )
    assert.ok(
      rulesPanelSrc.includes('h-11 md:h-9'),
      'inputs e select em rules-panel.tsx devem manter h-11 no celular',
    )
    assert.ok(
      rulesPanelSrc.includes('min-h-11'),
      'botões e rádios em rules-panel.tsx devem manter min-h-11 no celular',
    )

    const saveBarSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/save-bar.tsx'),
      'utf8',
    )
    assert.ok(
      saveBarSrc.includes('bottom-[calc(4rem+env(safe-area-inset-bottom))]'),
      'save-bar.tsx (intocado) deve continuar acima da barra de abas no celular',
    )

    // Conferência de encadeamento da pausa geral na lista, editor e diálogo
    const listSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/automation-list.tsx'),
      'utf8',
    )
    assert.ok(listSrc.includes('<PauseBanner variant="lista" />'))
    assert.ok(listSrc.includes('setPausaGeral(readPausaGeralFromMotor(payload.motor))'))

    const editorSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/automation-editor.tsx'),
      'utf8',
    )
    assert.ok(editorSrc.includes('<PauseBanner variant="editor" />'))
    assert.ok(editorSrc.includes('pausaGeral={pausaGeral}'))

    const dialogSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/activation-dialog.tsx'),
      'utf8',
    )
    assert.ok(dialogSrc.includes('{pausaGeral ? <PauseBanner variant="dialog" /> : null}'))
  })

  test('F10-P11 (parte de telas): src/components/automations sem SEND_FLOOR nem literais 08:00/21:00 fora de DEFAULT_CUSTOM_WINDOW', () => {
    const componentsDir = path.join(REPO_ROOT, 'src/components/automations')
    const files = collectTsFiles(componentsDir)
    assert.ok(files.length > 0, 'deve encontrar arquivos em src/components/automations')

    for (const filePath of files) {
      const rel = path.relative(REPO_ROOT, filePath)
      const base = path.basename(filePath)
      const content = fs.readFileSync(filePath, 'utf8')

      assert.equal(content.includes('SEND_FLOOR'), false, `SEND_FLOOR encontrado em ${rel}`)
      assert.equal(
        content.includes('Nunca envia antes'),
        false,
        `texto antigo "Nunca envia antes" encontrado em ${rel}`,
      )

      if (base === 'rules-panel.tsx') {
        const defaultWindowMatch = content.match(
          /const DEFAULT_CUSTOM_WINDOW[\s\S]*?=\s*\{[\s\S]*?\}/,
        )
        assert.ok(defaultWindowMatch, 'rules-panel.tsx deve definir DEFAULT_CUSTOM_WINDOW')
        const withoutDefaultWindow = content.replace(defaultWindowMatch[0], '')
        assert.equal(
          withoutDefaultWindow.includes('08:00'),
          false,
          'rules-panel.tsx só pode ter 08:00 dentro de DEFAULT_CUSTOM_WINDOW',
        )
        assert.equal(
          withoutDefaultWindow.includes('21:00'),
          false,
          'rules-panel.tsx só pode ter 21:00 dentro de DEFAULT_CUSTOM_WINDOW',
        )
      } else {
        assert.equal(content.includes('08:00'), false, `literal 08:00 encontrado em ${rel}`)
        assert.equal(content.includes('21:00'), false, `literal 21:00 encontrado em ${rel}`)
      }
    }

    // Conferência dos textos antigos substituídos em rules-panel.tsx e flow-canvas.tsx (E-CANVAS licenciada)
    const rulesSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/rules-panel.tsx'),
      'utf8',
    )
    assert.doesNotMatch(rulesSrc, /horário de atendimento da empresa/i)

    const canvasSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/components/automations/flow-canvas.tsx'),
      'utf8',
    )
    assert.doesNotMatch(canvasSrc, /horário de atendimento da empresa/i)
    assert.ok(
      canvasSrc.includes("'Sem restrição de horário'"),
      'E-CANVAS deve mostrar Sem restrição de horário no resumo do fluxo',
    )
    assert.ok(
      canvasSrc.includes("'Sem limite por contato'"),
      'E-CANVAS deve mostrar Sem limite por contato em compra aprovada',
    )
  })
})
