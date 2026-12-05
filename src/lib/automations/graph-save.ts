// Salvamento do GRAFO (fatia 12). Módulo PURO: transforma o que o editor mandou (quadro + conteúdo dos blocos) em duas coisas que o
// repositório grava numa instrução SQL só: (1) o "fluxo linear de espelho" (FlowSave) que o resto do sistema já entende e (2) o grafo.
//
// Duas formas de persistir (decisão D-G1, a mais barata e segura):
//   FILA   o quadro é uma fila (gatilho, esperas, mensagens, verificações com "Sim" vazio). Grava flow_schema_version = 1 e o motor v1,
//          já provado em produção, roda como sempre. O grafo guarda só as posições.
//   GRAFO  qualquer outra coisa (pergunta, "Sim" levando a outro bloco, junção, bloco solto). Grava flow_schema_version = 2 e o motor
//          de grafo roda.
import { z } from 'zod'
import {
  FlowSaveSchema,
  MAX_AUTOMATION_STEPS,
  MAX_FLOW_STEPS,
  type FlowSave,
  type Step,
} from './schemas'
import {
  GATILHO_KEY,
  GRAPH_LIMITS,
  GraphSchema,
  asChain,
  checkStructure,
  projectBlocks,
  type Graph,
} from './flow-graph'

/**
 * Corpo do PUT quando o editor é o de grafo: o mesmo corpo do FlowSave (revisão, nome, gatilho, regras, etapas com o CONTEÚDO de cada
 * mensagem e verificação) mais `grafo`. O `esperarMinutos` das etapas é ignorado: quem manda no tempo são os blocos de espera do grafo.
 */
export const FlowSaveV2Schema = FlowSaveSchema.innerType()
  .extend({ grafo: GraphSchema })
  .superRefine((flow, ctx) => {
    const vistos = new Set<string>()
    for (let i = 0; i < flow.etapas.length; i++) {
      const chave = flow.etapas[i].chave
      if (vistos.has(chave)) {
        ctx.addIssue({ code: 'custom', message: 'Chave da etapa repetida.', path: ['etapas', i, 'chave'] })
      }
      vistos.add(chave)
    }
    const mensagens = flow.etapas.filter(etapa => etapa.tipo !== 'verificar_compra').length
    if (mensagens > MAX_AUTOMATION_STEPS) {
      ctx.addIssue({ code: 'custom', message: 'No máximo 8 mensagens por automação.', path: ['etapas'] })
    }
  })

export type FlowSaveV2 = z.infer<typeof FlowSaveV2Schema>

/** Linha de automation_steps para os blocos de pergunta (o repositório junta com as linhas que o v1 já sabe montar). */
export interface ConditionRowPayload {
  step_key: string
  position: number
  delay_minutes: number
  message_type: 'condition'
  template_name: null
  template_language: null
  template_variables_map: Record<string, never>
  template_snapshot: null
  content: string
  is_active: true
}

export interface GraphSaveExtra {
  grafo: Graph
  /** 1 = fila (motor v1); 2 = grafo (motor de grafo). */
  schemaVersion: 1 | 2
  linhasCondicao: ConditionRowPayload[]
}

export type GraphSavePlan =
  | { ok: true; flow: FlowSave; extra: GraphSaveExtra }
  | { ok: false; erros: string[] }

/** Conteúdo guardado em automation_steps.content de uma pergunta (a configuração que o despacho copia para o snapshot do job). */
export function conditionContent(condicao: { tipo: 'respondeu' | 'tem_tag'; tag: string | null }): string {
  return JSON.stringify({ tipo: condicao.tipo, tag: condicao.tipo === 'tem_tag' ? (condicao.tag ?? '').trim() : null })
}

export function planGraphSave(input: FlowSaveV2): GraphSavePlan {
  const grafo = input.grafo
  const estrutura = checkStructure(grafo)
  if (estrutura.length > 0) return { ok: false, erros: estrutura.map(item => item.mensagem) }

  const porChave = new Map<string, Step>(input.etapas.map(etapa => [etapa.chave, etapa]))
  const blocosDeConteudo = grafo.nos.filter(no => no.tipo === 'mensagem' || no.tipo === 'verificar_compra')

  // O quadro e o conteúdo precisam descrever os mesmos blocos, do mesmo tipo.
  const erros: string[] = []
  for (const no of blocosDeConteudo) {
    const etapa = porChave.get(no.chave)
    if (!etapa) {
      erros.push('Há um bloco no quadro sem o conteúdo dele. Recarregue a página e tente de novo.')
      break
    }
    const ehVerificacao = etapa.tipo === 'verificar_compra'
    if (ehVerificacao !== (no.tipo === 'verificar_compra')) {
      erros.push('O tipo de um bloco mudou entre o quadro e o conteúdo. Recarregue a página e tente de novo.')
      break
    }
  }
  const chavesDoQuadro = new Set(blocosDeConteudo.map(no => no.chave))
  if (input.etapas.some(etapa => !chavesDoQuadro.has(etapa.chave))) {
    erros.push('Há conteúdo de um bloco que não está no quadro. Recarregue a página e tente de novo.')
  }
  if (erros.length > 0) return { ok: false, erros }

  const cadeia = asChain(grafo)
  if (cadeia) {
    const etapas = cadeia.map<Step>(passo => {
      const etapa = porChave.get(passo.chave) as Step
      return { ...etapa, esperarMinutos: passo.esperarMinutos, ativo: true }
    })
    return {
      ok: true,
      flow: { revisao: input.revisao, nome: input.nome, gatilho: input.gatilho, regras: input.regras, etapas },
      extra: { grafo, schemaVersion: 1, linhasCondicao: [] },
    }
  }

  const blocos = projectBlocks(grafo)
  const linhasConteudo = blocos.filter(bloco => bloco.tipo !== 'condicao')
  const etapas: Step[] = []
  let anterior = 0
  for (const bloco of linhasConteudo) {
    const atraso = Math.min(bloco.atrasoMinutos, GRAPH_LIMITS.maxMinutosPorCaminho)
    const etapa = porChave.get(bloco.chave) as Step
    etapas.push({ ...etapa, esperarMinutos: Math.max(0, atraso - anterior), ativo: true })
    anterior = Math.max(anterior, atraso)
  }

  const linhasCondicao: ConditionRowPayload[] = []
  for (const bloco of blocos) {
    if (bloco.tipo !== 'condicao') continue
    const no = grafo.nos.find(item => item.chave === bloco.chave)
    if (!no?.condicao) continue
    linhasCondicao.push({
      step_key: bloco.chave,
      position: etapas.length + linhasCondicao.length + 1,
      delay_minutes: Math.min(bloco.atrasoMinutos, GRAPH_LIMITS.maxMinutosPorCaminho),
      message_type: 'condition',
      template_name: null,
      template_language: null,
      template_variables_map: {},
      template_snapshot: null,
      content: conditionContent(no.condicao),
      is_active: true,
    })
  }

  if (etapas.length + linhasCondicao.length > MAX_FLOW_STEPS) {
    return { ok: false, erros: [`No máximo ${MAX_FLOW_STEPS} blocos de mensagem, verificação ou pergunta.`] }
  }

  return {
    ok: true,
    flow: { revisao: input.revisao, nome: input.nome, gatilho: input.gatilho, regras: input.regras, etapas },
    extra: { grafo, schemaVersion: 2, linhasCondicao },
  }
}

export { GATILHO_KEY }
