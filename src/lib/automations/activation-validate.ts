import { sequenceMatchesProduct } from '@/lib/recovery-sequence'
import {
  getLegacySequenceHref,
  getPlatformLabel,
  getTriggerLabel,
  type AutomationTrigger,
} from './catalog'
import { isTriggerAvailableOnPlatform } from './platform-events'
import { AUTOMATION_CART_ENABLED } from './constants'
import type { EngineStatus } from './engine-status'
import { templateMapKey } from './mapping'
import type { FlowSave } from './schemas'
import type { Problema } from './validate'

// Plataformas integradas ao motor de automações de venda.
export const ENGINE_PLATFORMS = ['hotmart', 'kiwify', 'greenn', 'zouti', 'api_propria'] as const

// Mesmo mapa usado pelo legado e pela exclusividade R2 da fatia 4
// (compra_cancelada compartilha a sequência 'cartao_recusado' do legado).
export const LEGACY_EVENT_TYPE_BY_TRIGGER: Record<AutomationTrigger, string> = {
  boleto_gerado: 'boleto',
  pix_gerado: 'pix',
  carrinho_abandonado: 'carrinho_abandonado',
  cartao_recusado: 'cartao_recusado',
  compra_cancelada: 'cartao_recusado',
  compra_aprovada: 'compra_aprovada',
}

export interface ActivationRuleRef {
  id: number
  nome: string
  plataforma: string | null
  produtoIds: readonly number[]
}

export interface ActivationValidationInput {
  flow: FlowSave
  ruleId: number
  whatsappProvider: string
  modelosLocaisAprovados: ReadonlySet<string>
  outrasRegrasAtivas: readonly ActivationRuleRef[]
  produtosDaRegra: ReadonlyArray<{ id: number; externalId: string; name: string | null }>
  sequenciaAntiga: { id: number; eventType: string; productFilter: string | null } | null
  motor: EngineStatus
}

/**
 * Confere se duas regras ativas do mesmo gatilho empatariam no pickBestRule (policy.ts).
 * Empatam exatamente quando têm o mesmo formato:
 * - plataformas: ambas nulas, ou ambas não nulas e iguais;
 * - produtos: ambas vazias, ou ambas não vazias com pelo menos um id em comum.
 */
export function rulesWouldTie(
  a: Pick<ActivationRuleRef, 'plataforma' | 'produtoIds'>,
  b: Pick<ActivationRuleRef, 'plataforma' | 'produtoIds'>,
): boolean {
  const samePlatformShape =
    (a.plataforma === null && b.plataforma === null) ||
    (a.plataforma !== null && b.plataforma === a.plataforma)

  if (!samePlatformShape) return false

  const aEmpty = a.produtoIds.length === 0
  const bEmpty = b.produtoIds.length === 0
  if (aEmpty && bEmpty) return true
  if (aEmpty || bEmpty) return false

  const bProductIds = new Set<number>(b.produtoIds)
  return a.produtoIds.some(productId => bProductIds.has(productId))
}

/**
 * Validações puras exclusivas da ativação (dependências entre tabelas entram por parâmetro).
 * Devolve apenas os códigos novos da seção C.3; a união com validateFlow(..., 'ativacao')
 * acontece no repositório.
 */
