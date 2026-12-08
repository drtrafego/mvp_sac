import {
  AUTOMATION_ENGINE_COMPANIES_ENV,
  AUTOMATION_EXCLUDED_COMPANY_SLUGS,
} from './constants'

const POSITIVE_INT_REGEX = /^[1-9]\d*$/
const MAX_PG_INT = 2147483647

// Lê a lista a cada chamada (e não uma cópia feita ao carregar o módulo) para ficar sempre igual ao que engine-status.ts enxerga.
function isExcludedSlug(normalizedSlug: string): boolean {
  return AUTOMATION_EXCLUDED_COMPANY_SLUGS.some(item => item.toLowerCase() === normalizedSlug)
}

/**
 * Lê e valida a lista de IDs da variável AUTOMATION_ENGINE_COMPANY_IDS.
 *
 * Falha fechada:
 * - ausente ou vazia -> conjunto vazio (motor desligado para todas as empresas)
 * - qualquer item inválido (incluindo "*", texto, zero, negativo ou vírgula vazia) -> null (desliga para todos)
 */
export function parseAutomationEngineCompanyIds(
  raw: string | undefined,
): ReadonlySet<number> | null {
  if (raw === undefined) return new Set<number>()
  const trimmed = raw.trim()
  if (trimmed === '') return new Set<number>()

  const ids = new Set<number>()
  for (const part of trimmed.split(',')) {
    const token = part.trim()
    // Rejeita qualquer token fora de inteiro positivo estrito para evitar liberar empresas por engano.
    if (!POSITIVE_INT_REGEX.test(token)) return null
    const parsed = Number(token)
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_PG_INT) return null
    ids.add(parsed)
  }

  return ids
}

/**
 * Decide se o motor das Automações de venda está ligado para uma empresa específica.
 * Chamada na primeira linha de cada ponto de entrada para garantir zero consultas quando desligado.
 */
export function isAutomationEngineEnabledFor(
  companyId: number,
  companySlug: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!Number.isInteger(companyId) || companyId <= 0) return false

  // Trava permanente em código para empresas isoladas (AUTOMATION_EXCLUDED_COMPANY_SLUGS, hoje vazia), mesmo se o ID estiver na variável.
  // Sem slug conhecido não dá para saber se a empresa é a isolada: falha fechada (quem chama sempre informa o slug).
  const normalizedSlug = typeof companySlug === 'string' ? companySlug.trim().toLowerCase() : ''
  if (!normalizedSlug || isExcludedSlug(normalizedSlug)) return false

  const enabledIds = parseAutomationEngineCompanyIds(env[AUTOMATION_ENGINE_COMPANIES_ENV])
  if (!enabledIds) return false

  return enabledIds.has(companyId)
}
