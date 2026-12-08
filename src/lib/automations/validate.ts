import {
  extractTemplateVariableKeys,
  isSupportedVariableSource,
  templateVariableMapKey,
} from '@/lib/lead-template-variables'
import { hasUnsupportedDynamicComponents } from '@/lib/meta-template-utils'
import {
  getPlatformLabel,
  getPlatformVariableWarning,
  getTriggerLabel,
  getVariableAvailability,
  isRecoveryTrigger,
  parseProductVariableToken,
} from './catalog'
import { MIN_STEP_SPACING_MINUTES } from './constants'
import type { GraphProblemaCodigo } from './flow-graph'
import { templateMapKey } from './mapping'
import type { AutomationTemplateSnapshot, FlowSave } from './schemas'

export type ProblemaGravidade = 'erro' | 'aviso'

export type ProblemaCodigo =
  | 'SEM_ETAPAS'
  | 'PARAR_AO_PAGAR' // legado: não é mais emitido (fatia 11); fica no tipo para telas e testes antigos
  | 'SEM_VERIFICAR_COMPRA'
  | 'VERIFICAR_COMPRA_SEM_SENTIDO'
  | 'PRIMEIRA_ESPERA_CURTA'
  | 'ESPERA_CURTA'
  | 'MODELO_NAO_ESCOLHIDO'
  | 'MODELO_NAO_APROVADO'
  | 'MODELO_NAO_CONFERIDO'
  | 'MODELO_NAO_SUPORTADO'
  | 'MODELO_MARKETING'
  | 'VARIAVEL_SEM_ORIGEM'
  | 'VALOR_FIXO_INVALIDO'
  | 'TEXTO_VAZIO'
  | 'TEXTO_NA_API_OFICIAL'
  | 'VARIAVEL_DESCONHECIDA'
  | 'VARIAVEL_FORA_DO_GATILHO'
  | 'VARIAVEL_PODE_FALTAR'
  | 'VARIAVEL_PRODUTO_SEM_VALOR'
  | 'CARRINHO'
  | 'PRODUTO_OUTRA_PLATAFORMA'
  | 'MODELO_NAO_SINCRONIZADO'
  | 'MODELO_NA_UAZAPI'
  | 'PROVEDOR_DESCONHECIDO'
  | 'PLATAFORMA_SEM_MOTOR'
  | 'CARRINHO_DESLIGADO'
  | 'SEM_ETAPAS_ATIVAS'
  | 'CONFLITO_REGRA_ATIVA'
  | 'FLUXO_ANTIGO_ATIVO'
  | 'FLUXO_ANTIGO_PARCIAL'
  | 'PLATAFORMA_NO_FLUXO_ANTIGO'
  | 'EMPRESA_FORA_DO_MOTOR'
  | 'VARIAVEL_NAO_VEM_DA_PLATAFORMA'
  | 'GATILHO_INDISPONIVEL_NA_PLATAFORMA'
  | GraphProblemaCodigo

export interface Problema {
  codigo: ProblemaCodigo
  gravidade: ProblemaGravidade
  bloco: 'gatilho' | 'regras' | string
  campo?: string
  mensagem: string
}

export interface ValidateFlowProduct {
  id: number
  platform: string
  name?: string | null
  variables: Record<string, string>
}

export interface ValidateFlowContext {
  modelos: Map<string, AutomationTemplateSnapshot | null> | null
  produtos: readonly ValidateFlowProduct[]
  whatsappProvider: string
}

const TEXT_TOKEN_REGEX = /\{([a-z_]+(?:\.[a-z0-9_]+)?)\}/gi
const EXACT_BRACE_TOKEN_REGEX = /^\{[^{}\s]+\}$/
const INVALID_META_FIXED_VALUE_REGEX = /[\r\n\t]| {4,}/

function extractSnapshotBody(snapshot: AutomationTemplateSnapshot): string | null {
  if (typeof snapshot.body === 'string' && snapshot.body.length > 0) return snapshot.body
  const bodyComponent = snapshot.components?.find(
    component => typeof component.type === 'string' && component.type.toUpperCase() === 'BODY',
  )
  return typeof bodyComponent?.text === 'string' ? bodyComponent.text : null
}

