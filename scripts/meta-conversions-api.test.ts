// Teste de hashing e montagem de payload da Meta Conversions API
// (src/lib/meta-conversions-api.ts). Não precisa de token real nem de banco:
// confere que o SHA-256 bate com o algoritmo oficial documentado pela própria
// Meta (lowercase+trim pra e-mail, E.164 sem "+" pra telefone) e que o
// payload final tem o formato exato que a Graph API espera.
//
// Uso: npx tsx scripts/meta-conversions-api.test.ts

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  buildCapiPayload,
  hashEmail,
  hashPhone,
  inferGeoFromPhone,
  purchaseEventId,
  scheduleEventId,
  META_EVENT_NAMES,
  sendConversionEvent,
} from '../src/lib/meta-conversions-api'

function refSha256(v: string): string {
  return createHash('sha256').update(v).digest('hex')
}

// ─── hashEmail: lowercase + trim antes de hashear ──────────────────────────
assert.equal(hashEmail('Cliente@Exemplo.com'), refSha256('cliente@exemplo.com'))
assert.equal(hashEmail('  cliente@exemplo.com  '), refSha256('cliente@exemplo.com'))
assert.equal(hashEmail(''), null)
assert.equal(hashEmail(null), null)
assert.equal(hashEmail(undefined), null)

// ─── hashPhone: E.164 sem símbolos antes de hashear ────────────────────────
// recoveryLeads.phone já chega assim de formatBrazilianPhone(): só dígitos, com DDI.
assert.equal(hashPhone('5511999998888'), refSha256('5511999998888'))
// Defensivo: remove "+", espaço e traço residual, nunca reformata DDI.
assert.equal(hashPhone('+55 11 99999-8888'), refSha256('5511999998888'))
assert.equal(hashPhone(''), null)
assert.equal(hashPhone(null), null)

// ─── event_id determinístico e reproduzível ────────────────────────────────
assert.equal(purchaseEventId('HP123456'), 'purchase_HP123456')
assert.equal(purchaseEventId('HP123456'), purchaseEventId('HP123456')) // reenviar = mesmo id
assert.equal(scheduleEventId(7, 42, new Date('2026-09-21T18:00:00Z')), `schedule_7_42_${new Date('2026-09-21T18:00:00Z').getTime()}`)

// ─── buildCapiPayload: formato exato esperado pela Graph API ───────────────
const eventTime = new Date('2026-09-21T18:00:00Z')
const payloadCompleto = buildCapiPayload({
  eventName: 'Purchase',
  eventId: 'purchase_HP123456',
  eventTime,
  phone: '5511999998888',
  email: 'Cliente@Exemplo.com',
  name: 'José da Silva',
  city: 'São Paulo',
  state: 'SP',
  country: 'BR',
  zipcode: '01310-100',
  externalId: '123.456.789-09',
  rawPayload: { Customer: { ip: '203.0.113.10' }, fbp: 'fb.1.123.456', fbc: 'fb.1.123.click' },
  productId: 'prod_123',
  productName: 'Curso teste',
  transactionId: 'HP123456',
  value: 197.0,
  currency: 'BRL',
})

assert.equal(payloadCompleto.data.length, 1)
const evento = payloadCompleto.data[0]
assert.equal(evento.event_name, 'Purchase')
assert.equal(evento.event_id, 'purchase_HP123456')
assert.equal(evento.action_source, 'system_generated')
assert.equal(evento.event_time, Math.floor(eventTime.getTime() / 1000))
assert.deepEqual(evento.user_data.ph, [refSha256('5511999998888')])
assert.deepEqual(evento.user_data.em, [refSha256('cliente@exemplo.com')])
assert.deepEqual(evento.user_data.fn, [refSha256('jose')])
assert.deepEqual(evento.user_data.ln, [refSha256('da silva')])
assert.deepEqual(evento.user_data.ct, [refSha256('sao paulo')])
assert.deepEqual(evento.user_data.st, [refSha256('sp')])
assert.deepEqual(evento.user_data.zp, [refSha256('01310100')])
assert.deepEqual(evento.user_data.country, [refSha256('br')])
assert.deepEqual(evento.user_data.external_id, [refSha256('12345678909')])
assert.equal(evento.user_data.fbp, 'fb.1.123.456')
assert.equal(evento.user_data.fbc, 'fb.1.123.click')
assert.equal(evento.user_data.client_ip_address, '203.0.113.10')
assert.deepEqual(evento.custom_data, {
  value: 197.0,
  currency: 'BRL',
  order_id: 'HP123456',
  content_ids: ['prod_123'],
  content_name: 'Curso teste',
  content_type: 'product',
})

// Nunca telefone/e-mail em texto plano em lugar nenhum do payload serializado.
const serializado = JSON.stringify(payloadCompleto)
assert.ok(!serializado.includes('5511999998888'))
assert.ok(!serializado.includes('cliente@exemplo.com'))
assert.ok(!serializado.includes('12345678909'))
assert.ok(!serializado.includes('jose'))
assert.ok(!serializado.includes('Cliente@Exemplo.com'))

