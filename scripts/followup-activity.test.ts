import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isBotTouchStamp, followupJobLabel, centralStepLabel, followupStateLabel, toIso } from '../src/lib/followup-activity'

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
