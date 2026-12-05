import {
  AUTOMATION_BLOCK_CODES,
  type AutomationBlockCode,
  type AutomationStopReason,
} from './constants'
import type { HistoryGrupo } from './history-types'

export type CodeLabel = {
  cancelada: {
    grupo: 'cancelada' | 'bloqueada'
    situacao: string
    motivo: string
  }
  adiada?: {
    situacao: string
    motivo: string
  }
}

export const HISTORY_CODE_LABELS: Record<AutomationBlockCode, CodeLabel> = {
  pagou: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada porque pagou',
      motivo: 'A pessoa pagou, então as mensagens que ainda faltavam foram canceladas.',
    },
  },
  reembolso: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada: reembolso ou disputa',
      motivo: 'Houve reembolso ou disputa desta compra, então as mensagens que faltavam foram canceladas.',
    },
  },
  respondeu: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada: a pessoa respondeu',
      motivo: 'A pessoa respondeu e esta automação está configurada para parar quando isso acontece.',
    },
  },
  substituida: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada: um evento mais novo substituiu este',
      motivo: 'Chegou um evento mais novo do mesmo contato e produto, e as mensagens do anterior foram canceladas.',
    },
  },
  regra_inativa: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada: a automação foi pausada ou arquivada',
      motivo: 'A automação deixou de estar ativa antes do envio.',
    },
  },
  inscricao_encerrada: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada: o contato já tinha saído da automação',
      motivo: 'A inscrição deste contato já estava encerrada na hora do envio.',
    },
  },
  aguardando_passo_anterior: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada',
      motivo: 'Esta mensagem foi cancelada pelo sistema.',
    },
    adiada: {
      situacao: 'Adiada: aguardando a mensagem anterior',
      motivo: 'Esta mensagem espera o passo anterior da automação terminar. Só depois ela segue.',
    },
  },
  limite_24h: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada',
      motivo: 'Esta mensagem foi cancelada pelo sistema.',
    },
    adiada: {
      situacao: 'Adiada: limite de mensagens por contato',
      motivo: 'O contato já recebeu o máximo de mensagens em 24 horas. Sai quando abrir espaço.',
    },
  },
  limite_por_execucao: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada',
      motivo: 'Esta mensagem foi cancelada pelo sistema.',
    },
  },
  verificacao_falhou: {
    cancelada: {
      grupo: 'cancelada',
      situacao: 'Cancelada: não deu para conferir se a pessoa comprou',
      motivo: 'A conferência de compra falhou e, por segurança, a mensagem não foi enviada.',
    },
  },
  opt_out: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: pediu para não receber mensagens',
      motivo: 'A pessoa pediu para não receber mensagens. Nenhuma automação envia para este contato.',
    },
  },
  opt_out_revisao: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: possível pedido para parar, em revisão',
      motivo: 'A mensagem da pessoa parece um pedido para parar e está em revisão. Nada é enviado até a revisão.',
    },
  },
  fora_da_janela: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: horário de envio sem faixa válida',
      motivo: 'A janela de envio desta automação não tem nenhum dia ou horário livre, então a mensagem foi cancelada.',
    },
    adiada: {
      situacao: 'Adiada: fora do horário de envio',
      motivo: 'Fora do horário de envio. Sai na próxima abertura do horário.',
    },
  },
  janela_24h_meta: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: texto livre fora da janela de 24 horas',
      motivo: 'A Meta só permite texto livre até 24 horas depois da última mensagem da pessoa. Use um modelo aprovado.',
    },
  },
  provedor_sem_modelo: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: modelo da Meta no WhatsApp não oficial',
      motivo: 'Modelos aprovados da Meta não funcionam neste tipo de conexão. Use uma mensagem de texto.',
    },
  },
  provedor_desconhecido: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: conexão de WhatsApp desconhecida',
      motivo: 'Não foi possível identificar o tipo de conexão de WhatsApp da empresa.',
    },
  },
  modelo_nao_aprovado: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: modelo não aprovado na Meta',
      motivo: 'O modelo desta mensagem não estava aprovado na Meta na hora do envio.',
    },
  },
  variavel_sem_valor: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: faltou um dado da compra',
      motivo: 'A mensagem usa uma informação que esta compra não trouxe (por exemplo, o link do boleto), então não foi enviada com o campo em branco.',
    },
  },
  texto_vazio: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: mensagem vazia ou grande demais',
      motivo: 'Depois de preenchida, a mensagem ficou vazia ou passou do limite de 4096 caracteres.',
    },
  },
  snapshot_invalido: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: etapa com dados incompletos',
      motivo: 'A cópia desta etapa guardada no agendamento está incompleta. Fale com o suporte.',
    },
  },
  lead_inexistente: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: contato não encontrado',
      motivo: 'O contato desta mensagem não foi encontrado nesta empresa.',
    },
  },
  inscricao_inexistente: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: inscrição não encontrada',
      motivo: 'O vínculo entre o envio e a automação não foi encontrado. Fale com o suporte.',
    },
  },
  empresa_divergente: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: dados inconsistentes',
      motivo: 'O envio apontava para dados de outra empresa e foi barrado por segurança. Fale com o suporte.',
    },
  },
  motor_desligado: {
    cancelada: {
      grupo: 'bloqueada',
      situacao: 'Bloqueada: o motor de automações estava desligado',
      motivo: 'O motor de automações estava desligado para esta empresa na hora do envio.',
    },
  },
}

