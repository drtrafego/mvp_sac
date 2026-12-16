import { test } from 'node:test'
import assert from 'node:assert/strict'

import { getMetaWindowInfo } from '../src/lib/meta-window'

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString()
}

test('qualquer lead identificado como anúncio Meta recebe janela de 72h', () => {
  for (const lead of [
    { trackingSource: 'meta_ads', channel: 'whatsapp' },
    { trackingSource: 'fb_ads_campanha', channel: 'whatsapp' },
    { trackingSource: 'instagram_ad', channel: 'instagram' },
    { trackingSource: 'anuncio', channel: 'whatsapp' },
    { channel: 'anuncio' },
  ]) {
    const info = getMetaWindowInfo({ ...lead, lastInboundAt: hoursAgo(42) })
    assert.equal(info.type, 'ad_72h')
    assert.equal(info.windowHours, 72)
    assert.equal(info.isAd, true)
    assert.equal(info.requiresTemplate, false)
    assert.match(info.text, /Janela 72h/)
  }
})

test('Meta sem atribuição de anúncio continua na janela comum de 24h', () => {
  const info = getMetaWindowInfo({
    trackingSource: 'meta_messaging_unattributed',
    channel: 'whatsapp',
    lastInboundAt: hoursAgo(30),
  })
  assert.equal(info.type, 'standard_24h')
  assert.equal(info.windowHours, 24)
  assert.equal(info.isAd, false)
  assert.equal(info.requiresTemplate, true)
})

test('Google Ads continua na janela comum de 24h', () => {
  const info = getMetaWindowInfo({
    trackingSource: 'google_ads',
    channel: 'whatsapp',
    lastInboundAt: hoursAgo(30),
  })
  assert.equal(info.type, 'standard_24h')
  assert.equal(info.windowHours, 24)
  assert.equal(info.requiresTemplate, true)
})

test('anúncio Meta fecha somente depois das 72h', () => {
  const info = getMetaWindowInfo({
    trackingSource: 'meta_ads',
    channel: 'whatsapp',
    lastInboundAt: hoursAgo(73),
  })
  assert.equal(info.status, 'expired')
  assert.equal(info.requiresTemplate, true)
  assert.equal(info.windowHours, 72)
  assert.match(info.text, /Janela 72h fechada/)
})

test('origem canônica meta_ads vence texto incidental da campanha', () => {
  const info = getMetaWindowInfo({
    trackingSource: 'meta_ads',
    utmCampaign: 'comparativo google versus meta',
    channel: 'whatsapp',
    lastInboundAt: hoursAgo(42),
  })
  assert.equal(info.type, 'ad_72h')
  assert.equal(info.requiresTemplate, false)
})
