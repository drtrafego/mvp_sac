// Regras puras dos blocos do fluxo (Esperar + Mensagem ou Verificar compra). Sem React, sem banco.
import { isRecoveryTrigger, type AutomationTrigger } from './catalog'
import { MAX_AUTOMATION_STEPS, MAX_FLOW_STEPS } from './schemas'

export type AddBlockKind = 'modelo' | 'texto' | 'verificar'

export interface BlockLike {
  tipo: 'modelo' | 'texto' | 'verificar_compra'
}

export function isVerifyBlock(etapa: BlockLike): boolean {
  return etapa.tipo === 'verificar_compra'
}

export function countMessages(etapas: readonly BlockLike[]): number {
  return etapas.filter(etapa => !isVerifyBlock(etapa)).length
}

/** Número da mensagem entre as mensagens (1, 2, 3...). null quando o bloco é "Verificar compra". */
export function messageNumber(etapas: readonly BlockLike[], index: number): number | null {
  const etapa = etapas[index]
  if (!etapa || isVerifyBlock(etapa)) return null
  let numero = 0
  for (let i = 0; i <= index; i++) {
    if (!isVerifyBlock(etapas[i])) numero += 1
  }
  return numero
}

/** Rótulo do bloco para tela e leitor de tela: "Mensagem 2", "Verificar compra" ou "Verificar compra 2". */
export function blockLabel(etapas: readonly BlockLike[], index: number): string {
  const etapa = etapas[index]
  if (!etapa) return 'Bloco'
  const numero = messageNumber(etapas, index)
  if (numero !== null) return `Mensagem ${numero}`
  const totalVerificacoes = etapas.filter(isVerifyBlock).length
  if (totalVerificacoes <= 1) return 'Verificar compra'
  let posicao = 0
  for (let i = 0; i <= index; i++) {
    if (isVerifyBlock(etapas[i])) posicao += 1
  }
  return `Verificar compra ${posicao}`
}

export interface AllowedBlockKinds {
  mensagem: boolean
  verificar: boolean
  motivoMensagem: string | null
  motivoVerificar: string | null
}

/**
 * O que o botão "+" pode oferecer agora.
 * - Total de blocos no máximo MAX_FLOW_STEPS (12) e mensagens no máximo MAX_AUTOMATION_STEPS (8).
 * - "Verificar compra" só é oferecido em gatilho de recuperação (boleto, Pix, carrinho): em compra aprovada
 *   a pessoa já pagou, o bloco não teria o que conferir.
 */
export function allowedBlockKinds(
  etapas: readonly BlockLike[],
  evento: AutomationTrigger,
): AllowedBlockKinds {
  const cheio = etapas.length >= MAX_FLOW_STEPS
  const mensagensNoLimite = countMessages(etapas) >= MAX_AUTOMATION_STEPS
  const recuperacao = isRecoveryTrigger(evento)
  return {
    mensagem: !cheio && !mensagensNoLimite,
    verificar: !cheio && recuperacao,
    motivoMensagem: cheio
      ? `Limite de ${MAX_FLOW_STEPS} blocos atingido.`
      : mensagensNoLimite
        ? `Limite de ${MAX_AUTOMATION_STEPS} mensagens atingido.`
        : null,
    motivoVerificar: cheio
      ? `Limite de ${MAX_FLOW_STEPS} blocos atingido.`
      : recuperacao
        ? null
        : 'Verificar compra só serve em lembretes de pagamento.',
  }
}

export function canAddBlock(
  etapas: readonly BlockLike[],
  tipo: AddBlockKind,
  evento: AutomationTrigger,
): boolean {
  const permitidos = allowedBlockKinds(etapas, evento)
  return tipo === 'verificar' ? permitidos.verificar : permitidos.mensagem
}
