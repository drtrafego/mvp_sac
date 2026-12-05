import { z } from 'zod'
import {
  AUTOMATION_PLATFORMS,
  AUTOMATION_STATUSES,
  AUTOMATION_TRIGGERS,
  type AutomationPlatform,
  type AutomationStatus,
  type AutomationTrigger,
} from './catalog'

export {
  AUTOMATION_PLATFORMS,
  AUTOMATION_STATUSES,
  AUTOMATION_TRIGGERS,
  type AutomationPlatform,
  type AutomationStatus,
  type AutomationTrigger,
}

// Teto de MENSAGENS por automação (o nome fica por compatibilidade). Blocos "Verificar compra" não entram nesta conta.
export const MAX_AUTOMATION_STEPS = 8
// Teto de blocos do fluxo inteiro (mensagens mais verificações). Persistência: automation_steps.position de 1 a 12.
export const MAX_FLOW_STEPS = 12
export const MAX_TOTAL_DELAY_MINUTES = 43200 // 30 dias em minutos

const Hhmm = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Horário inválido (use HH:MM).')

export const SendWindowSchema = z
  .object({
    dias: z
      .array(z.number().int().min(0).max(6))
      .min(1, 'Escolha pelo menos um dia da semana.')
      .max(7)
      .refine(dias => new Set(dias).size === dias.length, 'Dia repetido'),
    inicio: Hhmm,
    fim: Hhmm,
  })
  .strict()
  .refine(window => window.fim > window.inicio, {
    message: 'O fim precisa ser depois do início',
    path: ['fim'],
  })

export const StopOnSchema = z
  .object({
    pagamento: z.boolean(),
    reembolso: z.boolean(),
    resposta: z.boolean(),
  })
  .strict()

export const TriggerSchema = z
  .object({
    plataforma: z.enum(AUTOMATION_PLATFORMS).nullable(),
    evento: z.enum(AUTOMATION_TRIGGERS),
    produtoIds: z
      .array(z.number().int().positive().max(2147483647))
      .max(50, 'No máximo 50 produtos por automação.')
      .refine(ids => new Set(ids).size === ids.length, 'Produto repetido'),
  })
  .strict()

const VariableMapSchema = z
  .record(
    z.string().regex(/^[A-Za-z0-9_]{1,60}$/, 'Chave de variável do modelo inválida.'),
    z.string().max(1000).refine(value => !value.includes('\u0000'), 'Texto inválido.'),
  )
  .refine(map => Object.keys(map).length <= 20, 'No máximo 20 variáveis por modelo.')

const StepBase = {
  chave: z.string().uuid('Chave da etapa inválida.'),
  esperarMinutos: z.number().int().min(0).max(MAX_TOTAL_DELAY_MINUTES),
  ativo: z.boolean(),
}

export const TemplateSelectionSchema = z
  .object({
    nome: z.string().min(1).max(512).refine(value => !value.includes('\u0000'), 'Texto inválido.'),
    idioma: z
      .string()
      .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'Idioma do modelo inválido.'),
    variaveis: VariableMapSchema,
  })
  .strict()

export const TemplateStepSchema = z
  .object({
    ...StepBase,
    tipo: z.literal('modelo'),
    modelo: TemplateSelectionSchema.nullable(),
  })
  .strict()

export const TextStepSchema = z
  .object({
    ...StepBase,
    tipo: z.literal('texto'),
    texto: z.string().max(4096).refine(value => !value.includes('\u0000'), 'Texto inválido.'),
  })
  .strict()

// Fatia 11: bloco "Verificar compra". Espera esperarMinutos (relativo ao bloco anterior), confere se a pessoa comprou depois do evento.
// Comprou: encerra a inscrição com motivo 'pagou'. Não comprou: o fluxo segue. Não manda nada.
export const VerifyStepSchema = z
  .object({
    ...StepBase,
    tipo: z.literal('verificar_compra'),
  })
  .strict()

// Só as etapas que mandam mensagem (prévia, renderização, validação de texto e modelo).
export const MessageStepSchema = z.discriminatedUnion('tipo', [
  TemplateStepSchema,
  TextStepSchema,
])

export const StepSchema = z.discriminatedUnion('tipo', [
  TemplateStepSchema,
  TextStepSchema,
  VerifyStepSchema,
])

export const RulesSchema = z
  .object({
    janela: SendWindowSchema.nullable(),
    pararQuando: StopOnSchema,
    maxPor24h: z.number().int().min(1).max(5),
  })
  .strict()

