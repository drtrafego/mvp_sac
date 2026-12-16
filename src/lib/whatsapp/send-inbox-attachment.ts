import { eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { settings } from '@/lib/db/schema'
import { OptOutBlockedError } from '@/lib/outbound-opt-out-guard'
import { createStoredOutboundSender, isOutboundTimeout } from '@/lib/outbound-send'
import {
  AttachmentRecipientChangedError, checkAttachmentDispatch, hasRecentAttachmentInbound, withAttachmentDispatchLock,
} from './attachment-policy'
import type { AttachmentKind } from './attachment'
import { fileMediaMarker, uazapiFileMarker } from './inbound-media'
import { sendMetaMediaById, uploadMetaMedia } from './meta'
import { sendUazApiAttachment } from './uazapi'

export const MEDIA_WINDOW_ERROR = 'A janela de atendimento está fechada. Envie um template Meta aprovado e aguarde a resposta do cliente para anexar mídia.'

export const sendInboxAttachment = createStoredOutboundSender(async (input, _channel, intent) => {
  const attachment = input.attachment!
  const kind = input.messageType as AttachmentKind
  const { phone } = attachment
  const caption = kind === 'audio' ? undefined : input.content || undefined

  const recipient = { companyId: input.companyId, leadId: input.lead.id, phone, historyPhone: input.lead.phone }
  const checkDispatch = (phase: 'upload' | 'send' | 'fallback') => checkAttachmentDispatch(recipient, intent.id, attachment.actorId, phase)
  const lockedDispatch = <T>(claimedPhone: string, send: (phone: string) => Promise<T>) => withAttachmentDispatchLock(
    recipient, intent.id, attachment.actorId, async finalPhone => {
      if (finalPhone !== claimedPhone) throw new AttachmentRecipientChangedError()
      messageRequested = true
      return send(finalPhone)
    },
  )
  const isMetaWindowOpen = () => hasRecentAttachmentInbound(recipient)

  let messageRequested = false
  let mediaUrl: string | null = null
  try {
    const [config] = await db.select({
      whatsappProvider: settings.whatsappProvider,
      metaPhoneNumberId: settings.metaPhoneNumberId,
      metaAccessToken: settings.metaAccessToken,
      uazapiBaseUrl: settings.uazapiBaseUrl,
      uazapiInstanceToken: settings.uazapiInstanceToken,
    }).from(settings).where(eq(settings.companyId, input.companyId)).limit(1)
    if (!config) return { ok: false, error: 'WhatsApp não configurado para esta empresa.' }

    let externalId: string | null
    const provider = config.whatsappProvider ?? 'meta'
    if (provider === 'meta') {
      if (!await isMetaWindowOpen()) return { ok: false, error: MEDIA_WINDOW_ERROR }
      if (!config.metaPhoneNumberId || !config.metaAccessToken) {
        return { ok: false, error: 'Meta Cloud API não configurada.' }
      }
      const meta = { phoneNumberId: config.metaPhoneNumberId, accessToken: config.metaAccessToken }
      const file = new Blob([new Uint8Array(attachment.bytes)], { type: attachment.mime })
      await checkDispatch('upload')
      const mediaId = await uploadMetaMedia(meta, file, attachment.filename)
      mediaUrl = kind === 'audio' ? `wa-media:${mediaId}` : fileMediaMarker(mediaId, kind === 'document' ? attachment.filename : null)
      if (!await isMetaWindowOpen()) return { ok: false, error: MEDIA_WINDOW_ERROR, mediaUrl }
      const destination = await checkDispatch('send')
      externalId = await lockedDispatch(destination, finalPhone => (
        sendMetaMediaById(meta, finalPhone, kind, mediaId, caption, attachment.filename)
      ))
    } else if (provider === 'uazapi') {
      if (!config.uazapiBaseUrl || !config.uazapiInstanceToken) {
        return { ok: false, error: 'UazAPI não configurada.' }
      }
      externalId = await sendUazApiAttachment({
        baseUrl: config.uazapiBaseUrl, instanceToken: config.uazapiInstanceToken,
      }, attachment, kind, caption, async phase => {
        messageRequested = false
        const destination = await checkDispatch(phase)
        return destination
      }, lockedDispatch)
      mediaUrl = uazapiFileMarker(externalId, kind === 'document' ? attachment.filename : null)
    } else {
      return { ok: false, error: 'Provedor de WhatsApp desconhecido.' }
    }

    if (!externalId) {
      return { ok: false, uncertain: true, mediaUrl, error: 'O provedor não confirmou o identificador da mensagem. Confira o envio antes de repetir.' }
    }
    return { ok: true, externalId, mediaUrl }
  } catch (error) {
    if (error instanceof AttachmentRecipientChangedError) return { ok: false, status: 409, error, mediaUrl }
    if (error instanceof OptOutBlockedError) return { ok: false, error, mediaUrl }
    if (!messageRequested) {
      return { ok: false, mediaUrl, error: 'Não foi possível preparar o arquivo para envio pelo WhatsApp.' }
    }
    return {
      ok: false, uncertain: true, mediaUrl, isTimeout: isOutboundTimeout(error),
      error: 'O provedor não confirmou o envio do arquivo. Confira o estado antes de tentar de novo.',
    }
  }
})
