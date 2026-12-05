// Geração, hash, parsing de Bearer e comparação em tempo constante das chaves da API de eventos.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { API_EVENT_TOKEN_PREFIX } from './constants'

const BEARER_TOKEN_REGEX = /^bearer ([A-Za-z0-9_-]{20,100})$/i

export interface GeneratedApiEventToken {
  token: string
  hash: string
  prefix: string
}

export function hashApiEventToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function generateApiEventToken(): GeneratedApiEventToken {
  const token = `${API_EVENT_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
  const hash = hashApiEventToken(token)
  const prefix = token.slice(0, 12)
  return { token, hash, prefix }
}

export function parseBearerToken(header: string | null): string | null {
  if (typeof header !== 'string' || header.length === 0) return null
  const match = BEARER_TOKEN_REGEX.exec(header)
  return match ? match[1] : null
}

export function hashesEqualConstantTime(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}
