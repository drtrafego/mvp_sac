import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decodeFollowupHistoryCursor,
  encodeFollowupHistoryCursor,
  isBotTouchStamp,
  followupJobLabel,
  centralStepLabel,
  followupStateLabel,
  paginateFollowupHistory,
  toIso,
} from '../src/lib/followup-activity'

test('toque enviado pelo bot não é retorno agendado', () => {
  assert.equal(isBotTouchStamp('Follow-up Gramado: 60min enviado'), true)
  assert.equal(isBotTouchStamp('Follow-up Gramado: dia_seguinte@2026-10-11 enviado'), true)
  assert.equal(isBotTouchStamp('follow-up 10min enviado '), true)
  assert.equal(isBotTouchStamp('Ligar para fechar o pacote'), false)
  assert.equal(isBotTouchStamp('Follow-up marcado para sexta'), false)
  assert.equal(isBotTouchStamp(null), false)
  assert.equal(isBotTouchStamp(undefined), false)
})

test('rótulos e datas tolerantes a dado ausente', () => {
  assert.equal(followupJobLabel('pix_followup_60m', 2), 'Lembrete de Pix (60 min), mensagem 2')
  assert.equal(followupJobLabel(null), 'Sequência de recuperação')
  assert.equal(centralStepLabel(0), 'Follow-up enviado, toque 1')
  assert.equal(centralStepLabel(null), 'Follow-up enviado')
  assert.equal(toIso('lixo'), null)
  assert.equal(toIso(null), null)
  assert.equal(toIso(new Date('2026-11-22T12:00:00Z')), '2026-11-22T12:00:00.000Z')
})

test('estado exibido não confunde fila, agendamento e envio', () => {
  assert.equal(followupStateLabel('pending'), 'na fila')
  assert.equal(followupStateLabel('processing'), 'processando')
  assert.equal(followupStateLabel('scheduled'), 'agendado')
  assert.equal(followupStateLabel('sent'), 'registrado como enviado')
})

test('paginação percorre 732 históricos sem duplicar, omitir ou misturar cursor', () => {
  const rows = Array.from({ length: 732 }, (_, index) => ({
    at: new Date(Date.UTC(2026, 7, 25, 21, 5, 3 + index)).toISOString(),
    eventId: `event-${String(index).padStart(4, '0')}`,
  }))
  const seen: string[] = []
  let cursor: string | null = null
  let pages = 0
  do {
    const currentCursor = decodeFollowupHistoryCursor(cursor)
    const page = paginateFollowupHistory<{ at: string; eventId: string }>(rows, currentCursor, 200)
    seen.push(...page.rows.map((row) => row.eventId))
    cursor = page.nextCursor
    pages += 1
  } while (cursor)

  assert.equal(pages, 4)
  assert.equal(seen.length, 732)
  assert.equal(new Set(seen).size, 732)
  assert.deepEqual(new Set(seen), new Set(rows.map((row) => row.eventId)))
  assert.equal(decodeFollowupHistoryCursor(encodeFollowupHistoryCursor({ eventAt: rows[0].at, eventId: rows[0].eventId }))?.eventId, rows[0].eventId)
  assert.equal(decodeFollowupHistoryCursor('cursor-inválido'), null)
})
