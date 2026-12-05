import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path, { delimiter, dirname } from 'node:path'
import { before, describe, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  AUTOMATION_BLOCK_CODES,
  type AutomationBlockCode,
  type AutomationStopReason,
} from '../src/lib/automations/constants'
import {
  buildFilterKey,
  decodeHistoryCursor,
  encodeHistoryCursor,
  FILTER_KEY_REGEX,
} from '../src/lib/automations/history-cursor'
import {
  describeJob,
  HISTORY_BLOCKED_CODES,
  HISTORY_CODE_LABELS,
  HISTORY_STOP_TIME_CODES,
  toBlockCode,
} from '../src/lib/automations/history-labels'
import { mapHistoryRow, type HistoryDbRow } from '../src/lib/automations/history-map'
import {
  computeSince,
  HISTORY_PERIODOS,
  HISTORY_SITUACOES,
  type HistoryGrupo,
} from '../src/lib/automations/history-types'
import { formatBlockError, parseBlockError } from '../src/lib/automations/policy'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// history-schemas.ts importa AutomationError de ./http, que importa AuthError/ForbiddenError de @/lib/auth (server-only).
// Mockamos apenas server-only e @/lib/auth para testar history-schemas.ts sem banco e sem Next.
const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(
  dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')),
)
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (
  specifier: string,
  options: { namedExports: Record<string, unknown> },
) => void

const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

class MockAuthError extends Error {
  readonly status = 401
  constructor(message = 'Não autenticado') {
    super(message)
    this.name = 'AuthError'
  }
}

class MockForbiddenError extends Error {
  readonly status = 403
  constructor(message = 'Acesso negado') {
    super(message)
    this.name = 'ForbiddenError'
  }
}

mockModule('@/lib/auth', {
  namedExports: {
    AuthError: MockAuthError,
    ForbiddenError: MockForbiddenError,
  },
})

let historySchemas: typeof import('../src/lib/automations/history-schemas')
let httpModule: typeof import('../src/lib/automations/http')

before(async () => {
  historySchemas = await import('../src/lib/automations/history-schemas')
  httpModule = await import('../src/lib/automations/http')
})

const EXPECTED_BLOCKED_CODES: readonly AutomationBlockCode[] = [
  'opt_out',
  'opt_out_revisao',
  'fora_da_janela',
  'janela_24h_meta',
  'provedor_sem_modelo',
  'provedor_desconhecido',
  'modelo_nao_aprovado',
  'variavel_sem_valor',
  'texto_vazio',
  'snapshot_invalido',
  'lead_inexistente',
  'inscricao_inexistente',
  'empresa_divergente',
  'motor_desligado',
]

const EXPECTED_CANCEL_LABELS: Record<
  AutomationBlockCode,
  { grupo: 'cancelada' | 'bloqueada'; situacao: string; motivo: string }
