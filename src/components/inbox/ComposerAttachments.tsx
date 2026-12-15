'use client'

import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEventHandler } from 'react'
import type { InboxMessage } from './MessageBubble'
import { FileText, Mic, Paperclip, Square, X } from 'lucide-react'
import {
  ATTACHMENT_ACCEPT, ATTACHMENT_CAPTION_LIMIT, ATTACHMENT_MAX_BYTES, attachmentSizeError,
  supportedRecordingMime, type AttachmentKind,
} from '@/lib/whatsapp/attachment'

export interface AttachmentDraft {
  file: File
  kind: AttachmentKind
  url: string
}

const recordingHint = 'Este navegador não grava em um formato compatível. Use Anexar para enviar um áudio.'
const buttonClass = 'focus-ring grid size-11 shrink-0 place-items-center rounded-xl border border-line-subtle text-fg-muted hover:text-fg disabled:opacity-40'
const subscribe = () => () => undefined
const serverRecordingMime = () => undefined

interface RecordingSession {
  stream?: MediaStream
  recorder?: MediaRecorder
}

function browserRecordingMime() {
  return typeof MediaRecorder !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function'
    ? supportedRecordingMime(MediaRecorder) : null
}

export function useComposerRecording(onFile: (file: File) => void, onError: (error: string) => void) {
  const mime = useSyncExternalStore(subscribe, browserRecordingMime, serverRecordingMime)
  const [phase, setPhase] = useState<'idle' | 'starting' | 'recording' | 'stopping'>('idle')
  const session = useRef<RecordingSession | null>(null)

  useEffect(() => () => {
    const active = session.current
    session.current = null
    if (active?.recorder && active.recorder.state !== 'inactive') active.recorder.stop()
    active?.stream?.getTracks().forEach(track => track.stop())
  }, [])

  async function start() {
    if (!mime || session.current) return
    const active: RecordingSession = {}
    session.current = active
    setPhase('starting')
    const chunks: Blob[] = []
    let received = 0
    let tooLarge = false
    function release() {
      active.stream?.getTracks().forEach(track => track.stop())
      if (session.current !== active) return false
      session.current = null
      setPhase('idle')
      return true
    }

    try {
      active.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } })
      if (session.current !== active) {
        release()
        return
      }
      const recorder = new MediaRecorder(active.stream, { mimeType: mime, audioBitsPerSecond: 64_000 })
      active.recorder = recorder
      recorder.ondataavailable = ({ data }) => {
        received += data.size
        if (received > ATTACHMENT_MAX_BYTES) {
          tooLarge = true
          if (recorder.state !== 'inactive') recorder.stop()
        } else if (data.size) chunks.push(data)
      }
      recorder.onerror = () => {
        if (release()) onError('Não foi possível continuar a gravação. Use Anexar para enviar um áudio.')
      }
      recorder.onstop = () => {
        if (!release()) return
        if (tooLarge) onError('A gravação excedeu o limite de 3 MiB.')
        else onFile(new File(chunks, mime.startsWith('audio/ogg') ? 'gravacao.ogg' : 'gravacao.m4a', { type: mime }))
      }
      recorder.start(1000)
      setPhase('recording')
    } catch {
      if (release()) onError('Não foi possível gravar. Confira a permissão do microfone ou use Anexar para enviar um áudio.')
    }
  }

  function stop() {
    const recorder = session.current?.recorder
    if (recorder && recorder.state !== 'inactive') {
      setPhase('stopping')
      recorder.stop()
    }
  }

  return { supported: Boolean(mime), hint: mime === null ? recordingHint : null, phase, start, stop }
}

