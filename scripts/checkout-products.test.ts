import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeProductKey, normalizeProductName } from '../src/lib/checkout-products'

test('normalizeProductKey aceita texto e número e recusa o resto', () => {
  assert.equal(normalizeProductKey(' 1234567 '), '1234567')
  assert.equal(normalizeProductKey(987), '987')
  assert.equal(normalizeProductKey('ABC-xyz'), 'ABC-xyz')
  assert.equal(normalizeProductKey(''), null)
  assert.equal(normalizeProductKey('   '), null)
  assert.equal(normalizeProductKey(null), null)
  assert.equal(normalizeProductKey(undefined), null)
  assert.equal(normalizeProductKey({}), null)
  assert.equal(normalizeProductKey('x'.repeat(201)), null)
})

test('normalizeProductName limpa espaços e limita o tamanho', () => {
  assert.equal(normalizeProductName('  Curso   X \n Avançado '), 'Curso X Avançado')
  assert.equal(normalizeProductName(''), null)
  assert.equal(normalizeProductName(123), null)
  assert.equal(normalizeProductName('a'.repeat(400))?.length, 300)
})
