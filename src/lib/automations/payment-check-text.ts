// Texto da conferência de pagamento mostrada na tela (fatia 10, decisão D1 do dono em 05/12/2026:
// "Boleto. Espera 30 minutos, verifica."). É só exibição: quem confere de verdade é o portão 7 do despacho.
import { isRecoveryTrigger, type AutomationTrigger } from './catalog'
import { formatDurationPtBr } from './mapping'

// Segunda frase isolada: o dono disse "se pagou, manda" de um jeito que pode ser o contrário (ver C0 do projeto).
export const PAYMENT_CHECK_OUTCOME_TEXT = 'Se pagou, não envia nada.'

/**
 * Frase mostrada no bloco de espera SÓ quando a opção visível "Parar quando a pessoa pagar" está ligada (fatia 11).
 * Sem o piso de 30 minutos: a espera é a que o dono escolheu. Nula quando o gatilho não é de lembrete de pagamento.
 */
export function getPaymentCheckSentence(
  evento: AutomationTrigger,
  minutosDesdeEvento: number,
): string | null {
  if (!isRecoveryTrigger(evento)) return null
  return `Espera ${formatDurationPtBr(minutosDesdeEvento)} e confere se já pagou antes de enviar. ${PAYMENT_CHECK_OUTCOME_TEXT}`
}
