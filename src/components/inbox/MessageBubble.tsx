'use client'

import React, { useState } from 'react'
import { User, Bot, UserCog, FileText, Volume2, Brain, Mail, Mic, Copy, Check, Share2, AlertCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { cleanMessage } from '@/lib/clean-content'
import { ATTACHMENT_REQUEST_PREFIX } from '@/lib/whatsapp/attachment'
import { audioPlayerUrl } from '@/lib/whatsapp/audio-media'
import { fileKindLabel, fileMediaName, inboundFileUrl, isFileMediaMarker, isUazapiFileMarker } from '@/lib/whatsapp/inbound-media'
import { ChannelIcon } from './ChannelBadge'
import { brevoHistoryStateLabel } from '@/lib/email/brevo-history'

export interface InboxMessage {
  leadId?: number | null
  id: number
  phone?: string
  channel?: string | null
  direction: string
  content: string | null
  messageType?: string | null
  mediaUrl?: string | null
  sentBy?: string | null
  reasoning?: string | null
  sentEmail?: string | null
  sendState?: string | null
  sendError?: string | null
  clientRequestId?: string | null
  createdAt: string | null
}

function formatTime(dateStr: string) {
  return new Date(dateStr).toLocaleTimeString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function toDateKey(dateStr: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(dateStr))
}

function formatDateSeparator(dateStr: string) {
  const key = toDateKey(dateStr)
  const today = toDateKey(new Date().toISOString())
  const yesterday = toDateKey(new Date(Date.now() - 86_400_000).toISOString())
  if (key === today) return 'Hoje'
  if (key === yesterday) return 'Ontem'
  return new Date(dateStr).toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  })
}

// Instagram: o texto do compartilhamento pode trazer link de página (instagram.com / facebook.com).
// Só https desses domínios vira link clicável; qualquer outra coisa fica como texto puro.
const SHARE_LINK_PATTERN = /(https:\/\/[^\s<>"']+)/g

function isSafeShareLink(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return false
    const host = url.hostname.toLowerCase()
    return ['instagram.com', 'facebook.com'].some(d => host === d || host.endsWith(`.${d}`))
  } catch {
    return false
  }
}

function isHttpsUrl(value: string | null | undefined): value is string {
  if (!value) return false
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

function linkifyShareText(text: string): React.ReactNode[] {
  return text.split(SHARE_LINK_PATTERN).map((part, index) => {
    if (index % 2 === 0) return part
    // pontuação colada no fim do link não faz parte dele
    const trimmed = part.replace(/[.,;:!?)\]]+$/, '')
    const rest = part.slice(trimmed.length)
    if (!isSafeShareLink(trimmed)) return part
    return (
      <React.Fragment key={index}>
        <a href={trimmed} target="_blank" rel="noopener noreferrer" className="underline text-brand-ink break-all">{trimmed}</a>
        {rest}
      </React.Fragment>
    )
  })
}

