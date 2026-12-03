import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeImportedPhone } from '../src/lib/import-phone'

function phone(raw: string): string {
  const result = normalizeImportedPhone(raw)
  assert.equal(result.ok, true, `esperava telefone válido para ${raw}`)
  return result.phone
}

function rejected(raw: string, expected: RegExp): void {
  const result = normalizeImportedPhone(raw)
  if (result.ok) assert.fail(`esperava rejeição para ${raw}`)
  assert.match(result.error, expected)
}

test('importação normaliza Brasil local, Brasil com +55 e zero de discagem', () => {
  const local = phone('11 99999-0001')
  assert.equal(local, '5511999990001')
  assert.equal(phone('+55 (11) 99999-0001'), local, 'formas equivalentes devem deduplicar no mesmo telefone canônico')
  assert.equal(phone('011999990001'), '5511999990001')
})

test('importação preserva E.164 internacional explícito sem aplicar +55', () => {
  assert.equal(phone('+351 912 345 678'), '351912345678')
  assert.equal(phone('+1 (555) 234-5678'), '15552345678')
})

test('importação rejeita internacional sem + e entrada ambígua em vez de prefixar 55', () => {
  rejected('351912345678', /internacionais devem usar|\+DDI/i)
  rejected('35112345678', /internacionais devem usar|\+DDI/i)
  rejected('351', /internacionais devem usar|\+DDI/i)
  rejected('abc', /Telefone inválido|\+DDI/i)
})

test('importação rejeita formato brasileiro curto ou com padrão de DDD inválido', () => {
  rejected('1198765', /Telefone sem DDI|\+DDI/i)
  rejected('0010999990001', /Telefone sem DDI|\+DDI/i)
  rejected('+351123', /E\.164|\+DDI/i)
})
