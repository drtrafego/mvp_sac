import assert from 'node:assert/strict'
import test from 'node:test'
import { isLeadFromMetaCampaign } from '../src/lib/telegram-notify'

const base = {
  trackingSource: null as string | null,
  metaCampaignId: null as string | null,
  metaLeadgenId: null as string | null,
  metaFormId: null as string | null,
  utmCampaign: null as string | null,
}

test('lead de WhatsApp direto não é de campanha', () => {
  assert.equal(isLeadFromMetaCampaign({ ...base, trackingSource: 'whatsapp_direto' }), false)
})

test('lead sem nenhum dado de atribuição não é de campanha', () => {
  assert.equal(isLeadFromMetaCampaign(base), false)
})

for (const source of ['meta_ads', 'instagram_ad', 'facebook_ad']) {
  test(`trackingSource=${source} é de campanha`, () => {
    assert.equal(isLeadFromMetaCampaign({ ...base, trackingSource: source }), true)
  })
}

test('metaCampaignId preenchido é de campanha mesmo sem trackingSource', () => {
  assert.equal(isLeadFromMetaCampaign({ ...base, metaCampaignId: '123' }), true)
})

test('metaLeadgenId preenchido é de campanha', () => {
  assert.equal(isLeadFromMetaCampaign({ ...base, metaLeadgenId: '456' }), true)
})

test('metaFormId preenchido é de campanha', () => {
  assert.equal(isLeadFromMetaCampaign({ ...base, metaFormId: '789' }), true)
})

test('utmCampaign preenchida é de campanha', () => {
  assert.equal(isLeadFromMetaCampaign({ ...base, utmCampaign: 'promo-dezembro' }), true)
})

test('utmCampaign vazia (string vazia) não conta como preenchida', () => {
  assert.equal(isLeadFromMetaCampaign({ ...base, utmCampaign: '' }), false)
})
