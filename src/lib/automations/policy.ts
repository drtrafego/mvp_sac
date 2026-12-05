import { DEFAULT_AVAILABILITY_SCHEDULE, type AvailabilitySchedule } from '@/lib/agenda-schedule'
import { evaluateDispatchWindow } from '@/lib/followup-dispatch-policy'
import { phoneLookupVariants } from '@/lib/whatsapp/uazapi-phone'
import {
  AUTOMATION_BLOCK_CODES,
  MIN_FIRST_RECOVERY_DELAY_MINUTES,
  SEND_FLOOR,
  STALE_EVENT_GRACE_MINUTES,
  type AutomationBlockCode,
} from './constants'
import type { SendWindow } from './schemas'

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * 60_000

const SAO_PAULO_DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

// Ordem igual ao Date.prototype.getDay() do JavaScript: 0 = domingo ... 6 = sábado.
const SCHEDULE_DAY_KEYS = [
  'domingo',
  'segunda',
  'terca',
  'quarta',
  'quinta',
  'sexta',
  'sabado',
] as const

type ScheduleDayKey = (typeof SCHEDULE_DAY_KEYS)[number]

interface ScheduleRange {
  inicio: string
  fim: string
}

const VALID_BLOCK_CODES = new Set<string>(AUTOMATION_BLOCK_CODES)

export interface PlannedStep {
  stepId: number
  stepKey: string
  position: number
  delayMinutes: number
  effectiveDelayMinutes: number
  scheduledFor: Date | null
  skipped: 'evento_antigo' | null
}

/**
 * Escolhe a regra ativa mais específica para o evento.
 *
 * Pontuação:
 * - plataforma definida = +1
 * - produto específico (lista não vazia) = +2
 * Empate no topo devolve 'tie' para o motor não escolher arbitrariamente (S16).
 */
export function pickBestRule<
  T extends { id: number; platform: string | null; productIds: number[] | null },
>(
  rules: readonly T[],
  ctx: { platform: string; productRowId: number | null },
): { kind: 'one'; rule: T } | { kind: 'none' } | { kind: 'tie'; ruleIds: number[] } {
  let bestScore = -1
  let winners: T[] = []

  for (const rule of rules) {
    if (rule.platform !== null && rule.platform !== ctx.platform) continue

    const productIds = Array.isArray(rule.productIds) ? rule.productIds : []
    const hasSpecificProducts = productIds.length > 0
    if (hasSpecificProducts) {
      if (ctx.productRowId === null || !productIds.includes(ctx.productRowId)) continue
    }

    const score = (rule.platform !== null ? 1 : 0) + (hasSpecificProducts ? 2 : 0)
    if (score > bestScore) {
      bestScore = score
      winners = [rule]
    } else if (score === bestScore) {
      winners.push(rule)
    }
  }

  if (winners.length === 0) return { kind: 'none' }
  if (winners.length === 1) return { kind: 'one', rule: winners[0] }
  return { kind: 'tie', ruleIds: winners.map(rule => rule.id) }
}

/**
 * Gera a chave de deduplicação da inscrição.
 * Com transação usa 'tx:<transacao>'; sem transação usa o produto e o dia em Brasília
 * para que reenvios no mesmo dia caiam na trava do índice único.
 */
export function buildEventKey(input: {
  transactionId: string | null
  productExternalId: string | null
  eventAt: Date
}): string {
  const tx = input.transactionId?.trim()
  if (tx) return `tx:${tx}`

  const dayInSaoPaulo = SAO_PAULO_DAY_FORMATTER.format(input.eventAt)
  const product = (input.productExternalId ?? '').trim()
  return `nt:${product}:${dayInSaoPaulo}`
}

/**
 * Calcula o agendamento de cada etapa ativa a partir da hora de ocorrência do evento.
 *
 * - Filtra apenas etapas ativas e ordena por position.
 * - Em gatilhos de recuperação, o primeiro passo ativo respeita o piso de 30 min.
 * - Passos atrasados mais que STALE_EVENT_GRACE_MINUTES são pulados ('evento_antigo')
 *   para nunca disparar rajada retroativa depois de um atraso de webhook.
 */
