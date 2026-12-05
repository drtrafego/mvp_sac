// Validação do fluxo em GRAFO (fatia 12). Módulo PURO. Junta três coisas, todas com texto em português simples:
//  1. as conferências por mensagem que o v1 já faz (modelo aprovado, variável, texto vazio), rodadas sobre o "fluxo de espelho";
//  2. as conferências do quadro (bloco solto, espera sem destino, pergunta sem saída, tag vazia, caminho passando de 30 dias);
//  3. nada de erro novo para quem só usa fila: em fila, validateFlow responde exatamente como antes (este arquivo não é chamado).
import { isRecoveryTrigger } from './catalog'
import { checkStructure, validateGraphContent, type Graph } from './flow-graph'
import type { FlowSave } from './schemas'
import { validateFlow, type Problema, type ValidateFlowContext } from './validate'

// No grafo o tempo mora nos blocos de espera, então estes dois avisos do v1 (que olham o tempo relativo entre duas linhas do espelho)
// não fazem sentido e são descartados.
const CODIGOS_DO_V1_SEM_SENTIDO_NO_GRAFO = new Set<string>(['ESPERA_CURTA', 'PRIMEIRA_ESPERA_CURTA'])

export function validateGraphFlow(
  grafo: Graph,
  fluxoDeEspelho: FlowSave,
  ctx: ValidateFlowContext,
  modo: 'editor' | 'ativacao' = 'editor',
): Problema[] {
  const problemas: Problema[] = []

  for (const item of checkStructure(grafo)) {
    problemas.push({
      codigo: 'GRAFO_ESTRUTURA',
      gravidade: 'erro',
      bloco: item.bloco ?? 'gatilho',
      mensagem: item.mensagem,
    })
  }

  for (const problema of validateFlow(fluxoDeEspelho, ctx, modo)) {
    if (CODIGOS_DO_V1_SEM_SENTIDO_NO_GRAFO.has(problema.codigo)) continue
    problemas.push(problema)
  }

  const recuperacao = isRecoveryTrigger(fluxoDeEspelho.gatilho.evento)
  for (const item of validateGraphContent(grafo, { recuperacao, pararAoResponder: fluxoDeEspelho.regras.pararQuando.resposta, pararAoPagar: fluxoDeEspelho.regras.pararQuando.pagamento })) {
    problemas.push({
      codigo: item.codigo,
      gravidade: item.gravidade,
      bloco: item.bloco,
      ...(item.campo ? { campo: item.campo } : {}),
      mensagem: item.mensagem,
    })
  }

  const vistos = new Set<string>()
  return problemas.filter(problema => {
    const chave = `${problema.codigo}|${problema.bloco}|${problema.campo ?? ''}|${problema.mensagem}`
    if (vistos.has(chave)) return false
    vistos.add(chave)
    return true
  })
}