> = {
  pagou: {
    grupo: 'cancelada',
    situacao: 'Cancelada porque pagou',
    motivo: 'A pessoa pagou, então as mensagens que ainda faltavam foram canceladas.',
  },
  reembolso: {
    grupo: 'cancelada',
    situacao: 'Cancelada: reembolso ou disputa',
    motivo: 'Houve reembolso ou disputa desta compra, então as mensagens que faltavam foram canceladas.',
  },
  respondeu: {
    grupo: 'cancelada',
    situacao: 'Cancelada: a pessoa respondeu',
    motivo: 'A pessoa respondeu e esta automação está configurada para parar quando isso acontece.',
  },
  substituida: {
    grupo: 'cancelada',
    situacao: 'Cancelada: um evento mais novo substituiu este',
    motivo: 'Chegou um evento mais novo do mesmo contato e produto, e as mensagens do anterior foram canceladas.',
  },
  regra_inativa: {
    grupo: 'cancelada',
    situacao: 'Cancelada: a automação foi pausada ou arquivada',
    motivo: 'A automação deixou de estar ativa antes do envio.',
  },
  inscricao_encerrada: {
    grupo: 'cancelada',
    situacao: 'Cancelada: o contato já tinha saído da automação',
    motivo: 'A inscrição deste contato já estava encerrada na hora do envio.',
  },
  aguardando_passo_anterior: {
    grupo: 'cancelada',
    situacao: 'Cancelada',
    motivo: 'Esta mensagem foi cancelada pelo sistema.',
  },
  limite_24h: {
    grupo: 'cancelada',
    situacao: 'Cancelada',
    motivo: 'Esta mensagem foi cancelada pelo sistema.',
  },
  limite_por_execucao: {
    grupo: 'cancelada',
    situacao: 'Cancelada',
    motivo: 'Esta mensagem foi cancelada pelo sistema.',
  },
  verificacao_falhou: {
    grupo: 'cancelada',
    situacao: 'Cancelada: não deu para conferir se a pessoa comprou',
    motivo: 'A conferência de compra falhou e, por segurança, a mensagem não foi enviada.',
  },
  opt_out: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: pediu para não receber mensagens',
    motivo: 'A pessoa pediu para não receber mensagens. Nenhuma automação envia para este contato.',
  },
  opt_out_revisao: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: possível pedido para parar, em revisão',
    motivo: 'A mensagem da pessoa parece um pedido para parar e está em revisão. Nada é enviado até a revisão.',
  },
  fora_da_janela: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: horário de envio sem faixa válida',
    motivo: 'A janela de envio desta automação não tem nenhum dia ou horário livre, então a mensagem foi cancelada.',
  },
  janela_24h_meta: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: texto livre fora da janela de 24 horas',
    motivo: 'A Meta só permite texto livre até 24 horas depois da última mensagem da pessoa. Use um modelo aprovado.',
  },
  provedor_sem_modelo: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: modelo da Meta no WhatsApp não oficial',
    motivo: 'Modelos aprovados da Meta não funcionam neste tipo de conexão. Use uma mensagem de texto.',
  },
  provedor_desconhecido: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: conexão de WhatsApp desconhecida',
    motivo: 'Não foi possível identificar o tipo de conexão de WhatsApp da empresa.',
  },
  modelo_nao_aprovado: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: modelo não aprovado na Meta',
    motivo: 'O modelo desta mensagem não estava aprovado na Meta na hora do envio.',
  },
  variavel_sem_valor: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: faltou um dado da compra',
    motivo: 'A mensagem usa uma informação que esta compra não trouxe (por exemplo, o link do boleto), então não foi enviada com o campo em branco.',
  },
  texto_vazio: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: mensagem vazia ou grande demais',
    motivo: 'Depois de preenchida, a mensagem ficou vazia ou passou do limite de 4096 caracteres.',
  },
  snapshot_invalido: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: etapa com dados incompletos',
    motivo: 'A cópia desta etapa guardada no agendamento está incompleta. Fale com o suporte.',
  },
  lead_inexistente: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: contato não encontrado',
    motivo: 'O contato desta mensagem não foi encontrado nesta empresa.',
  },
  inscricao_inexistente: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: inscrição não encontrada',
    motivo: 'O vínculo entre o envio e a automação não foi encontrado. Fale com o suporte.',
  },
  empresa_divergente: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: dados inconsistentes',
    motivo: 'O envio apontava para dados de outra empresa e foi barrado por segurança. Fale com o suporte.',
  },
  motor_desligado: {
    grupo: 'bloqueada',
    situacao: 'Bloqueada: o motor de automações estava desligado',
    motivo: 'O motor de automações estava desligado para esta empresa na hora do envio.',
  },
}

function makeBaseRow(overrides: Partial<HistoryDbRow> = {}): HistoryDbRow {
  return {
    job_id: 101,
    created_key: '2026-12-07T13:00:00.123456',
    grupo: 'agendada',
    status: 'pending',
    delivery_status: null,
    error_code: null,
    has_error: false,
    scheduled_for_utc: '2026-12-07T13:30:00.000Z',
    sent_at_utc: null,
    step_position: 1,
    message_type: 'template',
    template_name: 'boleto_lembrete_1',
    enrollment_id: 55,
    stop_reason: null,
    stopped_at_utc: null,
    event_at_utc: '2026-12-07T13:00:00.000Z',
    phone_digits: '5511999990001',
    lead_name: 'Maria Silva',
    product_name: 'Curso Completo',
    ...overrides,
  }
}

