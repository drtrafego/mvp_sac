import { normalizeUazapiJid } from './jid'

/**
 * Leitura da agenda de contatos do WhatsApp conectado pela UazAPI
 * (POST /contacts/list, contactScope=address_book).
 *
 * Só LÊ. Nada aqui envia mensagem, e o token da instância nunca sai do servidor
 * nem aparece em log ou em mensagem de erro.
 */

export interface UazApiContactsConfig {
  baseUrl: string
  instanceToken: string
}

export interface AddressBookContact {
  /** Só dígitos, com DDI (ex.: 5511999999999). */
  phone: string
  name: string | null
}

export interface AddressBookResult {
  contacts: AddressBookContact[]
  /** Quantos registros a UazAPI devolveu no total, antes de qualquer filtro nosso. */
  received: number
  /** Total bruto de contatos no aparelho, quando a UazAPI informa. */
  totalDeviceContacts: number | null
  rejected: {
    /** Identificador privado (@lid), sem telefone: não dá para falar com ele. */
    semTelefone: number
    /** Grupo, canal ou outro tipo que não é pessoa. */
    naoPessoa: number
    /** Número malformado (curto demais ou longo demais para o padrão E.164). */
    numeroInvalido: number
  }
  duplicados: number
  /** true se parou no limite de segurança antes de acabar a agenda. */
  truncated: boolean
  /** Onde continuar (offset da agenda) quando truncated; null se a leitura chegou ao fim. */
  nextOffset: number | null
}

export class UazApiContactsError extends Error {
  readonly status: number | null
  constructor(message: string, status: number | null = null) {
    super(message)
    this.name = 'UazApiContactsError'
    this.status = status
  }
}

interface RawContact {
  jid?: unknown
  contact_name?: unknown
  contact_FirstName?: unknown
}

interface RawPage {
  contacts?: unknown
  totalDeviceContacts?: unknown
  pagination?: { hasMore?: unknown; nextOffset?: unknown; totalRecords?: unknown }
}

const DEFAULT_PAGE_SIZE = 500
const DEFAULT_MAX_CONTACTS = 20000
const DEFAULT_TIMEOUT_MS = 20000
// Tempo total da leitura inteira: a rota tem teto de 60 s.
const DEFAULT_DEADLINE_MS = 30000

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

