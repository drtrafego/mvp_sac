import type {
  AutomationHistoryItemDto,
  AutomationHistoryMessageDto,
  HistoryGrupo,
} from '@/lib/automations/history-types'

export type HistoryGrupoIcon = 'clock' | 'check' | 'ban' | 'shield' | 'alert'

export interface GrupoEstiloConfig {
  rotulo: string
  pill: string
  icone: HistoryGrupoIcon
  iconeClasse: string
}

export const GRUPO_ESTILO: Record<HistoryGrupo, GrupoEstiloConfig> = {
  agendada: {
    rotulo: 'Agendadas',
    pill: 'bg-sky-500/10 text-sky-800 dark:text-sky-200 border-sky-500/25',
    icone: 'clock',
    iconeClasse: 'text-sky-600 dark:text-sky-400',
  },
  enviada: {
    rotulo: 'Enviadas',
    pill: 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-200 border-emerald-500/25',
    icone: 'check',
    iconeClasse: 'text-emerald-600 dark:text-emerald-400',
  },
  cancelada: {
    rotulo: 'Canceladas',
    pill: 'bg-surface-inset text-fg border-line-default',
    icone: 'ban',
    iconeClasse: 'text-fg-muted',
  },
  bloqueada: {
    rotulo: 'Bloqueadas',
    pill: 'bg-amber-500/10 text-amber-800 dark:text-amber-200 border-amber-500/25',
    icone: 'shield',
    iconeClasse: 'text-amber-600 dark:text-amber-400',
  },
  falha: {
    rotulo: 'Falhas',
    pill: 'bg-rose-500/10 text-rose-800 dark:text-rose-200 border-rose-500/25',
    icone: 'alert',
    iconeClasse: 'text-rose-600 dark:text-rose-400',
  },
}

const BR_DATE_TIME_FORMATTER = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const BR_YEAR_FORMATTER = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
})

function extractParts(date: Date): {
  year: string
  month: string
  day: string
  hour: string
  minute: string
} | null {
  const parts = BR_DATE_TIME_FORMATTER.formatToParts(date)
  let year = ''
  let month = ''
  let day = ''
  let hour = ''
  let minute = ''

  for (const part of parts) {
    if (part.type === 'year') year = part.value
    else if (part.type === 'month') month = part.value
    else if (part.type === 'day') day = part.value
    else if (part.type === 'hour') hour = part.value === '24' ? '00' : part.value
    else if (part.type === 'minute') minute = part.value
  }

  if (!year || !month || !day || !hour || !minute) return null
  return { year, month, day, hour, minute }
}

/**
 * Formata um instante ISO UTC no horário de Brasília ("07/12 10:30" no ano atual,
 * ou "07/12/2025 10:30" quando for de outro ano). Devolve '-' se nulo ou inválido.
 */
export function formatDateTimeBr(iso: string | null, referenceDate?: Date): string {
  if (!iso) return '-'
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return '-'

  const parts = extractParts(parsed)
  if (!parts) return '-'

  const ref = referenceDate ?? new Date()
  const refYear = Number.isNaN(ref.getTime()) ? parts.year : BR_YEAR_FORMATTER.format(ref)

  if (parts.year !== refYear) {
    return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`
  }

  return `${parts.day}/${parts.month} ${parts.hour}:${parts.minute}`
}

export interface WhenDescriptionParts {
  prefixo: string | null
  dataTexto: string
  iso: string | null
}

type WhenItemInput = Pick<
  AutomationHistoryItemDto,
  'grupo' | 'enviadaEm' | 'canceladaEm' | 'agendadaPara'
>

export function describeWhenParts(
  item: WhenItemInput,
  referenceDate?: Date,
): WhenDescriptionParts {
  if ((item.grupo === 'enviada' || item.grupo === 'falha') && item.enviadaEm) {
    const dataTexto = formatDateTimeBr(item.enviadaEm, referenceDate)
    if (dataTexto !== '-') {
      return { prefixo: 'Enviada em', dataTexto, iso: item.enviadaEm }
    }
  }

  if (item.grupo === 'agendada') {
    if (item.agendadaPara) {
      const dataTexto = formatDateTimeBr(item.agendadaPara, referenceDate)
      if (dataTexto !== '-') {
        return { prefixo: 'Para', dataTexto, iso: item.agendadaPara }
      }
    }
    return { prefixo: null, dataTexto: '-', iso: null }
  }

  if ((item.grupo === 'cancelada' || item.grupo === 'bloqueada') && item.canceladaEm) {
    const dataTexto = formatDateTimeBr(item.canceladaEm, referenceDate)
    if (dataTexto !== '-') {
      return { prefixo: 'Em', dataTexto, iso: item.canceladaEm }
    }
  }

  if (item.agendadaPara) {
    const dataTexto = formatDateTimeBr(item.agendadaPara, referenceDate)
    if (dataTexto !== '-') {
      return { prefixo: 'Agendada para', dataTexto, iso: item.agendadaPara }
    }
  }

  return { prefixo: null, dataTexto: '-', iso: null }
}

export function describeWhen(item: WhenItemInput, referenceDate?: Date): string {
  const parts = describeWhenParts(item, referenceDate)
  if (!parts.prefixo) return parts.dataTexto
  return `${parts.prefixo} ${parts.dataTexto}`
}

export interface FormattedMessageMeta {
  titulo: string
  detalhe: string | null
  compacto: string
}

export function formatMessageMeta(mensagem: AutomationHistoryMessageDto): FormattedMessageMeta {
  const titulo = mensagem.ordem !== null ? `Mensagem ${mensagem.ordem}` : 'Mensagem'
  let detalhe: string | null = null

  if (mensagem.tipo === 'modelo') {
    detalhe = mensagem.modelo ? `Modelo ${mensagem.modelo}` : 'Modelo'
  } else if (mensagem.tipo === 'texto') {
    detalhe = 'Texto'
  }

  const compacto = detalhe ? `${titulo} - ${detalhe}` : titulo
  return { titulo, detalhe, compacto }
}
