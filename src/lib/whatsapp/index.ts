import { db } from '@/lib/db'
import { settings } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'
import { sendMetaText, sendMetaMedia, sendMetaInteractiveButtons, sendMetaTemplate, type MetaTemplateDocumentHeader } from './meta'
import { sendUazApiText, sendUazApiMedia, sendUazApiButtons } from './uazapi'
import {
  assertWhatsAppSendAllowed,
  type WhatsAppSendOrigin,
} from '@/lib/outbound-opt-out-guard'

export interface ButtonOption {
  id: string
  label: string
}

interface MessagePayload {
  type: string
  content?: string
  mediaUrl?: string
  caption?: string
  buttons?: ButtonOption[]
  // template fields
  templateName?: string
  templateLanguage?: string
  templateVariableValues?: string[]  // valores interpolados em ordem posicional
  templateVariableNames?: Array<string | undefined>
  templateHeaderDocument?: MetaTemplateDocumentHeader
}

import { formatBrazilianPhone } from '@/lib/phone'
export { formatBrazilianPhone }

export interface SendWhatsAppOptions {
  /**
   * Quem está enviando. 'automatic' (padrão) = automação, bot, follow-up, lote: barra quem pediu para parar.
   * 'human' = atendente respondendo no Inbox: só passa se a pessoa escreveu nas últimas 24 horas.
   * 'internal' = aviso interno para o telefone do dono ou da operação: não é mensagem para cliente, não confere opt-out.
   */
  origin?: WhatsAppSendOrigin
}

// Retorna o WAMID (apenas Meta retorna; UazAPI retorna null)
export async function sendWhatsAppMessage(
  phone: string,
  message: MessagePayload,
  companyId: number,
  options?: SendWhatsAppOptions,
): Promise<string | null> {
  // Fatia 10 (D4): ponto único de envio de WhatsApp do SAC. Quem pediu para parar não recebe nada por aqui,
  // em nenhuma linha da empresa. A conferência vem ANTES de ler a configuração e de chamar qualquer provedor.
  await assertWhatsAppSendAllowed({ companyId, phone, origin: options?.origin })

  const [config] = await db.select({
    whatsappProvider: settings.whatsappProvider,
    metaPhoneNumberId: settings.metaPhoneNumberId,
    metaAccessToken: settings.metaAccessToken,
    uazapiBaseUrl: settings.uazapiBaseUrl,
    uazapiInstanceToken: settings.uazapiInstanceToken,
  }).from(settings).where(eq(settings.companyId, companyId))
  if (!config) throw new Error('WhatsApp não configurado para esta empresa')

  const normalized = formatBrazilianPhone(phone)
  const provider = config.whatsappProvider ?? 'meta'

  if (provider === 'meta') {
    if (!config.metaPhoneNumberId || !config.metaAccessToken) {
      throw new Error('Meta Cloud API não configurada')
    }
    const metaConfig = { phoneNumberId: config.metaPhoneNumberId, accessToken: config.metaAccessToken }

    if (message.type === 'template' && !message.templateName?.trim()) {
      throw new Error('Template Meta sem nome aprovado')
    }

    if (message.type === 'template' && message.templateName) {
      return sendMetaTemplate(
        metaConfig,
        normalized,
        message.templateName,
        message.templateLanguage ?? 'pt_BR',
        message.templateVariableValues ?? [],
        message.templateVariableNames,
        message.templateHeaderDocument,
      )
    } else if (message.type === 'interactive_buttons' && message.buttons?.length) {
      return sendMetaInteractiveButtons(metaConfig, normalized, message.content ?? '', message.buttons)
    } else if (message.type === 'text' && message.content) {
      return sendMetaText(metaConfig, normalized, message.content)
    } else if (message.mediaUrl) {
      return sendMetaMedia(metaConfig, normalized, message.type, message.mediaUrl, message.caption)
    }
    return null

  } else if (provider === 'uazapi') {
    if (!config.uazapiBaseUrl || !config.uazapiInstanceToken) {
      throw new Error('UazAPI não configurada')
    }
    const uazConfig = { baseUrl: config.uazapiBaseUrl, instanceToken: config.uazapiInstanceToken }

    if (message.type === 'template') {
      throw new Error('Templates Meta não são suportados pelo provedor UazAPI')
    } else if (message.type === 'interactive_buttons' && message.buttons?.length) {
      await sendUazApiButtons(uazConfig, normalized, message.content ?? '', message.buttons)
    } else if (message.type === 'text' && message.content) {
      await sendUazApiText(uazConfig, normalized, message.content)
    } else if (message.mediaUrl) {
      await sendUazApiMedia(uazConfig, normalized, message.mediaUrl, message.type, message.caption)
    }
    return null

  } else {
    throw new Error(`Provedor desconhecido: ${provider}`)
  }
}
