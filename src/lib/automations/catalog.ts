import { SUPPORTED_VARIABLES } from '@/lib/lead-template-variables'

export const AUTOMATION_PLATFORMS = ['hotmart', 'kiwify', 'greenn', 'zouti', 'api_propria'] as const
export type AutomationPlatform = (typeof AUTOMATION_PLATFORMS)[number]

export const AUTOMATION_TRIGGERS = [
  'boleto_gerado',
  'pix_gerado',
  'carrinho_abandonado',
  'cartao_recusado',
  'compra_cancelada',
  'compra_aprovada',
] as const
export type AutomationTrigger = (typeof AUTOMATION_TRIGGERS)[number]

export const AUTOMATION_STATUSES = ['rascunho', 'ativa', 'pausada', 'arquivada'] as const
export type AutomationStatus = (typeof AUTOMATION_STATUSES)[number]

export type LeadVariableToken = (typeof SUPPORTED_VARIABLES)[number]['token']
export type LeadVariableGroup = 'contato' | 'compra' | 'pagamento'
export type VariableAvailability = 'garantida' | 'pode_faltar' | 'indisponivel'

export interface PlatformCatalogItem {
  valor: AutomationPlatform
  rotulo: string
}

export interface TriggerCatalogItem {
  valor: AutomationTrigger
  rotulo: string
  descricao: string
  recuperacao: boolean
  plataformas: readonly AutomationPlatform[]
}

export interface LeadVariableCatalogItem {
  token: LeadVariableToken
  rotulo: string
  grupo: LeadVariableGroup
}

export const AUTOMATION_PLATFORMS_CATALOG: readonly PlatformCatalogItem[] = [
  { valor: 'hotmart', rotulo: 'Hotmart' },
  { valor: 'kiwify', rotulo: 'Kiwify' },
  { valor: 'greenn', rotulo: 'Greenn' },
  { valor: 'zouti', rotulo: 'Zouti' },
  { valor: 'api_propria', rotulo: 'API própria' },
] as const

export const AUTOMATION_TRIGGERS_CATALOG: readonly TriggerCatalogItem[] = [
  {
    valor: 'boleto_gerado',
    rotulo: 'Boleto gerado',
    descricao: 'Dispara quando a pessoa gera um boleto e ainda não confirmou o pagamento.',
    recuperacao: true,
    plataformas: AUTOMATION_PLATFORMS,
  },
  {
    valor: 'pix_gerado',
    rotulo: 'Pix gerado',
    descricao: 'Dispara quando a pessoa gera um código Pix e ainda não concluiu o pagamento.',
    recuperacao: true,
    plataformas: AUTOMATION_PLATFORMS,
  },
  {
    valor: 'carrinho_abandonado',
    rotulo: 'Carrinho abandonado',
    descricao: 'Dispara quando a pessoa sai do checkout antes de finalizar o pedido.',
    recuperacao: true,
    plataformas: AUTOMATION_PLATFORMS,
  },
  {
    valor: 'cartao_recusado',
    rotulo: 'Cartão recusado',
    descricao: 'Dispara quando a tentativa de pagamento no cartão é recusada.',
    recuperacao: true,
    plataformas: AUTOMATION_PLATFORMS,
  },
  {
    valor: 'compra_cancelada',
    rotulo: 'Compra cancelada',
    descricao: 'Dispara quando uma compra é cancelada ou expira.',
    recuperacao: true,
    plataformas: ['hotmart', 'zouti', 'api_propria'],
  },
  {
    valor: 'compra_aprovada',
    rotulo: 'Compra aprovada',
    descricao: 'Dispara quando o pagamento é aprovado, ideal para boas-vindas e acesso.',
    recuperacao: false,
    plataformas: AUTOMATION_PLATFORMS,
  },
] as const

const LEAD_VARIABLE_GROUP_BY_TOKEN: Record<LeadVariableToken, LeadVariableGroup> = {
  '{nome}': 'contato',
  '{primeiro_nome}': 'contato',
  '{email}': 'contato',
  '{telefone}': 'contato',
  '{cpf}': 'contato',
  '{cidade}': 'contato',
  '{estado}': 'contato',
  '{produto}': 'compra',
  '{transacao}': 'compra',
  '{valor}': 'compra',
  '{link_checkout}': 'compra',
  '{afiliado}': 'compra',
  '{parcelas}': 'pagamento',
  '{forma_pagamento}': 'pagamento',
  '{boleto_codigo}': 'pagamento',
  '{boleto_url}': 'pagamento',
  '{boleto_validade}': 'pagamento',
  '{pix_codigo}': 'pagamento',
  '{pix_validade}': 'pagamento',
}

