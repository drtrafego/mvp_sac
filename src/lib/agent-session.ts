import 'server-only'

// Sessão de agente assinada (HMAC-SHA256 via Web Crypto, compatível com Edge Runtime
// do proxy e com o runtime Node das rotas). Substitui o cookie JSON solto que era
// aceito sem nenhuma verificação de assinatura ou expiração.

export interface AgentSessionPayload {
  id: string
  primaryEmail: string
  displayName: string
  companyId?: number
  isAdmin: boolean
  // A sessão global da plataforma pode alternar tenants; uma sessão
  // vinculada a uma empresa nunca deve ganhar esse poder via tenant_viewing.
  scope?: 'platform' | 'tenant'
  exp: number // epoch ms
}

// Falha fechada: sem AGENT_SESSION_SECRET nem STACK_SECRET_SERVER_KEY
// configurados, nenhuma sessão de agente pode ser criada ou verificada.
// Havia aqui um fallback em texto claro ('sac-agent-session-default-sec-2026')
// versionado no repositório: qualquer um que lesse o código conseguia assinar
// um cookie próprio com isAdmin=true e pular a autenticação inteira (achado
// de auditoria de segurança P0, 26/09/2026, reproduzido: bypass confirmado
// com o ambiente de assinatura vazio). Nunca reintroduzir um valor padrão
// aqui: se as env vars não existirem, o certo é recusar a sessão, não
// assinar com um segredo previsível.
function getSecret(): string {
  const secret = process.env.AGENT_SESSION_SECRET || process.env.STACK_SECRET_SERVER_KEY
  if (!secret) {
    throw new Error(
      'AGENT_SESSION_SECRET (ou STACK_SECRET_SERVER_KEY) não configurado: sessão de agente desativada.'
    )
  }
  return secret
}

function toBase64Url(bytes: ArrayBuffer): string {
  const arr = new Uint8Array(bytes)
  let str = ''
  for (let i = 0; i < arr.length; i++) str += String.fromCharCode(arr[i])
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(b64url: string): Uint8Array {
  const pad = (4 - (b64url.length % 4 || 4)) % 4
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad)
  const str = atob(b64)
  const arr = new Uint8Array(str.length)
  for (let i = 0; i < str.length; i++) arr[i] = str.charCodeAt(i)
  return arr
}

async function hmacKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(getSecret()),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  )
}

// TTL longo de 10 anos para permitir sessões permanentes ("login eterno") usadas por
// agentes autônomos, gravações de tela automatizadas e bots do servidor.
const DEFAULT_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000 // 10 anos

export async function createAgentSessionCookie(
  data: Omit<AgentSessionPayload, 'exp'>,
  ttlMs: number = DEFAULT_TTL_MS
): Promise<string> {
  const payload: AgentSessionPayload = { ...data, exp: ttlMs > 0 ? Date.now() + ttlMs : 0 }
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)).buffer as ArrayBuffer)
  const key = await hmacKey()
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64))
  return `${payloadB64}.${toBase64Url(sigBuf)}`
}

export async function verifyAgentSessionCookie(
  cookieValue: string | undefined | null
): Promise<AgentSessionPayload | null> {
  if (!cookieValue) return null
  const parts = cookieValue.split('.')
  if (parts.length !== 2) return null
  const [payloadB64, sig] = parts

  try {
    const key = await hmacKey()
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      fromBase64Url(sig) as BufferSource,
      new TextEncoder().encode(payloadB64)
    )
    if (!valid) return null

    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as AgentSessionPayload
    if (typeof payload.exp !== 'number') return null
    if (payload.exp > 0 && payload.exp < Date.now()) return null
    if (typeof payload.isAdmin !== 'boolean') return null
    return payload
  } catch {
    return null
  }
}

export async function createTenantSelectionCookie(userId: string, companyId: number, ttlMs = 7 * 24 * 60 * 60 * 1000) {
  return createAgentSessionCookie({ id: userId, primaryEmail: 'tenant-selection', displayName: 'tenant-selection', companyId, isAdmin: true }, ttlMs)
}

export async function verifyTenantSelectionCookie(value: string | undefined | null, userId: string) {
  const payload = await verifyAgentSessionCookie(value)
  if (!payload || payload.id !== userId || payload.primaryEmail !== 'tenant-selection' || !payload.companyId) return null
  return payload.companyId
}