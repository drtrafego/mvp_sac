import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { recoveryLeads } from '@/lib/db/schema'
import { getInheritedPauseFields } from '@/lib/bot-pause'

export interface CreateImportedLeadInput {
  companyId: number
  phone: string
  channel?: 'whatsapp' | 'instagram' | 'email' | 'mineracao'
  platform?: string
  eventType?: string
  name?: string | null
  email?: string | null
  productName?: string | null
  productValue?: number
  trackingSource?: string | null
  rawPayload?: unknown
  status?: string
  pipelineStage?: string
}

export interface CreatedImportedLead {
  id: number
  phone: string
  channel: string | null
}

/**
 * Cria (ou reconcilia pelo índice único de chat/importação) um lead importado
 * herdando os campos de pausa ativos da empresa para o canal informado.
 *
 * Compartilhado entre a importação em lote (`POST /api/leads/import`) e a
 * aplicação de tag por lista (`POST /api/v1/companies/[idOrSlug]/leads/tags/apply-list`
 * com `createMissing=true`). Não dispara mensagem nem inclui o lead em fila.
 */
export async function createImportedLead(input: CreateImportedLeadInput): Promise<CreatedImportedLead> {
  const channel = input.channel ?? 'whatsapp'
  const platform = input.platform ?? 'import_planilha'
  const eventType = input.eventType ?? 'atendimento'
  const name = input.name ?? null
  const email = input.email ?? null
  const productName = input.productName ?? 'Produto Principal'
  const productValue = input.productValue ?? 0
  const trackingSource = input.trackingSource ?? null

  const [created] = await db
    .insert(recoveryLeads)
    .values({
      ...(await getInheritedPauseFields(input.companyId, channel)),
      companyId: input.companyId,
      platform,
      eventType,
      channel,
      phone: input.phone,
      name,
      email,
      productName,
      productValue,
      trackingSource,
      rawPayload: input.rawPayload,
      status: input.status ?? 'pending',
      pipelineStage: input.pipelineStage,
    })
    .onConflictDoUpdate({
      target: [recoveryLeads.companyId, recoveryLeads.phone],
      targetWhere: sql`${recoveryLeads.platform} in ('instagram', 'sac', 'hermes', 'import_planilha')`,
      set: {
        name: name ? sql`coalesce(nullif(${recoveryLeads.name}, ''), ${name})` : undefined,
        email: email ? sql`coalesce(nullif(${recoveryLeads.email}, ''), ${email})` : undefined,
        productName: productName ? sql`coalesce(nullif(${recoveryLeads.productName}, ''), ${productName})` : undefined,
        productValue: productValue > 0 ? sql`coalesce(${recoveryLeads.productValue}, ${productValue})` : undefined,
        trackingSource: trackingSource ? sql`coalesce(nullif(${recoveryLeads.trackingSource}, ''), ${trackingSource})` : undefined,
        updatedAt: new Date(),
      },
    })
    .returning({
      id: recoveryLeads.id,
      phone: recoveryLeads.phone,
      channel: recoveryLeads.channel,
    })

  return created
}
