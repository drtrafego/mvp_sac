// Testes puros da Fatia 11 (11A): bloco "Verificar compra", fim do piso e do espaçamento escondido, avisos, simulação, texto de pausa.
// Sem banco e sem rede. Rodar: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/automations-fatia11-pure.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AUTOMATION_VERIFY_STEP_TYPE } from '../src/lib/automations/constants'
import { HISTORY_CODE_LABELS } from '../src/lib/automations/history-labels'
import { AutomationJobSnapshotSchema } from '../src/lib/automations/job-snapshot'
import {
  defaultStopOnForTrigger,
  flowViewToFlowSave,
  rowsToFlowView,
  stepsToDbPayload,
  type AutomationRuleRow,
  type AutomationStepRow,
} from '../src/lib/automations/mapping'
import { planStepSchedule } from '../src/lib/automations/policy'
import {
  FlowSaveSchema,
  MAX_AUTOMATION_STEPS,
  MAX_FLOW_STEPS,
  PreviewSchema,
  StepSchema,
  type FlowSave,
  type Step,
} from '../src/lib/automations/schemas'
import { buildActivationSummary, simulateActivation } from '../src/lib/automations/simulation'
import { validateFlow, type ValidateFlowContext } from '../src/lib/automations/validate'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const T0 = new Date('2026-12-07T13:00:00.000Z') // segunda 10:00 Brasília

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
}

const verify = (n: number, esperarMinutos = 30): Step => ({
  chave: uuid(n),
  esperarMinutos,
  ativo: true,
  tipo: 'verificar_compra',
})
const text = (n: number, esperarMinutos = 0, texto = 'Oi {primeiro_nome}, seu boleto: {boleto_url}'): Step => ({
  chave: uuid(n),
  esperarMinutos,
  ativo: true,
  tipo: 'texto',
  texto,
})

function makeFlow(overrides: Partial<FlowSave> = {}): FlowSave {
  return {
    revisao: 1,
    nome: 'Recuperação de boleto',
    gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
    regras: {
      janela: null,
      pararQuando: { pagamento: false, reembolso: true, resposta: false },
      maxPor24h: 2,
    },
    etapas: [verify(1, 30), text(2, 0)],
    ...overrides,
  }
}

const CTX: ValidateFlowContext = {
  modelos: new Map(),
  produtos: [],
  whatsappProvider: 'uazapi',
}

function makeRuleRow(overrides: Partial<AutomationRuleRow> = {}): AutomationRuleRow {
  return {
    id: 1,
    companyId: 1,
    name: 'Regra',
    platform: 'hotmart',
    triggerEvent: 'boleto_gerado',
    productIds: [],
    status: 'rascunho',
    sendWindow: null,
    stopOn: { pagamento: false, reembolso: true, resposta: false },
    maxPerContact24h: 2,
    version: 1,
    revision: 1,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  } as AutomationRuleRow
}

