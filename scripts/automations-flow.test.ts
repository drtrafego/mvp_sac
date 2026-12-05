import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { SUPPORTED_VARIABLES } from '../src/lib/lead-template-variables'
import {
  AUTOMATION_TRIGGERS,
  LEAD_VARIABLES_CATALOG,
  VARIABLE_AVAILABILITY,
  getLegacySequenceHref,
  isRecoveryTrigger,
} from '../src/lib/automations/catalog'
import {
  buildSnapshotsMapFromStepRows,
  cumulativeToRelativeDelays,
  flowViewToFlowSave,
  formatDurationPtBr,
  relativeToCumulativeDelays,
  rowsToFlowView,
  stepsToDbPayload,
  summarizeStepDelays,
  templateMapKey,
  type AutomationRuleRow,
  type AutomationStepRow,
} from '../src/lib/automations/mapping'
import {
  ArchiveAutomationSchema,
  CreateAutomationSchema,
  FlowSaveSchema,
  PreviewSchema,
  ProductVariablesSchema,
  SendWindowSchema,
  type AutomationTemplateSnapshot,
  type FlowSave,
  type Step,
} from '../src/lib/automations/schemas'
import { countProblems, validateFlow, type ValidateFlowContext } from '../src/lib/automations/validate'

const UUID_1 = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'
const UUID_3 = '33333333-3333-4333-8333-333333333333'

function makeUuid(index: number): string {
  const n = String(index).padStart(12, '0')
  return `aaaaaaaa-aaaa-4aaa-8aaa-${n}`
}

function makeApprovedSnapshot(overrides: Partial<AutomationTemplateSnapshot> = {}): AutomationTemplateSnapshot {
  return {
    name: 'boleto_lembrete',
    language: 'pt_BR',
    category: 'UTILITY',
    status: 'APPROVED',
    body: 'Olá {{1}}, seu boleto está disponível em {{2}}.',
    footer: 'Equipe de atendimento',
    components: [
      { type: 'BODY', text: 'Olá {{1}}, seu boleto está disponível em {{2}}.' },
      { type: 'FOOTER', text: 'Equipe de atendimento' },
    ],
    checkedAt: '2026-12-04T12:00:00.000Z',
    ...overrides,
  }
}

function makeValidFlow(overrides: Partial<FlowSave> = {}): FlowSave {
  return {
    revisao: 1,
    nome: 'Recuperação de boleto Hotmart',
    gatilho: {
      plataforma: 'hotmart',
      evento: 'boleto_gerado',
      produtoIds: [10],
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
          variaveis: {
            '1': '{primeiro_nome}',
            '2': '{boleto_url}',
          },
        },
      },
    ],
    ...overrides,
  }
}

function makeValidContext(overrides: Partial<ValidateFlowContext> = {}): ValidateFlowContext {
  const snapshot = makeApprovedSnapshot()
  return {
    modelos: new Map<string, AutomationTemplateSnapshot | null>([
      [templateMapKey('boleto_lembrete', 'pt_BR'), snapshot],
    ]),
    produtos: [
      {
        id: 10,
        platform: 'hotmart',
        name: 'Curso X',
        variables: { link_grupo: 'https://chat.exemplo.com/turma-x', nome_turma: 'Turma 5' },
      },
      {
        id: 11,
        platform: 'hotmart',
        name: 'Curso Y',
        variables: { nome_turma: 'Turma 6' },
      },
      {
        id: 20,
        platform: 'kiwify',
        name: 'Mentoria Kiwify',
        variables: { link_grupo: 'https://chat.exemplo.com/mentoria' },
      },
    ],
    whatsappProvider: 'meta',
    ...overrides,
  }
}

