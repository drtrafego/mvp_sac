import assert from 'node:assert/strict'
import test from 'node:test'
import { extractAdReferral } from '../src/lib/whatsapp/ad-referral'

test('anúncio Click-to-WhatsApp: extrai id do anúncio, título e clid', () => {
  const r = extractAdReferral({ referral: { source_type: 'ad', source_id: '120248976767490686', headline: 'Anúncio 07', source_url: 'https://fb.me/x', ctwa_clid: 'AbC123' } })
  assert.deepEqual(r, {
    sourceType: 'ad',
    sourceId: '120248976767490686',
    metaAdId: '120248976767490686',
    adName: 'Anúncio 07',
    headline: 'Anúncio 07',
    body: null,
    sourceUrl: 'https://fb.me/x',
    mediaType: null,
    imageUrl: null,
    videoUrl: null,
    thumbnailUrl: null,
    ctwaClid: 'AbC123',
  })
})

test('sem referral, post orgânico ou lixo: não é anúncio', () => {
  assert.equal(extractAdReferral({}), null)
  assert.equal(extractAdReferral(null), null)
  assert.equal(extractAdReferral({ referral: [] }), null)
  assert.equal(extractAdReferral({ referral: { source_type: 'post', source_id: '123456' } }), null)
  const post = extractAdReferral({ referral: { source_type: 'post', source_id: '123456', ctwa_clid: 'x' } })
  assert.equal(post?.metaAdId, null)
  assert.equal(post?.sourceId, '123456')
  assert.equal(extractAdReferral({ referral: { source_type: 'other' } }), null)
})

test('source_id inválido vira null mas o lead continua marcado como anúncio', () => {
  const r = extractAdReferral({ referral: { source_type: 'ad', source_id: 'abc; drop', headline: 'x\u0000y' } })
  assert.equal(r?.metaAdId, null)
  assert.equal(r?.adName, 'x y')
})

test('resumo de auditoria do referral: só metadados, nunca valor', async () => {
  const { summarizeReferralForAudit } = await import('../src/lib/whatsapp/ad-referral')
  const ok = summarizeReferralForAudit({ referral: { source_type: 'ad', source_id: '120248976767490686', ctwa_clid: 'SEGREDO', headline: 'Texto do anúncio', source_url: 'https://fb.me/x' } })
  assert.deepEqual(ok, { present: true, accepted: true, keys: ['source_type', 'source_id', 'ctwa_clid', 'headline', 'source_url'], sourceType: 'ad', hasSourceId: true, hasClid: true })
  assert.ok(!JSON.stringify(ok).includes('SEGREDO'))
  assert.ok(!JSON.stringify(ok).includes('Texto do anúncio'))
  assert.deepEqual(summarizeReferralForAudit({}), { present: false, accepted: false, keys: [], sourceType: null, hasSourceId: false, hasClid: false })
  assert.deepEqual(summarizeReferralForAudit(null), { present: false, accepted: false, keys: [], sourceType: null, hasSourceId: false, hasClid: false })
  const semClid = summarizeReferralForAudit({ referral: { source_type: 'post', source_id: '123456' } })
  assert.equal(semClid.present, true)
  assert.equal(semClid.accepted, false)
  assert.equal(summarizeReferralForAudit({ referral: [] }).present, false)
})