describe('Fatia 11 (11A): contrato do bloco Verificar compra', () => {
  test('F11-P4: o schema aceita Verificar compra, não deixa campos de mensagem passarem e separa o teto de mensagens do teto de blocos', () => {
    assert.equal(MAX_AUTOMATION_STEPS, 8)
    assert.equal(MAX_FLOW_STEPS, 12)
    assert.equal(StepSchema.safeParse(verify(1)).success, true)
    // strict: bloco de verificação não carrega texto nem modelo
    assert.equal(StepSchema.safeParse({ ...verify(1), texto: 'x' }).success, false)
    assert.equal(FlowSaveSchema.safeParse(makeFlow()).success, true)

    // 8 mensagens + 4 verificações = 12 blocos: aceito
    const oito: Step[] = []
    for (let i = 0; i < 8; i++) oito.push(text(i + 1, 5))
    const comQuatro = [verify(21, 5), oito[0], verify(22, 5), oito[1], oito[2], verify(23, 5), oito[3], oito[4], oito[5], oito[6], oito[7], verify(24, 5)]
    assert.equal(comQuatro.length, 12)
    assert.equal(FlowSaveSchema.safeParse(makeFlow({ etapas: comQuatro })).success, true)

    // 9 mensagens: recusado com a frase de mensagens, mesmo com poucos blocos de verificação
    const nove: Step[] = []
    for (let i = 0; i < 9; i++) nove.push(text(i + 1, 5))
    const noveRes = FlowSaveSchema.safeParse(makeFlow({ etapas: nove }))
    assert.equal(noveRes.success, false)
    assert.ok(JSON.stringify(noveRes.error?.issues).includes('No máximo 8 mensagens por automação.'))

    // 13 blocos: recusado
    const treze: Step[] = []
    for (let i = 0; i < 13; i++) treze.push(i % 2 === 0 ? verify(i + 1, 1) : text(i + 1, 1))
    const trezeRes = FlowSaveSchema.safeParse(makeFlow({ etapas: treze }))
    assert.equal(trezeRes.success, false)

    // a prévia de mensagem não aceita o bloco de verificação
    assert.equal(PreviewSchema.safeParse({ gatilho: makeFlow().gatilho, etapa: text(1) }).success, true)
    assert.equal(PreviewSchema.safeParse({ gatilho: makeFlow().gatilho, etapa: verify(1) }).success, false)
  })

  test('F11-P5: mapping grava Verificar compra como message_type verify, lê de volta e o padrão de parar ao pagar é DESLIGADO', () => {
    const etapas: Step[] = [verify(1, 30), text(2, 0), text(3, 60)]
    const payload = stepsToDbPayload(etapas)
    assert.deepEqual(
      payload.map(p => [p.position, p.delay_minutes, p.message_type]),
      [
        [1, 30, 'verify'],
        [2, 30, 'text'],
        [3, 90, 'text'],
      ],
    )
    assert.equal(payload[0].content, null)
    assert.equal(payload[0].template_name, null)
    assert.deepEqual(payload[0].template_variables_map, {})

    const rows: AutomationStepRow[] = payload.map((p, i) => ({
      stepKey: etapas[i].chave,
      position: p.position,
      delayMinutes: p.delay_minutes,
      messageType: p.message_type,
      templateName: p.template_name,
      templateLanguage: p.template_language,
      templateVariablesMap: p.template_variables_map,
      templateSnapshot: p.template_snapshot,
      content: p.content,
      isActive: p.is_active,
    }))
    const view = rowsToFlowView(makeRuleRow(), rows)
    assert.deepEqual(
      view.etapas.map(e => [e.tipo, e.esperarMinutos, e.minutosDesdeEvento]),
      [
        ['verificar_compra', 30, 30],
        ['texto', 0, 30],
        ['texto', 60, 90],
      ],
    )
    const salvo = flowViewToFlowSave(view)
    assert.deepEqual(
      salvo.etapas.map(e => e.tipo),
      ['verificar_compra', 'texto', 'texto'],
    )
    assert.equal('texto' in salvo.etapas[0], false)

    // 13 blocos não grava nem lê
    const treze = Array.from({ length: 13 }, (_, i) => text(i + 1, 1))
    assert.throws(() => stepsToDbPayload(treze), RangeError)

    // nada escondido: lembrete de pagamento não nasce mais com parar ao pagar ligado
    assert.equal(defaultStopOnForTrigger('boleto_gerado').pagamento, false)
    assert.equal(defaultStopOnForTrigger('pix_gerado').pagamento, false)
    assert.equal(defaultStopOnForTrigger('compra_aprovada').pagamento, false)
    assert.equal(defaultStopOnForTrigger('boleto_gerado').reembolso, true)
    // regra antiga salva com pagamento true continua true (compatibilidade)
    const antiga = rowsToFlowView(makeRuleRow({ stopOn: { pagamento: true, reembolso: true, resposta: false } }), rows)
    assert.equal(antiga.regras.pararQuando.pagamento, true)
  })

  test('F11-P6: planStepSchedule não tem piso: primeira etapa de recuperação com 0 minutos sai agora e com 5 sai em 5', () => {
    const steps = [
      { id: 1, stepKey: uuid(1), position: 1, delayMinutes: 0, isActive: true },
      { id: 2, stepKey: uuid(2), position: 2, delayMinutes: 5, isActive: true },
    ]
    const now = new Date(T0.getTime() + 10_000)
    const plan = planStepSchedule({ steps, eventAt: T0, now, recovery: true })
    assert.equal(plan[0].effectiveDelayMinutes, 0)
    assert.equal(plan[0].scheduledFor?.toISOString(), now.toISOString())
    assert.equal(plan[1].effectiveDelayMinutes, 5)
    assert.equal(plan[1].scheduledFor?.toISOString(), new Date(T0.getTime() + 5 * 60_000).toISOString())
  })

  test('F11-P7: o snapshot do job aceita messageType verify sem texto nem modelo, até a posição 12, e continua exigindo texto em mensagem', () => {
    const base = {
      v: 1,
      ruleId: 1,
      ruleVersion: 1,
      stepKey: uuid(1),
      stepId: 1,
      position: 12,
      totalSteps: 12,
      delayMinutes: 30,
      triggerEvent: 'boleto_gerado',
      eventOccurredAt: T0.toISOString(),
      messageType: AUTOMATION_VERIFY_STEP_TYPE,
      templateName: null,
      templateLanguage: null,
      templateVariablesMap: {},
      templateSnapshot: null,
      content: null,
    }
    assert.equal(AutomationJobSnapshotSchema.safeParse(base).success, true)
    assert.equal(AutomationJobSnapshotSchema.safeParse({ ...base, position: 13 }).success, false)
    assert.equal(AutomationJobSnapshotSchema.safeParse({ ...base, totalSteps: 13 }).success, false)
    assert.equal(AutomationJobSnapshotSchema.safeParse({ ...base, messageType: 'text' }).success, false)
    assert.equal(AutomationJobSnapshotSchema.safeParse({ ...base, messageType: 'text', content: 'Oi' }).success, true)
    assert.equal(AutomationJobSnapshotSchema.safeParse({ ...base, messageType: 'outro' }).success, false)
  })
})

