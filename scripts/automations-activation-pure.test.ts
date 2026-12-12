import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DEFAULT_AVAILABILITY_SCHEDULE } from '../src/lib/agenda-schedule'
import {
  ENGINE_PLATFORMS,
  getPlatformsOnLegacyFlow,
  LEGACY_EVENT_TYPE_BY_TRIGGER,
  rulesWouldTie,
  validateActivation,
  type ActivationValidationInput,
} from '../src/lib/automations/activation-validate'
import { AUTOMATION_TRIGGERS, type AutomationPlatform } from '../src/lib/automations/catalog'
import {
  AUTOMATION_CART_ENABLED,
  AUTOMATION_ENGINE_COMPANIES_ENV,
  AUTOMATION_EXCLUDED_COMPANY_SLUGS,
  AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY,
  isCartEnabledForCompany,
} from '../src/lib/automations/constants'
import { isAutomationEngineEnabledFor } from '../src/lib/automations/engine-flag'
import { getEngineStatusForCompany } from '../src/lib/automations/engine-status'
import { buildExampleLead } from '../src/lib/automations/example-lead'
import { formatDurationPtBr, templateMapKey } from '../src/lib/automations/mapping'
import { pickBestRule } from '../src/lib/automations/policy'
import { renderAutomationStep } from '../src/lib/automations/render'
import {
  ActivateAutomationSchema,
  ArchiveAutomationSchema,
  PauseAutomationSchema,
  ResumeAutomationSchema,
  type AutomationTemplateSnapshot,
  type FlowSave,
  type Step,
} from '../src/lib/automations/schemas'
import {
  buildActivationSummary,
  simulateActivation,
  type SimulationInput,
} from '../src/lib/automations/simulation'
import { validateFlow, type ValidateFlowContext } from '../src/lib/automations/validate'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const UUID_1 = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'
const UUID_3 = '33333333-3333-4333-8333-333333333333'

// Segunda-feira 07/12/2026 10:00 America/Sao_Paulo (sem horário de verão)
const TEST_T0 = new Date('2026-12-07T13:00:00.000Z')

function makeApprovedSnapshot(
  overrides: Partial<AutomationTemplateSnapshot> = {},
): AutomationTemplateSnapshot {
  return {
    name: 'boleto_lembrete',
    language: 'pt_BR',
    category: 'UTILITY',
    status: 'APPROVED',
    body: 'Olá {{1}}, seu boleto está em {{2}}.',
    footer: 'Equipe',
    components: [{ type: 'BODY', text: 'Olá {{1}}, seu boleto está em {{2}}.' }],
    checkedAt: '2026-12-05T12:00:00.000Z',
    ...overrides,
  }
}

function makeBaseFlow(overrides: Partial<FlowSave> = {}): FlowSave {
  return {
    revisao: 1,
    nome: 'Recuperação boleto Hotmart',
    gatilho: {
      plataforma: 'hotmart',
      evento: 'boleto_gerado',
      produtoIds: [],
    },
    regras: {
      janela: null,
      pararQuando: { pagamento: true, reembolso: true, resposta: false },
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
      },
    ],
    ...overrides,
  }
}

function makeValidateContext(overrides: Partial<ValidateFlowContext> = {}): ValidateFlowContext {
  return {
    modelos: new Map<string, AutomationTemplateSnapshot | null>([
      [templateMapKey('boleto_lembrete', 'pt_BR'), makeApprovedSnapshot()],
    ]),
    produtos: [
      {
        id: 10,
        platform: 'hotmart',
        name: 'Curso X',
        variables: { link_grupo: 'https://exemplo.com/grupo' },
      },
    ],
    whatsappProvider: 'meta',
    ...overrides,
  }
}

function makeActivationInput(
  overrides: Partial<ActivationValidationInput> = {},
): ActivationValidationInput {
  return {
    flow: makeBaseFlow(),
    ruleId: 100,
    whatsappProvider: 'meta',
    modelosLocaisAprovados: new Set<string>([templateMapKey('boleto_lembrete', 'pt_BR')]),
    outrasRegrasAtivas: [],
    produtosDaRegra: [],
    sequenciaAntiga: null,
    motor: 'ligado',
    ...overrides,
  }
}

function makeSimulationInput(overrides: Partial<SimulationInput> = {}): SimulationInput {
  return {
    flow: makeBaseFlow(),
    templateBodies: new Map<string, string | null>([
      [templateMapKey('boleto_lembrete', 'pt_BR'), 'Olá {{1}}, seu boleto está em {{2}}.'],
    ]),
    produto: null,
    companySchedule: DEFAULT_AVAILABILITY_SCHEDULE,
    blockedDates: new Set<string>(),
    now: TEST_T0,
    ...overrides,
  }
}

describe('ENG: getEngineStatusForCompany', () => {
  test('ENG-1: env com id da empresa e slug comum devolve ligado', () => {
    const estado = getEngineStatusForCompany(7, 'empresa-a', {
      [AUTOMATION_ENGINE_COMPANIES_ENV]: '7,9',
    })
    assert.equal(estado, 'ligado')
  })

  test('ENG-2: env sem a variável ou vazio devolve desligado', () => {
    assert.equal(getEngineStatusForCompany(7, 'empresa-a', {}), 'desligado')
    assert.equal(
      getEngineStatusForCompany(7, 'empresa-a', { [AUTOMATION_ENGINE_COMPANIES_ENV]: '' }),
      'desligado',
    )
    assert.equal(
      getEngineStatusForCompany(7, 'empresa-a', { [AUTOMATION_ENGINE_COMPANIES_ENV]: '   ' }),
      'desligado',
    )
  })

  test('ENG-3: env com curinga "*" falha fechado como desligado', () => {
    assert.equal(
      getEngineStatusForCompany(7, 'empresa-a', { [AUTOMATION_ENGINE_COMPANIES_ENV]: '*' }),
      'desligado',
    )
  })

  test('ENG-4: slug isabela-fanini (qualquer caixa/espaço) segue o id na lista: ligado com o id, desligado sem o id', () => {
    // Dono, 08/12/2026: "isabela vai fazer parte da automações sim". A Isabela deixou de ser 'excluida'.
    const env = { [AUTOMATION_ENGINE_COMPANIES_ENV]: '1,7,42' }
    assert.equal(getEngineStatusForCompany(1, 'isabela-fanini', env), 'ligado')
    assert.equal(getEngineStatusForCompany(1, 'Isabela-Fanini ', env), 'ligado')
    assert.equal(getEngineStatusForCompany(1, ' ISABELA-FANINI', env), 'ligado')
    // Sem o id dela na variável o motor fica desligado para ela (e nunca 'excluida').
    assert.equal(getEngineStatusForCompany(2, 'isabela-fanini', env), 'desligado')
    assert.equal(getEngineStatusForCompany(1, 'isabela-fanini', {}), 'desligado')
    assert.equal(
      getEngineStatusForCompany(1, 'isabela-fanini', { [AUTOMATION_ENGINE_COMPANIES_ENV]: '*' }),
      'desligado',
    )
  })

  test('ENG-4b: com a lista de exclusão vazia nenhuma empresa é excluida por slug, mesmo com id na lista', () => {
    assert.deepEqual([...AUTOMATION_EXCLUDED_COMPANY_SLUGS], [])
    const env = { [AUTOMATION_ENGINE_COMPANIES_ENV]: '1,2,3,4,5' }
    const slugs = ['isabela-fanini', 'empresa-a', 'demo-sac', 'gramado', 'autonomia']
    slugs.forEach((slug, index) => {
      assert.equal(getEngineStatusForCompany(index + 1, slug, env), 'ligado', slug)
      assert.equal(getEngineStatusForCompany(index + 10, slug, env), 'desligado', slug)
    })
  })

  test('ENG-4c: outra empresa não vaza: a Isabela na lista não liga as demais', () => {
    const env = { [AUTOMATION_ENGINE_COMPANIES_ENV]: '5331' }
    assert.equal(getEngineStatusForCompany(5331, 'isabela-fanini', env), 'ligado')
    assert.equal(getEngineStatusForCompany(5329, 'demo-sac', env), 'desligado')
    assert.equal(getEngineStatusForCompany(5330, 'empresa-b', env), 'desligado')
    // Slug ausente ou vazio continua falhando fechado, mesmo com o id na lista.
    assert.equal(getEngineStatusForCompany(5331, null, env), 'desligado')
    assert.equal(getEngineStatusForCompany(5331, '', env), 'desligado')
  })

  test('ENG-5: slug nulo ou vazio falha fechado como desligado', () => {
    const env = { [AUTOMATION_ENGINE_COMPANIES_ENV]: '7' }
    assert.equal(getEngineStatusForCompany(7, null, env), 'desligado')
    assert.equal(getEngineStatusForCompany(7, undefined, env), 'desligado')
    assert.equal(getEngineStatusForCompany(7, '', env), 'desligado')
    assert.equal(getEngineStatusForCompany(7, '   ', env), 'desligado')
  })

  test('ENG-6: nunca vaza valor da lista de empresas no retorno', () => {
    const env = { [AUTOMATION_ENGINE_COMPANIES_ENV]: '7,12345,99' }
    for (const [id, slug] of [
      [7, 'empresa-a'],
      [8, 'empresa-b'],
      [12345, 'isabela-fanini'],
    ] as const) {
      const retorno = getEngineStatusForCompany(id, slug, env)
      assert.ok(['ligado', 'desligado', 'excluida'].includes(retorno))
      const serialized = JSON.stringify(retorno)
      assert.equal(serialized.includes('12345'), false)
      assert.equal(serialized.includes('7,12345'), false)
    }
  })
})

