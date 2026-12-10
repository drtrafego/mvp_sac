import { sequenceMatchesProduct } from '@/lib/recovery-sequence'
import {
  getLegacySequenceHref,
  getPlatformLabel,
  getTriggerLabel,
  type AutomationTrigger,
} from './catalog'
import { isTriggerAvailableOnPlatform } from './platform-events'
import { isCartEnabledForCompany, AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY } from './constants'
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
  /** Slug da empresa (mesma normalização de engine-flag: trim + minúsculas). Ausente = nenhuma plataforma barrada. */
  empresaSlug?: string | null
}

/**
 * Plataformas desta empresa que ainda seguem no fluxo antigo (AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY).
 * Pura: só lê a constante. Slug vazio ou desconhecido devolve lista vazia (outras empresas não mudam em nada).
 */
export function getPlatformsOnLegacyFlow(companySlug: string | null | undefined): readonly string[] {
  const slug = typeof companySlug === 'string' ? companySlug.trim().toLowerCase() : ''
  if (!slug) return []
  for (const [key, platforms] of Object.entries(AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY)) {
    if (key.trim().toLowerCase() === slug) return platforms
  }
  return []
}

function joinPtBr(items: readonly string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} ou ${items[items.length - 1]}`
}

function legacyPlatformNames(platforms: readonly string[]): string {
  const names = platforms.map(platform => getPlatformLabel(platform))
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}`
}

/** Plataformas liberadas para esta empresa, em texto: "Hotmart, Greenn, Zouti ou a API de eventos". */
function alternativePlatformsText(blocked: readonly string[]): string {
  const rest = ENGINE_PLATFORMS.filter(platform => !blocked.includes(platform))
  const labels = rest.filter(platform => platform !== 'api_propria').map(platform => getPlatformLabel(platform))
  if (rest.includes('api_propria')) labels.push('a API de eventos')
  return joinPtBr(labels)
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

  // Plataforma que a rota do webhook desta empresa ainda trata no fluxo antigo: o motor nunca é chamado ali, então a regra jamais dispara.
  const plataformasNoFluxoAntigo = getPlatformsOnLegacyFlow(input.empresaSlug)
  if (plataformasNoFluxoAntigo.length > 0) {
    const nomes = legacyPlatformNames(plataformasNoFluxoAntigo)
    const verbo = plataformasNoFluxoAntigo.length === 1 ? 'segue' : 'seguem'
    if (plataforma !== null && plataformasNoFluxoAntigo.includes(plataforma)) {
      problemas.push({
        codigo: 'PLATAFORMA_NO_FLUXO_ANTIGO',
        gravidade: 'erro',
        bloco: 'gatilho',
        campo: 'plataforma',
        mensagem: `${plataformasNoFluxoAntigo.length === 1 ? 'A' : 'As plataformas'} ${nomes} desta empresa ${verbo} no fluxo antigo; use ${alternativePlatformsText(plataformasNoFluxoAntigo)}.`,
      })
    } else if (plataforma === null) {
      problemas.push({
        codigo: 'PLATAFORMA_NO_FLUXO_ANTIGO',
        gravidade: 'aviso',
        bloco: 'gatilho',
        campo: 'plataforma',
        mensagem: `${plataformasNoFluxoAntigo.length === 1 ? 'A' : 'As plataformas'} ${nomes} desta empresa ${verbo} no fluxo antigo e não ${plataformasNoFluxoAntigo.length === 1 ? 'dispara' : 'disparam'} por esta automação. Ela vale para ${alternativePlatformsText(plataformasNoFluxoAntigo)}.`,
      })
    }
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

  if (input.flow.gatilho.evento === 'carrinho_abandonado' && !isCartEnabledForCompany(input.empresaSlug)) {
    problemas.push({
      codigo: 'CARRINHO_DESLIGADO',
      gravidade: 'erro',
      bloco: 'gatilho',
      campo: 'evento',
      mensagem: 'O gatilho de carrinho abandonado está desligado no motor de automações para esta empresa no momento.',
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
