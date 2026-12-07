// Modelos prontos no diálogo de nova automação e produto cadastrado à mão na tabela (renderização estática).
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AUTOMATION_FLOW_TEMPLATES, listAvailableFlowTemplates } from '../src/lib/automations/flow-templates'
import { NewAutomationDialogBody } from '../src/components/automations/new-automation-dialog'
import { ProductTable } from '../src/components/automations/product-table'
import type { ClientCheckoutProduct } from '../src/components/automations/types'

const noop = () => {}

function body(extra: Record<string, unknown> = {}) {
  return renderToStaticMarkup(
    <NewAutomationDialogBody
      nome=""
      plataformaValue="hotmart"
      evento="boleto_gerado"
      nameError={null}
      serverError={null}
      submitting={false}
      onNomeChange={noop}
      onPlataformaValueChange={noop}
      onEventoChange={noop}
      onCancel={noop}
      onSubmit={noop}
      {...extra}
    />,
  )
}

const produto = (over: Partial<ClientCheckoutProduct>): ClientCheckoutProduct => ({
  id: 1, platform: 'hotmart', externalId: '123', name: 'Curso', variables: {}, lastSeenAt: null, events30d: 0, ...over,
})

describe('seletor de modelo no diálogo', () => {
  test('sem o tratador de modelo (ou sem saber o provedor) não aparece seletor nem nota', () => {
    const html = body()
    assert.ok(!html.includes('Começar de'))
    assert.ok(!html.includes('Os modelos prontos usam mensagem de texto'))
  })

  test('com modelos liberados mostra o seletor e a descrição do modelo escolhido, com alvo h-11', () => {
    const modelo = listAvailableFlowTemplates()[0]
    const html = body({ onModeloChange: noop, modeloValue: modelo.id, eventoFixo: true })
    assert.ok(html.includes('Começar de'))
    assert.ok(html.includes(modelo.descricao))
    assert.ok(html.includes('Você pode mudar tudo depois no editor.'))
    assert.ok(html.includes('O modelo escolhido define o evento.'))
    assert.ok(html.includes('h-11'))
    assert.ok(html.includes(`placeholder="${modelo.nomeSugerido}"`))
  })

  test('na API oficial explica por que começa em branco e não mostra o seletor', () => {
    const html = body({ modelosIndisponiveisNaApiOficial: true })
    assert.ok(!html.includes('Começar de'))
    assert.ok(html.includes('Os modelos prontos usam mensagem de texto'))
    assert.ok(html.includes('modelo aprovado'))
  })

  test('o modelo de carrinho não é oferecido enquanto o carrinho estiver bloqueado', () => {
    const ids = listAvailableFlowTemplates().map(modelo => modelo.id)
    assert.ok(!ids.includes('carrinho-3-toques'))
    assert.ok(AUTOMATION_FLOW_TEMPLATES.some(modelo => modelo.id === 'carrinho-3-toques'))
    assert.equal(ids.length, AUTOMATION_FLOW_TEMPLATES.length - 1)
  })
})

describe('tabela de produtos com produto cadastrado à mão', () => {
  test('produto sem evento mostra "Ainda sem evento" e o botão Remover; produto com venda não tem Remover', () => {
    const html = renderToStaticMarkup(
      <ProductTable initialProducts={[produto({ id: 1 }), produto({ id: 2, externalId: '456', name: 'Com venda', lastSeenAt: '2026-12-05T13:00:00.000Z', events30d: 3 })]} />,
    )
    assert.ok(html.includes('Ainda sem evento'))
    assert.equal(html.split('aria-label="Remover Curso"').length - 1, 1)
    assert.ok(!html.includes('aria-label="Remover Com venda"'))
    assert.ok(html.includes('Cadastrar produto'))
    assert.ok(!/[—–]/.test(html.replace(/<svg[\s\S]*?<\/svg>/g, '')))
  })

  test('lista vazia oferece cadastrar produto', () => {
    const html = renderToStaticMarkup(<ProductTable initialProducts={[]} />)
    assert.ok(html.includes('Cadastrar produto'))
    assert.ok(html.includes('role="status"'))
  })
})