describe('catalog', () => {
  test('contém todas as 19 variáveis de SUPPORTED_VARIABLES em todos os gatilhos', () => {
    assert.equal(LEAD_VARIABLES_CATALOG.length, SUPPORTED_VARIABLES.length)
    assert.equal(LEAD_VARIABLES_CATALOG.length, 19)

    for (const variable of SUPPORTED_VARIABLES) {
      assert.ok(
        LEAD_VARIABLES_CATALOG.some(item => item.token === variable.token),
        `Faltou ${variable.token} em LEAD_VARIABLES_CATALOG`,
      )
      for (const trigger of AUTOMATION_TRIGGERS) {
        const availability = VARIABLE_AVAILABILITY[trigger][variable.token]
        assert.ok(
          availability === 'garantida' ||
            availability === 'pode_faltar' ||
            availability === 'indisponivel',
          `Disponibilidade inválida para ${trigger} / ${variable.token}`,
        )
      }
    }
  })

  test('classifica corretamente gatilhos de recuperação e links de fluxos antigos', () => {
    assert.equal(isRecoveryTrigger('boleto_gerado'), true)
    assert.equal(isRecoveryTrigger('pix_gerado'), true)
    assert.equal(isRecoveryTrigger('carrinho_abandonado'), true)
    assert.equal(isRecoveryTrigger('cartao_recusado'), true)
    assert.equal(isRecoveryTrigger('compra_cancelada'), true)
    assert.equal(isRecoveryTrigger('compra_aprovada'), false)

    assert.equal(getLegacySequenceHref('boleto'), '/boleto')
    assert.equal(getLegacySequenceHref('pix'), '/pix')
    assert.equal(getLegacySequenceHref('carrinho_abandonado'), '/carrinho')
    assert.equal(getLegacySequenceHref('cartao_recusado'), '/cartao-recusado')
    assert.equal(getLegacySequenceHref('compra_aprovada'), '/compra-aprovada')
    assert.equal(getLegacySequenceHref('outro_evento'), null)
  })
})

describe('mapping', () => {
  test('converte [30, 1440, 2880] relativo para [30, 1470, 4350] acumulado e volta igual', () => {
    const relative = [30, 1440, 2880]
    const cumulative = relativeToCumulativeDelays(relative)
    assert.deepEqual(cumulative, [30, 1470, 4350])
    assert.deepEqual(cumulativeToRelativeDelays(cumulative), relative)
    assert.deepEqual(relativeToCumulativeDelays([]), [])
    assert.deepEqual(cumulativeToRelativeDelays([]), [])
  })

  test('rejeita intervalos negativos ou soma acumulada acima de 30 dias', () => {
    assert.throws(() => relativeToCumulativeDelays([-1]), RangeError)
    assert.throws(() => relativeToCumulativeDelays([30000, 20000]), RangeError)
    assert.throws(() => cumulativeToRelativeDelays([-5]), RangeError)
  })

  test('ordena etapas por position e reconstrói FlowView e FlowSave sem perda', () => {
    const rule: AutomationRuleRow = {
      id: 42,
      companyId: 7,
      name: 'Boleto 3 etapas',
      platform: 'hotmart',
      triggerEvent: 'boleto_gerado',
      productIds: [10],
      status: 'rascunho',
      sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '08:00', fim: '20:00' },
      stopOn: { pagamento: true, reembolso: true, resposta: false },
      maxPerContact24h: 2,
      version: 1,
      revision: 3,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
      updatedAt: new Date('2026-12-04T15:30:00.000Z'),
    }

    const snapshot = makeApprovedSnapshot()
    const unorderedRows: AutomationStepRow[] = [
      {
        stepKey: UUID_3,
        position: 3,
        delayMinutes: 4350,
        messageType: 'text',
        templateName: null,
        templateLanguage: null,
        templateVariablesMap: {},
        templateSnapshot: null,
        content: 'Último lembrete {primeiro_nome}',
        isActive: false,
      },
      {
        stepKey: UUID_1,
        position: 1,
        delayMinutes: 30,
        messageType: 'template',
        templateName: 'boleto_lembrete',
        templateLanguage: 'pt_BR',
        templateVariablesMap: { '1': '{primeiro_nome}', '2': '{boleto_url}' },
        templateSnapshot: snapshot,
        content: null,
        isActive: true,
      },
      {
        stepKey: UUID_2,
        position: 2,
        delayMinutes: 1470,
        messageType: 'text',
        templateName: null,
        templateLanguage: null,
        templateVariablesMap: {},
        templateSnapshot: null,
        content: 'Segundo lembrete',
        isActive: true,
      },
    ]

    const view = rowsToFlowView(rule, unorderedRows)
    assert.deepEqual(
      view.etapas.map(step => step.chave),
      [UUID_1, UUID_2, UUID_3],
    )
    assert.deepEqual(
      view.etapas.map(step => step.esperarMinutos),
      [30, 1440, 2880],
    )
    assert.deepEqual(
      view.etapas.map(step => step.minutosDesdeEvento),
      [30, 1470, 4350],
    )
    assert.equal(view.etapas[0].modeloConferido?.status, 'APPROVED')
    assert.equal(view.etapas[1].modeloConferido, null)

    const flowSave = flowViewToFlowSave(view)
    const snapshotsByKey = new Map<string, AutomationTemplateSnapshot | null>([[UUID_1, snapshot]])
    const payloads = stepsToDbPayload(flowSave.etapas, snapshotsByKey)
    assert.deepEqual(
      payloads.map(item => ({
        step_key: item.step_key,
        position: item.position,
        delay_minutes: item.delay_minutes,
        message_type: item.message_type,
      })),
      [
        { step_key: UUID_1, position: 1, delay_minutes: 30, message_type: 'template' },
        { step_key: UUID_2, position: 2, delay_minutes: 1470, message_type: 'text' },
        { step_key: UUID_3, position: 3, delay_minutes: 4350, message_type: 'text' },
      ],
    )
    assert.equal(payloads[0].content, null)
    assert.equal(payloads[1].template_name, null)

    const snapshotsMap = buildSnapshotsMapFromStepRows(unorderedRows)
    assert.equal(snapshotsMap.get('boleto_lembrete|pt_BR')?.status, 'APPROVED')
  })

  test('impõe o limite máximo de 12 blocos no mapeamento (o teto de 8 mensagens fica no schema)', () => {
    const eightSteps: Step[] = Array.from({ length: 8 }, (_, index) => ({
      chave: makeUuid(index + 1),
      esperarMinutos: index === 0 ? 30 : 60,
      ativo: true,
      tipo: 'texto',
      texto: `Mensagem ${index + 1}`,
    }))
    assert.equal(stepsToDbPayload(eightSteps).length, 8)

    const verifySteps = (from: number, count: number): Step[] =>
      Array.from({ length: count }, (_, index) => ({
        chave: makeUuid(from + index),
        esperarMinutos: 0,
        ativo: true,
        tipo: 'verificar_compra',
      }))
    assert.equal(stepsToDbPayload([...eightSteps, ...verifySteps(9, 4)]).length, 12)
    assert.throws(() => stepsToDbPayload([...eightSteps, ...verifySteps(9, 5)]), RangeError)
  })

  test('formata durações e resumo de tempos em português', () => {
    assert.equal(formatDurationPtBr(0), '0 min')
    assert.equal(formatDurationPtBr(30), '30 min')
    assert.equal(formatDurationPtBr(60), '1 hora')
    assert.equal(formatDurationPtBr(1440), '1 dia')
    assert.equal(formatDurationPtBr(1470), '1 dia e 30 min')
    assert.equal(summarizeStepDelays([30, 1440, 4320]), '30 min, 1 dia, 3 dias')
  })
})

