import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SimulationResult, SummaryLine } from '../src/lib/automations/simulation'
import { getPlatformsOnLegacyFlow, validateActivation } from '../src/lib/automations/activation-validate'
import { buildActivationSummary } from '../src/lib/automations/simulation'
import type { AutomationPlatform } from '../src/lib/automations/catalog'
import { AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY } from '../src/lib/automations/constants'
import type { Problema } from '../src/lib/automations/validate'
import { ActivationDialogBody } from '../src/components/automations/activation-dialog'
import { ActivationSummary } from '../src/components/automations/activation-summary'
import { EngineBanner } from '../src/components/automations/engine-banner'
import { LifecycleToast } from '../src/components/automations/lifecycle-toast'
import { SaveBar, STATUS_LABELS } from '../src/components/automations/save-bar'
import { SimulationTable } from '../src/components/automations/simulation-table'
import {
  getLifecycleConfirmCopy,
  isLifecycleConfirmDisabled,
  LifecycleConfirmContent,
} from '../src/components/automations/status-actions'
import type { ActivationPreviewDto } from '../src/components/automations/types'

const noop = () => {}

const FIXED_NOTES = [
  'Simulação com uma venda de exemplo. Nenhuma mensagem real é criada nem enviada.',
  'Cada envio pode atrasar até 10 minutos, porque o envio roda a cada 10 minutos.',
  'Os horários seguem o horário de Brasília.',
]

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
            chaveEtapa: '11111111-1111-4111-8111-111111111111',
            posicaoEtapa: 1,
            tipo: 'modelo',
            minutosDesdeEvento: 30,
            previstoEmUtc: '2026-12-07T13:30:00.000Z',
            previstoEmBrasilia: 'seg 07/12/2026 10:30',
            adiado: false,
            motivoAdiamento: null,
            adiadoParaTexto: null,
            texto: 'Olá Maria Silva, seu boleto está pronto para pagamento (contato 5511999990001).',
            variaveisSemValor: [],
            semCorpoDoModelo: false,
          },
          {
            ordem: 2,
            chaveEtapa: '22222222-2222-4222-8222-222222222222',
            posicaoEtapa: 2,
            tipo: 'modelo',
            minutosDesdeEvento: 1470,
            previstoEmUtc: '2026-12-08T11:00:00.000Z',
            previstoEmBrasilia: 'ter 08/12/2026 08:00',
            adiado: true,
            motivoAdiamento: 'fora_do_horario',
            adiadoParaTexto: 'Adiado: fora do horário de envio (08:00 às 21:00 de Brasília).',
            texto: 'Olá Maria Silva, lembrete do boleto com vencimento em {boleto_validade}.',
            variaveisSemValor: ['{boleto_validade}'],
            semCorpoDoModelo: false,
          },
        ],
        alemDoHorizonte: 0,
        semHorarioPossivel: false,
      },
      {
        id: 'noite',
        rotulo: 'Venda hoje às 22:00 (Brasília)',
        eventoEmUtc: '2026-12-08T01:00:00.000Z',
        eventoEmBrasilia: 'seg 07/12/2026 22:00',
        envios: [],
        alemDoHorizonte: 0,
        semHorarioPossivel: false,
      },
    ],
    notas: FIXED_NOTES,
    ...overrides,
  }
}

function makeSummaryLines(): SummaryLine[] {
  return [
    {
      id: 'quando',
      titulo: 'Quando',
      texto: 'Quando a Hotmart avisar «Boleto gerado» para Curso Exemplo.',
    },
    {
      id: 'mensagens',
      titulo: 'Mensagens',
      texto: '2 mensagens ativas: 1ª 30 minutos depois do evento (modelo «boleto_1»).',
    },
    {
      id: 'horario',
      titulo: 'Horário',
      texto:
        'Sem restrição de horário: cada mensagem sai no momento previsto, de dia ou de noite.',
    },
    {
      id: 'motor',
      titulo: 'Motor',
      texto:
        'O motor de automações está DESLIGADO para esta empresa. A regra ficará ativa, mas nada será enviado até ele ser ligado.',
    },
  ]
}