describe('HLB: tabela de rótulos e describeJob', () => {
  test('HLB-1 cobertura total de AUTOMATION_BLOCK_CODES e derivação de HISTORY_BLOCKED_CODES', () => {
    assert.equal(AUTOMATION_BLOCK_CODES.length, 24)
    const blockSet = new Set<string>(AUTOMATION_BLOCK_CODES)

    for (const code of AUTOMATION_BLOCK_CODES) {
      const entry = HISTORY_CODE_LABELS[code]
      assert.ok(entry, `Faltou entrada em HISTORY_CODE_LABELS para ${code}`)
      assert.ok(entry.cancelada.situacao.trim().length > 0, `Situação vazia para ${code}`)
      assert.ok(entry.cancelada.motivo.trim().length > 0, `Motivo vazio para ${code}`)
    }

    const derivedFromLabels = AUTOMATION_BLOCK_CODES.filter(
      code => HISTORY_CODE_LABELS[code].cancelada.grupo === 'bloqueada',
    )
    assert.deepEqual([...HISTORY_BLOCKED_CODES].sort(), [...derivedFromLabels].sort())
    assert.deepEqual([...HISTORY_BLOCKED_CODES].sort(), [...EXPECTED_BLOCKED_CODES].sort())
    assert.equal(HISTORY_BLOCKED_CODES.length, 14)

    for (const code of HISTORY_BLOCKED_CODES) {
      assert.ok(blockSet.has(code))
    }

    assert.equal(HISTORY_BLOCKED_CODES.includes('aguardando_passo_anterior'), false)
    assert.equal(HISTORY_BLOCKED_CODES.includes('limite_24h'), false)
    assert.equal(HISTORY_BLOCKED_CODES.includes('limite_por_execucao'), false)
  })

  test('HLB-2 tabela completa de describeJob linha por linha', () => {
    // Grupo agendada
    assert.deepEqual(
      describeJob({
        grupo: 'agendada',
        status: 'pending',
        deliveryStatus: null,
        errorCode: null,
        hasError: false,
        stopReason: null,
      }),
      { situacao: 'Agendada', motivo: null, codigo: null },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'agendada',
        status: null,
        deliveryStatus: null,
        errorCode: null,
        hasError: false,
        stopReason: null,
      }),
      { situacao: 'Agendada', motivo: null, codigo: null },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'agendada',
        status: 'processing',
        deliveryStatus: null,
        errorCode: null,
        hasError: false,
        stopReason: null,
      }),
      { situacao: 'Enviando agora', motivo: null, codigo: null },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'agendada',
        status: 'foo',
        deliveryStatus: null,
        errorCode: null,
        hasError: false,
        stopReason: null,
      }),
      { situacao: 'Em andamento', motivo: null, codigo: null },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'agendada',
        status: 'pending',
        deliveryStatus: null,
        errorCode: 'aguardando_passo_anterior',
        hasError: true,
        stopReason: null,
      }),
      {
        situacao: 'Adiada: aguardando a mensagem anterior',
        motivo: 'Esta mensagem espera o passo anterior da automação terminar. Só depois ela segue.',
        codigo: 'aguardando_passo_anterior',
      },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'agendada',
        status: 'pending',
        deliveryStatus: null,
        errorCode: 'fora_da_janela',
        hasError: true,
        stopReason: null,
      }),
      {
        situacao: 'Adiada: fora do horário de envio',
        motivo: 'Fora do horário de envio. Sai na próxima abertura do horário.',
        codigo: 'fora_da_janela',
      },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'agendada',
        status: 'pending',
        deliveryStatus: null,
        errorCode: 'limite_24h',
        hasError: true,
        stopReason: null,
      }),
      {
        situacao: 'Adiada: limite de mensagens por contato',
        motivo: 'O contato já recebeu o máximo de mensagens em 24 horas. Sai quando abrir espaço.',
        codigo: 'limite_24h',
      },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'agendada',
        status: 'pending',
        deliveryStatus: null,
        errorCode: null,
        hasError: true,
        stopReason: null,
      }),
      {
        situacao: 'Adiada: aguardando nova tentativa',
        motivo: 'O envio foi adiado e será tentado de novo.',
        codigo: null,
      },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'agendada',
        status: 'pending',
        deliveryStatus: null,
        errorCode: 'pagou',
        hasError: true,
        stopReason: null,
      }),
      {
        situacao: 'Adiada: aguardando nova tentativa',
        motivo: 'O envio foi adiado e será tentado de novo.',
        codigo: 'pagou',
      },
    )

    // Grupo enviada
    for (const deliveryStatus of [null, 'sent', 'accepted_unconfirmed', 'outro_valor']) {
      assert.deepEqual(
        describeJob({
          grupo: 'enviada',
          status: 'sent',
          deliveryStatus,
          errorCode: null,
          hasError: false,
          stopReason: null,
        }),
        { situacao: 'Enviada', motivo: null, codigo: null },
      )
    }
    assert.deepEqual(
      describeJob({
        grupo: 'enviada',
        status: 'sent',
        deliveryStatus: 'delivered',
        errorCode: null,
        hasError: false,
        stopReason: null,
      }),
      { situacao: 'Enviada, entregue', motivo: null, codigo: null },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'enviada',
        status: 'sent',
        deliveryStatus: 'read',
        errorCode: null,
        hasError: false,
        stopReason: null,
      }),
      { situacao: 'Enviada, lida', motivo: null, codigo: null },
    )
    assert.deepEqual(
      describeJob({
        grupo: 'enviada',
        status: 'sent_unconfirmed',
        deliveryStatus: 'accepted_unconfirmed',
        errorCode: null,
        hasError: true,
        stopReason: null,
      }),
      {
        situacao: 'Enviada, sem confirmação',
        motivo: 'O WhatsApp aceitou o envio, mas a confirmação final não chegou.',
        codigo: null,
      },
    )

    // Grupo falha
    assert.deepEqual(
      describeJob({
        grupo: 'falha',
        status: 'failed',
        deliveryStatus: null,
        errorCode: null,
        hasError: true,
        stopReason: null,
      }),
      {
        situacao: 'Falhou',
        motivo: 'O envio não foi concluído e não será tentado de novo.',
        codigo: null,
      },
    )
    for (const sentStatus of ['sent', 'sent_unconfirmed']) {
      assert.deepEqual(
        describeJob({
          grupo: 'falha',
          status: sentStatus,
          deliveryStatus: 'failed',
          errorCode: null,
          hasError: false,
          stopReason: null,
        }),
        {
          situacao: 'Não entregue',
          motivo: 'O WhatsApp aceitou o envio, mas informou que a entrega falhou.',
          codigo: null,
        },
      )
    }

    // Grupo cancelada e bloqueada para cada um dos 24 códigos
    for (const code of AUTOMATION_BLOCK_CODES) {
      const expected = EXPECTED_CANCEL_LABELS[code]
      const isBlocked = HISTORY_BLOCKED_CODES.includes(code)
      assert.equal(expected.grupo, isBlocked ? 'bloqueada' : 'cancelada')
      assert.deepEqual(
        describeJob({
          grupo: expected.grupo,
          status: 'cancelled',
          deliveryStatus: null,
          errorCode: code,
          hasError: true,
          stopReason: null,
        }),
        {
          situacao: expected.situacao,
          motivo: expected.motivo,
          codigo: code,
        },
      )
    }

    // Cancelada sem código ou com código desconhecido
    for (const errorCode of [null, 'foo']) {
      assert.deepEqual(
        describeJob({
          grupo: 'cancelada',
          status: 'cancelled',
          deliveryStatus: null,
          errorCode,
          hasError: errorCode !== null,
          stopReason: null,
        }),
        {
          situacao: 'Cancelada fora da automação',
          motivo: 'Esta mensagem foi cancelada por outro fluxo do SAC, fora desta automação.',
          codigo: null,
        },
      )
    }
  })

  test('HLB-3 frases literais do pedido para pagou, opt_out e fora_da_janela', () => {
    const pagou = describeJob({
      grupo: 'cancelada',
      status: 'cancelled',
      deliveryStatus: null,
      errorCode: 'pagou',
      hasError: true,
      stopReason: 'pagou',
    })
    assert.equal(pagou.situacao, 'Cancelada porque pagou')

    const optOut = describeJob({
      grupo: 'bloqueada',
      status: 'cancelled',
      deliveryStatus: null,
      errorCode: 'opt_out',
      hasError: true,
      stopReason: 'opt_out',
    })
    assert.equal(optOut.situacao, 'Bloqueada: pediu para não receber mensagens')

    const foraCancelada = describeJob({
      grupo: 'bloqueada',
      status: 'cancelled',
      deliveryStatus: null,
      errorCode: 'fora_da_janela',
      hasError: true,
      stopReason: null,
    })
    assert.ok(foraCancelada.situacao.startsWith('Bloqueada'))

    const foraAdiada = describeJob({
      grupo: 'agendada',
      status: 'pending',
      deliveryStatus: null,
      errorCode: 'fora_da_janela',
      hasError: true,
      stopReason: null,
    })
    assert.equal(foraAdiada.situacao, 'Adiada: fora do horário de envio')
  })

  test('HLB-4 textos nunca contêm termos técnicos, travessão, colchetes ou telefone e não ecoam erro bruto', () => {
    const forbiddenPattern = /[\[\]{}_]|snapshot|payload|\bjob\b|enrollment|\u2014|\u2013/i
    const phonePattern = /\d{10,}/
    const texts: string[] = []

    for (const code of AUTOMATION_BLOCK_CODES) {
      const entry = HISTORY_CODE_LABELS[code]
      texts.push(entry.cancelada.situacao, entry.cancelada.motivo)
      if (entry.adiada) {
        texts.push(entry.adiada.situacao, entry.adiada.motivo)
      }
    }

    const extraCases: Array<{
      grupo: HistoryGrupo
      status: string | null
      deliveryStatus: string | null
      errorCode: string | null
      hasError: boolean
      stopReason: string | null
    }> = [
      { grupo: 'agendada', status: 'pending', deliveryStatus: null, errorCode: null, hasError: false, stopReason: null },
      { grupo: 'agendada', status: 'pending', deliveryStatus: null, errorCode: null, hasError: true, stopReason: null },
      { grupo: 'agendada', status: 'processing', deliveryStatus: null, errorCode: null, hasError: false, stopReason: null },
      { grupo: 'agendada', status: 'desconhecido', deliveryStatus: null, errorCode: null, hasError: false, stopReason: null },
      { grupo: 'enviada', status: 'sent', deliveryStatus: null, errorCode: null, hasError: false, stopReason: null },
      { grupo: 'enviada', status: 'sent', deliveryStatus: 'delivered', errorCode: null, hasError: false, stopReason: null },
      { grupo: 'enviada', status: 'sent', deliveryStatus: 'read', errorCode: null, hasError: false, stopReason: null },
      { grupo: 'enviada', status: 'sent_unconfirmed', deliveryStatus: null, errorCode: null, hasError: true, stopReason: null },
      { grupo: 'falha', status: 'failed', deliveryStatus: null, errorCode: null, hasError: true, stopReason: null },
      { grupo: 'falha', status: 'sent', deliveryStatus: 'failed', errorCode: null, hasError: true, stopReason: null },
      { grupo: 'cancelada', status: 'cancelled', deliveryStatus: null, errorCode: null, hasError: false, stopReason: null },
      { grupo: 'cancelada', status: 'cancelled', deliveryStatus: null, errorCode: 'inscricao_encerrada', hasError: true, stopReason: 'pagou' },
    ]

    for (const item of extraCases) {
      const described = describeJob(item)
      texts.push(described.situacao)
      if (described.motivo) texts.push(described.motivo)
    }

    for (const text of texts) {
      assert.doesNotMatch(text, forbiddenPattern, `Texto proibido encontrado: ${text}`)
      assert.doesNotMatch(text, phonePattern, `Telefone encontrado no rótulo: ${text}`)
    }

    // Passar um campo extra "error" em runtime não altera a saída de describeJob.
    const withInjectedError = describeJob({
      grupo: 'falha',
      status: 'failed',
      deliveryStatus: null,
      errorCode: null,
      hasError: true,
      stopReason: null,
      ...({ error: 'Meta erro secreto 5511999990001 token=xyz' } as Record<string, unknown>),
    })
    assert.equal(withInjectedError.situacao, 'Falhou')
    assert.equal(withInjectedError.motivo, 'O envio não foi concluído e não será tentado de novo.')
    assert.equal(withInjectedError.motivo?.includes('5511999990001'), false)
    assert.equal(withInjectedError.motivo?.includes('token=xyz'), false)
  })

  test('HLB-5 inscricao_encerrada acrescenta sufixo exato para os 9 stopReason conhecidos e omite nos demais', () => {
    const expectedSuffixByReason: Record<AutomationStopReason, string> = {
      pagou: 'pagou',
      reembolso: 'reembolso ou disputa',
      opt_out: 'pediu para não receber mensagens',
      opt_out_revisao: 'possível pedido para parar',
      respondeu: 'a pessoa respondeu',
      substituida: 'evento mais novo',
      regra_inativa: 'automação pausada ou arquivada',
      cancelado_fora_do_motor: 'cancelado fora da automação',
      descartada_pela_pausa: 'o que estava atrasado foi descartado ao reativar tudo',
    }

    const baseMotivo = 'A inscrição deste contato já estava encerrada na hora do envio.'
    for (const [reason, label] of Object.entries(expectedSuffixByReason)) {
      const described = describeJob({
        grupo: 'cancelada',
        status: 'cancelled',
        deliveryStatus: null,
        errorCode: 'inscricao_encerrada',
        hasError: true,
        stopReason: reason,
      })
      assert.equal(described.motivo, `${baseMotivo} Motivo do encerramento: ${label}.`)
    }

    for (const unknownReason of [null, '', 'desconhecido', 'toString']) {
      const described = describeJob({
        grupo: 'cancelada',
        status: 'cancelled',
        deliveryStatus: null,
        errorCode: 'inscricao_encerrada',
        hasError: true,
        stopReason: unknownReason,
      })
      assert.equal(described.motivo, baseMotivo)
    }
  })

  test('HLB-6 fora_da_janela não cita horário fixo e aguardando_passo_anterior não cita intervalo mínimo', () => {
    const fora = HISTORY_CODE_LABELS.fora_da_janela.cancelada.motivo
    assert.equal(fora.includes('08:00'), false)
    assert.equal(fora.includes('21:00'), false)
    assert.doesNotMatch(fora, /\d{2}:\d{2}/)

    const aguardando = HISTORY_CODE_LABELS.aguardando_passo_anterior.adiada?.motivo ?? ''
    assert.equal(aguardando.includes('minutos'), false)
    assert.equal(aguardando.includes('intervalo mínimo'), false)

    const source = fs.readFileSync(
      path.join(REPO_ROOT, 'src/lib/automations/history-labels.ts'),
      'utf8',
    )
    assert.equal(source.includes('08:00'), false)
    assert.equal(source.includes('21:00'), false)
    assert.equal(source.includes('SEND_FLOOR'), false)
  })

  test('HLB-7 toBlockCode aceita exatamente os 24 códigos sem trim nem caixa alta', () => {
    for (const code of AUTOMATION_BLOCK_CODES) {
      assert.equal(toBlockCode(code), code)
    }
    for (const invalid of ['foo', '', null, undefined, 'PAGOU', 'pagou ', ' pagou', 'opt_out\n']) {
      assert.equal(toBlockCode(invalid), null)
    }
  })

  test('HLB-8 contrato com formatBlockError e parseBlockError da fatia 4 para os 24 códigos', () => {
    for (const code of AUTOMATION_BLOCK_CODES) {
      const formatted = formatBlockError(code, 'detalhe interno')
      assert.ok(formatted.startsWith(`[${code}] `))
      const parsed = parseBlockError(formatted)
      assert.ok(parsed)
      assert.equal(parsed.code, code)
      // Simula a extração SQL de buildErrorCodeSql: left='[', position(']')>2, split_part(substr(2), ']', 1)
      const closeIdx = formatted.indexOf(']')
      assert.ok(formatted.startsWith('[') && closeIdx > 1)
      const sqlExtracted = formatted.slice(1, closeIdx)
      assert.equal(toBlockCode(sqlExtracted), code)
    }
  })
})