export function planStepSchedule(input: {
  steps: ReadonlyArray<{
    id: number
    stepKey: string
    position: number
    delayMinutes: number
    isActive: boolean
  }>
  eventAt: Date
  now: Date
  recovery: boolean
}): PlannedStep[] {
  const activeSteps = input.steps
    .filter(step => step.isActive)
    .sort((a, b) => a.position - b.position)

  const eventMs = input.eventAt.getTime()
  const nowMs = input.now.getTime()
  const staleCutoffMs = nowMs - STALE_EVENT_GRACE_MINUTES * MINUTE_MS

  return activeSteps.map((step, index) => {
    const effectiveDelayMinutes =
      index === 0 && input.recovery
        ? Math.max(step.delayMinutes, MIN_FIRST_RECOVERY_DELAY_MINUTES)
        : step.delayMinutes

    const dueMs = eventMs + effectiveDelayMinutes * MINUTE_MS
    if (dueMs < staleCutoffMs) {
      return {
        stepId: step.id,
        stepKey: step.stepKey,
        position: step.position,
        delayMinutes: step.delayMinutes,
        effectiveDelayMinutes,
        scheduledFor: null,
        skipped: 'evento_antigo',
      }
    }

    return {
      stepId: step.id,
      stepKey: step.stepKey,
      position: step.position,
      delayMinutes: step.delayMinutes,
      effectiveDelayMinutes,
      scheduledFor: new Date(Math.max(dueMs, nowMs)),
      skipped: null,
    }
  })
}

/**
 * Garante a regra "nada retroativo" (S7 e S15): sem data do evento ou sem activated_at
 * a inscrição falha fechada; evento anterior à ativação também é bloqueado.
 */
export function isEventBeforeActivation(
  eventAt: Date | null,
  activatedAt: Date | null,
): 'sem_data' | 'sem_ativacao' | 'anterior' | null {
  if (!eventAt || Number.isNaN(eventAt.getTime())) return 'sem_data'
  if (!activatedAt || Number.isNaN(activatedAt.getTime())) return 'sem_ativacao'
  if (eventAt.getTime() < activatedAt.getTime()) return 'anterior'
  return null
}

// Grade fixa de Brasília, todos os dias, só com o piso de envio: segunda camada de proteção.
const BRASILIA_FLOOR_SCHEDULE: AvailabilitySchedule = {
  ...DEFAULT_AVAILABILITY_SCHEDULE,
  timezone: 'America/Sao_Paulo',
  segunda: [{ inicio: SEND_FLOOR.inicio, fim: SEND_FLOOR.fim }],
  terca: [{ inicio: SEND_FLOOR.inicio, fim: SEND_FLOOR.fim }],
  quarta: [{ inicio: SEND_FLOOR.inicio, fim: SEND_FLOOR.fim }],
  quinta: [{ inicio: SEND_FLOOR.inicio, fim: SEND_FLOOR.fim }],
  sexta: [{ inicio: SEND_FLOOR.inicio, fim: SEND_FLOOR.fim }],
  sabado: [{ inicio: SEND_FLOOR.inicio, fim: SEND_FLOOR.fim }],
  domingo: [{ inicio: SEND_FLOOR.inicio, fim: SEND_FLOOR.fim }],
}

function clipRangeToSendFloor(range: ScheduleRange): ScheduleRange | null {
  const inicio = range.inicio > SEND_FLOOR.inicio ? range.inicio : SEND_FLOOR.inicio
  const fim = range.fim < SEND_FLOOR.fim ? range.fim : SEND_FLOOR.fim
  if (inicio >= fim) return null
  return { inicio, fim }
}

function clipDayRanges(ranges: readonly ScheduleRange[] | null | undefined): ScheduleRange[] | null {
  if (!Array.isArray(ranges) || ranges.length === 0) return null
  const clipped: ScheduleRange[] = []
  for (const range of ranges) {
    const next = clipRangeToSendFloor(range)
    if (next) clipped.push(next)
  }
  return clipped.length > 0 ? clipped : null
}

/**
 * Monta a grade efetiva de envio da automação a partir de send_window (quando definido)
 * ou da grade da empresa, sempre recortando cada faixa pelo piso silencioso SEND_FLOOR (08:00-21:00).
 *
 * Reaproveita o formato de AvailabilitySchedule (segunda..domingo + timezone, conforme schema.ts)
 * para delegar o cálculo de janela diretamente a evaluateDispatchWindow sem alterar o legado (C11).
 */
export function buildSendSchedule(input: {
  sendWindow: SendWindow | null
  companySchedule: AvailabilitySchedule
}): AvailabilitySchedule {
  const days = {} as Record<ScheduleDayKey, ScheduleRange[] | null>

  if (input.sendWindow !== null) {
    const allowedDays = new Set(input.sendWindow.dias)
    const rawRange: ScheduleRange = {
      inicio: input.sendWindow.inicio,
      fim: input.sendWindow.fim,
    }
    const clippedRange = clipDayRanges([rawRange])

    for (let dayIndex = 0; dayIndex < SCHEDULE_DAY_KEYS.length; dayIndex++) {
      const key = SCHEDULE_DAY_KEYS[dayIndex]
      days[key] =
        allowedDays.has(dayIndex) && clippedRange
          ? clippedRange.map(range => ({ ...range }))
          : null
    }

    return {
      ...input.companySchedule,
      ...days,
      timezone: 'America/Sao_Paulo',
    }
  }

  for (const key of SCHEDULE_DAY_KEYS) {
    const existing = input.companySchedule[key] as readonly ScheduleRange[] | null | undefined
    days[key] = clipDayRanges(existing)
  }

  return {
    ...input.companySchedule,
    ...days,
  }
}