export function AttachmentControls({ disabled, recordingSupported, phase, onFile, onRecord, onStop }: {
  disabled: boolean
  recordingSupported: boolean
  phase: ReturnType<typeof useComposerRecording>['phase']
  onFile: (file: File) => void
  onRecord: () => void
  onStop: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const recording = phase === 'recording'
  return (
    <>
      <input ref={input} type="file" accept={ATTACHMENT_ACCEPT} hidden disabled={disabled || phase !== 'idle'} onChange={event => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (file) onFile(file)
      }} />
      <button type="button" aria-label="Anexar arquivo" title="Anexar imagem, documento ou áudio (até 3 MiB por arquivo)"
        disabled={disabled || phase !== 'idle'} onClick={() => input.current?.click()} className={buttonClass}>
        <Paperclip size={18} />
      </button>
      <span className="shrink-0" title={!recordingSupported ? recordingHint : undefined}>
        <button type="button" aria-label={recording ? 'Parar gravação' : 'Gravar áudio'}
          title={recordingSupported ? (recording ? 'Parar gravação' : 'Gravar áudio (até 3 MiB)') : recordingHint}
          disabled={(disabled && !recording) || !recordingSupported || phase === 'starting' || phase === 'stopping'}
          onClick={recording ? onStop : onRecord} className={buttonClass}>
          {recording ? <Square size={16} className="text-rose-500" /> : <Mic size={18} />}
        </button>
      </span>
    </>
  )
}

export function AttachmentPreview({ attachment, caption, disabled, captionLocked, onCaption, onRemove, onKeyDown }: {
  attachment: AttachmentDraft
  caption: string
  disabled: boolean
  captionLocked: boolean
  onCaption: (text: string) => void
  onRemove: () => void
  onKeyDown: KeyboardEventHandler<HTMLTextAreaElement>
}) {
  return (
    <div className="space-y-2 rounded-xl border border-line-subtle bg-surface-inset p-2">
      <div className="flex min-w-0 items-center gap-2">
        {attachment.kind === 'image' && (
          /* eslint-disable-next-line @next/next/no-img-element -- object URL from the selected file */
          <img src={attachment.url} alt="Prévia da imagem" className="h-16 max-w-24 rounded object-contain" />
        )}
        {attachment.kind === 'document' && <FileText size={20} className="shrink-0" />}
        <span className="min-w-0 flex-1 truncate text-body" title={attachment.file.name}>{attachment.file.name}</span>
        {attachment.kind === 'document' && /\.pdf$/i.test(attachment.file.name) && (
          <a href={attachment.url} target="_blank" rel="noopener noreferrer" className="shrink-0 text-micro text-brand-ink underline">Prévia do PDF</a>
        )}
        <button type="button" aria-label="Remover anexo" disabled={disabled} onClick={onRemove} className={buttonClass}>
          <X size={16} />
        </button>
      </div>
      {attachment.kind === 'audio' ? (
        <audio controls preload="metadata" src={attachment.url} aria-label="Prévia do áudio" className="w-full max-w-sm" />
      ) : (
        <textarea value={caption} onChange={event => onCaption(event.target.value)} onKeyDown={onKeyDown}
          aria-label="Legenda do anexo" placeholder="Legenda (opcional)" maxLength={ATTACHMENT_CAPTION_LIMIT} rows={1}
          readOnly={captionLocked} disabled={disabled}
          className="focus-ring w-full rounded-lg border border-line-subtle bg-surface-base px-3 py-2 text-body" />
      )}
    </div>
  )
}

async function prepareFile({ file, kind }: AttachmentDraft) {
  const webp = /\.webp$/i.test(file.name)
  const sizeError = attachmentSizeError(kind, file.size)
  if (kind !== 'image' || !file.size) {
    if (sizeError) throw new Error(sizeError)
    return file
  }
  if (!webp && !sizeError) return file

  const bitmap = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Conversão de imagem indisponível.')
    const render = (edge: number, opaque: boolean) => {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height))
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      if (opaque) {
        context.fillStyle = '#fff'
        context.fillRect(0, 0, canvas.width, canvas.height)
      }
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    }
    const encode = (type: string, quality?: number) =>
      new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, quality))
    const renamed = (blob: Blob, extension: string) =>
      new File([blob], file.name.replace(/\.[^.]+$/, extension), { type: blob.type })
    if (webp && !sizeError) {
      render(4096, false)
      const png = await encode('image/png')
      if (png?.type === 'image/png' && png.size > 0 && png.size <= ATTACHMENT_MAX_BYTES) return renamed(png, '.png')
    }
    for (const edge of [4096, 3072, 2048, 1536, 1024, 768, 512, 256]) {
      render(edge, true)
      for (const quality of [0.86, 0.68]) {
        const jpeg = await encode('image/jpeg', quality)
        if (jpeg?.type === 'image/jpeg' && jpeg.size > 0 && jpeg.size <= ATTACHMENT_MAX_BYTES) return renamed(jpeg, '.jpg')
      }
    }
    throw new Error('A imagem não coube no limite de 3 MiB. Reduza a imagem antes de anexar.')
  } finally {
    bitmap.close()
  }
}