describe('HCR: codificação e validação do cursor', () => {
  test('HCR-1 encode/decode ida e volta preservando 6 casas de microssegundos', () => {
    const payload = {
      c: '2026-12-07T13:00:00.123456',
      i: 42,
      f: buildFilterKey(7, 'todas', '7d'),
      r: '2026-12-07T13:05:00.000Z',
    }
    const token = encodeHistoryCursor(payload)
    assert.match(token, /^[A-Za-z0-9_-]{1,512}$/)
    assert.deepEqual(decodeHistoryCursor(token), payload)
  })

  test('HCR-2 decode devolve null e nunca lança para entradas inválidas ou adulteradas', () => {
    const base = {
      c: '2026-12-07T13:00:00.123456',
      i: 42,
      f: '7|todas|7d',
      r: '2026-12-07T13:05:00.000Z',
    }
    const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')

    const badCursors: string[] = [
      '',
      'abc',
      Buffer.from('{invalido', 'utf8').toString('base64url'),
      b64({ ...base, extra: 1 }),
      b64({ ...base, c: '2026-12-07T13:00:00.123' }),
      b64({ ...base, c: '2026-12-07T13:00:00.123456Z' }),
      b64({ ...base, c: '2026-02-30T13:00:00.123456' }),
      b64({ ...base, i: 0 }),
      b64({ ...base, i: -1 }),
      b64({ ...base, i: 1.5 }),
      b64({ ...base, i: '7' }),
      b64({ ...base, f: '7|TODAS|7d' }),
      b64({ ...base, f: 'abc|todas|7d' }),
      b64({ ...base, f: '7|todas' }),
      b64({ ...base, r: 'nao-e-iso' }),
      b64({ ...base, r: '2026-12-07 13:05:00' }),
      'a'.repeat(513),
      'abc+def=',
      'abc/def',
    ]

    for (const raw of badCursors) {
      assert.equal(decodeHistoryCursor(raw), null, `Esperado null para cursor inválido: ${raw.slice(0, 40)}`)
    }
  })

  test('HCR-3 buildFilterKey gera chave válida para todas as combinações de situação e período', () => {
    assert.equal(buildFilterKey(7, 'todas', '7d'), '7|todas|7d')
    for (const situacao of HISTORY_SITUACOES) {
      for (const periodo of HISTORY_PERIODOS) {
        const key = buildFilterKey(12345, situacao, periodo)
        assert.match(key, FILTER_KEY_REGEX)
      }
    }
  })
})

