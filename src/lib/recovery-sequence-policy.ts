/** Regras compartilhadas pelos webhooks de checkout. */

export function canScheduleAutomaticRecoverySequence(eventType: string): boolean {
  // Carrinho abandonado é apenas registro/estado. O SAC não inicia conversa
  // nem agenda mensagem automática nesse evento.
  return eventType !== 'carrinho_abandonado'
}

export const ISABELA_BOLETO_TEMPLATE_NAME = 'boleto_despertar_nao_pago'
export const ISABELA_BOLETO_JOB_TYPE = 'boleto_followup_immediate'

export const ISABELA_APPROVED_TEMPLATE_NAMES = [
  'isabela_boas_vindas_grupo_20261201_corrigida',
  'boas_vindas_despertar_pos_compra',
  'formulario_desafio_d1',
  'acompanhamento_desafio_d10',
  'convite_portal_apos_desafio',
  'pix_despertar_nao_pago',
  'boleto_despertar_nao_pago',
  'cartao_despertar_recusado',
] as const

export type IsabelaFlow = 'compra_aprovada' | 'portal_apos_desafio' | 'pix' | 'boleto' | 'cartao_recusado'

/**
 * Catálogo fechado dos fluxos da Bela. O webhook nunca aceita um template
 * apenas porque a Meta o marcou como APPROVED: o nome precisa estar neste
 * catálogo e na sequência explícita do fluxo correspondente.
 */
export const ISABELA_FLOW_TEMPLATE_NAMES: Readonly<Record<IsabelaFlow, readonly string[]>> = {
  // Templates NOMEADOS ({{customer_name}}) aprovados na Meta. Os *_20261031
  // (inclusive isabela_formulario_d1_20261031_corrigida, POSITIONAL com o
  // literal "[nome ]" no texto) e o coringa v2 ficam fora de propósito.
  compra_aprovada: [
    'isabela_boas_vindas_grupo_20261201_corrigida',
    'formulario_desafio_d1',
    'acompanhamento_desafio_d10',
  ],
  portal_apos_desafio: ['convite_portal_apos_desafio'],
  pix: ['pix_despertar_nao_pago'],
  boleto: ['boleto_despertar_nao_pago'],
  cartao_recusado: ['cartao_despertar_recusado'],
}

export const ISABELA_FLOW_ALLOWED_CATEGORIES: Readonly<Record<IsabelaFlow, readonly string[]>> = {
  compra_aprovada: ['UTILITY', 'MARKETING'],
  portal_apos_desafio: ['MARKETING'],
  pix: ['UTILITY'],
  boleto: ['UTILITY'],
  cartao_recusado: ['UTILITY'],
}
export const ISABELA_FLOW_JOB_TYPES = new Set([
  'isabela_purchase_sequence',
  'isabela_portal_after_challenge',
  'pix_followup_60m',
  ISABELA_BOLETO_JOB_TYPE,
  'isabela_cartao_recusado',
])

/**
 * jobTypes dos eventos de checkout da Kiwify da Isabela (compra aprovada, boleto,
 * Pix, cartão recusado). Decisão do Gastão em 12/11/2026: são mensagens sobre a
 * operação da PRÓPRIA compra, então NÃO exigem whatsapp_consent_status =
 * 'opted_in'. O opt-out do cliente (botão "Não receber mensagens"/palavra de
 * parar), a pausa individual de atendente e a trava de data continuam
 * bloqueando. Lista explícita: nenhum outro jobType (ex.: convite do Portal,
 * 'isabela_portal_after_challenge', que nasce da conversa) herda a isenção, e
 * outras empresas/plataformas não passam pelo cron com esses jobTypes
 * (ver isPauseBypassAllowed em message-job-class.ts, que exige empresa + kiwify).
 */
export const ISABELA_CONSENT_EXEMPT_JOB_TYPES: ReadonlySet<string> = new Set([
  'isabela_purchase_sequence',
  ISABELA_BOLETO_JOB_TYPE,
  'isabela_cartao_recusado',
  'pix_followup_60m',
])

export function isConsentExemptKiwifyEventJob(jobType: string | null | undefined): boolean {
  return Boolean(jobType && ISABELA_CONSENT_EXEMPT_JOB_TYPES.has(jobType))
}

export type ApprovedIsabelaTemplate = {
  name: string
  language?: string | null
  category?: string | null
}

/**
 * Parâmetros nomeados dos templates da compra aprovada, conferidos na Meta em
 * 12/11/2026 (parameter_format NAMED, corpo com {{customer_name}}). Mapa
 * enviado sem esse nome é recusado pela Meta, então a sequência só passa com
 * o parâmetro certo apontando para o nome do comprador.
 */
const PURCHASE_TEMPLATE_NAMED_PARAMS: Readonly<Record<string, readonly string[]>> = {
  isabela_boas_vindas_grupo_20261201_corrigida: ['customer_name'],
  boas_vindas_despertar_pos_compra: ['customer_name'],
  formulario_desafio_d1: ['customer_name'],
  acompanhamento_desafio_d10: ['customer_name'],
}
const PURCHASE_CUSTOMER_NAME_VALUES = new Set(['{nome}', '{primeiro_nome}'])