function makePreview(overrides: Partial<ActivationPreviewDto> = {}): ActivationPreviewDto {
  return {
    revisao: 3,
    statusAtual: 'rascunho',
    acao: 'ativar',
    podeAtivar: true,
    bloqueios: [],
    avisos: [],
    resumo: makeSummaryLines(),
    simulacao: makeSimulation(),
    motor: { estado: 'desligado' },
    ...overrides,
  }
}

function extractButtonsHtml(html: string): string[] {
  const matches = html.match(/<button\b[\s\S]*?<\/button>/g)
  return matches ?? []
}

function isButtonDisabled(buttonHtml: string): boolean {
  const openTagMatch = buttonHtml.match(/^<button\b[^>]*>/)
  if (!openTagMatch) return false
  const withoutClass = openTagMatch[0].replace(/\bclass="[^"]*"/, '')
  return /\sdisabled(?:=""|(?=\s|>))/.test(withoutClass)
}

describe('UI-1: EngineBanner', () => {
  test('retorna vazio quando motor está ligado ou ausente', () => {
    assert.equal(renderToStaticMarkup(<EngineBanner estado="ligado" variant="editor" />), '')
    assert.equal(renderToStaticMarkup(<EngineBanner estado={null} variant="editor" />), '')
    assert.equal(renderToStaticMarkup(<EngineBanner estado="ligado" variant="dialog" />), '')
    assert.equal(renderToStaticMarkup(<EngineBanner estado="ligado" variant="lista" />), '')
  })

  test('motor desligado no editor exibe texto exato, role=status e contraste claro/escuro', () => {
    const html = renderToStaticMarkup(<EngineBanner estado="desligado" variant="editor" />)
    assert.ok(
      html.includes(
        'Regra ativa, mas o motor está desligado para esta empresa. Nada é enviado até ele ser ligado.',
      ),
      'texto exato de E.2.1 para editor deve aparecer',
    )
    assert.ok(html.includes('role="status"'), 'banner deve ter role="status"')
    assert.ok(html.includes('text-amber-800'), 'deve usar text-amber-800 no tema claro')
    assert.ok(html.includes('dark:text-amber-200'), 'deve usar dark:text-amber-200 no tema escuro')
    assert.ok(!html.includes('text-amber-300'), 'nunca usar text-amber-300 sobre fundo claro')
  })

  test('motor desligado no diálogo e na lista exibem textos específicos da variante', () => {
    const dialogHtml = renderToStaticMarkup(<EngineBanner estado="desligado" variant="dialog" />)
    assert.ok(
      dialogHtml.includes(
        'O motor está desligado para esta empresa. Você pode ativar, mas nada será enviado até ele ser ligado.',
      ),
    )

    const listHtml = renderToStaticMarkup(<EngineBanner estado="desligado" variant="lista" />)
    assert.ok(
      listHtml.includes(
        'Há automações ativas, mas o motor está desligado para esta empresa. Nada é enviado até ele ser ligado.',
      ),
    )
  })

  test('empresa excluída exibe mensagem própria em qualquer variante', () => {
    for (const variant of ['editor', 'dialog', 'lista'] as const) {
      const html = renderToStaticMarkup(<EngineBanner estado="excluida" variant={variant} />)
      assert.ok(
        html.includes(
          'Esta empresa está fora do motor de automações. Nenhuma regra envia mensagens aqui.',
        ),
        `frase de empresa excluída ausente na variante ${variant}`,
      )
      assert.ok(html.includes('role="status"'))
      assert.ok(html.includes('text-amber-800'))
      assert.ok(html.includes('dark:text-amber-200'))
    }
  })
})

