import { google, type sheets_v4 } from 'googleapis'

export const SHEETS_READONLY_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly'

export class GoogleSheetsError extends Error {
  readonly statusCode?: number

  constructor(message: string, statusCode?: number) {
    super(message)
    this.name = 'GoogleSheetsError'
    this.statusCode = statusCode
  }
}

interface SheetsCredentials {
  email: string
  privateKey: string
}

/**
 * Normaliza chave privada PEM de conta de serviço Google (portado do CRM antigo).
 * Aceita JSON inteiro da service account, valor envolto em aspas, `\n` literal
 * (escapado em env var da Vercel) ou PEM quebrado em linha única/com espaços.
 */
export function normalizePrivateKey(raw: string): string {
  if (typeof raw !== 'string') return ''
  let key = raw.trim()
  if (!key) return ''

  // Aceita o JSON completo da service account colado direto na env var
  if (key.startsWith('{')) {
    try {
      const parsed = JSON.parse(key) as { private_key?: unknown }
      if (typeof parsed.private_key === 'string' && parsed.private_key.trim()) {
        key = parsed.private_key.trim()
      }
    } catch {
      // Não é JSON válido; segue com normalização textual
    }
  }

  // Remove aspas simples ou duplas externas
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1).trim()
  }

  // Converte escapes literais (\r\n, \n) e quebras Windows para \n real
  key = key
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim()

  // Reconstitui bloco PEM caso o corpo base64 tenha perdido quebras de linha
  const pemMatch = key.match(
    /(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)([\s\S]*?)(-----END [A-Z0-9 ]*PRIVATE KEY-----)/,
  )
  if (pemMatch) {
    const [, header, rawBody, footer] = pemMatch
    const cleanBody = rawBody.replace(/\s+/g, '')
    if (cleanBody) {
      const lines = cleanBody.match(/.{1,64}/g) ?? [cleanBody]
      return `${header}\n${lines.join('\n')}\n${footer}\n`
    }
  }

  return key
}

function hasPrimarySheetsEnv(): boolean {
  return Boolean(
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL?.trim() ||
    process.env.GOOGLE_SHEETS_PRIVATE_KEY?.trim(),
  )
}

/**
 * Retorna o e-mail da service account configurada para o Google Sheets.
 * Lê GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL com fallback explícito para
 * GOOGLE_SERVICE_ACCOUNT_EMAIL (nunca mistura com GOOGLE_SA_* do Calendar).
 */
export function getSheetsServiceAccountEmail(): string | null {
  if (hasPrimarySheetsEnv()) {
    const email = process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL?.trim()
    return email || null
  }
  const fallbackEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim()
  return fallbackEmail || null
}

function getSheetsCredentials(): SheetsCredentials | null {
  if (hasPrimarySheetsEnv()) {
    const email = process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL?.trim()
    const rawKey = process.env.GOOGLE_SHEETS_PRIVATE_KEY ?? ''
    const privateKey = normalizePrivateKey(rawKey)
    if (!email || !privateKey) return null
    return { email, privateKey }
  }

  const fallbackEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim()
  const fallbackRawKey = process.env.GOOGLE_PRIVATE_KEY ?? ''
  const fallbackKey = normalizePrivateKey(fallbackRawKey)
  if (!fallbackEmail || !fallbackKey) return null
  return { email: fallbackEmail, privateKey: fallbackKey }
}

export function isGoogleSheetsConfigured(): boolean {
  return getSheetsCredentials() !== null
}

/**
 * Extrai o ID de uma planilha a partir de URL completa do Google Sheets
 * (incluindo /u/N/d/... e /edit#gid=...) ou de um ID puro válido.
 */
export function extractSpreadsheetId(urlOrId: string): string | null {
  if (typeof urlOrId !== 'string') return null
  const trimmed = urlOrId.trim()
  if (!trimmed) return null

  const urlMatch = trimmed.match(
    /^(?:https?:\/\/)?docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{20,128})(?:[/?#].*)?$/i,
  )
  if (urlMatch?.[1]) {
    return urlMatch[1]
  }

  if (/^[a-zA-Z0-9_-]{20,128}$/.test(trimmed)) {
    return trimmed
  }

  return null
}

function getSheetsClient(): sheets_v4.Sheets {
  const creds = getSheetsCredentials()
  if (!creds) {
    throw new GoogleSheetsError(
      'Credenciais do Google Sheets não configuradas no ambiente (GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL / GOOGLE_SHEETS_PRIVATE_KEY).',
      503,
    )
  }

  const auth = new google.auth.JWT({
    email: creds.email,
    key: creds.privateKey,
    scopes: [SHEETS_READONLY_SCOPE],
  })

  return google.sheets({ version: 'v4', auth })
}

function extractHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined
  const obj = err as {
    code?: unknown
    status?: unknown
    response?: { status?: unknown }
  }
  if (typeof obj.response?.status === 'number') return obj.response.status
  if (typeof obj.status === 'number') return obj.status
  if (typeof obj.code === 'number') return obj.code
  return undefined
}

function toGoogleSheetsError(err: unknown): GoogleSheetsError {
  if (err instanceof GoogleSheetsError) return err

  const status = extractHttpStatus(err)
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Erro desconhecido')

  if (status === 403 || /PERMISSION_DENIED|does not have permission|forbidden/i.test(rawMessage)) {
    return new GoogleSheetsError(
      'Sem permissão para acessar esta planilha (403). Compartilhe como Leitor com a conta de serviço exibida nas configurações.',
      403,
    )
  }

  if (status === 404 || /NOT_FOUND|Requested entity was not found/i.test(rawMessage)) {
    return new GoogleSheetsError(
      'Planilha não encontrada (404). Verifique se o link ou ID da planilha está correto.',
      404,
    )
  }

  if (status === 400 && /Unable to parse range/i.test(rawMessage)) {
    return new GoogleSheetsError(
      'Aba ou intervalo não encontrado na planilha. Verifique se o nome da aba está escrito exatamente como no Google Sheets.',
      400,
    )
  }

  return new GoogleSheetsError('Não foi possível consultar o Google Sheets.', status)
}

export interface SpreadsheetMeta {
  title: string
  tabs: string[]
  grid: { title: string; rowCount: number; columnCount: number }[]
}

export async function getSpreadsheetMeta(
  spreadsheetId: string,
  signal?: AbortSignal,
): Promise<SpreadsheetMeta> {
  const sheets = getSheetsClient()
  try {
    const res = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'properties(title),sheets(properties(title,gridProperties(rowCount,columnCount)))',
    }, { signal })
    const title = res.data.properties?.title?.trim() || 'Planilha sem título'
    const tabs = (res.data.sheets ?? [])
      .map(sheet => sheet.properties?.title ?? '')
      .filter(title => title.trim())
    const grid = (res.data.sheets ?? []).flatMap(({ properties }) => {
      const dimensions = properties?.gridProperties
      return properties?.title && dimensions?.rowCount && dimensions.columnCount
        ? [{ title: properties.title, rowCount: dimensions.rowCount, columnCount: dimensions.columnCount }]
        : []
    })
    return { title, tabs, grid }
  } catch (err) {
    throw toGoogleSheetsError(err)
  }
}

export async function fetchSheetData(
  spreadsheetId: string,
  range: string,
  signal?: AbortSignal,
): Promise<string[][]> {
  const sheets = getSheetsClient()
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range,
    }, { signal })
    const values = res.data.values ?? []
    return values.map(row =>
      Array.isArray(row)
        ? row.map(cell => (cell == null ? '' : String(cell)))
        : [],
    )
  } catch (err) {
    throw toGoogleSheetsError(err)
  }
}
