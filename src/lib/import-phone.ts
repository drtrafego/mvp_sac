/**
 * Normalização de telefones recebidos pela importação CSV.
 *
 * A normalização global precisa continuar tolerante para integrações legadas.
 * O CSV, porém, não pode transformar um DDI internacional sem `+` em um
 * telefone brasileiro. Aqui só aceitamos sem `+` o formato brasileiro que é
 * reconhecível pelo DDD e pelo padrão do número; os demais precisam declarar
 * o DDI explicitamente.
 */

const BRAZILIAN_AREA_CODES = new Set([
  '11', '12', '13', '14', '15', '16', '17', '18', '19',
  '21', '22', '24', '27', '28',
  '31', '32', '33', '34', '35', '37', '38',
  '41', '42', '43', '44', '45', '46', '47', '48', '49',
  '51', '53', '54', '55',
  '61', '62', '63', '64', '65', '66', '67', '68', '69',
  '71', '73', '74', '75', '77', '79',
  '81', '82', '83', '84', '85', '86', '87', '88', '89',
  '91', '92', '93', '94', '95', '96', '97', '98', '99',
])

const INTERNATIONAL_PHONE_GUIDANCE = 'Use um telefone brasileiro com DDD ou, para outros países, o formato +DDI (por exemplo, +351...)'

export type ImportedPhoneResult =
  | { ok: true; phone: string }
  | { ok: false; error: string }

function normalizeBrazilianDigits(digits: string): string | null {
  const local = digits.startsWith('55') ? digits.slice(2) : digits
  const areaCode = local.slice(0, 2)
  if (!BRAZILIAN_AREA_CODES.has(areaCode)) return null

  if (local.length === 10) {
    return `55${areaCode}9${local.slice(2)}`
  }

  if (local.length === 11 && local[2] === '9') {
    return `55${local}`
  }

  return null
}

export function normalizeImportedPhone(raw: string | null | undefined): ImportedPhoneResult {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: `Telefone vazio. ${INTERNATIONAL_PHONE_GUIDANCE}.` }
  }

  const trimmed = raw.trim()
  const hasExplicitCountryCode = trimmed.startsWith('+')
  const digits = trimmed.replace(/\D/g, '')
  if (!digits) {
    return { ok: false, error: `Telefone inválido. ${INTERNATIONAL_PHONE_GUIDANCE}.` }
  }

  if (hasExplicitCountryCode) {
    if (digits.startsWith('55')) {
      const brazilian = normalizeBrazilianDigits(digits)
      return brazilian
        ? { ok: true, phone: brazilian }
        : { ok: false, error: 'Telefone brasileiro com +55 inválido: confira DDD e quantidade de dígitos.' }
    }

    // Não há como validar operadora ou existência do número aqui; validamos
    // apenas o limite estrutural do E.164 e preservamos o DDI informado.
    if (digits.length < 8 || digits.length > 15) {
      return { ok: false, error: `Telefone internacional fora do limite do formato E.164. ${INTERNATIONAL_PHONE_GUIDANCE}.` }
    }
    return { ok: true, phone: digits }
  }

  let withoutDialingPrefix = digits
  while (withoutDialingPrefix.startsWith('0')) {
    withoutDialingPrefix = withoutDialingPrefix.slice(1)
  }

  const brazilian = normalizeBrazilianDigits(withoutDialingPrefix)
  if (brazilian) return { ok: true, phone: brazilian }

  return {
    ok: false,
    error: `Telefone sem DDI não foi reconhecido como brasileiro. ${INTERNATIONAL_PHONE_GUIDANCE}.`,
  }
}
