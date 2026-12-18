import { db } from '@/lib/db'
import { settings, recoveryLeads, instagramCommentAutomations } from '@/lib/db/schema'
import { and, eq } from 'drizzle-orm'
import { channelWhereCondition } from '@/lib/inbox-channel-filter'
import type { SidebarMenuConfig } from '@/components/layout/sidebar'

// Modo CRM (pedido do Gastão, 17/12/2026): visão alternativa mais simples,
// parecida com o CRM antigo (crm.casaldotrafego.com) — só Quadro (Pipeline),
// Lista (Leads) e Configurações. Sobrepõe o sidebarConfig manual da empresa
// enquanto o modo estiver ligado; desligar o modo (em Configurações) volta
// a usar a preferência manual de sempre.
const CRM_MODE_SIDEBAR_CONFIG: SidebarMenuConfig = {
  showVisaoGeral: false,
  showConversas: false,
  showPipeline: true,
  showLeads: true,
  showAnalyticsCrm: true,
  showAutomacoesVenda: false,
  showAnalise: false,
  showAnalyticsVendas: false,
  showCanais: false,
  showOrigens: false,
  showOperacao: false,
  showRecuperadorAdmin: false,
  showApiOficial: false,
  showApiDocs: false,
  showHotmart: false,
  showKiwify: false,
  showGreenn: false,
  showZouti: false,
  showInstagram: false,
  showEmail: false,
  showMineracao: false,
  showHotmartMessages: false,
  showGreennMessages: false,
  showZoutiMessages: false,
  showMineracaoMessages: false,
  showAgente: false,
  showConfiguracoes: true,
  showWebhooksLog: false,
  showBiblioteca: false,
  showAprenda: false,
}

export interface ActiveConnectionsData {
  whatsappOfficial: boolean
  hotmart: boolean
  kiwify: boolean
  greenn: boolean
  zouti: boolean
  instagram: boolean
  email: boolean
  instagramCommentAutomation: boolean
  mineracao: boolean
}

type InstagramCredentialFields = Pick<
  typeof settings.$inferSelect,
  'instagramAccountId' | 'instagramAccessToken'
>

/** Credenciais mínimas do transporte Instagram Login / Instagram Direct. */
export function hasInstagramCredentials(row: InstagramCredentialFields | null | undefined): boolean {
  const accountId = row?.instagramAccountId?.trim()
  const accessToken = row?.instagramAccessToken?.trim()
  return Boolean(accountId && accessToken)
}