describe('HSC: validação das query strings', () => {
  test('HSC-1 HistoryQuerySchema aplica padrões quando query é vazia', () => {
    const parsed = historySchemas.HistoryQuerySchema.parse({})
    assert.deepEqual(parsed, { situacao: 'todas', periodo: '7d', limite: 25 })
  })

  test('HSC-2 limite valida faixa 1..50 e recusa zero, acima do máximo, decimal, texto e vazio', () => {
    assert.equal(historySchemas.HistoryQuerySchema.parse({ limite: '1' }).limite, 1)
    assert.equal(historySchemas.HistoryQuerySchema.parse({ limite: '50' }).limite, 50)

    for (const bad of ['0', '51', '1.5', 'abc', '', '   ', '-5']) {
      assert.throws(() => historySchemas.HistoryQuerySchema.parse({ limite: bad }))
    }
  })

  test('HSC-3 situacao, periodo e modo strict recusam valores inválidos ou chaves desconhecidas', () => {
    assert.throws(() => historySchemas.HistoryQuerySchema.parse({ situacao: 'foo' }))
    assert.throws(() => historySchemas.HistoryQuerySchema.parse({ periodo: '2d' }))
    assert.throws(() => historySchemas.HistoryQuerySchema.parse({ periodo: 'TUDO' }))
    assert.throws(() => historySchemas.HistoryQuerySchema.parse({ extra: '1' }))
  })

  test('HSC-4 CountersQuerySchema aceita 1d, 7d, 30d, 90d, padrão 7d e recusa tudo e chave extra', () => {
    assert.deepEqual(historySchemas.CountersQuerySchema.parse({}), { periodo: '7d' })
    for (const periodo of ['1d', '7d', '30d', '90d'] as const) {
      assert.deepEqual(historySchemas.CountersQuerySchema.parse({ periodo }), { periodo })
    }
    assert.throws(() => historySchemas.CountersQuerySchema.parse({ periodo: 'tudo' }))
    assert.throws(() => historySchemas.CountersQuerySchema.parse({ periodo: '7d', outro: 'x' }))
  })

  test('HSC-5 searchParamsToObject lança AutomationError 400 em chave repetida e ignora ordem', () => {
    const first = historySchemas.searchParamsToObject(new URLSearchParams('periodo=30d&limite=10'))
    const second = historySchemas.searchParamsToObject(new URLSearchParams('limite=10&periodo=30d'))
    assert.deepEqual(first, { periodo: '30d', limite: '10' })
    assert.deepEqual(first, second)

    assert.throws(
      () =>
        historySchemas.searchParamsToObject(
          new URLSearchParams('situacao=todas&situacao=enviada'),
        ),
      (err: unknown) =>
        err instanceof httpModule.AutomationError &&
        err.status === 400 &&
        err.codigo === 'PARAMETRO_REPETIDO',
    )
  })
})