export function MessageBubble({
  message,
  contactName,
  agentName,
}: {
  message: InboxMessage
  contactName?: string | null
  // Nome real do agente (ex.: "Clara"), vindo de companies.agentDisplayName.
  // Sem isso, cai no genérico "Bot IA" de sempre (nunca quebra a tela).
  agentName?: string | null
}) {
  const isInbound = message.direction === 'inbound'
  const isBot = message.sentBy === 'bot' || message.sentBy === 'system'
  const isHuman = message.sentBy === 'human'

  const outboundAttachment = !isInbound && message.channel === 'whatsapp'
    && ['image', 'audio', 'document'].includes(message.messageType ?? '')
    && (!message.mediaUrl || isFileMediaMarker(message.mediaUrl) || message.mediaUrl.startsWith('wa-media:')
      || message.clientRequestId?.startsWith(ATTACHMENT_REQUEST_PREFIX))
  const { text, media } = outboundAttachment ? { text: message.content, media: [] } : cleanMessage(
    message.content,
    isInbound ? 'user' : 'assistant',
    message.channel
  )

  const senderLabel = isInbound
    ? contactName || 'Cliente'
    : isBot
      ? agentName?.trim() || 'Bot IA'
      : 'Atendente Humano'
  const brevoStateLabel = message.channel === 'email' && !isInbound ? brevoHistoryStateLabel(message.sendState) : null

  const [copiedTranscription, setCopiedTranscription] = useState(false)
  const [audioUnavailable, setAudioUnavailable] = useState(false)
  const [fileUnavailable, setFileUnavailable] = useState(false)
  const isAudio = message.messageType === 'audio' || media.some(m => m.kind === 'audio')
  // Mídia do UazAPI (wa-file:uaz:...): sai pela mesma rota autenticada dos arquivos da Meta.
  const useProviderProxy = isInbound || message.channel === 'whatsapp'
  const isUazapiFile = useProviderProxy && isUazapiFileMarker(message.mediaUrl)
  const proxyAudioUrl = useProviderProxy
    ? audioPlayerUrl(message.id, message.mediaUrl) ?? (isUazapiFile && message.messageType === 'audio' ? inboundFileUrl(message.id, message.mediaUrl) : null)
    : null
  const audioUrl = proxyAudioUrl
    ?? (outboundAttachment || message.mediaUrl?.startsWith('wa-media:') || isFileMediaMarker(message.mediaUrl) ? undefined : message.mediaUrl || media.find(m => m.kind === 'audio')?.file)

  // Imagem, vídeo, documento e figurinha recebidos: o arquivo vem da rota autenticada do SAC.
  // O marcador interno (wa-file:/wa-media:) nunca vira src nem href.
  const proxyFileUrl = useProviderProxy ? inboundFileUrl(message.id, message.mediaUrl) : null
  const externalMediaUrl = !outboundAttachment && message.mediaUrl && !isFileMediaMarker(message.mediaUrl) && !message.mediaUrl.startsWith('wa-media:')
    ? message.mediaUrl
    : undefined
  const isShare = message.messageType === 'share'
  const isUnsupported = message.messageType === 'unsupported'
  const isSticker = message.messageType === 'sticker'
  const isImage = message.messageType === 'image' || isSticker || media.some(m => m.kind === 'image')
  const isVideo = message.messageType === 'video'
  const isDocument = message.messageType === 'document' || media.some(m => m.kind === 'document')
  const imageSrc = proxyFileUrl && (message.messageType === 'image' || isSticker)
    ? proxyFileUrl
    : externalMediaUrl || media.find(m => m.kind === 'image')?.file
  const videoSrc = proxyFileUrl && isVideo ? proxyFileUrl : isVideo ? externalMediaUrl : undefined
  const documentHref = proxyFileUrl && message.messageType === 'document'
    ? proxyFileUrl
    : externalMediaUrl || media.find(m => m.kind === 'document')?.file
  const documentName = fileMediaName(message.mediaUrl)
  // Instagram: compartilhamento com prévia em CDN. Nunca em <img> (em reel é arquivo de vídeo): só botão com link seguro.
  const shareMediaHref = isInbound && isShare && isHttpsUrl(externalMediaUrl) ? externalMediaUrl : null
  // Mídia de CDN do Instagram vai sem referrer; a rota autenticada do WhatsApp não precisa.
  const referrerPolicy = isInbound && !proxyFileUrl ? 'no-referrer' : undefined
  // Rótulo no lugar da mídia quando ela falha ao carregar (ex.: expirou na Meta).
  const mediaLabel = fileKindLabel(message.messageType)

  const imageShown = isImage && !!imageSrc && !fileUnavailable
  const videoShown = isVideo && !!videoSrc && !fileUnavailable
  const documentShown = isDocument && !!documentHref
  const mediaShown = isAudio || imageShown || videoShown || documentShown || !!shareMediaHref || (fileUnavailable && !!mediaLabel)

  function handleCopyTranscription() {
    if (!text) return
    navigator.clipboard?.writeText(text)
    setCopiedTranscription(true)
    setTimeout(() => setCopiedTranscription(false), 2000)
  }

  return (
    <div
      className={cn(
        'studio-message flex items-end gap-2.5 my-1 group',
        isInbound ? 'justify-start' : 'flex-row-reverse justify-start'
      )}
    >
      {/* Avatar do emissor */}
      <div
        className={cn(
          'grid size-7 shrink-0 place-items-center rounded-full text-xs font-bold select-none',
          isInbound
            ? 'bg-surface-raised border border-line-subtle text-fg-muted'
            : isHuman
              ? 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400'
              : 'bg-brand-solid text-on-accent'
        )}
        title={senderLabel}
      >
        {isInbound ? (
          <User className="size-3.5" />
        ) : isHuman ? (
          <UserCog className="size-3.5" />
        ) : (
          <Bot className="size-3.5" />
        )}
      </div>

      {/* Bolha de mensagem */}
      <div
        className={cn(
          'studio-message-bubble min-w-0 max-w-[85%] md:max-w-[70%] rounded-2xl px-4 py-2.5 text-body leading-relaxed shadow-xs transition-colors',
          isInbound
            ? 'is-inbound rounded-bl-xs bg-surface-raised border border-line-subtle text-fg'
            : isHuman
              ? 'is-outbound rounded-br-xs bg-emerald-500/10 dark:bg-emerald-950/40 border border-emerald-500/30 text-fg'
              : 'is-outbound rounded-br-xs bg-brand-solid/10 border border-brand-solid/30 text-fg'
        )}
      >
        {/* Rótulo do emissor e canal */}
        <div className="flex items-center justify-between gap-2 mb-1">
          <span
            className={cn(
              'text-[10px] uppercase font-bold tracking-wider',
              isInbound
                ? 'text-fg-subtle'
                : isHuman
                  ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                  : 'text-brand-ink font-semibold'
            )}
          >
            {senderLabel}
          </span>
          <span className="flex items-center gap-1 text-[10px] text-fg-faint">
            <ChannelIcon channel={message.channel} size={11} />
            {message.createdAt && <span>{formatTime(message.createdAt)}</span>}
          </span>
        </div>

        {/* Áudio Original + Transcrição Revisável */}
        {isAudio && (
          <div className="my-2 space-y-2">
            {audioUrl && !audioUnavailable && (
              <div className="bg-surface-base border border-line-subtle rounded-xl p-2 flex items-center gap-2">
                <Volume2 className="size-4 text-brand-ink shrink-0" />
                <audio controls preload="none" src={audioUrl} onError={() => setAudioUnavailable(true)} className="h-7 w-52 max-w-full" />
              </div>
            )}

            {audioUnavailable && (
              <p className="text-[11px] text-fg-faint italic px-1">{isUazapiFile ? 'Áudio indisponível (o arquivo expirou no servidor do WhatsApp).' : proxyAudioUrl ? 'Áudio indisponível (a Meta guarda a mídia por 30 dias).' : 'Não foi possível carregar o áudio.'}</p>
            )}

            {text ? (
              <div className="bg-surface-base/80 border border-brand-solid/30 rounded-xl p-2.5 text-[0.875rem] leading-relaxed">
                <div className="flex items-center justify-between gap-2 mb-1.5 border-b border-line-subtle/50 pb-1">
                  <span className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-brand-ink">
                    <Mic className="size-3" />
                    Transcrição
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[9px] bg-brand-glow text-brand-ink px-1.5 py-0.5 rounded font-semibold border border-brand-solid/20">
                      Revisável
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyTranscription}
                      className="inline-flex items-center gap-1 text-[10px] text-fg-muted hover:text-fg bg-surface-raised px-1.5 py-0.5 rounded border border-line-subtle transition-colors cursor-pointer"
                      title="Copiar transcrição"
                    >
                      {copiedTranscription ? <Check className="size-2.5 text-emerald-400" /> : <Copy className="size-2.5" />}
                      <span>{copiedTranscription ? 'Copiado!' : 'Copiar'}</span>
                    </button>
                  </div>
                </div>
                <p className="whitespace-pre-wrap break-words select-text text-fg text-[13px] leading-relaxed">
                  🎤 {text}
                </p>
              </div>
            ) : !outboundAttachment ? (
              <div className="flex items-center gap-1.5 text-[11px] text-fg-faint italic px-1">
                <Mic className="size-3 shrink-0" />
                <span>🎤 Áudio recebido (aguardando transcrição)</span>
              </div>
            ) : !audioUrl && <p className="text-micro text-fg-faint">Áudio</p>}
          </div>
        )}

        {/* Arquivo que não abriu (expirou na Meta ou falhou): rótulo no lugar da mídia, nunca bolha vazia */}
        {fileUnavailable && mediaLabel && (
          <p className="my-1.5 text-[11px] text-fg-faint italic px-1">
            {mediaLabel}: mídia indisponível ({isUazapiFile ? 'o arquivo expirou no servidor do WhatsApp' : proxyFileUrl ? 'a Meta guarda a mídia por 30 dias' : 'o link da mídia expirou ou foi recusado'}).
          </p>
        )}

        {/* Imagem e figurinha */}
        {isImage && imageSrc && !fileUnavailable && (
          <div className="my-1.5 space-y-1">
            {isSticker ? (
              <img
                src={imageSrc}
                alt="Figurinha"
                loading="lazy"
                referrerPolicy={referrerPolicy}
                onError={() => setFileUnavailable(true)}
                className="max-w-[160px] max-h-[160px] object-contain"
              />
            ) : (
              <a href={imageSrc} target="_blank" rel="noopener noreferrer" className="block w-fit">
                <img
                  src={imageSrc}
                  alt="Mídia da conversa"
                  loading="lazy"
                  referrerPolicy={referrerPolicy}
                  onError={() => setFileUnavailable(true)}
                  className={cn('rounded-xl border border-line-subtle max-h-[300px] object-cover',
                    outboundAttachment ? 'max-w-full sm:max-w-[280px]' : 'max-w-[280px]')}
                />
              </a>
            )}
          </div>
        )}

        {/* Vídeo */}
        {isVideo && videoSrc && !fileUnavailable && (
          <div className="my-1.5 space-y-1">
            <video
              controls
              preload="metadata"
              src={videoSrc}
              onError={() => setFileUnavailable(true)}
              className="rounded-xl border border-line-subtle max-w-[280px] max-h-[300px]"
            />
          </div>
        )}

        {/* Documento */}
        {isDocument && documentHref && (
          <a
            href={documentHref}
            target="_blank"
            rel="noopener noreferrer"
            className="my-1.5 inline-flex items-center gap-2 rounded-xl border border-line-subtle bg-surface-base px-3 py-2 text-micro text-fg hover:border-brand-solid/50 transition-colors"
          >
            <FileText className="size-4 text-fg-subtle shrink-0" />
            <span className="truncate max-w-[200px]">{documentName ?? 'Documento Anexo'}</span>
          </a>
        )}

        {/* Compartilhamento do Instagram (post, reel, menção em story): texto com link clicável e botão da prévia */}
        {isShare && (
          <div className="my-1 space-y-1.5">
            <p className="flex items-start gap-1.5 whitespace-pre-wrap break-words text-[0.875rem] leading-relaxed select-text">
              <Share2 className="mt-1 size-3.5 shrink-0 text-fg-subtle" />
              <span className="min-w-0">{text ? linkifyShareText(text) : 'Compartilhou um conteúdo'}</span>
            </p>
            {shareMediaHref && (
              <a
                href={shareMediaHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 rounded-xl border border-line-subtle bg-surface-base px-3 py-2 text-micro text-fg hover:border-brand-solid/50 transition-colors"
              >
                Abrir mídia compartilhada
              </a>
            )}
          </div>
        )}

        {/* Conteúdo que o Instagram não entrega: aviso discreto, sem tentar mídia */}
        {isUnsupported && (
          <p className="my-1 flex items-center gap-1.5 text-[11px] text-fg-faint italic px-1">
            <AlertCircle className="size-3.5 shrink-0" />
            <span>{text || 'Conteúdo não suportado: o Instagram não permite exibir aqui.'}</span>
          </p>
        )}

        {/* Texto da Mensagem (para mensagens não-áudio) */}
        {!isAudio && !isShare && !isUnsupported && text ? (
          <p className="whitespace-pre-wrap break-words text-[0.875rem] leading-relaxed select-text">
            {text}
          </p>
        ) : !isAudio && !isShare && !isUnsupported && !text && !mediaShown ? (
          <p className="text-fg-faint italic text-micro flex items-center gap-1">
            {outboundAttachment && mediaLabel ? mediaLabel : message.messageType === 'sticker'
              ? '🏷️ [Figurinha]'
              : message.messageType === 'audio'
              ? '🎵 [Áudio recebido]'
              : message.messageType === 'image'
              ? '🖼️ [Imagem recebida]'
              : message.messageType === 'document'
              ? '📄 [Documento recebido]'
              : message.messageType === 'location'
              ? '📍 [Localização compartilhada]'
              : message.messageType === 'reaction'
              ? '👍 [Reação]'
              : '💬 [Mensagem sem texto]'}
          </p>
        ) : null}

        {message.sendState === 'failed' && (
          <div className="mt-1.5 flex items-center gap-1 text-[11px] text-rose-400 font-medium bg-rose-500/10 px-2 py-0.5 rounded border border-rose-500/20">
            <span>⚠️ Falha no transporte</span>
            {message.sendError && <span className="truncate max-w-[200px]" title={message.sendError}>({message.sendError})</span>}
          </div>
        )}
        {message.sendState === 'uncertain' && (
          <div className="mt-1.5 flex items-center gap-1 text-[11px] text-amber-400 font-medium bg-amber-500/10 px-2 py-0.5 rounded border border-amber-500/20">
            <span>{outboundAttachment ? '⚠️ Envio incerto' : '⚠️ Envio incerto (timeout)'}</span>
          </div>
        )}
        {message.sendState === 'pending' && (
          <div className="mt-1 flex items-center gap-1 text-[10px] text-amber-400 font-medium">
            <span>⏳ Envio em processamento...</span>
          </div>
        )}
        {outboundAttachment && message.sendState === 'accepted' && (proxyFileUrl || proxyAudioUrl) && (
          <p className="mt-1 text-[10px] text-fg-muted">Enviado</p>
        )}
        {brevoStateLabel && (
          <div className={cn(
            'mt-1.5 flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded border',
            message.sendState === 'hard_bounced' || message.sendState === 'soft_bounced' || message.sendState === 'unsubscribed'
              ? 'text-amber-400 bg-amber-500/10 border-amber-500/20'
              : 'text-emerald-500 bg-emerald-500/10 border-emerald-500/20'
          )}>
            <span>✉️ {brevoStateLabel}</span>
          </div>
        )}

        {(message.reasoning || message.sentEmail) && (
          <details className="mt-2 border-t border-line-subtle/70 pt-1.5 text-[11px]">
            <summary className="cursor-pointer select-none text-fg-faint hover:text-fg-subtle">
              Detalhes técnicos
            </summary>
            <div className="mt-2 space-y-2">
              {message.reasoning && (
                <div className="rounded-lg bg-surface-base/70 p-2">
                  <span className="mb-1 flex items-center gap-1 font-bold uppercase tracking-wide text-fg-subtle">
                    <Brain className="size-3" /> Raciocínio
                  </span>
                  <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-fg-muted scroll-thin">
                    {message.reasoning}
                  </p>
                </div>
              )}
              {message.sentEmail && (
                <div className="rounded-lg bg-surface-base/70 p-2">
                  <span className="mb-1 flex items-center gap-1 font-bold uppercase tracking-wide text-fg-subtle">
                    <Mail className="size-3" /> E-mail enviado
                  </span>
                  <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-fg-muted scroll-thin">
                    {message.sentEmail}
                  </p>
                </div>
              )}
            </div>
          </details>
        )}
      </div>
    </div>
  )
}