export function validateActivation(input: ActivationValidationInput): Problema[] {
  const problemas: Problema[] = []
  const provider = input.whatsappProvider.trim().toLowerCase()

  if (input.motor === 'excluida') {
    problemas.push({
      codigo: 'EMPRESA_FORA_DO_MOTOR',
      gravidade: 'erro',
      bloco: 'regras',
      mensagem:
        'Esta empresa está fora do motor de automações por decisão fixa. Não é possível ativar.',
    })
  }

  if (provider !== 'meta' && provider !== 'uazapi') {
    problemas.push({
      codigo: 'PROVEDOR_DESCONHECIDO',
      gravidade: 'erro',
      bloco: 'regras',
      mensagem:
        'O provedor de WhatsApp configurado nesta empresa não é reconhecido pelo motor. Configure Meta ou UazAPI antes de ativar.',
    })
  }

  const plataforma = input.flow.gatilho.plataforma
  if (plataforma === null) {
    problemas.push({
      codigo: 'PLATAFORMA_SEM_MOTOR',
      gravidade: 'aviso',
      bloco: 'gatilho',
      campo: 'plataforma',
      mensagem:
        'Vale para qualquer plataforma: Hotmart, Kiwify, Greenn, Zouti e API própria. Se quiser só uma, escolha no gatilho.',
    })
  } else if (!(ENGINE_PLATFORMS as readonly string[]).includes(plataforma)) {
    problemas.push({
      codigo: 'PLATAFORMA_SEM_MOTOR',
      gravidade: 'erro',
      bloco: 'gatilho',
      campo: 'plataforma',
      mensagem: `A plataforma ${getPlatformLabel(plataforma)} ainda não tem motor de automações ativo.`,
    })
  }

  if (!isTriggerAvailableOnPlatform(input.flow.gatilho.evento, plataforma)) {
    problemas.push({
      codigo: 'GATILHO_INDISPONIVEL_NA_PLATAFORMA',
      gravidade: 'erro',
      bloco: 'gatilho',
      campo: 'evento',
      mensagem: `O gatilho ${getTriggerLabel(input.flow.gatilho.evento)} não existe na ${getPlatformLabel(plataforma)}. Troque o gatilho ou a plataforma.`,
    })
  }

  if (input.flow.gatilho.evento === 'carrinho_abandonado' && !AUTOMATION_CART_ENABLED) {
    problemas.push({
      codigo: 'CARRINHO_DESLIGADO',
      gravidade: 'erro',
      bloco: 'gatilho',
      campo: 'evento',
      mensagem: 'O gatilho de carrinho abandonado está desligado no motor de automações no momento.',
    })
  }

  // Fatia 11: o bloco "Verificar compra" não é mensagem. Só as mensagens contam.
  const mensagensDoFluxo = input.flow.etapas.filter(etapa => etapa.tipo !== 'verificar_compra')
  if (mensagensDoFluxo.length > 0 && !mensagensDoFluxo.some(etapa => etapa.ativo)) {
    problemas.push({
      codigo: 'SEM_ETAPAS_ATIVAS',
      gravidade: 'erro',
      bloco: 'regras',
      mensagem: 'Ative pelo menos uma mensagem da sequência antes de ativar esta automação.',
    })
  }

  for (const etapa of input.flow.etapas) {
    if (provider === 'meta' && etapa.tipo === 'modelo' && etapa.modelo !== null) {
      const key = templateMapKey(etapa.modelo.nome, etapa.modelo.idioma)
      if (!input.modelosLocaisAprovados.has(key)) {
        problemas.push({
          codigo: 'MODELO_NAO_SINCRONIZADO',
          gravidade: 'erro',
          bloco: etapa.chave,
          campo: 'modelo',
          mensagem:
            'Este modelo ainda não foi sincronizado como aprovado. Abra Modelos da API e sincronize.',
        })
      }
    }

    if (provider === 'uazapi' && etapa.tipo === 'modelo') {
      problemas.push({
        codigo: 'MODELO_NA_UAZAPI',
        gravidade: 'erro',
        bloco: etapa.chave,
        campo: 'modelo',
        mensagem:
          'Modelo da Meta não funciona no WhatsApp não oficial. Use uma mensagem de texto.',
      })
    }
  }

  const currentScope = {
    plataforma: input.flow.gatilho.plataforma,
    produtoIds: input.flow.gatilho.produtoIds,
  }
  for (const outra of input.outrasRegrasAtivas) {
    if (outra.id === input.ruleId) continue
    if (rulesWouldTie(currentScope, outra)) {
      problemas.push({
        codigo: 'CONFLITO_REGRA_ATIVA',
        gravidade: 'erro',
        bloco: 'gatilho',
        campo: 'produtoIds',
        mensagem: `Esta automação conflita com a regra ativa "${outra.nome}" (#${outra.id}), que cobre o mesmo gatilho e alcance.`,
      })
    }
  }

  if (input.sequenciaAntiga !== null) {
    const filter = input.sequenciaAntiga.productFilter?.trim() || null
    const href = getLegacySequenceHref(input.sequenciaAntiga.eventType)
    const ondeDesligar = href ? ` em ${href}` : ''
    const mensagemBloqueio = `Já existe um fluxo antigo ligado para este evento. Enquanto ele estiver ligado, esta automação nunca envia (o fluxo antigo é o dono do evento). Desligue o fluxo antigo${ondeDesligar} antes de ativar.`

    if (input.flow.gatilho.produtoIds.length === 0) {
      if (!filter) {
        problemas.push({
          codigo: 'FLUXO_ANTIGO_ATIVO',
          gravidade: 'erro',
          bloco: 'gatilho',
          campo: 'evento',
          mensagem: mensagemBloqueio,
        })
      } else {
        problemas.push({
          codigo: 'FLUXO_ANTIGO_PARCIAL',
          gravidade: 'aviso',
          bloco: 'gatilho',
          campo: 'evento',
          mensagem: `O fluxo antigo continua valendo para o produto «${filter}»; para os outros esta automação envia.`,
        })
      }
    } else if (!filter) {
      problemas.push({
        codigo: 'FLUXO_ANTIGO_ATIVO',
        gravidade: 'erro',
        bloco: 'gatilho',
        campo: 'evento',
        mensagem: mensagemBloqueio,
      })
    } else if (input.produtosDaRegra.length > 0) {
      let matchedCount = 0
      for (const produto of input.produtosDaRegra) {
        if (sequenceMatchesProduct(filter, produto.externalId, produto.name)) {
          matchedCount += 1
        }
      }

      if (matchedCount === input.produtosDaRegra.length) {
        problemas.push({
          codigo: 'FLUXO_ANTIGO_ATIVO',
          gravidade: 'erro',
          bloco: 'gatilho',
          campo: 'evento',
          mensagem: mensagemBloqueio,
        })
      } else if (matchedCount > 0) {
        problemas.push({
          codigo: 'FLUXO_ANTIGO_PARCIAL',
          gravidade: 'aviso',
          bloco: 'gatilho',
          campo: 'evento',
          mensagem: `O fluxo antigo continua valendo para o produto «${filter}»; para os outros esta automação envia.`,
        })
      }
    }
  }

  return problemas
}