describe('VAL: modo ativacao em validateFlow', () => {
  test('VAL-1: chamada sem 3o parâmetro é idêntica ao modo editor em 3 fluxos', () => {
    const fluxoValido = makeBaseFlow()
    const fluxoAviso = makeBaseFlow({
      etapas: [
        {
          chave: UUID_1,
          esperarMinutos: 30,
          ativo: true,
          tipo: 'texto',
          texto: 'Olá {primeiro_nome}, validade {boleto_validade} e {email}',
        },
      ],
    })
    const fluxoErro = makeBaseFlow({
      etapas: [],
      regras: {
        janela: null,
        pararQuando: { pagamento: false, reembolso: true, resposta: false },
        maxPor24h: 2,
      },
    })

    const ctxUazapi = makeValidateContext({ whatsappProvider: 'uazapi' })
    const ctxMeta = makeValidateContext({ whatsappProvider: 'meta' })

    assert.deepEqual(validateFlow(fluxoValido, ctxMeta), validateFlow(fluxoValido, ctxMeta, 'editor'))
    assert.deepEqual(
      validateFlow(fluxoAviso, ctxUazapi),
      validateFlow(fluxoAviso, ctxUazapi, 'editor'),
    )
    assert.deepEqual(validateFlow(fluxoErro, ctxMeta), validateFlow(fluxoErro, ctxMeta, 'editor'))
  })

  test('VAL-2: modelo sem snapshot vira erro MODELO_NAO_CONFERIDO no modo ativacao', () => {
    const flow = makeBaseFlow()
    const ctx = makeValidateContext({ modelos: new Map() })

    const editorProblems = validateFlow(flow, ctx, 'editor')
    const editorFound = editorProblems.find(p => p.codigo === 'MODELO_NAO_CONFERIDO')
    assert.ok(editorFound)
    assert.equal(editorFound.gravidade, 'aviso')

    const activationProblems = validateFlow(flow, ctx, 'ativacao')
    const activationFound = activationProblems.find(p => p.codigo === 'MODELO_NAO_CONFERIDO')
    assert.ok(activationFound)
    assert.equal(activationFound.gravidade, 'erro')
    assert.equal(
      activationFound.mensagem,
      'Não foi possível conferir este modelo na Meta. Salve a automação de novo, com a conexão ativa, antes de ativar.',
    )
  })

  test('VAL-3: {boleto_validade} e {link_checkout} na Hotmart ou qualquer plataforma viram erro VARIAVEL_NAO_VEM_DA_PLATAFORMA na ativacao', () => {
    const ctxUazapi = makeValidateContext({ whatsappProvider: 'uazapi' })
    for (const plataforma of ['hotmart', null] as Array<AutomationPlatform | null>) {
      for (const token of ['{boleto_validade}', '{link_checkout}']) {
        const flow = makeBaseFlow({
          gatilho: { plataforma, evento: 'boleto_gerado', produtoIds: [] },
          etapas: [
            {
              chave: UUID_1,
              esperarMinutos: 30,
              ativo: true,
              tipo: 'texto',
              texto: `Oi {primeiro_nome}, detalhe: ${token}`,
            },
          ],
        })

        const editorProblems = validateFlow(flow, ctxUazapi, 'editor')
        const ed = editorProblems.find(p => p.codigo === 'VARIAVEL_PODE_FALTAR')
        assert.ok(ed, `esperado VARIAVEL_PODE_FALTAR no editor para ${String(plataforma)} ${token}`)
        assert.equal(ed.gravidade, 'aviso')

        const activationProblems = validateFlow(flow, ctxUazapi, 'ativacao')
        const act = activationProblems.find(p => p.codigo === 'VARIAVEL_NAO_VEM_DA_PLATAFORMA')
        assert.ok(
          act,
          `esperado VARIAVEL_NAO_VEM_DA_PLATAFORMA na ativação para ${String(plataforma)} ${token}`,
        )
        assert.equal(act.gravidade, 'erro')
        assert.equal(act.mensagem, ed.mensagem)
      }
    }

    // Também vale para variável mapeada em etapa de modelo
    const modelFlow = makeBaseFlow({
      etapas: [
        {
          chave: UUID_1,
          esperarMinutos: 30,
          ativo: true,
          tipo: 'modelo',
          modelo: {
            nome: 'boleto_lembrete',
            idioma: 'pt_BR',
            variaveis: { '1': '{primeiro_nome}', '2': '{boleto_validade}' },
          },
        },
      ],
    })
    const modelAct = validateFlow(modelFlow, makeValidateContext(), 'ativacao')
    assert.ok(
      modelAct.some(
        p => p.codigo === 'VARIAVEL_NAO_VEM_DA_PLATAFORMA' && p.gravidade === 'erro',
      ),
    )
  })

  test('VAL-4: {boleto_url} e {nome} sem problema; variável pode_faltar comum continua aviso na ativacao', () => {
    const ctxUazapi = makeValidateContext({ whatsappProvider: 'uazapi' })
    const flowOk = makeBaseFlow({
      etapas: [
        {
          chave: UUID_1,
          esperarMinutos: 30,
          ativo: true,
          tipo: 'texto',
          texto: 'Oi {nome}, pague em {boleto_url}',
        },
      ],
    })
    assert.deepEqual(validateFlow(flowOk, ctxUazapi, 'editor'), [])
    assert.deepEqual(validateFlow(flowOk, ctxUazapi, 'ativacao'), [])

    const flowEmail = makeBaseFlow({
      etapas: [
        {
          chave: UUID_1,
          esperarMinutos: 30,
          ativo: true,
          tipo: 'texto',
          texto: 'Oi {nome}, enviamos para {email}',
        },
      ],
    })
    const actProblems = validateFlow(flowEmail, ctxUazapi, 'ativacao')
    assert.equal(actProblems.length, 1)
    assert.equal(actProblems[0].codigo, 'VARIAVEL_PODE_FALTAR')
    assert.equal(actProblems[0].gravidade, 'aviso')
  })

  test('VAL-5: provedor meta com etapa de texto mantém TEXTO_NA_API_OFICIAL como erro nos dois modos', () => {
    const flow = makeBaseFlow({
      etapas: [
        {
          chave: UUID_1,
          esperarMinutos: 30,
          ativo: true,
          tipo: 'texto',
          texto: 'Olá {primeiro_nome}',
        },
      ],
    })
    const ctxMeta = makeValidateContext({ whatsappProvider: 'meta' })
    for (const modo of ['editor', 'ativacao'] as const) {
      const problems = validateFlow(flow, ctxMeta, modo)
      const found = problems.find(p => p.codigo === 'TEXTO_NA_API_OFICIAL')
      assert.ok(found)
      assert.equal(found.gravidade, 'erro')
    }
  })
})

