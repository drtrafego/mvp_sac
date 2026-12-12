import type { AvailabilitySchedule } from '@/lib/agenda-schedule'
import type { TemplateLead } from '@/lib/lead-template-variables'
import { getPlatformLabel, getTriggerLabel, isRecoveryTrigger } from './catalog'
import type { EngineStatus } from './engine-status'
import { buildExampleLead } from './example-lead'
import { formatDurationPtBr, relativeToCumulativeDelays, templateMapKey } from './mapping'
import {
  buildSendSchedule,
  evaluateAutomationWindow,
  evaluateContactLimit,
  planStepSchedule,
} from './policy'
import { renderAutomationStep } from './render'
import type { FlowSave } from './schemas'

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
const MAX_GUARD_ITERATIONS = 50

const SUMMARY_DAY_NAMES = [
  'domingo',
  'segunda',
  'terça',
  'quarta',
  'quinta',
  'sexta',
  'sábado',
] as const

const BRASILIA_DATE_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const BRASILIA_DISPLAY_FORMATTER = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  weekday: 'short',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

export interface SimulationInput {
  flow: FlowSave
  templateBodies: ReadonlyMap<string, string | null>
  produto: { nome: string | null; variaveis: Record<string, string> } | null
  /** Ignorado desde a fatia 10 (a empresa não impõe horário ao motor). Opcional só para os chamadores antigos. */
  companySchedule?: AvailabilitySchedule
  /** Ignorado desde a fatia 10. */
  blockedDates?: ReadonlySet<string>
  now: Date
  horizonDays?: number
}

export interface SimulatedSend {
  ordem: number
  chaveEtapa: string
  posicaoEtapa: number
  tipo: 'modelo' | 'texto'
  minutosDesdeEvento: number
  previstoEmUtc: string
  previstoEmBrasilia: string
  adiado: boolean
  motivoAdiamento: 'fora_do_horario' | 'limite_24h' | null
  adiadoParaTexto: string | null
  texto: string
  variaveisSemValor: string[]
  semCorpoDoModelo: boolean
  /** Lembrete de pagamento: antes de enviar, o motor confere se a pessoa já pagou (portão 7). */
  confereSePagou?: boolean
}

export interface SimulationScenario {
  id: 'agora' | 'noite'
  rotulo: string
  eventoEmUtc: string
  eventoEmBrasilia: string
  envios: SimulatedSend[]
  alemDoHorizonte: number
  semHorarioPossivel: boolean
}

export interface SimulationResult {
  cenarios: SimulationScenario[]
  notas: string[]
}

export interface SummaryLine {
  id: string
  titulo: string
  texto: string
}

function formatBrasiliaDateTime(date: Date): string {
  const parts = BRASILIA_DISPLAY_FORMATTER.formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find(part => part.type === type)?.value ?? ''

  const weekday = get('weekday').replace(/\.+$/, '').trim().toLowerCase()
  const day = get('day')
  const month = get('month')
  const year = get('year')
  const hourRaw = get('hour')
  const hour = hourRaw === '24' ? '00' : hourRaw
  const minute = get('minute')
  return `${weekday} ${day}/${month}/${year} ${hour}:${minute}`
}

/**
 * Calcula a próxima 22:00 de Brasília estritamente depois de `now`.
 * O Brasil não adota horário de verão desde 2019, então America/Sao_Paulo é sempre UTC-03:00.
 */
function nextBrasiliaNightEventAt(now: Date): Date {
  const parts = BRASILIA_DATE_PARTS_FORMATTER.formatToParts(now)
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find(part => part.type === type)?.value ?? ''
  const year = get('year')
  const month = get('month')
  const day = get('day')

  const candidateMs = Date.parse(`${year}-${month}-${day}T22:00:00-03:00`)
  if (candidateMs > now.getTime()) {
    return new Date(candidateMs)
  }
  return new Date(candidateMs + DAY_MS)
}