/**
 * Confere se o instante atual está dentro da grade e fora de datas bloqueadas.
 * Delega a evaluateDispatchWindow; quando retryAt vier nulo, adia 24h por segurança.
 */
export function evaluateAutomationWindow(input: {
  schedule: AvailabilitySchedule
  blockedDates: ReadonlySet<string>
  now: Date
}): { allowed: true } | { allowed: false; retryAt: Date; reason: string } {
  const decision = evaluateDispatchWindow({
    schedule: input.schedule,
    blockedDates: new Set(input.blockedDates),
    now: input.now,
  })

  if (decision.allowed) {
    // O piso 08h-21h vale no horário de Brasília mesmo quando a grade da empresa usa outro fuso (S3).
    const floor = evaluateDispatchWindow({ schedule: BRASILIA_FLOOR_SCHEDULE, blockedDates: new Set<string>(), now: input.now })
    if (floor.allowed) return { allowed: true }
    return {
      allowed: false,
      retryAt: floor.retryAt ?? new Date(input.now.getTime() + DAY_MS),
      reason: floor.reason,
    }
  }

  return {
    allowed: false,
    retryAt: decision.retryAt ?? new Date(input.now.getTime() + DAY_MS),
    reason: decision.reason,
  }
}

/**
 * Aplica o limite de mensagens por contato nas últimas 24h (S6).
 * Quando o teto é atingido, devolve retryAt igual ao instante em que o envio mais antigo
 * dentro do limite sai da janela de 24h.
 */
export function evaluateContactLimit(input: {
  sentAtDesc: readonly Date[]
  max: number
  now: Date
}): { allowed: true } | { allowed: false; retryAt: Date } {
  const nowMs = input.now.getTime()
  if (input.max <= 0) {
    return { allowed: false, retryAt: new Date(nowMs + DAY_MS) }
  }

  const windowStartMs = nowMs - DAY_MS
  const recentDesc = input.sentAtDesc
    .filter(sentAt => {
      const ms = sentAt.getTime()
      // Exclusivo no início: o envio feito exatamente 24h antes já saiu da janela (senão o retryAt devolvido ainda ficaria bloqueado).
      return !Number.isNaN(ms) && ms > windowStartMs && ms <= nowMs
    })
    .sort((a, b) => b.getTime() - a.getTime())

  if (recentDesc.length < input.max) {
    return { allowed: true }
  }

  const releaseBase = recentDesc[input.max - 1]
  return {
    allowed: false,
    retryAt: new Date(releaseBase.getTime() + DAY_MS),
  }
}

/**
 * Formata o motivo estruturado gravado em message_jobs.error: "[codigo] mensagem".
 */
export function formatBlockError(code: AutomationBlockCode, message: string): string {
  return `[${code}] ${message.trim()}`
}

/**
 * Lê um erro estruturado no padrão "[codigo] mensagem", validando se o código pertence
 * a AUTOMATION_BLOCK_CODES. Usado pelo histórico da fatia 6 e pelo finalizeEnrollmentIfDone.
 */
export function parseBlockError(
  error: string | null | undefined,
): { code: AutomationBlockCode; message: string } | null {
  if (!error) return null
  const match = /^\[([a-z0-9_]+)\]\s*([\s\S]*)$/.exec(error.trim())
  if (!match) return null

  const [, code, message] = match
  if (!VALID_BLOCK_CODES.has(code)) return null

  return {
    code: code as AutomationBlockCode,
    message: message.trim(),
  }
}

/**
 * Normaliza o telefone em apenas dígitos e devolve as grafias equivalentes (com e sem o 9)
 * para consultas de opt-out, paradas e limite de 24h.
 */
export function getAutomationPhoneVariants(phone: string): string[] {
  const digits = phone.replace(/\D/g, '')
  if (!digits) return []
  // Sempre inclui os dígitos como vieram (número de outro país, ex.: DDI 1, é gravado assim) e, para
  // número nacional sem o 55 (10 ou 11 dígitos), também a forma brasileira com 55.
  const forms = new Set<string>(phoneLookupVariants(digits))
  if (digits.length === 10 || digits.length === 11) {
    for (const form of phoneLookupVariants(`55${digits}`)) forms.add(form)
  }
  return [...forms]
}
