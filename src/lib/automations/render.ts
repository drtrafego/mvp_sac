import {
  extractTemplateVariableKeys,
  isSupportedVariableSource,
  resolveTemplateVariableSourceStrict,
  templateVariableMapKey,
  type TemplateLead,
} from '@/lib/lead-template-variables'
import { parseProductVariableToken } from './catalog'
import type { MessageStep as Step } from './schemas'

export type Parte =
  | { tipo: 'texto'; valor: string }
  | { tipo: 'variavel'; token: string; valor: string }
  | { tipo: 'faltando'; token: string }

export interface RenderResult {
  partes: Parte[]
  texto: string
  faltando: string[]
  desconhecidas: string[]
}

const TEXT_TOKEN_REGEX = /\{([a-z_]+(?:\.[a-z0-9_]+)?)\}/gi
const TEMPLATE_PLACEHOLDER_REGEX = /\{\{\s*([^}]+?)\s*\}\}/g

function pushTextPart(partes: Parte[], valor: string): void {
  if (!valor) return
  const last = partes[partes.length - 1]
  if (last && last.tipo === 'texto') {
    last.valor += valor
    return
  }
  partes.push({ tipo: 'texto', valor })
}

function addUnique(list: string[], seen: Set<string>, token: string): void {
  if (seen.has(token)) return
  seen.add(token)
  list.push(token)
}

function resolveProductVariable(
  token: string,
  produtoVars: Readonly<Record<string, string>>,
): { matched: true; valor: string } | { matched: false } {
  const key = parseProductVariableToken(token)
  if (key === null) return { matched: false }
  const raw = produtoVars[key]
  const valor = typeof raw === 'string' ? raw.trim() : ''
  return { matched: true, valor }
}

/**
 * Renderização única para mensagens de texto livre (prévia e envio futuro).
 * Mantém exatamente o mesmo contrato de variáveis do lead (19 tokens via
 * resolveTemplateVariableSourceStrict) e adiciona suporte a {produto.CHAVE}.
 *
 * - Valor preenchido -> parte 'variavel' (entra no texto final)
 * - Valor vazio -> parte 'faltando' (omite do texto final; entra em faltando[])
 * - Token fora das listas -> entra em desconhecidas[] e fica literal no texto
 */
export function renderText(
  content: string,
  lead: TemplateLead,
  produtoVars: Readonly<Record<string, string>> = {},
): RenderResult {
  const partes: Parte[] = []
  const faltando: string[] = []
  const desconhecidas: string[] = []
  const seenFaltando = new Set<string>()
  const seenDesconhecidas = new Set<string>()

  let lastIndex = 0
  for (const match of content.matchAll(TEXT_TOKEN_REGEX)) {
    const matchIndex = match.index ?? 0
    const rawToken = match[0]

    if (matchIndex > lastIndex) {
      pushTextPart(partes, content.slice(lastIndex, matchIndex))
    }

    const productResolved = resolveProductVariable(rawToken, produtoVars)
    if (productResolved.matched) {
      if (productResolved.valor) {
        partes.push({ tipo: 'variavel', token: rawToken, valor: productResolved.valor })
      } else {
        partes.push({ tipo: 'faltando', token: rawToken })
        addUnique(faltando, seenFaltando, rawToken)
      }
    } else if (isSupportedVariableSource(rawToken)) {
      const resolved = resolveTemplateVariableSourceStrict(rawToken, lead)
      if (resolved) {
        partes.push({ tipo: 'variavel', token: rawToken, valor: resolved })
      } else {
        partes.push({ tipo: 'faltando', token: rawToken })
        addUnique(faltando, seenFaltando, rawToken)
      }
    } else {
      addUnique(desconhecidas, seenDesconhecidas, rawToken)
      pushTextPart(partes, rawToken)
    }

    lastIndex = matchIndex + rawToken.length
  }

  if (lastIndex < content.length) {
    pushTextPart(partes, content.slice(lastIndex))
  }

  const texto = partes.map(parte => (parte.tipo === 'faltando' ? '' : parte.valor)).join('')

  return { partes, texto, faltando, desconhecidas }
}

/**
 * Renderização única para modelos aprovados da Meta (prévia e envio futuro).
 * Percorre todos os marcadores {{chave}} do corpo (numéricos e nomeados),
 * consultando o mapa de variáveis com extractTemplateVariableKeys e
 * templateVariableMapKey:
 *
 * - Sem origem (vazio/ausente) -> parte 'faltando'
 * - Origem {produto.CHAVE} -> resolve em produtoVars (vazio -> 'faltando')
 * - Origem nos 19 tokens do lead -> resolveTemplateVariableSourceStrict (vazio -> 'faltando')
 * - Qualquer outro texto -> valor fixo (parte 'variavel')
 */
