// Catálogo de eventos e campos obrigatórios da API pública de eventos (fatia 8).
// Mantido sem Zod para que a tela de documentação importe os mesmos dados sem levar Zod ao navegador.
import {
  AUTOMATION_TRIGGERS,
  VARIABLE_AVAILABILITY,
  type AutomationTrigger,
  type LeadVariableToken,
  type VariableAvailability,
} from '../catalog'

export const API_EVENTS = [...AUTOMATION_TRIGGERS, 'reembolso'] as const
export type ApiEventName = (typeof API_EVENTS)[number]

const BASE_REQUIRED_FIELDS: readonly string[] = [
  'evento',
  'transacao',
  'cliente.nome',
  'cliente.telefone',
  'produto.id',
  'produto.nome',
  'valor_centavos',
]

const REEMBOLSO_REQUIRED_FIELDS: readonly string[] = [
  'evento',
  'transacao',
  'cliente.telefone',
  'produto.id',
]

const BASE_GUARANTEED_TOKENS = new Set<string>([
  '{nome}',
  '{primeiro_nome}',
  '{telefone}',
  '{produto}',
  '{transacao}',
  '{valor}',
])

export const FIELD_BY_GUARANTEED_TOKEN: Partial<Record<LeadVariableToken, string>> = {
  '{boleto_url}': 'pagamento.boleto_url',
  '{boleto_codigo}': 'pagamento.boleto_codigo',
  '{pix_codigo}': 'pagamento.pix_codigo',
  '{forma_pagamento}': 'pagamento.forma',
  '{parcelas}': 'pagamento.parcelas',
}

export function requiredFieldsFor(
  evento: ApiEventName,
  availability: Record<
    AutomationTrigger,
    Record<string, VariableAvailability>
  > = VARIABLE_AVAILABILITY,
): readonly string[] {
  if (evento === 'reembolso') {
    return [...REEMBOLSO_REQUIRED_FIELDS]
  }

  const fields = [...BASE_REQUIRED_FIELDS]
  const seen = new Set<string>(fields)
  const triggerTable = availability[evento]

  if (triggerTable) {
    for (const [token, level] of Object.entries(triggerTable)) {
      if (level !== 'garantida') continue
      if (BASE_GUARANTEED_TOKENS.has(token)) continue

      const mappedField = FIELD_BY_GUARANTEED_TOKEN[token as LeadVariableToken]
      if (!mappedField) {
        throw new Error(
          `Variável garantida sem campo mapeado no contrato da API: ${token} (evento ${evento}).`,
        )
      }
      if (!seen.has(mappedField)) {
        seen.add(mappedField)
        fields.push(mappedField)
      }
    }
  }

  return fields
}
