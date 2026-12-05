import type { TemplateLead } from '@/lib/lead-template-variables'
import type { AutomationPlatform, AutomationTrigger } from './catalog'

const DAY_MS = 24 * 60 * 60 * 1000

export interface PlatformExampleGapRule {
  zeroBoletoExpiry: boolean
  zeroCheckoutUrl: boolean
  keepCheckoutUrlOnTriggers?: readonly AutomationTrigger[]
}

export const EXAMPLE_TRANSACTION_ID_BY_PLATFORM: Record<AutomationPlatform, string> = {
  hotmart: 'HP00000000000',
  kiwify: 'KW00000000000',
  greenn: 'GR00000000000',
  zouti: 'ZT00000000000',
  api_propria: 'AP00000000000',
}

/**
 * Campos que cada plataforma não manda hoje (conservador), zerados na prévia e na simulação
 * para refletir o que o cliente realmente receberá quando a plataforma é informada.
 */
export const PLATFORM_EXAMPLE_GAPS: Record<
  AutomationPlatform | 'qualquer',
  PlatformExampleGapRule
> = {
  hotmart: {
    zeroBoletoExpiry: true,
    zeroCheckoutUrl: true,
  },
  kiwify: {
    zeroBoletoExpiry: true,
    zeroCheckoutUrl: true,
    keepCheckoutUrlOnTriggers: ['carrinho_abandonado'],
  },
  greenn: {
    zeroBoletoExpiry: true,
    zeroCheckoutUrl: true,
  },
  zouti: {
    zeroBoletoExpiry: true,
    zeroCheckoutUrl: true,
  },
  api_propria: {
    zeroBoletoExpiry: false,
    zeroCheckoutUrl: false,
  },
  qualquer: {
    zeroBoletoExpiry: true,
    zeroCheckoutUrl: true,
  },
}

const RECOVERY_EVENT_TYPE_BY_TRIGGER: Record<AutomationTrigger, string | null> = {
  boleto_gerado: 'boleto',
  pix_gerado: 'pix',
  carrinho_abandonado: 'carrinho_abandonado',
  cartao_recusado: 'cartao_recusado',
  compra_aprovada: 'compra_aprovada',
  compra_cancelada: null,
}

export interface RecoveryLeadPreviewSource {
  name?: string | null
  email?: string | null
  phone?: string | null
  cpfCnpj?: string | null
  city?: string | null
  state?: string | null
  productName?: string | null
  productValue?: number | string | null
  transactionId?: string | null
  paymentType?: string | null
  installments?: number | string | null
  boletoCode?: string | null
  boletoUrl?: string | null
  boletoExpiry?: Date | string | null
  pixCode?: string | null
  pixExpiry?: Date | string | null
  checkoutUrl?: string | null
  affiliateCode?: string | null
}

/**
 * Converte um gatilho de automação no event_type usado pela tabela recovery_leads.
 * compra_cancelada retorna null porque sempre usa dados fictícios na prévia.
 */
export function triggerToRecoveryEventType(trigger: AutomationTrigger): string | null {
  return RECOVERY_EVENT_TYPE_BY_TRIGGER[trigger] ?? null
}

function addDaysIso(baseDate: Date, days: number): string {
  return new Date(baseDate.getTime() + days * DAY_MS).toISOString()
}

function toStringOrNull(value: string | number | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  const text = String(value).trim()
  return text ? text : null
}

/**
 * Mascareamento obrigatório para nome de lead real na prévia:
 * "Maria Silva" -> "Maria S." (primeiro nome + inicial do próximo sobrenome).
 */
export function maskLeadName(raw: string | null | undefined): string | null {
  if (!raw) return null
  const parts = raw.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return null
  // Plataforma sem nome costuma gravar e-mail ou número no campo: nunca mostrar inteiro.
  if (parts.some(part => part.includes('@') || /\d{4,}/.test(part))) return `${Array.from(parts[0])[0]?.toUpperCase() ?? ''}.`
  if (parts.length === 1) return parts[0]
  const secondInitial = Array.from(parts[1])[0]?.toUpperCase() ?? ''
  return secondInitial ? `${parts[0]} ${secondInitial}.` : parts[0]
}

/**
 * Mascaramento obrigatório para telefone de lead real na prévia:
 * "5511999991234" ou "(11) 99999-1234" -> "(11) 9****-1234".
 */
export function maskLeadPhone(raw: string | null | undefined): string | null {
  if (!raw) return null
  const digits = raw.replace(/\D/g, '')
  if (!digits) return null

  const local =
    digits.startsWith('55') && (digits.length === 12 || digits.length === 13)
      ? digits.slice(2)
      : digits

  if (local.length === 11) {
    return `(${local.slice(0, 2)}) ${local[2]}****-${local.slice(-4)}`
  }
  if (local.length === 10) {
    return `(${local.slice(0, 2)}) ****-${local.slice(-4)}`
  }
  if (local.length >= 6) {
    return `${local.slice(0, 2)}****-${local.slice(-4)}`
  }
  return '****'
}