export const LEAD_VARIABLES_CATALOG: readonly LeadVariableCatalogItem[] = SUPPORTED_VARIABLES.map(
  variable => ({
    token: variable.token,
    rotulo: variable.label,
    grupo: LEAD_VARIABLE_GROUP_BY_TOKEN[variable.token],
  }),
)

const BASE_AVAILABILITY: Record<
  | '{nome}'
  | '{primeiro_nome}'
  | '{telefone}'
  | '{produto}'
  | '{transacao}'
  | '{valor}'
  | '{email}'
  | '{cpf}'
  | '{cidade}'
  | '{estado}'
  | '{afiliado}',
  VariableAvailability
> = {
  '{nome}': 'garantida',
  '{primeiro_nome}': 'garantida',
  '{telefone}': 'garantida',
  '{produto}': 'garantida',
  '{transacao}': 'garantida',
  '{valor}': 'garantida',
  '{email}': 'pode_faltar',
  '{cpf}': 'pode_faltar',
  '{cidade}': 'pode_faltar',
  '{estado}': 'pode_faltar',
  '{afiliado}': 'pode_faltar',
}

export const VARIABLE_AVAILABILITY: Record<
  AutomationTrigger,
  Record<LeadVariableToken, VariableAvailability>
> = {
  boleto_gerado: {
    ...BASE_AVAILABILITY,
    '{boleto_url}': 'garantida',
    '{boleto_codigo}': 'garantida',
    '{boleto_validade}': 'pode_faltar',
    '{forma_pagamento}': 'garantida',
    '{parcelas}': 'garantida',
    '{pix_codigo}': 'indisponivel',
    '{pix_validade}': 'indisponivel',
    '{link_checkout}': 'pode_faltar',
  },
  pix_gerado: {
    ...BASE_AVAILABILITY,
    '{pix_codigo}': 'garantida',
    '{pix_validade}': 'pode_faltar',
    '{forma_pagamento}': 'garantida',
    '{boleto_url}': 'indisponivel',
    '{boleto_codigo}': 'indisponivel',
    '{boleto_validade}': 'indisponivel',
    '{parcelas}': 'indisponivel',
    '{link_checkout}': 'pode_faltar',
  },
  carrinho_abandonado: {
    ...BASE_AVAILABILITY,
    '{link_checkout}': 'pode_faltar',
    '{boleto_url}': 'indisponivel',
    '{boleto_codigo}': 'indisponivel',
    '{boleto_validade}': 'indisponivel',
    '{pix_codigo}': 'indisponivel',
    '{pix_validade}': 'indisponivel',
    '{forma_pagamento}': 'indisponivel',
    '{parcelas}': 'indisponivel',
  },
  cartao_recusado: {
    ...BASE_AVAILABILITY,
    '{forma_pagamento}': 'garantida',
    '{parcelas}': 'garantida',
    '{boleto_url}': 'indisponivel',
    '{boleto_codigo}': 'indisponivel',
    '{boleto_validade}': 'indisponivel',
    '{pix_codigo}': 'indisponivel',
    '{pix_validade}': 'indisponivel',
    '{link_checkout}': 'pode_faltar',
  },
  compra_cancelada: {
    ...BASE_AVAILABILITY,
    '{forma_pagamento}': 'pode_faltar',
    '{boleto_url}': 'indisponivel',
    '{boleto_codigo}': 'indisponivel',
    '{boleto_validade}': 'indisponivel',
    '{pix_codigo}': 'indisponivel',
    '{pix_validade}': 'indisponivel',
    '{parcelas}': 'indisponivel',
    '{link_checkout}': 'pode_faltar',
  },
  compra_aprovada: {
    ...BASE_AVAILABILITY,
    '{forma_pagamento}': 'garantida',
    '{parcelas}': 'garantida',
    '{boleto_url}': 'indisponivel',
    '{boleto_codigo}': 'indisponivel',
    '{boleto_validade}': 'indisponivel',
    '{pix_codigo}': 'indisponivel',
    '{pix_validade}': 'indisponivel',
    '{link_checkout}': 'indisponivel',
  },
}

const HOTMART_MISSING_DATA_WARNING =
  'A Hotmart não manda este dado hoje; a mensagem pode sair sem ele.'
const GREENN_MISSING_DATA_WARNING =
  'A Greenn não manda este dado hoje; a mensagem pode sair sem ele.'
