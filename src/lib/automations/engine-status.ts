import { AUTOMATION_EXCLUDED_COMPANY_SLUGS } from './constants'
import { isAutomationEngineEnabledFor } from './engine-flag'

// 'excluida' só aparece para slug listado em AUTOMATION_EXCLUDED_COMPANY_SLUGS (hoje vazia: nenhuma empresa é excluída por slug).
export type EngineStatus = 'ligado' | 'desligado' | 'excluida'

export function getEngineStatusForCompany(
  companyId: number,
  companySlug: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): EngineStatus {
  const slug = typeof companySlug === 'string' ? companySlug.trim().toLowerCase() : ''
  if (slug && AUTOMATION_EXCLUDED_COMPANY_SLUGS.some(item => item.toLowerCase() === slug)) {
    return 'excluida'
  }
  return isAutomationEngineEnabledFor(companyId, companySlug, env) ? 'ligado' : 'desligado'
}
