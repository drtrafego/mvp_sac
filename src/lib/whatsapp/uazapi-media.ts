import { BlockList, isIP } from 'node:net'

/**
 * Regras de segurança da mídia recebida pelo UazAPI. Tudo aqui é função pura:
 * a rota /api/inbox/messages/[id]/media usa estas funções antes de mandar o
 * token da instância (cabeçalho `token`) para qualquer servidor.
 *
 * O token só vai para o servidor UazAPI cadastrado pela PRÓPRIA empresa, e o
 * arquivo só é baixado do MESMO host. Resposta com outro host, http, credencial
 * na URL ou porta diferente é recusada.
 */

/** Host em minúsculas, sem colchetes de IPv6 e SEM ponto final (`localhost.` é o mesmo nome que `localhost`). */
export function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
}

function lowerHost(url: URL): string {
  return normalizeHost(url.hostname)
}

// Endereços que nunca podem ser o servidor do UazAPI: loopback, rede privada, link-local (inclui o metadata
// 169.254.169.254), CGNAT, documentação, multicast e reservados. IPv6: ::, ::1, ULA, link-local, multicast, documentação.
const BLOCKED = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['100::', 64], ['64:ff9b::', 96],
] as const) BLOCKED.addSubnet(net, prefix, 'ipv6')

/** IPv4 embutido em IPv6 (::ffff:a.b.c.d, ::a.b.c.d, 2002:a.b.c.d::/16), ou null. */
function embeddedIpv4(address: string): string | null {
  const lower = address.toLowerCase()
  const dotted = lower.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/)
  if (dotted) return dotted[1]
  const hex = lower.match(/^(?:::ffff:|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (hex) {
    const hi = parseInt(hex[1], 16)
    const lo = parseInt(hex[2], 16)
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  }
  const sixToFour = lower.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/)
  if (sixToFour) {
    const hi = parseInt(sixToFour[1], 16)
    const lo = parseInt(sixToFour[2], 16)
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  }
  return null
}

/** True para endereço que não é de internet pública (ou que não é um IP válido: na dúvida, bloqueia). */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return true
  if (family === 4) return BLOCKED.check(address, 'ipv4')
  const inner = embeddedIpv4(address)
  if (inner) return isBlockedAddress(inner)
  return BLOCKED.check(address, 'ipv6')
}

/**
 * URL base do UazAPI (ex.: https://servidor.uazapi.com). Só HTTPS, porta 443,
 * sem credencial, e só nome de domínio público: IP literal, localhost e nomes
 * internos ficam de fora (o servidor do SAC não pode ser usado para alcançar a
 * rede interna). O ponto final (`localhost.`) é removido ANTES das checagens.
 * Esta função só olha o NOME; quem confere o IP para onde ele resolve (e fixa a
 * conexão nele) é uazapi-network.ts.
 */
export function parseUazapiBaseUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !value.trim()) return null
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || (url.port !== '' && url.port !== '443') || url.username || url.password) return null
  const host = lowerHost(url)
  if (!host || isIP(host) !== 0) return null
  if (!host.includes('.')) return null
  if (host === 'localhost' || /\.(?:localhost|local|internal|lan|home|corp|intranet|arpa)$/.test(host)) return null
  return url
}

/** Endpoint de download: base + /message/download, sem barra dupla, sem query e sem hash. */
export function uazapiDownloadEndpoint(base: URL): string {
  return `https://${lowerHost(base)}${base.pathname.replace(/\/+$/, '')}/message/download`
}

/**
 * `fileURL` devolvido pelo UazAPI: HTTPS, sem credencial e no MESMO host e
 * porta da URL base da empresa.
 */
export function isUazapiFileUrlForBase(value: unknown, base: URL): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return false
    if ((url.port || '443') !== (base.port || '443')) return false
    return lowerHost(url) === lowerHost(base)
  } catch {
    return false
  }
}

export interface UazapiDownloadResult {
  fileURL: string
  mimetype: string | null
}

/** Lê a resposta de POST /message/download. Sem fileURL em texto, não há resultado. */
export function parseUazapiDownloadResult(value: unknown): UazapiDownloadResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const fileURL = typeof record.fileURL === 'string' && record.fileURL.trim()
    ? record.fileURL.trim()
    : typeof record.fileUrl === 'string' && record.fileUrl.trim()
      ? record.fileUrl.trim()
      : null
  if (!fileURL) return null
  return { fileURL, mimetype: typeof record.mimetype === 'string' ? record.mimetype : null }
}
