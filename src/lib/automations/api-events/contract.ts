// Contrato Zod estrito da API pública de eventos das Automações de venda (fatia 8).
// Puro: sem banco, rede, relógio global nem variáveis de ambiente. A data de referência entra por parâmetro.
import { z, type ZodError, type ZodIssue } from 'zod'
import { formatBrazilianPhone } from '@/lib/phone'
import {
  API_EVENT_MAX_ERRORS,
  API_EVENT_MAX_FUTURE_MS,
  API_EVENT_MAX_PAST_DAYS,
} from './constants'
import { API_EVENTS, requiredFieldsFor, type ApiEventName } from './fields'

const DAY_MS = 24 * 60 * 60 * 1000
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/
const TRANSACTION_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,99}$/
const PHONE_CHARS_REGEX = /^[0-9+\s()-]+$/
const BOLETO_CODE_REGEX = /^[0-9.\s]+$/
const WHITESPACE_REGEX = /\s/

export const API_PAYMENT_FORMAS = [
  'boleto',
  'pix',
  'cartao_credito',
  'cartao_debito',
  'outro',
] as const
export type ApiPaymentForma = (typeof API_PAYMENT_FORMAS)[number]

export interface ApiIssue {
  caminho: string
  codigo: string
  mensagem: string
}

// Mensagens fixas escritas explicitamente para nunca repetir o valor recebido pelo chamador.
const SAFE_CUSTOM_MESSAGES = new Set<string>([
  'Texto inválido.',
  'Campo obrigatório para este evento.',
  'Telefone inválido.',
  'URL inválida. Use um endereço https válido.',
  'A data não pode estar mais de 5 minutos no futuro.',
  'A data não pode estar mais de 365 dias no passado.',
  'Formato inválido.',
  'Valor abaixo do mínimo permitido.',
  'Valor acima do máximo permitido.',
  'Para boleto_gerado, pagamento.forma deve ser boleto.',
  'Para pix_gerado, pagamento.forma deve ser pix.',
  'Para cartao_recusado, pagamento.forma deve ser cartao_credito ou cartao_debito.',
  'Este campo só é permitido no evento boleto_gerado.',
  'Este campo só é permitido no evento pix_gerado.',
])

function hasControlChar(value: string): boolean {
  return CONTROL_CHAR_REGEX.test(value)
}

function singleLineText(min: number, max: number) {
  return z
    .string()
    .superRefine((raw, ctx) => {
      if (hasControlChar(raw)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Texto inválido.',
        })
        return
      }
      const trimmed = raw.trim()
      if (trimmed.length < min) {
        ctx.addIssue({
          code: z.ZodIssueCode.too_small,
          minimum: min,
          type: 'string',
          inclusive: true,
          message: 'Valor abaixo do mínimo permitido.',
        })
        return
      }
      if (trimmed.length > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.too_big,
          maximum: max,
          type: 'string',
          inclusive: true,
          message: 'Valor acima do máximo permitido.',
        })
      }
    })
    .transform(raw => raw.trim())
}

function httpsUrlString(max: number) {
  return z
    .string()
    .superRefine((raw, ctx) => {
      if (hasControlChar(raw)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'URL inválida. Use um endereço https válido.',
        })
        return
      }
      const trimmed = raw.trim()
      if (trimmed.length === 0 || trimmed.length > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'URL inválida. Use um endereço https válido.',
        })
        return
      }
      try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'https:' || !parsed.hostname) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'URL inválida. Use um endereço https válido.',
          })
        }
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'URL inválida. Use um endereço https válido.',
        })
      }
    })
    .transform(raw => raw.trim())
}

function isoDateTimeWithOffsetString() {
  return z
    .string()
    .refine(raw => !hasControlChar(raw), { message: 'Texto inválido.' })
    .transform(raw => raw.trim())
    .pipe(z.string().datetime({ offset: true }))
}

