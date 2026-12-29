import assert from 'node:assert/strict'
import test from 'node:test'
import {
  instagramAutomationActivationBoundary,
  isInstagramAutomationEventAfterActivation,
} from '../src/lib/instagram-automation-activation'

const activation = new Date('2026-12-30T11:50:00.000Z')

test('aceita evento no instante ou depois da ativação', () => {
  assert.equal(isInstagramAutomationEventAfterActivation(activation, activation), true)
  assert.equal(isInstagramAutomationEventAfterActivation(new Date('2026-12-30T11:50:01.000Z'), activation), true)
})

test('recusa evento anterior, timestamp ausente e ativação ausente', () => {
  assert.equal(isInstagramAutomationEventAfterActivation(new Date('2026-12-30T11:49:59.999Z'), activation), false)
  assert.equal(isInstagramAutomationEventAfterActivation(null, activation), false)
  assert.equal(isInstagramAutomationEventAfterActivation(activation, null), false)
})

test('AB025 nunca aceita evento antes da janela autorizada mesmo se a linha foi ligada cedo', () => {
  const boundary = instagramAutomationActivationBoundary({
    companyId: 292,
    keywords: 'AB025, AB 025, ab025, ab 025',
    activatedAt: new Date('2026-12-29T18:00:00.000Z'),
  })
  assert.equal(boundary?.toISOString(), activation.toISOString())
  assert.equal(isInstagramAutomationEventAfterActivation(new Date('2026-12-30T11:49:59.999Z'), boundary), false)
  assert.equal(isInstagramAutomationEventAfterActivation(new Date('2026-12-30T11:50:00.000Z'), boundary), true)
})

test('AB025 sem instante de ativação continua fail-closed depois da janela', () => {
  const boundary = instagramAutomationActivationBoundary({
    companyId: 292,
    keywords: 'AB025, AB 025, ab025, ab 025',
    activatedAt: null,
  })
  assert.equal(boundary, null)
  assert.equal(isInstagramAutomationEventAfterActivation(new Date('2026-12-30T11:50:01.000Z'), boundary), false)
})
