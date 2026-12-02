import type { ConversationSummary, InboxPage } from '@/lib/inbox-conversations'

export type InboxClientErrorCode =
  | 'unauthorized'
  | 'timeout'
  | 'invalid-response'
  | 'request-failed'

export type InboxCounts = {
  all: number
  whatsapp: number
  instagram: number
  email: number
  mineracao: number
  mineracaoEmail: number
  mineracaoWhatsapp: number
  mineracaoInstagram: number
  anuncio: number
  anuncioMetaAds: number
  anuncioGoogleAds: number
}

export class InboxClientError extends Error {
  readonly code: InboxClientErrorCode

  constructor(code: InboxClientErrorCode, message: string) {
    super(message)
    this.name = 'InboxClientError'
    this.code = code
  }
}

function responsePath(response: Response): string | null {
  try {
    return response.url ? new URL(response.url).pathname : null
  } catch {
    return null
  }
}

export async function readInboxResponse(response: Response): Promise<InboxPage> {
  const path = responsePath(response)
  if (path === '/handler/sign-in' || response.type === 'opaqueredirect') {
    throw new InboxClientError(
      'unauthorized',
      'Sua sessão expirou ou não está autenticada. Entre novamente para carregar as conversas.',
    )
  }

  if (response.status === 401) {
    throw new InboxClientError(
      'unauthorized',
      'Sua sessão expirou ou não está autenticada. Entre novamente para carregar as conversas.',
    )
  }

  if (!response.ok) {
    throw new InboxClientError('request-failed', `O servidor não conseguiu carregar as conversas (HTTP ${response.status}).`)
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (!contentType.includes('application/json')) {
    throw new InboxClientError(
      'invalid-response',
      'O servidor devolveu uma resposta inválida para a lista de conversas. Tente novamente.',
    )
  }

  let data: unknown
  try {
    data = await response.json()
  } catch {
    throw new InboxClientError(
      'invalid-response',
      'O servidor devolveu um JSON inválido para a lista de conversas. Tente novamente.',
    )
  }

  if (
    !data ||
    typeof data !== 'object' ||
    !Array.isArray((data as { conversations?: unknown }).conversations) ||
    typeof (data as { hasMore?: unknown }).hasMore !== 'boolean'
  ) {
    throw new InboxClientError(
      'invalid-response',
      'O servidor devolveu dados incompletos para a lista de conversas. Tente novamente.',
    )
  }

  return data as InboxPage
}

const INBOX_COUNT_KEYS: Array<keyof InboxCounts> = [
  'all', 'whatsapp', 'instagram', 'email', 'mineracao',
  'mineracaoEmail', 'mineracaoWhatsapp', 'mineracaoInstagram',
  'anuncio', 'anuncioMetaAds', 'anuncioGoogleAds',
]

export async function readInboxCountsResponse(response: Response): Promise<InboxCounts> {
  if (response.status === 401) {
    throw new InboxClientError(
      'unauthorized',
      'Sua sessão expirou ou não está autenticada. Entre novamente para carregar as contagens.',
    )
  }
  if (!response.ok) {
    throw new InboxClientError('request-failed', `O servidor não conseguiu carregar as contagens (HTTP ${response.status}).`)
  }
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (!contentType.includes('application/json')) {
    throw new InboxClientError('invalid-response', 'O servidor devolveu uma resposta inválida para as contagens.')
  }
  let data: unknown
  try {
    data = await response.json()
  } catch {
    throw new InboxClientError('invalid-response', 'O servidor devolveu um JSON inválido para as contagens.')
  }
  if (!data || typeof data !== 'object' || INBOX_COUNT_KEYS.some(key => {
    const value = (data as Record<string, unknown>)[key]
    return !Number.isSafeInteger(value) || (value as number) < 0
  })) {
    throw new InboxClientError('invalid-response', 'O servidor devolveu contagens incompletas.')
  }
  return data as InboxCounts
}

export function inboxClientErrorMessage(error: unknown): string {
  if (error instanceof InboxClientError) return error.message
  if (error instanceof DOMException && error.name === 'AbortError') {
    return 'O carregamento das conversas demorou mais de 12 segundos. Tente novamente.'
  }
  return 'Falha de rede ao buscar conversas. Tente novamente.'
}

export function mergeInboxPage(
  current: ConversationSummary[],
  incoming: ConversationSummary[],
  mode: 'replace' | 'poll' | 'append',
): ConversationSummary[] {
  // The API already orders by PostgreSQL timestamp and id. Parsing those
  // timestamps with Date here would lose precision within a millisecond.
  if (mode === 'replace') return incoming
  const first = mode === 'poll' ? incoming : current
  const rest = mode === 'poll' ? current : incoming
  const seen = new Set(first.map(conversation => conversation.id))
  return [...first, ...rest.filter(conversation => !seen.has(conversation.id))]
}
