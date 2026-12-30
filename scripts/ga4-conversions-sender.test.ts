import assert from 'node:assert/strict'
import { buildGa4CollectUrl, buildGa4Payload, deterministicClientId, ga4EventNameForSource, isValidGa4ClientId, sendGa4Conversion } from '../src/lib/ga4-conversions-sender'

const event = buildGa4Payload({
  companyId: 3,
  leadId: 42,
  eventId: 'schedule_3_42_1792687596000',
  eventName: 'Schedule',
  eventTime: new Date('2026-10-21T16:46:36.000Z'),
  value: 250,
  currency: 'BRL',
  email: ' Cliente@Exemplo.com ',
  phone: '5511999998888',
  source: 'google_ads',
  campaign: 'dr-lucas',
  gclid: 'EAIaIQobChMIteste',
})

assert.equal(ga4EventNameForSource('Purchase'), 'purchase')
assert.equal(ga4EventNameForSource('Schedule'), 'generate_lead')
assert.equal(event.events[0].name, 'generate_lead')
assert.equal(event.events[0].params.value, 250)
assert.equal(event.events[0].params.currency, 'BRL')
assert.equal(event.events[0].params.lead_type, 'appointment')
assert.equal(event.events[0].params.gclid, 'EAIaIQobChMIteste')
assert.match(event.client_id, /^\d{15}\.\d{15}$/)
assert.equal(event.client_id, deterministicClientId(3, 42, 'schedule_3_42_1792687596000'))
assert.match(event.user_id || '', /^[0-9a-f]{64}$/)
assert.ok(!JSON.stringify(event).includes('cliente@exemplo.com'))
assert.ok(!JSON.stringify(event).includes('5511999998888'))

const normalUrl = buildGa4CollectUrl('G-TEST123', 'secret', false)
const debugUrl = buildGa4CollectUrl('G-TEST123', 'secret', true)
assert.match(normalUrl, /^https:\/\/www\.google-analytics\.com\/mp\/collect\?/)
assert.match(debugUrl, /^https:\/\/www\.google-analytics\.com\/debug\/mp\/collect\?/)
assert.match(normalUrl, /measurement_id=G-TEST123/)

// Fechamento do CRM antigo: evento personalizado com o mesmo nome do CRM.
assert.equal(ga4EventNameForSource('CRM - Contrato Fechado'), 'crm_contrato_fechado')
const fechado = buildGa4Payload({
  companyId: 66572,
  leadId: 10,
  eventId: 'crm_fechado_66572_10',
  eventName: 'CRM - Contrato Fechado',
  eventTime: new Date('2026-12-30T15:00:00Z'),
  clientId: '123456.7890',
  sessionId: '1767100000',
  value: 197,
  currency: 'BRL',
})
assert.equal(fechado.client_id, '123456.7890')
assert.equal(fechado.events[0].name, 'crm_contrato_fechado')
assert.equal(fechado.events[0].params.lead_id, '10')
assert.equal(fechado.events[0].params.session_id, '1767100000')
assert.equal(fechado.events[0].params.value, 197)
assert.equal(isValidGa4ClientId('123456.7890'), true)
assert.equal(isValidGa4ClientId('abc'), false)
assert.equal(isValidGa4ClientId(''), false)
// Purchase de gateway continua bloqueado no sender (sem tocar em banco nem rede).
void sendGa4Conversion({ companyId: 1, leadId: 1, eventId: 'purchase_x', eventName: 'Purchase' }).then((bloqueado) => {
  assert.equal(bloqueado.ok, false)
  console.log('OK: Purchase de gateway segue bloqueado no GA4.')
})

console.log('OK: payload GA4 usa eventos recomendados, client_id estável e endpoint debug separado.')
