import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatEmailHtml } from '../src/lib/email/format'

test('separa parágrafos por linha em branco e preserva quebra simples', () => {
  const html = formatEmailHtml('Olá!\r\n\r\nPrimeira linha.\nSegunda linha.\n\nAté logo.')

  assert.equal(html, '<p style="margin:0 0 16px;">Olá!</p>\n<p style="margin:0 0 16px;">Primeira linha.<br />Segunda linha.</p>\n<p style="margin:0 0 16px;">Até logo.</p>')
})

test('escapa conteúdo controlado pela IA sem alterar o texto entre parágrafos', () => {
  const html = formatEmailHtml('A <b>mensagem</b> & "teste"\n\nSegundo')

  assert.equal(html, '<p style="margin:0 0 16px;">A &lt;b&gt;mensagem&lt;/b&gt; &amp; &quot;teste&quot;</p>\n<p style="margin:0 0 16px;">Segundo</p>')
})

test('não fabrica parágrafo para conteúdo vazio', () => {
  assert.equal(formatEmailHtml(' \r\n '), '')
})