export function renderTemplate(
  body: string,
  variaveis: Readonly<Record<string, string>>,
  lead: TemplateLead,
  produtoVars: Readonly<Record<string, string>> = {},
): RenderResult {
  const normalizedBody = body.replace(/\r\n?/g, '\n')
  const knownKeys = new Set(
    extractTemplateVariableKeys(normalizedBody).map(key => templateVariableMapKey(key)),
  )

  const partes: Parte[] = []
  const faltando: string[] = []
  const desconhecidas: string[] = []
  const seenFaltando = new Set<string>()

  let lastIndex = 0
  for (const match of normalizedBody.matchAll(TEMPLATE_PLACEHOLDER_REGEX)) {
    const matchIndex = match.index ?? 0
    const rawMatch = match[0]
    const rawKey = match[1].trim()
    const mapKey = templateVariableMapKey(rawKey)

    if (matchIndex > lastIndex) {
      pushTextPart(partes, normalizedBody.slice(lastIndex, matchIndex))
    }

    if (!rawKey || !knownKeys.has(mapKey)) {
      pushTextPart(partes, rawMatch)
      lastIndex = matchIndex + rawMatch.length
      continue
    }

    const rawSource =
      variaveis[mapKey] ??
      variaveis[`variavel_${mapKey}`] ??
      variaveis[rawKey]
    const origem = typeof rawSource === 'string' ? rawSource.trim() : ''

    if (!origem) {
      const placeholderToken = `{{${mapKey}}}`
      partes.push({ tipo: 'faltando', token: placeholderToken })
      addUnique(faltando, seenFaltando, placeholderToken)
      lastIndex = matchIndex + rawMatch.length
      continue
    }

    const productResolved = resolveProductVariable(origem, produtoVars)
    if (productResolved.matched) {
      if (productResolved.valor) {
        partes.push({ tipo: 'variavel', token: origem, valor: productResolved.valor })
      } else {
        partes.push({ tipo: 'faltando', token: origem })
        addUnique(faltando, seenFaltando, origem)
      }
      lastIndex = matchIndex + rawMatch.length
      continue
    }

    if (isSupportedVariableSource(origem)) {
      const resolved = resolveTemplateVariableSourceStrict(origem, lead)
      if (resolved) {
        partes.push({ tipo: 'variavel', token: origem, valor: resolved })
      } else {
        partes.push({ tipo: 'faltando', token: origem })
        addUnique(faltando, seenFaltando, origem)
      }
      lastIndex = matchIndex + rawMatch.length
      continue
    }

    // Outro texto qualquer no mapa de variáveis de modelo é tratado como valor fixo.
    partes.push({ tipo: 'variavel', token: `{{${mapKey}}}`, valor: origem })
    lastIndex = matchIndex + rawMatch.length
  }

  if (lastIndex < normalizedBody.length) {
    pushTextPart(partes, normalizedBody.slice(lastIndex))
  }

  const texto = partes.map(parte => (parte.tipo === 'faltando' ? '' : parte.valor)).join('')

  return { partes, texto, faltando, desconhecidas }
}

/**
 * Helper conveniente para renderizar uma etapa completa (texto ou modelo)
 * usando exatamente a mesma lógica na rota de prévia e no navegador.
 */
export function renderAutomationStep(
  step: Step,
  templateBody: string | null | undefined,
  lead: TemplateLead,
  produtoVars: Readonly<Record<string, string>> = {},
): RenderResult {
  if (step.tipo === 'texto') {
    return renderText(step.texto, lead, produtoVars)
  }

  if (!step.modelo || !templateBody) {
    return { partes: [], texto: '', faltando: [], desconhecidas: [] }
  }

  return renderTemplate(templateBody, step.modelo.variaveis, lead, produtoVars)
}

export interface TemplateSendParameters {
  chaves: string[]
  valores: string[]
  nomes: Array<string | undefined> | undefined
  faltando: string[]
}

/**
 * Resolve os parâmetros de envio de um modelo Meta reutilizando exatamente renderTemplate
 * para cada chave extraída do corpo, garantindo que o valor enviado à Meta seja idêntico
 * ao que a prévia exibe (uma única fonte de verdade).
 */
export function resolveTemplateParameters(
  body: string,
  variaveis: Readonly<Record<string, string>>,
  lead: TemplateLead,
  produtoVars: Readonly<Record<string, string>> = {},
): TemplateSendParameters {
  const extractedKeys = extractTemplateVariableKeys(body)
  const chaves: string[] = []
  const valores: string[] = []
  const faltando: string[] = []
  let hasNumericKey = false

  for (const rawKey of extractedKeys) {
    const mapKey = templateVariableMapKey(rawKey)
    if (/^\d+$/.test(mapKey)) {
      hasNumericKey = true
    }

    const rendered = renderTemplate(`{{${mapKey}}}`, variaveis, lead, produtoVars)
    chaves.push(mapKey)
    valores.push(rendered.texto)

    // Token com chaves que sobrou no texto (ex.: {boleto_urll} digitado errado) nunca vai para o cliente.
    const tokenSobrando = /\{[A-Za-z_][A-Za-z0-9_.]*\}/.test(rendered.texto)
    if (rendered.faltando.length > 0 || rendered.texto.length === 0 || tokenSobrando) {
      faltando.push(`{{${mapKey}}}`)
    }
  }

  const nomes: Array<string | undefined> | undefined =
    chaves.length === 0 || hasNumericKey ? undefined : [...chaves]

  return { chaves, valores, nomes, faltando }
}