function describeDeferralReason(
  motivo: SimulatedSend['motivoAdiamento'],
  janela: FlowSave['regras']['janela'],
): string | null {
  switch (motivo) {
    case 'fora_do_horario':
      return janela
        ? `Adiado: fora do horário de envio desta automação (${janela.inicio} às ${janela.fim} de Brasília).`
        : 'Adiado: fora do horário de envio.'
    case 'limite_24h':
      return 'Adiado: limite de mensagens por contato em 24 horas.'
    default:
      return null
  }
}

function buildSimulationLead(input: SimulationInput): TemplateLead {
  return buildExampleLead(input.flow.gatilho.evento, {
    productName: input.produto?.nome ?? null,
    now: input.now,
    platform: input.flow.gatilho.plataforma,
  })
}

function simulateScenario(
  id: 'agora' | 'noite',
  rotulo: string,
  eventAt: Date,
  input: SimulationInput,
  delays: readonly number[],
  schedule: AvailabilitySchedule | null,
  lead: TemplateLead,
  horizonLimitMs: number,
): SimulationScenario {
  const recovery = isRecoveryTrigger(input.flow.gatilho.evento)
  const planned = planStepSchedule({
    steps: input.flow.etapas.map((etapa, index) => ({
      id: index + 1,
      stepKey: etapa.chave,
      position: index + 1,
      delayMinutes: delays[index],
      isActive: etapa.ativo,
    })),
    eventAt,
    now: eventAt,
    recovery,
  }).filter(
    (step): step is typeof step & { scheduledFor: Date } =>
      step.skipped === null && step.scheduledFor !== null,
  )

  const envios: SimulatedSend[] = []
  const enviados: Date[] = []
  // true quando o último bloco visto foi "Verificar compra": a próxima mensagem sai depois de conferir se a pessoa já comprou.
  let precedidaPorVerificacao = false
  let alemDoHorizonte = 0
  let semHorarioPossivel = false

  for (let index = 0; index < planned.length; index++) {
    const plannedStep = planned[index]
    const etapaAtual = input.flow.etapas[plannedStep.position - 1]
    if (etapaAtual.tipo === 'verificar_compra') {
      // Não manda nada: na simulação (venda ainda não paga) só marca que a próxima mensagem sai depois da conferência.
      precedidaPorVerificacao = true
      continue
    }
    const scheduledFor = plannedStep.scheduledFor
    let candidate = new Date(scheduledFor.getTime())
    let motivo: SimulatedSend['motivoAdiamento'] = null
    let resolved = false

    for (let iter = 0; iter < MAX_GUARD_ITERATIONS; iter++) {
      const windowDecision = evaluateAutomationWindow({
        schedule,
        now: candidate,
      })
      if (!windowDecision.allowed) {
        candidate = windowDecision.retryAt
        motivo ??= 'fora_do_horario'
        continue
      }

      if (recovery) {
        const sentAtDesc = [...enviados].sort((a, b) => b.getTime() - a.getTime())
        const limitDecision = evaluateContactLimit({
          sentAtDesc,
          max: input.flow.regras.maxPor24h,
          now: candidate,
        })
        if (!limitDecision.allowed) {
          candidate = limitDecision.retryAt
          motivo ??= 'limite_24h'
          continue
        }
      }

      resolved = true
      break
    }

    if (!resolved) {
      semHorarioPossivel = true
      break
    }

    const finalDate = candidate
    enviados.push(finalDate)

    if (finalDate.getTime() > horizonLimitMs) {
      alemDoHorizonte += planned
        .slice(index)
        .filter(item => input.flow.etapas[item.position - 1].tipo !== 'verificar_compra').length
      break
    }

    const etapa = etapaAtual
    const templateBody =
      etapa.tipo === 'modelo' && etapa.modelo
        ? (input.templateBodies.get(templateMapKey(etapa.modelo.nome, etapa.modelo.idioma)) ?? null)
        : null
    const semCorpoDoModelo = etapa.tipo === 'modelo' && (!templateBody || !templateBody.trim())
    const rendered = renderAutomationStep(
      etapa,
      templateBody,
      lead,
      input.produto?.variaveis ?? {},
    )
    const variaveisSemValor = Array.from(
      new Set([...rendered.faltando, ...rendered.desconhecidas]),
    )
    const adiado = finalDate.getTime() > scheduledFor.getTime()

    envios.push({
      ordem: envios.length + 1,
      chaveEtapa: etapa.chave,
      posicaoEtapa: plannedStep.position,
      tipo: etapa.tipo,
      minutosDesdeEvento: plannedStep.delayMinutes,
      previstoEmUtc: finalDate.toISOString(),
      previstoEmBrasilia: formatBrasiliaDateTime(finalDate),
      adiado,
      motivoAdiamento: adiado ? motivo : null,
      adiadoParaTexto: adiado ? describeDeferralReason(motivo, input.flow.regras.janela) : null,
      texto: rendered.texto,
      variaveisSemValor,
      semCorpoDoModelo,
      confereSePagou: precedidaPorVerificacao || (recovery && input.flow.regras.pararQuando.pagamento),
    })
    precedidaPorVerificacao = false
  }

  return {
    id,
    rotulo,
    eventoEmUtc: eventAt.toISOString(),
    eventoEmBrasilia: formatBrasiliaDateTime(eventAt),
    envios,
    alemDoHorizonte,
    semHorarioPossivel,
  }
}