describe('Fatia 11 (11A): validação, simulação e resumo', () => {
  test('F11-P8: validate só avisa (nunca bloqueia), exige ao menos uma mensagem e ignora Verificar compra fora de lembrete de pagamento', () => {
    // só verificação, nenhuma mensagem: SEM_ETAPAS
    const soVerificar = validateFlow(makeFlow({ etapas: [verify(1)] }), CTX)
    assert.ok(soVerificar.some(p => p.codigo === 'SEM_ETAPAS' && p.gravidade === 'erro'))

    // sem Verificar compra e sem parar ao pagar: aviso com a frase exata
    const semNada = validateFlow(makeFlow({ etapas: [text(1, 30)] }), CTX)
    const aviso = semNada.find(p => p.codigo === 'SEM_VERIFICAR_COMPRA')
    assert.equal(aviso?.gravidade, 'aviso')
    assert.equal(aviso?.mensagem, "Sem 'Verificar compra', quem já pagou também recebe.")
    assert.equal(semNada.filter(p => p.gravidade === 'erro').length, 0)

    // com a opção visível ligada, o aviso some
    const comOpcao = validateFlow(
      makeFlow({
        etapas: [text(1, 30)],
        regras: { janela: null, pararQuando: { pagamento: true, reembolso: true, resposta: false }, maxPor24h: 2 },
      }),
      CTX,
    )
    assert.ok(!comOpcao.some(p => p.codigo === 'SEM_VERIFICAR_COMPRA'))

    // Verificar compra desligado não conta como verificação
    const desligada = validateFlow(
      makeFlow({ etapas: [{ ...verify(1), ativo: false }, text(2, 0)] }),
      CTX,
    )
    assert.ok(desligada.some(p => p.codigo === 'SEM_VERIFICAR_COMPRA'))

    // compra aprovada: sem aviso de falta de verificação; Verificar compra gera aviso de que é ignorado
    const aprovada = validateFlow(
      makeFlow({
        gatilho: { plataforma: 'hotmart', evento: 'compra_aprovada', produtoIds: [] },
        etapas: [verify(1, 0), text(2, 0)],
      }),
      CTX,
    )
    assert.ok(!aprovada.some(p => p.codigo === 'SEM_VERIFICAR_COMPRA'))
    const sentido = aprovada.find(p => p.codigo === 'VERIFICAR_COMPRA_SEM_SENTIDO')
    assert.equal(sentido?.gravidade, 'aviso')
    assert.equal(sentido?.bloco, uuid(1))

    // PARAR_AO_PAGAR, PRIMEIRA_ESPERA_CURTA e ESPERA_CURTA como erro não existem mais
    const tudoZero = validateFlow(makeFlow({ etapas: [text(1, 0), text(2, 0)] }), CTX)
    assert.ok(!tudoZero.some(p => p.codigo === 'PARAR_AO_PAGAR' || p.codigo === 'PRIMEIRA_ESPERA_CURTA'))
    const curta = tudoZero.find(p => p.codigo === 'ESPERA_CURTA')
    assert.equal(curta?.gravidade, 'aviso')
    assert.equal(curta?.bloco, uuid(2))
  })

  test('F11-P9: simulação não cria linha para Verificar compra, marca a mensagem seguinte como conferida e não segura mensagens coladas', () => {
    const flow = makeFlow({ etapas: [verify(1, 30), text(2, 0), text(3, 0)] })
    const res = simulateActivation({ flow, templateBodies: new Map(), produto: null, now: T0 })
    const envios = res.cenarios[0].envios
    assert.equal(envios.length, 2)
    assert.deepEqual(envios.map(e => e.posicaoEtapa), [2, 3])
    assert.equal(envios[0].confereSePagou, true)
    assert.equal(envios[1].confereSePagou, false)
    assert.equal(envios[0].previstoEmUtc, envios[1].previstoEmUtc)
    assert.equal(envios[1].adiado, false)
    assert.equal(envios[0].minutosDesdeEvento, 30)

    // sem a verificação e sem a opção visível, nenhuma linha diz que confere
    const semConferir = simulateActivation({ flow: makeFlow({ etapas: [text(1, 30)] }), templateBodies: new Map(), produto: null, now: T0 })
    assert.equal(semConferir.cenarios[0].envios[0].confereSePagou, false)

    // a opção visível ligada continua marcando a conferência (comportamento antigo, agora opcional)
    const comOpcao = simulateActivation({
      flow: makeFlow({
        etapas: [text(1, 30)],
        regras: { janela: null, pararQuando: { pagamento: true, reembolso: true, resposta: false }, maxPor24h: 2 },
      }),
      templateBodies: new Map(),
      produto: null,
      now: T0,
    })
    assert.equal(comOpcao.cenarios[0].envios[0].confereSePagou, true)

    // o resumo: sem "primeira", com Verificar compra aparece a linha dele e a de parar ao pagar só com a opção ligada
    const ids = (f: FlowSave) =>
      buildActivationSummary({ flow: f, produtos: [], motor: 'ligado', plataformaTemMotor: true }).map(l => l.id)
    assert.deepEqual(ids(makeFlow()), ['quando', 'mensagens', 'horario', 'confere_pagamento', 'paradas', 'limite', 'retroativo', 'motor'])
    assert.deepEqual(
      ids(makeFlow({ etapas: [text(1, 30)], regras: { janela: null, pararQuando: { pagamento: true, reembolso: true, resposta: false }, maxPor24h: 2 } })),
      ['quando', 'mensagens', 'horario', 'para_ao_pagar', 'paradas', 'limite', 'retroativo', 'motor'],
    )
    const resumo = buildActivationSummary({ flow: makeFlow(), produtos: [], motor: 'ligado', plataformaTemMotor: true })
    // a conta de mensagens não inclui o bloco de verificação
    assert.ok(resumo.find(l => l.id === 'mensagens')?.texto.startsWith('1 mensagem ativa'))
    assert.equal(resumo.some(l => /30 minutos depois do evento\. /.test(l.texto) && l.id === 'primeira'), false)
    // sem travessão nem meia-risca nos textos novos
    for (const linha of resumo) {
      assert.equal(linha.texto.includes('\u2014'), false)
      assert.equal(linha.texto.includes('\u2013'), false)
    }
  })

  test('F11-P10: o código não guarda mais o piso de 30 minutos, o espaçamento obrigatório de 5 minutos nem o respread da pausa', () => {
    const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
    const constants = read('src/lib/automations/constants.ts')
    assert.equal(constants.includes('MIN_FIRST_RECOVERY_DELAY_MINUTES'), false)
    assert.equal(constants.includes('AUTOMATION_UNPAUSE_SPREAD_MINUTES'), false)
    assert.equal(constants.includes('AUTOMATION_UNPAUSE_TOLERANCE_MINUTES'), false)
    assert.equal(constants.includes('AUTOMATION_UNPAUSE_DISCARD_TOLERANCE_MINUTES'), false, 'Reativar tudo não descarta nada da automação')
    assert.ok(constants.includes('STEP_ORDER_RETRY_MINUTES'))

    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src/lib/automations/pause.ts')), false, 'a automação não tem mais módulo de pausa: o Pausar tudo é só do bot')

    const dispatch = read('src/lib/automations/dispatch.ts')
    assert.equal(dispatch.includes('MIN_STEP_SPACING_MINUTES'), false)
    assert.equal(dispatch.includes('Portão 11: passo anterior enviado'), false)

    const policy = read('src/lib/automations/policy.ts')
    assert.equal(policy.includes('MIN_FIRST_RECOVERY_DELAY_MINUTES'), false)

    const simulation = read('src/lib/automations/simulation.ts')
    assert.equal(simulation.includes('MIN_FIRST_RECOVERY_DELAY_MINUTES'), false)
    assert.equal(simulation.includes('intervalo_minimo'), false)

    const wait = read('src/components/automations/wait-panel.tsx')
    assert.equal(wait.includes('mínimo de 30 minutos'), false)
    assert.equal(wait.includes('mínimo de 5 minutos'), false)

    const route = read('src/app/api/v1/companies/[idOrSlug]/pause-all/route.ts')
    assert.equal(route.includes('automationsRespread'), false)
    assert.equal(route.includes('automationsDescartadas'), false)
    assert.equal(route.includes('@/lib/automations'), false, 'pause-all não importa nada de automação')
    assert.equal(fs.existsSync(path.join(REPO_ROOT, 'src/components/automations/pause-banner.tsx')), false)
  })

  test('F11-P11: o histórico tem rótulo para o motivo descartada_pela_pausa e o texto de aguardando passo anterior não cita 5 minutos', () => {
    const history = read11('src/lib/automations/history-labels.ts')
    assert.ok(history.includes("descartada_pela_pausa: 'o que estava atrasado foi descartado ao reativar tudo'"))
    const aguardando = HISTORY_CODE_LABELS.aguardando_passo_anterior.adiada?.motivo ?? ''
    assert.equal(aguardando.includes('minutos'), false)
  })

  test('F11-P12: o cron decide os passos de uma inscrição em ordem (desempate por id) e o Pausar tudo diz que vale só para o bot', () => {
    const cron = read11('src/app/api/cron/route.ts')
    assert.ok(cron.includes('.orderBy(desc(recoveryLeads.priority), asc(messageJobs.id))'), 'sem o desempate o passo seguinte esperaria 5 minutos escondido')
    const tela = read11('src/app/(dashboard)/configuracoes/page.tsx')
    assert.equal(tela.includes('serão descartadas, não enviadas'), false, 'Reativar tudo não descarta automação')
    assert.ok(
      tela.includes('O Pausar tudo vale só para o bot de IA: automações de venda'),
      'o diálogo do Pausar tudo precisa dizer que só o bot é pausado',
    )
    const canvas = read11('src/components/automations/flow-canvas.tsx')
    assert.ok(canvas.includes('setNodes(layout.nodes)') && canvas.includes('if (syncedNodes !== layout.nodes)'), 'os nós voltam ao desenho calculado')
  })
})

function read11(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
}