export function MessageList({
  messages,
  contactName,
  agentName,
  highlightMessageId,
}: {
  messages: InboxMessage[]
  contactName?: string | null
  agentName?: string | null
  highlightMessageId?: number | null
}) {
  return (
    <div className="flex flex-col gap-2">
      {messages.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-2 py-16 text-fg-faint">
          <p className="text-body font-medium">Nenhuma mensagem registrada nesta conversa.</p>
          <p className="text-micro text-fg-subtle">
            Envie uma mensagem abaixo para iniciar o atendimento pelo canal conectado.
          </p>
        </div>
      )}
      {messages.map((msg, index) => {
        const currentDay = msg.createdAt ? toDateKey(msg.createdAt) : ''
        const prevDay =
          index > 0 && messages[index - 1].createdAt
            ? toDateKey(messages[index - 1].createdAt!)
            : null
        const showSeparator = currentDay !== prevDay

        return (
          <React.Fragment key={msg.id || index}>
            {showSeparator && msg.createdAt && (
              <div className="flex items-center justify-center my-3">
                <span className="badge border-line-subtle bg-surface-inset text-fg-subtle text-[11px] font-semibold px-3 py-1">
                  {formatDateSeparator(msg.createdAt)}
                </span>
              </div>
            )}
            <div data-message-id={msg.id} className={cn(msg.id === highlightMessageId && 'rounded-xl ring-2 ring-brand-solid/60 bg-brand-glow p-2')}>
              {msg.id === highlightMessageId && <p className="mb-1 text-[11px] font-semibold text-brand-ink">Mensagem de referência</p>}
              <MessageBubble message={msg} contactName={contactName} agentName={agentName} />
            </div>
          </React.Fragment>
        )
      })}
    </div>
  )
}
