// Classificação dos anexos de uma DM recebida do Instagram (messaging webhook).
//
// Ordem do Gastão (12/12/2026): "tudo que o Instagram reconheça (imagem, emoji,
// figurinha, compartilhamento...) tem que ir para o banco e aparecer no SAC".
// Antes, qualquer mensagem com `attachments` (fora áudio e anúncio) era descartada
// pelas rotas do webhook. Este módulo é PURO (sem banco, sem rede): decide o
// messageType, o texto legível para o Inbox e a mediaUrl, e nunca confia no
// payload da Meta sem validar o host.
//
// O que a documentação oficial do webhook de mensagens do Instagram descreve:
//   message.attachments[].type: image, video, audio, file, share, story_mention,
//   reel, ig_reel, template, fallback; payload.url com a URL do anexo.
// O que é SUPOSIÇÃO deste módulo (marcado onde aparece): `payload.sticker_id` em
// anexo `image` (figurinha/coração), tipos `ig_post` e `like_heart`, e
// `message.is_unsupported`. Tipo desconhecido nunca quebra: vira 'unsupported'.

export type InstagramInboundMessageType =
  | 'image'
  | 'video'
  | 'audio'
  | 'document'
  | 'sticker'
  | 'share'
  | 'unsupported'

export interface InstagramAttachmentSummary {
  messageType: InstagramInboundMessageType
  /** Texto legível em pt-BR que vai para whatsapp_messages.content. */
  content: string
  /** URL https de CDN da Meta (allowlist) ou null. Nunca URL arbitrária. */
  mediaUrl: string | null
  attachmentCount: number
}

// CDN e domínios da própria Meta onde a mídia de uma DM realmente mora.
const MEDIA_HOST_SUFFIXES = ['fbcdn.net', 'cdninstagram.com', 'facebook.com', 'fbsbx.com']
// Hosts de CDN de verdade (a URL é um arquivo, não uma página).
const CDN_HOST_SUFFIXES = ['fbcdn.net', 'cdninstagram.com', 'fbsbx.com']
// Link de página compartilhada (post/reel) que pode aparecer no texto da conversa.
const PAGE_LINK_HOST_SUFFIXES = ['instagram.com', 'facebook.com']

const MAX_URL_LENGTH = 4000
const MAX_LINK_IN_TEXT = 300

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hostMatches(hostname: string, suffixes: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  return suffixes.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
}

function parseHttpsUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw || raw.length > MAX_URL_LENGTH) return null
  if (/[\u0000- \u007f]/.test(raw)) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  if (url.port && url.port !== '443') return null
  return url
}

/**
 * Devolve a URL original (a assinatura da CDN depende dos bytes exatos) só se for
 * https e o host for da Meta. Qualquer outra coisa vira null.
 */
export function safeInstagramMediaUrl(value: unknown): string | null {
  const url = parseHttpsUrl(value)
  if (!url || !hostMatches(url.hostname, MEDIA_HOST_SUFFIXES)) return null
  return (value as string).trim()
}

function safeCdnUrl(value: unknown): string | null {
  const url = parseHttpsUrl(value)
  if (!url || !hostMatches(url.hostname, CDN_HOST_SUFFIXES)) return null
  return (value as string).trim()
}

function safePageLink(value: unknown): string | null {
  const url = parseHttpsUrl(value)
  if (!url || !hostMatches(url.hostname, PAGE_LINK_HOST_SUFFIXES)) return null
  const raw = (value as string).trim()
  return raw.length <= MAX_LINK_IN_TEXT ? raw : null
}

interface ClassifiedAttachment {
  messageType: InstagramInboundMessageType
  label: string
  mediaUrl: string | null
  link: string | null
}

const UNSUPPORTED_LABEL = 'Enviou um conteúdo que o Instagram não permite exibir aqui'

function classifyAttachment(attachment: unknown): ClassifiedAttachment {
  const record = isRecord(attachment) ? attachment : {}
  const type = typeof record.type === 'string' ? record.type.trim().toLowerCase() : ''
  const payload = isRecord(record.payload) ? record.payload : {}
  const url = payload.url

  switch (type) {
    case 'image': {
      // SUPOSIÇÃO: figurinha/coração chega como `image` com payload.sticker_id.
      const hasStickerId = (typeof payload.sticker_id === 'string' && payload.sticker_id.trim() !== '') || typeof payload.sticker_id === 'number'
      return hasStickerId
        ? { messageType: 'sticker', label: 'Enviou uma figurinha', mediaUrl: safeInstagramMediaUrl(url), link: null }
        : { messageType: 'image', label: 'Enviou uma imagem', mediaUrl: safeInstagramMediaUrl(url), link: null }
    }
    case 'sticker':
      return { messageType: 'sticker', label: 'Enviou uma figurinha', mediaUrl: safeInstagramMediaUrl(url), link: null }
    case 'like_heart': // SUPOSIÇÃO de nome do tipo
      return { messageType: 'sticker', label: 'Enviou um coração', mediaUrl: safeInstagramMediaUrl(url), link: null }
    case 'video':
      return { messageType: 'video', label: 'Enviou um vídeo', mediaUrl: safeInstagramMediaUrl(url), link: null }
    case 'audio':
      return { messageType: 'audio', label: 'Enviou um áudio', mediaUrl: safeInstagramMediaUrl(url), link: null }
    case 'file':
      return { messageType: 'document', label: 'Enviou um arquivo', mediaUrl: safeInstagramMediaUrl(url), link: null }
    case 'share':
    case 'ig_post': // SUPOSIÇÃO de nome do tipo
      return { messageType: 'share', label: 'Compartilhou um post', mediaUrl: safeCdnUrl(url), link: safePageLink(url) }
    case 'reel':
    case 'ig_reel':
      return { messageType: 'share', label: 'Compartilhou um reel', mediaUrl: safeCdnUrl(url), link: safePageLink(url) }
    case 'story_mention':
      return { messageType: 'share', label: 'Mencionou você no story', mediaUrl: safeCdnUrl(url), link: null }
    default:
      // fallback, template e qualquer tipo novo da Meta: o SAC registra que chegou algo.
      return { messageType: 'unsupported', label: UNSUPPORTED_LABEL, mediaUrl: null, link: null }
  }
}