describe('schemas (Zod)', () => {
  test('aceita fluxo válido', () => {
    const parsed = FlowSaveSchema.safeParse(makeValidFlow())
    assert.equal(parsed.success, true)
  })

  test('recusa campo desconhecido em qualquer nível (.strict)', () => {
    const withExtraRoot = FlowSaveSchema.safeParse({
      ...makeValidFlow(),
      companyId: 999,
    })
    assert.equal(withExtraRoot.success, false)

    const withExtraTrigger = FlowSaveSchema.safeParse({
      ...makeValidFlow(),
      gatilho: { ...makeValidFlow().gatilho, extra: true },
    })
    assert.equal(withExtraTrigger.success, false)

    const withExtraStep = FlowSaveSchema.safeParse(
      makeValidFlow({
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'texto',
            texto: 'Oi',
            campoExtra: 'x',
          } as unknown as Step,
        ],
      }),
    )
    assert.equal(withExtraStep.success, false)
  })

  test('recusa chave de etapa repetida apontando para etapas.i.chave', () => {
    const result = FlowSaveSchema.safeParse(
      makeValidFlow({
        etapas: [
          { chave: UUID_1, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'A' },
          { chave: UUID_1, esperarMinutos: 60, ativo: true, tipo: 'texto', texto: 'B' },
        ],
      }),
    )
    assert.equal(result.success, false)
    if (!result.success) {
      assert.ok(
        result.error.issues.some(
          issue =>
            issue.path[0] === 'etapas' && issue.path[1] === 1 && issue.path[2] === 'chave',
        ),
      )
    }
  })

  test('recusa janela com fim antes ou igual ao início e dia repetido', () => {
    const inverted = SendWindowSchema.safeParse({
      dias: [1, 2],
      inicio: '21:00',
      fim: '08:00',
    })
    assert.equal(inverted.success, false)
    if (!inverted.success) {
      assert.ok(inverted.error.issues.some(issue => issue.path[0] === 'fim'))
    }

    const equal = SendWindowSchema.safeParse({
      dias: [1],
      inicio: '09:00',
      fim: '09:00',
    })
    assert.equal(equal.success, false)

    const duplicateDay = SendWindowSchema.safeParse({
      dias: [1, 1, 2],
      inicio: '08:00',
      fim: '18:00',
    })
    assert.equal(duplicateDay.success, false)
  })

  test('recusa soma de esperarMinutos maior que 30 dias (43200 min)', () => {
    const result = FlowSaveSchema.safeParse(
      makeValidFlow({
        etapas: [
          { chave: UUID_1, esperarMinutos: 25000, ativo: true, tipo: 'texto', texto: '1' },
          { chave: UUID_2, esperarMinutos: 20000, ativo: true, tipo: 'texto', texto: '2' },
        ],
      }),
    )
    assert.equal(result.success, false)
    if (!result.success) {
      assert.ok(
        result.error.issues.some(
          issue =>
            issue.path[0] === 'etapas' &&
            issue.message === 'O fluxo inteiro passa de 30 dias',
        ),
      )
    }
  })

  test('recusa idioma inválido e 9 etapas', () => {
    const badLanguage = FlowSaveSchema.safeParse(
      makeValidFlow({
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'modelo',
            modelo: { nome: 'teste', idioma: 'pt-br', variaveis: {} },
          },
        ],
      }),
    )
    assert.equal(badLanguage.success, false)

    const nineSteps = FlowSaveSchema.safeParse(
      makeValidFlow({
        etapas: Array.from({ length: 9 }, (_, index) => ({
          chave: makeUuid(index + 1),
          esperarMinutos: 30,
          ativo: true,
          tipo: 'texto' as const,
          texto: `Msg ${index + 1}`,
        })),
      }),
    )
    assert.equal(nineSteps.success, false)
  })

  test('valida CreateAutomationSchema, ArchiveAutomationSchema, PreviewSchema e ProductVariablesSchema', () => {
    assert.equal(
      CreateAutomationSchema.safeParse({
        nome: '  Boleto Hotmart  ',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
      }).success,
      true,
    )
    assert.equal(
      CreateAutomationSchema.safeParse({
        nome: '   ',
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
      }).success,
      false,
    )
    assert.equal(ArchiveAutomationSchema.safeParse({}).success, true)
    assert.equal(ArchiveAutomationSchema.safeParse({ extra: 1 }).success, false)
    assert.equal(
      PreviewSchema.safeParse({
        gatilho: { plataforma: null, evento: 'pix_gerado', produtoIds: [] },
      }).success,
      true,
    )
    assert.equal(
      ProductVariablesSchema.safeParse({
        variaveis: { link_grupo: 'https://exemplo.com/grupo', nome_turma: 'Turma 5' },
      }).success,
      true,
    )
    assert.equal(
      ProductVariablesSchema.safeParse({
        variaveis: { LinkGrupo: 'https://exemplo.com/grupo' },
      }).success,
      false,
    )
  })
})

