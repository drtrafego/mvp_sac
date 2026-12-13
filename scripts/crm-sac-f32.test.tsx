// Fatia 3.2: ChatWindow observa o avanço da versão gravada (mover e devolver a
// etapa entre dois polls) e o selo do card revalida o resumo ao reabrir.
// Uso: node --experimental-test-module-mocks --import tsx --test scripts/crm-sac-f32.test.tsx
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('[4] versão gravada que avança revalida o Histórico, mesmo com a etapa igual', async () => {
  const { contextVersionAdvanced, persistedStageChanged } = await import('../src/lib/lead-origin-details')
  // Moveu para Perdido e voltou para Agendado entre dois polls: etapa igual, versão 5 -> 7.
  assert.equal(persistedStageChanged('agendado', { pipelineStage: 'agendado' }), false)
  assert.equal(contextVersionAdvanced(5, { contextVersion: 7 }), true)
  assert.equal(contextVersionAdvanced(7, { contextVersion: 7 }), false)
  assert.equal(contextVersionAdvanced(7, { contextVersion: 6 }), false, 'resposta atrasada com versão menor não revalida')
  assert.equal(contextVersionAdvanced(7, {}), false)
  const chat = read('src/components/inbox/ChatWindow.tsx')
  assert.match(chat, /const versionMoved = contextVersionAdvanced\(persistedVersionRef\.current, incoming\)/)
  assert.match(chat, /if \(stageMoved \|\| versionMoved\) setOriginRevalidate\(n => n \+ 1\)/)
})

test('[4] selo do card: reabrir revalida o resumo sem apagar o que já está na tela', () => {
  const tools = read('src/components/pipeline/lead-card-tools.tsx')
  assert.match(tools, /else await load\(true\)/)
  assert.match(tools, /if \(!keepDetails\) setState\(null\)/)
  assert.match(tools, /&& \(!keepDetails \|\| next\.details\)\) setState\(next\)/)
})
