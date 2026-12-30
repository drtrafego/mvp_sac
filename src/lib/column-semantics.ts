// Significado de coluna do Pipeline, fonte única (paridade com o CRM antigo,
// crm-unico/src/lib/column-semantics.ts, e pedido do Gastão de 30/12/2026:
// "todos os clientes tinham uma aba de fechamento ... no SAC tem que ter também").
//
// O título da coluna é livre por empresa ("Fechado", "CONTRATO FECHADO",
// "FECHOU CONTRATO", "Fechamento", "Atendimento finalizado sem sucesso"). Não
// existe campo de tipo, então o significado é inferido do texto, igual ao CRM
// antigo. Quem decide ganho/perda no Analytics de leads, no Calendário e no
// evento de Fechamento ao Meta/GA4 passa por aqui. O Dashboard, a tela Origens e
// a API v1 de analytics (lib/dashboard/lead-stats.ts, `dashboardWonStageIds`)
// também: os ids de título SOMAM à lista fixa por modelo de negócio ('fechado',
// 'contrato_fechado'), só nos modelos agência e infoproduto; Gramado e Dr. Lucas
// têm funil próprio e não mudam. A tela Início nova (home-data.ts) não mostra
// ganho; sua única lista fixa só tira boleto fechado da fila de boletos.
//
// Módulo PURO: sem banco, sem React. Pode ser importado por qualquer lugar.
import { DEFAULT_PIPELINE_COLUMNS } from '@/lib/pipeline-columns-update'

/** Minúsculas, sem acento e sem espaço nas pontas, para comparar texto livre. */
export function normalizeColumnText(title: string | null | undefined): string {
  return (title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

// Copiado de crm-unico/src/lib/column-semantics.ts, sem alterar a lógica (acréscimos do SAC: WON_EXACT e NAO_E_FECHAMENTO).
const NEGACAO = /\bnao\b|\bnunca\b|\bperdeu\b|\bdesistiu\b|\brecusou\b|\bdeclinou\b|\bsem\s+(retorno|resposta|interesse|contato|sucesso|fechamento|perfil|condicoes|dinheiro)\b/
const PERDA = /(perdid|perda|lost|arquivad|desqualificad|cancelad|descartad|declinad|recusad|churn|inativ)/
const GANHO = /(fechad|fechou|won|ganh|vendid|venda|contrato|sucesso|convertid|assinad)/
const WON_EXACT = /^fechamentos?$/
const AGENDAMENTO = /(call|agenda|reuni|video|demonstra|consulta|diagn|marcad|meeting)/
// Acréscimo do SAC (o CRM antigo não tinha): títulos de espera ou envio que citam
// "contrato" mas não são fechamento ("Contrato Enviado", "Aguardando Contrato",
// "Contrato em elaboração", "Pós-venda"). Errar para menos aqui só deixa de
// enviar; errar para mais mandaria uma conversão falsa ao pixel.
const NAO_E_FECHAMENTO = /(enviad|aguard|elabor|minuta|rascunho|pendente|pos[\s-]*venda|negociac|em andamento|sem\s+contrato)/

/** Coluna de negócio ganho pelo título ("Fechado", "Contrato Assinado", "Venda"). */
export function isWonColumnTitle(title: string | null | undefined): boolean {
  const t = normalizeColumnText(title)
  // Acréscimo do SAC: a coluna padrão se chama "Fechamento". Só o título EXATO conta: "Reunião de fechamento",
  // "Em fechamento" ou "Previsão de fechamento" são etapas anteriores ao ganho e não podem disparar conversão.
  if (WON_EXACT.test(t)) return true
  return GANHO.test(t) && !PERDA.test(t) && !NEGACAO.test(t) && !NAO_E_FECHAMENTO.test(t)
}

/** Coluna de negócio perdido ("Perdido", "Não Retornou", "Sem Resposta"), critério do CRM antigo. */
export function isLostColumnTitle(title: string | null | undefined): boolean {
  const t = normalizeColumnText(title)
  return PERDA.test(t) || NEGACAO.test(t)
}

/** Perda explícita (Perdido, Desqualificado, Cancelado...), sem as negações ambíguas ("Sem resposta", "Não atendeu"), que seguem com retorno marcado. */
export function isHardLostColumnTitle(title: string | null | undefined): boolean {
  return PERDA.test(normalizeColumnText(title))
}

/** Coluna de marco de agendamento ("Consulta Agendada", "Reunião", "Call"). */
export function isSchedulingColumnTitle(title: string | null | undefined): boolean {
  const t = normalizeColumnText(title)
  return AGENDAMENTO.test(t) && !PERDA.test(t) && !NEGACAO.test(t)
}

const DEFAULT_LABELS: Record<string, string> = Object.fromEntries(DEFAULT_PIPELINE_COLUMNS.map(column => [column.id, column.label]))

/** Rótulo da etapa: o da coluna da empresa (settings.pipeline_columns) ou o do pipeline padrão. */
export function pipelineStageTitle(stageId: string, columns: unknown): string {
  if (Array.isArray(columns)) {
    const column = columns.find(c => c && typeof c === 'object' && (c as { id?: unknown }).id === stageId) as { label?: unknown } | undefined
    if (column && typeof column.label === 'string' && column.label.trim()) return column.label.trim().slice(0, 60)
  }
  return DEFAULT_LABELS[stageId] ?? stageId.slice(0, 60)
}

/**
 * Etapa de fechamento do SAC: o id nativo `fechado` (pipeline padrão, rótulo
 * "Fechamento") ou uma coluna cujo título o CRM antigo classificaria como ganho.
 */
export function isClosedPipelineStage(stage: string | null | undefined, columns: unknown): boolean {
  if (!stage) return false
  const label = pipelineStageTitle(stage, columns)
  if (stage === 'fechado') {
    // Id nativo do pipeline padrão (rótulo "Fechamento"); um rótulo renomeado
    // para outra coisa ("Atendimento Finalizado") deixa de valer.
    const t = normalizeColumnText(label)
    return t === 'fechamento' || t === 'fechado' || isWonColumnTitle(label)
  }
  return isWonColumnTitle(label)
}

/** Etapa de perda: ids nativos de perda ou coluna cujo título o CRM antigo classificaria como perda. */
export function isLostPipelineStage(stage: string | null | undefined, columns: unknown): boolean {
  if (!stage) return false
  if (stage === 'perdido' || stage === 'cancelado') return true
  return isLostColumnTitle(pipelineStageTitle(stage, columns))
}

/** Etapa de agendamento (Consulta/Call/Reunião agendada): id nativo `agendado` ou título de agendamento. */
export function isSchedulingPipelineStage(stage: string | null | undefined, columns: unknown): boolean {
  if (!stage) return false
  if (stage === 'agendado' || stage === 'compareceu') return true
  return isSchedulingColumnTitle(pipelineStageTitle(stage, columns))
}