describe('HMAP: mapeador campo a campo e máscaras', () => {
  test('HMAP-1 conjunto exato de chaves do item, de mensagem e de contato', () => {
    const item = mapHistoryRow(makeBaseRow())
    assert.deepEqual(Object.keys(item).sort(), [
      'agendadaPara',
      'canceladaEm',
      'codigo',
      'contato',
      'enviadaEm',
      'eventoEm',
      'grupo',
      'id',
      'inscricaoId',
      'mensagem',
      'motivo',
      'produto',
      'situacao',
    ])
    assert.deepEqual(Object.keys(item.mensagem).sort(), ['modelo', 'ordem', 'tipo'])
    assert.deepEqual(Object.keys(item.contato).sort(), ['nome', 'telefone'])
  })

  test('HMAP-2 máscaras de nome e telefone e ausência de PII bruto no JSON', () => {
    const item = mapHistoryRow(
      makeBaseRow({
        lead_name: 'Maria Silva',
        phone_digits: '5511999990001',
      }),
    )
    assert.equal(item.contato.nome, 'Maria S.')
    assert.equal(item.contato.telefone, '(11) 9****-0001')

    const serialized = JSON.stringify(item)
    assert.equal(serialized.includes('5511999990001'), false)
    assert.equal(serialized.includes('11999990001'), false)
    assert.equal(serialized.includes('999990001'), false)
    assert.equal(serialized.includes('Silva'), false)

    const emailAsName = mapHistoryRow(
      makeBaseRow({
        lead_name: 'maria.silva@exemplo.com',
        phone_digits: null,
      }),
    )
    assert.equal(emailAsName.contato.nome, 'M.')
    assert.equal(emailAsName.contato.telefone, null)
  })

  test('HMAP-3 higienização e limite de 80 caracteres para produto e modelo', () => {
    const longProduct = `\u0000\n\tCurso ${'X'.repeat(200)}\r\u001f`
    const longTemplate = `modelo_${'a'.repeat(200)}`
    const item = mapHistoryRow(
      makeBaseRow({
        product_name: longProduct,
        message_type: 'template',
        template_name: longTemplate,
      }),
    )
    assert.ok(item.produto !== null)
    assert.ok(item.produto.length <= 80)
    assert.doesNotMatch(item.produto, /[\u0000-\u001f\u007f]/)
    assert.ok(item.mensagem.modelo !== null)
    assert.equal(item.mensagem.modelo.length, 80)

    const emptyProduct = mapHistoryRow(makeBaseRow({ product_name: '  \u0000\t\n  ' }))
    assert.equal(emptyProduct.produto, null)
  })

  test('HMAP-4 message_type mapeado para modelo, texto ou null, com modelo apenas em tipo modelo', () => {
    const asTemplate = mapHistoryRow(
      makeBaseRow({ message_type: 'template', template_name: 'boleto_lembrete_1' }),
    )
    assert.equal(asTemplate.mensagem.tipo, 'modelo')
    assert.equal(asTemplate.mensagem.modelo, 'boleto_lembrete_1')

    const asText = mapHistoryRow(
      makeBaseRow({ message_type: 'text', template_name: 'nao_deve_aparecer' }),
    )
    assert.equal(asText.mensagem.tipo, 'texto')
    assert.equal(asText.mensagem.modelo, null)

    const asUnknown = mapHistoryRow(
      makeBaseRow({ message_type: 'audio', template_name: 'nao_deve_aparecer' }),
    )
    assert.equal(asUnknown.mensagem.tipo, null)
    assert.equal(asUnknown.mensagem.modelo, null)
  })

  test('HMAP-5 canceladaEm exige grupo cancelada/bloqueada, código em HISTORY_STOP_TIME_CODES e stop_reason igual ao código', () => {
    const stoppedAt = '2026-12-07T14:00:00.000Z'

    // 1. cancelada + pagou + stop_reason igual -> preenche
    assert.equal(
      mapHistoryRow(
        makeBaseRow({
          grupo: 'cancelada',
          status: 'cancelled',
          error_code: 'pagou',
          has_error: true,
          stop_reason: 'pagou',
          stopped_at_utc: stoppedAt,
        }),
      ).canceladaEm,
      stoppedAt,
    )

    // 2. bloqueada + opt_out + stop_reason igual -> preenche
    assert.equal(
      mapHistoryRow(
        makeBaseRow({
          grupo: 'bloqueada',
          status: 'cancelled',
          error_code: 'opt_out',
          has_error: true,
          stop_reason: 'opt_out',
          stopped_at_utc: stoppedAt,
        }),
      ).canceladaEm,
      stoppedAt,
    )

    // 3. stop_reason divergente do error_code -> null
    assert.equal(
      mapHistoryRow(
        makeBaseRow({
          grupo: 'cancelada',
          status: 'cancelled',
          error_code: 'pagou',
          has_error: true,
          stop_reason: 'reembolso',
          stopped_at_utc: stoppedAt,
        }),
      ).canceladaEm,
      null,
    )

    // 4. código fora de HISTORY_STOP_TIME_CODES (inscricao_encerrada) -> null
    assert.equal(HISTORY_STOP_TIME_CODES.has('inscricao_encerrada'), false)
    assert.equal(
      mapHistoryRow(
        makeBaseRow({
          grupo: 'cancelada',
          status: 'cancelled',
          error_code: 'inscricao_encerrada',
          has_error: true,
          stop_reason: 'pagou',
          stopped_at_utc: stoppedAt,
        }),
      ).canceladaEm,
      null,
    )

    // 5. bloqueio técnico fora de HISTORY_STOP_TIME_CODES -> null
    assert.equal(
      mapHistoryRow(
        makeBaseRow({
          grupo: 'bloqueada',
          status: 'cancelled',
          error_code: 'variavel_sem_valor',
          has_error: true,
          stop_reason: 'variavel_sem_valor',
          stopped_at_utc: stoppedAt,
        }),
      ).canceladaEm,
      null,
    )

    // 6. grupo enviada (não cancelada/bloqueada) -> null
    assert.equal(
      mapHistoryRow(
        makeBaseRow({
          grupo: 'enviada',
          status: 'sent',
          sent_at_utc: '2026-12-07T13:31:00.000Z',
          error_code: 'pagou',
          has_error: false,
          stop_reason: 'pagou',
          stopped_at_utc: stoppedAt,
        }),
      ).canceladaEm,
      null,
    )
  })

  test('HMAP-6 step_position preserva posição no editor ou null quando ausente', () => {
    assert.equal(mapHistoryRow(makeBaseRow({ step_position: null })).mensagem.ordem, null)
    assert.equal(mapHistoryRow(makeBaseRow({ step_position: 3 })).mensagem.ordem, 3)
  })
})