const phoneSchema = z
  .string()
  .superRefine((raw, ctx) => {
    if (hasControlChar(raw)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Telefone inválido.' })
      return
    }
    const trimmed = raw.trim()
    if (trimmed.length < 8 || trimmed.length > 25 || !PHONE_CHARS_REGEX.test(trimmed)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Telefone inválido.' })
      return
    }
    const rawDigits = trimmed.replace(/\D/g, '')
    if (rawDigits.length < 10 || rawDigits.length > 15) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Telefone inválido.' })
      return
    }
    const normalizedDigits = formatBrazilianPhone(trimmed).replace(/\D/g, '')
    if (normalizedDigits.length < 10 || normalizedDigits.length > 15) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Telefone inválido.' })
    }
  })
  .transform(raw => raw.trim())

const emailSchema = z
  .string()
  .refine(raw => !hasControlChar(raw), { message: 'Texto inválido.' })
  .transform(raw => raw.trim())
  .pipe(z.string().max(200).email())

const transactionSchema = singleLineText(1, 100).refine(val => TRANSACTION_REGEX.test(val), {
  message: 'Formato inválido.',
})

const boletoCodigoSchema = singleLineText(10, 200).refine(val => BOLETO_CODE_REGEX.test(val), {
  message: 'Formato inválido.',
})

const pixCodigoSchema = z
  .string()
  .superRefine((raw, ctx) => {
    if (hasControlChar(raw) || WHITESPACE_REGEX.test(raw)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Formato inválido.' })
      return
    }
    if (raw.length < 10) {
      ctx.addIssue({
        code: z.ZodIssueCode.too_small,
        minimum: 10,
        type: 'string',
        inclusive: true,
        message: 'Valor abaixo do mínimo permitido.',
      })
      return
    }
    if (raw.length > 1500) {
      ctx.addIssue({
        code: z.ZodIssueCode.too_big,
        maximum: 1500,
        type: 'string',
        inclusive: true,
        message: 'Valor acima do máximo permitido.',
      })
    }
  })

const clienteSchema = z
  .object({
    nome: singleLineText(1, 120).optional(),
    telefone: phoneSchema,
    email: emailSchema.optional(),
    documento: singleLineText(1, 30).optional(),
    cidade: singleLineText(1, 100).optional(),
    estado: singleLineText(1, 60).optional(),
    consentimento_whatsapp: z.boolean().optional(),
  })
  .strict()

const produtoSchema = z
  .object({
    id: singleLineText(1, 200),
    nome: singleLineText(1, 300).optional(),
  })
  .strict()

const pagamentoSchema = z
  .object({
    forma: z.enum(API_PAYMENT_FORMAS).optional(),
    parcelas: z.number().int().min(1).max(24).optional(),
    boleto_url: httpsUrlString(2000).optional(),
    boleto_codigo: boletoCodigoSchema.optional(),
    boleto_validade: isoDateTimeWithOffsetString().optional(),
    pix_codigo: pixCodigoSchema.optional(),
    pix_validade: isoDateTimeWithOffsetString().optional(),
  })
  .strict()

const baseApiEventSchema = z
  .object({
    evento: z.enum(API_EVENTS),
    transacao: transactionSchema,
    ocorrido_em: isoDateTimeWithOffsetString().optional(),
    cliente: clienteSchema,
    produto: produtoSchema,
    valor_centavos: z.number().int().min(0).max(100_000_000).optional(),
    checkout_url: httpsUrlString(2000).optional(),
    pagamento: pagamentoSchema.optional(),
  })
  .strict()

export type ApiEventInput = z.infer<typeof baseApiEventSchema>

function hasFieldAtPath(data: ApiEventInput, fieldPath: string): boolean {
  const parts = fieldPath.split('.')
  let current: unknown = data
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return false
    }
    current = (current as Record<string, unknown>)[part]
  }
  return current !== undefined
}