describe('ACT-V: validateActivation (todos os códigos novos)', () => {
  test('V-1: MODELO_NAO_SINCRONIZADO no provedor meta (positivo, negativo e ignorado na uazapi)', () => {
    const missing = validateActivation(
      makeActivationInput({ modelosLocaisAprovados: new Set<string>() }),
    )
    const found = missing.find(p => p.codigo === 'MODELO_NAO_SINCRONIZADO')
    assert.ok(found)
    assert.equal(found.gravidade, 'erro')
    assert.equal(found.bloco, UUID_1)
    assert.equal(found.campo, 'modelo')

    const present = validateActivation(makeActivationInput())
    assert.equal(
      present.some(p => p.codigo === 'MODELO_NAO_SINCRONIZADO'),
      false,
    )

    const uazapi = validateActivation(
      makeActivationInput({
        whatsappProvider: 'uazapi',
        modelosLocaisAprovados: new Set<string>(),
      }),
    )
    assert.equal(
      uazapi.some(p => p.codigo === 'MODELO_NAO_SINCRONIZADO'),
      false,
    )
  })

  test('V-2: MODELO_NA_UAZAPI bloqueia modelo na uazapi e permite texto', () => {
    const withModel = validateActivation(
      makeActivationInput({ whatsappProvider: 'uazapi' }),
    )
    const found = withModel.find(p => p.codigo === 'MODELO_NA_UAZAPI')
    assert.ok(found)
    assert.equal(found.gravidade, 'erro')
    assert.equal(found.bloco, UUID_1)

    const withText = validateActivation(
      makeActivationInput({
        whatsappProvider: 'uazapi',
        flow: makeBaseFlow({
          etapas: [
            {
              chave: UUID_1,
              esperarMinutos: 30,
              ativo: true,
              tipo: 'texto',
              texto: 'Oi {primeiro_nome}',
            },
          ],
        }),
      }),
    )
    assert.equal(
      withText.some(p => p.codigo === 'MODELO_NA_UAZAPI'),
      false,
    )
  })

  test('V-3: PROVEDOR_DESCONHECIDO bloqueia xyz e aceita META com espaços e maiúsculas', () => {
    const bad = validateActivation(makeActivationInput({ whatsappProvider: 'xyz' }))
    const found = bad.find(p => p.codigo === 'PROVEDOR_DESCONHECIDO')
    assert.ok(found)
    assert.equal(found.gravidade, 'erro')
    assert.equal(found.bloco, 'regras')

    const normalizedMeta = validateActivation(makeActivationInput({ whatsappProvider: 'META ' }))
    assert.equal(
      normalizedMeta.some(p => p.codigo === 'PROVEDOR_DESCONHECIDO'),
      false,
    )
    assert.deepEqual(normalizedMeta, [])
  })

  test('V-4: PLATAFORMA_SEM_MOTOR liberado para as 4 plataformas e aviso para null', () => {
    assert.deepEqual([...ENGINE_PLATFORMS], ['hotmart', 'kiwify', 'greenn', 'zouti', 'api_propria'])

    const kiwify = validateActivation(
      makeActivationInput({
        flow: makeBaseFlow({
          gatilho: { plataforma: 'kiwify', evento: 'boleto_gerado', produtoIds: [] },
        }),
      }),
    )
    assert.equal(
      kiwify.some(p => p.codigo === 'PLATAFORMA_SEM_MOTOR'),
      false,
    )

    const anyPlat = validateActivation(
      makeActivationInput({
        flow: makeBaseFlow({
          gatilho: { plataforma: null, evento: 'boleto_gerado', produtoIds: [] },
        }),
      }),
    )
    const warn = anyPlat.find(p => p.codigo === 'PLATAFORMA_SEM_MOTOR')
    assert.ok(warn)
    assert.equal(warn.gravidade, 'aviso')

    const hotmart = validateActivation(makeActivationInput())
    assert.equal(
      hotmart.some(p => p.codigo === 'PLATAFORMA_SEM_MOTOR'),
      false,
    )
  })

  test('V-5: CARRINHO_DESLIGADO lê AUTOMATION_CART_ENABLED', () => {
    const cartProblems = validateActivation(
      makeActivationInput({
        flow: makeBaseFlow({
          gatilho: { plataforma: 'hotmart', evento: 'carrinho_abandonado', produtoIds: [] },
        }),
      }),
    )
    const found = cartProblems.find(p => p.codigo === 'CARRINHO_DESLIGADO')
    if (AUTOMATION_CART_ENABLED) {
      assert.equal(found, undefined)
    } else {
      assert.ok(found)
      assert.equal(found.gravidade, 'erro')
      assert.equal(found.bloco, 'gatilho')
    }

    const boletoProblems = validateActivation(makeActivationInput())
    assert.equal(
      boletoProblems.some(p => p.codigo === 'CARRINHO_DESLIGADO'),
      false,
    )
  })

  test('V-5b: carrinho abandonado liberado só para a Isabela (10/12/2026); as demais empresas seguem bloqueadas', () => {
    assert.equal(AUTOMATION_CART_ENABLED, false)
    assert.equal(isCartEnabledForCompany('isabela-fanini'), true)
    assert.equal(isCartEnabledForCompany('  Isabela-Fanini '), true)
    assert.equal(isCartEnabledForCompany('gramado-plaza'), false)
    assert.equal(isCartEnabledForCompany(''), false)
    assert.equal(isCartEnabledForCompany(null), false)
    assert.equal(isCartEnabledForCompany(undefined), false)

    const flow = makeBaseFlow({
      gatilho: { plataforma: 'hotmart', evento: 'carrinho_abandonado', produtoIds: [] },
    })
    const comIsabela = validateActivation(makeActivationInput({ flow, empresaSlug: 'isabela-fanini' }))
    assert.equal(comIsabela.some(p => p.codigo === 'CARRINHO_DESLIGADO'), false)
    const comOutra = validateActivation(makeActivationInput({ flow, empresaSlug: 'gramado-plaza' }))
    assert.ok(comOutra.some(p => p.codigo === 'CARRINHO_DESLIGADO'))
    const semSlug = validateActivation(makeActivationInput({ flow }))
    assert.ok(semSlug.some(p => p.codigo === 'CARRINHO_DESLIGADO'))
  })

  test('V-6: SEM_ETAPAS_ATIVAS só quando existem etapas e todas estão desligadas', () => {
    const allInactive = validateActivation(
      makeActivationInput({
        flow: makeBaseFlow({
          etapas: [
            {
              chave: UUID_1,
              esperarMinutos: 30,
              ativo: false,
              tipo: 'modelo',
              modelo: { nome: 'boleto_lembrete', idioma: 'pt_BR', variaveis: {} },
            },
            {
              chave: UUID_2,
              esperarMinutos: 60,
              ativo: false,
              tipo: 'modelo',
              modelo: { nome: 'boleto_lembrete', idioma: 'pt_BR', variaveis: {} },
            },
          ],
        }),
      }),
    )
    const found = allInactive.find(p => p.codigo === 'SEM_ETAPAS_ATIVAS')
    assert.ok(found)
    assert.equal(found.gravidade, 'erro')
    assert.equal(found.bloco, 'regras')

    const zeroSteps = validateActivation(
      makeActivationInput({ flow: makeBaseFlow({ etapas: [] }) }),
    )
    assert.equal(
      zeroSteps.some(p => p.codigo === 'SEM_ETAPAS_ATIVAS'),
      false,
    )

    const oneActive = validateActivation(makeActivationInput())
    assert.equal(
      oneActive.some(p => p.codigo === 'SEM_ETAPAS_ATIVAS'),
      false,
    )
  })

  test('V-7: CONFLITO_REGRA_ATIVA cita nome e #id da regra conflitante e ignora formatos diferentes', () => {
    const conflict = validateActivation(
      makeActivationInput({
        outrasRegrasAtivas: [
          { id: 77, nome: 'Regra Principal Boleto', plataforma: 'hotmart', produtoIds: [] },
        ],
      }),
    )
    const found = conflict.find(p => p.codigo === 'CONFLITO_REGRA_ATIVA')
    assert.ok(found)
    assert.equal(found.gravidade, 'erro')
    assert.ok(found.mensagem.includes('Regra Principal Boleto'))
    assert.ok(found.mensagem.includes('#77'))

    const noConflict = validateActivation(
      makeActivationInput({
        outrasRegrasAtivas: [
          { id: 78, nome: 'Regra Produto Específico', plataforma: 'hotmart', produtoIds: [10] },
          { id: 79, nome: 'Regra Qualquer Plataforma', plataforma: null, produtoIds: [] },
        ],
      }),
    )
    assert.equal(
      noConflict.some(p => p.codigo === 'CONFLITO_REGRA_ATIVA'),
      false,
    )
  })

  test('V-8: FLUXO_ANTIGO_ATIVO / FLUXO_ANTIGO_PARCIAL e mapa completo LEGACY_EVENT_TYPE_BY_TRIGGER', () => {
    assert.deepEqual(LEGACY_EVENT_TYPE_BY_TRIGGER, {
      boleto_gerado: 'boleto',
      pix_gerado: 'pix',
      carrinho_abandonado: 'carrinho_abandonado',
      cartao_recusado: 'cartao_recusado',
      compra_cancelada: 'cartao_recusado',
      compra_aprovada: 'compra_aprovada',
    })
    assert.equal(Object.keys(LEGACY_EVENT_TYPE_BY_TRIGGER).length, AUTOMATION_TRIGGERS.length)

    // Sem produto x sequência sem filtro -> erro
    const r1 = validateActivation(
      makeActivationInput({
        sequenciaAntiga: { id: 1, eventType: 'boleto', productFilter: null },
      }),
    )
    const err1 = r1.find(p => p.codigo === 'FLUXO_ANTIGO_ATIVO')
    assert.ok(err1)
    assert.equal(err1.gravidade, 'erro')
    assert.ok(err1.mensagem.includes('/boleto'))

    // Sem produto x sequência com filtro -> aviso parcial
    const r2 = validateActivation(
      makeActivationInput({
        sequenciaAntiga: { id: 1, eventType: 'boleto', productFilter: 'Curso X' },
      }),
    )
    const warn2 = r2.find(p => p.codigo === 'FLUXO_ANTIGO_PARCIAL')
    assert.ok(warn2)
    assert.equal(warn2.gravidade, 'aviso')
    assert.ok(warn2.mensagem.includes('Curso X'))

    // 2 produtos x filtro de 1 deles -> aviso parcial
    const flow2Prods = makeBaseFlow({
      gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [10, 11] },
    })
    const twoProducts = [
      { id: 10, externalId: 'ext-10', name: 'Curso X' },
      { id: 11, externalId: 'ext-11', name: 'Curso Y' },
    ]
    const r3 = validateActivation(
      makeActivationInput({
        flow: flow2Prods,
        produtosDaRegra: twoProducts,
        sequenciaAntiga: { id: 1, eventType: 'boleto', productFilter: 'Curso X' },
      }),
    )
    assert.ok(r3.some(p => p.codigo === 'FLUXO_ANTIGO_PARCIAL' && p.gravidade === 'aviso'))
    assert.equal(
      r3.some(p => p.codigo === 'FLUXO_ANTIGO_ATIVO'),
      false,
    )

    // 2 produtos x filtro de nenhum -> sem problema
    const r4 = validateActivation(
      makeActivationInput({
        flow: flow2Prods,
        produtosDaRegra: twoProducts,
        sequenciaAntiga: { id: 1, eventType: 'boleto', productFilter: 'Outro Produto' },
      }),
    )
    assert.equal(
      r4.some(p => p.codigo === 'FLUXO_ANTIGO_ATIVO' || p.codigo === 'FLUXO_ANTIGO_PARCIAL'),
      false,
    )

    // 2 produtos x sequência sem filtro -> erro
    const r5 = validateActivation(
      makeActivationInput({
        flow: flow2Prods,
        produtosDaRegra: twoProducts,
        sequenciaAntiga: { id: 1, eventType: 'boleto', productFilter: null },
      }),
    )
    assert.ok(r5.some(p => p.codigo === 'FLUXO_ANTIGO_ATIVO' && p.gravidade === 'erro'))

    // Sequência nula -> sem problema
    const r6 = validateActivation(makeActivationInput({ sequenciaAntiga: null }))
    assert.equal(
      r6.some(p => p.codigo === 'FLUXO_ANTIGO_ATIVO' || p.codigo === 'FLUXO_ANTIGO_PARCIAL'),
      false,
    )
  })

  test('V-9: EMPRESA_FORA_DO_MOTOR bloqueia excluida e não bloqueia desligado nem ligado', () => {
    const excluded = validateActivation(makeActivationInput({ motor: 'excluida' }))
    const found = excluded.find(p => p.codigo === 'EMPRESA_FORA_DO_MOTOR')
    assert.ok(found)
    assert.equal(found.gravidade, 'erro')
    assert.equal(found.bloco, 'regras')

    const disabled = validateActivation(makeActivationInput({ motor: 'desligado' }))
    assert.equal(
      disabled.some(p => p.codigo === 'EMPRESA_FORA_DO_MOTOR'),
      false,
    )

    const enabled = validateActivation(makeActivationInput({ motor: 'ligado' }))
    assert.equal(
      enabled.some(p => p.codigo === 'EMPRESA_FORA_DO_MOTOR'),
      false,
    )
  })

  test('V-10: fluxo totalmente válido devolve lista vazia', () => {
    assert.deepEqual(validateActivation(makeActivationInput()), [])
  })
})

