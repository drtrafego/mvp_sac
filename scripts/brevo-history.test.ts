import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brevoHistoryStateLabel, deriveBrevoHistoryState, normalizeBrevoEvents } from '../src/lib/email/brevo-history'

test('Brevo history derives a truthful terminal state without treating acceptance as delivery', () => {
  assert.equal(deriveBrevoHistoryState(['requests']), 'accepted')
  assert.equal(deriveBrevoHistoryState(['requests', 'delivered']), 'delivered')
  assert.equal(deriveBrevoHistoryState(['requests', 'delivered', 'softBounces']), 'delivered_soft_bounce')
  assert.equal(deriveBrevoHistoryState(['requests', 'softBounces']), 'soft_bounced')
  assert.equal(deriveBrevoHistoryState(['requests', 'hardBounces']), 'hard_bounced')
  assert.equal(deriveBrevoHistoryState(['requests', 'delivered', 'unsubscribed']), 'unsubscribed')
})

test('Brevo event normalization is deterministic and removes duplicates', () => {
  assert.deepEqual(normalizeBrevoEvents(['clicks', 'requests', 'clicks', 'delivered']), ['requests', 'delivered', 'clicks'])
})

test('Inbox labels preserve delivery, bounce, and unsubscribe distinctions', () => {
  assert.equal(brevoHistoryStateLabel('accepted'), 'Aceito pelo Brevo')
  assert.equal(brevoHistoryStateLabel('delivered_soft_bounce'), 'Entregue; soft bounce posterior')
  assert.equal(brevoHistoryStateLabel('hard_bounced'), 'Hard bounce')
  assert.equal(brevoHistoryStateLabel('unsubscribed'), 'Descadastro')
  assert.equal(brevoHistoryStateLabel('unknown'), null)
})
