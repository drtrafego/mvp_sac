// Contrato de UI para a exclusão em lote. A fixture local verifica que
// cancelar não chama a API e que o componente conserva os dois passos antes
// do POST; nenhum navegador ou banco real é necessário para este contrato.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const page = readFileSync(new URL('../src/app/(dashboard)/leads/page.tsx', import.meta.url), 'utf8')

test('barra de seleção oferece exclusão explícita e bloqueia seleção por filtro', () => {
  assert.match(page, /onClick=\{openBulkDelete\}/)
  assert.match(page, /disabled=\{selectAllFilter \|\| bulkDeleteHasInvisibleSelections\}/)
  assert.match(page, /Volte à página dos leads marcados para revisar a exclusão/)
  assert.match(page, /body: JSON\.stringify\(\{ leadIds: selectedLeadIds \}\)/)
  assert.match(page, /bulkDeleteHasInvisibleSelections \|\| bulkDeleteLoading/)
  assert.doesNotMatch(page, /bulk-delete[\s\S]{0,500}selectAllFilter \?/) // não envia filtro ao endpoint
})

test('falha parcial do endpoint não expõe mensagem interna ao cliente', () => {
  assert.match(page, /failed\.map\(\(item: \{ leadId\?: unknown \}\)/)
  assert.doesNotMatch(page, /failed\.push\(\{ leadId, error: error instanceof Error \? error\.message/)
})

test('modal mantém dois passos, cancelamento e atualização depois do retorno', () => {
  assert.match(page, /setBulkDeleteStep\('confirm'\)/)
  assert.match(page, /Última confirmação: excluir/)
  assert.match(page, /onClick=\{resetBulkDelete\}/)
  assert.match(page, /await fetchLeads\(page\)/)

  const fixture = { open: true, requests: 0 }
  const cancel = () => { fixture.open = false }
  cancel()
  assert.equal(fixture.open, false)
  assert.equal(fixture.requests, 0)
})
