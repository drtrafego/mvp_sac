export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { db, ensureMetaLeadFormsSettingsReady } from '@/lib/db'
import { baseSettingsColumns, isMetaLeadPageConflict, META_LEAD_PAGE_CONFLICT, normalizeMetaLeadPageId, settingsReadColumns } from '@/lib/db/meta-leadforms-settings'
import { companies, settings, settingsTableForWrite } from '@/lib/db/schema'
import { authenticateAgentRequest } from '@/lib/agent-auth'
import { eq } from 'drizzle-orm'
import { maskSettingsRow, shouldWriteSettingsField } from '@/lib/settings-mask'
import { parseAgentDisplayName } from '@/lib/agent-display-name'
import { getCompanyAccess } from '@/lib/auth'
import { roleSatisfies } from '@/lib/company-role'
import { parseNotificationEmail } from '@/lib/notification-email'

type Params = { params: Promise<{ idOrSlug: string }> }

const WHATSAPP_SEM_SECRET_WARNING = 'WhatsApp configurado sem App Secret próprio: mensagens desta empresa vão falhar em silêncio se o secret compartilhado também não existir. Configure o App Secret do app desta empresa na Meta for Developers.'

function hasFilledValue(value: unknown): boolean {
  return typeof value === 'string' ? value.trim().length > 0 : Boolean(value)
}

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  const [row] = await db
    .select(settingsReadColumns)
    .from(settings)
    .where(eq(settings.companyId, context.company.id))

  // Mesmo padrão de maskSettingsRow() de src/lib/settings-mask.ts (painel
  // humano): token/segredo nunca sai em texto plano numa resposta GET, nem
  // pra agente autenticado. Achado de auditoria (26/09/2026): esta rota
  // espalhava `...row` inteiro e só sobrescrevia uma lista manual de campos,
  // que deixava passar em claro supabaseDatabaseUrl, agentBiaApiKey,
  // agentLuanaApiKey, agentRenatoApiKey, agentPublicadorApiKey e instagramAppSecret.
  const maskedSettings = row ? maskSettingsRow(row) : null

  return NextResponse.json({
    ok: true,
    company: {
      id: context.company.id,
      slug: context.company.slug,
      name: context.company.name,
      agentDisplayName: context.company.agentDisplayName ?? '',
    },
    settings: maskedSettings,
  })
}