describe('PLA: plataforma que segue no fluxo antigo (mecanismo continua; hoje nenhuma empresa está presa, a Isabela entra na Kiwify)', () => {
  const MSG_KIWIFY =
    'A Kiwify desta empresa segue no fluxo antigo; use Hotmart, Greenn, Zouti ou a API de eventos.'
  // Empresa sintética: o mapa do código está vazio, então o mecanismo é provado injetando este slug DENTRO do teste
  // e removendo no finally (mesmo padrão do bloco EXC).
  const LEGACY_TEST_SLUG = 'empresa-fluxo-antigo-teste'

  function withLegacyFlow<T>(slug: string, platforms: string[], fn: () => T): T {
    const map = AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY as Record<string, readonly string[]>
    assert.equal(Object.prototype.hasOwnProperty.call(map, slug), false, 'slug sintético não pode existir no código')
    map[slug] = platforms
    try {
      return fn()
    } finally {
      delete map[slug]
    }
  }

  function flowOn(plataforma: AutomationPlatform | null) {
    return makeBaseFlow({
      gatilho: { plataforma, evento: 'boleto_gerado', produtoIds: [] },
    })
  }

  test('PLA-0: o mapa do código está vazio e a Isabela + kiwify NÃO é mais recusada, nem avisada (slug normalizado)', () => {
    assert.deepEqual(AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY, {})
    assert.deepEqual(Object.keys(AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY), [])
    for (const slug of ['isabela-fanini', ' ISABELA-Fanini ']) {
      assert.deepEqual(getPlatformsOnLegacyFlow(slug), [], slug)
      for (const plataforma of ['kiwify', 'hotmart', 'greenn', 'zouti', 'api_propria', null] as Array<AutomationPlatform | null>) {
        const problemas = validateActivation(
          makeActivationInput({ flow: flowOn(plataforma), empresaSlug: slug }),
        )
        assert.equal(
          problemas.some(p => p.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO'),
          false,
          `${slug} ${String(plataforma)}`,
        )
        assert.equal(problemas.filter(p => p.gravidade === 'erro').length, 0, `${slug} ${String(plataforma)}`)
      }
    }
    // O resumo da ativação da Isabela não cita mais fluxo antigo.
    const resumo = buildActivationSummary({
      flow: flowOn('kiwify'),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
      plataformasNoFluxoAntigo: getPlatformsOnLegacyFlow('isabela-fanini'),
    })
    assert.equal(resumo.some(l => l.id === 'fluxo_antigo'), false)
  })

  test('PLA-1: empresa com kiwify presa ao fluxo antigo é recusada com PLATAFORMA_NO_FLUXO_ANTIGO e a mensagem exata (slug normalizado)', () => {
    withLegacyFlow(LEGACY_TEST_SLUG, ['kiwify'], () => {
      for (const slug of [LEGACY_TEST_SLUG, ` ${LEGACY_TEST_SLUG.toUpperCase()} `]) {
        const problemas = validateActivation(
          makeActivationInput({ flow: flowOn('kiwify'), empresaSlug: slug }),
        )
        const found = problemas.find(p => p.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO')
        assert.ok(found, slug)
        assert.equal(found.gravidade, 'erro')
        assert.equal(found.bloco, 'gatilho')
        assert.equal(found.campo, 'plataforma')
        assert.equal(found.mensagem, MSG_KIWIFY)
      }
    })
    // Voltou ao normal depois do bloco: mapa vazio de novo.
    assert.deepEqual(AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY, {})
  })

  test('PLA-2: empresa presa na kiwify + hotmart, greenn, zouti e api_propria não recebem o código novo', () => {
    withLegacyFlow(LEGACY_TEST_SLUG, ['kiwify'], () => {
      for (const plataforma of ['hotmart', 'greenn', 'zouti', 'api_propria'] as const) {
        const problemas = validateActivation(
          makeActivationInput({ flow: flowOn(plataforma), empresaSlug: LEGACY_TEST_SLUG }),
        )
        assert.equal(
          problemas.some(p => p.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO'),
          false,
          plataforma,
        )
      }
    })
  })

  test('PLA-3: empresa presa na kiwify + qualquer plataforma (null) NÃO é bloqueada e recebe só um AVISO claro', () => {
    withLegacyFlow(LEGACY_TEST_SLUG, ['kiwify'], () => {
      const problemas = validateActivation(
        makeActivationInput({ flow: flowOn(null), empresaSlug: LEGACY_TEST_SLUG }),
      )
      const found = problemas.filter(p => p.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO')
      assert.equal(found.length, 1)
      assert.equal(found[0].gravidade, 'aviso')
      assert.match(found[0].mensagem, /Kiwify desta empresa segue no fluxo antigo e não dispara por esta automação/)
      assert.equal(problemas.filter(p => p.gravidade === 'erro' && p.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO').length, 0)
    })
  })

  test('PLA-4: outra empresa, a Isabela, slug ausente ou slug herdado do protótipo não mudam em nada, mesmo com o mecanismo em uso por outra empresa', () => {
    withLegacyFlow(LEGACY_TEST_SLUG, ['kiwify'], () => {
      for (const slug of ['isabela-fanini', 'empresa-a', 'demo-sac', null, undefined, '', '   ', 'constructor', '__proto__']) {
        for (const plataforma of ['kiwify', null] as Array<AutomationPlatform | null>) {
          const problemas = validateActivation(
            makeActivationInput({ flow: flowOn(plataforma), empresaSlug: slug }),
          )
          assert.equal(
            problemas.some(p => p.codigo === 'PLATAFORMA_NO_FLUXO_ANTIGO'),
            false,
            `${String(slug)} ${String(plataforma)}`,
          )
        }
      }
      assert.deepEqual(getPlatformsOnLegacyFlow(LEGACY_TEST_SLUG), ['kiwify'])
      assert.deepEqual(getPlatformsOnLegacyFlow(` ${LEGACY_TEST_SLUG.toUpperCase()} `), ['kiwify'])
      assert.deepEqual(getPlatformsOnLegacyFlow('isabela-fanini'), [])
      assert.deepEqual(getPlatformsOnLegacyFlow('empresa-a'), [])
      assert.deepEqual(AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY[LEGACY_TEST_SLUG], ['kiwify'])
    })
    assert.deepEqual(getPlatformsOnLegacyFlow(LEGACY_TEST_SLUG), [])
    assert.deepEqual(AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY, {})
  })

  test('PLA-5: o resumo da ativação só cita o fluxo antigo para a empresa com a entrada e nunca promete a plataforma barrada', () => {
    const base = { produtos: [], motor: 'ligado' as const, plataformaTemMotor: true }
    const ids = (lines: Array<{ id: string }>) => lines.map(l => l.id)

    withLegacyFlow(LEGACY_TEST_SLUG, ['kiwify'], () => {
      const qualquer = buildActivationSummary({
        ...base,
        flow: flowOn(null),
        plataformasNoFluxoAntigo: getPlatformsOnLegacyFlow(LEGACY_TEST_SLUG),
      })
      const linha = qualquer.find(l => l.id === 'fluxo_antigo')
      assert.ok(linha)
      assert.equal(linha.texto, 'Kiwify desta empresa segue no fluxo antigo e não dispara por esta automação.')

      const hotmart = buildActivationSummary({
        ...base,
        flow: flowOn('hotmart'),
        plataformasNoFluxoAntigo: getPlatformsOnLegacyFlow(LEGACY_TEST_SLUG),
      })
      assert.equal(ids(hotmart).includes('fluxo_antigo'), false)

      // A Isabela e outra empresa, com o mecanismo em uso pela empresa sintética, não ganham a linha.
      for (const slug of ['isabela-fanini', 'empresa-a']) {
        const outra = buildActivationSummary({ ...base, flow: flowOn(null), plataformasNoFluxoAntigo: getPlatformsOnLegacyFlow(slug) })
        assert.equal(ids(outra).includes('fluxo_antigo'), false, slug)
        assert.deepEqual(ids(outra), ids(buildActivationSummary({ ...base, flow: flowOn(null) })), slug)
      }
    })
  })
})

describe('EXC: mecanismo de empresa excluida continua funcionando com a lista vazia no código', () => {
  const EXCLUDED_TEST_SLUG = 'empresa-isolada-teste'

  function withExcluded<T>(slugs: string[], fn: () => T): T {
    const list = AUTOMATION_EXCLUDED_COMPANY_SLUGS as string[]
    const before = list.length
    list.push(...slugs)
    try {
      return fn()
    } finally {
      list.splice(before)
    }
  }

  test('EXC-1: slug na lista vira excluida e desliga o motor mesmo com o id na env; fora da lista segue ligada', () => {
    assert.equal(AUTOMATION_EXCLUDED_COMPANY_SLUGS.length, 0)
    const env = { [AUTOMATION_ENGINE_COMPANIES_ENV]: '1,2' }
    withExcluded([EXCLUDED_TEST_SLUG], () => {
      assert.equal(getEngineStatusForCompany(1, EXCLUDED_TEST_SLUG, env), 'excluida')
      assert.equal(getEngineStatusForCompany(1, ` ${EXCLUDED_TEST_SLUG.toUpperCase()} `, env), 'excluida')
      assert.equal(isAutomationEngineEnabledFor(1, EXCLUDED_TEST_SLUG, env), false)
      assert.equal(getEngineStatusForCompany(2, 'empresa-a', env), 'ligado')
      assert.equal(isAutomationEngineEnabledFor(2, 'empresa-a', env), true)
      // A ativação dela é bloqueada por EMPRESA_FORA_DO_MOTOR; a da outra empresa não.
      const bloqueada = validateActivation(
        makeActivationInput({ motor: getEngineStatusForCompany(1, EXCLUDED_TEST_SLUG, env) }),
      )
      assert.ok(bloqueada.some(p => p.codigo === 'EMPRESA_FORA_DO_MOTOR' && p.gravidade === 'erro'))
      const livre = validateActivation(
        makeActivationInput({ motor: getEngineStatusForCompany(2, 'empresa-a', env) }),
      )
      assert.equal(livre.some(p => p.codigo === 'EMPRESA_FORA_DO_MOTOR'), false)
    })
    // Voltou ao normal depois do bloco: lista vazia de novo.
    assert.equal(AUTOMATION_EXCLUDED_COMPANY_SLUGS.length, 0)
    assert.equal(getEngineStatusForCompany(1, EXCLUDED_TEST_SLUG, env), 'ligado')
  })
})

describe('ACT-C1: paridade entre rulesWouldTie e pickBestRule da fatia 4', () => {
  test('ACT-C1: matriz completa de plataformas e produtos bate 100% com pickBestRule', () => {
    const platforms: Array<string | null> = [null, 'hotmart', 'kiwify']
    const productSets: number[][] = [[], [1], [1, 2], [2, 3], [3]]

    let checkedPairs = 0
    for (const platA of platforms) {
      for (const prodA of productSets) {
        for (const platB of platforms) {
          for (const prodB of productSets) {
            checkedPairs += 1
            const ruleA = { id: 1, platform: platA, productIds: prodA }
            const ruleB = { id: 2, platform: platB, productIds: prodB }

            // Escolhe plataforma comum que casa os dois lados, se existir
            let commonPlatform: string | null = null
            if (platA === null && platB === null) commonPlatform = 'hotmart'
            else if (platA === null) commonPlatform = platB
            else if (platB === null) commonPlatform = platA
            else if (platA === platB) commonPlatform = platA

            // Escolhe produto comum que casa os dois lados, se existir
            let hasCommonProduct = false
            let commonProductId: number | null = null
            if (prodA.length === 0 && prodB.length === 0) {
              hasCommonProduct = true
              commonProductId = null
            } else if (prodA.length === 0) {
              hasCommonProduct = true
              commonProductId = prodB[0]
            } else if (prodB.length === 0) {
              hasCommonProduct = true
              commonProductId = prodA[0]
            } else {
              const overlap = prodA.find(id => prodB.includes(id))
              if (overlap !== undefined) {
                hasCommonProduct = true
                commonProductId = overlap
              }
            }

            let engineTies = false
            if (commonPlatform !== null && hasCommonProduct) {
              const picked = pickBestRule([ruleA, ruleB], {
                platform: commonPlatform,
                productRowId: commonProductId,
              })
              engineTies = picked.kind === 'tie'
            }

            const tsTies = rulesWouldTie(
              { plataforma: platA, produtoIds: prodA },
              { plataforma: platB, produtoIds: prodB },
            )
            assert.equal(
              tsTies,
              engineTies,
              `Divergência para A=(${String(platA)}, ${JSON.stringify(prodA)}) x B=(${String(platB)}, ${JSON.stringify(prodB)})`,
            )
          }
        }
      }
    }

    assert.equal(checkedPairs, 225)
  })
})

describe('SIM: simulateActivation (função pura de 7 dias)', () => {
  test('SIM-1: determinismo com mesma entrada', () => {
    const input = makeSimulationInput()
    const first = simulateActivation(input)
    const second = simulateActivation(input)
    assert.deepEqual(first, second)
  })

  test('SIM-2: atrasos acumulados [30, 1440, 2880] viram [30, 1470, 4350]', () => {
    const flow = makeBaseFlow({
      etapas: [
        { chave: UUID_1, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'Passo 1' },
        { chave: UUID_2, esperarMinutos: 1440, ativo: true, tipo: 'texto', texto: 'Passo 2' },
        { chave: UUID_3, esperarMinutos: 2880, ativo: true, tipo: 'texto', texto: 'Passo 3' },
      ],
    })
    const res = simulateActivation(makeSimulationInput({ flow }))
    assert.deepEqual(
      res.cenarios[0].envios.map(e => e.minutosDesdeEvento),
      [30, 1470, 4350],
    )
  })

  test('SIM-3 (fatia 11): sem piso, 1a etapa de recuperação com 5 min sai em 5 min, igual a compra_aprovada', () => {
    const flowBoleto = makeBaseFlow({
      gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
      etapas: [{ chave: UUID_1, esperarMinutos: 5, ativo: true, tipo: 'texto', texto: 'Boleto' }],
    })
    const resBoleto = simulateActivation(makeSimulationInput({ flow: flowBoleto }))
    assert.equal(resBoleto.cenarios[0].envios[0].previstoEmUtc, '2026-12-07T13:05:00.000Z')

    const flowAprovada = makeBaseFlow({
      gatilho: { plataforma: 'hotmart', evento: 'compra_aprovada', produtoIds: [] },
      regras: {
        janela: null,
        pararQuando: { pagamento: false, reembolso: true, resposta: false },
        maxPor24h: 2,
      },
      etapas: [{ chave: UUID_1, esperarMinutos: 5, ativo: true, tipo: 'texto', texto: 'Bem-vindo' }],
    })
    const resAprovada = simulateActivation(makeSimulationInput({ flow: flowAprovada }))
    assert.equal(resAprovada.cenarios[0].envios[0].previstoEmUtc, '2026-12-07T13:05:00.000Z')
  })

  test('SIM-4: evento às 10:00 em dia útil com passo em 30 min sai às 10:30 sem adiamento', () => {
    const res = simulateActivation(makeSimulationInput())
    const envio = res.cenarios[0].envios[0]
    assert.equal(envio.previstoEmBrasilia, 'seg 07/12/2026 10:30')
    assert.equal(envio.adiado, false)
    assert.equal(envio.motivoAdiamento, null)
    assert.equal(envio.adiadoParaTexto, null)
  })

  test('SIM-5: evento às 20:50 Brasília + 30 min (21:20) adia para próximo dia 08:00 (piso)', () => {
    // Segunda 07/12/2026 20:50 Brasília = 23:50Z
    const nowNight = new Date('2026-12-07T23:50:00.000Z')
    const flow = makeBaseFlow({
      regras: {
        janela: { dias: [0, 1, 2, 3, 4, 5, 6], inicio: '08:00', fim: '21:00' },
        pararQuando: { pagamento: true, reembolso: true, resposta: false },
        maxPor24h: 2,
      },
    })
    const res = simulateActivation(makeSimulationInput({ flow, now: nowNight }))
    const envio = res.cenarios[0].envios[0]
    assert.equal(envio.adiado, true)
    assert.equal(envio.motivoAdiamento, 'fora_do_horario')
    assert.equal(envio.previstoEmBrasilia, 'ter 08/12/2026 08:00')
    assert.ok(envio.adiadoParaTexto?.includes('08:00'))
    assert.ok(envio.adiadoParaTexto?.includes('21:00'))
  })

  test('SIM-6: janela seg-sex 09:00-18:00 com evento sexta 17:50 + 30 min vai para segunda 09:00', () => {
    // Sexta 11/12/2026 17:50 Brasília = 20:50Z
    const fridayLate = new Date('2026-12-11T20:50:00.000Z')
    const flow = makeBaseFlow({
      regras: {
        janela: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
        pararQuando: { pagamento: true, reembolso: true, resposta: false },
        maxPor24h: 2,
      },
    })
    const res = simulateActivation(makeSimulationInput({ flow, now: fridayLate }))
    const envio = res.cenarios[0].envios[0]
    assert.equal(envio.adiado, true)
    assert.equal(envio.motivoAdiamento, 'fora_do_horario')
    assert.equal(envio.previstoEmBrasilia, 'seg 14/12/2026 09:00')
  })

  test('SIM-7 (fatia 11): duas mensagens com espera 0 e 0 saem juntas, sem intervalo escondido nem adiamento', () => {
    const flow = makeBaseFlow({
      etapas: [
        { chave: UUID_1, esperarMinutos: 0, ativo: true, tipo: 'texto', texto: 'Msg 1' },
        { chave: UUID_2, esperarMinutos: 0, ativo: true, tipo: 'texto', texto: 'Msg 2' },
      ],
    })
    const res = simulateActivation(makeSimulationInput({ flow }))
    const [e1, e2] = res.cenarios[0].envios
    assert.equal(e1.previstoEmUtc, e2.previstoEmUtc)
    assert.equal(e2.adiado, false)
    assert.equal(e2.motivoAdiamento, null)
  })

  test('SIM-8: limite de 24h com maxPor24h = 1 empurra 2o passo para 24h depois do 1o', () => {
    const flow = makeBaseFlow({
      regras: {
        janela: null,
        pararQuando: { pagamento: true, reembolso: true, resposta: false },
        maxPor24h: 1,
      },
      etapas: [
        { chave: UUID_1, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'Msg 1' },
        { chave: UUID_2, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'Msg 2' },
      ],
    })
    const res = simulateActivation(makeSimulationInput({ flow }))
    const [e1, e2] = res.cenarios[0].envios
    assert.equal(e1.previstoEmBrasilia, 'seg 07/12/2026 10:30')
    assert.equal(e2.previstoEmBrasilia, 'ter 08/12/2026 10:30')
    assert.equal(e2.adiado, true)
    assert.equal(e2.motivoAdiamento, 'limite_24h')
  })

  test('SIM-9: horizonte de 7 dias inclui passo em 6d 23h e conta passo em 10d em alemDoHorizonte', () => {
    const flow = makeBaseFlow({
      regras: {
        janela: { dias: [0, 1, 2, 3, 4, 5, 6], inicio: '08:00', fim: '21:00' },
        pararQuando: { pagamento: true, reembolso: true, resposta: false },
        maxPor24h: 5,
      },
      etapas: [
        // 6 dias e 23 horas = 6*1440 + 23*60 = 10020 min (seg 10:00 + 6d 23h = seg seguinte 09:00)
        { chave: UUID_1, esperarMinutos: 10020, ativo: true, tipo: 'texto', texto: 'Dentro' },
        // + 3 dias e 1 hora = 10 dias total (14400 min)
        { chave: UUID_2, esperarMinutos: 4380, ativo: true, tipo: 'texto', texto: 'Fora' },
      ],
    })
    const res = simulateActivation(makeSimulationInput({ flow }))
    const agora = res.cenarios[0]
    assert.equal(agora.envios.length, 1)
    assert.equal(agora.envios[0].chaveEtapa, UUID_1)
    assert.equal(agora.alemDoHorizonte, 1)
  })

  test('SIM-10: cenário noite em 10:00 (mesmo dia 22:00) e 23:00 (dia seguinte 22:00), dezembro e junho', () => {
    const cases = [
      { now: '2026-12-07T13:00:00.000Z', expectedUtc: '2026-12-08T01:00:00.000Z', label: 'dez 10:00' },
      { now: '2026-12-08T02:00:00.000Z', expectedUtc: '2026-12-09T01:00:00.000Z', label: 'dez 23:00' },
      { now: '2026-06-15T13:00:00.000Z', expectedUtc: '2026-06-16T01:00:00.000Z', label: 'jun 10:00' },
      { now: '2026-06-16T02:00:00.000Z', expectedUtc: '2026-06-17T01:00:00.000Z', label: 'jun 23:00' },
    ]
    for (const c of cases) {
      const res = simulateActivation(makeSimulationInput({ now: new Date(c.now) }))
      const noite = res.cenarios.find(s => s.id === 'noite')
      assert.ok(noite, c.label)
      assert.equal(noite.eventoEmUtc, c.expectedUtc, c.label)
      assert.ok(noite.eventoEmBrasilia.endsWith('22:00'), c.label)
    }
  })

  test('SIM-11: formatação exata em Brasília sem segundos nem ponto no dia da semana', () => {
    const res = simulateActivation(makeSimulationInput({ now: TEST_T0 }))
    assert.equal(res.cenarios[0].eventoEmBrasilia, 'seg 07/12/2026 10:00')
    assert.equal(res.cenarios[0].envios[0].previstoEmBrasilia, 'seg 07/12/2026 10:30')
  })

  test('SIM-12: texto da simulação é idêntico ao renderAutomationStep da prévia', () => {
    const textStep: Step = {
      chave: UUID_1,
      esperarMinutos: 30,
      ativo: true,
      tipo: 'texto',
      texto: 'Oi {primeiro_nome}, valor {valor}, grupo {produto.link_grupo} e boleto {boleto_url}',
    }
    const modelStep: Step = {
      chave: UUID_2,
      esperarMinutos: 60,
      ativo: true,
      tipo: 'modelo',
      modelo: {
        nome: 'boleto_lembrete',
        idioma: 'pt_BR',
        variaveis: { '1': '{primeiro_nome}', '2': '{boleto_url}' },
      },
    }
    const body = 'Olá {{1}}, pague aqui: {{2}}'
    const produtoVars = { link_grupo: 'https://exemplo.com/turma' }
    const flow = makeBaseFlow({ etapas: [textStep, modelStep] })

    const res = simulateActivation(
      makeSimulationInput({
        flow,
        templateBodies: new Map([[templateMapKey('boleto_lembrete', 'pt_BR'), body]]),
        produto: { nome: 'Curso X', variaveis: produtoVars },
      }),
    )

    const exampleLead = buildExampleLead('boleto_gerado', { productName: 'Curso X', now: TEST_T0 })
    const expectedText = renderAutomationStep(textStep, null, exampleLead, produtoVars).texto
    const expectedModel = renderAutomationStep(modelStep, body, exampleLead, produtoVars).texto

    assert.equal(res.cenarios[0].envios[0].texto, expectedText)
    assert.equal(res.cenarios[0].envios[1].texto, expectedModel)
  })

  test('SIM-13: Hotmart sem validade marca {boleto_validade} em variaveisSemValor e adiciona nota 4', () => {
    const flow = makeBaseFlow({
      etapas: [
        {
          chave: UUID_1,
          esperarMinutos: 30,
          ativo: true,
          tipo: 'texto',
          texto: 'Oi {primeiro_nome}, vence em {boleto_validade}',
        },
      ],
    })
    const res = simulateActivation(makeSimulationInput({ flow }))
    assert.ok(res.cenarios[0].envios[0].variaveisSemValor.includes('{boleto_validade}'))
    assert.ok(
      res.notas.includes(
        'Atenção: uma mensagem usa variável sem valor e seria cancelada no envio.',
      ),
    )
  })

  test('SIM-14: modelo sem corpo no mapa marca semCorpoDoModelo true e texto vazio', () => {
    const res = simulateActivation(makeSimulationInput({ templateBodies: new Map() }))
    const envio = res.cenarios[0].envios[0]
    assert.equal(envio.semCorpoDoModelo, true)
    assert.equal(envio.texto, '')
  })

  test('SIM-15: janela sem dias possíveis ativa semHorarioPossivel, envios vazios, nota 5 e termina', () => {
    const flow = makeBaseFlow({
      regras: {
        janela: { dias: [], inicio: '08:00', fim: '21:00' },
        pararQuando: { pagamento: true, reembolso: true, resposta: false },
        maxPor24h: 2,
      },
    })
    const res = simulateActivation(makeSimulationInput({ flow }))
    assert.equal(res.cenarios[0].semHorarioPossivel, true)
    assert.deepEqual(res.cenarios[0].envios, [])
    assert.ok(
      res.notas.includes('A janela escolhida não deixa nenhum horário livre nos próximos dias.'),
    )
  })

  test('SIM-16: etapa inativa não aparece em envios, mas soma no acumulado das seguintes', () => {
    const flow = makeBaseFlow({
      etapas: [
        { chave: UUID_1, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'Ativa 1' },
        { chave: UUID_2, esperarMinutos: 1440, ativo: false, tipo: 'texto', texto: 'Desligada' },
        { chave: UUID_3, esperarMinutos: 1440, ativo: true, tipo: 'texto', texto: 'Ativa 2' },
      ],
    })
    const res = simulateActivation(makeSimulationInput({ flow }))
    assert.equal(res.cenarios[0].envios.length, 2)
    assert.deepEqual(
      res.cenarios[0].envios.map(e => e.chaveEtapa),
      [UUID_1, UUID_3],
    )
    assert.deepEqual(
      res.cenarios[0].envios.map(e => e.minutosDesdeEvento),
      [30, 2910],
    )
  })

  test('SIM-17: blockedDates é ignorado na fatia 10 e envio sai no momento previsto', () => {
    const res = simulateActivation(
      makeSimulationInput({
        blockedDates: new Set<string>(['2026-12-07']),
      }),
    )
    const envio = res.cenarios[0].envios[0]
    assert.equal(envio.adiado, false)
    assert.equal(envio.motivoAdiamento, null)
    assert.equal(envio.previstoEmBrasilia, 'seg 07/12/2026 10:30')
  })

  test('SIM-18: notas fixas exatamente nas frases e na ordem de D.4', () => {
    const res = simulateActivation(makeSimulationInput())
    assert.deepEqual(res.notas, [
      'Simulação com uma venda de exemplo. Nenhuma mensagem real é criada nem enviada.',
      'Cada envio pode atrasar até 10 minutos, porque o envio roda a cada 10 minutos.',
      'Os horários seguem o horário de Brasília.',
    ])
  })
})

describe('SUM: buildActivationSummary', () => {
  test('SUM-1: ids e ordem das linhas; primeira só em recuperação; plataforma só em compra_aprovada', () => {
    const boletoSummary = buildActivationSummary({
      flow: makeBaseFlow(),
      produtos: [{ nome: 'Curso X' }],
      motor: 'ligado',
      plataformaTemMotor: true,
    })
    assert.deepEqual(
      boletoSummary.map(l => l.id),
      ['quando', 'mensagens', 'horario', 'para_ao_pagar', 'paradas', 'limite', 'retroativo', 'motor'],
    )

    const aprovadaSummary = buildActivationSummary({
      flow: makeBaseFlow({
        gatilho: { plataforma: 'hotmart', evento: 'compra_aprovada', produtoIds: [] },
        regras: {
          janela: null,
          pararQuando: { pagamento: false, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
      }),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
    })
    assert.deepEqual(
      aprovadaSummary.map(l => l.id),
      ['quando', 'mensagens', 'horario', 'paradas', 'limite', 'retroativo', 'plataforma', 'motor'],
    )
  })

  test('SUM-2: linha horario mostra sem restrição quando nula e cita dias e horários da regra quando definida', () => {
    const semJanela = buildActivationSummary({
      flow: makeBaseFlow(),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
    }).find(l => l.id === 'horario')!
    assert.equal(
      semJanela.texto,
      'Sem restrição de horário: cada mensagem sai no momento previsto, de dia ou de noite.',
    )

    const comJanela = buildActivationSummary({
      flow: makeBaseFlow({
        regras: {
          janela: { dias: [0, 2, 5], inicio: '09:00', fim: '19:00' },
          pararQuando: { pagamento: true, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
      }),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
    }).find(l => l.id === 'horario')!
    assert.ok(comJanela.texto.includes('domingo'))
    assert.ok(comJanela.texto.includes('terça'))
    assert.ok(comJanela.texto.includes('sexta'))
    assert.ok(comJanela.texto.includes('09:00'))
    assert.ok(comJanela.texto.includes('19:00'))
    assert.ok(comJanela.texto.includes('Fora desse horário, a mensagem espera a próxima abertura.'))
    assert.equal(comJanela.texto.includes('08:00'), false)
    assert.equal(comJanela.texto.includes('21:00'), false)
  })

  test('SUM-3: paradas sempre traz opt-out; pagar e responder conforme configuração', () => {
    const comResposta = buildActivationSummary({
      flow: makeBaseFlow({
        regras: {
          janela: null,
          pararQuando: { pagamento: true, reembolso: false, resposta: true },
          maxPor24h: 2,
        },
      }),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
    }).find(l => l.id === 'paradas')!
    assert.ok(
      comResposta.texto.includes(
        'Quem pedir para parar não recebe mais nenhuma mensagem automática, de nenhuma linha, até a empresa liberar de novo.',
      ),
    )
    assert.ok(comResposta.texto.includes('pagar'))
    assert.ok(comResposta.texto.includes('o cliente responder'))

    const semPagamento = buildActivationSummary({
      flow: makeBaseFlow({
        gatilho: { plataforma: 'hotmart', evento: 'compra_aprovada', produtoIds: [] },
        regras: {
          janela: null,
          pararQuando: { pagamento: false, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
      }),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
    }).find(l => l.id === 'paradas')!
    assert.ok(
      semPagamento.texto.includes(
        'Quem pedir para parar não recebe mais nenhuma mensagem automática, de nenhuma linha, até a empresa liberar de novo.',
      ),
    )
    assert.equal(semPagamento.texto.includes('pagar'), false)
    assert.equal(semPagamento.texto.includes('o cliente responder'), false)
  })

  test('SUM-4: motor muda por estado e nunca contém dígitos de lista de empresas', () => {
    const env = { [AUTOMATION_ENGINE_COMPANIES_ENV]: '7,12345,99' }
    const texts = new Set<string>()
    const estados = new Set<string>()
    for (const [id, slug] of [
      [7, 'empresa-a'],
      [8, 'empresa-b'],
      [12345, 'isabela-fanini'],
    ] as const) {
      const estado = getEngineStatusForCompany(id, slug, env)
      estados.add(estado)
      const linha = buildActivationSummary({
        flow: makeBaseFlow(),
        produtos: [],
        motor: estado,
        plataformaTemMotor: true,
      }).find(l => l.id === 'motor')!
      texts.add(linha.texto)
      assert.equal(linha.texto.includes('12345'), false)
      assert.equal(linha.texto.includes('7,12345'), false)
    }
    // A Isabela agora é 'ligado' como a empresa A; o estado 'excluida' é exercitado de forma explícita (empresa isolada no futuro).
    assert.deepEqual([...estados].sort(), ['desligado', 'ligado'])
    const excluida = buildActivationSummary({
      flow: makeBaseFlow(),
      produtos: [],
      motor: 'excluida',
      plataformaTemMotor: true,
    }).find(l => l.id === 'motor')!
    assert.equal(excluida.texto.includes('12345'), false)
    texts.add(excluida.texto)
    assert.equal(texts.size, 3)
  })

  test('SUM-5: mensagens usa acumulado depois do evento com formatDurationPtBr', () => {
    const flow = makeBaseFlow({
      etapas: [
        { chave: UUID_1, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: '1' },
        { chave: UUID_2, esperarMinutos: 1440, ativo: true, tipo: 'texto', texto: '2' },
      ],
    })
    const linha = buildActivationSummary({
      flow,
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
    }).find(l => l.id === 'mensagens')!
    assert.ok(linha.texto.includes(`1ª ${formatDurationPtBr(30)} depois do evento`))
    assert.ok(linha.texto.includes(`2ª ${formatDurationPtBr(1470)} depois do evento`))
  })
})

describe('SCH: schemas de ciclo de vida', () => {
  test('SCH-1: ActivateAutomationSchema exige confirmacao literal true', () => {
    assert.equal(ActivateAutomationSchema.safeParse({ revisao: 5 }).success, false)
    assert.equal(
      ActivateAutomationSchema.safeParse({ revisao: 5, confirmacao: false }).success,
      false,
    )
    assert.equal(
      ActivateAutomationSchema.safeParse({ revisao: 5, confirmacao: 'true' }).success,
      false,
    )
    assert.equal(
      ActivateAutomationSchema.safeParse({ revisao: 5, confirmacao: true }).success,
      true,
    )
  })

  test('SCH-2: campo extra falha nos 4 schemas (.strict)', () => {
    assert.equal(
      ActivateAutomationSchema.safeParse({ revisao: 1, confirmacao: true, extra: 1 }).success,
      false,
    )
    assert.equal(PauseAutomationSchema.safeParse({ revisao: 1, extra: 1 }).success, false)
    assert.equal(ResumeAutomationSchema.safeParse({ revisao: 1, extra: 1 }).success, false)
    assert.equal(ArchiveAutomationSchema.safeParse({ revisao: 1, extra: 1 }).success, false)
  })

  test('SCH-3: revisao inválida (0, -1, 1.5, 2147483648) falha', () => {
    for (const bad of [0, -1, 1.5, 2147483648]) {
      assert.equal(
        ActivateAutomationSchema.safeParse({ revisao: bad, confirmacao: true }).success,
        false,
      )
      assert.equal(PauseAutomationSchema.safeParse({ revisao: bad }).success, false)
      assert.equal(ResumeAutomationSchema.safeParse({ revisao: bad }).success, false)
      assert.equal(ArchiveAutomationSchema.safeParse({ revisao: bad }).success, false)
    }
  })

  test('SCH-4: ArchiveAutomationSchema aceita vazio e { revisao: 3 }', () => {
    assert.equal(ArchiveAutomationSchema.safeParse({}).success, true)
    assert.equal(ArchiveAutomationSchema.safeParse({ revisao: 3 }).success, true)
  })
})

describe('ISO: pureza estática e em tempo de execução', () => {
  test('ISO-1: módulos puros não importam db nem chamam fetch, Date.now ou new Date() sem argumento', () => {
    const forbiddenCommon = /@\/lib\/db|fetch\(|Date\.now\(|new Date\(\)/
    const pureFiles = [
      'src/lib/automations/simulation.ts',
      'src/lib/automations/activation-validate.ts',
      'src/lib/automations/engine-status.ts',
    ]

    for (const relPath of pureFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      assert.doesNotMatch(content, forbiddenCommon, relPath)

      if (relPath.endsWith('engine-status.ts')) {
        // Em engine-status.ts, o único uso permitido de process.env é o parâmetro padrão "= process.env".
        const matches = content.match(/[^\n]*process\.env[^\n]*/g) ?? []
        for (const line of matches) {
          assert.match(line, /=\s*process\.env/, `Uso inesperado de process.env em ${relPath}: ${line}`)
        }
      } else {
        assert.doesNotMatch(content, /process\.env/, relPath)
      }
    }
  })

  test('ISO-2: executar simulation e activation-validate com fetch bloqueado não lança', () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      throw new Error('fetch proibido em módulo puro')
    }) as typeof fetch

    try {
      const sim = simulateActivation(makeSimulationInput())
      assert.equal(sim.cenarios.length, 2)
      const problems = validateActivation(makeActivationInput())
      assert.deepEqual(problems, [])
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
