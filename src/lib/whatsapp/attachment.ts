const MiB = 1024 * 1024

export const ATTACHMENT_MAX_BYTES = 3 * MiB
export const ATTACHMENT_BODY_BYTES = ATTACHMENT_MAX_BYTES + 64 * 1024
export const ATTACHMENT_REQUEST_PREFIX = 'inbox_attachment_'
export const ATTACHMENT_CAPTION_LIMIT = 1000
export type AttachmentKind = 'image' | 'audio' | 'document'

const formats = {
  jpg: ['image', 'image/jpeg'],
  jpeg: ['image', 'image/jpeg'],
  png: ['image', 'image/png'],
  webp: ['image', 'image/webp'],
  mp3: ['audio', 'audio/mpeg'],
  ogg: ['audio', 'audio/ogg'],
  opus: ['audio', 'audio/ogg'],
  m4a: ['audio', 'audio/mp4'],
  mp4: ['audio', 'audio/mp4'],
  aac: ['audio', 'audio/aac'],
  amr: ['audio', 'audio/amr'],
  pdf: ['document', 'application/pdf'],
  doc: ['document', 'application/msword'],
  docx: ['document', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls: ['document', 'application/vnd.ms-excel'],
  xlsx: ['document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
} as const satisfies Record<string, readonly [AttachmentKind, string]>

export const ATTACHMENT_ACCEPT = Object.keys(formats).map(ext => `.${ext}`).join(',')

export function attachmentFormat(name: string) {
  const extension = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''
  if (!Object.hasOwn(formats, extension)) return null
  const ext = extension as keyof typeof formats
  const [kind, mime] = formats[ext]
  return { extension: ext, kind, mime }
}

export function attachmentSizeError(kind: AttachmentKind, size: number): string | null {
  if (!Number.isSafeInteger(size) || size <= 0) return 'Selecione um arquivo com conteúdo.'
  if (size > ATTACHMENT_MAX_BYTES) {
    const label = { image: 'A imagem excede', audio: 'O áudio excede', document: 'O documento excede' }[kind]
    return `${label} o limite de 3 MiB.`
  }
  return null
}

export function supportedRecordingMime(recorder?: Pick<typeof MediaRecorder, 'isTypeSupported'>) {
  return ['audio/ogg;codecs=opus', 'audio/mp4'].find(mime => recorder?.isTypeSupported?.(mime)) ?? null
}