/**
 * Simula os envios dos próximos dias para uma venda de exemplo, reutilizando exatamente
 * as funções puras de agenda, janela, limite e renderização do motor da fatia 4.
 */
export function simulateActivation(input: SimulationInput): SimulationResult {
  const delays = relativeToCumulativeDelays(
    input.flow.etapas.map(etapa => etapa.esperarMinutos),
  )
  const schedule = buildSendSchedule({
    sendWindow: input.flow.regras.janela,
  })
  const lead = buildSimulationLead(input)
  const horizonDays = input.horizonDays ?? 7
  const horizonLimitMs = input.now.getTime() + horizonDays * DAY_MS

  const nowEventAt = new Date(input.now.getTime())
  const nightEventAt = nextBrasiliaNightEventAt(input.now)

  const cenarios: SimulationScenario[] = [
    simulateScenario(
      'agora',
      'Venda agora',
      nowEventAt,
      input,
      delays,
      schedule,
      lead,
      horizonLimitMs,
    ),
    simulateScenario(
      'noite',
      'Venda hoje às 22:00 (Brasília)',
      nightEventAt,
      input,
      delays,
      schedule,
      lead,
      horizonLimitMs,
    ),
  ]

  const notas: string[] = [
    'Simulação com uma venda de exemplo. Nenhuma mensagem real é criada nem enviada.',
    'Cada envio pode atrasar até 10 minutos, porque o envio roda a cada 10 minutos.',
    'Os horários seguem o horário de Brasília.',
  ]

  const temVariavelSemValor = cenarios.some(cenario =>
    cenario.envios.some(envio => envio.variaveisSemValor.length > 0),
  )
  if (temVariavelSemValor) {
    notas.push('Atenção: uma mensagem usa variável sem valor e seria cancelada no envio.')
  }

  if (cenarios.some(cenario => cenario.semHorarioPossivel)) {
    notas.push('A janela escolhida não deixa nenhum horário livre nos próximos dias.')
  }

  return { cenarios, notas }
}

/**
 * Monta o resumo em português exibido no diálogo de ativação/retomada.
 * Os ids de cada linha são estáveis para renderização e testes.
 */
