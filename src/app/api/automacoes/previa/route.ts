import type { NextResponse } from 'next/server'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { requireCompanyRole } from '@/lib/auth'
import { db } from '@/lib/db'
import { checkoutProducts, recoveryLeads, settings } from '@/lib/db/schema'
import { listAllMetaTemplates } from '@/lib/whatsapp/meta'
import {
  buildExampleLead,
  computeSharedProductVariables,
  formatShortDateBr,
  maskLeadForPreview,
  triggerToRecoveryEventType,
} from '@/lib/automations/example-lead'
import {
  AutomationError,
  automationErrorResponse,
  jsonNoStore,
  readJson,
} from '@/lib/automations/http'
import { templateMapKey } from '@/lib/automations/mapping'
import { renderAutomationStep, type RenderResult } from '@/lib/automations/render'
import { PreviewSchema } from '@/lib/automations/schemas'
import type { TemplateLead } from '@/lib/lead-template-variables'

export const dynamic = 'force-dynamic'

interface PreviewResponse {
  exemplo: {
    origem: 'lead_real' | 'ficticio'
    descricao: string
    campos: TemplateLead
  }
  variaveisProduto: Record<string, string>
  renderizado?: RenderResult
}

function extractBodyFromMetaEntry(entry: Record<string, unknown>): string | null {
  if (typeof entry.body === 'string') return entry.body
  if (!Array.isArray(entry.components)) return null
  for (const rawComponent of entry.components) {
    if (!rawComponent || typeof rawComponent !== 'object') continue
    const component = rawComponent as Record<string, unknown>
    if (
      typeof component.type === 'string' &&
      component.type.toUpperCase() === 'BODY' &&
      typeof component.text === 'string'
    ) {
      return component.text
    }
  }
  return null
}

function extractLanguageFromMetaEntry(entry: Record<string, unknown>): string | null {
  if (typeof entry.language === 'string') return entry.language
  if (
    entry.language &&
    typeof entry.language === 'object' &&
    typeof (entry.language as { code?: unknown }).code === 'string'
  ) {
    return (entry.language as { code: string }).code
  }
  return null
}