/**
 * Mascaramento obrigatório para e-mail de lead real na prévia:
 * "maria@dominio.com" -> "m***@dominio.com".
 */
export function maskLeadEmail(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const atIndex = trimmed.indexOf('@')
  if (atIndex <= 0 || atIndex === trimmed.length - 1) {
    return '***'
  }
  const localPart = trimmed.slice(0, atIndex)
  const domainPart = trimmed.slice(atIndex + 1).toLowerCase()
  const firstChar = Array.from(localPart)[0]?.toLowerCase() ?? ''
  if (!firstChar || !domainPart) return '***'
  return `${firstChar}***@${domainPart}`
}

/**
 * Mascaramento obrigatório para CPF/CNPJ de lead real na prévia:
 * "123.456.789-12" -> "***.***.***-12".
 */
export function maskLeadCpfCnpj(raw: string | null | undefined): string | null {
  if (!raw) return null
  const digits = raw.replace(/\D/g, '')
  if (!digits) return null
  if (digits.length === 11) {
    return `***.***.***-${digits.slice(-2)}`
  }
  if (digits.length === 14) {
    return `**.***.***/****-${digits.slice(-2)}`
  }
  if (digits.length >= 2) {
    return `***-${digits.slice(-2)}`
  }
  return '***'
}

/**
 * Converte uma linha de recovery_leads em TemplateLead já com PII mascarado
 * (nome, telefone, e-mail e CPF/CNPJ; links sem query e códigos só com o começo). Os demais campos do pedido são preservados
 * para a pessoa conferir o texto real da sua própria empresa.
 */
/** Link de lead real sem query nem fragmento: é onde plataformas costumam pôr e-mail, nome e telefone. */
export function maskLeadUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    // Segmentos com e-mail, números longos ou tokens compridos somem: link de boleto costuma levar token de acesso.
    const path = url.pathname.split('/').map(segment => {
      if (!segment) return segment
      const decoded = decodeURIComponent(segment)
      return decoded.includes('@') || /\d{6,}/.test(decoded) || decoded.length > 24 ? '…' : segment
    }).join('/')
    return `${url.origin}${path}`
  } catch {
    return '[link]'
  }
}

/** Código ou identificador de lead real: só o começo, o resto some. */
export function maskLeadToken(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.length <= 4 ? '***' : `${trimmed.slice(0, 4)}***`
}

export function maskLeadForPreview(source: RecoveryLeadPreviewSource): TemplateLead {
  return {
    name: maskLeadName(source.name),
    email: maskLeadEmail(source.email),
    phone: maskLeadPhone(source.phone),
    cpfCnpj: maskLeadCpfCnpj(source.cpfCnpj),
    city: toStringOrNull(source.city),
    state: toStringOrNull(source.state),
    productName: toStringOrNull(source.productName),
    productValue: toStringOrNull(source.productValue),
    transactionId: maskLeadToken(toStringOrNull(source.transactionId)),
    paymentType: toStringOrNull(source.paymentType),
    installments: toStringOrNull(source.installments),
    boletoCode: maskLeadToken(toStringOrNull(source.boletoCode)),
    boletoUrl: maskLeadUrl(toStringOrNull(source.boletoUrl)),
    boletoExpiry: toStringOrNull(source.boletoExpiry),
    pixCode: maskLeadToken(toStringOrNull(source.pixCode)),
    pixExpiry: toStringOrNull(source.pixExpiry),
    checkoutUrl: maskLeadUrl(toStringOrNull(source.checkoutUrl)),
    affiliateCode: toStringOrNull(source.affiliateCode),
  }
}

/**
 * Monta o lead fictício de exemplo conforme o gatilho (seção 2.10), preenchendo
 * apenas os campos coerentes com aquele evento para que variáveis indisponíveis
 * apareçam como faltando na prévia.
 */