export function buildActivationSummary(input: {
  flow: FlowSave
  produtos: ReadonlyArray<{ nome: string }>
  motor: EngineStatus
  plataformaTemMotor: boolean
  /** Plataformas desta empresa que ainda seguem no fluxo antigo (ver AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY). Opcional. */
  plataformasNoFluxoAntigo?: readonly string[]
}): SummaryLine[] {
  const { flow, produtos, motor } = input
  const delays = relativeToCumulativeDelays(flow.etapas.map(etapa => etapa.esperarMinutos))
  const triggerLabel = getTriggerLabel(flow.gatilho.evento)
  const recovery = isRecoveryTrigger(flow.gatilho.evento)
  const linhas: SummaryLine[] = []

  // 1. Quando
  const origemPlataforma =
    flow.gatilho.plataforma === null
      ? 'uma venda'
      : `a ${getPlatformLabel(flow.gatilho.plataforma)}`
  const escopoProdutos =
    produtos.length > 0
      ? produtos.map(produto => produto.nome).join(', ')
      : 'qualquer produto'
  linhas.push({
    id: 'quando',
    titulo: 'Quando',
    texto: `Quando ${origemPlataforma} avisar «${triggerLabel}» para ${escopoProdutos}.`,
  })

  // 2. Mensagens
  const ativas = flow.etapas
    .map((etapa, index) => ({ etapa, minutosDesdeEvento: delays[index] }))
    .filter(item => item.etapa.ativo && item.etapa.tipo !== 'verificar_compra')
  const inativasCount =
    flow.etapas.filter(etapa => etapa.tipo !== 'verificar_compra').length - ativas.length

  let mensagensTexto: string
  if (ativas.length === 0) {
    mensagensTexto = 'Nenhuma mensagem ativa nesta automação.'
  } else {
    const descricoes = ativas.map((item, idx) => {
      const tipoLabel =
        item.etapa.tipo === 'modelo'
          ? item.etapa.modelo
            ? `modelo «${item.etapa.modelo.nome}»`
            : 'modelo sem escolha'
          : 'texto'
      return `${idx + 1}ª ${formatDurationPtBr(item.minutosDesdeEvento)} depois do evento (${tipoLabel})`
    })
    const cabecalho = `${ativas.length} ${ativas.length === 1 ? 'mensagem ativa' : 'mensagens ativas'}`
    mensagensTexto = `${cabecalho}: ${descricoes.join(', ')}.`
  }

  if (inativasCount > 0) {
    const sufixoInativas =
      inativasCount === 1
        ? '1 etapa desligada não será enviada.'
        : `${inativasCount} etapas desligadas não serão enviadas.`
    mensagensTexto = `${mensagensTexto} ${sufixoInativas}`
  }

  linhas.push({
    id: 'mensagens',
    titulo: 'Mensagens',
    texto: mensagensTexto,
  })

  // 3. Horário
  let horarioTexto: string
  if (flow.regras.janela) {
    const diasOrdenados = Array.from(new Set(flow.regras.janela.dias))
      .filter(dia => dia >= 0 && dia <= 6)
      .sort((a, b) => a - b)
    const diasTexto = diasOrdenados.map(dia => SUMMARY_DAY_NAMES[dia]).join(', ')
    horarioTexto = `Só envia ${diasTexto} das ${flow.regras.janela.inicio} às ${flow.regras.janela.fim} (horário de Brasília). Fora desse horário, a mensagem espera a próxima abertura.`
  } else {
    horarioTexto = 'Sem restrição de horário: cada mensagem sai no momento previsto, de dia ou de noite.'
  }
  linhas.push({
    id: 'horario',
    titulo: 'Horário',
    texto: horarioTexto,
  })

  // 4. Conferência de pagamento (fatia 11). Vem do bloco "Verificar compra" ou da opção visível "Parar quando a pessoa pagar".
  const verificacoes = flow.etapas.filter(
    etapa => etapa.tipo === 'verificar_compra' && etapa.ativo,
  ).length
  if (verificacoes > 0) {
    linhas.push({
      id: 'confere_pagamento',
      titulo: 'Verificar compra',
      texto:
        verificacoes === 1
          ? 'Em um ponto do fluxo o sistema confere se a pessoa já comprou. Se comprou, a automação termina e nada mais sai. Se não comprou, o fluxo segue.'
          : `Em ${verificacoes} pontos do fluxo o sistema confere se a pessoa já comprou. Se comprou, a automação termina e nada mais sai. Se não comprou, o fluxo segue.`,
    })
  }
  if (recovery && flow.regras.pararQuando.pagamento) {
    linhas.push({
      id: 'para_ao_pagar',
      titulo: 'Para ao pagar',
      texto:
        'Antes de cada mensagem o sistema confere de novo. Se a pessoa pagou, a mensagem não sai e a sequência para.',
    })
  }

  // 5. Paradas
  const condicoesParada: string[] = []
  if (flow.regras.pararQuando.pagamento) condicoesParada.push('pagar')
  if (flow.regras.pararQuando.reembolso) condicoesParada.push('pedir reembolso')
  if (flow.regras.pararQuando.resposta) condicoesParada.push('o cliente responder')

  const prefixoParadas =
    condicoesParada.length > 0 ? `Para quando ${condicoesParada.join(', ')}. ` : ''
  linhas.push({
    id: 'paradas',
    titulo: 'Para quando',
    texto: `${prefixoParadas}Quem pedir para parar não recebe mais nenhuma mensagem automática, de nenhuma linha, até a empresa liberar de novo.`,
  })

  // 6. Limite (só lembretes de pagamento; compra aprovada sai na hora e não entra na conta)
  const max24h = flow.regras.maxPor24h
  linhas.push({
    id: 'limite',
    titulo: 'Limite',
    texto: recovery
      ? `No máximo ${max24h} ${max24h === 1 ? 'mensagem' : 'mensagens'} por contato em 24 horas (vale só para lembretes de pagamento).`
      : 'Compra aprovada sai na hora e não entra no limite de mensagens por contato.',
  })

  // 7. Retroativo
  linhas.push({
    id: 'retroativo',
    titulo: 'A partir da ativação',
    texto:
      'Só vale para eventos que acontecerem a partir da ativação. Boletos, Pix e compras anteriores não recebem nada.',
  })

  // 8. Plataforma / Assinaturas (somente compra_aprovada)
  if (flow.gatilho.evento === 'compra_aprovada') {
    linhas.push({
      id: 'plataforma',
      titulo: 'Assinaturas',
      texto: 'Renovação de assinatura não dispara esta automação.',
    })
  }

  // 8b. Plataforma que segue no fluxo antigo: o resumo nunca promete disparo por ela (só aparece para a empresa que tem a entrada).
  const noFluxoAntigo = input.plataformasNoFluxoAntigo ?? []
  if (
    noFluxoAntigo.length > 0 &&
    (flow.gatilho.plataforma === null || noFluxoAntigo.includes(flow.gatilho.plataforma))
  ) {
    const nomes = noFluxoAntigo.map(plataforma => getPlatformLabel(plataforma)).join(' e ')
    linhas.push({
      id: 'fluxo_antigo',
      titulo: 'Fluxo antigo',
      texto: `${nomes} desta empresa ${noFluxoAntigo.length === 1 ? 'segue' : 'seguem'} no fluxo antigo e não ${noFluxoAntigo.length === 1 ? 'dispara' : 'disparam'} por esta automação.`,
    })
  }

  // 9. Motor
  const motorTexto =
    motor === 'ligado'
      ? 'O motor de automações está ligado para esta empresa.'
      : motor === 'excluida'
        ? 'Esta empresa está fora do motor.'
        : 'O motor de automações está DESLIGADO para esta empresa. A regra ficará ativa, mas nada será enviado até ele ser ligado.'
  linhas.push({
    id: 'motor',
    titulo: 'Motor',
    texto: motorTexto,
  })

  return linhas
}
