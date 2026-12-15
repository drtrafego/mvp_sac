import { db } from '@/lib/db'
import { settings } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'

export interface SendEmailOptions {
  to: { email: string; name?: string }[]
  subject: string
  htmlContent: string
  textContent?: string
  replyTo?: { email: string; name?: string }
  /** RFC 5322 headers used to keep replies in the original thread. */
  headers?: Record<string, string>
  companyId?: number
  suppressErrorDetails?: boolean
  timeoutMs?: number
}

const NARA_COMPANY_ID = 498
const NARA_REPLY_TO = { email: 'nara@casaldotrafego.email', name: 'Nara' }

/**
 * Envia e-mails transacionais utilizando a API oficial da Brevo (Sendinblue).
 */
export async function sendBrevoEmail({
  to,
  subject,
  htmlContent,
  textContent,
  replyTo,
  headers,
  companyId,
  suppressErrorDetails = false,
  timeoutMs = 30_000,
}: SendEmailOptions): Promise<{ ok: boolean; data?: { messageId?: string }; error?: string; uncertain?: boolean; isTimeout?: boolean }> {
  let apiKey = process.env.BREVO_API_KEY
  let senderEmail = process.env.BREVO_FROM_EMAIL || 'contato@casaldotrafego.com.br'
  let senderName = process.env.BREVO_FROM_NAME || 'SAC Casal do Tráfego'

  if (companyId) {
    const [companySetting] = await db
      .select({
        brevoApiKey: settings.brevoApiKey,
        brevoSenderEmail: settings.brevoSenderEmail,
        brevoSenderName: settings.brevoSenderName,
      })
      .from(settings)
      .where(eq(settings.companyId, companyId))

    if (companySetting?.brevoApiKey) apiKey = companySetting.brevoApiKey
    if (companySetting?.brevoSenderEmail) senderEmail = companySetting.brevoSenderEmail
    if (companySetting?.brevoSenderName) senderName = companySetting.brevoSenderName
  }

  if (!apiKey) {
    console.warn('[Brevo] Chave de API da Brevo não configurada')
    return { ok: false, error: 'BREVO_API_KEY_NOT_CONFIGURED' }
  }

  // Nara's company must receive replies in the Brevo inbound path. Keep an
  // explicit caller override, but never fall back to the operator's mailbox
  // for company 498: that bypasses /api/webhooks/brevo/amanda entirely.
  const effectiveReplyTo = replyTo || (companyId === NARA_COMPANY_ID ? NARA_REPLY_TO : undefined)

  try {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        sender: { email: senderEmail, name: senderName },
        to,
        subject,
        htmlContent,
        ...(textContent ? { textContent } : {}),
        ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
        ...(headers ? { headers } : {}),
      }),
    })

    if (!res.ok) {
      const errorPayload = await res.json().catch(() => null)
      if (!suppressErrorDetails) console.error('[Brevo Error]:', errorPayload)
      const message = errorPayload && typeof errorPayload.message === 'string' ? errorPayload.message : `Brevo HTTP ${res.status}`
      return { ok: false, error: message }
    }

    const data = await res.json()
    return { ok: true, data }
  } catch (error) {
    const value = error as { name?: string }
    return { ok: false, error: error instanceof Error ? error.message : String(error), uncertain: true, isTimeout: value?.name === 'TimeoutError' || value?.name === 'AbortError' }
  }
}