export function buildApiEventSchema(now: Date) {
  const maxFutureMs = now.getTime() + API_EVENT_MAX_FUTURE_MS
  const minPastMs = now.getTime() - API_EVENT_MAX_PAST_DAYS * DAY_MS

  return baseApiEventSchema.superRefine((data, ctx) => {
    if (data.ocorrido_em !== undefined) {
      const parsedMs = Date.parse(data.ocorrido_em)
      if (parsedMs > maxFutureMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ocorrido_em'],
          message: 'A data não pode estar mais de 5 minutos no futuro.',
        })
      } else if (parsedMs < minPastMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ocorrido_em'],
          message: 'A data não pode estar mais de 365 dias no passado.',
        })
      }
    }

    const requiredFields = requiredFieldsFor(data.evento as ApiEventName)
    for (const fieldPath of requiredFields) {
      if (!hasFieldAtPath(data, fieldPath)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: fieldPath.split('.'),
          message: 'Campo obrigatório para este evento.',
        })
      }
    }

    const forma = data.pagamento?.forma
    if (data.evento === 'boleto_gerado' && forma !== undefined && forma !== 'boleto') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pagamento', 'forma'],
        message: 'Para boleto_gerado, pagamento.forma deve ser boleto.',
      })
    } else if (data.evento === 'pix_gerado' && forma !== undefined && forma !== 'pix') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pagamento', 'forma'],
        message: 'Para pix_gerado, pagamento.forma deve ser pix.',
      })
    } else if (
      data.evento === 'cartao_recusado' &&
      forma !== undefined &&
      forma !== 'cartao_credito' &&
      forma !== 'cartao_debito'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pagamento', 'forma'],
        message: 'Para cartao_recusado, pagamento.forma deve ser cartao_credito ou cartao_debito.',
      })
    }

    if (data.evento !== 'boleto_gerado' && data.pagamento) {
      if (data.pagamento.boleto_url !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pagamento', 'boleto_url'],
          message: 'Este campo só é permitido no evento boleto_gerado.',
        })
      }
      if (data.pagamento.boleto_codigo !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pagamento', 'boleto_codigo'],
          message: 'Este campo só é permitido no evento boleto_gerado.',
        })
      }
      if (data.pagamento.boleto_validade !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pagamento', 'boleto_validade'],
          message: 'Este campo só é permitido no evento boleto_gerado.',
        })
      }
    }

    if (data.evento !== 'pix_gerado' && data.pagamento) {
      if (data.pagamento.pix_codigo !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pagamento', 'pix_codigo'],
          message: 'Este campo só é permitido no evento pix_gerado.',
        })
      }
      if (data.pagamento.pix_validade !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pagamento', 'pix_validade'],
          message: 'Este campo só é permitido no evento pix_gerado.',
        })
      }
    }
  })
}

function fixedMessageForIssue(issue: ZodIssue): string {
  switch (issue.code) {
    case 'invalid_type':
      if (issue.received === 'undefined') {
        return 'Campo obrigatório.'
      }
      if (issue.expected === 'integer') {
        return 'Informe um número inteiro.'
      }
      if (issue.expected === 'boolean') {
        return 'Informe verdadeiro ou falso.'
      }
      return 'Tipo de dado inválido.'
    case 'invalid_enum_value':
      return 'Valor não permitido para este campo.'
    case 'invalid_string':
      return 'Formato inválido.'
    case 'too_small':
      return 'Valor abaixo do mínimo permitido.'
    case 'too_big':
      return 'Valor acima do máximo permitido.'
    case 'not_multiple_of':
      return 'Valor numérico inválido.'
    case 'custom':
      return SAFE_CUSTOM_MESSAGES.has(issue.message) ? issue.message : 'Valor inválido.'
    default:
      return 'Valor inválido.'
  }
}

export function describeIssues(error: ZodError): ApiIssue[] {
  const result: ApiIssue[] = []

  for (const issue of error.issues) {
    if (result.length >= API_EVENT_MAX_ERRORS) break

    if (issue.code === 'unrecognized_keys') {
      const basePath = issue.path.map(String)
      for (const key of issue.keys) {
        if (result.length >= API_EVENT_MAX_ERRORS) break
        result.push({
          caminho: [...basePath, key].join('.'),
          codigo: 'unrecognized_keys',
          mensagem: 'Campo não permitido.',
        })
      }
      continue
    }

    result.push({
      caminho: issue.path.map(String).join('.'),
      codigo: issue.code,
      mensagem: fixedMessageForIssue(issue),
    })
  }

  return result
}

export function parseApiEventBody(
  raw: unknown,
  now: Date,
): { ok: true; data: ApiEventInput } | { ok: false; campos: ApiIssue[] } {
  const schema = buildApiEventSchema(now)
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, campos: describeIssues(parsed.error) }
  }
  return { ok: true, data: parsed.data }
}
