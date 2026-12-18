// Modo CRM (pedido do Gastão, 17/12/2026): visão alternativa mais simples,
// parecida com o CRM antigo (crm.casaldotrafego.com), pra empresas já
// acostumadas àquele layout. Igual à Tela inicial (home-layout.ts): escolha
// MANUAL em Configurações, nunca decidida por slug/tipo de empresa.
// Alternável, não exclusivo (confirmado pelo Gastão): o mesmo login continua
// vendo o SAC completo quando o modo é desligado de volta.

export type Experience = 'crm'

export function isExperience(value: unknown): value is Experience {
  return value === 'crm'
}

/** Valor vindo do banco: qualquer coisa que não seja um modo conhecido vira SAC completo (nulo). */
export function experienceFromRow(value: unknown): Experience | null {
  return isExperience(value) ? value : null
}
