import { phoneLookupVariants } from './uazapi-phone'

export function providerObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

function indicatesFailure(value: unknown) {
  if (typeof value === 'number') return value >= 400
  return typeof value === 'string'
    && /\b(?:[45]\d\d|fail(?:ed|ure)?|error|erro|falha|falhou|rejected|refus(?:ed|al)|recusad[oa]|cancel(?:l?ed|ad[oa])|denied|invalid[oa]?|unauthorized|forbidden|unable|timeout|undelivered|not (?:sent|found|allowed|delivered)|could not|não (?:foi|enviad[oa]))\b/i
      .test(value.replace(/[_-]+/g, ' '))
}

const statusFields = new Set(['status', 'statuscode', 'code', 'messagestatus', 'messagestate', 'state'])
export const recipientFields = new Set([
  'to', 'recipient', 'recipientid', 'recipientphone', 'recipientnumber', 'number', 'phone', 'waid', 'chatid', 'remotejid',
])

export function providerFieldName(key: string) {
  return key.toLowerCase().replace(/[_-]/g, '')
}

export function matchesProviderRecipient(value: unknown, phone: string) {
  if (typeof value !== 'string' || !/^\+?\d+(?:@(?:s\.whatsapp\.net|c\.us))?$/.test(value)) return false
  const number = value.split('@')[0].replace(/^\+/, '')
  return phoneLookupVariants(phone).includes(number)
}

export function providerReportsFailure(value: Record<string, unknown>, phone?: string) {
  const pending: unknown[] = [value]
  while (pending.length) {
    const item = pending.pop()
    if (Array.isArray(item)) {
      for (const child of item) pending.push(child)
      continue
    }
    const record = providerObject(item)
    if (!record) continue
    for (const [key, field] of Object.entries(record)) {
      const name = providerFieldName(key)
      if (['error', 'errors', 'errormessage', 'errorcode'].includes(name)) return true
      if (['success', 'ok', 'sent', 'status'].includes(name) && field === false) return true
      if (phone && recipientFields.has(name) && !matchesProviderRecipient(field, phone)) return true
      if (phone && name === 'messagestatus' && field !== 'accepted') return true
      if (phone && ['status', 'messagestate', 'state'].includes(name)
          && field !== 'accepted' && field !== 'sent' && field !== 'success') return true
      if ((statusFields.has(name) || ['message', 'detail', 'details'].includes(name)) && indicatesFailure(field)) return true
      if (field !== null && typeof field === 'object') pending.push(field)
    }
  }
  return false
}
