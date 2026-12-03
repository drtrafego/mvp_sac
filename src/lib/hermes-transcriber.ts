import { CODEX_ACTION_MAX_AUDIO_BYTES } from './codex-actions'

const TRANSCRIPTION_TIMEOUT_MS = 120_000

// Único destino público aceito: o transcritor da VPS do Gastão (nginx com
// X-Transcritor-Token na frente do /transcribe-upload). Host exato, só https.
export const HERMES_TRANSCRIBE_PUBLIC_HOST = 'api.transcrever.casaldotrafego.com'
export const HERMES_TRANSCRIBE_UPLOAD_PATH = '/transcribe-upload'
export const HERMES_TRANSCRIBE_TOKEN_HEADER = 'X-Transcritor-Token'

// Extensões que o transcritor aceita (ALLOWED_EXTENSIONS em /opt/transcrever/api/main.py).
const EXTENSIONS_BY_MIME: Record<string, string> = {
  'audio/mp4': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
  'video/webm': '.webm',
}

function extensionForMimeType(mimeType: string): string | null {
  const normalized = mimeType.split(';', 1)[0].trim().toLowerCase()
  return EXTENSIONS_BY_MIME[normalized] ?? null
}

function isPrivateHermesHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === 'host.docker.internal' || hostname === '::1' || hostname === '[::1]' || hostname === '127.0.0.1') return true
  const octets = hostname.split('.').map(Number)
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  return octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) || (octets[0] === 192 && octets[1] === 168)
}

export type HermesTranscribeTarget =
  | { ok: true; endpoint: string; kind: 'public' | 'private' }
  | { ok: false; reason: string }

// Aceita a base do serviço (ex.: https://api.transcrever.casaldotrafego.com) e
// tolera quem já colou o caminho /transcribe ou /transcribe-upload.
export function resolveHermesTranscribeTarget(rawUrl: string | undefined | null): HermesTranscribeTarget {
  const raw = rawUrl?.trim()
  if (!raw) return { ok: false, reason: 'Transcrição de áudio não está configurada para este servidor.' }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, reason: 'O endereço do transcritor é inválido.' }
  }
  if (url.username || url.password || url.search || url.hash) return { ok: false, reason: 'O endereço do transcritor é inválido.' }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/transcribe(-upload)?$/, '')
  if (path !== '') return { ok: false, reason: 'O endereço do transcritor é inválido.' }

  const hostname = url.hostname.toLowerCase()
  if (url.protocol === 'https:' && hostname === HERMES_TRANSCRIBE_PUBLIC_HOST && url.port === '') {
    return { ok: true, endpoint: `https://${HERMES_TRANSCRIBE_PUBLIC_HOST}${HERMES_TRANSCRIBE_UPLOAD_PATH}`, kind: 'public' }
  }
  if ((url.protocol === 'http:' || url.protocol === 'https:') && isPrivateHermesHost(hostname)) {
    return { ok: true, endpoint: `${url.protocol}//${url.host}${HERMES_TRANSCRIBE_UPLOAD_PATH}`, kind: 'private' }
  }
  return { ok: false, reason: 'O endereço do transcritor não é permitido: só o servidor de transcrição do Gastão ou o Hermes local.' }
}

// Mesma regra do transcribeWithHermes, para o painel mostrar o estado real.
export function isHermesTranscriberConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const target = resolveHermesTranscribeTarget(env.HERMES_TRANSCRIBE_URL)
  return target.ok && (target.kind === 'private' || Boolean(env.HERMES_TRANSCRIBE_TOKEN?.trim()))
}

function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join('[oculto]') : text
}

export async function transcribeWithHermes(file: File): Promise<{ transcript: string; provider?: string }> {
  const target = resolveHermesTranscribeTarget(process.env.HERMES_TRANSCRIBE_URL)
  if (!target.ok) throw new Error(target.reason)
  const token = process.env.HERMES_TRANSCRIBE_TOKEN?.trim()
  // O endpoint público exige o token (nginx devolve 401 sem ele): sem token é "não configurado".
  if (target.kind === 'public' && !token) throw new Error('Transcrição de áudio não está configurada para este servidor.')
  if (file.size > CODEX_ACTION_MAX_AUDIO_BYTES) throw new Error('O áudio excede o limite de 25 MB.')

  const mimeType = (file.type || 'audio/webm').split(';', 1)[0].trim().toLowerCase()
  const extension = extensionForMimeType(mimeType)
  if (!extension) throw new Error('Este formato de áudio não é suportado pela transcrição. Envie ogg, mp3, m4a, wav ou webm.')

  const bytes = Buffer.from(await file.arrayBuffer())
  // Os bytes vão por multipart direto ao transcritor do Gastão; nada é gravado em disco
  // aqui e nada vai a terceiros.
  const form = new FormData()
  form.append('file', new Blob([bytes], { type: mimeType }), `audio${extension}`)
  form.append('language', 'pt')

  const headers: Record<string, string> = {}
  if (token) headers[HERMES_TRANSCRIBE_TOKEN_HEADER] = token

  let response: Response
  try {
    response = await fetch(target.endpoint, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS),
    })
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error('A transcrição demorou mais de 2 minutos e foi interrompida. Tente um áudio mais curto.')
    }
    throw new Error('Não foi possível falar com o serviço de transcrição. Tente novamente em instantes.')
  }

  const payload = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('O serviço de transcrição recusou o acesso (token inválido ou ausente).')
    const detail = typeof payload.detail === 'string' ? redact(payload.detail, token).slice(0, 200) : 'o serviço recusou a transcrição'
    throw new Error(`Falha na transcrição (HTTP ${response.status}): ${detail}`)
  }
  const transcript = typeof payload.text === 'string' ? payload.text.trim() : ''
  if (!transcript) throw new Error('O serviço de transcrição não devolveu texto (áudio sem fala reconhecível).')
  return { transcript, provider: typeof payload.provider === 'string' ? payload.provider : 'hermes-local' }
}