async function resolveMetaTemplateBodyForCompany(
  companyId: number,
  templateName: string,
  templateLanguage: string,
): Promise<string | null> {
  const [companySettings] = await db
    .select({
      metaWabaId: settings.metaWabaId,
      metaAccessToken: settings.metaAccessToken,
    })
    .from(settings)
    .where(eq(settings.companyId, companyId))
    .limit(1)

  const wabaId = companySettings?.metaWabaId?.trim() || null
  const accessToken = companySettings?.metaAccessToken?.trim() || null
  if (!wabaId || !accessToken) return null

  try {
    // Meta lenta não pode travar a prévia: passou de 8 s, segue sem o corpo do modelo.
    let timer: ReturnType<typeof setTimeout> | undefined
    const rawTemplates: unknown = await Promise.race([
      listAllMetaTemplates(wabaId, accessToken),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Meta demorou mais de 8 segundos.')), 8000)
      }),
    ]).finally(() => { if (timer) clearTimeout(timer) })
    const list = Array.isArray(rawTemplates)
      ? rawTemplates
      : rawTemplates &&
          typeof rawTemplates === 'object' &&
          Array.isArray((rawTemplates as { data?: unknown }).data)
        ? (rawTemplates as { data: unknown[] }).data
        : rawTemplates &&
            typeof rawTemplates === 'object' &&
            Array.isArray((rawTemplates as { templates?: unknown }).templates)
          ? (rawTemplates as { templates: unknown[] }).templates
          : []

    const targetKey = templateMapKey(templateName, templateLanguage)
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const name = typeof record.name === 'string' ? record.name : null
      const language = extractLanguageFromMetaEntry(record)
      if (!name || !language) continue
      if (templateMapKey(name, language) === targetKey) {
        return extractBodyFromMetaEntry(record)
      }
    }
    return null
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : 'erro desconhecido'
    const safeMessage = rawMessage.replaceAll(accessToken, '[oculto]')
    console.error('automacoes/previa: falha ao ler modelos da Meta', safeMessage)
    return null
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const body = await readJson(request, PreviewSchema)

    // 1. Produtos escolhidos (sempre filtrados pela empresa da sessão)
    const selectedProductIds = body.gatilho.produtoIds
    const orderedProducts: Array<{
      id: number
      externalId: string
      name: string | null
      variables: Record<string, string>
    }> = []

    if (selectedProductIds.length > 0) {
      const productRows = await db
        .select({
          id: checkoutProducts.id,
          externalId: checkoutProducts.externalId,
          name: checkoutProducts.name,
          variables: checkoutProducts.variables,
        })
        .from(checkoutProducts)
        .where(
          and(
            eq(checkoutProducts.companyId, company.id),
            inArray(checkoutProducts.id, selectedProductIds),
          ),
        )

      const byId = new Map(productRows.map(row => [row.id, row]))
      for (const productId of selectedProductIds) {
        const found = byId.get(productId)
        if (!found) {
          throw new AutomationError(
            'PRODUTO_INVALIDO',
            422,
            'Produto não encontrado nesta empresa.',
          )
        }
        orderedProducts.push({
          id: found.id,
          externalId: found.externalId,
          name: found.name,
          variables: found.variables ?? {},
        })
      }
    }

    const variaveisProduto = computeSharedProductVariables(orderedProducts)
    const firstProductName = orderedProducts[0]?.name ?? orderedProducts[0]?.externalId ?? null

    // 2. Busca o lead real mais recente (se fonte='auto' e evento suportar) com mascaramento obrigatório
    const recoveryEventType = triggerToRecoveryEventType(body.gatilho.evento)
    let exemplo: PreviewResponse['exemplo'] | null = null

    if (body.fonte === 'auto' && recoveryEventType !== null) {
      const conditions = [
        eq(recoveryLeads.companyId, company.id),
        eq(recoveryLeads.eventType, recoveryEventType),
      ]

      if (body.gatilho.plataforma !== null) {
        conditions.push(eq(recoveryLeads.platform, body.gatilho.plataforma))
      }

      if (orderedProducts.length > 0) {
        const externalIds = orderedProducts.map(product => product.externalId).filter(Boolean)
        if (externalIds.length > 0) {
          conditions.push(inArray(recoveryLeads.productId, externalIds))
        }
      }

      const [latestLead] = await db
        .select({
          name: recoveryLeads.name,
          email: recoveryLeads.email,
          phone: recoveryLeads.phone,
          cpfCnpj: recoveryLeads.cpfCnpj,
          city: recoveryLeads.city,
          state: recoveryLeads.state,
          productName: recoveryLeads.productName,
          productValue: recoveryLeads.productValue,
          transactionId: recoveryLeads.transactionId,
          paymentType: recoveryLeads.paymentType,
          installments: recoveryLeads.installments,
          boletoCode: recoveryLeads.boletoCode,
          boletoUrl: recoveryLeads.boletoUrl,
          boletoExpiry: recoveryLeads.boletoExpiry,
          pixCode: recoveryLeads.pixCode,
          pixExpiry: recoveryLeads.pixExpiry,
          checkoutUrl: recoveryLeads.checkoutUrl,
          affiliateCode: recoveryLeads.affiliateCode,
          createdAt: recoveryLeads.createdAt,
        })
        .from(recoveryLeads)
        .where(and(...conditions))
        .orderBy(desc(recoveryLeads.createdAt), desc(recoveryLeads.id))
        .limit(1)

      if (latestLead) {
        const dateShort = formatShortDateBr(latestLead.createdAt)
        const scopeLabel = orderedProducts.length > 0 ? 'deste produto' : 'deste evento'
        const descricao = dateShort
          ? `Último lead real ${scopeLabel}, de ${dateShort}, com nome e telefone mascarados`
          : `Último lead real ${scopeLabel}, com nome e telefone mascarados`

        exemplo = {
          origem: 'lead_real',
          descricao,
          campos: maskLeadForPreview(latestLead),
        }
      }
    }

    if (!exemplo) {
      const descricao =
        body.fonte === 'ficticio'
          ? 'Dados de exemplo'
          : recoveryEventType === null
            ? 'Dados de exemplo (este evento usa dados fictícios na prévia)'
            : orderedProducts.length > 0
              ? 'Dados de exemplo (nenhum lead deste produto ainda)'
              : 'Dados de exemplo (nenhum lead deste evento ainda)'

      exemplo = {
        origem: 'ficticio',
        descricao,
        campos: buildExampleLead(body.gatilho.evento, {
          productName: firstProductName,
          platform: body.gatilho.plataforma,
        }),
      }
    }

    // 3. Se uma etapa foi enviada, devolve também a renderização usando render.ts (mesma função do navegador)
    let renderizado: RenderResult | undefined
    if (body.etapa) {
      let templateBody: string | null = null
      if (body.etapa.tipo === 'modelo' && body.etapa.modelo) {
        templateBody = await resolveMetaTemplateBodyForCompany(
          company.id,
          body.etapa.modelo.nome,
          body.etapa.modelo.idioma,
        )
      }
      renderizado = renderAutomationStep(
        body.etapa,
        templateBody,
        exemplo.campos,
        variaveisProduto,
      )
    }

    const payload: PreviewResponse = {
      exemplo,
      variaveisProduto,
      ...(renderizado ? { renderizado } : {}),
    }

    return jsonNoStore(payload, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/previa POST')
  }
}
