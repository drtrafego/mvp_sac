// Testes puros da Fatia 10 (F10-P1 a F10-P13, sem a parte de telas do F10-P11, que pertence a T4).
// Sem banco e sem rede; relógio simulado apenas pelo parâmetro now.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path, { delimiter, dirname } from 'node:path'
import { after, describe, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { HISTORY_CODE_LABELS } from '../src/lib/automations/history-labels'
import { formatDurationPtBr, templateMapKey } from '../src/lib/automations/mapping'
import { getPaymentCheckSentence } from '../src/lib/automations/payment-check-text'
import {
  buildSendSchedule,
  evaluateAutomationWindow,
} from '../src/lib/automations/policy'
import type { FlowSave } from '../src/lib/automations/schemas'
import {
  buildActivationSummary,
  simulateActivation,
  type SimulationInput,
} from '../src/lib/automations/simulation'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Libera 'server-only' no runner node:test (mesmo padrão de scripts/automations-api-events-token-routes.test.ts).
const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(
  dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')),
)
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleHandle = { restore(): void }
type MockModuleFn = (
  specifier: string,
  options: { namedExports: Record<string, unknown> },
) => MockModuleHandle

const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
const serverOnlyMock = mockModule(localRequire.resolve('server-only'), { namedExports: {} })
// Mock mínimo de @/lib/db antes de qualquer import dinâmico que carregue módulos ligados ao banco (F10-P12 e F10-P13).
const dbMock = mockModule('@/lib/db', { namedExports: { db: {} } })

after(() => {
  dbMock.restore()
  serverOnlyMock.restore()
})

const UUID_1 = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'
const UUID_3 = '33333333-3333-4333-8333-333333333333'

// Segunda-feira 07/12/2026 10:00 America/Sao_Paulo (sem horário de verão).
const TEST_T0 = new Date('2026-12-07T13:00:00.000Z')
const HOUR_MS = 60 * 60_000
const MINUTE_MS = 60_000
const DAY_MS = 24 * HOUR_MS

function makeBaseFlow(overrides: Partial<FlowSave> = {}): FlowSave {
  return {
    revisao: 1,
    nome: 'Lembrete boleto Hotmart',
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

function makeSimulationInput(overrides: Partial<SimulationInput> = {}): SimulationInput {
  return {
    flow: makeBaseFlow(),
    templateBodies: new Map<string, string | null>([
      [templateMapKey('boleto_lembrete', 'pt_BR'), 'Olá {{1}}, seu boleto está em {{2}}.'],
    ]),
    produto: null,
    now: TEST_T0,
    ...overrides,
  }
}

function collectTsFiles(dirPath: string): string[] {
  const results: string[] = []
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(fullPath))
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      results.push(fullPath)
    }
  }
  return results
}