export async function PATCH(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  const parsedBody: unknown = await req.json().catch(() => null)
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return NextResponse.json({ error: 'O corpo da requisição deve ser um objeto JSON.' }, { status: 400 })
  }
  const body = parsedBody as Record<string, unknown>
  const touchesMetaLeads = ['metaLeadsEnabled', 'metaLeadsPageId', 'metaLeadsPageAccessToken']
    .some(key => key in body)
  if ((touchesMetaLeads || body.notificationEmail !== undefined) && !context.isSuperAdmin) {
    const access = context.isAgentApiKey ? null : await getCompanyAccess().catch(() => null)
    if (!access || access.company.id !== context.company.id || !roleSatisfies(access.role, 'admin')) {
      const error = touchesMetaLeads
        ? 'Apenas administradores da empresa podem alterar a integração de formulários.'
        : 'Apenas administradores da empresa podem alterar o e-mail de aviso.'
      return NextResponse.json({ error }, { status: 403 })
    }
  }
  let agentDisplayName: string | undefined
  let notificationEmail: string | null | undefined
  try {
    agentDisplayName = parseAgentDisplayName(body.agentDisplayName)
    notificationEmail = parseNotificationEmail(body.notificationEmail)
  } catch (validationError) {
    return NextResponse.json(
      { error: validationError instanceof Error ? validationError.message : 'Nome do bot inválido.' },
      { status: 400 },
    )
  }

  try {
    const allowedKeys = [
      'whatsappProvider',
      'metaPhoneNumberId',
      'metaAccessToken',
      'metaVerifyToken',
      'metaWabaId',
      'metaAdsAccessToken',
      'metaAdsAccountId',
      'metaPixelId',
      'ga4MeasurementId',
      'ga4ApiSecret',
      'googleAdsCustomerId',
      'googleAdsConversionActionId',
      'uazapiBaseUrl',
      'uazapiInstanceToken',
      'notificationPhone',
      'brevoApiKey',
      'brevoSenderEmail',
      'brevoSenderName',
      'instagramUsername',
      'instagramAccountId',
      'instagramAccessToken',
      'instagramVerifyToken',
      'facebookPageId',
      'metaLeadsPageId',
      'metaLeadsPageAccessToken',
      'agentBiaApiKey',
      'agentLuanaApiKey',
      'agentRenatoApiKey',
      'agentPublicadorApiKey',
      'allowedIps',
      'hotmartWebhookToken',
      'kiwifyWebhookToken',
      'greennWebhookToken',
      'zoutiWebhookToken',
    ]

    const invalidField = allowedKeys.find(key => body[key] != null && typeof body[key] !== 'string')
    if (invalidField) {
      return NextResponse.json({ error: `O campo ${invalidField} deve ser um texto.` }, { status: 400 })
    }
    const booleanKeys = ['hotmartEnabled', 'greennEnabled', 'kiwifyEnabled', 'zoutiEnabled', 'ga4Enabled', 'metaLeadsEnabled'] as const
    const invalidBooleanField = booleanKeys.find(key => body[key] != null && typeof body[key] !== 'boolean')
    if (invalidBooleanField) {
      return NextResponse.json({ error: `O campo ${invalidBooleanField} deve ser um booleano.` }, { status: 400 })
    }

    // Achado de QA (26/09/2026): campo de credencial (mascarado no GET acima)
    // com valor vazio ou começando em "****" é ignorado aqui, senão um
    // caller que faz round-trip GET -> PATCH sem filtrar os campos
    // mascarados grava o placeholder por cima da credencial real. Cobre
    // agentBiaApiKey/agentLuanaApiKey/agentRenatoApiKey/agentPublicadorApiKey
    // (bearer tokens que autenticam agentes e workers nesta API) e os demais tokens da
    // allowlist abaixo. Ver shouldWriteSettingsField() em settings-mask.ts.
    const normalizedBody = body.facebookPageId === undefined && body.instagramPageId !== undefined
      ? { ...body, facebookPageId: body.instagramPageId }
      : body
    const updateData: Record<string, unknown> = { updatedAt: new Date() }
    for (const k of allowedKeys) {
      if (shouldWriteSettingsField(k, normalizedBody[k])) updateData[k] = normalizedBody[k]
    }
    if (notificationEmail !== undefined) updateData.notificationEmail = notificationEmail
    // Os gates são booleanos não-secretos e ficam fora da allowlist de strings:
    // shouldWriteSettingsField() filtra placeholders mascarados de credenciais.
    for (const key of booleanKeys) {
      if (typeof body[key] === 'boolean') updateData[key] = body[key]
    }
    if (typeof updateData.metaLeadsPageId === 'string') {
      const pageId = updateData.metaLeadsPageId.trim()
      const normalized = normalizeMetaLeadPageId(pageId)
      if (pageId && !normalized) return NextResponse.json({ error: 'Informe um ID de Página numérico.' }, { status: 400 })
      updateData.metaLeadsPageId = normalized
    }

    const changesMetaLeads = Object.keys(updateData).some(key => key.startsWith('metaLeads'))
    if (changesMetaLeads) await ensureMetaLeadFormsSettingsReady()
    const [updated] = await db.insert(settingsTableForWrite(updateData))
      .values({ companyId: context.company.id, ...updateData })
      .onConflictDoUpdate({ target: settings.companyId, set: updateData })
      .returning(changesMetaLeads ? settingsReadColumns : baseSettingsColumns)

    if (agentDisplayName !== undefined) {
      await db
        .update(companies)
        .set({ agentDisplayName, agentDisplayNameManual: true, updatedAt: new Date() })
        .where(eq(companies.id, context.company.id))
    }

    const warnings = body.metaPhoneNumberId !== undefined && hasFilledValue(body.metaPhoneNumberId) && !hasFilledValue(updated?.metaAppSecret)
      ? [WHATSAPP_SEM_SECRET_WARNING]
      : []

    return NextResponse.json({
      ok: true,
      company: {
        id: context.company.id,
        slug: context.company.slug,
        name: context.company.name,
        agentDisplayName: agentDisplayName ?? context.company.agentDisplayName ?? '',
      },
      settings: updated ? maskSettingsRow(updated) : null,
      ...(warnings.length > 0 ? { warnings } : {}),
    })
  } catch (err: unknown) {
    if (isMetaLeadPageConflict(err)) return NextResponse.json({ error: META_LEAD_PAGE_CONFLICT }, { status: 409 })
    return NextResponse.json({ error: 'Erro ao atualizar configurações' }, { status: 500 })
  }
}
