import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findApprovedMetaTemplate } from '../src/lib/composer-policy'
import { loadApprovedMetaTemplates } from '../src/lib/meta-templates'
import { renderMetaTemplate, renderMetaTemplateBody } from '../src/lib/meta-template-utils'
import type { MetaTemplate } from '../src/lib/whatsapp/meta'

function bodyTemplate(name: string, body: string): MetaTemplate {
  return { id: name, name, status: 'APPROVED', language: 'pt_BR', category: 'UTILITY', components: [{ type: 'BODY', text: body }] }
}

test('Isabela: placeholder literal é retirado da seleção sem apagar o template da Meta', async () => {
  const state = await loadApprovedMetaTemplates({
    whatsappProvider: 'meta', metaWabaId: 'isabella-waba', metaAccessToken: 'redacted',
  }, async () => [
    bodyTemplate('isabela-ruim', 'Oii, [NOME]!\n\nTexto.'),
    bodyTemplate('isabela-certa', 'Oii, {{customer_name}}!\n\nTexto.'),
  ])
  assert.equal(state.kind, 'ready')
  assert.deepEqual(state.templates.map(template => template.nome), ['isabela-certa'])
})

test('qualquer tenant: o transporte preserva parágrafos e preenche variável nomeada', () => {
  const template = bodyTemplate('outro-tenant', 'Olá, {{customer_name}}!\r\n\r\nSua reserva está confirmada.\r\n\r\nAté breve.')
  const rendered = renderMetaTemplate(template.components, ['Marina'], ['customer_name'])
  assert.equal(rendered.complete, true)
  assert.equal(rendered.content, 'Olá, Marina!\n\nSua reserva está confirmada.\n\nAté breve.')
  assert.equal(renderMetaTemplateBody('Olá, {{1}}!\n\nMensagem.', ['Lucas']), 'Olá, Lucas!\n\nMensagem.')
})

test('envio manual: template aprovado com [nome] literal não é elegível', () => {
  assert.equal(findApprovedMetaTemplate([
    bodyTemplate('ruim', 'Oii, [nome]!\n\nTexto.'),
    bodyTemplate('certo', 'Oii, {{1}}!\n\nTexto.'),
  ], 'ruim', 'pt_BR'), null)
  assert.equal(findApprovedMetaTemplate([
    bodyTemplate('certo', 'Oii, {{1}}!\n\nTexto.'),
  ], 'certo', 'pt_BR')?.name, 'certo')
})