const ZOUTI_MISSING_DATA_WARNING =
  'A Zouti não manda este dado hoje; a mensagem pode sair sem ele.'
const ANY_PLATFORM_MISSING_DATA_WARNING =
  'Algumas plataformas não mandam este dado; a mensagem pode sair sem ele.'

export const PLATFORM_VARIABLE_WARNINGS: Record<
  AutomationPlatform | 'qualquer',
  Partial<Record<LeadVariableToken, string>>
> = {
  hotmart: {
    '{link_checkout}': HOTMART_MISSING_DATA_WARNING,
    '{boleto_validade}': HOTMART_MISSING_DATA_WARNING,
  },
  qualquer: {
    '{link_checkout}': ANY_PLATFORM_MISSING_DATA_WARNING,
    '{boleto_validade}': ANY_PLATFORM_MISSING_DATA_WARNING,
  },
  kiwify: {
    '{link_checkout}':
      'A Kiwify só manda o link de compra no carrinho abandonado; nos outros eventos a mensagem pode sair sem ele.',
  },
  greenn: {
    '{link_checkout}': GREENN_MISSING_DATA_WARNING,
    '{boleto_validade}': GREENN_MISSING_DATA_WARNING,
  },
  zouti: {
    '{link_checkout}': ZOUTI_MISSING_DATA_WARNING,
    '{boleto_validade}': ZOUTI_MISSING_DATA_WARNING,
  },
  api_propria: {},
}

export const LEGACY_SEQUENCE_HREF_BY_EVENT: Record<string, string> = {
  boleto: '/boleto',
  pix: '/pix',
  carrinho_abandonado: '/carrinho',
  cartao_recusado: '/cartao-recusado',
  compra_aprovada: '/compra-aprovada',
}

export const PRODUCT_VARIABLE_KEY_REGEX = /^[a-z][a-z0-9_]{0,39}$/
export const PRODUCT_VARIABLE_TOKEN_REGEX = /^\{produto\.([a-z][a-z0-9_]{0,39})\}$/

const PLATFORM_LABEL_MAP = new Map<string, string>(
  AUTOMATION_PLATFORMS_CATALOG.map(item => [item.valor, item.rotulo]),
)

const TRIGGER_BY_VALUE = new Map<AutomationTrigger, TriggerCatalogItem>(
  AUTOMATION_TRIGGERS_CATALOG.map(item => [item.valor, item]),
)

export function getPlatformLabel(platform: string | null | undefined): string {
  if (!platform) return 'Qualquer plataforma'
  return PLATFORM_LABEL_MAP.get(platform) ?? platform
}

export function getTriggerCatalogItem(trigger: AutomationTrigger): TriggerCatalogItem {
  return TRIGGER_BY_VALUE.get(trigger) ?? AUTOMATION_TRIGGERS_CATALOG[0]
}

export function getTriggerLabel(trigger: string): string {
  return TRIGGER_BY_VALUE.get(trigger as AutomationTrigger)?.rotulo ?? trigger
}

export function isRecoveryTrigger(trigger: AutomationTrigger): boolean {
  return TRIGGER_BY_VALUE.get(trigger)?.recuperacao ?? true
}

export function isTriggerAvailableOnPlatform(
  trigger: AutomationTrigger,
  platform: AutomationPlatform | null,
): boolean {
  const item = TRIGGER_BY_VALUE.get(trigger)
  if (!item) return false
  if (platform === null) return item.plataformas.length > 0
  return item.plataformas.includes(platform)
}

export function getVariableAvailability(
  trigger: AutomationTrigger,
  token: string,
): VariableAvailability | null {
  const table = VARIABLE_AVAILABILITY[trigger]
  if (!table) return null
  return (table as Record<string, VariableAvailability | undefined>)[token] ?? null
}

export function getPlatformVariableWarning(
  platform: AutomationPlatform | null,
  token: string,
): string | null {
  const warnings = PLATFORM_VARIABLE_WARNINGS[platform ?? 'qualquer']
  if (!warnings) return null
  return (warnings as Record<string, string | undefined>)[token] ?? null
}

export function getLegacySequenceHref(eventType: string): string | null {
  return LEGACY_SEQUENCE_HREF_BY_EVENT[eventType] ?? null
}

export function parseProductVariableToken(token: string): string | null {
  const match = PRODUCT_VARIABLE_TOKEN_REGEX.exec(token)
  return match ? match[1] : null
}