function hasExpectedNamedParams(templateName: string, variablesMap: unknown): boolean {
  const expected = PURCHASE_TEMPLATE_NAMED_PARAMS[templateName]
  if (!expected) return true
  if (!variablesMap || typeof variablesMap !== 'object' || Array.isArray(variablesMap)) return false
  const map = variablesMap as Record<string, unknown>
  if (Object.keys(map).sort().join('|') !== [...expected].sort().join('|')) return false
  return PURCHASE_CUSTOMER_NAME_VALUES.has(String(map.customer_name ?? '').trim().toLowerCase())
}

/** A sequência só passa quando contém exatamente os templates do seu fluxo. */
export function isConfiguredIsabelaFlow(
  messages: SequenceMessageForPolicy[],
  flow: IsabelaFlow,
  approvedTemplates: ReadonlyMap<string, ApprovedIsabelaTemplate>,
): boolean {
  const expected = ISABELA_FLOW_TEMPLATE_NAMES[flow]
  if (messages.length !== expected.length) return false

  const ordered = [...messages].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  return ordered.every((message, index) => {
    const name = message.templateName
    if (
      message.messageType !== 'template'
      || !name
      || name !== expected[index]
      || (message.templateLanguage ?? 'pt_BR') !== 'pt_BR'
      || !hasExpectedNamedParams(name, message.templateVariablesMap)
    ) return false

    const approved = approvedTemplates.get(name)
    if (!approved) return false
    return (approved.language ?? 'pt_BR') === 'pt_BR'
      && ISABELA_FLOW_ALLOWED_CATEGORIES[flow].includes((approved.category ?? '').toUpperCase())
  })
}

export function buildIsabelaFlowIdempotencyKey(
  flow: IsabelaFlow,
  companyId: number,
  transactionId: string,
  messageId: number,
): string {
  return `isabela:${flow}:${companyId}:${transactionId.trim()}:${messageId}`
}

export function isIsabelaJobType(jobType: string | null | undefined): boolean {
  return Boolean(jobType && ISABELA_FLOW_JOB_TYPES.has(jobType))
}

function normalizeOptOutText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const OPT_OUT_PATTERNS = [
  'pare',
  'parar',
  'stop',
  'optout',
  'opt out',
  'sair',
  'descadastrar',
  'cancelar mensagens',
  'cancelar mensagem',
  'nao quero receber',
  'nao me mande mais',
  'nao enviar mais',
]

// Botão de opt-out e texto da Isabela: aceita a palavra seguida de complemento.
export function isWhatsAppOptOutText(text: string | null | undefined): boolean {
  if (!text) return false
  const normalized = normalizeOptOutText(text)
  return OPT_OUT_PATTERNS.some(pattern => normalized === pattern || normalized.startsWith(`${pattern} `))
}

// Texto livre fora da Isabela: só a palavra exata, para não pausar quem pergunta
// "Sair do quarto até que horas?".
export function isWhatsAppOptOutExactText(text: string | null | undefined): boolean {
  if (!text) return false
  const normalized = normalizeOptOutText(text)
  return OPT_OUT_PATTERNS.some(pattern => normalized === pattern)
}

// Exclusivo dos campos de botão. A variante sem acento converge para a mesma
// chave; id/payload com esse rótulo também passa, nunca por prefixo.
const OPT_OUT_BUTTON_LABELS = ['nao receber mensagens', 'no recibir mensajes']

export function isWhatsAppOptOutButtonLabel(text: string | null | undefined): boolean {
  return Boolean(text && OPT_OUT_BUTTON_LABELS.includes(normalizeOptOutText(text)))
}

/**
 * Sinal para revisão humana, nunca uma alteração de consentimento.
 * Negação de recebimento ou pedido de remoção (negação implícita da lista).
 * Complementos ambíguos pausam; exceções são objetos claramente diferentes.
 * Cada ocorrência é avaliada separadamente: mencionar uma lista de espera
 * não deve esconder outro pedido explícito de parar de receber mensagens.
 * Não usar no texto da Isabela nem para interpretar botões.
 */
export function isWhatsAppPossibleOptOutText(text: string | null | undefined): boolean {
  if (!text) return false
  const normalized = normalizeOptOutText(text)
  const requests = [
    {
      pattern: /\b(?:nao (?:quero (?:mais )?)?receber|no (?:quiero (?:mas )?)?recibir)(?: (?:mais|mas))?\b/g,
      unrelated: /^(?:(?:visitas?|ligacoes|llamadas|erros?|errores)\b|(?:mensagens?|mensajes?) (?:de (?:erro|error)|no meu site|en la web)\b)/,
    },
    {
      pattern: /\b(?:nao quero (?:mais )?mensagens|no quiero (?:mas )?mensajes)\b/g,
      unrelated: /^(?:de (?:erro|error)|no meu site|en la web)\b/,
    },
    {
      pattern: /\b(?:me (?:tira|tire|retire|remove|remova) da lista|(?:sacame|saqueme|bajame) de la lista|dame de baja)\b/g,
      unrelated: /^(?:temporada|(?:de )?(?:espera|devedores|morosos)|(?:el |mi )?plan)\b/,
    },
    {
      pattern: /\b(?:remover|remova|retirar|retire) meu numero\b/g,
      unrelated: /^antigo do cadastro e cadastrar o novo\b/,
    },
  ]
  return requests.some(({ pattern, unrelated }) =>
    Array.from(normalized.matchAll(pattern)).some(match =>
      !unrelated.test(normalized.slice(match.index! + match[0].length).trim()),
    ),
  )
}

