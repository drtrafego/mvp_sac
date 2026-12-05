import { maskLeadName, maskLeadPhone } from './example-lead'
import { describeJob, HISTORY_STOP_TIME_CODES, toBlockCode } from './history-labels'
import type { AutomationHistoryItemDto, HistoryGrupo } from './history-types'

export interface HistoryDbRow {
  job_id: number | string
  created_key: string
  grupo: HistoryGrupo
  status: string | null
  delivery_status: string | null
  error_code: string | null
  has_error: boolean | string | number
  scheduled_for_utc: string | null
  sent_at_utc: string | null
  step_position: number | string | null
  message_type: string | null
  template_name: string | null
  enrollment_id: number | string | null
  stop_reason: string | null
  stopped_at_utc: string | null
  event_at_utc: string | null
  phone_digits: string | null
  lead_name: string | null
  product_name: string | null
}

function sanitizeDisplayText(value: string | null | undefined, maxLength = 80): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength).trim()
  return cleaned.length > 0 ? cleaned : null
}

function toPositiveIntOrNull(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function toBoolean(value: boolean | string | number | null | undefined): boolean {
  return value === true || value === 't' || value === 'true' || value === 1
}

function toIsoOrNull(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Monta o item público do histórico campo a campo (lista fechada, sem spread),
 * aplicando máscaras de contato e ocultando qualquer dado sensível.
 */
export function mapHistoryRow(row: HistoryDbRow): AutomationHistoryItemDto {
  const described = describeJob({
    grupo: row.grupo,
    status: row.status,
    deliveryStatus: row.delivery_status,
    errorCode: row.error_code,
    hasError: toBoolean(row.has_error),
    stopReason: row.stop_reason,
  })

  const messageTipo: 'modelo' | 'texto' | null =
    row.message_type === 'template'
      ? 'modelo'
      : row.message_type === 'text'
        ? 'texto'
        : null

  const messageModelo =
    messageTipo === 'modelo' ? sanitizeDisplayText(row.template_name, 80) : null

  const validCode = toBlockCode(row.error_code)
  const sentAtUtc = toIsoOrNull(row.sent_at_utc)
  const enviadaEm =
    (row.grupo === 'enviada' || row.grupo === 'falha') && sentAtUtc !== null
      ? sentAtUtc
      : null

  const stoppedAtUtc = toIsoOrNull(row.stopped_at_utc)
  const canceladaEm =
    (row.grupo === 'cancelada' || row.grupo === 'bloqueada') &&
    validCode !== null &&
    HISTORY_STOP_TIME_CODES.has(validCode) &&
    row.stop_reason === validCode &&
    stoppedAtUtc !== null
      ? stoppedAtUtc
      : null

  return {
    id: Number(row.job_id),
    inscricaoId: toPositiveIntOrNull(row.enrollment_id),
    grupo: row.grupo,
    situacao: described.situacao,
    motivo: described.motivo,
    codigo: described.codigo,
    mensagem: {
      ordem: toPositiveIntOrNull(row.step_position),
      tipo: messageTipo,
      modelo: messageModelo,
    },
    contato: {
      nome: maskLeadName(row.lead_name),
      telefone: maskLeadPhone(row.phone_digits),
    },
    produto: sanitizeDisplayText(row.product_name, 80),
    eventoEm: toIsoOrNull(row.event_at_utc),
    agendadaPara: toIsoOrNull(row.scheduled_for_utc),
    enviadaEm,
    canceladaEm,
  }
}