function attachmentStorageKey(leadId: number) {
  return `sac-inbox-attachment:${leadId}`
}

export function rememberComposerAttachment(leadId: number, scope: string, requestId: string) {
  sessionStorage.setItem(attachmentStorageKey(leadId), JSON.stringify({ scope, requestId }))
}

export function forgetComposerAttachment(leadId: number, expected?: { scope: string; requestId: string }) {
  const key = attachmentStorageKey(leadId)
  if (!expected || sessionStorage.getItem(key) === JSON.stringify(expected)) sessionStorage.removeItem(key)
}

function localIntent(leadId: number): { scope: string; requestId: string } | undefined {
  const saved = sessionStorage.getItem(attachmentStorageKey(leadId))
  if (!saved) return
  try {
    const value = JSON.parse(saved)
    if (typeof value?.scope === 'string' && typeof value?.requestId === 'string') return value
  } catch {
    // Chaves antigas sem identificação do atendente não podem ser retomadas.
  }
  forgetComposerAttachment(leadId)
}

function isSameAttachmentMessage(message: InboxMessage | undefined, requestId: string) {
  return Number.isSafeInteger(message?.id) && message?.clientRequestId === requestId
}

export async function checkComposerAttachmentIntent(leadId: number, clearFinishedKey = true): Promise<{
  scope: string
  pending?: InboxMessage
  reconciled: boolean
  message?: InboxMessage
}> {
  const saved = localIntent(leadId)
  const endpoint = `/api/inbox/${leadId}/attachments`
  const status = await fetch(saved ? `${endpoint}?requestId=${encodeURIComponent(saved.requestId)}` : endpoint, {
    cache: 'no-store', signal: AbortSignal.timeout(15_000),
  })
  if (!status.ok) throw new Error('Não foi possível consultar os anexos anteriores.')
  const data = await status.json() as { scope: string; message?: InboxMessage; pending?: InboxMessage }
  if (typeof data.scope !== 'string') throw new Error('O SAC não confirmou o estado dos anexos anteriores.')
  const state = { scope: data.scope, pending: data.pending, reconciled: false }
  if (!saved) return state
  if (saved.scope !== data.scope) {
    forgetComposerAttachment(leadId, saved)
    return state
  }

  const message = isSameAttachmentMessage(data.message, saved.requestId) ? data.message : undefined
  const reconciled = message?.sendState === 'accepted' || message?.sendState === 'failed'
  if (clearFinishedKey && (reconciled || !message)) forgetComposerAttachment(leadId, saved)
  return { ...state, message, reconciled }
}

export function definitiveComposerAttachmentResponse(response: Response, data: {
  message?: InboxMessage; rejected?: boolean
}, requestId: string) {
  if (response.status === 408 || (response.status >= 500 && data.message?.sendState !== 'failed')) return false
  if (response.ok && isSameAttachmentMessage(data.message, requestId) && data.message?.sendState === 'accepted') return true
  return data.rejected === true
}

export async function uploadComposerAttachment(
  leadId: number, attachment: AttachmentDraft, clientRequestId: string, recipientPhone: string, caption: string,
  scope: string, beforeSend: () => void,
) {
  let file: File
  try {
    file = await prepareFile(attachment)
  } catch (error) {
    const message = attachmentSizeError(attachment.kind, attachment.file.size)
    const fallback = attachment.kind === 'image'
      ? 'Não foi possível preparar a imagem para o limite de 3 MiB. Reduza a imagem ou anexe em JPG ou PNG.'
      : message || 'Não foi possível preparar o arquivo.'
    return { response: new Response(null, { status: 415 }), data: { error: error instanceof Error && error.message === message ? message : fallback } }
  }
  const form = new FormData()
  form.set('file', file)
  form.set('clientRequestId', clientRequestId)
  form.set('recipientPhone', recipientPhone)
  form.set('scope', scope)
  if (caption) form.set('caption', caption)
  beforeSend()
  const response = await fetch(`/api/inbox/${leadId}/attachments`, {
    method: 'POST', body: form, signal: AbortSignal.timeout(300_000),
  })
  return { response, data: await response.json().catch(() => ({})) }
}