const VALID_BLOCK_CODES = new Set<string>(AUTOMATION_BLOCK_CODES)

// Derivada da tabela de rótulos para manter uma única fonte de verdade entre SQL e apresentação.
export const HISTORY_BLOCKED_CODES: readonly AutomationBlockCode[] = AUTOMATION_BLOCK_CODES.filter(
  code => HISTORY_CODE_LABELS[code].cancelada.grupo === 'bloqueada',
)

export const HISTORY_STOP_TIME_CODES: ReadonlySet<AutomationBlockCode> = new Set<AutomationBlockCode>([
  'pagou',
  'reembolso',
  'respondeu',
  'substituida',
  'regra_inativa',
  'opt_out',
  'opt_out_revisao',
])

const STOP_REASON_LABELS: Record<AutomationStopReason, string> = {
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

export function toBlockCode(value: string | null | undefined): AutomationBlockCode | null {
  if (typeof value !== 'string') return null
  if (!VALID_BLOCK_CODES.has(value)) return null
  return value as AutomationBlockCode
}

export interface DescribeJobInput {
  grupo: HistoryGrupo
  status: string | null
  deliveryStatus: string | null
  errorCode: string | null
  hasError: boolean
  stopReason: string | null
}

export interface DescribedJob {
  situacao: string
  motivo: string | null
  codigo: AutomationBlockCode | null
}

/**
 * Traduz a situação e o código estruturado de um envio para frases fixas em português.
 * Nunca recebe nem ecoa texto livre de erro do banco ou de provedor.
 */
export function describeJob(input: DescribeJobInput): DescribedJob {
  const codigo = toBlockCode(input.errorCode)
  const status = input.status ?? 'pending'

  if (input.grupo === 'agendada') {
    if (status === 'processing') {
      return { situacao: 'Enviando agora', motivo: null, codigo }
    }
    if (status !== 'pending') {
      return { situacao: 'Em andamento', motivo: null, codigo }
    }
    if (codigo !== null) {
      const adiada = HISTORY_CODE_LABELS[codigo].adiada
      if (adiada) {
        return { situacao: adiada.situacao, motivo: adiada.motivo, codigo }
      }
      return {
        situacao: 'Adiada: aguardando nova tentativa',
        motivo: 'O envio foi adiado e será tentado de novo.',
        codigo,
      }
    }
    if (input.hasError) {
      return {
        situacao: 'Adiada: aguardando nova tentativa',
        motivo: 'O envio foi adiado e será tentado de novo.',
        codigo: null,
      }
    }
    return { situacao: 'Agendada', motivo: null, codigo: null }
  }

  if (input.grupo === 'enviada') {
    if (status === 'sent_unconfirmed') {
      return {
        situacao: 'Enviada, sem confirmação',
        motivo: 'O WhatsApp aceitou o envio, mas a confirmação final não chegou.',
        codigo,
      }
    }
    if (input.deliveryStatus === 'delivered') {
      return { situacao: 'Enviada, entregue', motivo: null, codigo }
    }
    if (input.deliveryStatus === 'read') {
      return { situacao: 'Enviada, lida', motivo: null, codigo }
    }
    return { situacao: 'Enviada', motivo: null, codigo }
  }

  if (input.grupo === 'falha') {
    if (
      (status === 'sent' || status === 'sent_unconfirmed') &&
      input.deliveryStatus === 'failed'
    ) {
      return {
        situacao: 'Não entregue',
        motivo: 'O WhatsApp aceitou o envio, mas informou que a entrega falhou.',
        codigo,
      }
    }
    return {
      situacao: 'Falhou',
      motivo: 'O envio não foi concluído e não será tentado de novo.',
      codigo,
    }
  }

  if (codigo !== null) {
    const entry = HISTORY_CODE_LABELS[codigo].cancelada
    if (
      codigo === 'inscricao_encerrada' &&
      typeof input.stopReason === 'string' &&
      Object.prototype.hasOwnProperty.call(STOP_REASON_LABELS, input.stopReason)
    ) {
      const reasonLabel = STOP_REASON_LABELS[input.stopReason as AutomationStopReason]
      return {
        situacao: entry.situacao,
        motivo: `${entry.motivo} Motivo do encerramento: ${reasonLabel}.`,
        codigo,
      }
    }
    return { situacao: entry.situacao, motivo: entry.motivo, codigo }
  }

  return {
    situacao: 'Cancelada fora da automação',
    motivo: 'Esta mensagem foi cancelada por outro fluxo do SAC, fora desta automação.',
    codigo: null,
  }
}
