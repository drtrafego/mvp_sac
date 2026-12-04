import { normalizeImportedPhone } from '@/lib/import-phone'

/**
 * Forma única do telefone vindo da UazAPI, usada pela importação da agenda E pelo
 * webhook de entrada. Sem isso a mesma pessoa vira dois leads: contas antigas do
 * WhatsApp entregam JID brasileiro de 12 dígitos (sem o 9) e a importação
 * acrescentava o 9 enquanto o webhook gravava o número cru.
 *
 * - celular brasileiro de 12 dígitos ganha o 9 (55 + DDD + 9 + 8 dígitos);
 * - fixo brasileiro (assinante começando em 2 a 5) devolve null: não tem WhatsApp;
 * - número de outro país: só dígitos, 8 a 15.
 */
export function canonicalUazapiPhone(digits: string): string | null {
  if (!/^\d+$/.test(digits)) return null
  if (digits.startsWith('55') && digits.length === 12 && !/[6-9]/.test(digits[4])) return null
  const normalized = normalizeImportedPhone(`+${digits}`)
  return normalized.ok ? normalized.phone : null
}

/**
 * Formas sob as quais um celular brasileiro pode já existir gravado (com e sem o 9).
 * Aceita qualquer das duas entradas: 55 + DDD + 9 + 8 dígitos (13) ou 55 + DDD + 8 dígitos (12);
 * o assinante tem de começar em 6 a 9 (fixo não tem a forma alternativa).
 */
export function phoneLookupVariants(phone: string): string[] {
  if (phone.length === 13 && phone.startsWith('55') && phone[4] === '9' && /[6-9]/.test(phone[5])) {
    return [phone, `${phone.slice(0, 4)}${phone.slice(5)}`]
  }
  if (phone.length === 12 && phone.startsWith('55') && /[6-9]/.test(phone[4])) {
    return [phone, `${phone.slice(0, 4)}9${phone.slice(4)}`]
  }
  return [phone]
}