export function buildExampleLead(
  trigger: AutomationTrigger,
  options?: {
    productName?: string | null
    now?: Date
    platform?: AutomationPlatform | null
  },
): TemplateLead {
  const now = options?.now ?? new Date()
  const productName = options?.productName?.trim() || 'Curso X'
  const hasPlatformOption = options !== undefined && options.platform !== undefined
  const platform = options?.platform ?? null
  const transactionId =
    platform !== null
      ? (EXAMPLE_TRANSACTION_ID_BY_PLATFORM[platform] ?? 'HP00000000000')
      : 'HP00000000000'

  const base: TemplateLead = {
    name: 'Maria Silva',
    email: 'maria@exemplo.com',
    phone: '5511999990000',
    productName,
    productValue: '49700',
    transactionId,
    cpfCnpj: '000.000.000-00',
    city: 'São Paulo',
    state: 'SP',
    paymentType: null,
    installments: null,
    boletoCode: null,
    boletoUrl: null,
    boletoExpiry: null,
    pixCode: null,
    pixExpiry: null,
    checkoutUrl: null,
    affiliateCode: null,
  }

  let lead: TemplateLead
  switch (trigger) {
    case 'boleto_gerado':
      lead = {
        ...base,
        paymentType: 'boleto',
        installments: '1',
        boletoCode: '23793.38128 60000.000003 00000.000400 1 84340000049700',
        boletoUrl: 'https://exemplo.com/boleto/123',
        boletoExpiry: addDaysIso(now, 3),
        checkoutUrl: 'https://exemplo.com/checkout/123',
      }
      break
    case 'pix_gerado':
      lead = {
        ...base,
        paymentType: 'pix',
        pixCode: '00020126580014br.gov.bcb.pix0136exemplo',
        pixExpiry: addDaysIso(now, 1),
        checkoutUrl: 'https://exemplo.com/checkout/123',
      }
      break
    case 'carrinho_abandonado':
      lead = {
        ...base,
        checkoutUrl: 'https://exemplo.com/checkout/123',
      }
      break
    case 'cartao_recusado':
      lead = {
        ...base,
        paymentType: 'credit_card',
        installments: '1',
        checkoutUrl: 'https://exemplo.com/checkout/123',
      }
      break
    case 'compra_cancelada':
      lead = {
        ...base,
        paymentType: 'credit_card',
        checkoutUrl: 'https://exemplo.com/checkout/123',
      }
      break
    case 'compra_aprovada':
      lead = {
        ...base,
        paymentType: 'credit_card',
        installments: '1',
      }
      break
  }

  if (!hasPlatformOption) {
    return lead
  }

  const gap = PLATFORM_EXAMPLE_GAPS[platform ?? 'qualquer']
  const shouldZeroCheckout =
    gap.zeroCheckoutUrl && !(gap.keepCheckoutUrlOnTriggers?.includes(trigger) ?? false)

  return {
    ...lead,
    ...(gap.zeroBoletoExpiry ? { boletoExpiry: null } : {}),
    ...(shouldZeroCheckout ? { checkoutUrl: null } : {}),
  }
}

/**
 * Calcula as variáveis de produto disponíveis para a prévia (seção 2.10):
 * - 0 produtos escolhidos -> {}
 * - 1 produto escolhido -> todas as variáveis preenchidas dele
 * - Vários produtos -> somente chaves presentes em TODOS (com o valor do primeiro)
 */
export function computeSharedProductVariables(
  products: readonly { variables?: Record<string, string> | null }[],
): Record<string, string> {
  if (products.length === 0) return {}

  const firstVars = products[0]?.variables ?? {}
  const result: Record<string, string> = {}

  for (const [key, rawValue] of Object.entries(firstVars)) {
    if (typeof rawValue !== 'string') continue
    const trimmedFirst = rawValue.trim()
    if (!trimmedFirst) continue

    if (products.length === 1) {
      result[key] = trimmedFirst
      continue
    }

    const presentInAll = products.slice(1).every(product => {
      const candidate = product?.variables?.[key]
      return typeof candidate === 'string' && candidate.trim().length > 0
    })

    if (presentInAll) {
      result[key] = trimmedFirst
    }
  }

  return result
}

export function formatShortDateBr(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
  })
}

/**
 * Converte uma linha real de recovery_leads em TemplateLead sem mascaramento,
 * mantendo exatamente os mesmos 18 campos de maskLeadForPreview para que
 * o motor de envio e a prévia leiam o mesmo contrato de variáveis.
 */
export function leadRowToTemplateLead(source: RecoveryLeadPreviewSource): TemplateLead {
  return {
    name: toStringOrNull(source.name),
    email: toStringOrNull(source.email),
    phone: toStringOrNull(source.phone),
    cpfCnpj: toStringOrNull(source.cpfCnpj),
    city: toStringOrNull(source.city),
    state: toStringOrNull(source.state),
    productName: toStringOrNull(source.productName),
    productValue: toStringOrNull(source.productValue),
    transactionId: toStringOrNull(source.transactionId),
    paymentType: toStringOrNull(source.paymentType),
    installments: toStringOrNull(source.installments),
    boletoCode: toStringOrNull(source.boletoCode),
    boletoUrl: toStringOrNull(source.boletoUrl),
    boletoExpiry: toStringOrNull(source.boletoExpiry),
    pixCode: toStringOrNull(source.pixCode),
    pixExpiry: toStringOrNull(source.pixExpiry),
    checkoutUrl: toStringOrNull(source.checkoutUrl),
    affiliateCode: toStringOrNull(source.affiliateCode),
  }
}
