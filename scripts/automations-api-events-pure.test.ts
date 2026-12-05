// Testes puros da API de eventos das Automações de venda (fatia 8, Pedaço 1): API-P1 a API-P16.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ENGINE_PLATFORMS,
  validateActivation,
  type ActivationValidationInput,
} from '../src/lib/automations/activation-validate'
import {
  AUTOMATION_PLATFORMS,
  AUTOMATION_PLATFORMS_CATALOG,
  AUTOMATION_TRIGGERS,
  AUTOMATION_TRIGGERS_CATALOG,
  PLATFORM_VARIABLE_WARNINGS,
  VARIABLE_AVAILABILITY,
  getPlatformLabel,
  type AutomationPlatform,
  type AutomationTrigger,
  type VariableAvailability,
} from '../src/lib/automations/catalog'
import { templateMapKey } from '../src/lib/automations/mapping'
import {
  PLATFORM_EVENT_TIME_SOURCE,
  PLATFORM_TRIGGER_SUPPORT,
  isTriggerAvailableOnPlatform,
} from '../src/lib/automations/platform-events'
import type { FlowSave } from '../src/lib/automations/schemas'
import {
  API_EVENT_MAX_ERRORS,
  API_EVENT_PLATFORM,
  API_EVENT_TOKEN_PREFIX,
} from '../src/lib/automations/api-events/constants'
import {
  describeIssues,
  parseApiEventBody,
  type ApiEventInput,
} from '../src/lib/automations/api-events/contract'
import { API_EVENTS, requiredFieldsFor, type ApiEventName } from '../src/lib/automations/api-events/fields'
import {
  EVENT_TYPE_BY_API_EVENT,
  PAYMENT_TYPE_BY_FORMA,
  PRIORITY_BY_EVENT_TYPE,
  buildLeadValues,
  stopSignalFor,
  triggerFor,
} from '../src/lib/automations/api-events/map-lead'
import {
  generateApiEventToken,
  hashApiEventToken,
  hashesEqualConstantTime,
  parseBearerToken,
} from '../src/lib/automations/api-events/token'
import { CHECKOUT_PLATFORMS } from '../src/lib/checkout-products'
import { formatBrazilianPhone } from '../src/lib/phone'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIXED_NOW = new Date('2026-12-07T13:00:00.000Z')
const UUID_1 = '11111111-1111-4111-8111-111111111111'

