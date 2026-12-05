import { z } from 'zod'
import { AUTOMATION_TRIGGERS, type AutomationTrigger } from './catalog'

/**
 * Cópia imutável da etapa gravada em message_jobs.message_snapshot na hora da inscrição.
 * O cron nunca relê automation_steps para montar o conteúdo: editar a regra depois não
 * altera envios que já foram agendados (C4).
 */
export const AutomationJobSnapshotSchema = z
  .object({
    v: z.literal(1),
    ruleId: z.number().int().positive(),
    ruleVersion: z.number().int().positive(),
    stepKey: z.string().uuid(),
    stepId: z.number().int().positive().nullable(),
    position: z.number().int().min(1).max(12),
    totalSteps: z.number().int().min(1).max(12),
    delayMinutes: z.number().int().min(0).max(43200),
    triggerEvent: z.enum(AUTOMATION_TRIGGERS),
    eventOccurredAt: z.string().datetime(),
    messageType: z.enum(['template', 'text', 'verify']),
    templateName: z.string().nullable(),
    templateLanguage: z.string().nullable(),
    templateVariablesMap: z.record(z.string(), z.string()),
    templateSnapshot: z.unknown().nullable(),
    content: z.string().max(4096).nullable(),
  })
  .strict()
  // O cron confia neste snapshot: um job de modelo sem nome/idioma ou de texto sem conteúdo nunca pode parecer válido.
  .superRefine((snap, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message })
    // position é a posição da etapa no editor (pode ser 3 com a etapa 2 desligada); totalSteps conta só as ativas.
    if (snap.messageType === 'template') {
      if (!snap.templateName?.trim()) issue('templateName', 'modelo exige nome')
      if (!snap.templateLanguage?.trim()) issue('templateLanguage', 'modelo exige idioma')
      if (snap.templateSnapshot == null) issue('templateSnapshot', 'modelo exige a cópia do modelo aprovado')
    } else if (snap.messageType === 'text' && !snap.content?.trim()) {
      issue('content', 'texto livre exige conteúdo')
    }
    // 'verify' (fatia 11) não carrega modelo nem texto: é só a conferência de compra.
  })

export type AutomationJobSnapshot = z.infer<typeof AutomationJobSnapshotSchema>

export interface BuildJobSnapshotInput {
  rule: {
    id: number
    version: number
    triggerEvent: AutomationTrigger
  }
  step: {
    id: number
    stepKey: string
    position: number
    delayMinutes: number
    messageType: string
    templateName: string | null
    templateLanguage: string | null
    templateVariablesMap: Record<string, string> | null
    templateSnapshot: unknown
    content: string | null
  }
  totalSteps: number
  eventOccurredAt: Date
}

/**
 * Monta e valida o snapshot imutável de uma etapa antes de inseri-la em message_jobs.
 * Falha cedo com erro de schema se algum campo obrigatório vier inconsistente.
 */
export function buildJobSnapshot(input: BuildJobSnapshotInput): AutomationJobSnapshot {
  const candidate = {
    v: 1 as const,
    ruleId: input.rule.id,
    ruleVersion: input.rule.version,
    stepKey: input.step.stepKey,
    stepId: input.step.id,
    position: input.step.position,
    totalSteps: input.totalSteps,
    delayMinutes: input.step.delayMinutes,
    triggerEvent: input.rule.triggerEvent,
    eventOccurredAt: input.eventOccurredAt.toISOString(),
    messageType: input.step.messageType,
    templateName: input.step.templateName,
    templateLanguage: input.step.templateLanguage,
    templateVariablesMap: { ...(input.step.templateVariablesMap ?? {}) },
    templateSnapshot: input.step.templateSnapshot ?? null,
    content: input.step.content,
  }

  return AutomationJobSnapshotSchema.parse(candidate)
}
