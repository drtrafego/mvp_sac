export function normalizeWhatsAppPhone(raw: string): string {
  const at = raw.indexOf('@')
  const user = at >= 0 ? raw.slice(0, at) : raw
  return user.replace(/[+\s\-().]/g, '').replace(/^0+/, '')
}

/**
 * UazAPI entrega JIDs de tipos diferentes: números podem terminar em
 * @s.whatsapp.net, enquanto identificadores privados terminam em @lid e
 * grupos/newsletters têm outros sufixos. Só um JID de usuário numérico pode
 * virar telefone do SAC; transformar @lid em `phone` cria um lead que não é
 * endereçável e pode misturar identidade com número.
 */
export function normalizeUazapiJid(raw: string): { phone: string | null; jid: string } {
  const jid = raw.trim()
  const at = jid.indexOf('@')
  const suffix = at >= 0 ? jid.slice(at + 1).toLowerCase() : ''
  const user = at >= 0 ? jid.slice(0, at) : jid

  if (suffix && suffix !== 's.whatsapp.net' && suffix !== 'c.us') {
    return { phone: null, jid }
  }

  const phone = normalizeWhatsAppPhone(user)
  return /^\d+$/.test(phone) ? { phone, jid } : { phone: null, jid }
}