describe('HISO: pureza estática dos módulos e cálculo de janela', () => {
  test('HISO-1 módulos puros sem db, fetch, Date.now, new Date(), process.env, server-only ou travessão', () => {
    const pureFiles = [
      'src/lib/automations/history-types.ts',
      'src/lib/automations/history-labels.ts',
      'src/lib/automations/history-cursor.ts',
      'src/lib/automations/history-schemas.ts',
      'src/lib/automations/history-map.ts',
    ]

    const forbiddenRuntime = /@\/lib\/db|fetch\(|Date\.now\(|new Date\(\)|process\.env|server-only/
    const forbiddenDash = /[\u2014\u2013]/

    for (const relPath of pureFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
      assert.doesNotMatch(content, forbiddenRuntime, `Dependência proibida em ${relPath}`)
      assert.doesNotMatch(content, forbiddenDash, `Travessão encontrado em ${relPath}`)
    }

    const typesContent = fs.readFileSync(
      path.join(REPO_ROOT, 'src/lib/automations/history-types.ts'),
      'utf8',
    )
    const importLines = typesContent
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('import '))

    assert.ok(importLines.length > 0)
    for (const line of importLines) {
      assert.ok(
        line.startsWith('import type '),
        `Import de valor proibido em history-types.ts: ${line}`,
      )
    }
  })

  test('HISO-2 computeSince calcula 1d, 7d, 30d, 90d e tudo sem mutar o Date recebido', () => {
    const refIso = '2026-12-07T13:00:00.000Z'
    const ref = new Date(refIso)

    assert.equal(computeSince('tudo', ref), null)
    assert.equal(computeSince('1d', ref)?.toISOString(), '2026-12-06T13:00:00.000Z')
    assert.equal(computeSince('7d', ref)?.toISOString(), '2026-11-30T13:00:00.000Z')
    assert.equal(computeSince('30d', ref)?.toISOString(), '2026-11-07T13:00:00.000Z')
    assert.equal(computeSince('90d', ref)?.toISOString(), '2026-09-08T13:00:00.000Z')
    assert.equal(ref.toISOString(), refIso)
  })
})
