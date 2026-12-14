import { canonicalUazapiPhone } from '@/lib/whatsapp/uazapi-phone'

/**
 * Devolve a grafia numérica alternativa (com ou sem o nono dígito, excluindo
 * `inboundPhone`) exclusivamente para celulares brasileiros com DDI 55:
 * - 13 dígitos: 55 + DDD válido + 9 + 8 dígitos (assinante iniciado em 6-9) → [12 dígitos]
 * - 12 dígitos: 55 + DDD válido + 8 dígitos (assinante iniciado em 6-9)     → [13 dígitos]
 *
 * Reutiliza `canonicalUazapiPhone` (que valida os DDDs brasileiros via
 * `normalizeImportedPhone`) sem alterar helpers existentes. Não gera nem aceita
 * variantes nacionais sem DDI 55 (evitando colisão com DDIs internacionais como
 * Singapura 65 + 8 dígitos) e rejeita fixos (assinante fora de 6-9), DDDs
 * inválidos, números internacionais e identificadores não numéricos (email:, ig_).
 */
export function brazilianMobilePhoneAlternatives(inboundPhone: string): string[] {
  if (!/^55\d{10,11}$/.test(inboundPhone)) return []

  const isMobile13 = inboundPhone.length === 13 && inboundPhone[4] === '9' && /[6-9]/.test(inboundPhone[5])
  const isMobile12 = inboundPhone.length === 12 && /[6-9]/.test(inboundPhone[4])
  if (!isMobile13 && !isMobile12) return []

  const canonical = canonicalUazapiPhone(inboundPhone)
  if (!canonical || canonical.length !== 13 || !canonical.startsWith('55') || canonical[4] !== '9' || !/[6-9]/.test(canonical[5])) {
    return []
  }

  const withoutNinthDigit = `55${canonical.slice(2, 4)}${canonical.slice(5)}`
  return inboundPhone === canonical ? [withoutNinthDigit] : [canonical]
}
