// Trava central de opt-out do envio de WhatsApp (fatia 10, decisão do dono em 05/12/2026:
// "quem pedir para parar de receber tem que travar tudo").
// Chamada por sendWhatsAppMessage ANTES de ler a configuração e de falar com qualquer provedor.
import { getLastInboundAtForPhone, hasPhoneOptOut } from '@/lib/phone-opt-out'

/**
 * 'automatic' (padrão): automação, bot, agente por API, follow-up, lote. Barra quem pediu para parar.
 * 'human': atendente respondendo no Inbox. Só passa se a pessoa escreveu nas últimas 24 horas.
 * 'internal': aviso para o telefone do dono ou da operação. Não é mensagem para cliente: nem consulta o banco.
 */
export type WhatsAppSendOrigin = 'automatic' | 'human' | 'internal'

export const HUMAN_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000

export const OPT_OUT_BLOCK_MESSAGES = {
  opt_out: 'Envio bloqueado: a pessoa pediu para não receber mensagens.',
  opt_out_sem_conversa_aberta:
    'Envio bloqueado: a pessoa pediu para não receber mensagens e não há conversa aberta (nas últimas 24 horas).',
  verificacao_falhou:
    'Envio bloqueado: não foi possível conferir o pedido de parar de receber mensagens.',
} as const

export type OptOutBlockReason = keyof typeof OPT_OUT_BLOCK_MESSAGES

/** Espera antes de tentar de novo quando o banco não respondeu à conferência. */
export const OPT_OUT_VERIFY_RETRY_MS = 2 * 60 * 1000

export class OptOutBlockedError extends Error {
  readonly reason: OptOutBlockReason
  /**
   * Só na falha de verificação (erro passageiro do banco): status 429 e retryAfterMs fazem o envio entrar no
   * caminho de nova tentativa que o rate limit já usa (job volta a pendente), em vez de morrer como falha definitiva.
   * O envio continua barrado: nada sai sem a conferência.
   */
  readonly status?: number
  readonly retryAfterMs?: number

  constructor(reason: OptOutBlockReason) {
    super(OPT_OUT_BLOCK_MESSAGES[reason])
    this.name = 'OptOutBlockedError'
    this.reason = reason
    if (reason === 'verificacao_falhou') {
      this.status = 429
      this.retryAfterMs = OPT_OUT_VERIFY_RETRY_MS
    }
  }
}

export type OutboundOptOutDecision =
  | { allowed: true }
  | { allowed: false; reason: 'opt_out' | 'opt_out_sem_conversa_aberta' }

/**
 * Decisão PURA (sem banco). A borda das 24 horas é exclusiva: uma mensagem recebida exatamente 24 horas antes
 * já não abre conversa. Mensagem "do futuro" (relógio torto) também não abre.
 */
export function decideOutboundOptOut(input: {
  origin: WhatsAppSendOrigin
  optedOut: boolean
  lastInboundAt: Date | null
  now: Date
}): OutboundOptOutDecision {
  if (input.origin === 'internal') return { allowed: true }
  if (!input.optedOut) return { allowed: true }

  if (input.origin === 'human') {
    const inboundMs = input.lastInboundAt?.getTime()
    const nowMs = input.now.getTime()
    const open =
      inboundMs !== undefined &&
      !Number.isNaN(inboundMs) &&
      inboundMs > nowMs - HUMAN_REPLY_WINDOW_MS &&
      inboundMs <= nowMs
    return open ? { allowed: true } : { allowed: false, reason: 'opt_out_sem_conversa_aberta' }
  }

  return { allowed: false, reason: 'opt_out' }
}

/**
 * Lança OptOutBlockedError quando o envio deve ser recusado. Falha FECHADA: se o banco não responder,
 * recusa (nunca deixa sair no escuro). O erro nunca carrega telefone nem parâmetros de SQL.
 */
export async function assertWhatsAppSendAllowed(input: {
  companyId: number
  phone: string
  origin?: WhatsAppSendOrigin
  now?: Date
}): Promise<void> {
  const origin = input.origin ?? 'automatic'
  if (origin === 'internal') return

  const now = input.now ?? new Date()

  let optedOut: boolean
  try {
    optedOut = await hasPhoneOptOut(input.companyId, input.phone)
  } catch {
    throw new OptOutBlockedError('verificacao_falhou')
  }
  if (!optedOut) return

  let lastInboundAt: Date | null = null
  if (origin === 'human') {
    try {
      lastInboundAt = await getLastInboundAtForPhone(input.companyId, input.phone)
    } catch {
      throw new OptOutBlockedError('verificacao_falhou')
    }
  }

  const decision = decideOutboundOptOut({ origin, optedOut, lastInboundAt, now })
  if (!decision.allowed) throw new OptOutBlockedError(decision.reason)
}