// Extraído de (dashboard)/layout.tsx (era função local `getCompanySidebarData`,
// duplicada implicitamente porque só a Sidebar a usava). A rota dedicada de
// Instagram e a navegação usam o mesmo activeConnections.instagram; assim a
// área não aparece nem abre para empresa sem Instagram configurado.
export async function getCompanySidebarData(companyId: number): Promise<{
  activeConnections: ActiveConnectionsData
  sidebarConfig: SidebarMenuConfig | null
}> {
  try {
    const [settingsRows, leadsPlatforms, mineracaoLeads, activeCommentAutomations] = await Promise.all([
      db
        .select()
        .from(settings)
        .where(eq(settings.companyId, companyId)),
      // Checar se há leads de cada plataforma/origem
      db
        .select({
          platform: recoveryLeads.platform,
          source: recoveryLeads.trackingSource,
          channel: recoveryLeads.channel,
        })
        .from(recoveryLeads)
        .where(eq(recoveryLeads.companyId, companyId))
        .limit(200),
      // A lista acima é apenas uma amostra para descobrir integrações de
      // checkout. Mineração precisa de uma existência real no tenant, sem
      // depender de Brevo nem dos primeiros 200 leads retornados.
      db
        .select({ id: recoveryLeads.id })
        .from(recoveryLeads)
        .where(and(eq(recoveryLeads.companyId, companyId), channelWhereCondition('mineracao')))
        .limit(1),
      // Comentário → DM é uma capacidade própria. Ter credenciais de Direct
      // não significa ter uma regra configurada, e regra pausada não processa
      // comentários (mesma condição usada pelo instagram-comment-processor).
      db
        .select({ id: instagramCommentAutomations.id })
        .from(instagramCommentAutomations)
        .where(
          and(
            eq(instagramCommentAutomations.companyId, companyId),
            eq(instagramCommentAutomations.isActive, true),
          ),
        )
        .limit(1),
    ])
    const settingsRow = settingsRows[0]

    const platformSet = new Set(leadsPlatforms.map(l => (l.platform || '').toLowerCase()))
    const hotmartEnabled = settingsRow?.hotmartEnabled !== false
    const kiwifyEnabled = settingsRow?.kiwifyEnabled !== false
    const greennEnabled = settingsRow?.greennEnabled !== false
    const zoutiEnabled = settingsRow?.zoutiEnabled !== false
    const hasHotmart = hotmartEnabled && !!(settingsRow?.hotmartWebhookToken || settingsRow?.hotmartClientId || platformSet.has('hotmart'))
    const hasKiwify = kiwifyEnabled && !!(settingsRow?.kiwifyWebhookToken || platformSet.has('kiwify'))
    const hasGreenn = greennEnabled && !!(settingsRow?.greennWebhookToken || settingsRow?.greennApiKey || platformSet.has('greenn'))
    const hasZouti = zoutiEnabled && !!(settingsRow?.zoutiWebhookToken || settingsRow?.zoutiApiKey || platformSet.has('zouti'))
    // Histórico de leads não prova que a conexão está ativa. Sem o par
    // identificador+token, a área do Instagram deve permanecer bloqueada;
    // caso contrário uma empresa com conversas antigas reabre o Direct sem
    // credencial válida.
    const hasInstagram = hasInstagramCredentials(settingsRow)
    const hasEmail = Boolean(
      (settingsRow?.brevoApiKey && settingsRow?.brevoSenderEmail)
      || leadsPlatforms.some(lead => lead.channel?.toLowerCase() === 'email'),
    )
    const hasMetaWhatsapp = Boolean(settingsRow?.metaPhoneNumberId?.trim() && settingsRow?.metaAccessToken?.trim())
    const hasUazapiWhatsapp = Boolean(settingsRow?.uazapiBaseUrl?.trim() && settingsRow?.uazapiInstanceToken?.trim())
    const whatsappProvider = settingsRow?.whatsappProvider ?? 'meta'
    const hasOfficialWhatsapp = whatsappProvider === 'meta'
      ? hasMetaWhatsapp
      : whatsappProvider === 'uazapi'
        ? hasUazapiWhatsapp
        : false
    const hasMineracao = mineracaoLeads.length > 0

    const sidebarConfig = (settingsRow?.sidebarConfig as SidebarMenuConfig | undefined) || null
    const inCrmMode = settingsRow?.experience === 'crm'
    const effectiveSidebarConfig = inCrmMode
      ? CRM_MODE_SIDEBAR_CONFIG
      : sidebarConfig
        ? {
            ...sidebarConfig,
            ...(!hotmartEnabled ? { showHotmart: false } : {}),
            ...(!kiwifyEnabled ? { showKiwify: false } : {}),
            ...(!greennEnabled ? { showGreenn: false } : {}),
            ...(!zoutiEnabled ? { showZouti: false } : {}),
          }
        : null

    return {
      activeConnections: {
        whatsappOfficial: hasOfficialWhatsapp,
        hotmart: hotmartEnabled && hasHotmart,
        kiwify: kiwifyEnabled && hasKiwify,
        greenn: greennEnabled && hasGreenn,
        zouti: zoutiEnabled && hasZouti,
        // Visibilidade do menu nunca transforma uma configuração visual em
        // conexão operacional. A flag da sidebar só pode esconder o Direct.
        instagram: hasInstagram,
        email: hasEmail && sidebarConfig?.showEmail !== false,
        instagramCommentAutomation: activeCommentAutomations.length > 0,
        mineracao: hasMineracao,
      },
      sidebarConfig: effectiveSidebarConfig,
    }
  } catch {
    return {
      activeConnections: {
        whatsappOfficial: false,
        hotmart: false,
        kiwify: false,
        greenn: false,
        zouti: false,
        instagram: false,
        email: false,
        instagramCommentAutomation: false,
        mineracao: false,
      },
      sidebarConfig: null,
    }
  }
}