// Sem valor (reserva/agendamento sem transação financeira, ex.: Gramado): sem custom_data.
// Sem city/state/country explícitos: entram inferidos do DDD/DDI do telefone
// (fallback de EMQ, ver inferGeoFromPhone), nunca ct (cidade não dá pra
// inferir só do telefone).
const payloadSemValor = buildCapiPayload({
  eventName: 'Schedule',
  eventId: 'schedule_7_42_1758473000000',
  eventTime,
  phone: '5511999998888',
  email: null,
})
assert.equal(payloadSemValor.data[0].custom_data, undefined)
assert.deepEqual(payloadSemValor.data[0].user_data, {
  ph: [refSha256('5511999998888')],
  st: [refSha256('sp')],
  country: [refSha256('br')],
})
assert.equal('em' in payloadSemValor.data[0].user_data, false)
assert.equal('ct' in payloadSemValor.data[0].user_data, false)

// ─── inferGeoFromPhone: fallback real do achado de 29/12/2026 (Gramado) ────
assert.deepEqual(inferGeoFromPhone('5511999998888'), { country: 'br', state: 'sp' }) // DDD 11 -> SP
assert.deepEqual(inferGeoFromPhone('5551981641922'), { country: 'br', state: 'rs' }) // DDD 51 -> RS
assert.deepEqual(inferGeoFromPhone('5492216118907'), { country: 'ar', state: null }) // Argentina
assert.deepEqual(inferGeoFromPhone('595985689101'), { country: 'py', state: null }) // Paraguai
assert.deepEqual(inferGeoFromPhone('598099296914'), { country: 'uy', state: null }) // Uruguai
assert.deepEqual(inferGeoFromPhone(''), { country: null, state: null })
assert.deepEqual(inferGeoFromPhone(null), { country: null, state: null })
assert.deepEqual(inferGeoFromPhone('123'), { country: null, state: null }) // curto demais, sem DDI reconhecível
// Lead de Instagram guarda phone como "ig_<id>" (achado do qa, 29/12/2026):
// sem essa guarda, o replace(/\D/g) tirava só o "ig_" e tratava o ID do
// Instagram como DDI/DDD real.
assert.deepEqual(inferGeoFromPhone('ig_2335261340651707'), { country: null, state: null })
assert.deepEqual(inferGeoFromPhone('ig_5511999998888'), { country: null, state: null })

// String vazia (não null/undefined) também precisa cair no fallback: "??"
// só pega null/undefined, e um bot que manda "estado": "" em vez de omitir o
// campo não pode bloquear a inferência (achado do qa, 29/12/2026).
const payloadComStringVazia = buildCapiPayload({
  eventName: 'Schedule',
  eventId: 'schedule_7_44_1758473000000',
  eventTime,
  phone: '5511999998888', // DDD 11 -> SP
  state: '',
  country: '',
})
assert.deepEqual(payloadComStringVazia.data[0].user_data.st, [refSha256('sp')])
assert.deepEqual(payloadComStringVazia.data[0].user_data.country, [refSha256('br')])

// Valor explícito sempre vence a inferência (o dado real nunca é descartado).
const payloadComGeoExplicita = buildCapiPayload({
  eventName: 'Schedule',
  eventId: 'schedule_7_43_1758473000000',
  eventTime,
  phone: '5511999998888', // DDD 11 -> inferiria SP
  state: 'RJ', // mas o lead já tinha RJ cadastrado: vence a inferência
  country: 'PT', // idem: hóspede estrangeiro com telefone BR secundário
})
assert.deepEqual(payloadComGeoExplicita.data[0].user_data.st, [refSha256('rj')])
assert.deepEqual(payloadComGeoExplicita.data[0].user_data.country, [refSha256('pt')])

// Sem telefone nem e-mail: user_data vazio (sendConversionEvent rejeita esse
// caso antes de chamar a Graph API, mas buildCapiPayload em si é uma função
// pura e não deve lançar).
const payloadVazio = buildCapiPayload({
  eventName: 'Purchase',
  eventId: 'purchase_sem_contato',
  eventTime,
})
assert.deepEqual(payloadVazio.data[0].user_data, {})

// Fechamento do CRM antigo: evento personalizado com o nome do CRM antigo.
assert.equal(META_EVENT_NAMES.crmClosedContract, 'CRM - Contrato Fechado')
const payloadFechado = buildCapiPayload({
  eventName: META_EVENT_NAMES.crmClosedContract,
  eventId: 'crm_fechado_66572_10',
  eventTime,
  phone: '5511999998888',
  value: 197,
  currency: 'BRL',
})
assert.equal(payloadFechado.data[0].event_name, 'CRM - Contrato Fechado')
assert.equal(payloadFechado.data[0].event_id, 'crm_fechado_66572_10')
assert.equal(payloadFechado.data[0].custom_data?.value, 197)

// Purchase de gateway segue bloqueado pelo SAC (a venda já é registrada lá).
void sendConversionEvent({
  companyId: 1, leadId: 1, eventName: 'Purchase', eventId: 'purchase_x', phone: '5511999998888',
}).then((compraBloqueada) => {
  assert.equal(compraBloqueada.ok, false)
  console.log('OK: Purchase de gateway segue bloqueado.')
})

console.log('OK: meta-conversions-api hashing e payload batem com o algoritmo oficial da Meta.')