describe('UI-2: SimulationTable', () => {
  test('renderiza envios, adiamento, variável sem valor, notas fixas e layout responsivo', () => {
    const html = renderToStaticMarkup(<SimulationTable simulacao={makeSimulation()} />)

    assert.ok(html.includes('No horário'), 'deve indicar envio no horário')
    assert.ok(html.includes('Adiado: fora do horário de envio'), 'deve indicar motivo do adiamento')
    assert.ok(
      html.includes('Seria cancelada: falta {boleto_validade}'),
      'deve alertar variável sem valor',
    )
    assert.ok(html.includes('text-rose-800') && html.includes('dark:text-rose-200'))
    assert.ok(html.includes('hidden md:table'), 'tabela deve ficar escondida no celular')
    assert.ok(html.includes('md:hidden'), 'lista de cartões deve aparecer no celular')
    assert.ok(html.includes('aria-pressed="true"'), 'botão do cenário ativo deve ter aria-pressed')
    assert.ok(html.includes('aria-pressed="false"'), 'segundo cenário deve estar não selecionado')
    assert.ok(html.includes('<caption class="sr-only">'), 'tabela deve ter caption acessível')
    assert.ok(html.includes('<details'), 'texto completo deve estar em details')
    assert.ok(html.includes('Maria Silva'), 'fixture fictício deve ser renderizado')

    for (const nota of FIXED_NOTES) {
      assert.ok(html.includes(nota), `nota fixa ausente: ${nota}`)
    }
  })

  test('renderiza estado vazio, além do horizonte e sem horário possível', () => {
    const emptySim = makeSimulation({
      cenarios: [
        {
          id: 'agora',
          rotulo: 'Venda agora',
          eventoEmUtc: '2026-12-07T13:00:00.000Z',
          eventoEmBrasilia: 'seg 07/12/2026 10:00',
          envios: [],
          alemDoHorizonte: 2,
          semHorarioPossivel: false,
        },
      ],
    })
    const emptyHtml = renderToStaticMarkup(<SimulationTable simulacao={emptySim} />)
    assert.ok(emptyHtml.includes('Nenhum envio nos próximos 7 dias neste cenário.'))
    assert.ok(emptyHtml.includes('+2 mensagens depois de 7 dias, não listadas.'))

    const impossibleSim = makeSimulation({
      cenarios: [
        {
          id: 'agora',
          rotulo: 'Venda agora',
          eventoEmUtc: '2026-12-07T13:00:00.000Z',
          eventoEmBrasilia: 'seg 07/12/2026 10:00',
          envios: [],
          alemDoHorizonte: 0,
          semHorarioPossivel: true,
        },
      ],
    })
    const impossibleHtml = renderToStaticMarkup(<SimulationTable simulacao={impossibleSim} />)
    assert.ok(impossibleHtml.includes('A janela escolhida não deixa nenhum horário livre.'))
  })
})

describe('UI-3: ActivationSummary', () => {
  test('renderiza lista <dl> com todos os títulos e textos', () => {
    const linhas = makeSummaryLines()
    const html = renderToStaticMarkup(<ActivationSummary linhas={linhas} />)
    assert.ok(html.includes('<dl'), 'deve renderizar elemento <dl>')
    for (const linha of linhas) {
      assert.ok(html.includes(`<dt`), 'deve renderizar <dt>')
      assert.ok(html.includes(linha.titulo), `título ausente: ${linha.titulo}`)
      assert.ok(html.includes(linha.texto), `texto ausente: ${linha.texto}`)
    }
    assert.equal(renderToStaticMarkup(<ActivationSummary linhas={[]} />), '')
  })
})