function validateVariableToken(
  token: string,
  flow: FlowSave,
  productsById: ReadonlyMap<number, ValidateFlowProduct>,
  bloco: string,
  campo: string | undefined,
  problemas: Problema[],
  strict = false,
): void {
  if (isSupportedVariableSource(token)) {
    const availability = getVariableAvailability(flow.gatilho.evento, token)
    if (availability === 'indisponivel') {
      problemas.push({
        codigo: 'VARIAVEL_FORA_DO_GATILHO',
        gravidade: 'erro',
        bloco,
        ...(campo ? { campo } : {}),
        mensagem: `A variável ${token} não existe no evento "${getTriggerLabel(flow.gatilho.evento)}".`,
      })
      return
    }

    const platformWarning = getPlatformVariableWarning(flow.gatilho.plataforma, token)
    if (platformWarning) {
      problemas.push({
        codigo: strict ? 'VARIAVEL_NAO_VEM_DA_PLATAFORMA' : 'VARIAVEL_PODE_FALTAR',
        gravidade: strict ? 'erro' : 'aviso',
        bloco,
        ...(campo ? { campo } : {}),
        mensagem: `${token}: ${platformWarning}`,
      })
      return
    }

    if (availability === 'pode_faltar') {
      problemas.push({
        codigo: 'VARIAVEL_PODE_FALTAR',
        gravidade: 'aviso',
        bloco,
        ...(campo ? { campo } : {}),
        mensagem: `A variável ${token} pode vir vazia em alguns pedidos.`,
      })
    }
    return
  }

  const productVarKey = parseProductVariableToken(token)
  if (productVarKey !== null) {
    if (flow.gatilho.produtoIds.length === 0) {
      problemas.push({
        codigo: 'VARIAVEL_PRODUTO_SEM_VALOR',
        gravidade: 'erro',
        bloco,
        ...(campo ? { campo } : {}),
        mensagem: `A variável ${token} exige escolher produtos específicos no gatilho.`,
      })
      return
    }

    const missingProducts: string[] = []
    for (const productId of flow.gatilho.produtoIds) {
      const product = productsById.get(productId)
      const value = product?.variables?.[productVarKey]
      if (!product || typeof value !== 'string' || !value.trim()) {
        missingProducts.push(product?.name || `#${productId}`)
      }
    }

    if (missingProducts.length > 0) {
      problemas.push({
        codigo: 'VARIAVEL_PRODUTO_SEM_VALOR',
        gravidade: 'erro',
        bloco,
        ...(campo ? { campo } : {}),
        mensagem: `A variável ${token} não está preenchida em todos os produtos escolhidos (${missingProducts.join(', ')}).`,
      })
    }
    return
  }

  problemas.push({
    codigo: 'VARIAVEL_DESCONHECIDA',
    gravidade: 'erro',
    bloco,
    ...(campo ? { campo } : {}),
    mensagem: `A variável ${token} não existe. Escolha uma variável da lista.`,
  })
}