const PLURAL_LABEL: Partial<Record<InstagramInboundMessageType, string>> = {
  image: 'imagens',
  video: 'vídeos',
  document: 'arquivos',
  sticker: 'figurinhas',
  audio: 'áudios',
}

/**
 * Resume os anexos de UMA mensagem. O primeiro anexo reconhecido define o
 * messageType e a mediaUrl (a tabela guarda uma só); os demais entram só na
 * contagem do texto.
 */
export function summarizeInstagramAttachments(
  attachments: unknown,
  options: { text?: unknown } = {},
): InstagramAttachmentSummary {
  const list = Array.isArray(attachments) ? attachments : []
  const classified = list.map(classifyAttachment)
  const primary = classified.find(item => item.messageType !== 'unsupported') ?? classified[0]
  const typedText = typeof options.text === 'string' ? options.text.trim() : ''

  if (!primary) {
    return { messageType: 'unsupported', content: typedText || UNSUPPORTED_LABEL, mediaUrl: null, attachmentCount: 0 }
  }

  let label: string
  if (classified.length === 1) {
    label = primary.link ? `${primary.label}: ${primary.link}` : primary.label
  } else if (classified.every(item => item.messageType === primary.messageType) && primary.messageType === 'share') {
    label = `Compartilhou ${classified.length} itens`
  } else if (classified.every(item => item.messageType === primary.messageType) && PLURAL_LABEL[primary.messageType]) {
    label = `Enviou ${classified.length} ${PLURAL_LABEL[primary.messageType]}`
  } else {
    label = `Enviou ${classified.length} anexos`
  }

  // Texto digitado junto com o anexo continua sendo o conteúdo principal; em
  // compartilhamento o rótulo vem antes para ficar claro de onde veio o texto.
  const content = typedText
    ? (primary.messageType === 'share' ? `${label}\n${typedText}` : typedText)
    : label

  return {
    messageType: primary.messageType,
    content,
    mediaUrl: primary.mediaUrl,
    attachmentCount: classified.length,
  }
}

/**
 * Mensagem que o SAC só REGISTRA (não aciona IA, palavra-chave, gate de seguidor
 * nem automação de story): anexo que não é áudio, em mensagem que não veio de
 * anúncio. Mantém exatamente a decisão antiga de `hasOnlyIgnoredShare`, só que
 * agora a mensagem é gravada. Também cobre a mensagem sem texto e sem anexo que
 * a Meta marca como não suportada (SUPOSIÇÃO: campo `is_unsupported`).
 */
export function isPassiveInstagramInbound(
  message: { text?: unknown; attachments?: unknown; is_unsupported?: unknown } | null | undefined,
  options: { isAd?: boolean } = {},
): boolean {
  if (!message || options.isAd) return false
  const attachments = Array.isArray(message.attachments) ? message.attachments : []
  if (attachments.length > 0) {
    return !attachments.some(item => isRecord(item) && item.type === 'audio')
  }
  const hasText = typeof message.text === 'string' && message.text.trim() !== ''
  return message.is_unsupported === true && !hasText
}

/**
 * DM cujo ÚNICO conteúdo é `template` (sem texto digitado): é mensagem de OUTRA voz (fluxo automático
 * tipo ManyChat/Zernio respondendo à conta), não mensagem do lead. Nos 98 eventos reais o remetente
 * nunca é a conta própria e o destinatário sempre é ela, mas o conteúdo é de terceiro. As rotas voltam
 * a ignorar (decision 'skip_attachment_share'), sem criar lead nem gravar mensagem, como antes de
 * 12/12/2026. Texto digitado junto do template, qualquer outro tipo de anexo (mesmo misturado ao
 * template) e anúncio (isAd) NÃO entram aqui e seguem o caminho de sempre.
 */
export function isTemplateOnlyAttachmentMessage(
  message: { text?: unknown; attachments?: unknown } | null | undefined,
  options: { isAd?: boolean } = {},
): boolean {
  if (!message || options.isAd) return false
  if (typeof message.text === 'string' && message.text.trim() !== '') return false
  const attachments = Array.isArray(message.attachments) ? message.attachments : []
  if (attachments.length === 0) return false
  return attachments.every(item => isRecord(item) && typeof item.type === 'string' && item.type.trim().toLowerCase() === 'template')
}

/**
 * messageType gravado em whatsapp_messages para DM do Instagram que é só registro (o webhook não chama a IA
 * para elas). A IA nunca pode tratar uma dessas como a "mensagem atual" do lead (ai-reply-flow.ts).
 */
export const PASSIVE_INSTAGRAM_MESSAGE_TYPES: ReadonlySet<string> = new Set(['image', 'video', 'sticker', 'share', 'unsupported', 'document'])

const GENERATED_LABEL = /^(?:Enviou (?:uma|um|\d+) |Compartilhou (?:um|\d+) |Mencionou você no story)/

/**
 * True quando o content é o rótulo que o SAC gera para anexo ("Enviou uma imagem", "Compartilhou um reel: ...").
 * Content que não é rótulo é texto do próprio lead (inclusive o "Vim do anúncio..." do anúncio com anexo).
 */
export function isInstagramAttachmentLabel(content: string | null | undefined): boolean {
  return typeof content === 'string' && GENERATED_LABEL.test(content.trim())
}