function makeBaseFlow(overrides: Partial<FlowSave> = {}): FlowSave {
  return {
    revisao: 1,
    nome: 'Recuperação boleto API própria',
    gatilho: {
      plataforma: 'api_propria',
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

function minimalValidPayload(evento: ApiEventName): Record<string, unknown> {
  if (evento === 'reembolso') {
    return {
      evento: 'reembolso',
      transacao: 'PED-1001',
      cliente: {
        telefone: '+55 (11) 99999-0001',
      },
      produto: {
        id: 'curso-exemplo',
      },
    }
  }

  const base: Record<string, unknown> = {
    evento,
    transacao: 'PED-1001',
    ocorrido_em: '2026-12-07T10:00:00-03:00',
    cliente: {
      nome: 'Maria Silva',
      telefone: '+55 (11) 99999-0001',
      consentimento_whatsapp: true,
    },
    produto: {
      id: 'curso-exemplo',
      nome: 'Curso Exemplo',
    },
    valor_centavos: 49700,
  }

  if (evento === 'boleto_gerado') {
    base.pagamento = {
      forma: 'boleto',
      parcelas: 1,
      boleto_url: 'https://exemplo.com/boleto/1001',
      boleto_codigo: '34191.79001 01043.510047 91020.150008 2 91070026000',
    }
  } else if (evento === 'pix_gerado') {
    base.pagamento = {
      forma: 'pix',
      pix_codigo: '00020126580014br.gov.bcb.pix0136exemplo1001',
    }
  } else if (evento === 'cartao_recusado') {
    base.pagamento = {
      forma: 'cartao_credito',
      parcelas: 12,
    }
  } else if (evento === 'compra_aprovada') {
    base.pagamento = {
      forma: 'cartao_credito',
      parcelas: 1,
    }
  }

  return base
}

function deletePath(obj: Record<string, unknown>, dottedPath: string): Record<string, unknown> {
  const clone = structuredClone(obj) as Record<string, unknown>
  const parts = dottedPath.split('.')
  let current: Record<string, unknown> = clone
  for (let index = 0; index < parts.length - 1; index++) {
    const next = current[parts[index]]
    if (!next || typeof next !== 'object') return clone
    current = next as Record<string, unknown>
  }
  delete current[parts[parts.length - 1]]
  return clone
}

describe('API de eventos (fatia 8) - testes puros (API-P1 a API-P16)', () => {
  test('API-P1: API_EVENTS segue ordem do catálogo + reembolso e EVENT_TYPE_BY_API_EVENT bate com C6', () => {
    assert.deepEqual([...API_EVENTS], [...AUTOMATION_TRIGGERS, 'reembolso'])
    assert.equal(API_EVENTS[API_EVENTS.length - 1], 'reembolso')
    assert.deepEqual(EVENT_TYPE_BY_API_EVENT, {
      boleto_gerado: 'boleto',
      pix_gerado: 'pix',
      carrinho_abandonado: 'carrinho_abandonado',
      cartao_recusado: 'cartao_recusado',
      compra_cancelada: 'compra_cancelada',
      compra_aprovada: 'compra_aprovada',
      reembolso: 'disputa',
    })
  })

  test('API-P2: .strict() rejeita chave desconhecida em todos os níveis e aceita corpo válido', () => {
    const valid = minimalValidPayload('boleto_gerado')
    const okResult = parseApiEventBody(valid, FIXED_NOW)
    assert.equal(okResult.ok, true)

    const cases: Array<{ label: string; payload: Record<string, unknown>; expectedPath: string }> = [
      {
        label: 'raiz',
        payload: { ...structuredClone(valid), extra_raiz: 1 },
        expectedPath: 'extra_raiz',
      },
      {
        label: 'cliente',
        payload: {
          ...structuredClone(valid),
          cliente: { ...(valid.cliente as Record<string, unknown>), extra_cliente: 'x' },
        },
        expectedPath: 'cliente.extra_cliente',
      },
      {
        label: 'produto',
        payload: {
          ...structuredClone(valid),
          produto: { ...(valid.produto as Record<string, unknown>), extra_produto: 'y' },
        },
        expectedPath: 'produto.extra_produto',
      },
      {
        label: 'pagamento',
        payload: {
          ...structuredClone(valid),
          pagamento: { ...(valid.pagamento as Record<string, unknown>), extra_pag: 'z' },
        },
        expectedPath: 'pagamento.extra_pag',
      },
    ]

    for (const item of cases) {
      const parsed = parseApiEventBody(item.payload, FIXED_NOW)
      if (parsed.ok) assert.fail(`esperado erro em ${item.label}`)
      assert.ok(
        parsed.campos.some(
          campo => campo.codigo === 'unrecognized_keys' && campo.caminho === item.expectedPath,
        ),
        `esperado unrecognized_keys em ${item.expectedPath}`,
      )
    }
  })

  test('API-P3: requiredFieldsFor devolve exatamente a tabela B.4 para cada um dos 7 eventos', () => {
    const expected: Record<ApiEventName, string[]> = {
      boleto_gerado: [
        'cliente.nome',
        'cliente.telefone',
        'evento',
        'pagamento.boleto_codigo',
        'pagamento.boleto_url',
        'pagamento.forma',
        'pagamento.parcelas',
        'produto.id',
        'produto.nome',
        'transacao',
        'valor_centavos',
      ],
      pix_gerado: [
        'cliente.nome',
        'cliente.telefone',
        'evento',
        'pagamento.forma',
        'pagamento.pix_codigo',
        'produto.id',
        'produto.nome',
        'transacao',
        'valor_centavos',
      ],
      cartao_recusado: [
        'cliente.nome',
        'cliente.telefone',
        'evento',
        'pagamento.forma',
        'pagamento.parcelas',
        'produto.id',
        'produto.nome',
        'transacao',
        'valor_centavos',
      ],
      compra_aprovada: [
        'cliente.nome',
        'cliente.telefone',
        'evento',
        'pagamento.forma',
        'pagamento.parcelas',
        'produto.id',
        'produto.nome',
        'transacao',
        'valor_centavos',
      ],
      carrinho_abandonado: [
        'cliente.nome',
        'cliente.telefone',
        'evento',
        'produto.id',
        'produto.nome',
        'transacao',
        'valor_centavos',
      ],
      compra_cancelada: [
        'cliente.nome',
        'cliente.telefone',
        'evento',
        'produto.id',
        'produto.nome',
        'transacao',
        'valor_centavos',
      ],
      reembolso: ['cliente.telefone', 'evento', 'produto.id', 'transacao'],
    }

    for (const evento of API_EVENTS) {
      assert.deepEqual(
        [...requiredFieldsFor(evento)].sort(),
        expected[evento],
        `divergência em requiredFieldsFor(${evento})`,
      )
    }
  })

  test('API-P3b: requiredFieldsFor lança erro se o catálogo tiver variável garantida sem campo mapeado', () => {
    const fakeAvailability: Record<AutomationTrigger, Record<string, VariableAvailability>> = {
      ...VARIABLE_AVAILABILITY,
      boleto_gerado: {
        ...VARIABLE_AVAILABILITY.boleto_gerado,
        '{variavel_nova_sem_mapa}': 'garantida',
      },
    }

    assert.throws(() => requiredFieldsFor('boleto_gerado', fakeAvailability), /sem campo mapeado/i)
  })

  test('API-P4: tabela-driven valida corpo mínimo e remoção isolada de cada campo obrigatório', () => {
    for (const evento of API_EVENTS) {
      const base = minimalValidPayload(evento)
      const okParsed = parseApiEventBody(base, FIXED_NOW)
      assert.equal(okParsed.ok, true, `corpo mínimo de ${evento} deve passar`)

      for (const fieldPath of requiredFieldsFor(evento)) {
        const mutated = deletePath(base, fieldPath)
        const parsed = parseApiEventBody(mutated, FIXED_NOW)
        if (parsed.ok) {
          assert.fail(`remover ${fieldPath} em ${evento} deve falhar com 422`)
        }
        const paths = Array.from(new Set(parsed.campos.map(c => c.caminho)))
        assert.deepEqual(
          paths,
          [fieldPath],
          `remover ${fieldPath} em ${evento} deve apontar só [${fieldPath}], veio ${JSON.stringify(paths)}`,
        )
      }
    }
  })

  test('API-P5: telefone aceita formatos válidos, normaliza com formatBrazilianPhone e rejeita inválidos', () => {
    const validPhones = [
      '+55 (11) 99999-0001',
      '11999990001',
      '5511999990001',
      '(11) 9999-0001',
      '+1 415 555 0100',
    ]

    for (const rawPhone of validPhones) {
      const payload = minimalValidPayload('reembolso')
      ;(payload.cliente as Record<string, unknown>).telefone = rawPhone
      const parsed = parseApiEventBody(payload, FIXED_NOW)
      if (!parsed.ok) assert.fail(`telefone válido recusado: ${rawPhone}`)
      const lead = buildLeadValues(parsed.data, { companyId: 5329, now: FIXED_NOW })
      assert.equal(lead.phone, formatBrazilianPhone(rawPhone))
    }

    const invalidPhones = ['123', 'abc', '11 9999', '1234567890123456', '', '() - +']
    for (const badPhone of invalidPhones) {
      const payload = minimalValidPayload('reembolso')
      ;(payload.cliente as Record<string, unknown>).telefone = badPhone
      const parsed = parseApiEventBody(payload, FIXED_NOW)
      assert.equal(parsed.ok, false, `telefone inválido aceito: ${badPhone}`)
    }
  })

  test('API-P6: valor_centavos aceita 0 e 100000000 e rejeita decimal, texto, negativo, acima do teto, NaN e null', () => {
    for (const validValue of [0, 100000000]) {
      const payload = minimalValidPayload('carrinho_abandonado')
      payload.valor_centavos = validValue
      const parsed = parseApiEventBody(payload, FIXED_NOW)
      assert.equal(parsed.ok, true, `valor_centavos ${validValue} deve passar`)
    }

    for (const badValue of [49.9, '49700', -1, 100000001, Number.NaN, null]) {
      const payload = minimalValidPayload('carrinho_abandonado')
      payload.valor_centavos = badValue
      const parsed = parseApiEventBody(payload, FIXED_NOW)
      assert.equal(parsed.ok, false, `valor_centavos ${String(badValue)} deve ser recusado`)
    }
  })

  test('API-P7: datas com fuso passam dentro da janela e sem fuso ou fora dos limites falham', () => {
    const validDates = [
      '2026-12-07T10:00:00-03:00',
      '2026-12-07T13:00:00.000Z',
      new Date(FIXED_NOW.getTime() + 4 * 60_000).toISOString(),
      new Date(FIXED_NOW.getTime() - 364 * 24 * 60 * 60 * 1000).toISOString(),
    ]
    for (const iso of validDates) {
      const payload = minimalValidPayload('carrinho_abandonado')
      payload.ocorrido_em = iso
      const parsed = parseApiEventBody(payload, FIXED_NOW)
      assert.equal(parsed.ok, true, `ocorrido_em válido recusado: ${iso}`)
    }

    const invalidDates = [
      '2026-12-07T10:00:00',
      'ontem',
      new Date(FIXED_NOW.getTime() + 6 * 60_000).toISOString(),
      new Date(FIXED_NOW.getTime() - 366 * 24 * 60 * 60 * 1000).toISOString(),
    ]
    for (const iso of invalidDates) {
      const payload = minimalValidPayload('carrinho_abandonado')
      payload.ocorrido_em = iso
      const parsed = parseApiEventBody(payload, FIXED_NOW)
      assert.equal(parsed.ok, false, `ocorrido_em inválido aceito: ${iso}`)
    }

    const badBoletoVal = minimalValidPayload('boleto_gerado')
    ;(badBoletoVal.pagamento as Record<string, unknown>).boleto_validade = '2026-12-10T10:00:00'
    assert.equal(parseApiEventBody(badBoletoVal, FIXED_NOW).ok, false)

    const badPixVal = minimalValidPayload('pix_gerado')
    ;(badPixVal.pagamento as Record<string, unknown>).pix_validade = '2026-12-08T10:00:00'
    assert.equal(parseApiEventBody(badPixVal, FIXED_NOW).ok, false)
  })

  test('API-P8: limites de comprimento, caracteres de controle, transacao e protocolo https', () => {
    const tooLongTx = minimalValidPayload('carrinho_abandonado')
    tooLongTx.transacao = 'A'.repeat(101)
    assert.equal(parseApiEventBody(tooLongTx, FIXED_NOW).ok, false)

    const tooLongName = minimalValidPayload('carrinho_abandonado')
    ;(tooLongName.cliente as Record<string, unknown>).nome = 'M'.repeat(121)
    assert.equal(parseApiEventBody(tooLongName, FIXED_NOW).ok, false)

    const tooLongUrl = minimalValidPayload('carrinho_abandonado')
    tooLongUrl.checkout_url = `https://exemplo.com/${'a'.repeat(1985)}`
    assert.equal(parseApiEventBody(tooLongUrl, FIXED_NOW).ok, false)

    const tooLongPhone = minimalValidPayload('carrinho_abandonado')
    ;(tooLongPhone.cliente as Record<string, unknown>).telefone = '+55     (11)    99999-0001'
    assert.equal(String((tooLongPhone.cliente as Record<string, unknown>).telefone).trim().length, 26)
    assert.equal(parseApiEventBody(tooLongPhone, FIXED_NOW).ok, false)

    const tooLongProdId = minimalValidPayload('carrinho_abandonado')
    ;(tooLongProdId.produto as Record<string, unknown>).id = 'p'.repeat(201)
    assert.equal(parseApiEventBody(tooLongProdId, FIXED_NOW).ok, false)

    const tooLongProdName = minimalValidPayload('carrinho_abandonado')
    ;(tooLongProdName.produto as Record<string, unknown>).nome = 'P'.repeat(301)
    assert.equal(parseApiEventBody(tooLongProdName, FIXED_NOW).ok, false)

    for (const controlText of ['Maria\u0000Silva', 'Maria\nSilva', 'Maria\u007FSilva']) {
      const payload = minimalValidPayload('carrinho_abandonado')
      ;(payload.cliente as Record<string, unknown>).nome = controlText
      assert.equal(parseApiEventBody(payload, FIXED_NOW).ok, false)
    }

    for (const badTx of ['PED 1001', 'PED<1001']) {
      const payload = minimalValidPayload('carrinho_abandonado')
      payload.transacao = badTx
      assert.equal(parseApiEventBody(payload, FIXED_NOW).ok, false)
    }

    const httpUrl = minimalValidPayload('carrinho_abandonado')
    httpUrl.checkout_url = 'http://exemplo.com/checkout'
    assert.equal(parseApiEventBody(httpUrl, FIXED_NOW).ok, false)
  })

  test('API-P9: consentimento booleano estrito, describeIssues nunca ecoa valores e limita a 20 itens', () => {
    for (const boolVal of [true, false]) {
      const payload = minimalValidPayload('carrinho_abandonado')
      ;(payload.cliente as Record<string, unknown>).consentimento_whatsapp = boolVal
      assert.equal(parseApiEventBody(payload, FIXED_NOW).ok, true)
    }
    for (const badConsent of ['true', 1, null]) {
      const payload = minimalValidPayload('carrinho_abandonado')
      ;(payload.cliente as Record<string, unknown>).consentimento_whatsapp = badConsent
      assert.equal(parseApiEventBody(payload, FIXED_NOW).ok, false)
    }

    const secretPayload = {
      ...minimalValidPayload('carrinho_abandonado'),
      evento: 'SEGREDO-456',
      campo_extra: 'SEGREDO-789',
      cliente: {
        nome: 'Maria Silva',
        telefone: 'SEGREDO-123',
      },
    }
    const parsed = parseApiEventBody(secretPayload, FIXED_NOW)
    if (parsed.ok) assert.fail('payload com segredos inválidos deve falhar')
    const serialized = JSON.stringify(parsed.campos)
    assert.equal(serialized.includes('SEGREDO-123'), false)
    assert.equal(serialized.includes('SEGREDO-456'), false)
    assert.equal(serialized.includes('SEGREDO-789'), false)

    const manyExtras: Record<string, unknown> = { ...minimalValidPayload('reembolso') }
    for (let i = 1; i <= 30; i++) {
      manyExtras[`extra_${i}`] = `valor_${i}`
    }
    const capped = parseApiEventBody(manyExtras, FIXED_NOW)
    if (capped.ok) assert.fail('payload com 30 campos extras deve falhar')
    assert.equal(capped.campos.length, API_EVENT_MAX_ERRORS)
    assert.equal(typeof describeIssues, 'function')
  })

  test('API-P10: coerência entre evento e pagamento', () => {
    const boletoPix = minimalValidPayload('boleto_gerado')
    ;(boletoPix.pagamento as Record<string, unknown>).forma = 'pix'
    assert.equal(parseApiEventBody(boletoPix, FIXED_NOW).ok, false)

    const pixBoletoUrl = minimalValidPayload('pix_gerado')
    ;(pixBoletoUrl.pagamento as Record<string, unknown>).boleto_url =
      'https://exemplo.com/boleto/1001'
    assert.equal(parseApiEventBody(pixBoletoUrl, FIXED_NOW).ok, false)

    const cartaoBoleto = minimalValidPayload('cartao_recusado')
    ;(cartaoBoleto.pagamento as Record<string, unknown>).forma = 'boleto'
    assert.equal(parseApiEventBody(cartaoBoleto, FIXED_NOW).ok, false)

    const boletoSemPag = minimalValidPayload('boleto_gerado')
    delete boletoSemPag.pagamento
    assert.equal(parseApiEventBody(boletoSemPag, FIXED_NOW).ok, false)
  })

  test('API-P11: geração de chave, hash determinístico, comparação constante e parseBearerToken', () => {
    const first = generateApiEventToken()
    const second = generateApiEventToken()

    assert.notEqual(first.token, second.token)
    assert.equal(first.token.length, 49)
    assert.ok(first.token.startsWith(API_EVENT_TOKEN_PREFIX))
    assert.match(first.hash, /^[0-9a-f]{64}$/)
    assert.equal(hashApiEventToken(first.token), first.hash)
    assert.equal(hashApiEventToken(first.token), hashApiEventToken(first.token))
    assert.equal(first.prefix.length, 12)
    assert.equal(first.token.startsWith(first.prefix), true)

    assert.equal(hashesEqualConstantTime(first.hash, first.hash), true)
    assert.equal(hashesEqualConstantTime(first.hash, second.hash), false)
    assert.equal(hashesEqualConstantTime(first.hash, 'curto'), false)

    assert.equal(parseBearerToken(`Bearer ${first.token}`), first.token)
    assert.equal(parseBearerToken(`bearer ${first.token}`), first.token)

    const invalidHeaders: Array<string | null> = [
      null,
      '',
      'Bearer',
      'Basic x',
      'Bearer a b',
      `Bearer ${'a'.repeat(101)}`,
      `Bearer ${first.token} `,
      `Bearer ${first.token}!`,
      `token=${first.token}`,
    ]
    for (const header of invalidHeaders) {
      assert.equal(parseBearerToken(header), null, `header inválido aceito: ${String(header)}`)
    }
  })

  test('API-P12: mapas de stopSignalFor, triggerFor, prioridade e paymentType', () => {
    assert.equal(stopSignalFor('compra_aprovada'), 'pagamento')
    assert.equal(stopSignalFor('reembolso'), 'reembolso')
    for (const ev of [
      'boleto_gerado',
      'pix_gerado',
      'carrinho_abandonado',
      'cartao_recusado',
      'compra_cancelada',
    ] as const) {
      assert.equal(stopSignalFor(ev), null)
    }

    assert.equal(triggerFor('reembolso'), null)
    for (const trigger of AUTOMATION_TRIGGERS) {
      assert.equal(triggerFor(trigger), trigger)
    }

    assert.deepEqual(PRIORITY_BY_EVENT_TYPE, {
      cartao_recusado: 3,
      boleto: 2,
      pix: 2,
      carrinho_abandonado: 1,
      compra_cancelada: 0,
      compra_aprovada: 0,
      disputa: 0,
    })

    assert.deepEqual(PAYMENT_TYPE_BY_FORMA, {
      boleto: 'boleto',
      pix: 'pix',
      cartao_credito: 'credit_card',
      cartao_debito: 'debit_card',
      outro: 'outro',
    })
  })

  test('API-P13: buildLeadValues preserva centavos, normaliza telefone, mapeia datas, consentimento e nulos', () => {
    const boletoParsed = parseApiEventBody(minimalValidPayload('boleto_gerado'), FIXED_NOW)
    if (!boletoParsed.ok) assert.fail('boleto_gerado mínimo deve passar')
    const boletoLead = buildLeadValues(boletoParsed.data, { companyId: 5329, now: FIXED_NOW })

    assert.equal(boletoLead.platform, API_EVENT_PLATFORM)
    assert.equal(boletoLead.eventType, 'boleto')
    assert.equal(boletoLead.productValue, 49700)
    assert.equal(boletoLead.phone, '5511999990001')
    assert.equal(boletoLead.orderDate.toISOString(), '2026-12-07T13:00:00.000Z')
    assert.equal(boletoLead.approvedDate, null)
    assert.equal(boletoLead.whatsappConsentStatus, 'opted_in')
    assert.equal(boletoLead.status, 'pending')
    assert.equal(boletoLead.email, null)
    assert.equal(boletoLead.cpfCnpj, null)
    assert.equal(boletoLead.city, null)
    assert.equal(boletoLead.state, null)
    assert.equal(boletoLead.checkoutUrl, null)
    assert.equal(JSON.stringify(boletoLead.rawPayload).includes(API_EVENT_TOKEN_PREFIX), false)

    const approvedPayload = minimalValidPayload('compra_aprovada')
    ;(approvedPayload.cliente as Record<string, unknown>).consentimento_whatsapp = false
    const approvedParsed = parseApiEventBody(approvedPayload, FIXED_NOW)
    if (!approvedParsed.ok) assert.fail('compra_aprovada mínima deve passar')
    const approvedLead = buildLeadValues(approvedParsed.data as ApiEventInput, {
      companyId: 5329,
      now: FIXED_NOW,
    })
    assert.equal(approvedLead.status, 'completed')
    assert.equal(approvedLead.whatsappConsentStatus, 'unknown')
    assert.equal(approvedLead.approvedDate?.toISOString(), '2026-12-07T13:00:00.000Z')

    const refundParsed = parseApiEventBody(minimalValidPayload('reembolso'), FIXED_NOW)
    if (!refundParsed.ok) assert.fail('reembolso mínimo deve passar')
    const refundLead = buildLeadValues(refundParsed.data, { companyId: 5329, now: FIXED_NOW })
    assert.equal(refundLead.eventType, 'disputa')
    assert.equal(refundLead.name, null)
    assert.equal(refundLead.productName, null)
    assert.equal(refundLead.productValue, null)
  })

  test('API-P14: ENGINE_PLATFORMS inclui api_propria e validateActivation libera api_propria e avisa em null', () => {
    assert.equal((ENGINE_PLATFORMS as readonly string[]).includes('api_propria'), true)
    assert.equal((ENGINE_PLATFORMS as readonly string[]).includes('hotmart'), true)

    const apiProblems = validateActivation(
      makeActivationInput({
        flow: makeBaseFlow({
          gatilho: { plataforma: 'api_propria', evento: 'boleto_gerado', produtoIds: [] },
        }),
      }),
    )
    assert.equal(
      apiProblems.some(p => p.codigo === 'PLATAFORMA_SEM_MOTOR'),
      false,
    )
    assert.equal(
      apiProblems.some(p => p.codigo === 'GATILHO_INDISPONIVEL_NA_PLATAFORMA'),
      false,
    )

    const apiCancelProblems = validateActivation(
      makeActivationInput({
        flow: makeBaseFlow({
          gatilho: { plataforma: 'api_propria', evento: 'compra_cancelada', produtoIds: [] },
        }),
      }),
    )
    assert.equal(
      apiCancelProblems.some(p => p.codigo === 'GATILHO_INDISPONIVEL_NA_PLATAFORMA'),
      false,
    )

    const unknownPlatformProblems = validateActivation(
      makeActivationInput({
        flow: makeBaseFlow({
          gatilho: {
            plataforma: 'eduzz' as unknown as AutomationPlatform,
            evento: 'boleto_gerado',
            produtoIds: [],
          },
        }),
      }),
    )
    assert.equal(
      unknownPlatformProblems.some(p => p.codigo === 'PLATAFORMA_SEM_MOTOR' && p.gravidade === 'erro'),
      true,
    )

    const nullPlatformProblems = validateActivation(
      makeActivationInput({
        flow: makeBaseFlow({
          gatilho: { plataforma: null, evento: 'boleto_gerado', produtoIds: [] },
        }),
      }),
    )
    const warn = nullPlatformProblems.find(p => p.codigo === 'PLATAFORMA_SEM_MOTOR')
    assert.ok(warn)
    assert.equal(warn.gravidade, 'aviso')
    assert.ok(warn.mensagem.includes('API própria'))
  })

  test('API-P15: catálogo, PLATFORM_TRIGGER_SUPPORT, PLATFORM_VARIABLE_WARNINGS e CHECKOUT_PLATFORMS incluem api_propria', () => {
    assert.equal(AUTOMATION_PLATFORMS.length, 5)
    assert.equal(AUTOMATION_PLATFORMS[AUTOMATION_PLATFORMS.length - 1], 'api_propria')
    assert.ok(
      AUTOMATION_PLATFORMS_CATALOG.some(
        item => item.valor === 'api_propria' && item.rotulo === 'API própria',
      ),
    )
    assert.equal(getPlatformLabel('api_propria'), 'API própria')

    for (const item of AUTOMATION_TRIGGERS_CATALOG) {
      assert.equal(
        item.plataformas.includes('api_propria'),
        true,
        `gatilho ${item.valor} deve listar api_propria`,
      )
      assert.equal(
        isTriggerAvailableOnPlatform(item.valor, 'api_propria'),
        true,
        `isTriggerAvailableOnPlatform(${item.valor}, api_propria) deve ser true`,
      )
    }

    assert.deepEqual([...PLATFORM_TRIGGER_SUPPORT.api_propria], [...AUTOMATION_TRIGGERS])
    assert.equal(PLATFORM_EVENT_TIME_SOURCE.api_propria, 'payload')
    assert.equal('api_propria' in PLATFORM_VARIABLE_WARNINGS, true)
    assert.equal((CHECKOUT_PLATFORMS as readonly string[]).includes('api_propria'), true)
  })

  test('API-P16: módulos puros sem db/next/server-only/fetch/Date.now/process.env e arquivos novos sem travessão', () => {
    const pureFiles = [
      'src/lib/automations/api-events/constants.ts',
      'src/lib/automations/api-events/fields.ts',
      'src/lib/automations/api-events/contract.ts',
      'src/lib/automations/api-events/token.ts',
      'src/lib/automations/api-events/map-lead.ts',
    ]

    for (const relPath of pureFiles) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      assert.equal(source.includes('@/lib/db'), false, `${relPath} não pode importar db`)
      assert.equal(source.includes('next/'), false, `${relPath} não pode importar next/*`)
      assert.equal(source.includes('server-only'), false, `${relPath} não pode importar server-only`)
      assert.equal(/\bfetch\s*\(/.test(source), false, `${relPath} não pode usar fetch`)
      assert.equal(source.includes('Date.now'), false, `${relPath} não pode usar Date.now`)
      assert.equal(source.includes('process.env'), false, `${relPath} não pode usar process.env`)
    }

    const allNewFiles = [
      'drizzle/0053_automation_event_tokens.sql',
      ...pureFiles,
      'src/lib/automations/api-events/repository.ts',
      'src/lib/automations/api-events/process-event.ts',
      'src/app/api/webhooks/eventos/[slug]/route.ts',
      'src/app/api/automacoes/api-eventos/route.ts',
    ]

    const flagSProp = 'dot' + 'All'
    const dynamicRegexCtor = 'new ' + 'RegExp('
    for (const relPath of allNewFiles) {
      const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      assert.equal(source.includes('\u2014'), false, `${relPath} contém U+2014`)
      assert.equal(source.includes('\u2013'), false, `${relPath} contém U+2013`)
      assert.equal(source.includes(flagSProp), false, `${relPath} contém ${flagSProp}`)
      assert.equal(source.includes(dynamicRegexCtor), false, `${relPath} contém ${dynamicRegexCtor}`)
    }
  })
})
