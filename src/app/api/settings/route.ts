import { NextRequest, NextResponse } from 'next/server'
import { db, ensureMetaLeadFormsSettingsReady } from '@/lib/db'
import { baseSettingsColumns, isMetaLeadPageConflict, META_LEAD_PAGE_CONFLICT, normalizeMetaLeadPageId, settingsReadColumns } from '@/lib/db/meta-leadforms-settings'
import { companies, settings, settingsTableForWrite } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'
import { requireCompany, getCurrentUser, getCompanyAccess, forbiddenResponse } from '@/lib/auth'
import { roleSatisfies } from '@/lib/company-role'
import { maskSettingsRow, shouldWriteSettingsField } from '@/lib/settings-mask'
import { parseAgentDisplayName } from '@/lib/agent-display-name'
import { parseSacObject, getCompanyPipelineStageIds, SacInputError } from '@/lib/sac-access'
import { isInstagramInboxPlacement } from '@/lib/instagram-inbox-placement'
import { homeLayoutFromRow, isHomeLayout } from '@/lib/dashboard/home-layout'
import { experienceFromRow, isExperience } from '@/lib/dashboard/experience'
import { parseNotificationEmail } from '@/lib/notification-email'
import { normalizeTag, MAX_TAG_LENGTH } from '@/lib/lead-tags'
import { isOptOutTag } from '@/lib/opt-out-tag'

async function canManageCompanyIntegrations(): Promise<boolean> {
  const user = await getCurrentUser()
  if (!user) return false
  if (user.isAdmin) return true

  try {
    const { role } = await getCompanyAccess()
    return roleSatisfies(role, 'admin')
  } catch {
    return false
  }
}

/**
 * Token da barreira de webhooks, devolvido ao ADMIN DA EMPRESA (e ao admin da plataforma).
 *
 * Todo webhook exige "?token=<segredo>" na URL, mas a tela mostrava a URL sem
 * ele, então quem copiava dali cadastrava uma URL que morria em 401.
 * Ordem do Gastão (09/12/2026, Telegram 15877): todo cliente com acesso é admin da
 * própria empresa e precisa ver a URL completa ("corrige isso urgente"). Antes só o
 * admin da plataforma via o token, e a Isabela colou a URL sem ele na Hotmart (401).
 * Atenção: o segredo é global, um só para todas as empresas; o admin de uma empresa
 * que o copiar consegue forjar webhook no slug de outra. Trocar por token por empresa
 * é a correção definitiva (não feita aqui). Membro comum NÃO recebe.
 */
function webhookTokenParaAdmin(canManageIntegrations: boolean): string | null {
  if (!canManageIntegrations) return null
  // Mesma resolução de checkWebhookToken (webhook-auth.ts): o segredo que o webhook de fato
  // aceita. Antes só lia RECUPERAVENDAS_WEBHOOK_SECRET e a URL exibida ao admin saía sem token
  // quando a variável em uso era SAC_WEBHOOK_SECRET.
  return process.env.SAC_WEBHOOK_SECRET || process.env.RECUPERAVENDAS_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET || null
}

const WRITABLE_SETTING_FIELDS = [
  ['hotmartEnabled', 'boolean'],
  ['greennEnabled', 'boolean'],
  ['zoutiEnabled', 'boolean'],
  ['kiwifyEnabled', 'boolean'],
  ['hotmartWebhookToken', 'string'],
  ['hotmartClientId', 'string'],
  ['hotmartClientSecret', 'string'],
  ['greennWebhookToken', 'string'],
  ['greennPublicKey', 'string'],
  ['greennApiKey', 'string'],
  ['zoutiWebhookToken', 'string'],
  ['zoutiApiKey', 'string'],
  ['kiwifyWebhookToken', 'string'],
  ['whatsappProvider', 'string'],
  ['metaPhoneNumberId', 'string'],
  ['metaAccessToken', 'string'],
  ['metaVerifyToken', 'string'],
  ['metaWabaId', 'string'],
  ['metaAppSecret', 'string'],
  ['metaAdsAccessToken', 'string'],
  ['metaAdsAccountId', 'string'],
  ['metaPixelId', 'string'],
  ['ga4Enabled', 'boolean'],
  ['ga4MeasurementId', 'string'],
  ['ga4ApiSecret', 'string'],
  ['googleAdsCustomerId', 'string'],
  ['googleAdsConversionActionId', 'string'],
  ['uazapiBaseUrl', 'string'],
  ['uazapiInstanceToken', 'string'],
  ['notificationPhone', 'string'],
  ['notificationEmail', 'present'],
  ['brevoApiKey', 'string'],
  ['brevoSenderEmail', 'string'],
  ['brevoSenderName', 'string'],
  ['instagramUsername', 'string'],
  ['instagramAccountId', 'string'],
  ['instagramAccessToken', 'string'],
  ['instagramVerifyToken', 'string'],
  ['facebookPageId', 'string'],
  ['metaLeadsPageId', 'string'],
  ['metaLeadsPageAccessToken', 'string'],
  ['metaLeadsEnabled', 'boolean'],
  ['instagramAppSecret', 'string'],
  ['instagramInboxPlacement', 'string'],
  ['sidebarConfig', 'present'],
  ['sacFollowupStageIds', 'present'],
  // Tela inicial da empresa: 'atendimento' | 'vendas' | null (padrão atual). Validada em PUT; só admin grava (campo administrativo).
  ['homeLayout', 'present'],
  // Modo CRM: 'crm' | null (SAC completo). Validada em PUT; só admin grava (campo administrativo).
  ['experience', 'present'],
  // Tags de exceção da pausa do bot: lead com uma dessas tags continua recebendo o bot mesmo com a empresa pausada. Validada em PUT; só admin grava.
  ['botPauseExemptTags', 'present'],
] as const