export function validateFlow(
  flow: FlowSave,
  ctx: ValidateFlowContext,
  modo: 'editor' | 'ativacao' = 'editor',
): Problema[] {
  const problemas: Problema[] = []
  const productsById = new Map<number, ValidateFlowProduct>(
    ctx.produtos.map(product => [product.id, product]),
  )
  const recovery = isRecoveryTrigger(flow.gatilho.evento)

  // 1. Validações do bloco "Gatilho"
  if (!flow.etapas.some(etapa => etapa.tipo !== 'verificar_compra')) {
    problemas.push({
      codigo: 'SEM_ETAPAS',
      gravidade: 'erro',
      bloco: 'gatilho',
      mensagem: 'Adicione pelo menos uma mensagem.',
    })
  }

  if (flow.gatilho.evento === 'carrinho_abandonado') {
    problemas.push({
      codigo: 'CARRINHO',
      gravidade: 'aviso',
      bloco: 'gatilho',
      campo: 'evento',
      mensagem: 'Carrinho abandonado é mensagem de venda; use com cuidado.',
    })
  }

  if (flow.gatilho.plataforma !== null && flow.gatilho.produtoIds.length > 0) {
    for (const productId of flow.gatilho.produtoIds) {
      const product = productsById.get(productId)
      if (product && product.platform !== flow.gatilho.plataforma) {
        problemas.push({
          codigo: 'PRODUTO_OUTRA_PLATAFORMA',
          gravidade: 'erro',
          bloco: 'gatilho',
          campo: 'produtoIds',
          mensagem: `O produto ${product.name || `#${product.id}`} é da ${getPlatformLabel(product.platform)}; esta automação é da ${getPlatformLabel(flow.gatilho.plataforma)}.`,
        })
      }
    }
  }

  // 2. Validações do bloco "Regras de envio"
  // Fatia 11: ninguém é obrigado a parar ao pagar. Lembrete de pagamento sem "Verificar compra" e sem a opção "Parar quando a pessoa
  // pagar" só ganha um AVISO (nunca bloqueia salvar nem ativar).
  if (
    recovery &&
    !flow.regras.pararQuando.pagamento &&
    !flow.etapas.some(etapa => etapa.tipo === 'verificar_compra' && etapa.ativo)
  ) {
    problemas.push({
      codigo: 'SEM_VERIFICAR_COMPRA',
      gravidade: 'aviso',
      bloco: 'regras',
      campo: 'pararQuando.pagamento',
      mensagem: "Sem 'Verificar compra', quem já pagou também recebe.",
    })
  }

  // 3. Validações de cada etapa (espera + mensagem)
  for (let index = 0; index < flow.etapas.length; index++) {
    const etapa = flow.etapas[index]
    const bloco = etapa.chave

    // Fatia 11: sem piso de 30 minutos e sem espaçamento obrigatório. Duas mensagens coladas geram só um AVISO.
    if (
      index > 0 &&
      etapa.tipo !== 'verificar_compra' &&
      flow.etapas[index - 1].tipo !== 'verificar_compra' &&
      etapa.esperarMinutos < MIN_STEP_SPACING_MINUTES
    ) {
      problemas.push({
        codigo: 'ESPERA_CURTA',
        gravidade: 'aviso',
        bloco,
        campo: 'esperarMinutos',
        mensagem: `Espaço curto entre as mensagens (menos de ${MIN_STEP_SPACING_MINUTES} minutos). Podem sair quase juntas. Se for de propósito, tudo bem.`,
      })
    }

    // "Verificar compra" não tem texto nem modelo: nada mais a validar aqui.
    if (etapa.tipo === 'verificar_compra') {
      if (!recovery) {
        problemas.push({
          codigo: 'VERIFICAR_COMPRA_SEM_SENTIDO',
          gravidade: 'aviso',
          bloco,
          campo: 'tipo',
          mensagem: 'Verificar compra só faz efeito em lembrete de pagamento. Neste gatilho ele é ignorado.',
        })
      }
      continue
    }

    if (etapa.tipo === 'modelo') {
      if (!etapa.modelo) {
        problemas.push({
          codigo: 'MODELO_NAO_ESCOLHIDO',
          gravidade: 'erro',
          bloco,
          campo: 'modelo',
          mensagem: 'Escolha um modelo aprovado da Meta para esta mensagem.',
        })
        continue
      }

      const key = templateMapKey(etapa.modelo.nome, etapa.modelo.idioma)
      const snapshot = ctx.modelos ? (ctx.modelos.get(key) ?? null) : null
      let bodyKeys: string[] | null = null

      if (!snapshot) {
        problemas.push({
          codigo: 'MODELO_NAO_CONFERIDO',
          gravidade: modo === 'ativacao' ? 'erro' : 'aviso',
          bloco,
          campo: 'modelo',
          mensagem:
            modo === 'ativacao'
              ? 'Não foi possível conferir este modelo na Meta. Salve a automação de novo, com a conexão ativa, antes de ativar.'
              : 'Não foi possível conferir este modelo na Meta agora. Salve novamente quando a conexão estiver ativa.',
        })
      } else {
        if (snapshot.status !== 'APPROVED') {
          problemas.push({
            codigo: 'MODELO_NAO_APROVADO',
            gravidade: 'erro',
            bloco,
            campo: 'modelo',
            mensagem:
              snapshot.status === 'NAO_ENCONTRADO'
                ? 'Este modelo não foi encontrado na conta do WhatsApp oficial.'
                : `Este modelo está com status "${snapshot.status}" na Meta. Só modelos aprovados podem ser enviados.`,
          })
        }

        if (
          Array.isArray(snapshot.components) &&
          snapshot.components.length > 0 &&
          hasUnsupportedDynamicComponents(snapshot.components)
        ) {
          problemas.push({
            codigo: 'MODELO_NAO_SUPORTADO',
            gravidade: 'erro',
            bloco,
            campo: 'modelo',
            mensagem:
              'Este modelo tem cabeçalho ou botão com variável, que a automação ainda não preenche.',
          })
        }

        if (snapshot.category?.toUpperCase() === 'MARKETING') {
          problemas.push({
            codigo: 'MODELO_MARKETING',
            gravidade: 'aviso',
            bloco,
            campo: 'modelo',
            mensagem:
              'Modelo de marketing custa mais e a Meta pode limitar a entrega. Para aviso de compra, prefira um modelo de utilidade.',
          })
        }

        const body = extractSnapshotBody(snapshot)
        if (body !== null && body.length > 0) {
          bodyKeys = extractTemplateVariableKeys(body)
        }
      }

      const entriesToValidate: Array<{ campo: string; rawValue: string }> = []
      if (bodyKeys !== null) {
        for (const rawKey of bodyKeys) {
          const mapKey = templateVariableMapKey(rawKey)
          const rawValue = etapa.modelo.variaveis[mapKey] ?? etapa.modelo.variaveis[rawKey]
          if (typeof rawValue !== 'string' || !rawValue.trim()) {
            problemas.push({
              codigo: 'VARIAVEL_SEM_ORIGEM',
              gravidade: 'erro',
              bloco,
              campo: mapKey,
              mensagem: `Defina a origem da variável {{${mapKey}}} do modelo.`,
            })
          } else {
            entriesToValidate.push({ campo: mapKey, rawValue })
          }
        }
      } else {
        for (const [mapKey, rawValue] of Object.entries(etapa.modelo.variaveis)) {
          if (typeof rawValue === 'string' && rawValue.trim()) {
            entriesToValidate.push({ campo: mapKey, rawValue })
          }
        }
      }

      for (const { campo, rawValue } of entriesToValidate) {
        const trimmed = rawValue.trim()
        if (
          isSupportedVariableSource(trimmed) ||
          parseProductVariableToken(trimmed) !== null ||
          EXACT_BRACE_TOKEN_REGEX.test(trimmed)
        ) {
          validateVariableToken(
            trimmed,
            flow,
            productsById,
            bloco,
            campo,
            problemas,
            modo === 'ativacao',
          )
        } else if (INVALID_META_FIXED_VALUE_REGEX.test(rawValue)) {
          problemas.push({
            codigo: 'VALOR_FIXO_INVALIDO',
            gravidade: 'erro',
            bloco,
            campo,
            mensagem:
              'O valor fixo de um modelo não pode ter quebra de linha, tabulação nem 4 ou mais espaços seguidos.',
          })
        }
      }
      continue
    }

    // Etapa de mensagem de texto livre
    if (ctx.whatsappProvider.trim().toLowerCase() === 'meta') {
      problemas.push({
        codigo: 'TEXTO_NA_API_OFICIAL',
        gravidade: 'erro',
        bloco,
        campo: 'tipo',
        mensagem:
          'No WhatsApp oficial, quem só gerou um boleto nunca conversou com vocês, então a Meta só deixa enviar modelo aprovado.',
      })
    }

    if (!etapa.texto.trim()) {
      problemas.push({
        codigo: 'TEXTO_VAZIO',
        gravidade: 'erro',
        bloco,
        campo: 'texto',
        mensagem: 'Escreva o texto da mensagem.',
      })
      continue
    }

    const seenTokens = new Set<string>()
    for (const match of etapa.texto.matchAll(TEXT_TOKEN_REGEX)) {
      const token = match[0]
      if (seenTokens.has(token)) continue
      seenTokens.add(token)
      validateVariableToken(
        token,
        flow,
        productsById,
        bloco,
        'texto',
        problemas,
        modo === 'ativacao',
      )
    }
  }

  return problemas
}

export function countProblems(problemas: readonly Problema[]): { erros: number; avisos: number } {
  let erros = 0
  let avisos = 0
  for (const problema of problemas) {
    if (problema.gravidade === 'erro') erros += 1
    else avisos += 1
  }
  return { erros, avisos }
}