describe('Fatia 10: testes puros (F10-P1 a F10-P13)', () => {
  test('F10-P1: buildSendSchedule nulo libera em qualquer horário sem restrição', () => {
    const schedule = buildSendSchedule({ sendWindow: null })
    assert.equal(schedule, null)

    // Terça 03:00 Brasília (2026-12-08T06:00:00.000Z)
    assert.deepEqual(
      evaluateAutomationWindow({
        schedule,
        now: new Date('2026-12-08T06:00:00.000Z'),
      }),
      { allowed: true },
    )

    // Segunda 22:00 Brasília (2026-12-08T01:00:00.000Z)
    assert.deepEqual(
      evaluateAutomationWindow({
        schedule,
        now: new Date('2026-12-08T01:00:00.000Z'),
      }),
      { allowed: true },
    )

    // Domingo 10:00 Brasília (2026-12-06T13:00:00.000Z)
    assert.deepEqual(
      evaluateAutomationWindow({
        schedule,
        now: new Date('2026-12-06T13:00:00.000Z'),
      }),
      { allowed: true },
    )
  })

  test('F10-P2: janela seg a sex 09:00 às 18:00 no sábado adia para segunda 09:00 Brasília', () => {
    const schedule = buildSendSchedule({
      sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
    })
    assert.notEqual(schedule, null)

    // Sábado 10:00 Brasília = 2026-12-12T13:00:00.000Z
    const decision = evaluateAutomationWindow({
      schedule,
      now: new Date('2026-12-12T13:00:00.000Z'),
    })
    assert.equal(decision.allowed, false)
    if (!decision.allowed) {
      assert.equal(decision.retryAt.toISOString(), '2026-12-14T12:00:00.000Z')
    }
  })

  test('F10-P3: janela seg a sex 09:00 às 18:00 na segunda 22:00 adia para terça 09:00 Brasília', () => {
    const schedule = buildSendSchedule({
      sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
    })
    assert.notEqual(schedule, null)

    // Segunda 22:00 Brasília = 2026-12-08T01:00:00.000Z
    const decision = evaluateAutomationWindow({
      schedule,
      now: new Date('2026-12-08T01:00:00.000Z'),
    })
    assert.equal(decision.allowed, false)
    if (!decision.allowed) {
      assert.equal(decision.retryAt.toISOString(), '2026-12-08T12:00:00.000Z')
    }
  })

  test('F10-P4: bordas da janela 09:00 às 18:00 (início inclusivo, fim exclusivo)', () => {
    const schedule = buildSendSchedule({
      sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
    })
    assert.notEqual(schedule, null)

    // 18:00 exatos (segunda 2026-12-07T21:00:00.000Z) -> NÃO permitido (fim exclusivo)
    const atEnd = evaluateAutomationWindow({
      schedule,
      now: new Date('2026-12-07T21:00:00.000Z'),
    })
    assert.equal(atEnd.allowed, false)
    if (!atEnd.allowed) {
      assert.equal(atEnd.retryAt.toISOString(), '2026-12-08T12:00:00.000Z')
    }

    // 17:59 Brasília (2026-12-07T20:59:00.000Z) -> permitido
    assert.deepEqual(
      evaluateAutomationWindow({
        schedule,
        now: new Date('2026-12-07T20:59:00.000Z'),
      }),
      { allowed: true },
    )

    // 09:00 exatos Brasília (2026-12-07T12:00:00.000Z) -> permitido
    assert.deepEqual(
      evaluateAutomationWindow({
        schedule,
        now: new Date('2026-12-07T12:00:00.000Z'),
      }),
      { allowed: true },
    )

    // 08:59 Brasília (2026-12-07T11:59:00.000Z) -> NÃO permitido, adia para 09:00 do mesmo dia
    const beforeStart = evaluateAutomationWindow({
      schedule,
      now: new Date('2026-12-07T11:59:00.000Z'),
    })
    assert.equal(beforeStart.allowed, false)
    if (!beforeStart.allowed) {
      assert.equal(beforeStart.retryAt.toISOString(), '2026-12-07T12:00:00.000Z')
    }
  })

  test('F10-P5: janela vale sempre em Brasília mesmo com servidor em TZ=UTC', () => {
    const previousTz = process.env.TZ
    process.env.TZ = 'UTC'
    try {
      const schedule = buildSendSchedule({
        sendWindow: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
      })
      assert.notEqual(schedule, null)
      assert.equal(schedule?.timezone, 'America/Sao_Paulo')

      // 11:30Z = 08:30 Brasília (fora da janela em Brasília, embora 11:30 em UTC)
      const earlyBrasilia = evaluateAutomationWindow({
        schedule,
        now: new Date('2026-12-07T11:30:00.000Z'),
      })
      assert.equal(earlyBrasilia.allowed, false)
      if (!earlyBrasilia.allowed) {
        assert.equal(earlyBrasilia.retryAt.toISOString(), '2026-12-07T12:00:00.000Z')
      }

      // 19:00Z = 16:00 Brasília (dentro da janela em Brasília, embora 19:00 em UTC)
      assert.deepEqual(
        evaluateAutomationWindow({
          schedule,
          now: new Date('2026-12-07T19:00:00.000Z'),
        }),
        { allowed: true },
      )
    } finally {
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })

  test('F10-P6: simulateActivation sem janela no cenário noite envia às 22:30 Brasília sem adiamento', () => {
    const res = simulateActivation(makeSimulationInput({ now: TEST_T0 }))
    const noite = res.cenarios.find(c => c.id === 'noite')
    assert.ok(noite, 'cenário noite deve existir')
    assert.equal(noite.envios.length, 1)

    const primeiro = noite.envios[0]
    assert.equal(primeiro.previstoEmUtc, '2026-12-08T01:30:00.000Z')
    assert.equal(primeiro.previstoEmBrasilia, 'seg 07/12/2026 22:30')
    assert.equal(primeiro.adiado, false)
    assert.equal(primeiro.motivoAdiamento, null)
    assert.equal(primeiro.adiadoParaTexto, null)
    assert.equal(primeiro.confereSePagou, true)
  })

  test('F10-P7: simulateActivation com janela seg a sex 09:00 às 18:00 adia cenário noite citando os horários da regra', () => {
    const flow = makeBaseFlow({
      regras: {
        janela: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
        pararQuando: { pagamento: true, reembolso: true, resposta: false },
        maxPor24h: 2,
      },
    })
    const res = simulateActivation(makeSimulationInput({ flow, now: TEST_T0 }))
    const noite = res.cenarios.find(c => c.id === 'noite')
    assert.ok(noite, 'cenário noite deve existir')
    assert.equal(noite.envios.length, 1)

    const primeiro = noite.envios[0]
    assert.equal(primeiro.adiado, true)
    assert.equal(primeiro.motivoAdiamento, 'fora_do_horario')
    assert.equal(primeiro.previstoEmUtc, '2026-12-08T12:00:00.000Z')
    assert.ok(primeiro.adiadoParaTexto?.includes('09:00'))
    assert.ok(primeiro.adiadoParaTexto?.includes('18:00'))
    assert.equal(primeiro.adiadoParaTexto?.includes('21:00'), false)
    assert.equal(primeiro.adiadoParaTexto?.includes('08:00'), false)
  })

  test('F10-P8: limite de 24h na simulação vale só em recuperação e nunca barra compra_aprovada', () => {
    // (a) compra_aprovada: 3 etapas (0, 5, 10 min) com maxPor24h=1 -> nenhum adiamento por limite_24h
    const flowAprovada = makeBaseFlow({
      gatilho: { plataforma: 'hotmart', evento: 'compra_aprovada', produtoIds: [] },
      regras: {
        janela: null,
        pararQuando: { pagamento: false, reembolso: true, resposta: false },
        maxPor24h: 1,
      },
      etapas: [
        { chave: UUID_1, esperarMinutos: 0, ativo: true, tipo: 'texto', texto: 'Boas-vindas 1' },
        { chave: UUID_2, esperarMinutos: 5, ativo: true, tipo: 'texto', texto: 'Boas-vindas 2' },
        { chave: UUID_3, esperarMinutos: 10, ativo: true, tipo: 'texto', texto: 'Boas-vindas 3' },
      ],
    })
    const resAprovada = simulateActivation(makeSimulationInput({ flow: flowAprovada, now: TEST_T0 }))
    const enviosAprovada = resAprovada.cenarios[0].envios
    assert.equal(enviosAprovada.length, 3)
    assert.equal(
      enviosAprovada.some(envio => envio.motivoAdiamento === 'limite_24h'),
      false,
    )
    assert.ok(enviosAprovada.every(envio => envio.adiado === false))
    assert.ok(enviosAprovada.every(envio => envio.confereSePagou === false))

    // (b) boleto_gerado: 2 etapas (30 e 5 min) com maxPor24h=1 -> 2a adiada com limite_24h para +24h do 1o
    const flowBoleto = makeBaseFlow({
      gatilho: { plataforma: 'hotmart', evento: 'boleto_gerado', produtoIds: [] },
      regras: {
        janela: null,
        pararQuando: { pagamento: true, reembolso: true, resposta: false },
        maxPor24h: 1,
      },
      etapas: [
        { chave: UUID_1, esperarMinutos: 30, ativo: true, tipo: 'texto', texto: 'Boleto 1' },
        { chave: UUID_2, esperarMinutos: 5, ativo: true, tipo: 'texto', texto: 'Boleto 2' },
      ],
    })
    const resBoleto = simulateActivation(makeSimulationInput({ flow: flowBoleto, now: TEST_T0 }))
    const [e1, e2] = resBoleto.cenarios[0].envios
    assert.equal(e1.adiado, false)
    assert.equal(e2.adiado, true)
    assert.equal(e2.motivoAdiamento, 'limite_24h')
    assert.equal(Date.parse(e2.previstoEmUtc) - Date.parse(e1.previstoEmUtc), DAY_MS)
  })

  test('F10-P9: buildActivationSummary reflete horário livre/janela, limite só em recuperação, confere_pagamento e paradas', () => {
    const boletoSemJanela = buildActivationSummary({
      flow: makeBaseFlow(),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
    })
    const horarioSemJanela = boletoSemJanela.find(l => l.id === 'horario')
    assert.ok(horarioSemJanela)
    assert.equal(
      horarioSemJanela.texto,
      'Sem restrição de horário: cada mensagem sai no momento previsto, de dia ou de noite.',
    )

    const limiteBoleto = boletoSemJanela.find(l => l.id === 'limite')
    assert.ok(limiteBoleto)
    assert.ok(limiteBoleto.texto.includes('vale só para lembretes de pagamento'))

    // Fatia 11: a conferência é sempre visível. Sem bloco Verificar compra, vem da opção "Parar quando a pessoa pagar".
    assert.equal(boletoSemJanela.some(l => l.id === 'confere_pagamento'), false)
    const paraAoPagar = boletoSemJanela.find(l => l.id === 'para_ao_pagar')
    assert.ok(paraAoPagar)
    assert.equal(paraAoPagar.titulo, 'Para ao pagar')

    const comVerificarCompra = buildActivationSummary({
      flow: makeBaseFlow({
        etapas: [
          { chave: '33333333-3333-4333-8333-333333333333', esperarMinutos: 30, ativo: true, tipo: 'verificar_compra' },
        ],
      }),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
    })
    const confereBoleto = comVerificarCompra.find(l => l.id === 'confere_pagamento')
    assert.ok(confereBoleto)
    assert.equal(confereBoleto.titulo, 'Verificar compra')

    const paradasBoleto = boletoSemJanela.find(l => l.id === 'paradas')
    assert.ok(paradasBoleto)
    assert.ok(paradasBoleto.texto.endsWith('de nenhuma linha, até a empresa liberar de novo.'))

    // Com janela na regra
    const boletoComJanela = buildActivationSummary({
      flow: makeBaseFlow({
        regras: {
          janela: { dias: [1, 2, 3, 4, 5], inicio: '09:00', fim: '18:00' },
          pararQuando: { pagamento: true, reembolso: true, resposta: false },
          maxPor24h: 2,
        },
      }),
      produtos: [],
      motor: 'ligado',
      plataformaTemMotor: true,
    })
    const horarioComJanela = boletoComJanela.find(l => l.id === 'horario')
    assert.ok(horarioComJanela)
    assert.ok(horarioComJanela.texto.includes('segunda'))
    assert.ok(horarioComJanela.texto.includes('sexta'))
    assert.ok(horarioComJanela.texto.includes('09:00'))
    assert.ok(horarioComJanela.texto.includes('18:00'))
    assert.ok(
      horarioComJanela.texto.includes('Fora desse horário, a mensagem espera a próxima abertura.'),
    )
    assert.equal(horarioComJanela.texto.includes('08:00'), false)
    assert.equal(horarioComJanela.texto.includes('21:00'), false)

    // Compra aprovada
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
    const limiteAprovada = aprovadaSummary.find(l => l.id === 'limite')
    assert.ok(limiteAprovada)
    assert.ok(limiteAprovada.texto.includes('Compra aprovada sai na hora e não entra no limite'))
    assert.equal(aprovadaSummary.find(l => l.id === 'confere_pagamento'), undefined)

    const paradasAprovada = aprovadaSummary.find(l => l.id === 'paradas')
    assert.ok(paradasAprovada)
    assert.ok(paradasAprovada.texto.endsWith('de nenhuma linha, até a empresa liberar de novo.'))
  })

  test('F10-P10 (fatia 11): getPaymentCheckSentence usa a espera escolhida, sem piso, e é nulo em compra_aprovada', () => {
    assert.equal(
      getPaymentCheckSentence('boleto_gerado', 30),
      `Espera ${formatDurationPtBr(30)} e confere se já pagou antes de enviar. Se pagou, não envia nada.`,
    )
    assert.equal(
      getPaymentCheckSentence('boleto_gerado', 10),
      `Espera ${formatDurationPtBr(10)} e confere se já pagou antes de enviar. Se pagou, não envia nada.`,
    )
    assert.equal(
      getPaymentCheckSentence('pix_gerado', 1440),
      `Espera ${formatDurationPtBr(1440)} e confere se já pagou antes de enviar. Se pagou, não envia nada.`,
    )
    assert.equal(getPaymentCheckSentence('compra_aprovada', 30), null)
    assert.equal(getPaymentCheckSentence('compra_aprovada', 60), null)
  })

  test('F10-P11 (parte do motor): src/lib/automations sem SEND_FLOOR nem literais 08:00/21:00 e motivo sem horário fixo', () => {
    const automationsDir = path.join(REPO_ROOT, 'src/lib/automations')
    const files = collectTsFiles(automationsDir)
    assert.ok(files.length > 0, 'deve encontrar arquivos em src/lib/automations')

    for (const filePath of files) {
      const rel = path.relative(REPO_ROOT, filePath)
      const content = fs.readFileSync(filePath, 'utf8')
      assert.equal(content.includes('SEND_FLOOR'), false, `SEND_FLOOR encontrado em ${rel}`)
      assert.equal(content.includes('08:00'), false, `literal 08:00 encontrado em ${rel}`)
      assert.equal(content.includes('21:00'), false, `literal 21:00 encontrado em ${rel}`)
    }

    const motivoFora = HISTORY_CODE_LABELS.fora_da_janela.cancelada.motivo
    assert.doesNotMatch(motivoFora, /\d{2}:\d{2}/)
    assert.equal(
      motivoFora,
      'A janela de envio desta automação não tem nenhum dia ou horário livre, então a mensagem foi cancelada.',
    )
  })

  test('F10-P12: tabela completa de decideOutboundOptOut (origens, opt-out, borda exclusiva de 24h e futuro)', async t => {
    const guardFile = path.join(REPO_ROOT, 'src/lib/outbound-opt-out-guard.ts')
    if (!fs.existsSync(guardFile)) {
      t.skip('Pedaço 1B ainda não integrado (src/lib/outbound-opt-out-guard.ts ausente)')
      return
    }

    type DecideFn = (input: {
      origin: 'automatic' | 'human' | 'internal'
      optedOut: boolean
      lastInboundAt: Date | null
      now: Date
    }) => { allowed: true } | { allowed: false; reason: 'opt_out' | 'opt_out_sem_conversa_aberta' }

    const guardSpecifier = '../src/lib/' + 'outbound-opt-out-guard'
    const guardMod = (await import(guardSpecifier)) as { decideOutboundOptOut: DecideFn }
    const decide = guardMod.decideOutboundOptOut

    const now = TEST_T0

    // internal libera sempre (em opt-out ou não)
    assert.deepEqual(decide({ origin: 'internal', optedOut: true, lastInboundAt: null, now }), {
      allowed: true,
    })
    assert.deepEqual(decide({ origin: 'internal', optedOut: false, lastInboundAt: null, now }), {
      allowed: true,
    })

    // não em opt-out libera para qualquer origem
    for (const origin of ['automatic', 'human', 'internal'] as const) {
      assert.deepEqual(decide({ origin, optedOut: false, lastInboundAt: null, now }), {
        allowed: true,
      })
    }

    // automatic em opt-out bloqueia mesmo com inbound recente
    assert.deepEqual(
      decide({
        origin: 'automatic',
        optedOut: true,
        lastInboundAt: new Date(now.getTime() - 2 * HOUR_MS),
        now,
      }),
      { allowed: false, reason: 'opt_out' },
    )

    // human em opt-out: inbound há 2h -> libera
    assert.deepEqual(
      decide({
        origin: 'human',
        optedOut: true,
        lastInboundAt: new Date(now.getTime() - 2 * HOUR_MS),
        now,
      }),
      { allowed: true },
    )

    // human em opt-out: inbound há 23h 59min -> libera
    assert.deepEqual(
      decide({
        origin: 'human',
        optedOut: true,
        lastInboundAt: new Date(now.getTime() - (DAY_MS - MINUTE_MS)),
        now,
      }),
      { allowed: true },
    )

    // human em opt-out: inbound há exatamente 24h -> BLOQUEIA (borda exclusiva)
    assert.deepEqual(
      decide({
        origin: 'human',
        optedOut: true,
        lastInboundAt: new Date(now.getTime() - DAY_MS),
        now,
      }),
      { allowed: false, reason: 'opt_out_sem_conversa_aberta' },
    )

    // human em opt-out: inbound há 25h -> bloqueia
    assert.deepEqual(
      decide({
        origin: 'human',
        optedOut: true,
        lastInboundAt: new Date(now.getTime() - 25 * HOUR_MS),
        now,
      }),
      { allowed: false, reason: 'opt_out_sem_conversa_aberta' },
    )

    // human em opt-out: sem inbound -> bloqueia
    assert.deepEqual(decide({ origin: 'human', optedOut: true, lastInboundAt: null, now }), {
      allowed: false,
      reason: 'opt_out_sem_conversa_aberta',
    })

    // human em opt-out: inbound no futuro (relógio torto) -> bloqueia
    assert.deepEqual(
      decide({
        origin: 'human',
        optedOut: true,
        lastInboundAt: new Date(now.getTime() + MINUTE_MS),
        now,
      }),
      { allowed: false, reason: 'opt_out_sem_conversa_aberta' },
    )
  })

  test('F10-P13: isDefinitiveTransportError trata Envio bloqueado e erros definitivos de provedor', async t => {
    const outboundSpecifier = '../src/lib/' + 'outbound-send'
    const outboundMod = (await import(outboundSpecifier)) as {
      isDefinitiveTransportError?: (message: string) => boolean
    }
    if (typeof outboundMod.isDefinitiveTransportError !== 'function') {
      t.skip('Pedaço 1B ainda não integrado (isDefinitiveTransportError ausente em outbound-send.ts)')
      return
    }

    const isDefinitive = outboundMod.isDefinitiveTransportError
    assert.equal(
      isDefinitive('Envio bloqueado: a pessoa pediu para não receber mensagens.'),
      true,
    )
    assert.equal(
      isDefinitive(
        'Envio bloqueado: a pessoa pediu para não receber mensagens e não há conversa aberta (nas últimas 24 horas).',
      ),
      true,
    )
    assert.equal(
      isDefinitive(
        'Envio bloqueado: não foi possível conferir o pedido de parar de receber mensagens.',
      ),
      true,
    )
    assert.equal(isDefinitive('Meta API erro 500'), true)
    assert.equal(isDefinitive('timeout'), false)
  })
})