async function fetchPage(
  config: UazApiContactsConfig,
  offset: number,
  limit: number,
  timeoutMs: number,
): Promise<RawPage> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${config.baseUrl.replace(/\/$/, '')}/contacts/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', token: config.instanceToken },
      body: JSON.stringify({ limit, offset, contactScope: 'address_book' }),
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!res.ok) {
      throw new UazApiContactsError(`A UazAPI recusou a leitura dos contatos (HTTP ${res.status}).`, res.status)
    }
    const body: unknown = await res.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new UazApiContactsError('A UazAPI devolveu uma resposta que não consegui ler.')
    }
    return body as RawPage
  } catch (err) {
    if (err instanceof UazApiContactsError) throw err
    if (err instanceof Error && err.name === 'AbortError') {
      throw new UazApiContactsError('A UazAPI demorou demais para responder a lista de contatos.')
    }
    throw new UazApiContactsError('Não consegui falar com a UazAPI para ler os contatos.')
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchUazApiAddressBook(
  config: UazApiContactsConfig,
  options: { pageSize?: number; maxContacts?: number; timeoutMs?: number; startOffset?: number; deadlineMs?: number } = {},
): Promise<AddressBookResult> {
  const pageSize = Math.min(Math.max(options.pageSize ?? DEFAULT_PAGE_SIZE, 1), 1000)
  const maxContacts = options.maxContacts ?? DEFAULT_MAX_CONTACTS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const startedAt = Date.now()
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS

  const byPhone = new Map<string, AddressBookContact>()
  const rejected = { semTelefone: 0, naoPessoa: 0, numeroInvalido: 0 }
  let duplicados = 0
  let received = 0
  let totalDeviceContacts: number | null = null
  let truncated = false
  let nextOffsetOut: number | null = null
  let totalRecords: number | null = null
  // Até onde a agenda foi de fato percorrida (cursor real, não a soma de itens recebidos).
  let consumedTo = Math.max(Math.floor(options.startOffset ?? 0), 0)
  let offset = Math.max(Math.floor(options.startOffset ?? 0), 0)

  // Trava de segurança: nunca mais páginas do que o teto permite, mesmo se a
  // UazAPI repetir a mesma página ou mentir sobre hasMore.
  const maxPages = Math.ceil(maxContacts / pageSize) + 1
  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    const pageOffset = offset
    // Nenhuma página pode passar do prazo total: o timeout dela é o menor entre o normal e o que sobra.
    const remaining = deadlineMs - (Date.now() - startedAt)
    let page: RawPage
    try {
      page = await fetchPage(config, pageOffset, pageSize, Math.max(Math.min(timeoutMs, remaining), 1000))
    } catch (err) {
      // Já leu parte da agenda: devolve o que tem, com o ponto de continuação, em vez de jogar tudo fora.
      if (pageNumber > 0 && err instanceof UazApiContactsError) {
        truncated = true
        nextOffsetOut = pageOffset
        break
      }
      throw err
    }
    const list = Array.isArray(page.contacts) ? (page.contacts as RawContact[]) : []
    if (typeof page.totalDeviceContacts === 'number') totalDeviceContacts = page.totalDeviceContacts
    if (typeof page.pagination?.totalRecords === 'number') totalRecords = page.pagination.totalRecords

    for (const raw of list) {
      received++
      const jid = asString(raw?.jid)
      if (!jid) {
        rejected.numeroInvalido++
        continue
      }
      const at = jid.indexOf('@')
      const suffix = at >= 0 ? jid.slice(at + 1).toLowerCase() : ''
      const { phone } = normalizeUazapiJid(jid)
      if (!phone) {
        if (suffix === 'lid') rejected.semTelefone++
        else rejected.naoPessoa++
        continue
      }
      // E.164: 8 a 15 dígitos.
      if (phone.length < 8 || phone.length > 15) {
        rejected.numeroInvalido++
        continue
      }
      const name = asString(raw.contact_name) ?? asString(raw.contact_FirstName)
      const existing = byPhone.get(phone)
      if (existing) {
        duplicados++
        if (!existing.name && name) existing.name = name
        continue
      }
      byPhone.set(phone, { phone, name })
    }

    const hasMore = page.pagination?.hasMore === true
    const nextOffset = typeof page.pagination?.nextOffset === 'number' ? page.pagination.nextOffset : pageOffset + pageSize
    consumedTo = hasMore ? Math.max(nextOffset, pageOffset) : pageOffset + list.length
    if (!hasMore || list.length === 0) break
    if (nextOffset <= pageOffset) {
      // A UazAPI diz que há mais, mas não avançou: leitura parcial, sem como continuar daqui.
      truncated = true
      break
    }
    offset = nextOffset
    if (received >= maxContacts || Date.now() - startedAt >= deadlineMs || pageNumber === maxPages - 1) {
      truncated = true
      nextOffsetOut = offset
      break
    }
  }

  // A UazAPI disse que o total é maior do que percorremos, mesmo sem hasMore.
  const startOffset = Math.max(Math.floor(options.startOffset ?? 0), 0)
  if (!truncated && totalRecords !== null && consumedTo > startOffset && consumedTo < totalRecords) {
    truncated = true
    nextOffsetOut = consumedTo
  }

  return {
    contacts: [...byPhone.values()],
    received,
    totalDeviceContacts,
    rejected,
    duplicados,
    truncated,
    nextOffset: nextOffsetOut,
  }
}

/** Telefone parcialmente escondido para a prévia na tela (nunca a lista inteira). */
export function maskPhoneForPreview(phone: string): string {
  if (phone.length <= 6) return '••••'
  return `+${phone.slice(0, 4)}${'•'.repeat(Math.max(phone.length - 8, 2))}${phone.slice(-4)}`
}
