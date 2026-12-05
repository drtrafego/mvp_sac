// Texto da conferência de pagamento mostrada na tela (fatia 10, decisão D1 do dono em 05/12/2026:
// "Boleto. Espera 30 minutos, verifica."). É só exibição: quem confere de verdade é o portão 7 do despacho.
import { isRecoveryTrigger, type AutomationTrigger } from './catalog'
import { MIN_FIRST_RECOVERY_DELAY_MINUTES } from './constants'
import { formatDurationPtBr } from './mapping'

// Segunda frase isolada: o dono disse "se pagou, manda" de um jeito que pode ser o contrário (ver C0 do projeto).
export const PAYMENT_CHECK_OUTCOME_TEXT = 'Se pagou, não envia nada.'

/**
 * Frase do bloco "espera N minutos e verifica se já pagou". Nula quando o gatilho não é de lembrete de pagamento.
 * A primeira etapa ativa nunca espera menos que o piso de 30 minutos (mesma regra do planStepSchedule).
 */
export function getPaymentCheckSentence(
  evento: AutomationTrigger,
  minutosDesdeEvento: number,
  ehPrimeiraEtapa: boolean,
): string | null {
  if (!isRecoveryTrigger(evento)) return null
  const minutos = ehPrimeiraEtapa
    ? Math.max(minutosDesdeEvento, MIN_FIRST_RECOVERY_DELAY_MINUTES)
    : minutosDesdeEvento
  return `Espera ${formatDurationPtBr(minutos)} e verifica se já pagou. ${PAYMENT_CHECK_OUTCOME_TEXT}`
}