describe('UI-3b: plataforma que segue no fluxo antigo aparece no diálogo de ativação e no resumo (mecanismo; hoje nenhuma empresa está presa)', () => {
  // Empresa sintética: o mapa do código está vazio (a Isabela entrou no motor da Kiwify em 10/12/2026), então o mecanismo é
  // provado injetando este slug DENTRO do teste e removendo no finally.
  const LEGACY_TEST_SLUG = 'empresa-fluxo-antigo-teste'
  function withLegacyFlow<T>(fn: () => T): T {
    const map = AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY as Record<string, readonly string[]>
    assert.equal(Object.prototype.hasOwnProperty.call(map, LEGACY_TEST_SLUG), false)
    map[LEGACY_TEST_SLUG] = ['kiwify']
    try {
      return fn()
    } finally {
      delete map[LEGACY_TEST_SLUG]
    }
  }

  function flowOn(plataforma: AutomationPlatform | null) {
    return {
      revisao: 1,
      nome: 'Boleto',
      gatilho: { plataforma, evento: 'boleto_gerado' as const, produtoIds: [] },
      regras: {
        janela: null,
        pararQuando: { pagamento: true, reembolso: true, resposta: false },
        maxPor24h: 2,
      },
      etapas: [
        {
          chave: '11111111-1111-4111-8111-111111111111',
          esperarMinutos: 30,
          ativo: true,
          tipo: 'texto' as const,
          texto: 'Olá, seu boleto está pronto.',
        },
      ],
    }
  }
  function problemasDa(plataforma: AutomationPlatform | null, empresaSlug: string = LEGACY_TEST_SLUG) {
    return validateActivation({
      flow: flowOn(plataforma),
      ruleId: 1,
      whatsappProvider: 'uazapi',
      modelosLocaisAprovados: new Set<string>(),
      outrasRegrasAtivas: [],
      produtosDaRegra: [],
      sequenciaAntiga: null,
      motor: 'ligado',
      empresaSlug,
    })
  }

  test('UI-3b-1: empresa com Kiwify presa: o diálogo mostra o motivo no bloco "O que impede de ativar" e bloqueia Confirmar', () => {
    const blocker = withLegacyFlow(() => problemasDa('kiwify')).find(p => p.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO')
    assert.ok(blocker, 'o validador devolve o código novo')
    const html = renderToStaticMarkup(
      <ActivationDialogBody
        acao="ativar"
        fase="pronto"
        previa={makePreview({ podeAtivar: false, bloqueios: [blocker], avisos: [] })}
        erro={null}
        confirmado={true}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(html.includes('O que impede de ativar'))
    assert.ok(
      html.includes('A Kiwify desta empresa segue no fluxo antigo; use Hotmart, Greenn, Zouti ou a API de eventos.'),
    )
    const confirmBtn = extractButtonsHtml(html).find(btn => btn.includes('>Confirmar<'))
    assert.ok(confirmBtn)
    assert.equal(isButtonDisabled(confirmBtn), true)
  })

  test('UI-3b-2: empresa com Kiwify presa + qualquer plataforma: o aviso aparece em "Avisos (não impedem)" e o resumo avisa que a Kiwify não dispara', () => {
    const aviso = withLegacyFlow(() => problemasDa(null)).find(p => p.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO')
    assert.ok(aviso)
    assert.equal(aviso.gravidade, 'aviso')
    const linhas = withLegacyFlow(() =>
      buildActivationSummary({
        flow: flowOn(null),
        produtos: [],
        motor: 'ligado',
        plataformaTemMotor: true,
        plataformasNoFluxoAntigo: getPlatformsOnLegacyFlow(LEGACY_TEST_SLUG),
      }),
    )
    const html = renderToStaticMarkup(
      <ActivationDialogBody
        acao="ativar"
        fase="pronto"
        previa={makePreview({ podeAtivar: true, bloqueios: [], avisos: [aviso], resumo: linhas })}
        erro={null}
        confirmado={true}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(html.includes('Avisos (não impedem)'))
    assert.ok(html.includes('Kiwify desta empresa segue no fluxo antigo e não dispara por esta automação'))
    assert.equal(html.includes('O que impede de ativar'), false)
    const confirmBtn = extractButtonsHtml(html).find(btn => btn.includes('>Confirmar<'))
    assert.ok(confirmBtn)
    assert.equal(isButtonDisabled(confirmBtn), false)
  })

  test('UI-3b-3: Isabela + Kiwify NÃO tem mais bloqueio nem aviso: o diálogo não mostra "O que impede de ativar" e Confirmar fica habilitado', () => {
    assert.deepEqual(getPlatformsOnLegacyFlow('isabela-fanini'), [])
    for (const plataforma of ['kiwify', null] as Array<AutomationPlatform | null>) {
      const problemas = problemasDa(plataforma, 'isabela-fanini')
      assert.equal(problemas.some(p => p.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO'), false, String(plataforma))
    }
    const linhas = buildActivationSummary({
      flow: flowOn('kiwify'),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
      plataformasNoFluxoAntigo: getPlatformsOnLegacyFlow('isabela-fanini'),
    })
    assert.equal(linhas.some(l => l.id === 'fluxo_antigo'), false)
    const html = renderToStaticMarkup(
      <ActivationDialogBody
        acao="ativar"
        fase="pronto"
        previa={makePreview({ podeAtivar: true, bloqueios: [], avisos: [], resumo: linhas })}
        erro={null}
        confirmado={true}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.equal(html.includes('O que impede de ativar'), false)
    assert.equal(html.includes('segue no fluxo antigo'), false)
    const confirmBtn = extractButtonsHtml(html).find(btn => btn.includes('>Confirmar<'))
    assert.ok(confirmBtn)
    assert.equal(isButtonDisabled(confirmBtn), false)
  })
})

describe('UI-4: SaveBar por status e variante mobile-sticky', () => {
  test('rascunho limpo exibe Ativar sem aria-disabled', () => {
    const html = renderToStaticMarkup(
      <SaveBar
        status="rascunho"
        sujo={false}
        sujoImpedeAtivar={false}
        salvando={false}
        somenteLeitura={false}
        errosCount={0}
        avisosCount={0}
        onSave={noop}
        onOpenProblems={noop}
        onActivate={noop}
      />,
    )

    const buttons = extractButtonsHtml(html)
    const activateButton = buttons.find(btn => btn.includes('>Ativar<'))
    assert.ok(activateButton, 'botão Ativar deve existir no rascunho')
    assert.ok(!activateButton.includes('aria-disabled="true"'), 'rascunho limpo não deve bloquear Ativar')
    assert.ok(activateButton.includes('h-11'), 'botão Ativar deve ter alvo h-11 no celular')
    assert.ok(!html.includes('Salve o rascunho antes de ativar'))
    assert.ok(!html.includes('>Pausar<'))
    assert.ok(!html.includes('>Retomar<'))
    assert.ok(!html.includes('>Arquivar<'))
  })

  test('rascunho sujo marca Ativar com aria-disabled=true e aviso de salvar antes', () => {
    const html = renderToStaticMarkup(
      <SaveBar
        status="rascunho"
        sujo={true}
        sujoImpedeAtivar={true}
        salvando={false}
        somenteLeitura={false}
        errosCount={0}
        avisosCount={0}
        onSave={noop}
        onOpenProblems={noop}
        onActivate={noop}
      />,
    )

    const buttons = extractButtonsHtml(html)
    const activateButton = buttons.find(btn => btn.includes('>Ativar<'))
    assert.ok(activateButton, 'botão Ativar deve existir no rascunho sujo')
    assert.ok(activateButton.includes('aria-disabled="true"'), 'rascunho sujo exige aria-disabled="true"')
    assert.ok(html.includes('Salve o rascunho antes de ativar.'))
  })

  test('ativa exibe Pausar e Arquivar sem Ativar, todos com h-11', () => {
    const html = renderToStaticMarkup(
      <SaveBar
        status="ativa"
        sujo={false}
        salvando={false}
        somenteLeitura={true}
        errosCount={0}
        avisosCount={0}
        onSave={noop}
        onOpenProblems={noop}
        onPause={noop}
        onArchive={noop}
      />,
    )

    const buttons = extractButtonsHtml(html)
    const pauseButton = buttons.find(btn => btn.includes('>Pausar<'))
    const archiveButton = buttons.find(btn => btn.includes('>Arquivar<'))
    assert.ok(pauseButton, 'regra ativa deve exibir Pausar')
    assert.ok(archiveButton, 'regra ativa deve exibir Arquivar')
    assert.ok(pauseButton.includes('h-11'), 'Pausar deve ter h-11')
    assert.ok(archiveButton.includes('h-11'), 'Arquivar deve ter h-11')
    assert.ok(!html.includes('>Ativar<'))
    assert.ok(!html.includes('>Retomar<'))
    assert.ok(!html.includes('Salvar rascunho'))
  })

  test('pausada exibe Retomar e Arquivar, ambos com h-11', () => {
    const html = renderToStaticMarkup(
      <SaveBar
        status="pausada"
        sujo={false}
        salvando={false}
        somenteLeitura={true}
        errosCount={0}
        avisosCount={0}
        onSave={noop}
        onOpenProblems={noop}
        onResume={noop}
        onArchive={noop}
      />,
    )

    const buttons = extractButtonsHtml(html)
    const resumeButton = buttons.find(btn => btn.includes('>Retomar<'))
    const archiveButton = buttons.find(btn => btn.includes('>Arquivar<'))
    assert.ok(resumeButton, 'regra pausada deve exibir Retomar')
    assert.ok(archiveButton, 'regra pausada deve exibir Arquivar')
    assert.ok(resumeButton.includes('h-11'), 'Retomar deve ter h-11')
    assert.ok(archiveButton.includes('h-11'), 'Arquivar deve ter h-11')
    assert.ok(!html.includes('>Ativar<'))
    assert.ok(!html.includes('>Pausar<'))
  })

  test('arquivada não exibe nenhum botão de ciclo de vida', () => {
    const html = renderToStaticMarkup(
      <SaveBar
        status="arquivada"
        sujo={false}
        salvando={false}
        somenteLeitura={true}
        errosCount={0}
        avisosCount={0}
        onSave={noop}
        onOpenProblems={noop}
      />,
    )

    assert.ok(!html.includes('>Ativar<'))
    assert.ok(!html.includes('>Pausar<'))
    assert.ok(!html.includes('>Retomar<'))
    assert.ok(!html.includes('>Arquivar<'))
    assert.ok(!html.includes('Salvar rascunho'))
  })

  test('variante mobile-sticky preserva posicionamento acima da barra de abas', () => {
    const html = renderToStaticMarkup(
      <SaveBar
        status="ativa"
        sujo={false}
        salvando={false}
        somenteLeitura={true}
        errosCount={0}
        avisosCount={0}
        onSave={noop}
        onOpenProblems={noop}
        onPause={noop}
        onArchive={noop}
        variant="mobile-sticky"
      />,
    )

    assert.ok(
      html.includes('bottom-[calc(4rem+env(safe-area-inset-bottom))]'),
      'barra de salvar no celular deve ficar acima da barra de abas',
    )
    for (const btn of extractButtonsHtml(html)) {
      assert.ok(btn.includes('h-11'), `botão sem alvo h-11 no celular: ${btn}`)
    }
  })
})

describe('UI-5: STATUS_LABELS com contraste claro/escuro', () => {
  test('pílulas de ativa e pausada usam -800 e dark:-200, nunca -600', () => {
    assert.ok(!STATUS_LABELS.ativa.className.includes('text-emerald-600'))
    assert.ok(STATUS_LABELS.ativa.className.includes('text-emerald-800'))
    assert.ok(STATUS_LABELS.ativa.className.includes('dark:text-emerald-200'))

    assert.ok(!STATUS_LABELS.pausada.className.includes('text-amber-600'))
    assert.ok(STATUS_LABELS.pausada.className.includes('text-amber-800'))
    assert.ok(STATUS_LABELS.pausada.className.includes('dark:text-amber-200'))

    const activeBarHtml = renderToStaticMarkup(
      <SaveBar
        status="ativa"
        sujo={false}
        salvando={false}
        somenteLeitura={true}
        errosCount={0}
        avisosCount={0}
        onSave={noop}
        onOpenProblems={noop}
      />,
    )
    assert.ok(activeBarHtml.includes('text-emerald-800 dark:text-emerald-200'))
    assert.ok(!activeBarHtml.includes('text-emerald-600'))

    const pausedBarHtml = renderToStaticMarkup(
      <SaveBar
        status="pausada"
        sujo={false}
        salvando={false}
        somenteLeitura={true}
        errosCount={0}
        avisosCount={0}
        onSave={noop}
        onOpenProblems={noop}
      />,
    )
    assert.ok(pausedBarHtml.includes('text-amber-800 dark:text-amber-200'))
    assert.ok(!pausedBarHtml.includes('text-amber-600'))
  })
})

describe('UI-6: LifecycleConfirmContent, ActivationDialogBody e LifecycleToast', () => {
  test('arquivar de ativa exige caixa de confirmação e bloqueia botão sem marcar', () => {
    const uncheckedHtml = renderToStaticMarkup(
      <LifecycleConfirmContent
        kind="arquivar"
        statusAtual="ativa"
        busy={false}
        erro={null}
        acknowledged={false}
        onAcknowledgedChange={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )

    assert.ok(uncheckedHtml.includes('Arquivar automação?'))
    assert.ok(uncheckedHtml.includes('Entendi que não dá para desfazer'))
    assert.ok(uncheckedHtml.includes('canceladas'))
    const buttonsUnchecked = extractButtonsHtml(uncheckedHtml)
    const archiveBtnUnchecked = buttonsUnchecked.find(btn => btn.includes('>Arquivar<'))
    assert.ok(archiveBtnUnchecked, 'botão Arquivar deve existir')
    assert.equal(
      isButtonDisabled(archiveBtnUnchecked),
      true,
      'botão Arquivar deve ficar desabilitado sem marcar a caixa',
    )

    const checkedHtml = renderToStaticMarkup(
      <LifecycleConfirmContent
        kind="arquivar"
        statusAtual="ativa"
        busy={false}
        erro={null}
        acknowledged={true}
        onAcknowledgedChange={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    const archiveBtnChecked = extractButtonsHtml(checkedHtml).find(btn => btn.includes('>Arquivar<'))
    assert.ok(archiveBtnChecked)
    assert.equal(
      isButtonDisabled(archiveBtnChecked),
      false,
      'botão Arquivar deve habilitar depois de marcar a caixa',
    )
  })

  test('pausar informa cancelamento das agendadas e não exige caixa de irreversibilidade', () => {
    const html = renderToStaticMarkup(
      <LifecycleConfirmContent
        kind="pausar"
        statusAtual="ativa"
        busy={false}
        erro={null}
        acknowledged={false}
        onAcknowledgedChange={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )

    assert.ok(html.includes('Pausar automação?'))
    assert.ok(html.includes('canceladas'))
    assert.ok(!html.includes('Entendi que não dá para desfazer'))
    assert.equal(getLifecycleConfirmCopy('arquivar', 'rascunho').requiresAck, false)
    assert.equal(getLifecycleConfirmCopy('arquivar', 'pausada').requiresAck, true)
  })

  test('ActivationDialogBody desabilita Confirmar com bloqueio ou sem confirmação e cobre estados carregando/erro', () => {
    const loadingHtml = renderToStaticMarkup(
      <ActivationDialogBody
        acao="ativar"
        fase="carregando"
        previa={null}
        erro={null}
        confirmado={false}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(loadingHtml.includes('role="status"'))
    assert.ok(loadingHtml.includes('Carregando o resumo'))

    const errorHtml = renderToStaticMarkup(
      <ActivationDialogBody
        acao="ativar"
        fase="erro"
        previa={null}
        erro="Não foi possível carregar o resumo. Tente de novo."
        confirmado={false}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(errorHtml.includes('role="alert"'))
    assert.ok(errorHtml.includes('Tentar de novo'))

    const blocker: Problema = {
      codigo: 'TEXTO_NA_API_OFICIAL',
      gravidade: 'erro',
      bloco: '11111111-1111-4111-8111-111111111111',
      mensagem: 'No WhatsApp oficial use um modelo aprovado.',
    }

    const blockedHtml = renderToStaticMarkup(
      <ActivationDialogBody
        acao="ativar"
        fase="pronto"
        previa={makePreview({ podeAtivar: false, bloqueios: [blocker] })}
        erro={null}
        confirmado={true}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(blockedHtml.includes('O que impede de ativar'))
    assert.ok(blockedHtml.includes('No WhatsApp oficial use um modelo aprovado.'))
    const blockedConfirmBtn = extractButtonsHtml(blockedHtml).find(btn =>
      btn.includes('>Confirmar<'),
    )
    assert.ok(blockedConfirmBtn)
    assert.equal(isButtonDisabled(blockedConfirmBtn), true)

    const readyUncheckedHtml = renderToStaticMarkup(
      <ActivationDialogBody
        acao="ativar"
        fase="pronto"
        previa={makePreview({ podeAtivar: true, bloqueios: [], avisos: [] })}
        erro={null}
        confirmado={false}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(!readyUncheckedHtml.includes('O que impede de ativar'))
    assert.ok(!readyUncheckedHtml.includes('Avisos (não impedem)'))
    const uncheckedConfirmBtn = extractButtonsHtml(readyUncheckedHtml).find(btn =>
      btn.includes('>Confirmar<'),
    )
    assert.ok(uncheckedConfirmBtn)
    assert.equal(isButtonDisabled(uncheckedConfirmBtn), true)

    const readyCheckedHtml = renderToStaticMarkup(
      <ActivationDialogBody
        acao="retomar"
        fase="pronto"
        previa={makePreview({ acao: 'retomar', podeAtivar: true, bloqueios: [], avisos: [] })}
        erro={null}
        confirmado={true}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(readyCheckedHtml.includes('Confirmo que quero retomar esta automação'))
    const checkedConfirmBtn = extractButtonsHtml(readyCheckedHtml).find(btn =>
      btn.includes('>Confirmar<'),
    )
    assert.ok(checkedConfirmBtn)
    assert.equal(isButtonDisabled(checkedConfirmBtn), false)
  })

  test('LifecycleToast posiciona acima da barra no celular e respeita role e contraste', () => {
    assert.equal(renderToStaticMarkup(<LifecycleToast toast={null} onDismiss={noop} />), '')

    const successHtml = renderToStaticMarkup(
      <LifecycleToast toast={{ tipo: 'sucesso', texto: 'Automação ativada.' }} onDismiss={noop} />,
    )
    assert.ok(successHtml.includes('role="status"'))
    assert.ok(successHtml.includes('bottom-[calc(9rem+env(safe-area-inset-bottom))]'))
    assert.ok(successHtml.includes('text-emerald-800 dark:text-emerald-200'))
    assert.ok(successHtml.includes('h-11'))

    const errorHtml = renderToStaticMarkup(
      <LifecycleToast toast={{ tipo: 'erro', texto: 'Falha ao pausar.' }} onDismiss={noop} />,
    )
    assert.ok(errorHtml.includes('role="alert"'))
    assert.ok(errorHtml.includes('text-rose-800 dark:text-rose-200'))
  })
})

describe('UI-7: regras do botão Confirmar (casos que o HTML estático não pegava)', () => {
  test('isLifecycleConfirmDisabled: exige a caixa quando requiresAck e bloqueia ocupado', () => {
    assert.equal(isLifecycleConfirmDisabled(true, false, false), true)
    assert.equal(isLifecycleConfirmDisabled(true, false, true), false)
    assert.equal(isLifecycleConfirmDisabled(false, false, false), false)
    assert.equal(isLifecycleConfirmDisabled(false, true, true), true)
    assert.equal(isLifecycleConfirmDisabled(true, true, true), true)
  })

  test('ActivationDialogBody desabilita Confirmar quando há bloqueio mesmo com podeAtivar verdadeiro', () => {
    const blocker = {
      codigo: 'TEXTO_NA_API_OFICIAL',
      gravidade: 'erro',
      bloco: '11111111-1111-4111-8111-111111111111',
      mensagem: 'No WhatsApp oficial use um modelo aprovado.',
    } as ActivationPreviewDto['bloqueios'][number]
    const html = renderToStaticMarkup(
      <ActivationDialogBody
        acao="ativar"
        fase="pronto"
        previa={makePreview({ podeAtivar: true, bloqueios: [blocker], avisos: [] })}
        erro={null}
        confirmado={true}
        onConfirmadoChange={noop}
        onRecarregar={noop}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    const confirmBtn = extractButtonsHtml(html).find(btn => btn.includes('>Confirmar<'))
    assert.ok(confirmBtn)
    assert.equal(isButtonDisabled(confirmBtn), true)
  })
})