describe('validateFlow (todos os 19 códigos da seção 2.14)', () => {
  test('fluxo válido de referência não produz erros nem avisos', () => {
    const problemas = validateFlow(makeValidFlow(), makeValidContext())
    assert.deepEqual(problemas, [])
    assert.deepEqual(countProblems(problemas), { erros: 0, avisos: 0 })
  })

  test('SEM_ETAPAS: dispara sem etapas e não dispara com 1 etapa', () => {
    const semEtapas = validateFlow(makeValidFlow({ etapas: [] }), makeValidContext())
    assert.ok(semEtapas.some(p => p.codigo === 'SEM_ETAPAS' && p.gravidade === 'erro' && p.bloco === 'gatilho'))

    const comEtapa = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!comEtapa.some(p => p.codigo === 'SEM_ETAPAS'))
  })

  test('F11-P1 (era PARAR_AO_PAGAR): sem Verificar compra e sem parar ao pagar vira AVISO, nunca erro, e some com o bloco', () => {
    const semParar = validateFlow(
      makeValidFlow({
        regras: {
          janela: null,
          pararQuando: { pagamento: false, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
      }),
      makeValidContext(),
    )
    const aviso = semParar.find(p => p.codigo === 'SEM_VERIFICAR_COMPRA')
    assert.ok(aviso && aviso.gravidade === 'aviso' && aviso.bloco === 'regras')
    assert.equal(aviso?.mensagem, "Sem 'Verificar compra', quem já pagou também recebe.")
    assert.ok(!semParar.some(p => p.codigo === 'PARAR_AO_PAGAR'))

    const comVerificacao = validateFlow(
      makeValidFlow({
        regras: {
          janela: null,
          pararQuando: { pagamento: false, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
        etapas: [
          { chave: UUID_2, esperarMinutos: 30, ativo: true, tipo: 'verificar_compra' },
          ...makeValidFlow().etapas.map(e => ({ ...e, esperarMinutos: 0 })),
        ],
      }),
      makeValidContext(),
    )
    assert.ok(!comVerificacao.some(p => p.codigo === 'SEM_VERIFICAR_COMPRA'))

    const compraAprovada = validateFlow(
      makeValidFlow({
        gatilho: { plataforma: 'hotmart', evento: 'compra_aprovada', produtoIds: [10] },
        regras: {
          janela: null,
          pararQuando: { pagamento: false, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 0,
            ativo: true,
            tipo: 'texto',
            texto: 'Parabéns pela compra, {primeiro_nome}!',
          },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(!compraAprovada.some(p => p.codigo === 'SEM_VERIFICAR_COMPRA'))
  })

  test('F11-P2 (era PRIMEIRA_ESPERA_CURTA): primeira espera de 0 a 29 minutos em recuperação é aceita, sem erro nem aviso de piso', () => {
    for (const minutos of [0, 10, 29]) {
      const problemas = validateFlow(
        makeValidFlow({
          etapas: [
            {
              chave: UUID_1,
              esperarMinutos: minutos,
              ativo: true,
              tipo: 'modelo',
              modelo: {
                nome: 'boleto_lembrete',
                idioma: 'pt_BR',
                variaveis: { '1': '{primeiro_nome}', '2': '{boleto_url}' },
              },
            },
          ],
        }),
        makeValidContext(),
      )
      assert.ok(!problemas.some(p => p.codigo === 'PRIMEIRA_ESPERA_CURTA'), `espera ${minutos}`)
      assert.ok(!problemas.some(p => p.gravidade === 'erro'), `espera ${minutos} não pode dar erro`)
    }
  })

  test('F11-P3 (era ESPERA_CURTA): menos de 5 minutos entre duas mensagens é só aviso; entre Verificar compra e mensagem não avisa', () => {
    const curta = validateFlow(
      makeValidFlow({
        etapas: [
          ...makeValidFlow().etapas,
          { chave: UUID_2, esperarMinutos: 4, ativo: true, tipo: 'texto', texto: 'Oi {primeiro_nome}' },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    const aviso = curta.find(p => p.codigo === 'ESPERA_CURTA')
    assert.ok(aviso && aviso.gravidade === 'aviso' && aviso.bloco === UUID_2)
    assert.ok(!curta.some(p => p.gravidade === 'erro'))

    const cincoMin = validateFlow(
      makeValidFlow({
        etapas: [
          ...makeValidFlow().etapas,
          { chave: UUID_2, esperarMinutos: 5, ativo: true, tipo: 'texto', texto: 'Oi {primeiro_nome}' },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(!cincoMin.some(p => p.codigo === 'ESPERA_CURTA'))

    const aposVerificacao = validateFlow(
      makeValidFlow({
        etapas: [
          { chave: UUID_2, esperarMinutos: 30, ativo: true, tipo: 'verificar_compra' },
          ...makeValidFlow().etapas.map(e => ({ ...e, esperarMinutos: 0 })),
        ],
      }),
      makeValidContext(),
    )
    assert.ok(!aposVerificacao.some(p => p.codigo === 'ESPERA_CURTA'))
  })

  test('MODELO_NAO_ESCOLHIDO: dispara com modelo null e não dispara quando preenchido', () => {
    const semModelo = validateFlow(
      makeValidFlow({
        etapas: [
          { chave: UUID_1, esperarMinutos: 30, ativo: true, tipo: 'modelo', modelo: null },
        ],
      }),
      makeValidContext(),
    )
    assert.ok(semModelo.some(p => p.codigo === 'MODELO_NAO_ESCOLHIDO' && p.bloco === UUID_1))

    const comModelo = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!comModelo.some(p => p.codigo === 'MODELO_NAO_ESCOLHIDO'))
  })

  test('MODELO_NAO_APROVADO: dispara para PENDING e NAO_ENCONTRADO e não dispara para APPROVED', () => {
    const pendente = validateFlow(
      makeValidFlow(),
      makeValidContext({
        modelos: new Map([[templateMapKey('boleto_lembrete', 'pt_BR'), makeApprovedSnapshot({ status: 'PENDING' })]]),
      }),
    )
    assert.ok(pendente.some(p => p.codigo === 'MODELO_NAO_APROVADO' && p.gravidade === 'erro'))

    const naoEncontrado = validateFlow(
      makeValidFlow(),
      makeValidContext({
        modelos: new Map([[templateMapKey('boleto_lembrete', 'pt_BR'), { status: 'NAO_ENCONTRADO' }]]),
      }),
    )
    assert.ok(naoEncontrado.some(p => p.codigo === 'MODELO_NAO_APROVADO' && p.gravidade === 'erro'))

    const aprovado = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!aprovado.some(p => p.codigo === 'MODELO_NAO_APROVADO'))
  })

  test('MODELO_NAO_CONFERIDO: dispara com ctx.modelos null ou snapshot null e não dispara quando conferido', () => {
    const semMapa = validateFlow(makeValidFlow(), makeValidContext({ modelos: null }))
    assert.ok(semMapa.some(p => p.codigo === 'MODELO_NAO_CONFERIDO' && p.gravidade === 'aviso'))

    const snapshotNulo = validateFlow(
      makeValidFlow(),
      makeValidContext({
        modelos: new Map([[templateMapKey('boleto_lembrete', 'pt_BR'), null]]),
      }),
    )
    assert.ok(snapshotNulo.some(p => p.codigo === 'MODELO_NAO_CONFERIDO' && p.gravidade === 'aviso'))

    const conferido = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!conferido.some(p => p.codigo === 'MODELO_NAO_CONFERIDO'))
  })

  test('MODELO_NAO_SUPORTADO: dispara com cabeçalho ou botão dinâmico e não dispara em modelo simples', () => {
    const comHeaderDinamico = makeApprovedSnapshot({
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Boleto de {{1}}' },
        { type: 'BODY', text: 'Olá {{1}}, seu boleto está disponível em {{2}}.' },
      ],
    })
    const problemas = validateFlow(
      makeValidFlow(),
      makeValidContext({
        modelos: new Map([[templateMapKey('boleto_lembrete', 'pt_BR'), comHeaderDinamico]]),
      }),
    )
    assert.ok(problemas.some(p => p.codigo === 'MODELO_NAO_SUPORTADO' && p.gravidade === 'erro'))

    const simples = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!simples.some(p => p.codigo === 'MODELO_NAO_SUPORTADO'))
  })

  test('MODELO_MARKETING: dispara aviso em MARKETING e não dispara em UTILITY', () => {
    const marketing = validateFlow(
      makeValidFlow(),
      makeValidContext({
        modelos: new Map([
          [templateMapKey('boleto_lembrete', 'pt_BR'), makeApprovedSnapshot({ category: 'MARKETING' })],
        ]),
      }),
    )
    assert.ok(marketing.some(p => p.codigo === 'MODELO_MARKETING' && p.gravidade === 'aviso'))

    const utility = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!utility.some(p => p.codigo === 'MODELO_MARKETING'))
  })

  test('VARIAVEL_SEM_ORIGEM: dispara com campo igual à chave (numérica e nomeada)', () => {
    const snapshot = makeApprovedSnapshot({
      body: 'Olá {{1}}, bem-vindo ao {{nome_curso}}!',
      components: [{ type: 'BODY', text: 'Olá {{1}}, bem-vindo ao {{nome_curso}}!' }],
    })
    const faltando = validateFlow(
      makeValidFlow({
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'modelo',
            modelo: {
              nome: 'boleto_lembrete',
              idioma: 'pt_BR',
              variaveis: { '1': '{primeiro_nome}' },
            },
          },
        ],
      }),
      makeValidContext({
        modelos: new Map([[templateMapKey('boleto_lembrete', 'pt_BR'), snapshot]]),
      }),
    )
    assert.ok(
      faltando.some(
        p => p.codigo === 'VARIAVEL_SEM_ORIGEM' && p.campo === 'nome_curso' && p.bloco === UUID_1,
      ),
    )

    const completo = validateFlow(
      makeValidFlow({
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'modelo',
            modelo: {
              nome: 'boleto_lembrete',
              idioma: 'pt_BR',
              variaveis: { '1': '{primeiro_nome}', nome_curso: '{produto.nome_turma}' },
            },
          },
        ],
      }),
      makeValidContext({
        modelos: new Map([[templateMapKey('boleto_lembrete', 'pt_BR'), snapshot]]),
      }),
    )
    assert.ok(!completo.some(p => p.codigo === 'VARIAVEL_SEM_ORIGEM'))
  })

  test('VALOR_FIXO_INVALIDO: dispara com quebra de linha, tabulação ou 4+ espaços e aceita texto normal', () => {
    for (const badValue of ['Linha 1\nLinha 2', 'Coluna 1\tColuna 2', 'Com    quatro espaços']) {
      const problemas = validateFlow(
        makeValidFlow({
          etapas: [
            {
              chave: UUID_1,
              esperarMinutos: 30,
              ativo: true,
              tipo: 'modelo',
              modelo: {
                nome: 'boleto_lembrete',
                idioma: 'pt_BR',
                variaveis: { '1': '{primeiro_nome}', '2': badValue },
              },
            },
          ],
        }),
        makeValidContext(),
      )
      assert.ok(
        problemas.some(p => p.codigo === 'VALOR_FIXO_INVALIDO' && p.campo === '2'),
        `Esperava VALOR_FIXO_INVALIDO para ${JSON.stringify(badValue)}`,
      )
    }

    const okTresEspacos = validateFlow(
      makeValidFlow({
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'modelo',
            modelo: {
              nome: 'boleto_lembrete',
              idioma: 'pt_BR',
              variaveis: { '1': '{primeiro_nome}', '2': 'Equipe   Curso X' },
            },
          },
        ],
      }),
      makeValidContext(),
    )
    assert.ok(!okTresEspacos.some(p => p.codigo === 'VALOR_FIXO_INVALIDO'))
  })

  test('TEXTO_VAZIO e TEXTO_NA_API_OFICIAL: disparam e não disparam conforme texto e provedor', () => {
    const vazioMeta = validateFlow(
      makeValidFlow({
        etapas: [{ chave: UUID_1, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: '   ' }],
      }),
      makeValidContext({ whatsappProvider: 'meta' }),
    )
    assert.ok(vazioMeta.some(p => p.codigo === 'TEXTO_VAZIO'))
    assert.ok(vazioMeta.some(p => p.codigo === 'TEXTO_NA_API_OFICIAL'))

    const preenchidoUazapi = validateFlow(
      makeValidFlow({
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'texto',
            texto: 'Oi {primeiro_nome}, segue seu boleto: {boleto_url}',
          },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(!preenchidoUazapi.some(p => p.codigo === 'TEXTO_VAZIO'))
    assert.ok(!preenchidoUazapi.some(p => p.codigo === 'TEXTO_NA_API_OFICIAL'))
  })

  test('VARIAVEL_DESCONHECIDA: dispara em texto e em modelo e não dispara para tokens válidos', () => {
    const textoDesconhecido = validateFlow(
      makeValidFlow({
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'texto',
            texto: 'Olá {nao_existe}!',
          },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(textoDesconhecido.some(p => p.codigo === 'VARIAVEL_DESCONHECIDA'))

    const modeloDesconhecido = validateFlow(
      makeValidFlow({
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'modelo',
            modelo: {
              nome: 'boleto_lembrete',
              idioma: 'pt_BR',
              variaveis: { '1': '{primeiro_nome}', '2': '{campo_inventado}' },
            },
          },
        ],
      }),
      makeValidContext(),
    )
    assert.ok(modeloDesconhecido.some(p => p.codigo === 'VARIAVEL_DESCONHECIDA' && p.campo === '2'))

    const valido = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!valido.some(p => p.codigo === 'VARIAVEL_DESCONHECIDA'))
  })

  test('VARIAVEL_FORA_DO_GATILHO: dispara para {boleto_url} em pix_gerado e não dispara em boleto_gerado', () => {
    const foraDoGatilho = validateFlow(
      makeValidFlow({
        gatilho: { plataforma: 'hotmart', evento: 'pix_gerado', produtoIds: [10] },
      }),
      makeValidContext(),
    )
    assert.ok(foraDoGatilho.some(p => p.codigo === 'VARIAVEL_FORA_DO_GATILHO' && p.campo === '2'))

    const dentroDoGatilho = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!dentroDoGatilho.some(p => p.codigo === 'VARIAVEL_FORA_DO_GATILHO'))
  })

  test('VARIAVEL_PODE_FALTAR: dispara para token pode_faltar e aviso da Hotmart e não dispara para garantida', () => {
    const emailPodeFaltar = validateFlow(
      makeValidFlow({
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'texto',
            texto: 'Confirmamos no e-mail {email}',
          },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(emailPodeFaltar.some(p => p.codigo === 'VARIAVEL_PODE_FALTAR' && p.gravidade === 'aviso'))

    const hotmartValidade = validateFlow(
      makeValidFlow({
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [10] },
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'texto',
            texto: 'Vence em {boleto_validade}',
          },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(
      hotmartValidade.some(
        p => p.codigo === 'VARIAVEL_PODE_FALTAR' && p.mensagem.includes('A Hotmart não manda este dado hoje'),
      ),
    )

    const soGarantidas = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!soGarantidas.some(p => p.codigo === 'VARIAVEL_PODE_FALTAR'))
  })

  test('VARIAVEL_PRODUTO_SEM_VALOR: dispara para todos os produtos ou produto sem chave, passa quando todos têm', () => {
    const todosProdutos = validateFlow(
      makeValidFlow({
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'texto',
            texto: 'Grupo: {produto.link_grupo}',
          },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(todosProdutos.some(p => p.codigo === 'VARIAVEL_PRODUTO_SEM_VALOR'))

    const umFaltando = validateFlow(
      makeValidFlow({
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [10, 11] },
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'texto',
            texto: 'Grupo: {produto.link_grupo}',
          },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(umFaltando.some(p => p.codigo === 'VARIAVEL_PRODUTO_SEM_VALOR'))

    const todosTem = validateFlow(
      makeValidFlow({
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [10, 11] },
        etapas: [
          {
            chave: UUID_1,
            esperarMinutos: 30,
            ativo: true,
            tipo: 'texto',
            texto: 'Turma: {produto.nome_turma}',
          },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(!todosTem.some(p => p.codigo === 'VARIAVEL_PRODUTO_SEM_VALOR'))
  })

  test('CARRINHO: dispara aviso em carrinho_abandonado e não dispara em boleto_gerado', () => {
    const carrinho = validateFlow(
      makeValidFlow({
        gatilho: { plataforma: 'kiwify', evento: 'carrinho_abandonado', produtoIds: [20] },
        etapas: [
          { chave: UUID_1, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'Oi {primeiro_nome}' },
        ],
      }),
      makeValidContext({ whatsappProvider: 'uazapi' }),
    )
    assert.ok(carrinho.some(p => p.codigo === 'CARRINHO' && p.gravidade === 'aviso' && p.bloco === 'gatilho'))

    const boleto = validateFlow(makeValidFlow(), makeValidContext())
    assert.ok(!boleto.some(p => p.codigo === 'CARRINHO'))
  })

  test('PRODUTO_OUTRA_PLATAFORMA: dispara quando produto diverge da plataforma e não dispara se plataforma for null', () => {
    const divergente = validateFlow(
      makeValidFlow({
        gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [20] },
      }),
      makeValidContext(),
    )
    assert.ok(
      divergente.some(
        p =>
          p.codigo === 'PRODUTO_OUTRA_PLATAFORMA' &&
          p.gravidade === 'erro' &&
          p.bloco === 'gatilho' &&
          p.mensagem.includes('Kiwify') &&
          p.mensagem.includes('Hotmart'),
      ),
    )

    const qualquerPlataforma = validateFlow(
      makeValidFlow({
        gatilho: { plataforma: null, evento: 'boleto_gerado', produtoIds: [10, 20] },
      }),
      makeValidContext(),
    )
    assert.ok(!qualquerPlataforma.some(p => p.codigo === 'PRODUTO_OUTRA_PLATAFORMA'))
  })
})
