import assert from 'node:assert/strict'
import test from 'node:test'
import { maskSettingsRow } from '../src/lib/settings-mask'
import { normalizeUazapiJid } from '../src/lib/whatsapp/jid'

test('normaliza apenas JIDs numéricos de contato', () => {
  assert.deepEqual(normalizeUazapiJid('5511999999999@s.whatsapp.net'), {
    phone: '5511999999999',
    jid: '5511999999999@s.whatsapp.net',
  })
  assert.deepEqual(normalizeUazapiJid('5511999999999@c.us').phone, '5511999999999')
  assert.equal(normalizeUazapiJid('123456789@lid').phone, null)
  assert.equal(normalizeUazapiJid('123456789@g.us').phone, null)
  assert.equal(normalizeUazapiJid('123456789@newsletter').phone, null)
  assert.equal(normalizeUazapiJid('not-a-number@lid').phone, null)
})

test('mascara todas as chaves sensíveis sem alterar configuração pública', () => {
  const secretFields = [
    'hotmartWebhookToken', 'hotmartClientSecret', 'greennWebhookToken', 'greennApiKey',
    'zoutiWebhookToken', 'zoutiApiKey', 'kiwifyWebhookToken', 'metaAccessToken',
    'metaAppSecret', 'metaAdsAccessToken', 'ga4ApiSecret', 'uazapiInstanceToken',
    'brevoApiKey', 'instagramAccessToken', 'instagramAppSecret', 'supabaseDatabaseUrl',
    'agentBiaApiKey', 'agentLuanaApiKey', 'agentRenatoApiKey', 'agentPublicadorApiKey',
  ]
  const row: Record<string, string> = Object.fromEntries(secretFields.map(field => [field, `value-${field}-1234`]))
  const masked = maskSettingsRow({ ...row, uazapiBaseUrl: 'https://example.invalid' } as Record<string, string>)

  for (const field of secretFields) assert.equal(masked[field], '****1234', field)
  assert.equal(masked.uazapiBaseUrl, 'https://example.invalid')
})
