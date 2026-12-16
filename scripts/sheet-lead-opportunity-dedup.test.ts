import assert from 'node:assert/strict'
import test from 'node:test'
import { OPPORTUNITY_DEDUP_WINDOW_MS, shouldReuseOpportunity } from '../src/lib/lead-opportunity-dedup'

const date = (value: string) => new Date(value)

test('mesmo envio continua idempotente mesmo meses depois', () => {
  assert.equal(shouldReuseOpportunity({
    incomingAt: date('2026-12-16T12:00:00Z'),
    sourceSubmissionId: 'meta-1',
    candidates: [{ occurredAt: date('2026-10-01T10:00:00Z'), sourceSubmissionId: 'meta-1' }],
  }), true)
})

test('novo envio do contato em até 24 horas reutiliza o card', () => {
  assert.equal(shouldReuseOpportunity({
    incomingAt: date('2026-12-17T10:00:00Z'),
    sourceSubmissionId: 'meta-2',
    candidates: [{ occurredAt: new Date(date('2026-12-17T10:00:00Z').getTime() - OPPORTUNITY_DEDUP_WINDOW_MS) }],
  }), true)
})

test('novo envio do contato depois de 24 horas cria outra oportunidade', () => {
  assert.equal(shouldReuseOpportunity({
    incomingAt: date('2026-12-17T10:00:01Z'),
    sourceSubmissionId: 'meta-novo',
    candidates: [{ occurredAt: date('2026-10-01T10:00:00Z'), sourceSubmissionId: 'meta-antigo' }],
  }), false)
})

test('a janela seguinte conta da oportunidade reaberta, não da criação antiga do contato', () => {
  const reopenedAt = date('2026-12-17T10:00:01Z')
  assert.equal(shouldReuseOpportunity({
    incomingAt: new Date(reopenedAt.getTime() + 12 * 60 * 60 * 1000),
    sourceSubmissionId: 'meta-seguido',
    candidates: [{ occurredAt: reopenedAt, sourceSubmissionId: 'meta-reaberto' }],
  }), true)
  assert.equal(shouldReuseOpportunity({
    incomingAt: new Date(reopenedAt.getTime() + OPPORTUNITY_DEDUP_WINDOW_MS + 1),
    sourceSubmissionId: 'meta-nova-oportunidade',
    candidates: [{ occurredAt: reopenedAt, sourceSubmissionId: 'meta-reaberto' }],
  }), false)
})

test('linha anterior à vigência não gera backfill ao publicar a regra', () => {
  assert.equal(shouldReuseOpportunity({
    incomingAt: date('2026-10-01T10:00:00Z'),
    candidates: [{ occurredAt: date('2026-08-01T10:00:00Z') }],
  }), true)
})