export const FlowSaveSchema = z
  .object({
    revisao: z.number().int().positive().max(2147483647),
    nome: z.string().trim().min(1, 'Informe o nome da automação.').max(120).refine(value => !value.includes('\u0000'), 'Texto inválido.'),
    gatilho: TriggerSchema,
    regras: RulesSchema,
    etapas: z
      .array(StepSchema)
      .max(MAX_FLOW_STEPS, 'No máximo 12 blocos por automação.'),
  })
  .strict()
  .superRefine((flow, ctx) => {
    const seenKeys = new Set<string>()
    let totalMinutes = 0

    const totalMensagens = flow.etapas.filter(etapa => etapa.tipo !== 'verificar_compra').length
    if (totalMensagens > MAX_AUTOMATION_STEPS) {
      ctx.addIssue({
        code: 'custom',
        message: 'No máximo 8 mensagens por automação.',
        path: ['etapas'],
      })
    }

    for (let i = 0; i < flow.etapas.length; i++) {
      const etapa = flow.etapas[i]
      if (seenKeys.has(etapa.chave)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Chave da etapa repetida.',
          path: ['etapas', i, 'chave'],
        })
      } else {
        seenKeys.add(etapa.chave)
      }
      totalMinutes += etapa.esperarMinutos
    }

    if (totalMinutes > MAX_TOTAL_DELAY_MINUTES) {
      ctx.addIssue({
        code: 'custom',
        message: 'O fluxo inteiro passa de 30 dias',
        path: ['etapas'],
      })
    }
  })

export const CreateAutomationSchema = z
  .object({
    nome: z.string().trim().min(1, 'Informe o nome da automação.').max(120).refine(value => !value.includes('\u0000'), 'Texto inválido.'),
    gatilho: TriggerSchema,
  })
  .strict()

export const ArchiveAutomationSchema = z
  .object({ revisao: z.number().int().positive().max(2147483647).optional() })
  .strict()

export const ActivateAutomationSchema = z
  .object({
    revisao: z.number().int().positive().max(2147483647),
    confirmacao: z.literal(true, { errorMap: () => ({ message: 'Confirme que quer ativar.' }) }),
  })
  .strict()

export const PauseAutomationSchema = z
  .object({ revisao: z.number().int().positive().max(2147483647) })
  .strict()

export const ResumeAutomationSchema = PauseAutomationSchema

export const AutomationIdParamSchema = z.coerce
  .number()
  .int()
  .positive()
  .max(2147483647)

export const PreviewSchema = z
  .object({
    gatilho: TriggerSchema,
    fonte: z.enum(['auto', 'ficticio']).default('auto'),
    etapa: MessageStepSchema.optional(),
  })
  .strict()

export const ProductVariablesSchema = z
  .object({
    variaveis: z
      .record(
        z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Chave de variável de produto inválida.'),
        z.string().trim().min(1, 'O valor da variável não pode ficar vazio.').max(1000).refine(value => !value.includes('\u0000'), 'Texto inválido.'),
      )
      .refine(map => Object.keys(map).length <= 20, 'No máximo 20 variáveis por produto'),
  })
  .strict()

export type SendWindow = z.infer<typeof SendWindowSchema>
export type StopOn = z.infer<typeof StopOnSchema>
export type Trigger = z.infer<typeof TriggerSchema>
export type Rules = z.infer<typeof RulesSchema>
export type TemplateSelection = z.infer<typeof TemplateSelectionSchema>
export type TemplateStep = z.infer<typeof TemplateStepSchema>
export type TextStep = z.infer<typeof TextStepSchema>
export type Step = z.infer<typeof StepSchema>
export type MessageStep = z.infer<typeof MessageStepSchema>
export type VerifyStep = z.infer<typeof VerifyStepSchema>
export type FlowSave = z.infer<typeof FlowSaveSchema>
export type CreateAutomationInput = z.infer<typeof CreateAutomationSchema>
export type ArchiveAutomationInput = z.infer<typeof ArchiveAutomationSchema>
export type ActivateAutomationInput = z.infer<typeof ActivateAutomationSchema>
export type PauseAutomationInput = z.infer<typeof PauseAutomationSchema>
export type ResumeAutomationInput = z.infer<typeof ResumeAutomationSchema>
export type PreviewInput = z.infer<typeof PreviewSchema>
export type ProductVariablesInput = z.infer<typeof ProductVariablesSchema>

export interface AutomationTemplateComponent {
  type: string
  format?: string
  text?: string
  buttons?: Array<{
    type: string
    text?: string
    url?: string
    example?: unknown
  }>
  example?: unknown
}

export interface AutomationTemplateSnapshot {
  name?: string
  language?: string
  category?: string | null
  status: string
  body?: string | null
  footer?: string | null
  components?: AutomationTemplateComponent[]
  checkedAt?: string
}

export interface CheckedTemplateSummary {
  status: string
  categoria: string | null
  corpo: string | null
  rodape: string | null
  conferidoEm: string | null
}

export type FlowStepView = Step & {
  minutosDesdeEvento: number
  modeloConferido: CheckedTemplateSummary | null
}

export interface FlowView extends Omit<FlowSave, 'etapas'> {
  id: number
  status: AutomationStatus
  criadoEm: string
  atualizadoEm: string
  etapas: FlowStepView[]
}
