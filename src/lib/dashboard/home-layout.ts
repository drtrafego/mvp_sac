// Tela inicial (Início) escolhida por empresa em Configurações. Sem importações: o painel de Configurações (cliente) e a
// rota de settings (servidor) usam esta mesma definição. A escolha é MANUAL (ordem do Gastão, 05/12/2026: "vamos colocar nas
// configurações pra gente selecionar qual vai ser a primeira função da pessoa, senão vai dar ruim"). Nunca se decide por
// slug, por tipo de empresa nem por dado do banco.

export type HomeLayout = 'atendimento' | 'vendas'

export const HOME_LAYOUTS: readonly HomeLayout[] = ['atendimento', 'vendas']

export interface HomeLayoutOption {
  /** null = "Padrão atual": a primeira tela de sempre. */
  value: HomeLayout | null
  title: string
  description: string
}

export const HOME_LAYOUT_OPTIONS: readonly HomeLayoutOption[] = [
  { value: 'atendimento', title: 'Atendimento', description: 'Quem espera resposta e conversas' },
  { value: 'vendas', title: 'Vendas por checkout', description: 'Boletos, compras e valor recuperado' },
  { value: null, title: 'Padrão atual', description: 'A primeira tela de sempre, com todos os números' },
]

export function isHomeLayout(value: unknown): value is HomeLayout {
  return value === 'atendimento' || value === 'vendas'
}

/** Valor vindo do banco: qualquer coisa que não seja um desenho conhecido vira o padrão atual (nulo). */
export function homeLayoutFromRow(value: unknown): HomeLayout | null {
  return isHomeLayout(value) ? value : null
}

/**
 * Valor vindo de um corpo de requisição. Só 'atendimento', 'vendas' ou null são aceitos; qualquer outro texto,
 * número ou objeto é recusado (nada de gravar lixo nem de "corrigir" em silêncio).
 */
export function parseHomeLayoutInput(value: unknown): HomeLayout | null {
  if (value === null || isHomeLayout(value)) return value
  throw new TypeError('A tela inicial escolhida não existe.')
}