export function buildIsabelaBoletoIdempotencyKey(companyId: number, transactionId: string): string {
  return `${ISABELA_BOLETO_JOB_TYPE}:${companyId}:${transactionId.trim()}`
}

export type SequenceMessageForPolicy = {
  messageType?: string | null
  templateName?: string | null
  order?: number | null
  templateLanguage?: string | null
  delayMinutes?: number | null
  templateVariablesMap?: unknown
}

/** A sequência da Isabela só aceita modelos UTILITY aprovados e sincronizados. */
export function isApprovedUtilitySequence(
  messages: SequenceMessageForPolicy[],
  approvedUtilityTemplateNames: ReadonlySet<string>,
): boolean {
  return messages.length > 0 && messages.every(message =>
    message.messageType === 'template'
    && Boolean(message.templateName)
    && approvedUtilityTemplateNames.has(message.templateName as string)
  )
}

/**
 * Isabela só usa nomes de template aprovados e previamente autorizados para
 * os fluxos deste tenant. Os coringas ficam deliberadamente fora da lista,
 * mesmo quando a Meta os classifica como APPROVED.
 */
export function isApprovedIsabelaSequence(
  messages: SequenceMessageForPolicy[],
  approvedTemplateNames: ReadonlySet<string>,
): boolean {
  const allowedNames = new Set<string>(ISABELA_APPROVED_TEMPLATE_NAMES)
  return messages.length > 0 && messages.every(message =>
    message.messageType === 'template'
    && Boolean(message.templateName)
    && (message.templateLanguage ?? 'pt_BR') === 'pt_BR'
    && allowedNames.has(message.templateName as string)
    && approvedTemplateNames.has(message.templateName as string)
  )
}

/**
 * O boleto do Despertar é uma única mensagem transacional, imediata e com os
 * dois dados que tornam o boleto utilizável. A política é intencionalmente
 * específica para não transformar outras sequências em boleto.
 */
export function isApprovedImmediateIsabelaBoletoSequence(
  messages: SequenceMessageForPolicy[],
  approvedUtilityTemplateNames: ReadonlySet<string>,
): boolean {
  if (messages.length !== 1) return false

  const [message] = messages
  if (
    message.messageType !== 'template'
    || message.templateName !== ISABELA_BOLETO_TEMPLATE_NAME
    || !approvedUtilityTemplateNames.has(ISABELA_BOLETO_TEMPLATE_NAME)
    || (message.templateLanguage ?? 'pt_BR') !== 'pt_BR'
    || (message.delayMinutes ?? 0) !== 0
  ) return false

  const variableMap = message.templateVariablesMap && typeof message.templateVariablesMap === 'object'
    ? message.templateVariablesMap as Record<string, unknown>
    : {}
  const variableKeys = Object.keys(variableMap)
  const expectedNamedKeys = ['customer_name', 'order_reference', 'payment_due_date']
  if (variableKeys.sort().join('|') === expectedNamedKeys.sort().join('|')) {
    return variableMap.customer_name === '{nome}'
      && variableMap.order_reference === '{transacao}'
      && variableMap.payment_due_date === '{boleto_validade}'
  }

  const variableValues = Object.values(variableMap).filter((value): value is string => typeof value === 'string')

  return variableValues.some(value => value.includes('{boleto_codigo}'))
    && variableValues.some(value => value.includes('{boleto_validade}'))
}

/**
 * Checkout só autoriza o disparo quando traz um opt-in explícito para
 * WhatsApp. Ausência do campo é bloqueio; não inferimos consentimento a partir
 * da existência de telefone, compra ou aceite genérico de termos.
 */
export function hasExplicitWhatsAppConsent(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false

  const root = payload as Record<string, unknown>
  const asRecord = (value: unknown): Record<string, unknown> | null => (
    value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null
  )
  const nested = [
    asRecord(root.Customer),
    asRecord(root.customer),
    asRecord(root.client),
    asRecord(root.lead),
    asRecord(root.buyer),
    asRecord(root.data),
    asRecord(asRecord(root.data)?.buyer),
    asRecord(asRecord(root.data)?.customer),
  ].filter((value): value is Record<string, unknown> => Boolean(value))

  const values = [
    root.whatsapp_opt_in,
    root.whatsapp_consent,
    root.consentimento_whatsapp,
    ...nested.flatMap(value => [
      value.whatsapp_opt_in,
      value.whatsapp_consent,
      value.consentimento_whatsapp,
    ]),
  ]

  return values.some(value => value === true || (typeof value === 'string' && ['true', 'yes', 'sim', '1'].includes(value.trim().toLowerCase())))
}