function buildWritableSettingsFields(body: Record<string, unknown>): Record<string, unknown> {
  const writableFields: Record<string, unknown> = {}

  for (const [key, expectedType] of WRITABLE_SETTING_FIELDS) {
    const value = body[key]
    const hasExpectedType = expectedType === 'present'
      ? value !== undefined
      : typeof value === expectedType

    if (hasExpectedType && shouldWriteSettingsField(key, value)) {
      writableFields[key] = value
    }
  }

  return writableFields
}

function normalizeLegacyPageField(body: Record<string, unknown>): Record<string, unknown> {
  if (body.facebookPageId === undefined && body.instagramPageId !== undefined) {
    return { ...body, facebookPageId: body.instagramPageId }
  }
  return body
}

export async function GET(): Promise<NextResponse> {
  const company = await requireCompany()
  const canManageIntegrations = await canManageCompanyIntegrations()
  const webhookUrlToken = webhookTokenParaAdmin(canManageIntegrations)
  const [row] = await db.select(settingsReadColumns).from(settings).where(eq(settings.companyId, company.id))

  if (!row) {
    return NextResponse.json({
      companyId: company.id,
      companySlug: company.slug,
      agentDisplayName: company.agentDisplayName ?? '',
      webhookUrlToken,
      canManageIntegrations,
      sacFollowupStageIds: [],
      homeLayout: null,
      experience: null,
      botPauseExemptTags: [],
      hotmartEnabled: true,
      hotmartWebhookToken: '',
      hotmartClientId: '',
      hotmartClientSecret: '',
      greennEnabled: true,
      greennWebhookToken: '',
      greennPublicKey: '',
      greennApiKey: '',
      zoutiEnabled: true,
      zoutiWebhookToken: '',
      zoutiApiKey: '',
      kiwifyEnabled: true,
      kiwifyWebhookToken: '',
      whatsappProvider: 'meta',
      metaPhoneNumberId: '',
      metaAccessToken: '',
      metaVerifyToken: '',
      metaWabaId: '',
      metaAppSecret: '',
      metaAdsAccessToken: '',
      metaAdsAccountId: '',
      metaPixelId: '',
      ga4Enabled: false,
      ga4MeasurementId: '',
      ga4ApiSecret: '',
      googleAdsCustomerId: '',
      googleAdsConversionActionId: '',
      uazapiBaseUrl: '',
      uazapiInstanceToken: '',
      notificationPhone: '',
      notificationEmail: '',
      brevoApiKey: '',
      brevoSenderEmail: '',
      brevoSenderName: '',
      instagramUsername: '',
      instagramAccountId: '',
      instagramAccessToken: '',
      instagramVerifyToken: '',
      facebookPageId: '',
      metaLeadsPageId: '',
      metaLeadsPageAccessToken: '',
      metaLeadsEnabled: false,
      instagramAppSecret: '',
      instagramInboxPlacement: 'general',
    })
  }

  return NextResponse.json({
    ...maskSettingsRow(row),
    companySlug: company.slug,
    agentDisplayName: company.agentDisplayName ?? '',
    webhookUrlToken,
    canManageIntegrations,
    metaWabaId: row.metaWabaId ?? '',
    metaAdsAccountId: row.metaAdsAccountId ?? '',
    metaPixelId: row.metaPixelId ?? '',
    ga4MeasurementId: row.ga4MeasurementId ?? '',
    googleAdsCustomerId: row.googleAdsCustomerId ?? '',
    googleAdsConversionActionId: row.googleAdsConversionActionId ?? '',
    notificationEmail: row.notificationEmail ?? '',
    brevoSenderEmail: row.brevoSenderEmail ?? '',
    brevoSenderName: row.brevoSenderName ?? '',
    instagramUsername: row.instagramUsername ?? '',
    instagramAccountId: row.instagramAccountId ?? '',
    instagramVerifyToken: row.instagramVerifyToken ?? '',
    facebookPageId: row.facebookPageId ?? '',
    metaLeadsPageId: row.metaLeadsPageId ?? '',
    sidebarConfig: row.sidebarConfig ?? null,
    homeLayout: homeLayoutFromRow(row.homeLayout),
    experience: experienceFromRow(row.experience),
  })
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  const access = await getCompanyAccess()
  const company = access.company
  let body: Record<string, unknown>
  try {
    body = normalizeLegacyPageField(parseSacObject(await req.json().catch(() => null)))
    if (body.notificationEmail !== undefined) body.notificationEmail = parseNotificationEmail(body.notificationEmail)
    if (body.instagramInboxPlacement !== undefined && !isInstagramInboxPlacement(body.instagramInboxPlacement)) {
      throw new SacInputError('A posição da caixa do Instagram é inválida.')
    }
    if (body.homeLayout !== undefined && body.homeLayout !== null && !isHomeLayout(body.homeLayout)) {
      throw new SacInputError('A tela inicial escolhida não existe.')
    }
    if (body.experience !== undefined && body.experience !== null && !isExperience(body.experience)) {
      throw new SacInputError('O modo de visão escolhido não existe.')
    }
    if (body.sacFollowupStageIds !== undefined) {
      const ids = body.sacFollowupStageIds
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) throw new SacInputError('Etapas de acompanhamento inválidas.')
      const validStages = await getCompanyPipelineStageIds(company.id)
      if (ids.some((id) => !validStages.includes(id))) throw new SacInputError('Uma etapa não existe no CRM desta empresa.')
      body.sacFollowupStageIds = [...new Set(ids)]
    }
    if (body.botPauseExemptTags !== undefined) {
      const tags = body.botPauseExemptTags
      if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) throw new SacInputError('Tags de exceção inválidas.')
      // Checa o tamanho do valor cru: normalizeTag já corta em MAX_TAG_LENGTH, então checar depois nunca dispara.
      if (tags.some((t) => t.trim().length > MAX_TAG_LENGTH)) throw new SacInputError('Uma tag de exceção é longa demais.')
      const normalized = tags.map((t) => normalizeTag(t)).filter((t) => t.length > 0)
      if (normalized.some((t) => isOptOutTag(t))) throw new SacInputError('Tag de opt-out não pode virar tag de exceção da pausa.')
      body.botPauseExemptTags = [...new Set(normalized)]
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Configuração inválida.' }, { status: 400 })
  }

  // SAC Lote 1, 5.5: credenciais, integrações e nome do bot são
  // configurações administrativas. Um membro comum só pode alterar o preset
  // visual do menu (sidebarConfig), que já era usado pelos perfis
  // Simplificado/Completo. Qualquer outro campo gravável exige admin.
  const touchesAdminField = body.agentDisplayName !== undefined
    || WRITABLE_SETTING_FIELDS.some(([key]) => key !== 'sidebarConfig' && body[key] !== undefined)
  if (touchesAdminField && !roleSatisfies(access.role, 'admin')) {
    return forbiddenResponse('Apenas administradores da empresa podem alterar credenciais e integrações.')
  }

  let agentDisplayName: string | undefined
  try {
    agentDisplayName = parseAgentDisplayName(body.agentDisplayName)
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Nome do bot inválido.' },
      { status: 400 },
    )
  }

  // O body passa por uma única barreira antes de chegar a qualquer escrita.
  // O mesmo objeto parcial alimenta INSERT e UPDATE, então placeholders
  // mascarados não podem escapar por um caminho diferente.
  const writableFields = buildWritableSettingsFields(body)
  const updatedAt = new Date()
  if (typeof writableFields.metaLeadsPageId === 'string') {
    const pageId = writableFields.metaLeadsPageId.trim()
    const normalized = normalizeMetaLeadPageId(pageId)
    if (pageId && !normalized) return NextResponse.json({ error: 'Informe um ID de Página numérico.' }, { status: 400 })
    writableFields.metaLeadsPageId = normalized
  }

  const changesMetaLeads = Object.keys(writableFields).some(key => key.startsWith('metaLeads'))
  try {
    if (changesMetaLeads) await ensureMetaLeadFormsSettingsReady()
    const [saved] = await db
      .insert(settingsTableForWrite(writableFields))
      .values({
        companyId: company.id,
        hotmartEnabled: true,
        greennEnabled: true,
        zoutiEnabled: true,
        kiwifyEnabled: true,
        whatsappProvider: 'meta',
        ...writableFields,
        updatedAt,
      })
      .onConflictDoUpdate({
        target: settings.companyId,
        set: { ...writableFields, updatedAt },
      })
      .returning(changesMetaLeads ? settingsReadColumns : baseSettingsColumns)
    if (!saved) return NextResponse.json({ error: 'Erro ao atualizar configurações.' }, { status: 500 })

    if (agentDisplayName !== undefined) {
      await db.update(companies)
        .set({ agentDisplayName, agentDisplayNameManual: true, updatedAt })
        .where(eq(companies.id, company.id))
    }
    return NextResponse.json({ ...maskSettingsRow(saved), agentDisplayName: agentDisplayName ?? company.agentDisplayName ?? '' })
  } catch (error) {
    if (isMetaLeadPageConflict(error)) return NextResponse.json({ error: META_LEAD_PAGE_CONFLICT }, { status: 409 })
    return NextResponse.json({ error: 'Erro ao atualizar configurações.' }, { status: 500 })
  }
}
