import type {
  AutomationPlatform,
  AutomationStatus,
  AutomationTrigger,
  LeadVariableCatalogItem,
  PlatformCatalogItem,
  TriggerCatalogItem,
  VariableAvailability,
} from '@/lib/automations/catalog'
import type {
  AutomationTemplateComponent,
  FlowView,
} from '@/lib/automations/schemas'
import type { Graph } from '@/lib/automations/flow-graph'
import type { GraphSimulationResult } from '@/lib/automations/graph-simulation'
import type { SimulationResult, SummaryLine } from '@/lib/automations/simulation'
import type { Problema } from '@/lib/automations/validate'

export interface ClientCheckoutProduct {
  id: number
  platform: string
  externalId: string
  name: string | null
  variables: Record<string, string>
  lastSeenAt: string | null
  events30d: number
}

export interface AutomationListItemDto {
  id: number
  nome: string
  status: AutomationStatus
  plataforma: AutomationPlatform | null
  evento: AutomationTrigger
  eventoRotulo: string
  produtos: Array<{ id: number; nome: string }>
  etapas: number
  resumoTempos: string
  erros: number
  avisos: number
  atualizadoEm: string
}

export interface LegacySequenceSummaryDto {
  tipo: string
  nome: string
  mensagens: number
  filtroProduto: string | null
  href: string | null
}

export interface AutomationListResponseDto {
  automacoes: AutomationListItemDto[]
  fluxosAntigos: LegacySequenceSummaryDto[]
  motor?: EngineStatusDto
}

export interface AutomationDetailResponseDto {
  automacao: FlowView
  problemas: Problema[]
  somenteLeitura: boolean
  grafo?: Graph
}

export interface AutomationSaveResponseDto {
  automacao: FlowView
  problemas: Problema[]
  avisos: string[]
  grafo?: Graph
}

export interface AutomationCatalogResponseDto {
  plataformas: readonly PlatformCatalogItem[]
  gatilhos: readonly TriggerCatalogItem[]
  variaveisLead: readonly LeadVariableCatalogItem[]
  disponibilidade: Record<AutomationTrigger, Record<string, VariableAvailability>>
  avisosPlataforma: Record<string, Partial<Record<string, string>>>
  produtos: ClientCheckoutProduct[]
  whatsappProvider: string
  metaConfigurada: boolean
  motor?: EngineStatusDto
}

export interface MetaTemplateOption {
  name: string
  language: string
  category: string | null
  status: string
  body: string | null
  footer: string | null
  components: AutomationTemplateComponent[]
}

export interface ApiErrorPayload {
  error?: string
  codigo?: string
  campos?: Record<string, string[] | undefined>
}

export type EngineState = 'ligado' | 'desligado' | 'excluida'

export interface EngineStatusDto {
  estado: EngineState
  /** Fatia 10: "Pausar tudo" ligado na empresa. Ausente quando não foi possível ler. */
  pausaGeral?: boolean
}

export interface ActivationPreviewDto {
  revisao: number
  statusAtual: AutomationStatus
  acao: 'ativar' | 'retomar' | null
  podeAtivar: boolean
  bloqueios: Problema[]
  avisos: Problema[]
  resumo: SummaryLine[]
  simulacao: SimulationResult
  caminhos?: GraphSimulationResult
  motor: EngineStatusDto
}

export interface AutomationTransitionResponseDto {
  automacao: FlowView
  problemas: Problema[]
  somenteLeitura: boolean
  motor: EngineStatusDto
  limpezaPendente?: boolean
  jobsCancelados?: number
}
